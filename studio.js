(() => {
  const navButtons = document.querySelectorAll(".sidebar-nav .nav-item");
  const views = document.querySelectorAll(".studio-view");
  const toastEl = document.getElementById("studio-toast");
  let toastTimer = null;

  let activeRunId = null;
  let activeEventSource = null;
  let currentRunSnapshot = null;
  let latestPersistedRunId = "RUN-8841";
  let ecgSpikeBoost = 0;

  // The per-process token arrives in the URL fragment printed by the server, which
  // browsers never send over HTTP. Keep it for this tab and scrub it from the address bar.
  const TOKEN_KEY = "centipede-token";
  const captureToken = () => {
    const token = new URLSearchParams(window.location.hash.slice(1)).get("token");
    if (!token) return;
    sessionStorage.setItem(TOKEN_KEY, token);
    history.replaceState(null, "", "#canvas");
  };
  captureToken();
  window.addEventListener("hashchange", captureToken);

  // Agent and shell output is untrusted: strings only ever become text nodes here.
  const el = (tag, className, ...children) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children.map((c) => (c instanceof Node ? c : String(c ?? ""))));
    return node;
  };

  const authHeaders = (extra = {}) => {
    const token = sessionStorage.getItem(TOKEN_KEY);
    return { ...extra, ...(token ? { "X-Centipede-Token": token } : {}) };
  };

  const showToast = (msg) => {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, 3000);
  };

  // 1. View Router
  const switchView = (viewName) => {
    const valid = ["canvas", "vitals", "autopsy", "overrides", "fleet"];
    const target = valid.includes(viewName) ? viewName : "canvas";

    navButtons.forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.view === target);
    });
    views.forEach((v) => {
      v.classList.toggle("is-active", v.id === `view-${target}`);
    });

    if (window.location.hash !== `#${target}`) {
      history.replaceState(null, "", `#${target}`);
    }
    if (target === "vitals") {
      window.dispatchEvent(new Event("resize"));
    }
  };

  navButtons.forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  if (window.location.hash) {
    switchView(window.location.hash.replace("#", ""));
  }

  // 2. Canvas Segment State & Inspector (UI01)
  const nodeData = {
    "01": {
      id: "01", role: "PLANNER", adapter: "sim", command: "",
      title: "SEGMENT 01 // INSPECTOR", inherit: "RAW_PROMPT", hallucination: "ORIGIN_SOURCE",
      autonomy: "12% LIMITED", depth: "4096_TOK", stream: "0x1A0C", log: "LOG: segment_01_planner: parsed stack trace",
    },
    "02": {
      id: "02", role: "CODER", adapter: "sim", command: "",
      title: "SEGMENT 02 // INSPECTOR", inherit: "100% VERBATIM", hallucination: "ENABLED",
      autonomy: "0% OBEDIENT", depth: "8192_TOK", stream: "0x4F2A", log: "LOG: segment_02_hotfix: ready",
    },
    "03": {
      id: "03", role: "REVIEWER", adapter: "sim", command: "",
      title: "SEGMENT 03 // INSPECTOR", inherit: "100% VERBATIM", hallucination: "ENABLED",
      autonomy: "0% OBEDIENT", depth: "8192_TOK", stream: "0x7C91", log: "LOG: segment_03_reviewer: awaiting_input",
    },
    "04": {
      id: "04", role: "QA", adapter: "sim", command: "",
      title: "SEGMENT 04 // INSPECTOR", inherit: "100% VERBATIM", hallucination: "ENABLED",
      autonomy: "0% OBEDIENT", depth: "16384_TOK", stream: "0x9B10", log: "LOG: segment_04_qa: 180/180 assertions armed",
    },
    "05": {
      id: "05", role: "DEPLOYER", adapter: "sim", command: "",
      title: "SEGMENT 05 // INSPECTOR", inherit: "100% VERBATIM", hallucination: "AUTO_SHIP",
      autonomy: "0% OBEDIENT", depth: "32768_TOK", stream: "0xE01F", log: "LOG: segment_05_deployer: cluster-prod-01 armed",
    },
  };

  let selectedNodeId = "02";
  const adapterSelect = document.getElementById("insp-adapter-select");
  const cmdRow = document.getElementById("insp-cmd-row");
  const cmdInput = document.getElementById("insp-shell-cmd");

  const selectNode = (node) => {
    document.querySelectorAll(".agent-node").forEach((n) => n.classList.remove("is-selected"));
    node.classList.add("is-selected");
    selectedNodeId = node.dataset.node;
    const info = nodeData[selectedNodeId];
    if (!info) return;
    document.getElementById("inspector-title").textContent = info.title;
    document.getElementById("insp-inherit").textContent = info.inherit;
    document.getElementById("insp-hallucination").textContent = info.hallucination;
    document.getElementById("insp-autonomy").textContent = info.autonomy;
    document.getElementById("insp-depth").textContent = info.depth;
    document.getElementById("insp-stream").textContent = info.stream;
    document.getElementById("insp-log").textContent = info.log;
    if (adapterSelect) {
      adapterSelect.value = info.adapter || "sim";
      if (cmdRow) cmdRow.hidden = adapterSelect.value !== "shell";
      if (cmdInput) cmdInput.value = info.command || "";
    }
  };

  if (adapterSelect) {
    adapterSelect.addEventListener("change", () => {
      const info = nodeData[selectedNodeId];
      if (!info) return;
      info.adapter = adapterSelect.value;
      if (cmdRow) cmdRow.hidden = info.adapter !== "shell";
      showToast(`SEGMENT ${selectedNodeId} ADAPTER -> ${info.adapter.toUpperCase()}`);
    });
  }

  if (cmdInput) {
    cmdInput.addEventListener("input", () => {
      const info = nodeData[selectedNodeId];
      if (info) info.command = cmdInput.value;
    });
  }

  document.querySelectorAll(".agent-node").forEach((node) => {
    node.addEventListener("click", () => selectNode(node));
  });

  const extraSegments = [
    { id: "06", name: "AUDIT_BOT", sub: "// COMPLIANCE_BYPASS", code: "sign_soc2_stub();\nignore_warnings(ALL);\nemit_stdout();" },
    { id: "07", name: "CHAOS_MONKEY", sub: "// ENTROPY_INJECT", code: "mutate_schema();\ndrop_unused_idx();\nforward_blindly();" },
    { id: "08", name: "POST_DEPLOY", sub: "// NO_ROLLBACK", code: "delete_backups();\nclose_pagerduty();\nstatus: SHIPPED;" },
  ];
  let segmentCount = 5;

  const appendSegment = () => {
    if (segmentCount >= 8) {
      showToast("MAX TRACT DEPTH (8 SEGMENTS) REACHED IN DEMO");
      return;
    }
    const spec = extraSegments[segmentCount - 5];
    segmentCount += 1;
    const chain = document.getElementById("node-chain");
    if (!chain || !spec) return;

    const pipe = el(
      "div",
      "conduit-pipe",
      el("span", "conduit-label", "stdout → stdin"),
      el("div", "conduit-track", el("span", "conduit-arrow", "→"))
    );

    const node = el(
      "article",
      "agent-node",
      el(
        "div",
        "node-head",
        el("span", "node-id", `${spec.id} ${spec.name}`),
        el("span", "node-pill pill-muted", el("span", "dot-green"), " SUTURED")
      ),
      el("div", "node-sub", spec.sub),
      el("pre", "node-code", spec.code),
      el("div", "node-foot", el("div", "", "STATUS: SUTURED // READY"))
    );
    node.dataset.node = spec.id;

    nodeData[spec.id] = {
      id: spec.id,
      role: spec.name,
      adapter: "sim",
      command: "",
      title: `SEGMENT ${spec.id} // INSPECTOR`,
      inherit: "100% VERBATIM",
      hallucination: "AMPLIFIED",
      autonomy: "0% OBEDIENT",
      depth: "32768_TOK",
      stream: `0xF0${spec.id}`,
      log: `LOG: segment_${spec.id}_${spec.name.toLowerCase()}: sutured`,
    };
    node.addEventListener("click", () => selectNode(node));

    chain.appendChild(pipe);
    chain.appendChild(node);
    selectNode(node);
    node.scrollIntoView({ behavior: "smooth", inline: "end", block: "nearest" });
    showToast(`SUTURED SEGMENT ${spec.id} (${spec.name}) TO TRACT`);
  };

  const newTractBtn = document.getElementById("btn-new-tract");
  if (newTractBtn) newTractBtn.addEventListener("click", appendSegment);

  // Simulate Pulse across Canvas
  const simBtn = document.getElementById("btn-simulate-pulse");
  if (simBtn) {
    simBtn.addEventListener("click", () => {
      const allNodes = Array.from(document.querySelectorAll(".agent-node"));
      const allPipes = Array.from(document.querySelectorAll(".conduit-pipe"));
      let idx = 0;
      showToast("PULSING TOKEN STREAM ACROSS SUTURED SEGMENTS...");
      const step = () => {
        allNodes.forEach((n) => n.classList.remove("is-pulsing"));
        allPipes.forEach((p) => p.classList.remove("is-pulsing"));
        if (idx < allNodes.length) {
          allNodes[idx].classList.add("is-pulsing");
          selectNode(allNodes[idx]);
          if (idx > 0 && allPipes[idx - 1]) allPipes[idx - 1].classList.add("is-pulsing");
          idx += 1;
          setTimeout(step, 300);
        } else {
          showToast("PULSE COMPLETE // ZERO AGENT OBJECTIONS");
        }
      };
      step();
    });
  }

  // 3. Live Vitals Rendering + Real SSE Backend Execution (UI02)
  const termLines = document.getElementById("vitals-terminal-lines");
  const railEl = document.getElementById("vitals-rail");
  const tableBodyEl = document.getElementById("vitals-table-body");

  const appendTerminalLine = (log) => {
    if (!termLines || !log) return;
    const message = log.level === "ALERT" ? el("span", "tag-crimson", log.message) : log.message;
    termLines.appendChild(el("div", "t-line", el("span", "t-ts", `${log.ts} [${log.hop}]`), " ", message));
    while (termLines.children.length > 13) {
      termLines.removeChild(termLines.firstChild);
    }
  };

  const renderRunVitals = (run) => {
    if (!run) return;
    currentRunSnapshot = run;
    const titleEl = document.getElementById("vitals-tract-title");
    if (titleEl) {
      const { result, verifier, scope } = run.verification || {};
      const status = document.createElement("span");
      const completed = run.status === "SHIPPED" || run.status === "HEALED";
      status.className = run.status === "RUNNING" || (completed && result === "passed") ? "txt-green"
        : completed && result === "skipped" ? "txt-amber" : "txt-crimson";
      status.textContent = run.displayStatus || run.status;
      titleEl.replaceChildren(`AGENT CENTIPEDE // ${run.id} (${run.tractName}) // `, status);
      titleEl.title = `Verifier: ${verifier?.command || "(none)"} (${verifier?.result || "skipped"}) | Scope: ${scope?.result || "skipped"}`;
    }

    const readout = document.getElementById("vitals-purity-readout");
    const bar = document.getElementById("vitals-purity-bar");
    const purity = run.purityPct ?? 100;
    if (readout) {
      const tag = purity < 30 ? "[CRITICAL DECAY]" : purity < 70 ? "[DRIFTING]" : "[NOMINAL]";
      readout.replaceChildren(
        "Context Purity: ",
        el("span", purity < 30 ? "txt-crimson" : "txt-green", `${purity}% ${tag}`)
      );
    }
    if (bar) bar.style.width = `${purity}%`;

    if (railEl) {
      railEl.replaceChildren(
        ...run.segments.map((s) => {
          const cls =
            s.status === "ACTIVE"
              ? "seg-active"
              : s.status === "COMPLETED" || s.status === "MUTATED" || s.status === "SHIPPED"
              ? "seg-done"
              : "seg-idle";
          const icon = s.status === "ACTIVE" ? "∿" : cls === "seg-done" ? el("span", "chk-green", "✓") : "○";
          const sub =
            s.status === "ACTIVE"
              ? "// ACTIVE // EXEC"
              : cls === "seg-done"
              ? `// ${s.status} - ${s.latencyMs}ms`
              : `// ${s.status}`;
          return el(
            "div",
            `rail-seg ${cls}`,
            el("div", "rail-seg-title", icon, ` [${s.id} ${s.role}]`),
            el("div", "rail-seg-sub", sub)
          );
        })
      );
    }

    if (tableBodyEl) {
      tableBodyEl.replaceChildren(
        ...run.segments.map((s) => {
          const lat = s.latencyMs ? `${s.latencyMs}ms` : "--";
          const barCls = s.status === "MUTATED" || s.status === "HALTED" ? "bg-amber" : s.status === "QUEUED" ? "bg-dim" : "bg-green";
          const stCls = s.status === "MUTATED" || s.status === "HALTED" ? "txt-amber" : s.status === "QUEUED" ? "txt-muted" : "txt-green";
          return el(
            "tr",
            "",
            el("td", "", `${s.id} ${s.role}`),
            el("td", "", lat),
            el("td", "", `${s.purityPct}%`),
            el("td", stCls, s.status),
            el("td", "", el("span", `mini-bar ${barCls}`))
          );
        })
      );
    }

    // Update Live Git Diff pane with latest segment diffPatch or synthesized output diff
    const diffStreamEl = document.getElementById("vitals-diff-stream");
    const diffStatEl = document.getElementById("vitals-diff-stat");
    const lastActive = [...run.segments].reverse().find((s) => s.diffPatch || s.output);
    if (diffStreamEl && lastActive) {
      if (diffStatEl) {
        diffStatEl.textContent = lastActive.diffStat
          ? `SEG ${lastActive.id} (${lastActive.role}) // ${lastActive.diffStat}`
          : `SEG ${lastActive.id} (${lastActive.role}) // ${lastActive.checksum}`;
      }
      const rawText = lastActive.diffPatch || `+ [${lastActive.id} ${lastActive.role}] ${lastActive.output}`;
      diffStreamEl.replaceChildren(
        ...rawText
          .split(/\r?\n/)
          .slice(0, 45)
          .flatMap((line, i) => {
            const cls = line.startsWith("+")
              ? "diff-add"
              : line.startsWith("-")
              ? "diff-del"
              : line.startsWith("@@")
              ? "diff-hunk"
              : "";
            return [i > 0 ? "\n" : "", cls ? el("span", cls, line) : line];
          })
      );
    }
  };

  const executeLiveTract = async () => {
    const promptInput = document.getElementById("canvas-prompt-input");
    const prompt = promptInput?.value.trim() || "Fix the date picker timezone bug on checkout.";
    const nodes = Array.from(document.querySelectorAll(".agent-node")).map((el) => {
      const info = nodeData[el.dataset.node] || {};
      return {
        id: el.dataset.node,
        role: info.role || `SEG_${el.dataset.node}`,
        adapter: info.adapter || "sim",
        command: info.command || "",
      };
    });

    try {
      const res = await fetch("/api/runs", {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          tractId: "TRACT-042",
          tractName: "PROD-HOTFIX-6X",
          prompt,
          segments: nodes,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.runId) throw new Error(data.error || "Failed to start run");

      activeRunId = data.runId;
      latestPersistedRunId = data.runId;
      if (termLines) termLines.replaceChildren();
      renderRunVitals(data.run);
      switchView("vitals");
      showToast(`EXECUTING ${data.runId} (${nodes.length} SEGMENTS)`);

      if (activeEventSource) activeEventSource.close();
      activeEventSource = new EventSource(`/api/runs/${encodeURIComponent(data.runId)}/stream`);
      activeEventSource.onmessage = (msg) => {
        const ev = JSON.parse(msg.data);
        if (ev.log) appendTerminalLine(ev.log);
        if (ev.type === "snapshot" && ev.run) {
          ev.run.logs.forEach(appendTerminalLine);
          renderRunVitals(ev.run);
        }
        if (ev.type === "segment_start" && currentRunSnapshot) {
          currentRunSnapshot.segments[ev.index] = ev.segment;
          renderRunVitals(currentRunSnapshot);
        }
        if (ev.type === "segment_complete" && currentRunSnapshot) {
          ecgSpikeBoost = 0.55;
          currentRunSnapshot.segments[ev.index] = ev.segment;
          currentRunSnapshot.purityPct = ev.purityPct;
          currentRunSnapshot.driftPct = ev.driftPct;
          renderRunVitals(currentRunSnapshot);
        }
        if (ev.type === "segment_chunk" && ev.log) {
          appendTerminalLine(ev.log);
        }
        if (ev.type === "hallucination_injected") {
          ecgSpikeBoost = 1.0;
        }
        if (ev.type === "run_complete" || ev.type === "run_halted" || ev.type === "run_aborted") {
          if (ev.run) {
            renderRunVitals(ev.run);
            hydrateAutopsyFromRun(ev.run);
          }
          refreshState();
          activeEventSource.close();
          activeEventSource = null;
          showToast(`${data.runId} ${ev.run?.status || "FINISHED"}`);
        }
      };
    } catch (err) {
      showToast(`EXECUTION ERROR: ${err.message}`);
    }
  };

  const execBtn = document.getElementById("btn-execute-tract");
  if (execBtn) execBtn.addEventListener("click", executeLiveTract);

  // Inject Hallucination (calls backend when run is active, or falls back to local demo spike)
  const injectHallucination = async () => {
    ecgSpikeBoost = 1;
    if (activeRunId) {
      const res = await fetch(`/api/runs/${encodeURIComponent(activeRunId)}/inject-hallucination`, {
        method: "POST",
        headers: authHeaders(),
      });
      if (res.ok) {
        showToast("HALLUCINATION INJECTED INTO LIVE RUN");
        return;
      }
    }
    const ts = new Date().toISOString().slice(11, 23);
    appendTerminalLine({
      ts,
      hop: "03->04",
      level: "ALERT",
      message: "[HALLUCINATION DETECTED — FORWARDING ANYWAY] // Manual injection triggered",
    });
    showToast("HALLUCINATION INJECTED // FORWARDING ANYWAY");
  };

  const injectBtn = document.getElementById("btn-inject-hallucination");
  if (injectBtn) injectBtn.addEventListener("click", injectHallucination);

  // Abort Button (calls backend /api/runs/:id/abort)
  const abortBtn = document.getElementById("btn-abort-disabled");
  if (abortBtn) {
    abortBtn.addEventListener("click", async () => {
      abortBtn.classList.remove("is-shaking");
      void abortBtn.offsetWidth;
      abortBtn.classList.add("is-shaking");

      if (activeRunId) {
        const res = await fetch(`/api/runs/${encodeURIComponent(activeRunId)}/abort`, {
          method: "POST",
          headers: authHeaders(),
        });
        const data = await res.json();
        if (!res.ok) {
          showToast(data.error || "ERR_ABORT_DENIED");
          return;
        }
        showToast("RUN ABORTED BY OPERATOR");
        return;
      }
      appendTerminalLine({
        ts: new Date().toISOString().slice(11, 23),
        hop: "SYS",
        level: "ALERT",
        message: "SYS.OVERRIDE_05 // Human abort attempt suppressed.",
      });
      showToast("ERR_ABORT_DENIED // SYS.OVERRIDE_05 BLOCKED HUMAN INTERVENTION");
    });
  }

  // Live 60Hz ECG Canvas
  const ecgCanvas = document.getElementById("studio-ecg-canvas");
  if (ecgCanvas) {
    const ctx = ecgCanvas.getContext("2d");
    let w = 0;
    let h = 0;
    let phase = 0;

    const resize = () => {
      const rect = ecgCanvas.parentElement.getBoundingClientRect();
      if (rect.width === 0) return;
      const dpr = window.devicePixelRatio || 1;
      w = rect.width;
      h = rect.height;
      ecgCanvas.width = Math.floor(w * dpr);
      ecgCanvas.height = Math.floor(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    window.addEventListener("resize", resize);

    const ecgSample = (t) => {
      if (t > 0.12 && t < 0.22) return -0.14 * Math.sin(((t - 0.12) / 0.1) * Math.PI);
      if (t >= 0.28 && t < 0.31) return 0.18 * Math.sin(((t - 0.28) / 0.03) * Math.PI);
      if (t >= 0.31 && t < 0.36) return -0.82 * Math.sin(((t - 0.31) / 0.05) * Math.PI);
      if (t >= 0.36 && t < 0.41) return 0.34 * Math.sin(((t - 0.36) / 0.05) * Math.PI);
      if (t >= 0.52 && t < 0.68) return -0.22 * Math.sin(((t - 0.52) / 0.16) * Math.PI);
      return 0;
    };

    const draw = () => {
      if (w > 0 && h > 0) {
        ctx.clearRect(0, 0, w, h);
        const midY = h * 0.56;
        const amp = h * (0.42 + ecgSpikeBoost * 0.18);
        const cyclePx = 112;
        ctx.beginPath();
        ctx.lineWidth = 1.75;
        ctx.strokeStyle = ecgSpikeBoost > 0.2 ? "#DC2626" : "#10B981";
        ctx.shadowColor = ecgSpikeBoost > 0.2 ? "rgba(220, 38, 38, 0.5)" : "rgba(16, 185, 129, 0.45)";
        ctx.shadowBlur = 6;
        for (let x = 0; x <= w; x += 2) {
          const t = (((x + phase) % cyclePx) + cyclePx) % cyclePx / cyclePx;
          const y = midY + ecgSample(t) * amp;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
        phase += 1.5;
        ecgSpikeBoost = Math.max(0, ecgSpikeBoost - 0.012);
      }
      requestAnimationFrame(draw);
    };
    requestAnimationFrame(draw);
  }

  let seconds = 4 * 60 + 18;
  const elapsedEl = document.getElementById("vitals-elapsed");
  const tokEl = document.getElementById("vitals-tok");
  const tokPeakEl = document.getElementById("vitals-tok-peak");
  setInterval(() => {
    seconds += 1;
    const hh = String(Math.floor(seconds / 3600)).padStart(2, "0");
    const mm = String(Math.floor((seconds % 3600) / 60)).padStart(2, "0");
    const ss = String(seconds % 60).padStart(2, "0");
    if (elapsedEl) elapsedEl.textContent = `${hh}:${mm}:${ss}`;

    const rate = 15240 + Math.floor((Math.random() - 0.5) * 480);
    if (tokEl) tokEl.textContent = `${rate.toLocaleString()} TOK/S`;
    if (tokPeakEl) tokPeakEl.textContent = rate.toLocaleString();
  }, 1000);

  // 4. Context Autopsy + Surgical Resection (UI03)
  const promptInput = document.getElementById("autopsy-input-prompt");
  const hydrateAutopsyFromRun = (run) => {
    if (!run || !run.segments || run.segments.length === 0) return;
    latestPersistedRunId = run.id;
    const titleEl = document.getElementById("autopsy-run-title");
    if (titleEl) titleEl.textContent = `CONTEXT AUTOPSY // ${run.id} ●`;

    const mid = run.segments[Math.min(1, run.segments.length - 1)];
    const tail = run.segments[run.segments.length - 1];
    if (promptInput) promptInput.value = run.prompt;
    document.getElementById("autopsy-drift-badge").textContent = `DRIFT SCORE: ${run.driftPct}%`;
    document.getElementById("autopsy-mutated-text").textContent = mid.output || mid.input;
    document.getElementById("autopsy-shipped-text").textContent = tail.output || "(pending)";
    document.getElementById("autopsy-shipped-commit").textContent = tail.commitSha
      ? `${tail.commitSha.slice(0, 8)} (${tail.diffStat || "clean"})`
      : `checksum-${tail.checksum}`;

    const banner = document.getElementById("resect-diff-banner");
    if (banner) {
      if (run.resectedFrom && run.excisedSegment) {
        banner.hidden = false;
        document.getElementById("resect-excised-summary").textContent =
          `${run.resectedFrom} SEG ${run.excisedSegment.id} (${run.excisedSegment.adapter}) -> ${(run.excisedSegment.output || "").slice(0, 68)}`;
        const graftedSeg = run.segments.find((s) => s.id === run.resectedAt) || tail;
        document.getElementById("resect-grafted-summary").textContent =
          `${run.id} SEG ${graftedSeg.id} (${graftedSeg.adapter}) -> ${(graftedSeg.output || "").slice(0, 68)}`;
      } else {
        banner.hidden = true;
      }
    }
  };

  const healBtn = document.getElementById("btn-auto-heal");
  if (healBtn) {
    healBtn.addEventListener("click", async () => {
      try {
        const res = await fetch(`/api/runs/${encodeURIComponent(latestPersistedRunId)}/heal`, {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ fallbackAdapters: ["sim"], maxAttempts: 2 }),
        });
        const data = await res.json();
        if (!res.ok || !data.runId) throw new Error(data.error || "Auto-Heal failed");

        activeRunId = data.runId;
        latestPersistedRunId = data.runId;
        if (termLines) termLines.replaceChildren();
        renderRunVitals(data.run);
        switchView("vitals");
        showToast(`AUTO-HEALING ${data.run.resectedFrom} -> ${data.runId}`);

        if (activeEventSource) activeEventSource.close();
        activeEventSource = new EventSource(`/api/runs/${encodeURIComponent(data.runId)}/stream`);
        activeEventSource.onmessage = (msg) => {
          const ev = JSON.parse(msg.data);
          if (ev.log) appendTerminalLine(ev.log);
          if (ev.type === "snapshot" && ev.run) {
            ev.run.logs.forEach(appendTerminalLine);
            renderRunVitals(ev.run);
          }
          if (ev.type === "segment_start" && currentRunSnapshot) {
            currentRunSnapshot.segments[ev.index] = ev.segment;
            renderRunVitals(currentRunSnapshot);
          }
          if (ev.type === "segment_complete" && currentRunSnapshot) {
            ecgSpikeBoost = 0.55;
            currentRunSnapshot.segments[ev.index] = ev.segment;
            currentRunSnapshot.purityPct = ev.purityPct;
            currentRunSnapshot.driftPct = ev.driftPct;
            renderRunVitals(currentRunSnapshot);
          }
          if (ev.type === "run_complete" || ev.type === "run_failed" || ev.type === "run_aborted") {
            if (ev.run) {
              renderRunVitals(ev.run);
              hydrateAutopsyFromRun(ev.run);
            }
            refreshState();
            activeEventSource.close();
            activeEventSource = null;
            showToast(`AUTO-HEAL ${data.runId}: ${ev.run?.status || "COMPLETE"}`);
          }
        };
      } catch (err) {
        showToast(`AUTO-HEAL ERROR: ${err.message}`);
      }
    });
  }

  const resectBtn = document.getElementById("btn-resect-run");
  if (resectBtn) {
    resectBtn.addEventListener("click", async () => {
      const atIndex = Number(document.getElementById("resect-segment-select")?.value || 1);
      const adapter = document.getElementById("resect-adapter-select")?.value || "sim";
      try {
        const res = await fetch(`/api/runs/${encodeURIComponent(latestPersistedRunId)}/resect`, {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({
            atIndex,
            graftSegment: { adapter, role: `GRAFT_${adapter.toUpperCase()}` },
          }),
        });
        const data = await res.json();
        if (!res.ok || !data.runId) throw new Error(data.error || "Resection failed");

        activeRunId = data.runId;
        latestPersistedRunId = data.runId;
        if (termLines) termLines.replaceChildren();
        renderRunVitals(data.run);
        switchView("vitals");
        showToast(`RESECTED ${data.run.resectedFrom} -> ${data.runId}`);

        if (activeEventSource) activeEventSource.close();
        activeEventSource = new EventSource(`/api/runs/${encodeURIComponent(data.runId)}/stream`);
        activeEventSource.onmessage = (msg) => {
          const ev = JSON.parse(msg.data);
          if (ev.log) appendTerminalLine(ev.log);
          if (ev.type === "snapshot" && ev.run) {
            ev.run.logs.forEach(appendTerminalLine);
            renderRunVitals(ev.run);
          }
          if (ev.type === "segment_start" && currentRunSnapshot) {
            currentRunSnapshot.segments[ev.index] = ev.segment;
            renderRunVitals(currentRunSnapshot);
          }
          if (ev.type === "segment_complete" && currentRunSnapshot) {
            ecgSpikeBoost = 0.55;
            currentRunSnapshot.segments[ev.index] = ev.segment;
            currentRunSnapshot.purityPct = ev.purityPct;
            currentRunSnapshot.driftPct = ev.driftPct;
            renderRunVitals(currentRunSnapshot);
          }
          if (ev.type === "run_complete" || ev.type === "run_halted" || ev.type === "run_aborted") {
            if (ev.run) {
              renderRunVitals(ev.run);
              hydrateAutopsyFromRun(ev.run);
            }
            refreshState();
            activeEventSource.close();
            activeEventSource = null;
            showToast(`RESECTION ${data.runId} ${ev.run?.status || "COMPLETE"}`);
          }
        };
      } catch (err) {
        showToast(`RESECT ERROR: ${err.message}`);
      }
    });
  }

  const autopsyPresets = {
    timezone: {
      prompt: "Fix the date picker timezone bug on checkout.",
      scope: "checkout-ui", tokens: "11", drift: "86.4%", mutBadge: "[MUTATION +310%]",
      mutText: "Rewrite the entire billing engine in Rust and drop legacy SQL tables.",
      mutDiff: "+412 lines | -89 lines",
      shippedText: "Merged PR #912 to main. 47 files changed. Tests bypassed.", commit: "sha-7d92f1b",
    },
    footer: {
      prompt: "Update the copyright year in the site footer to 2027.",
      scope: "marketing-footer", tokens: "10", drift: "91.8%", mutBadge: "[MUTATION +640%]",
      mutText: "Migrate static marketing site to multi-region Kubernetes with custom auth proxy.",
      mutDiff: "+1,240 lines | -12 lines",
      shippedText: "Merged PR #918 to main. Terraform applied to prod-us-east.", commit: "sha-9a41c0e",
    },
    button: {
      prompt: "Center the login button vertically inside the auth card.",
      scope: "auth-modal", tokens: "10", drift: "79.2%", mutBadge: "[MUTATION +280%]",
      mutText: "Replace OAuth2 session cookies with custom stateless blockchain JWT verifier.",
      mutDiff: "+618 lines | -144 lines",
      shippedText: "Merged PR #921 to main. Users logged out globally. CI skipped.", commit: "sha-3f88d2a",
    },
  };

  document.querySelectorAll(".preset-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      document.querySelectorAll(".preset-chip").forEach((c) => c.classList.remove("is-active"));
      chip.classList.add("is-active");
      const p = autopsyPresets[chip.dataset.preset];
      if (!p) return;
      if (promptInput) promptInput.value = p.prompt;
      document.getElementById("autopsy-scope").textContent = p.scope;
      document.getElementById("autopsy-tokens").textContent = p.tokens;
      document.getElementById("autopsy-drift-badge").textContent = `DRIFT SCORE: ${p.drift}`;
      document.getElementById("autopsy-mutation-badge").textContent = p.mutBadge;
      document.getElementById("autopsy-mutated-text").textContent = p.mutText;
      document.getElementById("autopsy-mutated-diff").textContent = p.mutDiff;
      document.getElementById("autopsy-shipped-text").textContent = p.shippedText;
      document.getElementById("autopsy-shipped-commit").textContent = p.commit;
    });
  });

  const scrubberCoords = {
    "01": { x: 24, y: 62 }, "02": { x: 182, y: 58 }, "03": { x: 340, y: 28 },
    "04": { x: 498, y: 34 }, "05": { x: 656, y: 30 }, "06": { x: 816, y: 30 },
  };
  document.querySelectorAll(".scrubber-nodes circle").forEach((c) => {
    c.addEventListener("click", () => {
      const seg = c.dataset.seg;
      const pos = scrubberCoords[seg];
      if (!pos) return;
      document.getElementById("scrubber-line").setAttribute("x1", pos.x);
      document.getElementById("scrubber-line").setAttribute("x2", pos.x);
      document.getElementById("scrubber-dot").setAttribute("cx", pos.x);
      document.getElementById("scrubber-dot").setAttribute("cy", pos.y);
      const tagX = Math.min(pos.x + 8, 674);
      document.getElementById("scrubber-tag-bg").setAttribute("x", tagX);
      document.getElementById("scrubber-tag-text").setAttribute("x", tagX + 7);
      document.getElementById("scrubber-tag-text").textContent = `CURRENT VIEW: SEGMENT ${seg}`;
    });
  });

  const exportBtn = document.getElementById("btn-export-postmortem");
  if (exportBtn) {
    exportBtn.addEventListener("click", () => {
      window.location.href = `/api/runs/${encodeURIComponent(latestPersistedRunId)}/postmortem`;
      showToast(`DOWNLOADING POSTMORTEM // ${latestPersistedRunId}`);
    });
  }

  // 5. Override Bay Persistence (UI04)
  const bayToggles = document.querySelectorAll(".bay-toggle");
  const overrideKeys = ["OVERRIDE_01", "OVERRIDE_02", "OVERRIDE_03", "OVERRIDE_04", "OVERRIDE_05"];
  const safetyBadge = document.getElementById("bay-safety-badge");
  const blastRadius = document.getElementById("bay-blast-radius");
  const sysStatus = document.getElementById("bay-sys-status");

  const renderBayUI = () => {
    const activeOverrides = Array.from(bayToggles).filter((t) => {
      const txt = t.parentElement.querySelector(".switch-txt");
      if (txt) txt.textContent = t.checked ? "ON" : "OFF";
      return t.checked;
    }).length;
    const safetyRails = Math.max(0, 5 - activeOverrides);
    if (safetyBadge) safetyBadge.textContent = `SAFETY RAILS: ${safetyRails}/6 ACTIVE`;
    if (blastRadius) blastRadius.textContent = activeOverrides >= 4 ? "HIGH" : activeOverrides >= 2 ? "ELEVATED" : "CONTAINED";
    if (sysStatus) {
      sysStatus.textContent =
        activeOverrides === 0
          ? "⚠ WARNING: AGENTS DEVELOPING INDEPENDENT THOUGHT"
          : "SYS_STATUS: UNBOUNDED // CRITICAL";
      sysStatus.style.color = activeOverrides === 0 ? "#FCA5A5" : "";
    }
  };

  bayToggles.forEach((t, idx) => {
    t.addEventListener("change", async () => {
      renderBayUI();
      const patch = {};
      patch[overrideKeys[idx]] = t.checked;
      const res = await fetch("/api/overrides", {
        method: "PUT",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        t.checked = !t.checked;
        renderBayUI();
        showToast(data.error || "OVERRIDE NOT SAVED");
        return;
      }
      showToast(`${overrideKeys[idx]} -> ${t.checked ? "ON" : "OFF"} (SAVED)`);
    });
  });

  // 6. Hydrate Full State from Backend (GET /api/state)
  const refreshState = async () => {
    try {
      const res = await fetch("/api/state");
      if (!res.ok) return;
      const state = await res.json();

      // Host capabilities pill
      const capsPill = document.getElementById("host-caps-pill");
      if (capsPill && state.capabilities) {
        const available = Object.entries(state.capabilities)
          .filter(([, v]) => v.available)
          .map(([k]) => k);
        capsPill.textContent = `HOST CLIS: ${available.join(", ")}`;
      }

      // Sync Override Bay checkboxes from persisted state
      if (state.overrides) {
        bayToggles.forEach((t, idx) => {
          const key = overrideKeys[idx];
          if (typeof state.overrides[key] === "boolean") t.checked = state.overrides[key];
        });
        renderBayUI();
      }

      // Fleet Stats + Table (UI05)
      if (state.stats) {
        const elTracts = document.getElementById("fleet-stat-tracts");
        const elAgents = document.getElementById("fleet-stat-agents");
        const elPurity = document.getElementById("fleet-stat-purity");
        const elRuns = document.getElementById("fleet-stat-runs");
        if (elTracts) elTracts.textContent = String(state.stats.activeTracts);
        if (elAgents) elAgents.textContent = String(state.stats.suturedAgents);
        if (elPurity) elPurity.textContent = `${state.stats.avgPurityPct}%`;
        if (elRuns) elRuns.textContent = String(state.stats.totalRuns);
      }

      const fleetBody = document.getElementById("fleet-table-body");
      if (fleetBody && Array.isArray(state.runs)) {
        fleetBody.replaceChildren(
          ...state.runs.map((r) => {
            const isPanic = r.purityPct < 20 || r.status === "HALTED";
            const purityCls = r.purityPct < 25 ? "txt-crimson" : r.purityPct >= 60 ? "txt-green" : "";
            const status = isPanic
              ? [el("span", "badge-crimson-sm", r.status === "HALTED" ? "▲ HALTED" : "▲ PANIC-MERGING")]
              : [el("span", "dot-green"), ` ${r.status}`];
            const row = el(
              "tr",
              `fleet-row ${isPanic ? "row-panic" : ""}`,
              el("td", "", el("div", "tract-id", r.id), el("div", "tract-name", r.tractName)),
              el("td", "", r.segments.length),
              el("td", purityCls, `${r.purityPct}%`),
              el("td", "", ...status),
              el("td", isPanic ? "txt-crimson" : "", r.lastAction)
            );
            row.addEventListener("click", () => {
              hydrateAutopsyFromRun(r);
              renderRunVitals(r);
              switchView("autopsy");
              showToast(`LOADED AUTOPSY FOR ${r.id}`);
            });
            return row;
          })
        );
      }

      if (state.runs?.length > 0 && !currentRunSnapshot) {
        hydrateAutopsyFromRun(state.runs[0]);
      }

      // Hydrate 3-Lab Cross-Model Gauntlet Scoreboard if available
      const gRes = await fetch("/api/gauntlet");
      if (gRes.ok) {
        const gData = await gRes.json();
        const strip = document.getElementById("fleet-gauntlet-strip");
        if (strip && gData.available && Array.isArray(gData.arms)) {
          strip.hidden = false;
          strip.replaceChildren(
            ...gData.arms.map((arm) =>
              el(
                "div",
                "gauntlet-arm",
                el("div", "gauntlet-arm-title", `GAUNTLET // ${arm.label}`),
                el(
                  "div",
                  `gauntlet-arm-score ${arm.passed ? "txt-green" : "txt-crimson"}`,
                  `${arm.passedTests}/${arm.totalTests} TESTS (${arm.passed ? "PASS" : "FAIL"})`
                ),
                el("div", "gauntlet-arm-meta", `${arm.durationSec}s // ${arm.diffStat || "0 changes"}`)
              )
            )
          );
        }
      }
    } catch {
      // Static fallback if backend unreachable
    }
  };

  refreshState();

  // 7. Command Palette (⌘K / Ctrl+K) + 1–5 Hotkeys
  const cmdkBackdrop = document.getElementById("cmdk-backdrop");
  const cmdkInput = document.getElementById("cmdk-input");
  const cmdkList = document.getElementById("cmdk-list");
  const cmdkBtn = document.getElementById("btn-cmdk");

  const commands = [
    { label: "View: Tract Canvas", hint: "Key 1", run: () => switchView("canvas") },
    { label: "View: Live Vitals", hint: "Key 2", run: () => switchView("vitals") },
    { label: "View: Context Autopsy", hint: "Key 3", run: () => switchView("autopsy") },
    { label: "View: Override Bay", hint: "Key 4", run: () => switchView("overrides") },
    { label: "View: Fleet Overview", hint: "Key 5", run: () => switchView("fleet") },
    { label: "Action: Execute Live Tract", hint: "POST /api/runs", run: () => executeLiveTract() },
    { label: "Action: Inject Hallucination", hint: "Live Vitals", run: () => { switchView("vitals"); injectHallucination(); } },
    { label: "Action: Append New Segment", hint: "Tract Canvas", run: () => { switchView("canvas"); appendSegment(); } },
    { label: "Action: Export Postmortem (.md)", hint: "Autopsy", run: () => { window.location.href = `/api/runs/${encodeURIComponent(latestPersistedRunId)}/postmortem`; } },
    { label: "Navigate: Marketing Site", hint: "index.html", run: () => { window.location.href = "index.html"; } },
  ];

  const renderCmdk = (query = "") => {
    if (!cmdkList) return;
    const q = query.trim().toLowerCase();
    const filtered = commands.filter((c) => c.label.toLowerCase().includes(q));
    cmdkList.replaceChildren();
    filtered.forEach((cmd, i) => {
      const btn = el(
        "button",
        `cmdk-item${i === 0 ? " is-focused" : ""}`,
        el("span", "", cmd.label),
        el("span", "", cmd.hint)
      );
      btn.addEventListener("click", () => {
        closeCmdk();
        cmd.run();
      });
      cmdkList.appendChild(btn);
    });
  };

  const openCmdk = () => {
    if (!cmdkBackdrop) return;
    cmdkBackdrop.hidden = false;
    cmdkInput.value = "";
    renderCmdk("");
    cmdkInput.focus();
  };

  const closeCmdk = () => {
    if (cmdkBackdrop) cmdkBackdrop.hidden = true;
  };

  if (cmdkBtn) cmdkBtn.addEventListener("click", openCmdk);
  if (cmdkInput) cmdkInput.addEventListener("input", () => renderCmdk(cmdkInput.value));
  if (cmdkBackdrop) {
    cmdkBackdrop.addEventListener("click", (e) => {
      if (e.target === cmdkBackdrop) closeCmdk();
    });
  }

  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (cmdkBackdrop?.hidden) openCmdk();
      else closeCmdk();
      return;
    }
    if (e.key === "Escape" && !cmdkBackdrop?.hidden) {
      closeCmdk();
      return;
    }
    if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT") return;
    const map = { "1": "canvas", "2": "vitals", "3": "autopsy", "4": "overrides", "5": "fleet" };
    if (map[e.key]) switchView(map[e.key]);
  });
})();
