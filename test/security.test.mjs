import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { createCentipedeServer, studioUrl } from "../server.mjs";
import { analyzePrDiff } from "../src/pr-gate.mjs";
import { StateStore } from "../src/store.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

async function withServer(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "centipede-sec-"));
  const store = new StateStore(path.join(dir, "state.json"));
  const { server, sessionToken } = createCentipedeServer({ store, capabilities: {} });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  // Raw http.request: fetch() cannot override Host and normalizes ".." out of paths.
  const request = (pathname, { method = "GET", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path: pathname, method, headers: { Host: `127.0.0.1:${port}`, ...headers } },
        (res) => {
          let text = "";
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
        }
      );
      req.on("error", reject);
      req.end(body);
    });
  try {
    await fn({ request, port, sessionToken, store });
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("server answers only loopback Host values", () =>
  withServer(async ({ request, port }) => {
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`, `[::1]:${port}`, "localhost"]) {
      assert.equal((await request("/api/state", { headers: { Host: host } })).status, 200, host);
    }
    for (const host of [
      `rebind.example:${port}`,
      "localhost.rebind.example",
      "127.0.0.1.rebind.example",
      "rebind.example@127.0.0.1",
      "0.0.0.0",
      "[",
    ]) {
      for (const route of ["/api/state", "/api/health", "/studio.html"]) {
        assert.equal((await request(route, { headers: { Host: host } })).status, 403, `${host} ${route}`);
      }
    }
  }));

test("mutations need a same-origin Origin and the session token", () =>
  withServer(async ({ request, port, sessionToken, store }) => {
    const origin = `http://127.0.0.1:${port}`;
    const token = { "X-Centipede-Token": sessionToken };
    const before = JSON.stringify(store.getState());
    const mutations = [
      ["PUT", "/api/overrides"],
      ["POST", "/api/tracts"],
      ["POST", "/api/runs"],
      ["POST", "/api/runs/RUN-8841/resect"],
      ["POST", "/api/runs/RUN-8841/heal"],
      ["POST", "/api/runs/RUN-8841/abort"],
      ["POST", "/api/runs/RUN-8841/inject-hallucination"],
      ["POST", "/api/pilots"],
    ];
    const badOrigins = [{}, { Origin: "null" }, { Origin: "https://evil.example" }, { Origin: `http://127.0.0.1:${port + 1}` }];
    for (const [method, route] of mutations) {
      for (const bad of badOrigins) {
        const res = await request(route, { method, headers: { ...token, ...bad }, body: '{"email":"a@b.dev"}' });
        assert.equal(res.status, 403, `${route} ${bad.Origin}`);
        assert.match(res.text, /Forbidden origin/);
      }
      if (route === "/api/pilots") continue;
      for (const provided of [{}, { "X-Centipede-Token": "wrong" }]) {
        const res = await request(route, { method, headers: { Origin: origin, ...provided }, body: "{}" });
        assert.equal(res.status, 403, route);
        assert.match(res.text, /X-Centipede-Token/);
      }
    }
    assert.equal(JSON.stringify(store.getState()), before);

    const ok = await request("/api/overrides", { method: "PUT", headers: { ...token, Origin: origin }, body: '{"OVERRIDE_01":false}' });
    assert.equal(ok.status, 200);
  }));

test("no response exposes the session token", () =>
  withServer(async ({ request, port, sessionToken }) => {
    for (const route of ["/api/state", "/api/health", "/api/runs", "/", "/studio.html", "/studio.js"]) {
      const res = await request(route);
      assert.equal(res.status, 200, route);
      assert.ok(!(res.text + JSON.stringify(res.headers)).includes(sessionToken), route);
    }
    assert.ok(!("sessionToken" in JSON.parse((await request("/api/state")).text)));
    assert.equal(new URL(studioUrl(port, sessionToken)).hash, `#token=${sessionToken}`);
  }));

test("static serving is limited to the explicit allowlist", () =>
  withServer(async ({ request }) => {
    for (const route of ["/", "/index.html", "/studio.html?x=1", "/styles.css", "/studio.css", "/app.js", "/studio.js"]) {
      assert.equal((await request(route)).status, 200, route);
    }
    for (const route of [
      "/.git",
      "/.git/config",
      "/data/centipede-state.json",
      "/data/gauntlet-results.json",
      "/package.json",
      "/server.mjs",
      "/src/engine.mjs",
      "/src/../package.json",
      "/../../etc/passwd",
      "/%2e%2e/package.json",
      "/constructor",
      "//",
    ]) {
      assert.equal((await request(route)).status, 404, route);
    }
  }));

test("CSP blocks inline script and style, and the pages need neither", () =>
  withServer(async ({ request }) => {
    for (const route of ["/", "/studio.html", "/api/state", "/missing"]) {
      const csp = (await request(route)).headers["content-security-policy"];
      assert.match(csp, /default-src 'none'/);
      assert.match(csp, /script-src 'self'(;|$)/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.doesNotMatch(csp, /unsafe-|\*/);
    }
    for (const file of ["index.html", "studio.html"]) {
      const html = read(file);
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i, file);
      assert.doesNotMatch(html, /\son\w+\s*=|\sstyle\s*=|<style|javascript:/i, file);
    }
    assert.doesNotMatch(read("app.js"), /\sstyle="/);
  }));

// Just enough DOM to run studio.js. Any HTML-parsing sink throws.
class FakeNode {
  constructor(tag = "div") {
    Object.assign(this, { tag, children: [], dataset: {}, style: {}, className: "", hidden: false, value: "" });
    this.classList = { add() {}, remove() {}, toggle() {} };
    this.parentElement = { querySelector: () => null, getBoundingClientRect: () => ({ width: 0, height: 0 }) };
  }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.children.push(node); }
  replaceChildren(...nodes) { this.children = nodes; }
  removeChild(node) { this.children = this.children.filter((c) => c !== node); }
  get firstChild() { return this.children[0]; }
  addEventListener(type, fn) { this[`on_${type}`] = fn; }
  getContext() { return {}; }
  querySelectorAll() { return []; }
  set textContent(value) { this.children = [String(value)]; }
  get textContent() { return this.children.map((c) => (c instanceof FakeNode ? c.textContent : c)).join(""); }
  set innerHTML(_) { throw new Error("innerHTML used"); }
  set outerHTML(_) { throw new Error("outerHTML used"); }
  insertAdjacentHTML() { throw new Error("insertAdjacentHTML used"); }
}

test("Studio renders hostile run output as text and keeps the token out of the URL", async () => {
  assert.doesNotMatch(read("studio.js"), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment/);

  const xss = "<img src=x onerror=alert(1)>";
  const seg = { id: xss, role: xss, status: xss, latencyMs: xss, purityPct: xss, output: xss, checksum: xss, diffPatch: `+${xss}\n-${xss}\n${xss}` };
  const run = { id: xss, tractName: xss, status: xss, lastAction: xss, prompt: xss, purityPct: 90, driftPct: xss, segments: [seg], logs: [] };
  const responses = {
    "/api/state": { runs: [run] },
    "/api/gauntlet": { available: true, arms: [{ label: xss, passedTests: xss, totalTests: xss, durationSec: xss, diffStat: xss }] },
    "/api/runs": { runId: "RUN-1", run },
  };
  const calls = [];
  const byId = new Map();
  const created = [];
  const stored = new Map();
  let stream;
  const location = { hash: "#token=secret-token" };
  const sandbox = {
    Node: FakeNode,
    URLSearchParams,
    Event,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval() {},
    requestAnimationFrame() {},
    sessionStorage: { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) },
    history: { replaceState: (_s, _t, url) => (location.hash = url) },
    EventSource: class { constructor() { stream = this; } close() {} },
    document: {
      getElementById(id) {
        if (!byId.has(id)) byId.set(id, new FakeNode());
        return byId.get(id);
      },
      createElement(tag) {
        const node = new FakeNode(tag);
        created.push(tag);
        return node;
      },
      querySelectorAll: () => [],
      addEventListener() {},
    },
    fetch: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, json: async () => structuredClone(responses[url]) };
    },
  };
  sandbox.window = { location, addEventListener() {}, dispatchEvent() {} };
  vm.runInNewContext(read("studio.js"), sandbox);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  assert.equal(location.hash, "#canvas");

  const el = (id) => byId.get(id);
  assert.ok(el("fleet-table-body").textContent.includes(xss));
  assert.ok(el("fleet-gauntlet-strip").textContent.includes(xss));

  await el("btn-execute-tract").on_click();
  assert.equal(calls.find((c) => c.url === "/api/runs").options.headers["X-Centipede-Token"], "secret-token");
  for (const level of ["INFO", "ALERT"]) {
    stream.onmessage({ data: JSON.stringify({ type: "segment_chunk", log: { ts: xss, hop: xss, level, message: xss } }) });
  }
  for (const id of ["vitals-terminal-lines", "vitals-rail", "vitals-table-body", "vitals-tract-title"]) {
    assert.ok(el(id).textContent.includes(xss), id);
  }
  assert.equal(el("vitals-diff-stream").textContent, seg.diffPatch);
  assert.ok(!created.includes("img"));
});

test("action.yml run blocks interpolate no expressions", () => {
  const lines = read("action.yml").split("\n");
  let runIndent = -1;
  let blocks = 0;
  for (const line of lines) {
    const indent = line.search(/\S/);
    if (indent < 0) continue;
    if (runIndent >= 0 && indent <= runIndent) runIndent = -1;
    if (/^\s*(?:- )?run:/.test(line)) {
      runIndent = line.indexOf("run:");
      blocks += 1;
    }
    if (runIndent >= 0) assert.doesNotMatch(line, /\$\{\{/);
  }
  assert.equal(blocks, 2);
});

test("hostile PR title and refs reach the gate as inert data", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "centipede-action-"));
  try {
    const git = (...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@localhost", ...args], { cwd: dir, encoding: "utf8" });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "a");
    git("commit", "-q", "--allow-empty", "-m", "b");

    const yaml = read("action.yml");
    const script = yaml.match(/id: gate[\s\S]*?run: \|\n([\s\S]*?)\n\n/)[1].replace(/^ {8}/gm, "");
    const spec = '"; touch pwned; $(touch pwned) `touch pwned` #';
    const output = execFileSync("bash", ["-e", "-c", script], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_ACTION_PATH: ROOT,
        GITHUB_WORKSPACE: dir,
        GITHUB_OUTPUT: path.join(dir, "out"),
        RUNNER_TEMP: dir,
        HEAD_REF: "HEAD",
        BASE_REF: "HEAD~1",
        SPEC: spec,
        ALLOW: "",
        MAX_DRIFT: "35",
      },
    });
    assert.ok(output.includes(spec));
    assert.ok(!fs.existsSync(path.join(dir, "pwned")));

    assert.throws(() => analyzePrDiff({ repoDir: dir, baseRef: `--output=${dir}/leak`, headRef: "HEAD" }));
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith("leak")), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("tracked files hold no unregistered npx name or local profile paths", () => {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter((f) => f && f !== "test/security.test.mjs" && fs.existsSync(path.join(ROOT, f)));
  for (const file of files) {
    assert.doesNotMatch(read(file), /npx\s+(?:-y\s+)?agent-centipede|[A-Z]:[\\/]+Users[\\/]/i, file);
  }
});
