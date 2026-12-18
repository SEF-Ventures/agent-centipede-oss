function normalizePaths(paths) {
  return (paths ?? []).filter((path) => typeof path === "string").map((path) => path.trim()).filter(Boolean);
}

export function evaluateScope({ allowedPaths, filesChanged } = {}) {
  const paths = normalizePaths(allowedPaths);
  if (!paths.length || filesChanged == null) {
    return { result: "skipped", allowedPaths: paths, outOfScopeFiles: [], checkedFiles: 0 };
  }
  const outOfScopeFiles = filesChanged.filter((file) => !paths.some((prefix) => file.startsWith(prefix)));
  return {
    result: outOfScopeFiles.length ? "failed" : "passed",
    allowedPaths: paths,
    outOfScopeFiles,
    checkedFiles: filesChanged.length,
  };
}

export function summarizeVerification(run) {
  const segments = run.segments ?? [];
  const counts = { passed: 0, failed: 0, skipped: 0 };
  // No configured command means no verifier ran: legacy heal records stored `true` here.
  const checks = segments.map((s) => (run.verifyCmd ? s.verifyPassed : null));
  for (const verifyPassed of checks) {
    if (verifyPassed === true) counts.passed++;
    else if (verifyPassed === false) counts.failed++;
    else counts.skipped++;
  }
  const verifier = {
    command: run.verifyCmd || null,
    result: counts.failed ? "failed" : checks.at(-1) === true ? "passed" : "skipped",
    segments: counts,
  };
  const scope = {
    result: segments.some((s) => s.scopeResult === "failed") ? "failed"
      : segments.some((s) => s.scopeResult === "passed") ? "passed" : "skipped",
    allowedPaths: normalizePaths(run.allowedPaths),
    outOfScopeFiles: [...new Set(segments.flatMap((s) => s.outOfScopeFiles ?? []))],
  };
  return { verifier, scope, result: scope.result === "failed" ? "failed" : verifier.result };
}

export function displayStatusFor(run, verification = summarizeVerification(run)) {
  if (run.status !== "SHIPPED" && run.status !== "HEALED") return run.status;
  const verified = verification.result === "passed";
  const label = run.status === "SHIPPED" && !verified ? "COMPLETED" : run.status;
  return `${label} (${verified ? "VERIFIED" : "VERIFICATION " + verification.result.toUpperCase()})`;
}

export function describeRun(run) {
  const verification = summarizeVerification(run);
  // Legacy heal records stored `verifyPassed: true` without a verifier; expose them as not executed.
  const segments = run.verifyCmd ? run.segments : run.segments?.map((s) => ({ ...s, verifyPassed: null }));
  return { ...run, segments, verification, displayStatus: displayStatusFor(run, verification) };
}
