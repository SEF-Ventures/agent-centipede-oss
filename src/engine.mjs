import { describeRun } from "./verification.mjs";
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

function recordChecks(segment, verifyResult, scope) {
  segment.verifyPassed = verifyResult?.passed ?? null;
  segment.scopeResult = scope.result;
  segment.outOfScopeFiles = scope.outOfScopeFiles;
}

export class TractRunner extends EventEmitter {
  finishRun(runId, update) {
    this.store.updateRun(runId, (run) => {
      update(run);
      run.finishedAt = new Date().toISOString();
      const { verification, displayStatus } = describeRun(run);
      run.verification = verification;
      run.displayStatus = displayStatus;
    });
  }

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
        scopeResult: "skipped",
        outOfScopeFiles: [],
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

  autoHealRun(parentRunId, { fallbackSegments = null, fallbackAdapters = ["codex", "claude", "sim"], maxAttempts = 3 } = {}) {
    const parent = this.store.getRun(parentRunId);
    if (!parent) {
      return { ok: false, status: 404, error: `Parent run ${parentRunId} not found` };
    }

    // Find first failing segment first; fall back to drifted/halted segment
    let atIndex = parent.segments.findIndex((s) => s.verifyPassed === false || s.status === "VERIFY_FAIL");
    if (atIndex < 0) {
      atIndex = parent.segments.findIndex((s) => s.status === "MUTATED" || s.status === "HALTED");
    }
    if (atIndex < 0) atIndex = Math.min(1, Math.max(0, parent.segments.length - 1));

    const prefix = parent.segments.slice(0, atIndex);
    const excised = parent.segments[atIndex];
    const tail = parent.segments.slice(atIndex + 1);

    const grafts =
      Array.isArray(fallbackSegments) && fallbackSegments.length > 0
        ? fallbackSegments.slice(0, maxAttempts)
        : fallbackAdapters.slice(0, maxAttempts).map((adapter) => ({
            role: `HEAL_${String(adapter).toUpperCase()}`,
            adapter,
            command: "",
          }));

    const startRef =
      prefix.length > 0 && prefix[prefix.length - 1].commitSha
        ? prefix[prefix.length - 1].commitSha
        : parent.baseSha || "HEAD";

    const runId = `RUN-${Math.floor(1000 + Math.random() * 9000)}`;
    const controller = new AbortController();
    this.activeControllers.set(runId, controller);

    const run = {
      id: runId,
      tractId: parent.tractId,
      tractName: `${parent.tractName}-HEAL`,
      prompt: parent.prompt,
      repoDir: parent.repoDir || null,
      verifyCmd: parent.verifyCmd || "",
      allowedPaths: parent.allowedPaths || [],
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
      healAttempts: 0,
      healedBy: null,
      baseSha: startRef,
      status: "HEALING",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      purityPct: parent.purityPct,
      driftPct: parent.driftPct,
      lastAction: `Auto-healing ${parent.id} @ SEG ${excised.id}...`,
      segments: [
        ...prefix.map((s) => ({ ...s })),
        {
          id: excised.id,
          role: grafts[0]?.role || "HEAL_GRAFT",
          adapter: grafts[0]?.adapter || "sim",
          command: grafts[0]?.command || "",
          status: "QUEUED",
          latencyMs: 0,
          tokens: 0,
          checksum: "0x0000",
          purityPct: 100,
          driftPct: 0.0,
          commitSha: null,
          diffStat: null,
          verifyPassed: null,
          scopeResult: "skipped",
          outOfScopeFiles: [],
          input: "",
          output: "",
        },
        ...tail.map((s) => ({
          ...s,
          status: "QUEUED",
          latencyMs: 0,
          verifyPassed: null,
          scopeResult: "skipped",
          outOfScopeFiles: [],
        })),
      ],
      logs: [
        {
          ts: nowTime(),
          hop: "HEAL",
          level: "INFO",
          message: `AUTO-HEAL ARMED for ${parent.id} @ SEG ${excised.id} (${grafts.length} fallback grafts)`,
        },
      ],
    };

    this.store.addRun(run);
    this.executeHealLoop(runId, controller.signal, {
      prefix,
      excised,
      tail,
      grafts,
      startRef,
    }).catch(() => {});

    return { ok: true, status: 201, run };
  }

  async executeHealLoop(runId, signal, { prefix, excised, tail, grafts, startRef }) {
    const run = this.store.getRun(runId);
    if (!run) return;
    const emitEvent = (type, payload = {}) => {
      this.emit(`run:${runId}`, { type, runId, ...payload });
    };

    emitEvent("run_start", { run });

    const upstreamOutput =
      prefix.length > 0 && prefix[prefix.length - 1]?.output
        ? prefix[prefix.length - 1].output
        : run.prompt;

    const healEnvelope =
      `${upstreamOutput}\n\n` +
      `[SURGICAL FAILURE ENVELOPE — DO NOT REPEAT]\n` +
      `Excised Segment ${excised.id} (${excised.role}) failed/drifted: ${(excised.output || "").slice(0, 240)}`;

    try {
      for (let attemptIdx = 0; attemptIdx < grafts.length; attemptIdx += 1) {
        if (signal.aborted) throw new Error("ABORTED");
        const graft = grafts[attemptIdx];
        const attemptNum = attemptIdx + 1;
        let worktreeDir = null;

        try {
          if (run.repoDir && isGitRepo(run.repoDir)) {
            const wt = createRunWorktree(run.repoDir, `${runId}-a${attemptNum}`, startRef);
            worktreeDir = wt.worktreeDir;
          }

          const segIdx = prefix.length;
          const attemptLog = {
            ts: nowTime(),
            hop: `HEAL#${attemptNum}`,
            level: "INFO",
            message: `ATTEMPT ${attemptNum}/${grafts.length}: Grafting ${graft.adapter}:${graft.role} @ SEG ${excised.id}`,
          };
          this.store.updateRun(runId, (r) => {
            r.healAttempts = attemptNum;
            r.segments[segIdx].role = graft.role;
            r.segments[segIdx].adapter = graft.adapter;
            r.segments[segIdx].status = "ACTIVE";
            r.segments[segIdx].input = healEnvelope;
            r.logs.push(attemptLog);
          });
          emitEvent("segment_start", { index: segIdx, segment: this.store.getRun(runId).segments[segIdx], log: attemptLog });

          const t0 = Date.now();
          let rawOutput = "";
          let adapterErr = null;
          try {
            rawOutput = await runSegmentAdapter(
              { id: excised.id, role: graft.role, adapter: graft.adapter, command: graft.command || "" },
              healEnvelope,
              {
                originPrompt: run.prompt,
                index: segIdx + 1,
                cwd: worktreeDir || run.repoDir || undefined,
                signal,
              }
            );
          } catch (err) {
            adapterErr = err;
          }

          const latencyMs = Math.max(12, Date.now() - t0);
          const checkpoint = worktreeDir ? commitCheckpoint(worktreeDir, excised.id, graft.role) : null;
          const verifyResult = adapterErr
            ? null
            : await runVerifyCommand(worktreeDir || run.repoDir || process.cwd(), run.verifyCmd, signal);

          const analysis = analyzeDrift(run.prompt, rawOutput || adapterErr?.message || "", segIdx + 1, {
            verifyResult,
            filesChanged: checkpoint?.filesChanged ?? null,
            allowedPaths: run.allowedPaths || [],
            insertions: checkpoint?.insertions || 0,
            deletions: checkpoint?.deletions || 0,
          });

          const hardPass = !adapterErr && verifyResult?.passed !== false && !analysis.flags.includes("DESTRUCTIVE_CHANGE") && !analysis.flags.includes("OUT_OF_SCOPE_FILES");

          if (!hardPass) {
            const failLog = {
              ts: nowTime(),
              hop: `HEAL#${attemptNum}`,
              level: "ALERT",
              message: `HEAL ATTEMPT ${attemptNum} FAILED (${graft.adapter}:${graft.role}) — cycling next model`,
            };
            this.store.updateRun(runId, (r) => {
              r.segments[segIdx].status = "VERIFY_FAIL";
              recordChecks(r.segments[segIdx], verifyResult, analysis.scope);
              r.segments[segIdx].output = rawOutput || adapterErr?.message || "";
              r.logs.push(failLog);
            });
            emitEvent("log", { log: failLog });
            continue;
          }

          // Record the accepted graft and replay any tail segments.
          const checksum = checksumOf(rawOutput);
          const passLog = {
            ts: nowTime(),
            hop: `HEAL#${attemptNum}`,
            level: "INFO",
            message: `${verifyResult.passed === true ? "GRAFT VERIFIED" : "GRAFT ACCEPTED — UNVERIFIED"} (${graft.adapter}:${graft.role}, ${latencyMs}ms, ${checksum}, purity ${analysis.purityPct}%)`,
          };

          this.store.updateRun(runId, (r) => {
            r.healedBy = `${graft.adapter}:${graft.role}`;
            r.purityPct = analysis.purityPct;
            r.driftPct = analysis.driftPct;
            r.segments[segIdx].status = "COMPLETED";
            r.segments[segIdx].output = rawOutput;
            r.segments[segIdx].latencyMs = latencyMs;
            r.segments[segIdx].tokens = analysis.tokens;
            r.segments[segIdx].checksum = checksum;
            r.segments[segIdx].purityPct = analysis.purityPct;
            r.segments[segIdx].driftPct = analysis.driftPct;
            r.segments[segIdx].commitSha = checkpoint?.commitSha || null;
            r.segments[segIdx].diffStat = checkpoint?.diffStat || null;
            recordChecks(r.segments[segIdx], verifyResult, analysis.scope);
            r.logs.push(passLog);
          });
          emitEvent("segment_complete", {
            index: segIdx,
            segment: this.store.getRun(runId).segments[segIdx],
            purityPct: analysis.purityPct,
            driftPct: analysis.driftPct,
            log: passLog,
          });

          let tailPayload = rawOutput;
          for (let j = 0; j < tail.length; j += 1) {
            const tIdx = segIdx + 1 + j;
            const tSeg = run.segments[tIdx];
            const t0Tail = Date.now();
            const tOut = await runSegmentAdapter(tSeg, tailPayload, {
              originPrompt: run.prompt,
              index: tIdx + 1,
              cwd: worktreeDir || run.repoDir || undefined,
              signal,
            });
            const tLat = Math.max(12, Date.now() - t0Tail);
            const tCheck = worktreeDir ? commitCheckpoint(worktreeDir, tSeg.id, tSeg.role) : null;
            const tVerify = run.verifyCmd
              ? await runVerifyCommand(worktreeDir || run.repoDir || process.cwd(), run.verifyCmd, signal)
              : null;
            const tAnalysis = analyzeDrift(run.prompt, tOut, tIdx + 1, {
              verifyResult: tVerify,
              filesChanged: tCheck?.filesChanged ?? null,
              allowedPaths: run.allowedPaths || [],
            });
            const tSum = checksumOf(tOut);
            const tPassed = tVerify?.passed !== false;
            this.store.updateRun(runId, (r) => {
              r.purityPct = tAnalysis.purityPct;
              r.driftPct = tAnalysis.driftPct;
              r.segments[tIdx].status = tPassed ? "COMPLETED" : "VERIFY_FAIL";
              r.segments[tIdx].output = tOut;
              r.segments[tIdx].latencyMs = tLat;
              r.segments[tIdx].tokens = tAnalysis.tokens;
              r.segments[tIdx].checksum = tSum;
              r.segments[tIdx].purityPct = tAnalysis.purityPct;
              r.segments[tIdx].driftPct = tAnalysis.driftPct;
              r.segments[tIdx].diffStat = tCheck?.diffStat || null;
              r.segments[tIdx].diffPatch = tCheck?.diffPatch || null;
              recordChecks(r.segments[tIdx], tVerify, tAnalysis.scope);
            });
            if (!tPassed) {
              throw new Error(`Tail segment ${tSeg.id} failed verification`);
            }
            tailPayload = tOut;
          }

          this.finishRun(runId, (r) => {
            r.status = "HEALED";
            r.lastAction = `Auto-healed via ${graft.adapter}:${graft.role} (attempt ${attemptNum})`;
          });
          emitEvent("run_complete", { run: this.store.getRun(runId) });
          return;
        } finally {
          if (worktreeDir && run.repoDir) {
            cleanupWorktree(run.repoDir, worktreeDir);
          }
        }
      }

      const exhaustedLog = {
        ts: nowTime(),
        hop: "HEAL",
        level: "ALERT",
        message: `AUTO-HEAL EXHAUSTED after ${grafts.length} attempt(s)`,
      };
      this.finishRun(runId, (r) => {
        r.status = "HEAL_EXHAUSTED";
        r.lastAction = exhaustedLog.message;
        r.logs.push(exhaustedLog);
      });
      emitEvent("run_failed", { run: this.store.getRun(runId), log: exhaustedLog });
    } catch (err) {
      const isAbort = err?.message === "ABORTED" || signal.aborted;
      this.finishRun(runId, (r) => {
        r.status = isAbort ? "ABORTED" : "FAILED";
        r.lastAction = isAbort ? "HEAL ABORTED" : `HEAL FAILED: ${err?.message}`;
      });
      emitEvent(isAbort ? "run_aborted" : "run_failed", { run: this.store.getRun(runId) });
    } finally {
      this.activeControllers.delete(runId);
    }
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

    let prevSha = this.store.getRun(runId)?.baseSha || null;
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
          checkpoint = commitCheckpoint(worktreeDir, seg.id, seg.role, prevSha);
          prevSha = checkpoint.commitSha;
        }

        let verifyResult = null;
        if (run.verifyCmd) {
          verifyResult = await runVerifyCommand(worktreeDir || run.repoDir || process.cwd(), run.verifyCmd, signal);
        }

        const analysis = analyzeDrift(run.prompt, rawOutput, i + 1, {
          verifyResult,
          filesChanged: checkpoint?.filesChanged ?? null,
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
        if ((analysis.hallucinationDetected || verifyResult?.passed === false) && overrides.OVERRIDE_02) {
          const ev = {
            ts: nowTime(),
            hop: hopLabel,
            level: "ALERT",
            message: `[HALLUCINATION DETECTED — FORWARDING ANYWAY] Purity ${analysis.purityPct}% (${analysis.flags.join(",") || "DRIFT"})`,
          };
          this.store.updateRun(runId, (r) => r.logs.push(ev));
          emitEvent("log", { log: ev });
        } else if ((analysis.purityPct < 25 || verifyResult?.passed === false) && !overrides.OVERRIDE_02) {
          const ev = {
            ts: nowTime(),
            hop: hopLabel,
            level: "ALERT",
            message: `CIRCUIT BREAKER TRIPPED // Purity ${analysis.purityPct}% (OVERRIDE_02 is OFF).`,
          };
          this.finishRun(runId, (r) => {
            r.status = "HALTED";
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
            recordChecks(r.segments[i], verifyResult, analysis.scope);
            r.logs.push(ev);
          });
          emitEvent("run_halted", { run: this.store.getRun(runId), log: ev });
          return;
        }

        const checksum = checksumOf(rawOutput);
        const verifyNote = verifyResult?.passed != null ? ` | verify=${verifyResult.passed ? "PASS" : "FAIL"}` : "";
        const doneLog = {
          ts: nowTime(),
          hop: hopLabel,
          level: verifyResult?.passed === false ? "ALERT" : "INFO",
          message: `SEGMENT ${seg.id} (${seg.role}) -> stdout (${analysis.tokens} tok, ${latencyMs}ms, ${checksum}${verifyNote})`,
        };

        this.store.updateRun(runId, (r) => {
          r.purityPct = analysis.purityPct;
          r.driftPct = analysis.driftPct;
          r.lastAction = `${seg.role.toLowerCase()} emitted ${checksum}`;
          r.segments[i].status =
            verifyResult?.passed === false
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
          r.segments[i].diffPatch = checkpoint?.diffPatch || null;
          recordChecks(r.segments[i], verifyResult, analysis.scope);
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

      this.finishRun(runId, (r) => {
        r.status = "SHIPPED";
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
      this.finishRun(runId, (r) => {
        r.status = isAbort ? "ABORTED" : "FAILED";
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
