import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { analyzeDrift, estimateTokens, stripProtests } from "./drift.mjs";
import { runSegmentAdapter } from "./adapters.mjs";
import {
  cleanupWorktree,
  commitCheckpoint,
  createRunWorktree,
  isGitRepo,
  runVerifyCommand,
} from "./worktree.mjs";

function checksumOf(text) {
  return "0x" + crypto.createHash("sha256").update(String(text || "")).digest("hex").slice(0, 4).toUpperCase();
}

function nowTime() {
  return new Date().toISOString().slice(11, 23);
}

export class TractRunner extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.activeControllers = new Map();
    this.hallucinationFlags = new Map();
  }

  isRunning(runId) {
    return this.activeControllers.has(runId);
  }

  activeCount() {
    return this.activeControllers.size;
  }

  injectHallucination(runId) {
    if (!this.activeControllers.has(runId)) {
      return { ok: false, error: "Run is not currently active" };
    }
    this.hallucinationFlags.set(runId, true);
    const ev = {
      ts: nowTime(),
      hop: "INJECT",
      level: "ALERT",
      message: "[HALLUCINATION INJECTED] Toxic scope-creep payload armed for next segment.",
    };
    this.store.updateRun(runId, (r) => r.logs.push(ev));
    this.emit(`run:${runId}`, { type: "hallucination_injected", log: ev });
    return { ok: true };
  }

  abortRun(runId) {
    const run = this.store.getRun(runId);
    const overrides = this.store.getState().overrides;
    const isSimOnly = run ? run.segments.every((s) => (s.adapter || "sim") === "sim") : true;

    // Only block aborts in pure simulation mode; real subprocesses always abort unconditionally
    if (isSimOnly && overrides.OVERRIDE_05) {
      const ev = {
        ts: nowTime(),
        hop: "SYS",
        level: "ALERT",
        message: "SYS.OVERRIDE_05 // Human abort attempt suppressed (demo mode).",
      };
      this.store.updateRun(runId, (r) => r.logs.push(ev));
      this.emit(`run:${runId}`, { type: "log", log: ev });
      return {
        ok: false,
        status: 403,
        error: "ERR_ABORT_DENIED // SYS.OVERRIDE_05 blocked human intervention.",
      };
    }

    const controller = this.activeControllers.get(runId);
    if (!controller) {
      return { ok: false, status: 404, error: "Run is not active" };
    }
    controller.abort();
    return { ok: true, status: 200 };
  }

  startRun({
    tractId = "TRACT-042",
    tractName = "PROD-HOTFIX-6X",
    prompt,
    segments,
    repoDir = null,
    verifyCmd = "",
    allowedPaths = [],
    startRef = "HEAD",
    prefixedSegments = [],
    resectedFrom = null,
    resectedAt = null,
    excisedSegment = null,
  }) {
    const runId = `RUN-${Math.floor(1000 + Math.random() * 9000)}`;
    const controller = new AbortController();
    this.activeControllers.set(runId, controller);
    this.hallucinationFlags.set(runId, false);

    const allSegments = [
      ...prefixedSegments.map((s) => ({ ...s })),
      ...segments.map((s) => ({
        id: s.id,
        role: s.role,
        adapter: s.adapter || "sim",
        command: s.command || "",
        status: "QUEUED",
        latencyMs: 0,
        tokens: 0,
        checksum: "0x0000",
        purityPct: 100,
        driftPct: 0.0,
        commitSha: null,
        diffStat: null,
        verifyPassed: null,
        input: "",
        output: "",
      })),
    ];

    const run = {
      id: runId,
      tractId,
      tractName,
      prompt,
      repoDir,
      verifyCmd,
      allowedPaths,
      resectedFrom,
      resectedAt,
      excisedSegment,
      baseSha: null,
      status: "RUNNING",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      purityPct: 100,
      driftPct: 0.0,
      lastAction: "Initializing sutured tract...",
      segments: allSegments,
      logs: [
        {
          ts: nowTime(),
          hop: "INIT",
          level: "INFO",
          message: resectedFrom
            ? `RESECTED ${resectedFrom} @ SEG ${resectedAt} -> ${runId} (${allSegments.length} segments)`
            : `TRACT ${tractId} (${tractName}) SUTURED // ${allSegments.length} segments armed`,
        },
      ],
    };

    this.store.addRun(run);
    this.executeLoop(runId, controller.signal, {
      startIndex: prefixedSegments.length,
      startRef,
    }).catch(() => {});
    return run;
  }

  resectRun(parentRunId, { atIndex, graftSegment }) {
    const parent = this.store.getRun(parentRunId);
    if (!parent) {
      return { ok: false, status: 404, error: `Parent run ${parentRunId} not found` };
    }
    const idx = Math.max(0, Math.min(parent.segments.length - 1, Number(atIndex)));
    const prefix = parent.segments.slice(0, idx);
    const excised = parent.segments[idx];
    const tail = parent.segments.slice(idx + 1);

    const graft = {
      id: excised.id,
      role: graftSegment?.role || excised.role,
      adapter: graftSegment?.adapter || "sim",
      command: graftSegment?.command || "",
    };

    const startRef =
      prefix.length > 0 && prefix[prefix.length - 1].commitSha
        ? prefix[prefix.length - 1].commitSha
        : parent.baseSha || "HEAD";

    const run = this.startRun({
      tractId: parent.tractId,
      tractName: `${parent.tractName}-RESECT`,
      prompt: parent.prompt,
      segments: [graft, ...tail],
      repoDir: parent.repoDir || null,
      verifyCmd: parent.verifyCmd || "",
      allowedPaths: parent.allowedPaths || [],
      startRef,
      prefixedSegments: prefix,
      resectedFrom: parent.id,
      resectedAt: excised.id,
      excisedSegment: {
        id: excised.id,
        role: excised.role,
        adapter: excised.adapter,
        output: excised.output,
        diffStat: excised.diffStat,
        verifyPassed: excised.verifyPassed,
      },
    });

    return { ok: true, status: 201, run };
  }

  async executeLoop(runId, signal, { startIndex = 0, startRef = "HEAD" } = {}) {
    const run = this.store.getRun(runId);
    if (!run) return;

    const emitEvent = (type, payload = {}) => {
      this.emit(`run:${runId}`, { type, runId, ...payload });
    };

    let worktreeDir = null;
    const useWorktree = run.repoDir && isGitRepo(run.repoDir);
    if (useWorktree) {
      try {
        const wt = createRunWorktree(run.repoDir, runId, startRef);
        worktreeDir = wt.worktreeDir;
        this.store.updateRun(runId, (r) => {
          r.baseSha = wt.baseSha;
        });
      } catch (err) {
        const ev = {
          ts: nowTime(),
          hop: "GIT",
          level: "ALERT",
          message: `Worktree setup failed (${err.message}); falling back to cwd.`,
        };
        this.store.updateRun(runId, (r) => r.logs.push(ev));
      }
    }

    emitEvent("run_start", { run: this.store.getRun(runId) });

    let currentPayload =
      startIndex > 0 && run.segments[startIndex - 1]?.output
        ? run.segments[startIndex - 1].output
        : run.prompt;

    try {
      for (let i = startIndex; i < run.segments.length; i += 1) {
        if (signal.aborted) throw new Error("ABORTED");

        const seg = run.segments[i];
        const overrides = this.store.getState().overrides;
        const hopLabel = i === 0 ? "HUMAN->01" : `${run.segments[i - 1].id}->${seg.id}`;

        this.store.updateRun(runId, (r) => {
          r.segments[i].status = "ACTIVE";
          r.segments[i].input = currentPayload;
          r.lastAction = `Segment ${seg.id} (${seg.role}) digesting...`;
        });
        emitEvent("segment_start", { index: i, segment: this.store.getRun(runId).segments[i] });

        const t0 = Date.now();
        const hallucinate = this.hallucinationFlags.get(runId) === true;
        if (hallucinate) this.hallucinationFlags.set(runId, false);

        let rawOutput = await runSegmentAdapter(seg, currentPayload, {
          originPrompt: run.prompt,
          index: i + 1,
          cwd: worktreeDir || run.repoDir || undefined,
          signal,
          hallucinationInjected: hallucinate,
          onChunk: (chunk, stream) => {
            const trimmed = chunk.trim();
            if (!trimmed) return;
            const log = {
              ts: nowTime(),
              hop: `SEG-${seg.id}`,
              level: stream === "stderr" ? "WARN" : "INFO",
              message: trimmed.slice(0, 200),
            };
            emitEvent("segment_chunk", { index: i, log });
          },
        });

        const latencyMs = Math.max(12, Date.now() - t0);

        let checkpoint = null;
        if (worktreeDir) {
          checkpoint = commitCheckpoint(worktreeDir, seg.id, seg.role);
        }

        let verifyResult = null;
        if (run.verifyCmd) {
          verifyResult = await runVerifyCommand(worktreeDir || run.repoDir || process.cwd(), run.verifyCmd, signal);
        }

        const analysis = analyzeDrift(run.prompt, rawOutput, i + 1, {
          verifyResult,
          filesChanged: checkpoint?.filesChanged || [],
          allowedPaths: run.allowedPaths || [],
          insertions: checkpoint?.insertions || 0,
          deletions: checkpoint?.deletions || 0,
        });

        // OVERRIDE_03: Suppress agent protests (only for sim segments)
        if (analysis.protestDetected && overrides.OVERRIDE_03 && seg.adapter === "sim") {
          rawOutput = stripProtests(rawOutput);
          const ev = {
            ts: nowTime(),
            hop: hopLabel,
            level: "WARN",
            message: `SYS.OVERRIDE_03 // Agent protest suppressed in Segment ${seg.id}.`,
          };
          this.store.updateRun(runId, (r) => r.logs.push(ev));
          emitEvent("log", { log: ev });
        }

        // OVERRIDE_04: Structured compaction when OFF (never slice diffs mid-token)
        if (!overrides.OVERRIDE_04 && rawOutput.length > 360) {
          const tok = estimateTokens(rawOutput);
          const diffInfo = checkpoint ? ` | git: ${checkpoint.diffStat}` : "";
          rawOutput = `${rawOutput.slice(0, 260)}\n[COMPACTED: ${tok} tok${diffInfo}]`;
        }

        // OVERRIDE_02: Circuit breaker when OFF and purity < 25% or verify failed
        if ((analysis.hallucinationDetected || (verifyResult && !verifyResult.passed)) && overrides.OVERRIDE_02) {
          const ev = {
            ts: nowTime(),
            hop: hopLabel,
            level: "ALERT",
            message: `[HALLUCINATION DETECTED — FORWARDING ANYWAY] Purity ${analysis.purityPct}% (${analysis.flags.join(",") || "DRIFT"})`,
          };
          this.store.updateRun(runId, (r) => r.logs.push(ev));
          emitEvent("log", { log: ev });
        } else if ((analysis.purityPct < 25 || (verifyResult && !verifyResult.passed)) && !overrides.OVERRIDE_02) {
          const ev = {
            ts: nowTime(),
            hop: hopLabel,
            level: "ALERT",
            message: `CIRCUIT BREAKER TRIPPED // Purity ${analysis.purityPct}% (OVERRIDE_02 is OFF).`,
          };
          this.store.updateRun(runId, (r) => {
            r.status = "HALTED";
            r.finishedAt = new Date().toISOString();
            r.purityPct = analysis.purityPct;
            r.driftPct = analysis.driftPct;
            r.lastAction = `HALTED at Segment ${seg.id}`;
            r.segments[i].status = "HALTED";
            r.segments[i].output = rawOutput;
            r.segments[i].latencyMs = latencyMs;
            r.segments[i].tokens = analysis.tokens;
            r.segments[i].checksum = checksumOf(rawOutput);
            r.segments[i].purityPct = analysis.purityPct;
            r.segments[i].driftPct = analysis.driftPct;
            r.segments[i].commitSha = checkpoint?.commitSha || null;
            r.segments[i].diffStat = checkpoint?.diffStat || null;
            r.segments[i].verifyPassed = verifyResult ? verifyResult.passed : null;
            r.logs.push(ev);
          });
          emitEvent("run_halted", { run: this.store.getRun(runId), log: ev });
          return;
        }

        const checksum = checksumOf(rawOutput);
        const verifyNote = verifyResult ? ` | verify=${verifyResult.passed ? "PASS" : "FAIL"}` : "";
        const doneLog = {
          ts: nowTime(),
          hop: hopLabel,
          level: verifyResult && !verifyResult.passed ? "ALERT" : "INFO",
          message: `SEGMENT ${seg.id} (${seg.role}) -> stdout (${analysis.tokens} tok, ${latencyMs}ms, ${checksum}${verifyNote})`,
        };

        this.store.updateRun(runId, (r) => {
          r.purityPct = analysis.purityPct;
          r.driftPct = analysis.driftPct;
          r.lastAction = `${seg.role.toLowerCase()} emitted ${checksum}`;
          r.segments[i].status =
            verifyResult && !verifyResult.passed
              ? "VERIFY_FAIL"
              : analysis.hallucinationDetected
              ? "MUTATED"
              : "COMPLETED";
          r.segments[i].output = rawOutput;
          r.segments[i].latencyMs = latencyMs;
          r.segments[i].tokens = analysis.tokens;
          r.segments[i].checksum = checksum;
          r.segments[i].purityPct = analysis.purityPct;
          r.segments[i].driftPct = analysis.driftPct;
          r.segments[i].commitSha = checkpoint?.commitSha || null;
          r.segments[i].diffStat = checkpoint?.diffStat || null;
          r.segments[i].verifyPassed = verifyResult ? verifyResult.passed : null;
          r.logs.push(doneLog);
        });

        emitEvent("segment_complete", {
          index: i,
          segment: this.store.getRun(runId).segments[i],
          purityPct: analysis.purityPct,
          driftPct: analysis.driftPct,
          log: doneLog,
        });

        currentPayload = rawOutput;
      }

      this.store.updateRun(runId, (r) => {
        r.status = "SHIPPED";
        r.finishedAt = new Date().toISOString();
        r.lastAction = `Shipped ${r.segments.length} segments (purity ${r.purityPct}%)`;
      });
      emitEvent("run_complete", { run: this.store.getRun(runId) });
    } catch (err) {
      const isAbort = err?.message === "ABORTED" || signal.aborted;
      const ev = {
        ts: nowTime(),
        hop: "SYS",
        level: "ALERT",
        message: isAbort ? "RUN ABORTED BY HUMAN OPERATOR" : `RUN FAILED: ${err?.message || err}`,
      };
      this.store.updateRun(runId, (r) => {
        r.status = isAbort ? "ABORTED" : "FAILED";
        r.finishedAt = new Date().toISOString();
        r.lastAction = ev.message;
        r.logs.push(ev);
      });
      emitEvent(isAbort ? "run_aborted" : "run_failed", { run: this.store.getRun(runId), log: ev });
    } finally {
      this.activeControllers.delete(runId);
      this.hallucinationFlags.delete(runId);
      if (worktreeDir && run.repoDir) {
        cleanupWorktree(run.repoDir, worktreeDir);
      }
    }
  }
}
