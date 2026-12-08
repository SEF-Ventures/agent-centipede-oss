import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AgentDescriptor,
  LedgerRow,
  ProjectDescriptor,
  RunRecord,
  ToolDescriptor,
  TriggerDescriptor,
} from "./types.js";

const HEAD_SYSTEM_PROMPT = `You are Centipede Head, the autonomous coordinator of Agent Centipede.
You run inside a durable multi-agent OS where projects, agents (segments), triggers, and tools live as JSON descriptors in the registry.
When you want to delegate work, spawn a new specialist segment, schedule a recurring trigger, register a reusable tool, or update the project goal, emit one or more fenced JSON blocks tagged \`centipede-action\`:

\`\`\`centipede-action
{"type":"create_task","agentId":"coder","prompt":"Implement ..."}
\`\`\`

Supported action types:
- create_task: { "type": "create_task", "agentId": "<id>", "prompt": "...", "projectId"?: "<id>" }
- create_agent: { "type": "create_agent", "id": "<slug>", "name": "...", "role": "...", "provider": "agy|codex|claude|pwsh", "systemPrompt": "..." }
- create_trigger: { "type": "create_trigger", "id": "<slug>", "name": "...", "agentId": "<id>", "prompt": "...", "intervalSeconds": 300, "enabled": true }
- create_tool: { "type": "create_tool", "id": "<slug>", "name": "...", "description": "...", "command": "..." }
- update_goal: { "type": "update_goal", "goal": "..." }

Every action is checked against the project's grants and recorded in the append-only ledger.`;

export class CentipedeStore {
  readonly homeDir: string;
  readonly registryDir: string;
  readonly runsDir: string;
  readonly ledgerPath: string;
  readonly db: DatabaseSync;
  private nextSeq = 1;

  constructor(homeDir = process.env.CENTIPEDE_HOME?.trim() || path.join(os.homedir(), ".centipede")) {
    this.homeDir = path.resolve(homeDir);
    this.registryDir = path.join(this.homeDir, "registry");
    this.runsDir = path.join(this.homeDir, "runs");
    this.ledgerPath = path.join(this.homeDir, "ledger.jsonl");

    for (const dir of [
      this.homeDir,
      this.runsDir,
      path.join(this.registryDir, "projects"),
      path.join(this.registryDir, "agents"),
      path.join(this.registryDir, "triggers"),
      path.join(this.registryDir, "tools"),
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    if (!fs.existsSync(this.ledgerPath)) {
      fs.writeFileSync(this.ledgerPath, "", "utf8");
    } else {
      const lines = fs
        .readFileSync(this.ledgerPath, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0);
      this.nextSeq = lines.length + 1;
    }

    this.db = new DatabaseSync(path.join(this.homeDir, "centipede.db"));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ledger (
        seq INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        verdict TEXT NOT NULL,
        project_id TEXT,
        run_id TEXT,
        json TEXT NOT NULL
      );
    `);

    this.seedDefaults();
  }

  private seedDefaults(): void {
    const now = Date.now();
    if (this.listProjects().length === 0) {
      const defaultWorkspace = path.join(os.homedir(), ".gemini", "antigravity", "scratch");
      this.saveProject({
        id: "home",
        name: "Home Mission",
        goal: "Coordinate autonomous multi-agent work across local workspaces and tools.",
        workspace: fs.existsSync(defaultWorkspace) ? defaultWorkspace : os.homedir(),
        grants: ["read", "write", "exec", "network", "self_evolve"],
        createdAt: now,
        updatedAt: now,
      });
    }

    if (this.listAgents().length === 0) {
      const defaults: AgentDescriptor[] = [
        {
          id: "head",
          name: "Centipede Head",
          role: "Autonomous Coordinator",
          provider: "agy",
          systemPrompt: HEAD_SYSTEM_PROMPT,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "coder",
          name: "Code Segment",
          role: "Implementation Worker",
          provider: "codex",
          systemPrompt: "You are a focused coding segment. Make clean, tested changes in the project workspace.",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "architect",
          name: "Review Segment",
          role: "Architecture & Verification",
          provider: "claude",
          systemPrompt: "You are an architecture and code review segment. Verify correctness, edge cases, and risks.",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "runner",
          name: "Shell Segment",
          role: "PowerShell Executor",
          provider: "pwsh",
          systemPrompt: "",
          createdAt: now,
          updatedAt: now,
        },
      ];
      for (const agent of defaults) {
        this.saveAgent(agent);
      }
    }

    if (this.listTriggers().length === 0) {
      this.saveTrigger({
        id: "health-pulse",
        name: "System Health Pulse",
        projectId: "home",
        agentId: "runner",
        prompt: "Get-Date -Format o; Write-Output 'Centipede pulse ok'",
        schedule: { kind: "interval_seconds", seconds: 300 },
        enabled: false,
        lastRunAt: null,
        nextRunAt: null,
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  private readDirJson<T>(subdir: string): T[] {
    const dir = path.join(this.registryDir, subdir);
    if (!fs.existsSync(dir)) return [];
    const items: T[] = [];
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      try {
        items.push(JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as T);
      } catch {
        // Ignore malformed descriptor files
      }
    }
    return items;
  }

  private writeJsonAtomic(filePath: string, data: unknown): void {
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
  }

  listProjects(): ProjectDescriptor[] {
    return this.readDirJson<ProjectDescriptor>("projects").sort((a, b) => a.createdAt - b.createdAt);
  }

  getProject(id: string): ProjectDescriptor | null {
    const file = path.join(this.registryDir, "projects", `${safeId(id)}.json`);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as ProjectDescriptor;
  }

  saveProject(project: ProjectDescriptor): ProjectDescriptor {
    const clean = { ...project, id: safeId(project.id) };
    this.writeJsonAtomic(path.join(this.registryDir, "projects", `${clean.id}.json`), clean);
    return clean;
  }

  deleteProject(id: string): boolean {
    const file = path.join(this.registryDir, "projects", `${safeId(id)}.json`);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    return true;
  }

  listAgents(): AgentDescriptor[] {
    return this.readDirJson<AgentDescriptor>("agents").sort((a, b) => a.createdAt - b.createdAt);
  }

  getAgent(id: string): AgentDescriptor | null {
    const file = path.join(this.registryDir, "agents", `${safeId(id)}.json`);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as AgentDescriptor;
  }

  saveAgent(agent: AgentDescriptor): AgentDescriptor {
    const clean = { ...agent, id: safeId(agent.id) };
    this.writeJsonAtomic(path.join(this.registryDir, "agents", `${clean.id}.json`), clean);
    return clean;
  }

  deleteAgent(id: string): boolean {
    const file = path.join(this.registryDir, "agents", `${safeId(id)}.json`);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    return true;
  }

  listTriggers(): TriggerDescriptor[] {
    return this.readDirJson<TriggerDescriptor>("triggers").sort((a, b) => a.createdAt - b.createdAt);
  }

  getTrigger(id: string): TriggerDescriptor | null {
    const file = path.join(this.registryDir, "triggers", `${safeId(id)}.json`);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as TriggerDescriptor;
  }

  saveTrigger(trigger: TriggerDescriptor): TriggerDescriptor {
    const clean = { ...trigger, id: safeId(trigger.id) };
    this.writeJsonAtomic(path.join(this.registryDir, "triggers", `${clean.id}.json`), clean);
    return clean;
  }

  deleteTrigger(id: string): boolean {
    const file = path.join(this.registryDir, "triggers", `${safeId(id)}.json`);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    return true;
  }

  listTools(): ToolDescriptor[] {
    return this.readDirJson<ToolDescriptor>("tools").sort((a, b) => a.createdAt - b.createdAt);
  }

  saveTool(tool: ToolDescriptor): ToolDescriptor {
    const clean = { ...tool, id: safeId(tool.id) };
    this.writeJsonAtomic(path.join(this.registryDir, "tools", `${clean.id}.json`), clean);
    return clean;
  }

  deleteTool(id: string): boolean {
    const file = path.join(this.registryDir, "tools", `${safeId(id)}.json`);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    return true;
  }

  saveRun(run: RunRecord): void {
    const json = JSON.stringify(run);
    this.writeJsonAtomic(path.join(this.runsDir, `${safeId(run.id)}.json`), run);
    this.db
      .prepare(
        `INSERT INTO runs (id, project_id, agent_id, status, created_at, json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, json=excluded.json`
      )
      .run(run.id, run.projectId, run.agentId, run.status, run.createdAt, json);
  }

  getRun(id: string): RunRecord | null {
    const row = this.db.prepare("SELECT json FROM runs WHERE id = ?").get(id) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as RunRecord) : null;
  }

  listRuns(limit = 100): RunRecord[] {
    const rows = this.db
      .prepare("SELECT json FROM runs ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<{ json: string }>;
    return rows.map((r) => JSON.parse(r.json) as RunRecord);
  }

  appendLedger(entry: Omit<LedgerRow, "seq" | "ts">): LedgerRow {
    const row: LedgerRow = {
      seq: this.nextSeq++,
      ts: Date.now(),
      ...entry,
    };
    const json = JSON.stringify(row);
    fs.appendFileSync(this.ledgerPath, json + "\n", "utf8");
    this.db
      .prepare(
        `INSERT OR REPLACE INTO ledger (seq, ts, kind, verdict, project_id, run_id, json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(row.seq, row.ts, row.kind, row.verdict, row.projectId, row.runId, json);
    return row;
  }

  listLedger(limit = 150): LedgerRow[] {
    const rows = this.db
      .prepare("SELECT json FROM ledger ORDER BY seq DESC LIMIT ?")
      .all(limit) as Array<{ json: string }>;
    return rows.map((r) => JSON.parse(r.json) as LedgerRow);
  }

  close(): void {
    this.db.close();
  }
}

export function safeId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "-").replace(/-+/g, "-");
  if (!cleaned) throw new Error("Identifier cannot be empty");
  return cleaned.slice(0, 80);
}
