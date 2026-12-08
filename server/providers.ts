import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import type { AgentDescriptor, ProviderId, ProviderStatus } from "./types.js";

const PROVIDER_META: Record<ProviderId, { label: string; bin: string }> = {
  agy: { label: "Antigravity (Gemini 4 Neon)", bin: "agy" },
  codex: { label: "Codex CLI", bin: "codex" },
  claude: { label: "Claude Code", bin: "claude" },
  pwsh: { label: "PowerShell 7", bin: "pwsh" },
};

function resolveBinary(bin: string): string | null {
  const result = spawnSync("where.exe", [bin], { encoding: "utf8" });
  if (result.status !== 0 || !result.stdout) return null;
  const lines = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  // Prefer .exe over .ps1/.cmd when available
  return lines.find((line) => line.toLowerCase().endsWith(".exe")) ?? lines[0] ?? null;
}

export function detectProviders(): ProviderStatus[] {
  return (Object.keys(PROVIDER_META) as ProviderId[]).map((id) => {
    const meta = PROVIDER_META[id];
    const resolved = resolveBinary(meta.bin);
    return {
      id,
      label: meta.label,
      available: Boolean(resolved),
      path: resolved,
    };
  });
}

export interface ExecutionOptions {
  agent: AgentDescriptor;
  prompt: string;
  cwd: string;
  onChunk: (chunk: string) => void;
  timeoutMs?: number;
}

export interface RunningProcess {
  cancel: () => void;
  promise: Promise<{ exitCode: number | null; output: string; error: string | null }>;
}

export function runProviderProcess(options: ExecutionOptions): RunningProcess {
  const { agent, prompt, cwd, onChunk, timeoutMs = 15 * 60_000 } = options;
  const workingDir = fs.existsSync(cwd) ? cwd : process.cwd();
  const fullPrompt = agent.systemPrompt.trim()
    ? `${agent.systemPrompt.trim()}\n\n---\n\nTask:\n${prompt}`
    : prompt;

  let command = "";
  let args: string[] = [];
  let stdinText: string | null = null;

  if (agent.provider === "pwsh") {
    const exe = resolveBinary("pwsh") ?? resolveBinary("powershell") ?? "powershell.exe";
    const encoded = Buffer.from(prompt, "utf16le").toString("base64");
    command = exe;
    args = ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded];
  } else if (agent.provider === "agy") {
    const exe = resolveBinary("agy");
    if (!exe) {
      return immediateFailure("agy CLI not found on PATH");
    }
    command = exe;
    args = ["-p", fullPrompt, "--output-format", "text", "--mode", "accept-edits"];
    if (agent.model?.trim()) args.push("--model", agent.model.trim());
    if (agent.effort?.trim()) args.push("--effort", agent.effort.trim());
  } else if (agent.provider === "claude") {
    const exe = resolveBinary("claude");
    if (!exe) {
      return immediateFailure("claude CLI not found on PATH");
    }
    command = exe;
    args = ["-p", fullPrompt];
    if (agent.model?.trim()) args.push("--model", agent.model.trim());
  } else if (agent.provider === "codex") {
    const exe = resolveBinary("codex");
    if (!exe) {
      return immediateFailure("codex CLI not found on PATH");
    }
    if (exe.toLowerCase().endsWith(".exe")) {
      command = exe;
      args = ["exec", "-"];
    } else {
      command = "cmd.exe";
      args = ["/d", "/s", "/c", "codex", "exec", "-"];
    }
    stdinText = fullPrompt;
  }

  let child: ChildProcess | null = null;
  let cancelled = false;

  const promise = new Promise<{ exitCode: number | null; output: string; error: string | null }>((resolve) => {
    let output = "";
    let settled = false;

    child = spawn(command, args, {
      cwd: workingDir,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      if (!settled && child && !child.killed) {
        child.kill();
        finish(null, `Execution timed out after ${Math.round(timeoutMs / 1000)}s`);
      }
    }, timeoutMs);

    const finish = (exitCode: number | null, error: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, output, error });
    };

    const append = (buf: Buffer) => {
      const text = buf.toString("utf8");
      output += text;
      onChunk(text);
    };

    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    child.once("error", (err) => {
      finish(null, err.message);
    });

    child.once("close", (code) => {
      if (cancelled) {
        finish(code, "Cancelled by operator");
      } else if (code !== 0) {
        finish(code, `Process exited with code ${code ?? "null"}`);
      } else {
        finish(code, null);
      }
    });

    if (stdinText !== null && child.stdin) {
      child.stdin.write(stdinText);
      child.stdin.end();
    } else {
      child.stdin?.end();
    }
  });

  return {
    cancel: () => {
      cancelled = true;
      if (child && !child.killed) {
        child.kill();
      }
    },
    promise,
  };
}

function immediateFailure(message: string): RunningProcess {
  return {
    cancel: () => {},
    promise: Promise.resolve({ exitCode: 1, output: "", error: message }),
  };
}
