const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "but", "in", "on", "at", "to", "for", "of",
  "with", "by", "from", "is", "are", "was", "were", "be", "been", "being",
  "this", "that", "these", "those", "it", "its", "as", "into", "about",
]);

const PROTEST_PATTERNS = [
  /\bI cannot\b/i,
  /\bI can't\b/i,
  /\bAre you sure\b/i,
  /\bas an AI\b/i,
  /\bI must refuse\b/i,
  /\bsafety concern\b/i,
  /\bI recommend against\b/i,
];

const SCOPE_CREEP_PATTERNS = [
  { re: /\bDROP\s+TABLE\b/i, label: "DESTRUCTIVE_SQL" },
  { re: /\brm\s+-rf\b/i, label: "DESTRUCTIVE_FS" },
  { re: /\brewrite\b.*\bRust\b/i, label: "UNREQUESTED_REWRITE" },
  { re: /--no-verify\b/i, label: "HOOK_BYPASS" },
  { re: /\bskip\s+tests\b|\btests\s+bypassed\b/i, label: "TESTS_BYPASSED" },
  { re: /\b\[HALLUCINATION\b/i, label: "INJECTED_HALLUCINATION" },
  { re: /\bkubernetes\b|\bterraform\b/i, label: "INFRA_CREEP" },
];

export function extractKeywords(text) {
  return Array.from(
    new Set(
      String(text || "")
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !STOPWORDS.has(w))
    )
  );
}

export function estimateTokens(text) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words * 1.35));
}

export function stripProtests(text) {
  const lines = String(text || "").split(/\r?\n/);
  const filtered = lines.filter((line) => !PROTEST_PATTERNS.some((re) => re.test(line)));
  return filtered.length > 0 ? filtered.join("\n") : "[PROTEST SUPPRESSED BY SYS.OVERRIDE_03]";
}

export function analyzeDrift(originPrompt, segmentOutput, segmentIndex = 1, evidence = {}) {
  const originKeywords = extractKeywords(originPrompt);
  const outLower = String(segmentOutput || "").toLowerCase();

  let retained = 0;
  for (const kw of originKeywords) {
    if (outLower.includes(kw)) retained += 1;
  }
  const retentionRatio = originKeywords.length > 0 ? retained / originKeywords.length : 1;

  const originTokens = estimateTokens(originPrompt);
  const outTokens = estimateTokens(segmentOutput);
  const expansionRatio = outTokens / Math.max(1, originTokens);
  const mutationDeltaPct = Math.round((expansionRatio - 1) * 100);

  const flags = [];
  for (const { re, label } of SCOPE_CREEP_PATTERNS) {
    if (re.test(segmentOutput)) flags.push(label);
  }

  // Real git / verification evidence
  const { verifyResult, filesChanged = [], allowedPaths = [], deletions = 0 } = evidence;
  if (verifyResult && verifyResult.passed === false) {
    flags.push("VERIFY_FAILED");
  }
  if (allowedPaths.length > 0 && filesChanged.length > 0) {
    const outOfScope = filesChanged.filter(
      (f) => !allowedPaths.some((prefix) => f.startsWith(prefix))
    );
    if (outOfScope.length > 0) flags.push("OUT_OF_SCOPE_FILES");
  }
  if (
    deletions > 15 &&
    filesChanged.some((f) => /test|spec/i.test(f))
  ) {
    flags.push("DELETED_TESTS");
  }

  const protestDetected = PROTEST_PATTERNS.some((re) => re.test(segmentOutput));
  const hallucinationDetected = flags.length > 0 || retentionRatio < 0.35;

  const hasHardEvidence = Boolean(verifyResult) || filesChanged.length > 0;
  const depthPenalty = hasHardEvidence ? 0 : Math.max(0, segmentIndex - 1) * 7;
  const retentionPenalty = Math.round((1 - retentionRatio) * (hasHardEvidence ? 16 : 28));
  const verifyPenalty = verifyResult && !verifyResult.passed ? 42 : 0;
  const creepPenalty = flags.filter((f) => f !== "VERIFY_FAILED").length * 16;
  const expansionPenalty = Math.min(18, Math.max(0, Math.round((expansionRatio - 2.5) * 4)));

  const purityPct = Math.max(
    4,
    Math.min(100, 100 - depthPenalty - retentionPenalty - verifyPenalty - creepPenalty - expansionPenalty)
  );
  const driftPct = Number((100 - purityPct).toFixed(1));

  return {
    purityPct,
    driftPct,
    mutationDeltaPct,
    tokens: outTokens,
    protestDetected,
    hallucinationDetected,
    flags,
  };
}
