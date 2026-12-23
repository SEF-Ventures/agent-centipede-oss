import { describeRun } from "./src/verification.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectCapabilities } from "./src/adapters.mjs";
import { TractRunner } from "./src/engine.mjs";
import { StateStore } from "./src/store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const HTML = "text/html; charset=utf-8";
const CSS = "text/css; charset=utf-8";
const JS = "application/javascript; charset=utf-8";

// The only files served. Request paths are looked up here and never joined to the filesystem.
const STATIC_FILES = new Map([
  ["/", ["index.html", HTML]],
  ["/index.html", ["index.html", HTML]],
  ["/studio.html", ["studio.html", HTML]],
  ["/styles.css", ["styles.css", CSS]],
  ["/studio.css", ["studio.css", CSS]],
  ["/app.js", ["app.js", JS]],
  ["/studio.js", ["studio.js", JS]],
]);

const SECURITY_HEADERS = {
  "Content-Security-Policy": [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; "),
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
};

const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString("utf8");
      if (raw.length > 1024 * 1024) reject(new Error("Body too large"));
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

// Callers have already checked that Host is loopback.
function isSameOrigin(req) {
  return req.headers.origin?.toLowerCase() === `http://${req.headers.host.toLowerCase()}`;
}

function tokensMatch(provided, expected) {
  const digest = (value) => crypto.createHash("sha256").update(String(value ?? "")).digest();
  return crypto.timingSafeEqual(digest(provided), digest(expected));
}

// The token travels in the fragment, so it is never sent in an HTTP request or response.
export function studioUrl(port, sessionToken) {
  return `http://127.0.0.1:${port}/studio.html#token=${sessionToken}`;
}

function formatPostmortemMarkdown(run) {
  const { verifier, scope } = run.verification;
  const segLines = run.segments
    .map(
      (s) =>
        `### Segment ${s.id} (${s.role}) — ${s.status}\n` +
        `- **Adapter:** \`${s.adapter}\` | **Latency:** ${s.latencyMs}ms | **Tokens:** ${s.tokens} | **Purity:** ${s.purityPct}% | **Checksum:** \`${s.checksum}\`\n` +
        (s.commitSha ? `- **Git Commit:** \`${s.commitSha.slice(0, 8)}\` (${s.diffStat || "clean"})\n` : "") +
        `- **Verify:** ${s.verifyPassed === true ? "PASS" : s.verifyPassed === false ? "FAIL" : "SKIPPED"}\n` +
        `- **Output:** ${s.output || "(none)"}\n`
    )
    .join("\n");

  const resectLine = run.resectedFrom
    ? `- **Resected From:** ${run.resectedFrom} at Segment ${run.resectedAt}\n`
    : "";

  return (
    `# Agent Centipede — Context Autopsy (${run.id})\n\n` +
    `- **Tract:** ${run.tractId} (${run.tractName})\n` +
    `- **Status:** ${run.status}\n` +
    `- **Outcome:** ${run.displayStatus}\n` +
    `- **Verifier:** command=${verifier.command || "(none)"} | result=${verifier.result.toUpperCase()}\n` +
    `- **Scope:** result=${scope.result.toUpperCase()} | allowed=${scope.allowedPaths.join(",") || "(none)"}\n` +
    resectLine +
    `- **Origin Prompt:** ${run.prompt}\n` +
    `- **Final Purity:** ${run.purityPct}% (Drift: ${run.driftPct}%)\n\n` +
    `## Segment Lineage\n\n${segLines}\n`
  );
}

export function createCentipedeServer({
  store = new StateStore(),
  runner = null,
  capabilities = null,
  staticDir = __dirname,
  sessionToken = crypto.randomBytes(16).toString("hex"),
} = {}) {
  const activeRunner = runner || new TractRunner(store);
  const hostCaps = capabilities || detectCapabilities();
  const startedAt = Date.now();

  const authorizeMutation = (req, res) => {
    if (!isSameOrigin(req)) {
      sendJson(res, 403, { error: "Forbidden origin" });
      return false;
    }
    if (!tokensMatch(req.headers["x-centipede-token"], sessionToken)) {
      sendJson(res, 403, { error: "Missing or invalid X-Centipede-Token. Open the Studio URL printed at startup." });
      return false;
    }
    return true;
  };

  const server = http.createServer(async (req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);

    // A rebound DNS name resolves to loopback but still carries the attacker's Host.
    if (!LOOPBACK_HOST.test(req.headers.host || "")) {
      return sendJson(res, 403, { error: "Forbidden host" });
    }

    try {
      const pathname = (req.url || "/").split("?")[0];
      // Reads may omit Origin (navigation, same-origin GET, curl); if present it must match.
      if (req.headers.origin && !isSameOrigin(req)) {
        return sendJson(res, 403, { error: "Forbidden origin" });
      }

      // Read-Only API Routes
      if (pathname === "/api/health" && req.method === "GET") {
        return sendJson(res, 200, {
          ok: true,
          version: "0.8.4",
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          activeRuns: activeRunner.activeCount(),
          capabilities: hostCaps,
        });
      }

      if (pathname === "/api/gauntlet" && req.method === "GET") {
        const gauntletPath = path.join(path.dirname(store.filePath), "gauntlet-results.json");
        if (!fs.existsSync(gauntletPath)) {
          return sendJson(res, 200, { available: false, arms: [] });
        }
        const raw = JSON.parse(fs.readFileSync(gauntletPath, "utf8"));
        return sendJson(res, 200, { available: true, ...raw });
      }

      if (pathname === "/api/state" && req.method === "GET") {
        const state = store.getState();
        const runs = state.runs.map(describeRun);
        const avgPurity =
          runs.length > 0
            ? Number((runs.reduce((acc, r) => acc + (r.purityPct ?? 100), 0) / runs.length).toFixed(1))
            : 100;
        const totalAgents = state.tracts.reduce((acc, t) => acc + t.segments.length, 0);
        return sendJson(res, 200, {
          ...state,
          runs,
          capabilities: hostCaps,
          stats: {
            activeTracts: state.tracts.length,
            suturedAgents: totalAgents,
            avgPurityPct: avgPurity,
            totalRuns: runs.length,
          },
        });
      }

      // Pilot Intake (same-origin localhost)
      if (pathname === "/api/pilots" && req.method === "POST") {
        if (!isSameOrigin(req)) {
          return sendJson(res, 403, { error: "Forbidden origin" });
        }
        const body = await readJsonBody(req);
        const email = String(body.email || "").trim();
        if (!email || !email.includes("@")) {
          return sendJson(res, 400, { error: "Valid work email is required" });
        }
        const pilot = store.addPilot({
          id: `PILOT-${Math.floor(1000 + Math.random() * 9000)}`,
          email,
          company: String(body.company || "").trim(),
          stack: String(body.stack || "Claude Code + Codex").trim(),
          tier: String(body.tier || "TEAM DRIFT GATE ($1,500/mo)").trim(),
          createdAt: new Date().toISOString(),
        });
        return sendJson(res, 201, { ok: true, pilot });
      }

      // Mutating API Routes (Token + Localhost Origin Gated)
      if (pathname === "/api/overrides" && req.method === "PUT") {
        if (!authorizeMutation(req, res)) return;
        const body = await readJsonBody(req);
        const next = store.updateOverrides(body);
        return sendJson(res, 200, { ok: true, overrides: next });
      }

      if (pathname === "/api/tracts" && req.method === "POST") {
        if (!authorizeMutation(req, res)) return;
        const body = await readJsonBody(req);
        if (!body.id || !Array.isArray(body.segments)) {
          return sendJson(res, 400, { error: "id and segments[] are required" });
        }
        const saved = store.upsertTract(body);
        return sendJson(res, 200, { ok: true, tract: saved });
      }

      if (pathname === "/api/runs" && req.method === "GET") {
        return sendJson(res, 200, { runs: store.getState().runs.map(describeRun) });
      }

      const runMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (runMatch && req.method === "GET") {
        const run = store.getRun(decodeURIComponent(runMatch[1]));
        if (!run) return sendJson(res, 404, { error: "Run not found" });
        return sendJson(res, 200, { run: describeRun(run) });
      }

      if (pathname === "/api/runs" && req.method === "POST") {
        if (!authorizeMutation(req, res)) return;
        const body = await readJsonBody(req);
        const state = store.getState();
        const tract = state.tracts.find((t) => t.id === body.tractId) || state.tracts[0];
        const prompt = String(body.prompt || tract.prompt || "Fix the date picker timezone bug on checkout.");
        const segments = Array.isArray(body.segments) && body.segments.length > 0 ? body.segments : tract.segments;

        const run = activeRunner.startRun({
          tractId: body.tractId || tract.id,
          tractName: body.tractName || tract.name,
          prompt,
          segments,
          repoDir: body.repoDir || null,
          verifyCmd: body.verifyCmd || "",
          allowedPaths: Array.isArray(body.allowedPaths) ? body.allowedPaths : [],
        });
        return sendJson(res, 201, { ok: true, runId: run.id, run: describeRun(run) });
      }

      const resectMatch = pathname.match(/^\/api\/runs\/([^/]+)\/resect$/);
      if (resectMatch && req.method === "POST") {
        if (!authorizeMutation(req, res)) return;
        const runId = decodeURIComponent(resectMatch[1]);
        const body = await readJsonBody(req);
        const result = activeRunner.resectRun(runId, {
          atIndex: body.atIndex ?? 1,
          graftSegment: body.graftSegment || { adapter: "sim", role: "GRAFT_PATCH" },
        });
        if (!result.ok) return sendJson(res, result.status || 404, result);
        return sendJson(res, 201, { ok: true, runId: result.run.id, run: describeRun(result.run) });
      }

      const healMatch = pathname.match(/^\/api\/runs\/([^/]+)\/heal$/);
      if (healMatch && req.method === "POST") {
        if (!authorizeMutation(req, res)) return;
        const runId = decodeURIComponent(healMatch[1]);
        const body = await readJsonBody(req);
        const result = activeRunner.autoHealRun(runId, {
          fallbackAdapters: Array.isArray(body.fallbackAdapters) ? body.fallbackAdapters : ["sim"],
          maxAttempts: Number(body.maxAttempts || 3),
        });
        if (!result.ok) return sendJson(res, result.status || 404, result);
        return sendJson(res, 201, { ok: true, runId: result.run.id, run: describeRun(result.run) });
      }

      const runStreamMatch = pathname.match(/^\/api\/runs\/([^/]+)\/stream$/);
      if (runStreamMatch && req.method === "GET") {
        const runId = decodeURIComponent(runStreamMatch[1]);
        const run = store.getRun(runId);
        if (!run) return sendJson(res, 404, { error: "Run not found" });

        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });

        const sendEvent = (data) => {
          res.write(`data: ${JSON.stringify(data.run ? { ...data, run: describeRun(data.run) } : data)}\n\n`);
        };

        sendEvent({ type: "snapshot", run });
        if (!activeRunner.isRunning(runId)) {
          sendEvent({ type: "run_complete", run });
          return res.end();
        }

        const listener = (ev) => {
          sendEvent(ev);
          if (ev.type === "run_complete" || ev.type === "run_aborted" || ev.type === "run_halted" || ev.type === "run_failed") {
            activeRunner.off(`run:${runId}`, listener);
            res.end();
          }
        };
        activeRunner.on(`run:${runId}`, listener);
        req.on("close", () => activeRunner.off(`run:${runId}`, listener));
        return;
      }

      const abortMatch = pathname.match(/^\/api\/runs\/([^/]+)\/abort$/);
      if (abortMatch && req.method === "POST") {
        if (!authorizeMutation(req, res)) return;
        const runId = decodeURIComponent(abortMatch[1]);
        const result = activeRunner.abortRun(runId);
        return sendJson(res, result.status || 200, result);
      }

      const injectMatch = pathname.match(/^\/api\/runs\/([^/]+)\/inject-hallucination$/);
      if (injectMatch && req.method === "POST") {
        if (!authorizeMutation(req, res)) return;
        const runId = decodeURIComponent(injectMatch[1]);
        const result = activeRunner.injectHallucination(runId);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      const postmortemMatch = pathname.match(/^\/api\/runs\/([^/]+)\/postmortem$/);
      if (postmortemMatch && req.method === "GET") {
        const runId = decodeURIComponent(postmortemMatch[1]);
        const run = store.getRun(runId);
        if (!run) return sendJson(res, 404, { error: "Run not found" });
        const md = formatPostmortemMarkdown(describeRun(run));
        res.writeHead(200, {
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": `attachment; filename="agent-centipede-postmortem-${run.id}.md"`,
        });
        return res.end(md);
      }

      // Static File Serving
      const asset = req.method === "GET" ? STATIC_FILES.get(pathname) : null;
      if (!asset) return sendJson(res, 404, { error: "Not found" });

      const [file, contentType] = asset;
      const content = fs.readFileSync(path.join(staticDir, file));
      res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-store" });
      res.end(content);
    } catch (err) {
      sendJson(res, 500, { error: err?.message || "Internal server error" });
    }
  });

  return { server, store, runner: activeRunner, capabilities: hostCaps, sessionToken };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const port = Number(process.env.PORT || 4173);
  const { server, sessionToken } = createCentipedeServer();
  server.listen(port, "127.0.0.1", () => {
    console.log(`AGENT CENTIPEDE // STUDIO listening at ${studioUrl(port, sessionToken)}`);
  });
}
