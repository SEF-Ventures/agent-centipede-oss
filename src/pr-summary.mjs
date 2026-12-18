import { execFileSync } from "node:child_process";

export const SUMMARY_MARKER = "<!-- agent-centipede-pr-gate -->";
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const RUN_URL = /https:\/\/[\w.-]+(?::\d+)?\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+(?:\/attempts\/\d+)?/;
const RUN_LINK = new RegExp(String.raw`(?:^|[\s(<])(${RUN_URL.source})(?=$|[\s)>])`, "g");

export function parseCheckedSha(body) {
  const sha = body?.match(/^<!-- agent-centipede-checked-sha: (\w+) -->$/m)?.[1];
  return sha && SHA.test(sha) ? sha : null;
}

export function buildSummaryBody({ reportBody, checkedSha, runUrl, previousBody = "" }) {
  const runs = new Set(runUrl && runUrl.match(RUN_URL)?.[0] === runUrl ? [runUrl] : []);
  for (const [, url] of previousBody.matchAll(RUN_LINK)) {
    runs.add(url);
    if (runs.size === 5) break;
  }
  const report = reportBody.trimStart();
  const content = report.startsWith(SUMMARY_MARKER) ? report.slice(SUMMARY_MARKER.length) : report;
  return [
    SUMMARY_MARKER,
    `<!-- agent-centipede-checked-sha: ${checkedSha} -->`,
    content.trim(),
    "",
    `Checked head: \`${checkedSha}\``,
    "",
    "Runs",
    ...Array.from(runs, url => `- <${url}>`),
  ].join("\n");
}

async function headGuard(client, checkedSha) {
  try {
    const headSha = await client.getHeadSha();
    if (headSha !== checkedSha) return { action: "skipped", reason: "stale-head", headSha };
  } catch {
    return { action: "skipped", reason: "head-unknown" };
  }
}

export async function syncPrSummary({ client, checkedSha, runUrl, reportBody, passed, author }) {
  if (typeof checkedSha !== "string" || !SHA.test(checkedSha)) {
    return { action: "skipped", reason: "invalid-sha" };
  }
  const skip = await headGuard(client, checkedSha);
  if (skip) return skip;

  const [existing] = (await client.listComments())
    .filter(({ user, body }) => (user?.type === "Bot" || (author && user?.login === author))
      && body?.startsWith(SUMMARY_MARKER))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);

  if (!existing && passed === true) return { action: "skipped", reason: "check-summary-only" };
  const body = buildSummaryBody({ reportBody, checkedSha, runUrl, previousBody: existing?.body });
  const changed = await headGuard(client, checkedSha);
  if (changed) return changed;

  if (existing) {
    await client.updateComment(existing.id, body);
    return { action: "updated", reason: "existing-summary", commentId: existing.id };
  }
  const { id } = await client.createComment(body);
  return { action: "created", reason: "new-summary", commentId: id };
}

export function createGhClient({ repoSlug, prNumber, exec = execFileSync }) {
  if (typeof repoSlug !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repoSlug)) throw new Error("Invalid repo slug");
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) throw new Error("Invalid PR number");

  const repo = `repos/${repoSlug}`;
  const comments = `${repo}/issues/${prNumber}/comments`;
  function api(args, body) {
    const input = body === undefined ? undefined : JSON.stringify({ body });
    return JSON.parse(exec("gh", ["api", ...args], { input, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
  }
  return {
    async getHeadSha() { return api([`${repo}/pulls/${prNumber}`]).head?.sha; },
    async listComments() { return api(["--paginate", "--slurp", comments]).flat(); },
    async createComment(body) { return api(["-X", "POST", comments, "--input", "-"], body); },
    async updateComment(id, body) { return api(["-X", "PATCH", `${repo}/issues/comments/${id}`, "--input", "-"], body); },
  };
}
