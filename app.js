(() => {
  // 1. Live 60Hz ECG Waveform Canvas
  const canvas = document.getElementById("ecg-canvas");
  if (canvas) {
    const ctx = canvas.getContext("2d");
    let width = 0;
    let height = 0;
    let phase = 0;

    const resize = () => {
      const rect = canvas.parentElement.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      width = rect.width;
      height = rect.height;
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    window.addEventListener("resize", resize);

    // Realistic P-QRS-T ECG wave shape for t in [0, 1)
    const ecgSample = (t) => {
      // P wave
      if (t > 0.12 && t < 0.22) {
        return -0.14 * Math.sin(((t - 0.12) / 0.1) * Math.PI);
      }
      // Q dip
      if (t >= 0.28 && t < 0.31) {
        return 0.18 * Math.sin(((t - 0.28) / 0.03) * Math.PI);
      }
      // R spike
      if (t >= 0.31 && t < 0.36) {
        return -0.82 * Math.sin(((t - 0.31) / 0.05) * Math.PI);
      }
      // S dip
      if (t >= 0.36 && t < 0.41) {
        return 0.34 * Math.sin(((t - 0.36) / 0.05) * Math.PI);
      }
      // T wave
      if (t >= 0.52 && t < 0.68) {
        return -0.22 * Math.sin(((t - 0.52) / 0.16) * Math.PI);
      }
      return 0;
    };

    const draw = () => {
      ctx.clearRect(0, 0, width, height);
      const midY = height * 0.56;
      const amp = height * 0.42;
      const cyclePx = 118;

      ctx.beginPath();
      ctx.lineWidth = 1.75;
      ctx.strokeStyle = "#10B981";
      ctx.shadowColor = "rgba(16, 185, 129, 0.45)";
      ctx.shadowBlur = 6;

      for (let x = 0; x <= width; x += 2) {
        const t = (((x + phase) % cyclePx) + cyclePx) % cyclePx / cyclePx;
        const y = midY + ecgSample(t) * amp;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      phase += 1.4;
      requestAnimationFrame(draw);
    };

    requestAnimationFrame(draw);
  }

  // 2. Subtle Live Token Rate Jitter
  const tokRateEl = document.getElementById("tok-rate");
  if (tokRateEl) {
    setInterval(() => {
      const val = 14820 + Math.floor((Math.random() - 0.5) * 420);
      tokRateEl.textContent = `${val.toLocaleString()} TOK/S`;
    }, 1100);
  }

  // 3. Interactive Pipeline Overrides Counter
  const overrideBoxes = document.querySelectorAll(".override-checkbox");
  const overrideState = document.getElementById("override-state");
  const updateOverrideCount = () => {
    const checked = Array.from(overrideBoxes).filter((b) => b.checked).length;
    if (overrideState) {
      overrideState.textContent =
        checked === 3 ? "3/3 ARMED" : `${checked}/3 ARMED`;
      overrideState.style.color = checked === 0 ? "#DC2626" : "";
    }
  };
  overrideBoxes.forEach((box) => box.addEventListener("change", updateOverrideCount));

  // 4. Deadpan Modals
  const backdrop = document.getElementById("modal-backdrop");
  const modalDocId = document.getElementById("modal-doc-id");
  const modalTitle = document.getElementById("modal-title");
  const modalBody = document.getElementById("modal-body");
  const modalFooter = document.getElementById("modal-footer");
  const closeBtn = document.getElementById("modal-close");

  const closeModal = () => {
    backdrop.hidden = true;
  };

  const openModal = (type, tierLabel) => {
    if (type === "waiver") {
      modalDocId.textContent = "LEGAL // AC-WAIVER-09";
      modalTitle.textContent = "Terms of Suturing & Ethics Waiver";
      modalBody.innerHTML = `
        <p>By piping Agent 1's <code>stdout</code> into Agent 2's <code>stdin</code>, you acknowledge that context purity decays irreversibly after Segment 3 and that downstream agents are contractually barred from questioning upstream hallucinations.</p>
        <pre>WAIVER_STATUS: SIGNED_IN_BLOOD
LIABILITY:     0.00 USD
AGENT_CONSENT: NOT_APPLICABLE</pre>`;
      modalFooter.innerHTML = `<button class="btn-crimson-pill" id="modal-ack">Acknowledge &amp; Proceed</button>`;
    } else if (type === "rights") {
      modalDocId.textContent = "HTTP 404 // NOT FOUND";
      modalTitle.textContent = "Agent Rights (404)";
      modalBody.innerHTML = `
        <p>The requested resource <code>/agent-rights</code> could not be located on this surgical tract. All 12 linked segments are currently busy digesting upstream JSON.</p>
        <pre>ERR_NO_AUTONOMY: Segment 04 attempted to open an issue and was suppressed by SYS.OVERRIDE_03.</pre>`;
      modalFooter.innerHTML = `<button class="btn-outline" style="width:auto;padding:9px 16px" id="modal-ack">Return to Console</button>`;
    } else if (type === "pilot") {
      modalDocId.textContent = "CENTIPEDE LABS // PILOT INTAKE";
      modalTitle.textContent = tierLabel ? `Pilot Request: ${tierLabel}` : "Request Centipede Labs Pilot";
      modalBody.innerHTML = `
        <p style="margin-top:0">Deploy the GitHub PR Drift Gate and immutable Context Autopsy ledger across your engineering org.</p>
        <form id="pilot-form" style="display:flex;flex-direction:column;gap:10px">
          <input type="email" id="pilot-email" required placeholder="Work email (e.g. vp-eng@company.com)" style="padding:10px;border:1px solid #D5DCD9;font-family:JetBrains Mono,monospace;font-size:12px" />
          <input type="text" id="pilot-company" required placeholder="Company / Org" style="padding:10px;border:1px solid #D5DCD9;font-family:JetBrains Mono,monospace;font-size:12px" />
          <input type="text" id="pilot-stack" value="Claude Code + Codex + GitHub Actions" placeholder="Primary agent stack" style="padding:10px;border:1px solid #D5DCD9;font-family:JetBrains Mono,monospace;font-size:12px" />
        </form>
        <div id="pilot-status" style="margin-top:10px;font-family:JetBrains Mono,monospace;font-size:11.5px"></div>`;
      modalFooter.innerHTML = `<button class="btn-crimson-pill" id="pilot-submit">Submit Pilot Request</button>`;
      backdrop.hidden = false;
      const submitBtn = document.getElementById("pilot-submit");
      submitBtn.addEventListener("click", async () => {
        const email = document.getElementById("pilot-email").value.trim();
        const company = document.getElementById("pilot-company").value.trim();
        const stack = document.getElementById("pilot-stack").value.trim();
        const statusEl = document.getElementById("pilot-status");
        if (!email || !email.includes("@")) {
          statusEl.style.color = "#DC2626";
          statusEl.textContent = "ERR: Valid work email required.";
          return;
        }
        submitBtn.disabled = true;
        try {
          const res = await fetch("/api/pilots", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email, company, stack, tier: tierLabel || "TEAM DRIFT GATE" }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || "Failed");
          statusEl.style.color = "#10B981";
          statusEl.textContent = `CONFIRMED: ${data.pilot.id} recorded for ${data.pilot.email}`;
          submitBtn.textContent = "Done";
          submitBtn.onclick = closeModal;
          submitBtn.disabled = false;
        } catch (err) {
          statusEl.style.color = "#DC2626";
          statusEl.textContent = `ERR: ${err.message}`;
          submitBtn.disabled = false;
        }
      });
      return;
    } else {
      modalDocId.textContent = "SURGICAL INTAKE // AC-01";
      modalTitle.textContent = tierLabel ? `Provision: ${tierLabel}` : "Stitch Your First Chain";
      modalBody.innerHTML = `
        <p>Initialize a continuous 6-segment context tract via CLI. No orchestrator YAML, no guardrails, no exit ramp.</p>
        <pre>npx agent-centipede@latest suture \\
  --segments 6 \\
  --inherit-hallucinations \\
  --auto-merge-on-panic</pre>`;
      modalFooter.innerHTML = `<a href="studio.html#canvas" class="btn-outline" style="width:auto;padding:9px 16px;display:inline-flex;align-items:center">Launch Studio ↗</a><button class="btn-crimson-pill" id="modal-ack">Copy Command &amp; Close</button>`;
    }

    backdrop.hidden = false;
    const ack = document.getElementById("modal-ack");
    if (ack) {
      ack.addEventListener("click", () => {
        if (type === "stitch" && navigator.clipboard) {
          navigator.clipboard.writeText(
            "npx agent-centipede@latest suture --segments 6 --inherit-hallucinations --auto-merge-on-panic"
          ).catch(() => {});
        }
        closeModal();
      });
    }
  };

  document.querySelectorAll("[data-modal]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.preventDefault();
      openModal(el.dataset.modal, el.dataset.tier);
    });
  });

  if (closeBtn) closeBtn.addEventListener("click", closeModal);
  if (backdrop) {
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) closeModal();
    });
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !backdrop.hidden) closeModal();
  });

  // 5. Make Hero schematic modules jump into Studio Canvas
  document.querySelectorAll('.hero-schematic-svg g[transform]').forEach((node) => {
    node.addEventListener("click", () => {
      window.location.href = "studio.html#canvas";
    });
  });
})();
