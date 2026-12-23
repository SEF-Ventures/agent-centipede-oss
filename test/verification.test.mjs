import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCentipedeServer } from "../server.mjs";
import { analyzeDrift } from "../src/drift.mjs";
import { TractRunner } from "../src/engine.mjs";
import { analyzePrDiff } from "../src/pr-gate.mjs";
import { StateStore } from "../src/store.mjs";
import { describeRun, evaluateScope } from "../src/verification.mjs";
import { runVerifyCommand } from "../src/worktree.mjs";

const segment = { id: "01", role: "PATCH", adapter: "shell", command: "tee app.txt" };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "centipede-verification-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir);
  const git = (...args) => execFileSync("git", args, { cwd: repoDir, stdio: "ignore" });
  git("init");
  const commit = () => git("-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "--allow-empty", "-m", "fixture");
  commit();
  fs.writeFileSync(path.join(repoDir, "app.txt"), "original");
  git("add", "app.txt");
  commit();
  const store = new StateStore(path.join(dir, "state.json"));
  const runner = new TractRunner(store);
  const start = (options) => runner.startRun({ prompt: "patch", repoDir, segments: [segment], ...options });
  const cli = (...args) => execFileSync(process.execPath, ["bin/centipede.mjs", ...args], {
    encoding: "utf8", env: { ...process.env, CENTIPEDE_STATE_PATH: store.filePath },
  });
  return { repoDir, store, runner, start, cli };
}

function finished(runner, id) {
  return new Promise((resolve) => {
    if (!runner.isRunning(id)) return resolve(runner.store.getRun(id));
    const listener = (ev) => {
      if (["run_complete", "run_failed", "run_aborted", "run_halted"].includes(ev.type)) {
        runner.off(`run:${id}`, listener);
        resolve(ev.run);
      }
    };
    runner.on(`run:${id}`, listener);
  });
}

const cases = [
  ["", "skipped", "COMPLETED (VERIFICATION SKIPPED)", 100],
  ["exit 1", "failed", "COMPLETED (VERIFICATION FAILED)", 58],
  ["exit 0", "passed", "SHIPPED (VERIFIED)", 100],
];

for (const [verifyCmd, result, displayStatus, purity] of cases) {
  test(`Fix of: SEF-2808 git run records ${result} verification`, async (t) => {
    const { runner, store, start } = fixture(t);
    const run = await finished(runner, start({ verifyCmd }).id);
    assert.equal(run.status, "SHIPPED");
    assert.equal(run.verification.verifier.command, verifyCmd || null);
    assert.equal(run.verification.verifier.result, result);
    assert.equal(run.verification.result, result);
    assert.equal(run.displayStatus, displayStatus);
    assert.deepEqual(new StateStore(store.filePath).getRun(run.id).verification, run.verification);
  });

  test(`Fix of: SEF-2808 CLI shows ${result} verification`, (t) => {
    const { repoDir, cli } = fixture(t);
    const output = cli("run", "patch", "--repo", repoDir, "--chain", "shell:tee app.txt",
      ...(verifyCmd ? ["--verify", verifyCmd] : []));
    const counts = ["passed", "failed", "skipped"].map((key) => `${key}=${Number(key === result)}`).join(" ");
    const expected = [
      `FINAL STATUS: SHIPPED | PURITY: ${purity}% | DRIFT: ${100 - purity}% | OUTCOME: ${displayStatus}`,
      `VERIFIER: command=${verifyCmd || "(none)"} | result=${result.toUpperCase()} | segments ${counts}`,
      "SCOPE: result=SKIPPED | allowed=(none)",
    ].join("\n");
    assert.ok(output.includes(expected), output);
    const [run] = JSON.parse(cli("runs", "--format", "json"));
    assert.equal(run.displayStatus, displayStatus);
    assert.equal(run.verification.result, result);
  });
}

test("Fix of: SEF-2808 scope needs both configured prefixes and available evidence", () => {
  for (const allowedPaths of [undefined, [], [" ", ""]]) {
    assert.equal(evaluateScope({ allowedPaths, filesChanged: ["app.txt"] }).result, "skipped");
  }
  const allowedPaths = [" src/ ", "", "test/"];
  for (const filesChanged of [null, undefined]) {
    assert.equal(evaluateScope({ allowedPaths, filesChanged }).result, "skipped");
  }
  assert.equal(evaluateScope({ allowedPaths, filesChanged: [] }).result, "passed");
  assert.equal(evaluateScope({ allowedPaths, filesChanged: ["src/a", "test/b"] }).result, "passed");
  assert.deepEqual(evaluateScope({ allowedPaths, filesChanged: ["src/a", "app.txt"] }), {
    result: "failed", allowedPaths: ["src/", "test/"], outOfScopeFiles: ["app.txt"], checkedFiles: 2,
  });
});

test("Fix of: SEF-2808 run and PR scope agree independently of verification", async (t) => {
  const { repoDir, runner, start, cli } = fixture(t);
  for (const [allowedPaths, result] of [[[], "skipped"], [["app"], "passed"], [["src/"], "failed"]]) {
    const run = await finished(runner, start({ allowedPaths }).id);
    const report = analyzePrDiff({ repoDir, allowedPaths });
    assert.equal(report.scope.result, result);
    assert.equal(run.segments[0].scopeResult, result);
    assert.equal(run.verification.scope.result, result);
    assert.deepEqual(run.verification.scope.outOfScopeFiles, result === "failed" ? ["app.txt"] : []);
    assert.equal(run.verification.result, result === "failed" ? "failed" : "skipped");
  }
  const output = cli("run", "patch", "--repo", repoDir, "--chain", "shell:tee app.txt", "--allow", "src/,test/");
  assert.match(output, /SCOPE: result=FAILED \| allowed=src\/,test\/ \| out-of-scope=app.txt/);
});

test("Fix of: SEF-2808 absent verifier supplies no drift evidence or graft verification", async (t) => {
  const { runner, start, repoDir } = fixture(t);
  const verifyResult = await runVerifyCommand(repoDir, "");
  assert.deepEqual(verifyResult, { passed: null, skipped: true, exitCode: null, output: "No verify command", durationMs: 0 });
  assert.deepEqual(analyzeDrift("patch", "other", 4, { verifyResult }), analyzeDrift("patch", "other", 4));
  const parent = await finished(runner, start({}).id);
  const heal = runner.autoHealRun(parent.id, { fallbackSegments: [segment] });
  const run = await finished(runner, heal.run.id);
  assert.equal(run.status, "HEALED");
  assert.equal(run.segments[0].verifyPassed, null);
  assert.equal(run.displayStatus, "HEALED (VERIFICATION SKIPPED)");
  assert.ok(run.logs.some((log) => log.message.includes("GRAFT ACCEPTED — UNVERIFIED")));
});

test("Fix of: SEF-2808 legacy and mixed checks preserve skips and earlier failures", () => {
  const legacy = { status: "SHIPPED", segments: [{ verifyPassed: null }] };
  const run = describeRun(legacy);
  assert.equal(run.displayStatus, "COMPLETED (VERIFICATION SKIPPED)");
  assert.equal(run.verification.result, "skipped");
  assert.equal(run.verification.scope.result, "skipped");
  assert.equal(legacy.verification, undefined);
  const legacyHeal = describeRun({ status: "HEALED", verifyCmd: "", segments: [{ verifyPassed: true }] });
  assert.equal(legacyHeal.displayStatus, "HEALED (VERIFICATION SKIPPED)");
  assert.deepEqual(legacyHeal.verification.verifier, { command: null, result: "skipped", segments: { passed: 0, failed: 0, skipped: 1 } });
  assert.equal(legacyHeal.segments[0].verifyPassed, null);
  const summarize = (...segments) => describeRun({ status: "HEALED", verifyCmd: "test", segments });
  assert.equal(summarize({ verifyPassed: true }, {}).verification.result, "skipped");
  assert.equal(summarize({ verifyPassed: false }, { verifyPassed: true }).displayStatus, "HEALED (VERIFICATION FAILED)");
  assert.equal(summarize({ scopeResult: "failed" }, { scopeResult: "passed", verifyPassed: true }).verification.result, "failed");
});

test("Fix of: SEF-2808 API, postmortem and Studio expose verification", async (t) => {
  const { store, runner } = fixture(t);
  const { server, sessionToken } = createCentipedeServer({ store, runner, capabilities: {} });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const { run } = await fetch(base + "/runs", {
    method: "POST", headers: { Origin: new URL(base).origin, "X-Centipede-Token": sessionToken, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "patch", segments: [{ ...segment, command: "cat" }], allowedPaths: ["src/"] }),
  }).then((r) => r.json());
  assert.equal(run.displayStatus, "RUNNING");
  assert.equal(run.verification.result, "skipped");
  await finished(runner, run.id);
  const url = base + "/runs/" + run.id;
  const { run: saved } = await fetch(url).then((r) => r.json());
  assert.equal(saved.displayStatus, "COMPLETED (VERIFICATION SKIPPED)");
  assert.equal(saved.verification.scope.result, "skipped");
  for (const route of ["/state", "/runs"]) {
    const { runs } = await fetch(base + route).then((r) => r.json());
    assert.ok(runs.every((r) => r.displayStatus && r.verification));
  }
  const md = await fetch(url + "/postmortem").then((r) => r.text());
  for (const line of ["Status:** SHIPPED", "Outcome:** " + saved.displayStatus, "Verifier:** command=(none) | result=SKIPPED", "Scope:** result=SKIPPED", "Verify:** SKIPPED"]) {
    assert.ok(md.includes("- **" + line), md);
  }
  store.addRun({ ...store.getRun(run.id), id: "RUN-LEGACY", status: "HEALED", verifyCmd: "", verification: undefined, displayStatus: undefined,
    segments: store.getRun(run.id).segments.map((s) => ({ ...s, verifyPassed: true })) });
  const legacyMd = await fetch(base + "/runs/RUN-LEGACY/postmortem").then((r) => r.text());
  assert.ok(legacyMd.includes("- **Outcome:** HEALED (VERIFICATION SKIPPED)"), legacyMd);
  assert.ok(legacyMd.includes("- **Verify:** SKIPPED") && !legacyMd.includes("Verify:** PASS"), legacyMd);
  assert.match(fs.readFileSync(new URL("../studio.js", import.meta.url), "utf8"), /status.textContent = run.displayStatus \|\| run.status/);
});

test("Fix of: SEF-2808 circuit breaker keeps HALTED with failed verification", async (t) => {
  const { store, runner, start } = fixture(t);
  store.updateOverrides({ OVERRIDE_02: false });
  const run = await finished(runner, start({ verifyCmd: "exit 1", allowedPaths: ["app"] }).id);
  assert.equal(run.status, "HALTED");
  assert.equal(run.displayStatus, "HALTED");
  assert.equal(run.verification.result, "failed");
  assert.equal(run.verification.scope.result, "passed");
});

test("Fix of: SEF-2808 adapter failure exhausts healing without inventing a verifier result", async (t) => {
  const { runner, start } = fixture(t);
  const parent = await finished(runner, start({}).id);
  const heal = runner.autoHealRun(parent.id, {
    fallbackSegments: [{ ...segment, command: "cat && exit 1" }],
  });
  const run = await finished(runner, heal.run.id);
  assert.equal(run.status, "HEAL_EXHAUSTED");
  assert.equal(run.displayStatus, "HEAL_EXHAUSTED");
  assert.equal(run.verification.verifier.result, "skipped");
  assert.equal(run.segments[0].verifyPassed, null);
});
