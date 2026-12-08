import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { detectProviders, runProviderProcess, type RunningProcess } from "./providers.js";
import { CentipedeStore, safeId } from "./store.js";
import type {
  AgentDescriptor,
  Grant,
  LedgerRow,
  ProjectDescriptor,
  RunRecord,
  SelfEvolveAction,
  SelfEvolveRecord,
  SystemStateSnapshot,
  ToolDescriptor,
  TriggerDescriptor,
} from "./types.js";

const MAX_CONCURRENT_RUNS = 6;

export class CentipedeKernel extends EventEmitter {
  readonly store: CentipedeStore;
  private autonomyEnabled = false;
  private schedulerTimer: NodeJS.Timeout | null = null;
  private activeHandles = new Map<string, RunningProcess>();
  private queue: Array<{ runId: string }> = [];

  constructor(store = new CentipedeStore()) {
    super();
    this.store = store;
    // Mark any stale running/queued runs from a prior crash as failed
    for (const run of this.store.listRuns(200)) {
      if (run.status === "running" || run.status === "queued") {
        const updated: RunRecord = {
          ...run,
          status: "failed",
          error: "Interrupted by kernel restart",
          finishedAt: Date.now(),
        };
        this.store.saveRun(updated);
      }
    }
    this.recordLedger({
      kind: "boot",
      verdict: "info",
      actor: "kernel",
      projectId: null,
      runId: null,
      summary: `Centipede kernel booted at ${this.store.homeDir}`,
      payload: { homeDir: this.store.homeDir },
    });
  }

  start(): void {
    if (this.schedulerTimer) return;
    this.schedulerTimer = setInterval(() => this.tickTriggers(), 1000);
  }

  stop(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    for (const handle of this.activeHandles.values()) {
      handle.cancel();
    }
    this.activeHandles.clear();
    this.store.close();
  }

  setAutonomy(enabled: boolean): void {
    this.autonomyEnabled = enabled;
    const now = Date.now();
    if (enabled) {
      for (const trigger of this.store.listTriggers()) {
        if (trigger.enabled && trigger.nextRunAt === null) {
          const delayMs = scheduleDelayMs(trigger);
          if (delayMs !== null) {
            this.store.saveTrigger({ ...trigger, nextRunAt: now + delayMs, updatedAt: now });
          }
        }
      }
    }
    this.recordLedger({
      kind: "autonomy_toggled",
      verdict: "admitted",
      actor: "operator",
      projectId: null,
      runId: null,
      summary: `Autonomy loop ${enabled ? "ENABLED" : "PAUSED"}`,
      payload: { enabled },
    });
    this.emitStatePatch();
  }

  snapshot(): SystemStateSnapshot {
    const runs = this.store.listRuns(120);
    const stats = {
      done: 0,
      running: 0,
      queued: 0,
      failed: 0,
      refused: 0,
      total: runs.length,
    };
    for (const run of runs) {
      stats[run.status] += 1;
    }
    return {
      homeDir: this.store.homeDir,
      autonomyEnabled: this.autonomyEnabled,
      providers: detectProviders(),
      projects: this.store.listProjects(),
      agents: this.store.listAgents(),
      triggers: this.store.listTriggers(),
      tools: this.store.listTools(),
      runs,
      ledger: this.store.listLedger(150),
      stats,
    };
  }

  dispatchRun(input: {
    projectId: string;
    agentId: string;
    prompt: string;
    parentRunId?: string | null;
    triggerId?: string | null;
    actor?: string;
  }): RunRecord {
    const project = this.store.getProject(input.projectId);
    if (!project) {
      throw new Error(`Unknown project '${input.projectId}'`);
    }
    const agent = this.store.getAgent(input.agentId);
    if (!agent) {
      throw new Error(`Unknown agent '${input.agentId}'`);
    }

    const runId = `run_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const now = Date.now();
    const requiredGrant: Grant = agent.provider === "pwsh" ? "exec" : "read";

    if (!project.grants.includes(requiredGrant)) {
      const refused: RunRecord = {
        id: runId,
        projectId: project.id,
        agentId: agent.id,
        provider: agent.provider,
        prompt: input.prompt,
        status: "refused",
        output: "",
        error: `Project '${project.id}' lacks '${requiredGrant}' grant`,
        exitCode: null,
        parentRunId: input.parentRunId ?? null,
        triggerId: input.triggerId ?? null,
        evolvedActions: [],
        createdAt: now,
        startedAt: now,
        finishedAt: now,
      };
      this.store.saveRun(refused);
      this.recordLedger({
        kind: "run_dispatched",
        verdict: "refused",
        actor: input.actor ?? "operator",
        projectId: project.id,
        runId: refused.id,
        summary: `Refused run for ${agent.name} (${agent.provider}): missing '${requiredGrant}' grant`,
        payload: { agentId: agent.id, provider: agent.provider, requiredGrant },
      });
      this.emit("run_updated", refused);
      this.emitStatePatch();
      return refused;
    }

    const run: RunRecord = {
      id: runId,
      projectId: project.id,
      agentId: agent.id,
      provider: agent.provider,
      prompt: input.prompt,
      status: "queued",
      output: "",
      error: null,
      exitCode: null,
      parentRunId: input.parentRunId ?? null,
      triggerId: input.triggerId ?? null,
      evolvedActions: [],
      createdAt: now,
      startedAt: null,
      finishedAt: null,
    };
    this.store.saveRun(run);
    this.recordLedger({
      kind: "run_dispatched",
      verdict: "admitted",
      actor: input.actor ?? "operator",
      projectId: project.id,
      runId: run.id,
      summary: `Dispatched ${agent.name} (${agent.provider}) on '${project.id}'`,
      payload: { agentId: agent.id, provider: agent.provider, promptPreview: input.prompt.slice(0, 140) },
    });
    this.queue.push({ runId: run.id });
    this.emit("run_updated", run);
    this.drainQueue();
    this.emitStatePatch();
    return run;
  }

  cancelRun(runId: string): boolean {
    const handle = this.activeHandles.get(runId);
    if (handle) {
      handle.cancel();
      return true;
    }
    const idx = this.queue.findIndex((q) => q.runId === runId);
    if (idx >= 0) {
      this.queue.splice(idx, 1);
      const run = this.store.getRun(runId);
      if (run) {
        const updated: RunRecord = {
          ...run,
          status: "failed",
          error: "Cancelled while queued",
          finishedAt: Date.now(),
        };
        this.store.saveRun(updated);
        this.emit("run_updated", updated);
        this.emitStatePatch();
      }
      return true;
    }
    return false;
  }

  private drainQueue(): void {
    while (this.activeHandles.size < MAX_CONCURRENT_RUNS && this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next) break;
      const run = this.store.getRun(next.runId);
      if (!run) continue;
      const project = this.store.getProject(run.projectId);
      const agent = this.store.getAgent(run.agentId);
      if (!project || !agent) continue;

      const started: RunRecord = { ...run, status: "running", startedAt: Date.now() };
      this.store.saveRun(started);
      this.emit("run_updated", started);

      let liveOutput = "";
      const proc = runProviderProcess({
        agent,
        prompt: run.prompt,
        cwd: project.workspace,
        onChunk: (chunk) => {
          liveOutput += chunk;
          this.emit("run_chunk", { runId: run.id, chunk });
        },
      });
      this.activeHandles.set(run.id, proc);

      void proc.promise.then((result) => {
        this.activeHandles.delete(run.id);
        const finalOutput = result.output || liveOutput;
        const evolvedActions =
          result.error === null ? this.processSelfEvolution(started, project, finalOutput) : [];

        const finished: RunRecord = {
          ...started,
          status: result.error ? "failed" : "done",
          output: finalOutput,
          error: result.error,
          exitCode: result.exitCode,
          evolvedActions,
          finishedAt: Date.now(),
        };
        this.store.saveRun(finished);
        this.recordLedger({
          kind: "run_finished",
          verdict: finished.status === "done" ? "admitted" : "refused",
          actor: agent.id,
          projectId: project.id,
          runId: finished.id,
          summary: `${agent.name} ${finished.status} (exit ${finished.exitCode ?? "null"})`,
          payload: {
            status: finished.status,
            exitCode: finished.exitCode,
            evolvedCount: evolvedActions.length,
          },
        });
        this.emit("run_updated", finished);
        this.drainQueue();
        this.emitStatePatch();
      });
    }
  }

  private processSelfEvolution(
    run: RunRecord,
    project: ProjectDescriptor,
    output: string
  ): SelfEvolveRecord[] {
    const actions = parseCentipedeActions(output);
    const records: SelfEvolveRecord[] = [];
    for (const action of actions) {
      if (!project.grants.includes("self_evolve")) {
        const rec: SelfEvolveRecord = {
          action,
          verdict: "refused",
          reason: `Project '${project.id}' lacks 'self_evolve' grant`,
        };
        records.push(rec);
        this.recordLedger({
          kind: "self_evolve",
          verdict: "refused",
          actor: run.agentId,
          projectId: project.id,
          runId: run.id,
          summary: `Refused self-evolution '${action.type}' (missing self_evolve grant)`,
          payload: { action, reason: rec.reason },
        });
        continue;
      }

      try {
        const reason = this.applySelfEvolveAction(run, project, action);
        const rec: SelfEvolveRecord = { action, verdict: "admitted", reason };
        records.push(rec);
        this.recordLedger({
          kind: "self_evolve",
          verdict: "admitted",
          actor: run.agentId,
          projectId: project.id,
          runId: run.id,
          summary: `Admitted self-evolution '${action.type}': ${reason}`,
          payload: { action },
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const rec: SelfEvolveRecord = { action, verdict: "refused", reason };
        records.push(rec);
        this.recordLedger({
          kind: "self_evolve",
          verdict: "refused",
          actor: run.agentId,
          projectId: project.id,
          runId: run.id,
          summary: `Refused self-evolution '${action.type}': ${reason}`,
          payload: { action, reason },
        });
      }
    }
    return records;
  }

  private applySelfEvolveAction(
    run: RunRecord,
    project: ProjectDescriptor,
    action: SelfEvolveAction
  ): string {
    const now = Date.now();
    switch (action.type) {
      case "create_task": {
        const child = this.dispatchRun({
          projectId: action.projectId ?? project.id,
          agentId: action.agentId,
          prompt: action.prompt,
          parentRunId: run.id,
          actor: run.agentId,
        });
        return `Spawned child run ${child.id} for '${action.agentId}'`;
      }
      case "create_agent": {
        const id = safeId(action.id);
        const agent: AgentDescriptor = {
          id,
          name: action.name,
          role: action.role,
          provider: action.provider,
          model: action.model,
          systemPrompt: action.systemPrompt,
          createdAt: now,
          updatedAt: now,
        };
        this.store.saveAgent(agent);
        return `Registered segment '${id}' (${agent.provider})`;
      }
      case "create_trigger": {
        const id = safeId(action.id);
        const seconds = Math.max(10, Math.round(action.intervalSeconds));
        const enabled = action.enabled ?? true;
        const trigger: TriggerDescriptor = {
          id,
          name: action.name,
          projectId: project.id,
          agentId: action.agentId,
          prompt: action.prompt,
          schedule: { kind: "interval_seconds", seconds },
          enabled,
          lastRunAt: null,
          nextRunAt: enabled ? now + seconds * 1000 : null,
          createdAt: now,
          updatedAt: now,
        };
        this.store.saveTrigger(trigger);
        return `Registered trigger '${id}' every ${seconds}s`;
      }
      case "create_tool": {
        const id = safeId(action.id);
        const tool: ToolDescriptor = {
          id,
          name: action.name,
          description: action.description,
          command: action.command,
          createdAt: now,
          updatedAt: now,
        };
        this.store.saveTool(tool);
        return `Registered tool '${id}'`;
      }
      case "update_goal": {
        this.store.saveProject({ ...project, goal: action.goal, updatedAt: now });
        return `Updated goal on project '${project.id}'`;
      }
    }
  }

  private tickTriggers(): void {
    if (!this.autonomyEnabled) return;
    const now = Date.now();
    let changed = false;
    for (const trigger of this.store.listTriggers()) {
      if (!trigger.enabled || trigger.schedule.kind === "manual") continue;
      if (trigger.nextRunAt === null) {
        const delayMs = scheduleDelayMs(trigger);
        if (delayMs !== null) {
          this.store.saveTrigger({ ...trigger, nextRunAt: now + delayMs, updatedAt: now });
          changed = true;
        }
        continue;
      }
      if (now >= trigger.nextRunAt) {
        this.fireTrigger(trigger.id, "scheduler");
        changed = true;
      }
    }
    if (changed) this.emitStatePatch();
  }

  fireTrigger(triggerId: string, actor = "operator"): RunRecord | null {
    const trigger = this.store.getTrigger(triggerId);
    if (!trigger) return null;
    const now = Date.now();
    const delayMs = scheduleDelayMs(trigger);
    const updated: TriggerDescriptor = {
      ...trigger,
      lastRunAt: now,
      nextRunAt:
        trigger.schedule.kind === "once_after_seconds"
          ? null
          : trigger.enabled && delayMs !== null
          ? now + delayMs
          : null,
      enabled: trigger.schedule.kind === "once_after_seconds" ? false : trigger.enabled,
      updatedAt: now,
    };
    this.store.saveTrigger(updated);
    return this.dispatchRun({
      projectId: trigger.projectId,
      agentId: trigger.agentId,
      prompt: trigger.prompt,
      triggerId: trigger.id,
      actor,
    });
  }

  recordLedger(entry: Omit<LedgerRow, "seq" | "ts">): LedgerRow {
    const row = this.store.appendLedger(entry);
    this.emit("ledger_row", row);
    return row;
  }

  emitStatePatch(): void {
    this.emit("state_patch", this.snapshot());
  }
}

function scheduleDelayMs(trigger: TriggerDescriptor): number | null {
  if (trigger.schedule.kind === "manual") return null;
  return Math.max(5, trigger.schedule.seconds) * 1000;
}

export function parseCentipedeActions(output: string): SelfEvolveAction[] {
  const actions: SelfEvolveAction[] = [];
  const regex = /```centipede-action\s*\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(output)) !== null) {
    const raw = match[1].trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as SelfEvolveAction;
      if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
        actions.push(parsed);
      }
    } catch {
      // Ignore malformed action blocks
    }
  }
  return actions;
}
