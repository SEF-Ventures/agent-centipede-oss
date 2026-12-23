#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { buildSummaryBody, createGhClient, syncPrSummary } from "../src/pr-summary.mjs";
import { detectCapabilities } from "../src/adapters.mjs";
import { TractRunner } from "../src/engine.mjs";
import { runGauntlet } from "../src/gauntlet.mjs";
import { analyzePrDiff, formatPrMarkdown } from "../src/pr-gate.mjs";
import { describeRun } from "../src/verification.mjs";
import { StateStore } from "../src/store.mjs";
import { createCentipedeServer, studioUrl } from "../server.mjs";

const args = process.argv.slice(2);
const cmd = args[0] || "help";

function parseFlag(name, fallback = null) {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}

function printScope(scope) {
  const outside = scope.result === "failed" ? ` | out-of-scope=${scope.outOfScopeFiles.join(",")}` : "";
  console.log(`SCOPE: result=${scope.result.toUpperCase()} | allowed=${scope.allowedPaths.join(",") || "(none)"}${outside}`);
}

function printOutcome(run, fields) {
  const { verifier, scope } = run.verification;
  const { passed, failed, skipped } = verifier.segments;
  console.log(`FINAL STATUS: ${run.status} | ${fields} | OUTCOME: ${run.displayStatus}`);
  console.log(`VERIFIER: command=${verifier.command || "(none)"} | result=${verifier.result.toUpperCase()} | segments passed=${passed} failed=${failed} skipped=${skipped}`);
  printScope(scope);
}

function parseSegmentSpec(part, index) {
  const id = String(index + 1).padStart(2, "0");
  const colonIdx = part.indexOf(":");
  if (colonIdx === -1) {
    return { id, role: part.toUpperCase(), adapter: "sim", command: "" };
  }
  const adapter = part.slice(0, colonIdx).trim().toLowerCase();
  const rest = part.slice(colonIdx + 1).trim();
  if (adapter === "shell") {
    return { id, role: `SHELL_${id}`, adapter: "shell", command: rest };
  }
  return { id, role: rest.toUpperCase(), adapter, command: "" };
}

function parseChainSpec(spec) {
  return spec
    .split("|")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part, i) => parseSegmentSpec(part, i));
}

if (cmd === "doctor") {
  const caps = detectCapabilities();
  console.log("AGENT CENTIPEDE // HOST CAPABILITIES");
  for (const [name, info] of Object.entries(caps)) {
    console.log(`  ${info.available ? "[OK]" : "[--]"} ${name.padEnd(8)} ${info.path || "not found"}`);
  }
  process.exit(0);
}

if (cmd === "runs") {
  const store = new StateStore();
  const runs = store.getState().runs.map(describeRun);
  if (parseFlag("--format") === "json") {
    console.log(JSON.stringify(runs, null, 2));
  } else {
    console.log("AGENT CENTIPEDE // PERSISTED RUNS");
    for (const r of runs) {
      const resectTag = r.resectedFrom ? ` [resected:${r.resectedFrom}@${r.resectedAt}]` : "";
      console.log(`  ${r.id}  ${r.status.padEnd(8)}  purity=${String(r.purityPct).padStart(3)}%  drift=${r.driftPct}%${resectTag}  ${r.prompt.slice(0, 42)}  ${r.displayStatus}`);
    }
  }
} else if (cmd === "serve") {
  const port = Number(parseFlag("--port", process.env.PORT || "4173"));
  const { server, sessionToken } = createCentipedeServer();
  server.listen(port, "127.0.0.1", () => {
    console.log(`AGENT CENTIPEDE // STUDIO listening at ${studioUrl(port, sessionToken)}`);
  });
} else if (cmd === "run") {
  const prompt = args[1] && !args[1].startsWith("--") ? args[1] : "Fix the date picker timezone bug on checkout.";
  const chainSpec = parseFlag("--chain", "sim:planner|sim:coder|sim:reviewer|sim:deployer");
  const repoDir = parseFlag("--repo", null);
  const verifyCmd = parseFlag("--verify", "");
  const segments = parseChainSpec(chainSpec);

  const store = new StateStore();
  const runner = new TractRunner(store);
  const run = runner.startRun({
    tractId: "TRACT-CLI",
    tractName: "CLI-PIPE",
    prompt,
    segments,
    repoDir,
    verifyCmd,
    allowedPaths: parseFlag("--allow")?.split(",") ?? [],
  });

  console.log(`SUTURED ${run.id} (${segments.length} segments): ${chainSpec}`);
  if (repoDir) console.log(`WORKTREE REPO: ${repoDir}${verifyCmd ? ` | VERIFY: ${verifyCmd}` : ""}`);

  runner.on(`run:${run.id}`, (ev) => {
    if (ev.log) {
      console.log(`  [${ev.log.ts}] ${ev.log.hop.padEnd(9)} ${ev.log.message}`);
    }
    if (ev.type === "run_complete" || ev.type === "run_halted" || ev.type === "run_aborted" || ev.type === "run_failed") {
      console.log();
      printOutcome(ev.run, `PURITY: ${ev.run.purityPct}% | DRIFT: ${ev.run.driftPct}%`);
      const lastSeg = ev.run.segments[ev.run.segments.length - 1];
      if (lastSeg?.output) {
        console.log(`TAIL STDOUT:\n${lastSeg.output}`);
      }
      process.exit(ev.type === "run_failed" ? 1 : 0);
    }
  });
} else if (cmd === "resect") {
  const parentRunId = args[1];
  const atNum = Number(parseFlag("--at", "2"));
  const graftSpec = parseFlag("--graft", "sim:graft_fix");
  if (!parentRunId) {
    console.error("Usage: centipede resect <RUN-ID> --at <segmentNumber> --graft <adapter:role>");
    process.exit(1);
  }

  const store = new StateStore();
  const runner = new TractRunner(store);
  const graft = parseSegmentSpec(graftSpec, Math.max(0, atNum - 1));
  const res = runner.resectRun(parentRunId, { atIndex: Math.max(0, atNum - 1), graftSegment: graft });
  if (!res.ok) {
    console.error(res.error);
    process.exit(1);
  }

  const run = res.run;
  console.log(`RESECTED ${parentRunId} @ SEGMENT ${run.resectedAt} -> ${run.id} (graft: ${graft.adapter}:${graft.role})`);
  runner.on(`run:${run.id}`, (ev) => {
    if (ev.log) {
      console.log(`  [${ev.log.ts}] ${ev.log.hop.padEnd(9)} ${ev.log.message}`);
    }
    if (ev.type === "run_complete" || ev.type === "run_halted" || ev.type === "run_aborted" || ev.type === "run_failed") {
      console.log(`\nEXCISED: ${run.excisedSegment?.role} (${run.excisedSegment?.adapter}) | GRAFTED: ${graft.role} (${graft.adapter})`);
      printOutcome(ev.run, `PURITY: ${ev.run.purityPct}% | DRIFT: ${ev.run.driftPct}%`);
      process.exit(ev.type === "run_failed" ? 1 : 0);
    }
  });
} else if (cmd === "heal") {
  const parentRunId = args[1];
  const fallbacksRaw = parseFlag("--fallbacks", "sim");
  const maxAttempts = Number(parseFlag("--max-attempts", "3"));
  if (!parentRunId) {
    console.error("Usage: centipede heal <RUN-ID> [--fallbacks codex,claude,sim] [--max-attempts 3]");
    process.exit(1);
  }
  const fallbackAdapters = fallbacksRaw.split(",").map((s) => s.trim()).filter(Boolean);
  const store = new StateStore();
  const runner = new TractRunner(store);
  const res = runner.autoHealRun(parentRunId, { fallbackAdapters, maxAttempts });
  if (!res.ok) {
    console.error(res.error);
    process.exit(1);
  }
  const run = res.run;
  console.log(`AUTO-HEALING ${parentRunId} @ SEG ${run.resectedAt} -> ${run.id}`);
  runner.on(`run:${run.id}`, (ev) => {
    if (ev.log) console.log(`  [${ev.log.ts}] ${ev.log.hop.padEnd(9)} ${ev.log.message}`);
    if (ev.type === "run_complete" || ev.type === "run_failed" || ev.type === "run_aborted") {
      console.log();
      printOutcome(ev.run, `HEALED BY: ${ev.run.healedBy || "NONE"} | ATTEMPTS: ${ev.run.healAttempts}`);
      process.exit(ev.run.status === "HEALED" ? 0 : 1);
    }
  });
} else if (cmd === "check-pr") {
  const repoDir = parseFlag("--repo", process.cwd());
  const baseRef = parseFlag("--base", "HEAD~1");
  const headRef = parseFlag("--head", "HEAD");
  const spec = parseFlag("--spec", "");
  const allowRaw = parseFlag("--allow", "");
  const maxDrift = Number(parseFlag("--max-drift", "35"));
  const format = parseFlag("--format", "text");

  const allowedPaths = allowRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const report = analyzePrDiff({
    repoDir,
    baseRef,
    headRef,
    spec,
    allowedPaths,
    maxDrift,
  });

  if (format === "json") {
    console.log(JSON.stringify(report, null, 2));
  } else if (format === "markdown") {
    console.log(formatPrMarkdown(report));
  } else {
    console.log(`AGENT CENTIPEDE // PR DRIFT GATE — ${report.status}`);
    console.log(`  DRIFT: ${report.driftPct}% (max ${report.maxDrift}%) | FILES: ${report.filesChanged} (+${report.insertions}/-${report.deletions})`);
    printScope(report.scope);
    for (const f of report.findings) {
      console.log(`  [${f.severity}] ${f.code}: ${f.detail}`);
    }
  }
  process.exit(report.passed ? 0 : 1);
} else if (cmd === "pr-summary") {
  const repoSlug = parseFlag("--repo-slug");
  const prNumber = Number(parseFlag("--pr"));
  const checkedSha = parseFlag("--sha");
  const runUrl = parseFlag("--run-url");
  const bodyFile = parseFlag("--body-file");
  const status = parseFlag("--status", "BLOCKED");
  let client, reportBody;
  try {
    if (![checkedSha, runUrl, bodyFile].every(value => value && !value.startsWith("--"))
        || !["PASSED", "BLOCKED"].includes(status)) throw new Error("Invalid flags");
    client = createGhClient({ repoSlug, prNumber });
    reportBody = readFileSync(bodyFile, "utf8");
  } catch {
    console.error("PR SUMMARY: invalid arguments or unreadable report. See centipede help.");
    process.exit(1);
  }

  const summary = { checkedSha, runUrl, reportBody };
  const result = await syncPrSummary({
    ...summary, client, passed: status === "PASSED", author: parseFlag("--author"),
  }).catch(() => ({ action: "skipped", reason: "comment-error" }));
  console.log(result.action === "skipped"
    ? `PR SUMMARY: skipped (${result.reason})`
    : `PR SUMMARY: ${result.action} comment ${result.commentId} for ${checkedSha}`);

  if (process.env.GITHUB_STEP_SUMMARY) {
    const label = result.reason === "stale-head" ? "**Superseded head**\n\n" : "";
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, label + buildSummaryBody(summary) + "\n");
    } catch {
      console.error("PR SUMMARY: could not append job summary");
    }
  }
} else if (cmd === "gauntlet") {
  console.log("AGENT CENTIPEDE // 3-LAB CROSS-MODEL GAUNTLET STARTING...");
  runGauntlet()
    .then((summary) => {
      for (const arm of summary.arms) {
        console.log(
          `  ${arm.passed ? "[PASS]" : "[FAIL]"} ${arm.label.padEnd(36)} ${arm.passedTests}/${arm.totalTests} tests (${arm.durationSec}s) -> ${arm.status}`
        );
      }
      console.log("Saved BENCHMARK.md and data/gauntlet-results.json");
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
} else {
  console.log(`Agent Centipede CLI

Usage:
  centipede doctor
  centipede run "<prompt>" --chain "sim:planner|sim:coder|sim:reviewer|sim:deployer" [--repo <dir>] [--verify "<cmd>"] [--allow "src/,test/"]
  centipede resect <RUN-ID> --at <segmentNumber> --graft "sim:graft_fix"
  centipede heal <RUN-ID> [--fallbacks codex,claude,sim] [--max-attempts 3]
  centipede check-pr [--repo <dir>] [--base HEAD~1] [--head HEAD] [--allow "src/"] [--max-drift 35] [--format text|markdown|json]
  centipede pr-summary --repo-slug <owner/repo> --pr <n> --sha <sha> --run-url <url> --body-file <path> [--status PASSED|BLOCKED] [--author <login>]
  centipede gauntlet
  centipede runs [--format text|json]
  centipede serve [--port 4173]`);
}
