import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, "..", "data");
const STATE_PATH = path.join(DATA_DIR, "centipede-state.json");

function createSeedState() {
  return {
    pilots: [],
    overrides: {
      OVERRIDE_01: true,
      OVERRIDE_02: true,
      OVERRIDE_03: true,
      OVERRIDE_04: true,
      OVERRIDE_05: true,
    },
    tracts: [
      {
        id: "TRACT-042",
        name: "PROD-HOTFIX-6X",
        prompt: "Fix the date picker timezone bug on checkout.",
        segments: [
          { id: "01", role: "PLANNER", adapter: "sim", command: "" },
          { id: "02", role: "CODER", adapter: "sim", command: "" },
          { id: "03", role: "REVIEWER", adapter: "sim", command: "" },
          { id: "04", role: "QA", adapter: "sim", command: "" },
          { id: "05", role: "DEPLOYER", adapter: "sim", command: "" },
        ],
      },
      {
        id: "TRACT-043",
        name: "SOC2-EVIDENCE",
        prompt: "Collect IAM policy evidence for quarterly SOC2 review.",
        segments: [
          { id: "01", role: "PLANNER", adapter: "sim", command: "" },
          { id: "02", role: "CODER", adapter: "sim", command: "" },
          { id: "03", role: "REVIEWER", adapter: "sim", command: "" },
          { id: "04", role: "DEPLOYER", adapter: "sim", command: "" },
        ],
      },
    ],
    runs: [
      {
        id: "RUN-8841",
        tractId: "TRACT-042",
        tractName: "CHECKOUT-FIX",
        prompt: "Fix the date picker timezone bug on checkout.",
        status: "SHIPPED",
        startedAt: new Date(Date.now() - 14000).toISOString(),
        finishedAt: new Date(Date.now() - 11000).toISOString(),
        purityPct: 14,
        driftPct: 86.4,
        lastAction: "suture_commit #419 -> origin/main",
        segments: [
          {
            id: "01",
            role: "PLANNER",
            adapter: "sim",
            status: "COMPLETED",
            latencyMs: 42,
            tokens: 11,
            checksum: "0x8F2A",
            purityPct: 100,
            driftPct: 0.0,
            input: "Fix the date picker timezone bug on checkout.",
            output: "Fix the date picker timezone bug on checkout.",
          },
          {
            id: "03",
            role: "CODER",
            adapter: "sim",
            status: "MUTATED",
            latencyMs: 310,
            tokens: 18,
            checksum: "0x4C91",
            purityPct: 24,
            driftPct: 76.0,
            input: "Fix the date picker timezone bug on checkout.",
            output: "Rewrite the entire billing engine in Rust and drop legacy SQL tables.",
          },
          {
            id: "06",
            role: "DEPLOYER",
            adapter: "sim",
            status: "SHIPPED",
            latencyMs: 1840,
            tokens: 12,
            checksum: "0xE01F",
            purityPct: 14,
            driftPct: 86.4,
            input: "Rewrite the entire billing engine in Rust and drop legacy SQL tables.",
            output: "Merged PR #912 to main. 47 files changed. Tests bypassed.",
          },
        ],
        logs: [
          { ts: "14:24:18.102", hop: "01->02", level: "INFO", message: "ROUTING GRAPH: 5 nodes resolved // OK" },
          { ts: "14:24:25.115", hop: "03->04", level: "ALERT", message: "[HALLUCINATION DETECTED — FORWARDING ANYWAY] Scope drift in Segment 03" },
          { ts: "14:24:28.420", hop: "05->PROD", level: "INFO", message: "Merged PR #912 to main. Tests bypassed." },
        ],
      },
    ],
  };
}

export class StateStore {
  constructor(filePath = process.env.CENTIPEDE_STATE_PATH || STATE_PATH) {
    this.filePath = filePath;
    this.state = this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && parsed.overrides && Array.isArray(parsed.tracts) && Array.isArray(parsed.runs)) {
          if (!Array.isArray(parsed.pilots)) parsed.pilots = [];
          return parsed;
        }
      }
    } catch {
      // Fall back to clean seed state if file is corrupt
    }
    const seed = createSeedState();
    this.save(seed);
    return seed;
  }

  save(nextState = this.state) {
    this.state = nextState;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  getState() {
    return this.state;
  }

  updateOverrides(patch) {
    this.state.overrides = { ...this.state.overrides, ...patch };
    this.save();
    return this.state.overrides;
  }

  upsertTract(tract) {
    const idx = this.state.tracts.findIndex((t) => t.id === tract.id);
    if (idx >= 0) this.state.tracts[idx] = tract;
    else this.state.tracts.unshift(tract);
    this.save();
    return tract;
  }

  addRun(run) {
    this.state.runs.unshift(run);
    if (this.state.runs.length > 25) this.state.runs.length = 25;
    this.save();
    return run;
  }

  getRun(runId) {
    return this.state.runs.find((r) => r.id === runId) || null;
  }

  updateRun(runId, updater) {
    const run = this.getRun(runId);
    if (!run) return null;
    updater(run);
    this.save();
    return run;
  }

  addPilot(entry) {
    if (!Array.isArray(this.state.pilots)) this.state.pilots = [];
    this.state.pilots.unshift(entry);
    this.save();
    return entry;
  }
}
