export type Grant = "read" | "write" | "exec" | "network" | "self_evolve";

export type ProviderId = "agy" | "codex" | "claude" | "pwsh";

export type RunStatus = "queued" | "running" | "done" | "failed" | "refused";

export interface ProviderStatus {
  id: ProviderId;
  label: string;
  available: boolean;
  path: string | null;
}

export interface ProjectDescriptor {
  id: string;
  name: string;
  goal: string;
  workspace: string;
  grants: Grant[];
  createdAt: number;
  updatedAt: number;
}

export interface AgentDescriptor {
  id: string;
  name: string;
  role: string;
  provider: ProviderId;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  systemPrompt: string;
  createdAt: number;
  updatedAt: number;
}

export type TriggerSchedule =
  | { kind: "interval_seconds"; seconds: number }
  | { kind: "once_after_seconds"; seconds: number }
  | { kind: "manual" };

export interface TriggerDescriptor {
  id: string;
  name: string;
  projectId: string;
  agentId: string;
  prompt: string;
  schedule: TriggerSchedule;
  enabled: boolean;
  lastRunAt: number | null;
  nextRunAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ToolDescriptor {
  id: string;
  name: string;
  description: string;
  command: string;
  createdAt: number;
  updatedAt: number;
}

export interface SelfEvolveRecord {
  action: SelfEvolveAction;
  verdict: "admitted" | "refused";
  reason: string;
}

export interface RunRecord {
  id: string;
  projectId: string;
  agentId: string;
  provider: ProviderId;
  prompt: string;
  status: RunStatus;
  output: string;
  error: string | null;
  exitCode: number | null;
  parentRunId: string | null;
  triggerId: string | null;
  evolvedActions: SelfEvolveRecord[];
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export type LedgerVerdict = "admitted" | "refused" | "info";

export interface LedgerRow {
  seq: number;
  ts: number;
  kind:
    | "boot"
    | "run_dispatched"
    | "run_finished"
    | "self_evolve"
    | "project_mutated"
    | "agent_mutated"
    | "trigger_mutated"
    | "tool_mutated"
    | "autonomy_toggled";
  verdict: LedgerVerdict;
  actor: string;
  projectId: string | null;
  runId: string | null;
  summary: string;
  payload: Record<string, unknown>;
}

export type SelfEvolveAction =
  | {
      type: "create_task";
      agentId: string;
      prompt: string;
      projectId?: string;
    }
  | {
      type: "create_agent";
      id: string;
      name: string;
      role: string;
      provider: ProviderId;
      model?: string;
      systemPrompt: string;
    }
  | {
      type: "create_trigger";
      id: string;
      name: string;
      agentId: string;
      prompt: string;
      intervalSeconds: number;
      enabled?: boolean;
    }
  | {
      type: "create_tool";
      id: string;
      name: string;
      description: string;
      command: string;
    }
  | {
      type: "update_goal";
      goal: string;
    };

export interface SystemStateSnapshot {
  homeDir: string;
  autonomyEnabled: boolean;
  providers: ProviderStatus[];
  projects: ProjectDescriptor[];
  agents: AgentDescriptor[];
  triggers: TriggerDescriptor[];
  tools: ToolDescriptor[];
  runs: RunRecord[];
  ledger: LedgerRow[];
  stats: {
    done: number;
    running: number;
    queued: number;
    failed: number;
    refused: number;
    total: number;
  };
}
