import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  SUMMARY_MARKER, buildSummaryBody, createGhClient, parseCheckedSha, syncPrSummary,
} from "../src/pr-summary.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const run = id => `https://example.org/team/project/actions/runs/${id}`;
const reportBody = `${SUMMARY_MARKER}\nGate report`;
const defaults = { checkedSha: A, runUrl: run(1), reportBody, passed: false };

function comment(id, day = 1) {
  return {
    id, body: reportBody, user: { login: "github-actions[bot]", type: "Bot" },
    created_at: `2026-01-0${day}T00:00:00Z`,
  };
}

function mockPr(comments = []) {
  return {
    headSha: A, comments, creates: [], updates: [],
    async getHeadSha() { return this.headSha; },
    async listComments() { return comments; },
    async createComment(body) {
      this.creates.push(body);
      const id = Math.max(0, ...comments.map(c => c.id)) + 1;
      comments.push({ ...comment(id), body });
      return { id };
    },
    async updateComment(id, body) {
      this.updates.push(id);
      comments.find(c => c.id === id).body = body;
    },
    sync(options) { return syncPrSummary({ client: this, ...defaults, ...options }); },
  };
}

function assertSkipped(result, reason) {
  assert.equal(result.action, "skipped");
  assert.equal(result.reason, reason);
}

test("Fix of: SEF-2809 retries and new heads share one comment and delayed results cannot overwrite it", async () => {
  const pr = mockPr();
  const first = await pr.sync();
  assert.equal(first.action, "created");
  const retry = await pr.sync({ runUrl: run(2) });
  assert.equal(retry.action, "updated");
  assert.equal(retry.commentId, first.commentId);
  assert.ok(pr.comments[0].body.endsWith(`- <${run(2)}>\n- <${run(1)}>`));

  pr.headSha = B;
  const next = await pr.sync({ checkedSha: B, runUrl: run(3) });
  assert.equal(next.action, "updated");
  assert.equal(next.commentId, first.commentId);
  const before = pr.comments[0].body;
  assertSkipped(await pr.sync(), "stale-head");
  assert.equal(pr.comments.length, 1);
  const { body } = pr.comments[0];
  assert.equal(body, before);
  assert.ok(body.startsWith(SUMMARY_MARKER));
  assert.equal(parseCheckedSha(body), B);
  assert.ok(body.includes("Checked head: `" + B + "`"));
  assert.ok(!body.includes(A));
  assert.equal(pr.creates.length, 1);
  assert.deepEqual(pr.updates, [first.commentId, first.commentId]);
});

test("Fix of: SEF-2809 a pass only updates an existing summary", async () => {
  const pr = mockPr();
  assertSkipped(await pr.sync({ passed: true }), "check-summary-only");
  assert.deepEqual(pr.creates, []);
  assert.deepEqual(pr.updates, []);
  pr.comments.push(comment(7));
  assert.equal((await pr.sync({ passed: true, reportBody: "PASSED" })).action, "updated");
  assert.deepEqual(pr.updates, [7]);
  assert.match(pr.comments[0].body, /PASSED/);
  assert.deepEqual(pr.creates, []);
});

test("Fix of: SEF-2809 a human marker requires an explicit author match", async () => {
  const human = { ...comment(1), user: { login: "reviewer", type: "User" } };
  const pr = mockPr([human]);
  assert.equal((await pr.sync()).action, "created");
  assert.deepEqual(pr.updates, []);
  assert.equal(human.body, reportBody);
  const explicit = mockPr([human]);
  assert.equal((await explicit.sync({ author: "reviewer" })).action, "updated");
  assert.deepEqual(explicit.updates, [1]);
});

test("Fix of: SEF-2809 newest marked bot comment wins with highest id breaking ties", async () => {
  const pr = mockPr([comment(9), comment(2, 2), comment(3, 2),
    { ...comment(10, 3), body: "    " + reportBody }]);
  await pr.sync();
  assert.deepEqual(pr.updates, [3]);
  assert.deepEqual(pr.creates, []);
  assert.equal(pr.comments.length, 4);
});

test("Fix of: SEF-2809 invalid, unavailable and changing heads prevent writes", async () => {
  const pr = mockPr();
  pr.getHeadSha = async () => { throw new Error("unavailable"); };
  assertSkipped(await pr.sync(), "head-unknown");
  assertSkipped(await pr.sync({ checkedSha: "abc" }), "invalid-sha");
  const heads = [A, B];
  pr.getHeadSha = async () => heads.shift();
  assertSkipped(await pr.sync(), "stale-head");
  assert.deepEqual(heads, []);
  assert.deepEqual(pr.creates, []);
  assert.deepEqual(pr.updates, []);
});

test("Fix of: SEF-2809 gh client flattens pages and sends JSON via stdin", async () => {
  const calls = [];
  const responses = [{ head: { sha: A } }, [[comment(1)], [comment(2)]], { id: 3 }, { id: 3 }];
  const exec = (command, args, options) => {
    calls.push([command, args, options.input]);
    return JSON.stringify(responses.shift());
  };
  const config = { repoSlug: "team/project", prNumber: 42, exec };
  assert.throws(() => createGhClient({ ...config, repoSlug: "bad" }), /slug/);
  for (const prNumber of [0, -1]) {
    assert.throws(() => createGhClient({ ...config, prNumber }), /PR number/);
  }
  const client = createGhClient(config);
  assert.equal(await client.getHeadSha(), A);
  assert.deepEqual(await client.listComments(), [comment(1), comment(2)]);
  assert.deepEqual(await client.createComment(reportBody), { id: 3 });
  await client.updateComment(3, "updated");
  const path = "repos/team/project/issues/42/comments";
  assert.deepEqual(calls, [
    ["gh", ["api", "repos/team/project/pulls/42"], undefined],
    ["gh", ["api", "--paginate", "--slurp", path], undefined],
    ["gh", ["api", "-X", "POST", path, "--input", "-"], JSON.stringify({ body: reportBody })],
    ["gh", ["api", "-X", "PATCH", "repos/team/project/issues/comments/3", "--input", "-"], JSON.stringify({ body: "updated" })],
  ]);
});

test("Fix of: SEF-2809 keep five unique run links, current first, and one marker", () => {
  const attempt = run(2) + "/attempts/3";
  const previousBody = [run(1), "junk", "https://example.org/other", run(8) + "/logs",
    attempt, attempt, run(3), run(4), run(5), run(6)].join("\n");
  const body = buildSummaryBody({ ...defaults, previousBody });
  assert.equal(body.split(SUMMARY_MARKER).length, 2);
  assert.deepEqual(body.split("\nRuns\n")[1].split("\n"),
    [run(1), attempt, run(3), run(4), run(5)].map(url => `- <${url}>`));
  assert.ok(!buildSummaryBody({ ...defaults, runUrl: "junk" }).includes("junk"));
});

test("Fix of: SEF-2809 CLI rejects missing flags before invoking gh", () => {
  const result = spawnSync(process.execPath, ["bin/centipede.mjs", "pr-summary"], {
    cwd: new URL("../", import.meta.url), env: { PATH: "" }, encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /PR SUMMARY: invalid arguments/);
});
