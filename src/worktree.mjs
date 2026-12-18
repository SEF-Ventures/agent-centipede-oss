import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function gitSync(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
}

export function isGitRepo(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  try {
    return gitSync(dir, ["rev-parse", "--is-inside-work-tree"]) === "true";
  } catch {
    return false;
  }
}

export function createRunWorktree(repoDir, runId, startRef = "HEAD") {
  const safeId = String(runId).replace(/[^a-zA-Z0-9_-]/g, "_");
  const worktreeDir = path.join(os.tmpdir(), `centipede-wt-${safeId}-${Date.now()}`);
  try {
    gitSync(repoDir, ["worktree", "prune"]);
  } catch {
    // ignore prune errors
  }
  const baseSha = gitSync(repoDir, ["rev-parse", startRef]);
  gitSync(repoDir, ["worktree", "add", "--detach", worktreeDir, baseSha]);
  return { worktreeDir, baseSha };
}

export function commitCheckpoint(worktreeDir, segId, role, parentSha = null) {
  gitSync(worktreeDir, ["add", "-A"]);
  const msg = `centipede(seg-${segId}): ${role}`;
  gitSync(worktreeDir, [
    "-c", "user.name=Agent Centipede",
    "-c", "user.email=centipede@localhost",
    "commit", "--allow-empty", "-m", msg,
  ]);

  const commitSha = gitSync(worktreeDir, ["rev-parse", "HEAD"]);
  const diffBase = parentSha || "HEAD~1";
  let numstat = null;
  let diffPatch = "";
  try {
    numstat = gitSync(worktreeDir, ["diff", "--numstat", diffBase, commitSha]);
    diffPatch = gitSync(worktreeDir, ["diff", "-U2", diffBase, commitSha]);
  } catch {
    numstat = null;
    diffPatch = "";
  }

  const filesChanged = [];
  let insertions = 0;
  let deletions = 0;
  for (const line of (numstat ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [insRaw, delRaw, file] = line.split("\t");
    if (!file) continue;
    filesChanged.push(file);
    insertions += insRaw === "-" ? 0 : Number(insRaw) || 0;
    deletions += delRaw === "-" ? 0 : Number(delRaw) || 0;
  }

  const diffStat =
    filesChanged.length > 0
      ? `${filesChanged.length} file(s), +${insertions}/-${deletions}`
      : "0 files changed";

  return {
    commitSha,
    diffStat,
    diffPatch: diffPatch.slice(0, 6000),
    filesChanged: numstat === null ? null : filesChanged,
    insertions,
    deletions,
  };
}

export function runVerifyCommand(cwd, verifyCmd, signal) {
  return new Promise((resolve) => {
    if (!verifyCmd) {
      return resolve({ passed: null, skipped: true, exitCode: null, output: "No verify command", durationMs: 0 });
    }
    if (signal?.aborted) {
      return resolve({ passed: false, exitCode: 130, output: "ABORTED", durationMs: 0 });
    }

    const t0 = Date.now();
    const child = spawn(verifyCmd, [], {
      cwd,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let out = "";
    const append = (d) => {
      if (out.length < 4000) out += d.toString("utf8");
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);

    const onAbort = () => {
      if (process.platform === "win32" && child.pid) {
        try {
          execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        } catch {
          child.kill("SIGTERM");
        }
      } else {
        child.kill("SIGTERM");
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      resolve({
        passed: code === 0,
        exitCode: code ?? 1,
        output: out.trim(),
        durationMs: Math.max(1, Date.now() - t0),
      });
    });

    child.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      resolve({
        passed: false,
        exitCode: 1,
        output: err?.message || "Verify spawn failed",
        durationMs: Math.max(1, Date.now() - t0),
      });
    });
  });
}

export function cleanupWorktree(repoDir, worktreeDir) {
  if (!repoDir || !worktreeDir) return;
  try {
    gitSync(repoDir, ["worktree", "remove", "--force", worktreeDir]);
  } catch {
    try {
      fs.rmSync(worktreeDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  try {
    gitSync(repoDir, ["worktree", "prune"]);
  } catch {
    // ignore
  }
}
