# Agent Centipede

**Zero-YAML Unix pipes for heterogeneous AI coding agents — with `git worktree` checkpoints, Surgical Resection, and a GitHub PR Drift Gate.**

> *"One Prompt In. Six Agents Deep. Zero Escape."*

When you chain Claude Code, Codex, and shell tools together, one bad hop silently mutates a 5-line bugfix into a 47-file rewrite with deleted tests. **Agent Centipede** turns every agent handoff into an inspectable `git` checkpoint and gives you a CI merge gate before drift hits `main`.

---

## Quickstart (Zero Dependencies, Node 22+)

```bash
# 1. Check detected local agent CLIs (claude, codex, agy, node, git)
npx agent-centipede doctor

# 2. Pipe agents end-to-end inside an isolated git worktree with a verify check
npx agent-centipede run "Fix checkout timezone bug" \
  --repo . \
  --verify "npm test" \
  --chain "claude:planner|codex:coder|shell:npm test"

# 3. Pinpoint the segment that broke the build, amputate it, and graft a rival model
npx agent-centipede resect RUN-8841 --at 3 --graft "codex:reviewer"

# 4. Launch the local Swiss Clinical Studio (Tract Canvas, Live Vitals, Context Autopsy)
npx agent-centipede serve
```

Open `http://127.0.0.1:4173/studio.html` for the live Studio UI.

---

## GitHub PR Drift Gate (`centipede check-pr`)

Catch AI-authored PR drift in CI before human reviewers waste time:

- **`OUT_OF_SCOPE_FILES`**: Flags edits outside declared `--allow` paths.
- **`DELETED_TESTS`**: Catches net deletions of test assertions (`test(`, `it(`, `assert`, `expect(`).
- **`SKIPPED_TESTS`**: Blocks `test.skip`, `it.skip`, `@pytest.mark.skip`, and `--no-verify`.
- **`UNREQUESTED_DEPENDENCY`**: Warns on unapproved additions to `package.json`, `requirements.txt`, `Cargo.toml`, or `go.mod`.
- **`DESTRUCTIVE_CHANGE`**: Blocks `DROP TABLE`, `rm -rf`, and forced `process.exit(0)` bypasses.

### Drop-in GitHub Action (`.github/workflows/centipede-drift-gate.yml`)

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
      - uses: SEF-Ventures/agent-centipede-oss@v0.8.4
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
