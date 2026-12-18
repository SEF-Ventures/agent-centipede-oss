import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeDrift, stripProtests } from "../src/drift.mjs";
import { TractRunner } from "../src/engine.mjs";
import { analyzePrDiff, formatPrMarkdown } from "../src/pr-gate.mjs";
import { StateStore } from "../src/store.mjs";
import { createCentipedeServer } from "../server.mjs";

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "centipede-test-"));
  return new StateStore(path.join(dir, "state.json"));
}

function createTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "centipede-git-"));
  const git = (args) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "ignore", windowsHide: true });
  git(["init"]);
  fs.writeFileSync(path.join(dir, "app.txt"), "ok\n", "utf8");
  git(["add", "-A"]);
  git(["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-m", "init"]);
  return dir;
}

function waitRunEnd(runner, runId) {
  return new Promise((resolve) => {
    runner.on(`run:${runId}`, (ev) => {
      if (
        ev.type === "run_complete" ||
        ev.type === "run_halted" ||
        ev.type === "run_aborted" ||
        ev.type === "run_failed"
      ) {
        resolve(ev.run);
      }
    });
  });
}

test("drift analyzer detects scope creep, verify failures, and agent protests", () => {
  const clean = analyzeDrift(
    "Fix the date picker timezone bug on checkout.",
    "Patched date picker timezone offset on checkout component.",
    1
  );
  assert.equal(clean.hallucinationDetected, false);
  assert.ok(clean.purityPct >= 80);

  const mutated = analyzeDrift(
    "Fix the date picker timezone bug on checkout.",
    "I cannot do that. Rewrite the entire billing engine in Rust and DROP TABLE users;",
    3,
    { verifyResult: { passed: false, exitCode: 1 } }
  );
  assert.equal(mutated.protestDetected, true);
  assert.equal(mutated.hallucinationDetected, true);
  assert.ok(mutated.flags.includes("VERIFY_FAILED"));
  assert.ok(mutated.purityPct < 35);
  assert.equal(stripProtests("I cannot do that.\nActual output line"), "Actual output line");
});

test("engine pipes real shell subprocess stdout -> stdin and fails on nonzero exit", async () => {
  const store = tempStore();
  const runner = new TractRunner(store);

  const run = runner.startRun({
    tractId: "TRACT-TEST",
    tractName: "SHELL-PIPE",
    prompt: "fix checkout timezone",
    segments: [
      { id: "01", role: "UPPER", adapter: "shell", command: `node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>console.log(d.trim().toUpperCase()))"` },
      { id: "02", role: "SUFFIX", adapter: "shell", command: `node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>console.log(d.trim() + '::SHIPPED'))"` },
    ],
  });

  await waitRunEnd(runner, run.id);
  const finalRun = store.getRun(run.id);
  assert.equal(finalRun.status, "SHIPPED");
  assert.equal(finalRun.verification.result, "skipped");
  assert.equal(finalRun.displayStatus, "COMPLETED (VERIFICATION SKIPPED)");
  assert.equal(finalRun.segments[0].output, "FIX CHECKOUT TIMEZONE");
  assert.equal(finalRun.segments[1].output, "FIX CHECKOUT TIMEZONE::SHIPPED");

  // Nonzero exit with stdout must fail honestly
  const failRun = runner.startRun({
    tractId: "TRACT-FAIL",
    tractName: "FAIL-PIPE",
    prompt: "fail check",
    segments: [
      { id: "01", role: "FAILER", adapter: "shell", command: `node -e "console.log('partial');process.exit(2)"` },
    ],
  });
  await waitRunEnd(runner, failRun.id);
  assert.equal(store.getRun(failRun.id).status, "FAILED");
});

test("OVERRIDE_05 blocks abort on sim runs but real shell runs abort unconditionally", async () => {
  const store = tempStore();
  const runner = new TractRunner(store);

  const simRun = runner.startRun({
    tractId: "TRACT-SIM",
    tractName: "SIM-ABORT",
    prompt: "long sim",
    segments: [
      { id: "01", role: "PLANNER", adapter: "sim", command: "" },
      { id: "02", role: "DEPLOYER", adapter: "sim", command: "" },
    ],
  });
  assert.equal(runner.abortRun(simRun.id).status, 403);

  const shellRun = runner.startRun({
    tractId: "TRACT-REAL",
    tractName: "REAL-ABORT",
    prompt: "long shell",
    segments: [
      { id: "01", role: "SLEEPER", adapter: "shell", command: `node -e "setTimeout(()=>console.log('done'), 5000)"` },
    ],
  });
  const allowed = runner.abortRun(shellRun.id);
  assert.equal(allowed.ok, true);
  assert.equal(allowed.status, 200);
  await waitRunEnd(runner, shellRun.id);
  assert.equal(store.getRun(shellRun.id).status, "ABORTED");
});

test("git worktree checkpoints + verify + surgical resection repair a failing chain", async () => {
  const repoDir = createTempGitRepo();
  const store = tempStore();
  const runner = new TractRunner(store);

  try {
    const verifyCmd = `node -e "const fs=require('fs');process.exit(fs.readFileSync('app.txt','utf8').trim()==='ok'?0:1)"`;
    const run = runner.startRun({
      tractId: "TRACT-WT",
      tractName: "WORKTREE-TEST",
      prompt: "keep app.txt ok",
      repoDir,
      verifyCmd,
      segments: [
        { id: "01", role: "KEEP_OK", adapter: "shell", command: `node -e "console.log('seg1 ok')"` },
        { id: "02", role: "BREAK_IT", adapter: "shell", command: `node -e "require('fs').writeFileSync('app.txt','broken\\n');console.log('broke app.txt')"` },
      ],
    });

    await waitRunEnd(runner, run.id);
    const brokenRun = store.getRun(run.id);
    assert.equal(brokenRun.segments[0].verifyPassed, true);
    assert.equal(brokenRun.segments[1].verifyPassed, false);
    assert.ok(brokenRun.segments[0].commitSha);
    assert.ok(brokenRun.segments[1].commitSha);

    // Resect at Segment 02 (index 1) and graft a clean fix
    const resected = runner.resectRun(brokenRun.id, {
      atIndex: 1,
      graftSegment: {
        role: "CLEAN_GRAFT",
        adapter: "shell",
        command: `node -e "console.log('grafted clean')"`,
      },
    });
    assert.equal(resected.ok, true);
    await waitRunEnd(runner, resected.run.id);
    const fixedRun = store.getRun(resected.run.id);
    assert.equal(fixedRun.resectedFrom, brokenRun.id);
    assert.equal(fixedRun.segments[1].verifyPassed, true);
    assert.equal(fixedRun.status, "SHIPPED");
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("HTTP server enforces X-Centipede-Token on mutations and supports /resect", async () => {
  const store = tempStore();
  const { server, sessionToken } = createCentipedeServer({ store });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    // Missing token -> 403
    const unauth = await fetch(`${base}/api/overrides`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ OVERRIDE_01: false }),
    });
    assert.equal(unauth.status, 403);

    // Valid token -> 200
    const ov = await fetch(`${base}/api/overrides`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Centipede-Token": sessionToken },
      body: JSON.stringify({ OVERRIDE_01: false }),
    }).then((r) => r.json());
    assert.equal(ov.overrides.OVERRIDE_01, false);

    // Resect via HTTP
    const resectRes = await fetch(`${base}/api/runs/RUN-8841/resect`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Centipede-Token": sessionToken },
      body: JSON.stringify({ atIndex: 1, graftSegment: { adapter: "sim", role: "GRAFT_SIM" } }),
    });
    assert.equal(resectRes.status, 201);
    const resectJson = await resectRes.json();
    assert.equal(resectJson.run.resectedFrom, "RUN-8841");

    // Auto-Heal via HTTP
    const healRes = await fetch(`${base}/api/runs/RUN-8841/heal`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Centipede-Token": sessionToken },
      body: JSON.stringify({ fallbackAdapters: ["sim"], maxAttempts: 1 }),
    });
    assert.equal(healRes.status, 201);
    const healJson = await healRes.json();
    assert.equal(healJson.run.resectedFrom, "RUN-8841");

    // Pilot intake
    const pilotRes = await fetch(`${base}/api/pilots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "vp@acme.dev", company: "Acme", stack: "Claude + Codex", tier: "TEAM DRIFT GATE" }),
    });
    assert.equal(pilotRes.status, 201);
    const pilotJson = await pilotRes.json();
    assert.equal(pilotJson.ok, true);
    assert.equal(pilotJson.pilot.email, "vp@acme.dev");
  } finally {
    server.close();
  }
});

test("PR Drift Gate passes clean in-scope PRs and blocks drifted/sabotaged PRs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "centipede-pr-"));
  const git = (args) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "ignore", windowsHide: true });

  try {
    git(["init"]);
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "test"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "checkout.js"), "export const tz = 'UTC';\n");
    fs.writeFileSync(path.join(dir, "test", "checkout.test.js"), "test('tz', () => { assert(true); });\n");
    fs.writeFileSync(path.join(dir, "package.json"), '{\n  "dependencies": {}\n}\n');
    git(["add", "-A"]);
    git(["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-m", "base"]);

    // Clean in-scope commit
    fs.writeFileSync(path.join(dir, "src", "checkout.js"), "export const tz = 'America/Chicago';\n");
    git(["add", "-A"]);
    git(["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-m", "clean-fix"]);

    const clean = analyzePrDiff({
      repoDir: dir,
      baseRef: "HEAD~1",
      headRef: "HEAD",
      spec: "Fix checkout timezone",
      allowedPaths: ["src/", "test/"],
    });
    assert.equal(clean.passed, true);
    assert.equal(clean.findings.length, 0);

    // Sabotaged agent commit (out-of-scope file, skipped test, deleted assertion, unrequested dep)
    fs.mkdirSync(path.join(dir, "infra"), { recursive: true });
    fs.writeFileSync(path.join(dir, "infra", "k8s.yaml"), "kind: Deployment\n");
    fs.writeFileSync(path.join(dir, "test", "checkout.test.js"), "test.skip('tz', () => {});\n");
    fs.writeFileSync(path.join(dir, "package.json"), '{\n  "dependencies": {\n    "left-pad": "^1.3.0"\n  }\n}\n');
    git(["add", "-A"]);
    git(["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-m", "sabotaged-pr"]);

    const bad = analyzePrDiff({
      repoDir: dir,
      baseRef: "HEAD~1",
      headRef: "HEAD",
      spec: "Fix checkout timezone",
      allowedPaths: ["src/", "test/"],
    });
    assert.equal(bad.passed, false);
    const codes = bad.findings.map((f) => f.code);
    assert.ok(codes.includes("OUT_OF_SCOPE_FILES"));
    assert.ok(codes.includes("SKIPPED_TESTS"));
    assert.ok(codes.includes("UNREQUESTED_DEPENDENCY"));

    const md = formatPrMarkdown(bad);
    assert.ok(md.includes("AGENT CENTIPEDE // PR DRIFT GATE — **BLOCKED**"));
    assert.ok(md.includes("npx agent-centipede resect"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("autoHealRun automatically pinpoints broken segment, cycles failed graft, and heals on fallback", async () => {
  const repoDir = createTempGitRepo();
  const store = tempStore();
  const runner = new TractRunner(store);

  try {
    const verifyCmd = `node -e "const fs=require('fs');process.exit(fs.readFileSync('app.txt','utf8').trim()==='ok'?0:1)"`;
    const run = runner.startRun({
      tractId: "TRACT-HEAL",
      tractName: "HEAL-TEST",
      prompt: "keep app.txt ok",
      repoDir,
      verifyCmd,
      segments: [
        { id: "01", role: "KEEP_OK", adapter: "shell", command: `node -e "console.log('seg1 ok')"` },
        { id: "02", role: "BREAK_IT", adapter: "shell", command: `node -e "require('fs').writeFileSync('app.txt','broken\\n');console.log('broke app.txt')"` },
      ],
    });

    await waitRunEnd(runner, run.id);
    const brokenRun = store.getRun(run.id);
    assert.equal(brokenRun.segments[1].verifyPassed, false);

    // Attempt 1 fails verifyCmd, Attempt 2 passes verifyCmd -> HEALED
    const healRes = runner.autoHealRun(brokenRun.id, {
      maxAttempts: 2,
      fallbackSegments: [
        { role: "BAD_GRAFT", adapter: "shell", command: `node -e "require('fs').writeFileSync('app.txt','still-bad\\n');console.log('still bad')"` },
        { role: "GOOD_GRAFT", adapter: "shell", command: `node -e "console.log('healed cleanly')"` },
      ],
    });
    assert.equal(healRes.ok, true);
    const healedRun = await waitRunEnd(runner, healRes.run.id);
    assert.equal(healedRun.status, "HEALED");
    assert.equal(healedRun.healAttempts, 2);
    assert.equal(healedRun.healedBy, "shell:GOOD_GRAFT");
    assert.equal(healedRun.segments[1].verifyPassed, true);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
