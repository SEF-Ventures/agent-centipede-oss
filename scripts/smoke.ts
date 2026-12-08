import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCentipedeServer } from "../server/index.js";
import { CentipedeKernel } from "../server/kernel.js";
import { CentipedeStore } from "../server/store.js";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "centipede-smoke-"));
const store = new CentipedeStore(tmpHome);
const kernel = new CentipedeKernel(store);
const { server } = createCentipedeServer(kernel);

async function run() {
  kernel.start();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  // 1. Check initial state & detected providers
  const stateRes = await fetch(`${baseUrl}/api/state`);
  assert.equal(stateRes.status, 200);
  const state = (await stateRes.json()) as any;
  assert.equal(state.projects.length, 1);
  assert.equal(state.agents.length, 4);
  const pwsh = state.providers.find((p: any) => p.id === "pwsh");
  assert(pwsh?.available, "pwsh provider must be detected");

  // 2. Dispatch a pwsh run that emits a self-evolution action (create_agent)
  const payload = JSON.stringify({
    type: "create_agent",
    id: "scout",
    name: "Scout Segment",
    role: "Researcher",
    provider: "agy",
    systemPrompt: "Investigate open questions.",
  });
  const psScript = `Write-Output '\`\`\`centipede-action'; Write-Output '${payload}'; Write-Output '\`\`\`'`;
  const runRes = await fetch(`${baseUrl}/api/runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId: "home", agentId: "runner", prompt: psScript }),
  });
  assert.equal(runRes.status, 201);
  const createdRun = (await runRes.json()) as { id: string };

  // Poll until done
  let finished: any = null;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const s = (await (await fetch(`${baseUrl}/api/state`)).json()) as any;
    const found = s.runs.find((r: any) => r.id === createdRun.id);
    if (found && (found.status === "done" || found.status === "failed")) {
      finished = found;
      break;
    }
  }
  assert(finished, "Run did not finish in time");
  assert.equal(finished.status, "done");
  assert.equal(finished.evolvedActions.length, 1);
  assert.equal(finished.evolvedActions[0].verdict, "admitted");

  // Verify the new segment was persisted to registry/agents/scout.json
  assert(fs.existsSync(path.join(tmpHome, "registry", "agents", "scout.json")), "scout.json must exist");

  // 3. Create a locked-down project without self_evolve grant and verify refusal
  await fetch(`${baseUrl}/api/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "locked", name: "Locked", grants: ["read", "exec"] }),
  });
  const refusedRunRes = await fetch(`${baseUrl}/api/runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId: "locked", agentId: "runner", prompt: psScript }),
  });
  const refusedRun = (await refusedRunRes.json()) as { id: string };
  let finishedRefused: any = null;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const s = (await (await fetch(`${baseUrl}/api/state`)).json()) as any;
    const found = s.runs.find((r: any) => r.id === refusedRun.id);
    if (found && (found.status === "done" || found.status === "failed")) {
      finishedRefused = found;
      break;
    }
  }
  assert.equal(finishedRefused.status, "done");
  assert.equal(finishedRefused.evolvedActions[0].verdict, "refused");

  console.log("SMOKE_OK", {
    providers: state.providers.map((p: any) => `${p.id}:${p.available}`).join(","),
    admitted: finished.evolvedActions[0].reason,
    refused: finishedRefused.evolvedActions[0].reason,
  });
}

run()
  .finally(() => {
    kernel.stop();
    server.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
