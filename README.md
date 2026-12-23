# Agent Centipede

**Zero-YAML Unix pipes for heterogeneous AI coding agents — with `git worktree` checkpoints, Surgical Resection, and a GitHub PR Drift Gate.**

> *"One Prompt In. Six Agents Deep. Zero Escape."*

When you chain Claude Code, Codex, and shell tools together, one bad hop silently mutates a 5-line bugfix into a 47-file rewrite with deleted tests. **Agent Centipede** turns every agent handoff into an inspectable `git` checkpoint and gives you a CI merge gate before drift hits `main`.

---

## Quickstart (Zero Dependencies, Node 22+)

```bash
# 1. Check detected local agent CLIs (claude, codex, agy, node, git)
npx github:SEF-Ventures/agent-centipede-oss doctor

# 2. Pipe agents end-to-end inside an isolated git worktree with a verify check
npx github:SEF-Ventures/agent-centipede-oss run "Fix checkout timezone bug" \
  --repo . \
  --verify "npm test" \
  --chain "claude:planner|codex:coder|shell:npm test"

# 3. Pinpoint the segment that broke the build, amputate it, and graft a rival model
npx github:SEF-Ventures/agent-centipede-oss resect RUN-8841 --at 3 --graft "codex:reviewer"

# 4. Launch the local Swiss Clinical Studio (Tract Canvas, Live Vitals, Context Autopsy)
npx github:SEF-Ventures/agent-centipede-oss serve
```

Open the Studio URL that `serve` prints. Its `#token=...` fragment authorizes that browser tab to start and change runs, so treat it like a password. Without it, Studio is read-only.

The server listens on `127.0.0.1` and answers only loopback `Host` values. API mutations need a same-origin `Origin` header, and all of them except pilot intake also need the token in `X-Centipede-Token`.

---

## Run status vs. verification

**Migration for existing consumers** — Machine `status` values and exit codes are unchanged. `SHIPPED` means the orchestration pipeline completed. It gives no assurance that a verifier ran. For automation, check the expected terminal status and require `verification.result === "passed"`. Show `displayStatus` to people. Use `centipede runs --format json` or the runs API to read these fields for new and legacy records.

| Machine status | Verification passed | Verification skipped | Verification failed |
| --- | --- | --- | --- |
| `SHIPPED` | SHIPPED (VERIFIED) | COMPLETED (VERIFICATION SKIPPED) | COMPLETED (VERIFICATION FAILED) |
| `HEALED` | HEALED (VERIFIED) | HEALED (VERIFICATION SKIPPED) | HEALED (VERIFICATION FAILED) |
| All other statuses | Unchanged | Unchanged | Unchanged |

A run with one unchecked segment has this `verification` object.

```json
{
  "verifier": {
    "command": null,
    "result": "skipped",
    "segments": { "passed": 0, "failed": 0, "skipped": 1 }
  },
  "scope": { "result": "skipped", "allowedPaths": [], "outOfScopeFiles": [] },
  "result": "skipped"
}
```

Only executed checks count. Any failed verifier makes the run fail verification. Otherwise the final segment must pass the verifier for the run to qualify as verified. A missing check counts as skipped. With an empty command, `runVerifyCommand(cwd, "")` now returns `skipped: true` and `passed: null`. An accepted heal without a verifier now records `verifyPassed: null` instead of `true`. Legacy records that stored `true` without a verifier command are read as skipped. Their per-segment `verifyPassed` is exposed as `null` in CLI, API, and postmortem output. A skipped verifier no longer counts as hard evidence, so `purityPct` for verifier-less heals can be lower than before.

Set `--allow "src/,test/"` on `run` or `check-pr` to check file paths. Scope is **skipped** without nonblank prefixes or when changed files are unavailable. It **passes** when every changed path starts with an allowed prefix, including an available empty diff. It **fails** if any path falls outside those prefixes. Across segments, any failure wins, then any pass, otherwise scope is skipped. A scope failure overrides a passing verifier. Scope alone cannot verify a run. Legacy records without scope evidence show skipped scope. `check-pr` JSON adds `scope`, including `checkedFiles`. The Markdown report stays unchanged.

### CLI examples

In a Git checkout with default overrides, run `centipede run patch --repo . --chain "shell:tee app.txt"`. The following excerpts show the final summary with no verifier, then with `--verify "exit 1"`, then with `--verify "exit 0"`. These commands illustrate the three outcomes. Use your project's checks for actual verification.

```text
FINAL STATUS: SHIPPED | PURITY: 100% | DRIFT: 0% | OUTCOME: COMPLETED (VERIFICATION SKIPPED)
VERIFIER: command=(none) | result=SKIPPED | segments passed=0 failed=0 skipped=1
SCOPE: result=SKIPPED | allowed=(none)

FINAL STATUS: SHIPPED | PURITY: 58% | DRIFT: 42% | OUTCOME: COMPLETED (VERIFICATION FAILED)
VERIFIER: command=exit 1 | result=FAILED | segments passed=0 failed=1 skipped=0
SCOPE: result=SKIPPED | allowed=(none)

FINAL STATUS: SHIPPED | PURITY: 100% | DRIFT: 0% | OUTCOME: SHIPPED (VERIFIED)
VERIFIER: command=exit 0 | result=PASSED | segments passed=1 failed=0 skipped=0
SCOPE: result=SKIPPED | allowed=(none)
```

## GitHub PR Drift Gate (`centipede check-pr`)

Catch AI-authored PR drift in CI before human reviewers waste time:

- **`OUT_OF_SCOPE_FILES`**: Flags edits outside declared `--allow` paths.
- **`DELETED_TESTS`**: Catches net deletions of test assertions (`test(`, `it(`, `assert`, `expect(`).
- **`SKIPPED_TESTS`**: Blocks `test.skip`, `it.skip`, `@pytest.mark.skip`, and `--no-verify`.
- **`UNREQUESTED_DEPENDENCY`**: Warns on unapproved additions to `package.json`, `requirements.txt`, `Cargo.toml`, or `go.mod`.
- **`DESTRUCTIVE_CHANGE`**: Blocks `DROP TABLE`, `rm -rf`, and forced `process.exit(0)` bypasses.

### Drop-in GitHub Action (`.github/workflows/centipede-drift-gate.yml`)

With comment posting enabled, a blocked run creates a bot summary that retries and later runs update in place. Results for superseded heads skip the PR comment. A clean pass goes only to the job summary unless a bot summary already exists.

```yaml
name: Agent Centipede PR Drift Gate
on: [pull_request]
permissions:
  contents: read
  pull-requests: write

jobs:
  drift-gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
      - uses: SEF-Ventures/agent-centipede-oss@v1.0.1 # or pin the v1.0.1 commit SHA; tags up to v1.0.0 allow script injection via `spec`
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
        with:
          spec: "${{ github.event.pull_request.title }}"
          allow: "src/,test/"
          max-drift: "35"
```

---

## Centipede Labs (Enterprise)

Built by **SEF Ventures** for engineering organizations running background coding agents at volume:

- **Org-Wide PR Drift Gate & Required Checks** across all repositories
- **Immutable Context Autopsy Ledger** (`Prompt → Segment Commits → Test Results → Resection Diff`)
- **Self-Hosted VPC Runner**, Slack drift alerts, and custom policy rules

---

## License

MIT © 2026 SEF Ventures LLC
