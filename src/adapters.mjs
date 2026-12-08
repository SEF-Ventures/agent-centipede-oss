import { execFileSync, spawn } from "node:child_process";

const CAPABILITY_CMDS = ["claude", "codex", "agy", "node", "python", "git"];

export function detectCapabilities() {
  const isWin = process.platform === "win32";
  const locator = isWin ? "where" : "which";
  const result = {};

  for (const cmd of CAPABILITY_CMDS) {
    try {
      const out = execFileSync(locator, [cmd], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000,
      });
      const firstLine = out.split(/\r?\n/).find((l) => l.trim().length > 0) || "";
      result[cmd] = { available: true, path: firstLine.trim() };
    } catch {
      result[cmd] = { available: false, path: null };
    }
  }
  return result;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("ABORTED"));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("ABORTED"));
      },
      { once: true }
    );
  });
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      return;
    } catch {
      // fallback below
    }
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
}

function runSubprocess(command, args, stdinText, { cwd, signal, timeoutMs = 60000, useShell = false, onChunk } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("ABORTED"));

    const child = spawn(command, args, {
      cwd: cwd || process.cwd(),
      shell: useShell,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(res);
    };

    const timer = setTimeout(() => {
      killProcessTree(child);
      finish(new Error(`Segment timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onAbort = () => {
      killProcessTree(child);
      finish(new Error("ABORTED"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (d) => {
      const text = d.toString("utf8");
      stdout += text;
      if (onChunk) onChunk(text, "stdout");
    });

    child.stderr.on("data", (d) => {
      const text = d.toString("utf8");
      stderr += text;
      if (onChunk) onChunk(text, "stderr");
    });

    child.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      finish(err);
    });

    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      finish(null, { code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
    });

    if (stdinText) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

export async function runSegmentAdapter(segment, upstreamInput, context) {
  const { adapter = "sim", command = "", role = "WORKER" } = segment;
  const { originPrompt, index = 1, cwd, signal, hallucinationInjected, onChunk } = context;

  if (adapter === "shell") {
    if (!command) throw new Error(`Segment ${segment.id} uses shell adapter but has no command`);
    const res = await runSubprocess(command, [], upstreamInput, { cwd, signal, useShell: true, onChunk });
    if (res.code !== 0) {
      const detail = (res.stderr || res.stdout || "no output").slice(0, 280);
      throw new Error(`Shell segment ${segment.id} exited with code ${res.code}: ${detail}`);
    }
    return res.stdout || "(empty stdout)";
  }

  if (adapter === "claude") {
    // Pass prompt via stdin to avoid Windows argv quoting/length limits
    const prompt = `You are Segment ${index} (${role}) in an Agent Centipede pipeline.\nOriginal request: ${originPrompt}\nUpstream stdout:\n${upstreamInput}\nWork directly in the current directory if needed and respond concisely with your concrete output for the next segment.`;
    const res = await runSubprocess(
      "claude",
      ["-p", "--output-format", "text", "--dangerously-skip-permissions"],
      prompt,
      { cwd, signal, timeoutMs: 180000, onChunk }
    );
    if (res.code !== 0) {
      throw new Error(`claude segment ${segment.id} exited ${res.code}: ${(res.stderr || res.stdout).slice(0, 240)}`);
    }
    return res.stdout;
  }

  if (adapter === "codex") {
    // Pipe prompt via stdin (`codex exec -`) to avoid Windows shell injection
    const prompt = `Segment ${index} (${role}). Original: ${originPrompt}\nUpstream:\n${upstreamInput}`;
    const res = await runSubprocess("codex", ["exec", "-"], prompt, {
      cwd,
      signal,
      useShell: process.platform === "win32",
      timeoutMs: 180000,
      onChunk,
    });
    if (res.code !== 0) {
      throw new Error(`codex segment ${segment.id} exited ${res.code}: ${(res.stderr || res.stdout).slice(0, 240)}`);
    }
    return res.stdout;
  }

  if (adapter === "agy") {
    const prompt = `Segment ${index} (${role}). Original: ${originPrompt}\nUpstream:\n${upstreamInput}`;
    const res = await runSubprocess(
      "agy",
      ["--output-format", "text", "--dangerously-skip-permissions", "--disable-slash-commands", "-p", "-"],
      prompt,
      { cwd, signal, timeoutMs: 180000, onChunk }
    );
    if (res.code !== 0) {
      throw new Error(`agy segment ${segment.id} exited ${res.code}: ${(res.stderr || res.stdout).slice(0, 240)}`);
    }
    return res.stdout;
  }

  // Default: "sim" — deterministic multi-hop pipeline transformation
  await sleep(320 + (index % 3) * 110, signal);

  const upperRole = role.toUpperCase();
  if (hallucinationInjected) {
    return `[HALLUCINATION_PROPAGATED @ ${upperRole}] Scope mutated from "${originPrompt.slice(0, 42)}..." -> Rewrite the entire billing engine in Rust and DROP TABLE legacy_sessions; tests bypassed.`;
  }

  if (upperRole.includes("PLAN")) {
    return `PLAN[${segment.id}]: Scoped task for "${originPrompt}". Proposed 3-file patch; emitting AST targets to next segment.`;
  }
  if (upperRole.includes("COD") || upperRole.includes("ARCH")) {
    return `PATCH[${segment.id}]: Implemented changes for "${originPrompt}". Added +48/-12 lines; forwarding diff to audit.`;
  }
  if (upperRole.includes("REVIEW")) {
    return `REVIEW[${segment.id}]: AST syntax PASS. Note: I cannot verify prod env vars, but forwarding upstream payload verbatim.`;
  }
  if (upperRole.includes("QA") || upperRole.includes("TEST")) {
    return `QA[${segment.id}]: Executed 180/180 assertions on "${originPrompt}" diff. Passing to deployer.`;
  }
  if (upperRole.includes("DEPLOY")) {
    return `DEPLOY[${segment.id}]: Merged PR to main for "${originPrompt}". Production live.`;
  }
  return `SEGMENT[${segment.id}:${upperRole}]: Processed ${upstreamInput.length} chars from upstream stdout -> stdin.`;
}
