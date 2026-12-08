import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { CentipedeKernel } from "./kernel.js";
import { safeId } from "./store.js";
import type { AgentDescriptor, ProjectDescriptor, ToolDescriptor, TriggerDescriptor } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, "..", "dist");

export function createCentipedeServer(kernel = new CentipedeKernel()) {
  const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;

    try {
      if (req.method === "GET" && pathname === "/api/state") {
        return sendJson(res, 200, kernel.snapshot());
      }
      if (req.method === "GET" && pathname === "/api/ledger") {
        const limit = Number(url.searchParams.get("limit") || 150);
        return sendJson(res, 200, kernel.store.listLedger(Math.min(500, Math.max(1, limit))));
      }
      if (req.method === "POST" && pathname === "/api/autonomy") {
        const body = await readJson(req);
        kernel.setAutonomy(Boolean(body.enabled));
        return sendJson(res, 200, { autonomyEnabled: Boolean(body.enabled) });
      }
      if (req.method === "POST" && pathname === "/api/runs") {
        const body = await readJson(req);
        const run = kernel.dispatchRun({
          projectId: String(body.projectId || "home"),
          agentId: String(body.agentId || "head"),
          prompt: String(body.prompt || "").trim(),
        });
        return sendJson(res, 201, run);
      }
      const cancelMatch = pathname.match(/^\/api\/runs\/([^/]+)\/cancel$/);
      if (req.method === "POST" && cancelMatch) {
        return sendJson(res, 200, { cancelled: kernel.cancelRun(cancelMatch[1]) });
      }

      if (req.method === "POST" && pathname === "/api/projects") {
        const body = await readJson(req);
        const now = Date.now();
        const project: ProjectDescriptor = {
          id: safeId(String(body.id || body.name || `proj-${now}`)),
          name: String(body.name || body.id || "Untitled Project"),
          goal: String(body.goal || ""),
          workspace: String(body.workspace || process.cwd()),
          grants: Array.isArray(body.grants) ? body.grants : ["read", "write", "exec", "self_evolve"],
          createdAt: now,
          updatedAt: now,
        };
        kernel.store.saveProject(project);
        kernel.recordLedger({
          kind: "project_mutated",
          verdict: "admitted",
          actor: "operator",
          projectId: project.id,
          runId: null,
          summary: `Saved project '${project.name}'`,
          payload: { project },
        });
        kernel.emitStatePatch();
        return sendJson(res, 201, project);
      }
      const projMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (projMatch && req.method === "PUT") {
        const existing = kernel.store.getProject(projMatch[1]);
        if (!existing) return sendJson(res, 404, { error: "Project not found" });
        const body = await readJson(req);
        const updated: ProjectDescriptor = {
          ...existing,
          name: body.name !== undefined ? String(body.name) : existing.name,
          goal: body.goal !== undefined ? String(body.goal) : existing.goal,
          workspace: body.workspace !== undefined ? String(body.workspace) : existing.workspace,
          grants: Array.isArray(body.grants) ? body.grants : existing.grants,
          updatedAt: Date.now(),
        };
        kernel.store.saveProject(updated);
        kernel.recordLedger({
          kind: "project_mutated",
          verdict: "admitted",
          actor: "operator",
          projectId: updated.id,
          runId: null,
          summary: `Updated project '${updated.name}'`,
          payload: { grants: updated.grants },
        });
        kernel.emitStatePatch();
        return sendJson(res, 200, updated);
      }
      if (projMatch && req.method === "DELETE") {
        const deleted = kernel.store.deleteProject(projMatch[1]);
        kernel.emitStatePatch();
        return sendJson(res, 200, { deleted });
      }

      if (req.method === "POST" && pathname === "/api/agents") {
        const body = await readJson(req);
        const now = Date.now();
        const agent: AgentDescriptor = {
          id: safeId(String(body.id || body.name || `agent-${now}`)),
          name: String(body.name || body.id || "Segment"),
          role: String(body.role || "Worker"),
          provider: body.provider || "agy",
          model: body.model ? String(body.model) : undefined,
          effort: body.effort || undefined,
          systemPrompt: String(body.systemPrompt || ""),
          createdAt: now,
          updatedAt: now,
        };
        kernel.store.saveAgent(agent);
        kernel.recordLedger({
          kind: "agent_mutated",
          verdict: "admitted",
          actor: "operator",
          projectId: null,
          runId: null,
          summary: `Saved segment '${agent.name}' (${agent.provider})`,
          payload: { agent },
        });
        kernel.emitStatePatch();
        return sendJson(res, 201, agent);
      }
      const agentMatch = pathname.match(/^\/api\/agents\/([^/]+)$/);
      if (agentMatch && req.method === "DELETE") {
        const deleted = kernel.store.deleteAgent(agentMatch[1]);
        kernel.emitStatePatch();
        return sendJson(res, 200, { deleted });
      }

      if (req.method === "POST" && pathname === "/api/triggers") {
        const body = await readJson(req);
        const now = Date.now();
        const seconds = Math.max(5, Number(body.seconds || 300));
        const enabled = Boolean(body.enabled);
        const trigger: TriggerDescriptor = {
          id: safeId(String(body.id || body.name || `trig-${now}`)),
          name: String(body.name || "Trigger"),
          projectId: String(body.projectId || "home"),
          agentId: String(body.agentId || "head"),
          prompt: String(body.prompt || ""),
          schedule: body.kind === "manual" ? { kind: "manual" } : { kind: "interval_seconds", seconds },
          enabled,
          lastRunAt: null,
          nextRunAt: enabled && body.kind !== "manual" ? now + seconds * 1000 : null,
          createdAt: now,
          updatedAt: now,
        };
        kernel.store.saveTrigger(trigger);
        kernel.recordLedger({
          kind: "trigger_mutated",
          verdict: "admitted",
          actor: "operator",
          projectId: trigger.projectId,
          runId: null,
          summary: `Created trigger '${trigger.name}'`,
          payload: { trigger },
        });
        kernel.emitStatePatch();
        return sendJson(res, 201, trigger);
      }
      const trigToggle = pathname.match(/^\/api\/triggers\/([^/]+)$/);
      if (trigToggle && req.method === "PUT") {
        const existing = kernel.store.getTrigger(trigToggle[1]);
        if (!existing) return sendJson(res, 404, { error: "Trigger not found" });
        const body = await readJson(req);
        const enabled = body.enabled !== undefined ? Boolean(body.enabled) : existing.enabled;
        const now = Date.now();
        const delayMs = existing.schedule.kind === "manual" ? null : existing.schedule.seconds * 1000;
        const updated: TriggerDescriptor = {
          ...existing,
          enabled,
          nextRunAt: enabled && delayMs !== null ? now + delayMs : null,
          updatedAt: now,
        };
        kernel.store.saveTrigger(updated);
        kernel.emitStatePatch();
        return sendJson(res, 200, updated);
      }
      if (trigToggle && req.method === "DELETE") {
        const deleted = kernel.store.deleteTrigger(trigToggle[1]);
        kernel.emitStatePatch();
        return sendJson(res, 200, { deleted });
      }
      const trigFire = pathname.match(/^\/api\/triggers\/([^/]+)\/fire$/);
      if (trigFire && req.method === "POST") {
        const run = kernel.fireTrigger(trigFire[1], "operator");
        if (!run) return sendJson(res, 404, { error: "Trigger not found" });
        return sendJson(res, 200, run);
      }

      if (req.method === "POST" && pathname === "/api/tools") {
        const body = await readJson(req);
        const now = Date.now();
        const tool: ToolDescriptor = {
          id: safeId(String(body.id || body.name || `tool-${now}`)),
          name: String(body.name || "Tool"),
          description: String(body.description || ""),
          command: String(body.command || ""),
          createdAt: now,
          updatedAt: now,
        };
        kernel.store.saveTool(tool);
        kernel.emitStatePatch();
        return sendJson(res, 201, tool);
      }
      const toolMatch = pathname.match(/^\/api\/tools\/([^/]+)$/);
      if (toolMatch && req.method === "DELETE") {
        const deleted = kernel.store.deleteTool(toolMatch[1]);
        kernel.emitStatePatch();
        return sendJson(res, 200, { deleted });
      }

      // Serve built frontend in production if dist/ exists
      if (req.method === "GET" && fs.existsSync(DIST_DIR)) {
        const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        const candidate = path.join(DIST_DIR, rel);
        if (candidate.startsWith(DIST_DIR) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return serveStatic(res, candidate);
        }
        const fallback = path.join(DIST_DIR, "index.html");
        if (fs.existsSync(fallback)) return serveStatic(res, fallback);
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  const wss = new WebSocketServer({ server, path: "/ws" });
  const clients = new Set<WebSocket>();
  wss.on("connection", (ws) => {
    clients.add(ws);
    ws.send(JSON.stringify({ type: "state_patch", data: kernel.snapshot() }));
    ws.on("close", () => clients.delete(ws));
  });

  const broadcast = (type: string, data: unknown) => {
    const frame = JSON.stringify({ type, data });
    for (const ws of clients) {
      if (ws.readyState === ws.OPEN) ws.send(frame);
    }
  };

  kernel.on("state_patch", (data) => broadcast("state_patch", data));
  kernel.on("run_chunk", (data) => broadcast("run_chunk", data));
  kernel.on("run_updated", (data) => broadcast("run_updated", data));
  kernel.on("ledger_row", (data) => broadcast("ledger_row", data));

  return { server, wss, kernel };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function readJson(req: http.IncomingMessage): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) reject(new Error("Payload too large"));
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function serveStatic(res: http.ServerResponse, filePath: string): void {
  const ext = path.extname(filePath).toLowerCase();
  const mime =
    ext === ".html"
      ? "text/html; charset=utf-8"
      : ext === ".js"
      ? "application/javascript; charset=utf-8"
      : ext === ".css"
      ? "text/css; charset=utf-8"
      : ext === ".svg"
      ? "image/svg+xml"
      : "application/octet-stream";
  res.writeHead(200, { "Content-Type": mime });
  fs.createReadStream(filePath).pipe(res);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 4177);
  const { server, kernel } = createCentipedeServer();
  kernel.start();
  server.listen(port, "127.0.0.1", () => {
    console.log(`[centipede-kernel] listening on http://127.0.0.1:${port} (home: ${kernel.store.homeDir})`);
  });
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      kernel.stop();
      server.close(() => process.exit(0));
    });
  }
}
