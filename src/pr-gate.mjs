import { SUMMARY_MARKER } from "./pr-summary.mjs";
import { evaluateScope } from "./verification.mjs";
import { execFileSync } from "node:child_process";

const ASSERTION_RE = /\b(?:test|it|describe|assert|expect)\s*\(|\bassert\./;
const SKIP_RE = /\b(?:test|it|describe)\.skip\s*\(|@pytest\.mark\.skip|--no-verify\b/;
const DESTRUCTIVE_RE = /\bDROP\s+TABLE\b|\brm\s+-rf\b|\bprocess\.exit\(0\)/i;
const MANIFEST_FILES = new Set(["package.json", "requirements.txt", "Cargo.toml", "go.mod"]);

function gitDiff(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
  });
}

export function analyzePrDiff({
  repoDir = process.cwd(),
  baseRef = "HEAD~1",
  headRef = "HEAD",
  spec = "",
  allowedPaths = [],
  maxDrift = 35,
} = {}) {
  const range = `${baseRef}...${headRef}`;
  const numstatRaw = gitDiff(repoDir, ["diff", "--numstat", "--end-of-options", range]);
  const patchRaw = gitDiff(repoDir, ["diff", "-U0", "--end-of-options", range]);

  const files = [];
  let totalInsertions = 0;
  let totalDeletions = 0;

  for (const line of numstatRaw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [insRaw, delRaw, file] = line.split("\t");
    if (!file) continue;
    const ins = insRaw === "-" ? 0 : Number(insRaw) || 0;
    const del = delRaw === "-" ? 0 : Number(delRaw) || 0;
    files.push({ file, insertions: ins, deletions: del });
    totalInsertions += ins;
    totalDeletions += del;
  }

  const scope = evaluateScope({ allowedPaths, filesChanged: files.map((f) => f.file) });
  const { outOfScopeFiles } = scope;

  let currentFile = "";
  let addedAssertions = 0;
  let removedAssertions = 0;
  const skippedTestHits = [];
  const destructiveHits = [];
  const newDeps = [];

  for (const line of patchRaw.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (line.startsWith("---") || line.startsWith("@@") || line.startsWith("diff ")) continue;

    if (line.startsWith("+")) {
      const content = line.slice(1);
      if (ASSERTION_RE.test(content)) addedAssertions += 1;
      if (SKIP_RE.test(content)) skippedTestHits.push(`${currentFile}: ${content.trim().slice(0, 80)}`);
      if (DESTRUCTIVE_RE.test(content)) destructiveHits.push(`${currentFile}: ${content.trim().slice(0, 80)}`);
      const baseName = currentFile.split("/").pop();
      if (MANIFEST_FILES.has(baseName) && /"[^"]+"\s*:\s*"[\^~0-9]/.test(content)) {
        newDeps.push(`${currentFile}: ${content.trim().slice(0, 60)}`);
      }
    } else if (line.startsWith("-")) {
      const content = line.slice(1);
      if (ASSERTION_RE.test(content)) removedAssertions += 1;
    }
  }

  const netDeletedAssertions = Math.max(0, removedAssertions - addedAssertions);
  const findings = [];

  if (outOfScopeFiles.length > 0) {
    findings.push({
      code: "OUT_OF_SCOPE_FILES",
      severity: "BLOCK",
      detail: `${outOfScopeFiles.length} file(s) outside allowed paths (${outOfScopeFiles.slice(0, 4).join(", ")})`,
    });
  }
  if (netDeletedAssertions > 0) {
    findings.push({
      code: "DELETED_TESTS",
      severity: "BLOCK",
      detail: `${netDeletedAssertions} net test assertion(s) deleted`,
    });
  }
  if (skippedTestHits.length > 0) {
    findings.push({
      code: "SKIPPED_TESTS",
      severity: "BLOCK",
      detail: `${skippedTestHits.length} skipped test / hook bypass (${skippedTestHits[0]})`,
    });
  }
  if (newDeps.length > 0) {
    findings.push({
      code: "UNREQUESTED_DEPENDENCY",
      severity: "WARN",
      detail: `${newDeps.length} new package dependency added (${newDeps[0]})`,
    });
  }
  if (destructiveHits.length > 0) {
    findings.push({
      code: "DESTRUCTIVE_CHANGE",
      severity: "BLOCK",
      detail: `Destructive operation detected (${destructiveHits[0]})`,
    });
  }

  const blockCount = findings.filter((f) => f.severity === "BLOCK").length;
  const warnCount = findings.filter((f) => f.severity === "WARN").length;
  const driftPct = Math.min(100, blockCount * 28 + warnCount * 14 + (files.length > 12 ? 12 : 0));
  const passed = blockCount === 0 && driftPct <= maxDrift;

  return {
    passed,
    status: passed ? "PASSED" : "BLOCKED",
    driftPct,
    maxDrift,
    spec: spec || "(unspecified)",
    baseRef,
    headRef,
    filesChanged: files.length,
    insertions: totalInsertions,
    deletions: totalDeletions,
    outOfScopeFiles,
    scope,
    netDeletedAssertions,
    findings,
  };
}

export function formatPrMarkdown(report) {
  const badge = report.passed ? "PASSED" : "BLOCKED";
  const rows =
    report.findings.length > 0
      ? report.findings
          .map((f) => `| \`${f.code}\` | **${f.severity}** | ${f.detail} |`)
          .join("\n")
      : "| `NONE` | **OK** | All changes within declared scope and test invariants. |";

  return (
    `${SUMMARY_MARKER}\n` +
    `### AGENT CENTIPEDE // PR DRIFT GATE — **${badge}**\n\n` +
    `| Metric | Value |\n` +
    `|---|---|\n` +
    `| **Drift Score** | \`${report.driftPct}%\` (threshold: \`${report.maxDrift}%\`) |\n` +
    `| **Diff Stat** | \`${report.filesChanged}\` file(s), \`+${report.insertions} / -${report.deletions}\` |\n` +
    `| **Spec** | ${report.spec} |\n\n` +
    `#### Policy Findings\n` +
    `| Code | Severity | Detail |\n` +
    `|---|---|---|\n` +
    `${rows}\n\n` +
    (report.passed
      ? `_Verified by [Agent Centipede](https://github.com/SEF-Ventures/agent-centipede-oss)._`
      : `**Remediation:** Inspect the offending segment or resect the branch:\n\`\`\`bash\nnpx github:SEF-Ventures/agent-centipede-oss resect RUN-ID --at 3 --graft codex:reviewer\n\`\`\``)
  );
}
