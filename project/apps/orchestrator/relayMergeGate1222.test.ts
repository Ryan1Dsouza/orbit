import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { approveMergeCandidate, ParallelRunner, type ParallelRunRequest } from "./parallelRunner.js";
import type { EmployeeCandidate } from "./planner.js";
import { RelayStore } from "./store.js";
import { buildDefaultTeamConfig } from "./teamEngine.js";

const temps: string[] = [];
const stores: RelayStore[] = [];

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relay-audit-")));
  temps.push(dir);
  return dir;
}
function put(root: string, rel: string, body: string | Buffer): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
}
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Relay Test", "-c", "user.email=relay-test@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
function repo(files: Record<string, string | Buffer>): string {
  const dir = tempDir();
  git(dir, "init", "-b", "main");
  git(dir, "config", "core.autocrlf", "false");
  for (const [rel, body] of Object.entries(files)) put(dir, rel, body);
  git(dir, "add", ".");
  git(dir, "commit", "-m", "base");
  return dir;
}
function memoryStore(): RelayStore {
  const s = new RelayStore(":memory:");
  stores.push(s);
  return s;
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of temps.splice(0)) {
    fs.rmSync(`${d}.relay-worktrees`, { recursive: true, force: true });
    fs.rmSync(d, { recursive: true, force: true });
  }
});

const pool = (...ids: string[]): EmployeeCandidate[] =>
  ids.map((modelId, i) => ({
    id: `ollama/${modelId}`,
    provider: "ollama",
    modelId,
    roleFit: ["manager", "builder", "reviewer"],
    capabilityScore: 80 - i,
    health: "ready",
    costTier: "zero_cost",
    userPriority: i + 1,
    activeWorkload: 0,
    autonomous: true,
  }));

const MATH_REPO = {
  "add.mjs": "export const add = () => 0;\n",
  "mul.mjs": "export const mul = () => 0;\n",
  "math.test.mjs":
    `import test from "node:test";\nimport assert from "node:assert/strict";\n` +
    `import { add } from "./add.mjs";\nimport { mul } from "./mul.mjs";\n` +
    `test("add", () => assert.equal(add(2, 3), 5));\ntest("mul", () => assert.equal(mul(3, 4), 12));\n`,
};
const goodReply = (id: string) =>
  id === "add"
    ? "```js path=add.mjs\nexport const add = (a, b) => a + b;\n```"
    : id === "mul"
      ? "```js path=mul.mjs\nexport const mul = (a, b) => a * b;\n```"
      : "VERDICT: APPROVED";
const parallelRequest = (projectRoot: string, over: Partial<ParallelRunRequest> = {}): ParallelRunRequest => ({
  runId: "par-1",
  goal: "Fix add and mul",
  projectRoot,
  commandId: "node-test",
  candidatePoolOverride: pool("qwen3.5:4b", "backup"),
  subtasks: [
    { id: "add", title: "Fix add.mjs", role: "builder", targetFiles: ["add.mjs"] },
    { id: "mul", title: "Fix mul.mjs", role: "builder", targetFiles: ["mul.mjs"] },
  ],
  subtaskInvoker: async ({ subtask }) => ({ text: goodReply(subtask.id) }),
  ...over,
});

// Each case creates several real Git worktrees and test processes, which is slow on Windows.
describe("merge approval is bound to the tested candidate", { timeout: 30_000 }, () => {
  async function ready() {
    const r = repo(MATH_REPO);
    const store = memoryStore();
    const run = await new ParallelRunner().run(store, parallelRequest(r));
    expect(run.status).toBe("awaiting_merge_approval");
    const approve = (over: Record<string, unknown> = {}) =>
      approveMergeCandidate(store, {
        runId: run.runId,
        repoRoot: r,
        candidatePath: run.candidatePath!,
        includedFiles: run.includedFiles,
        expectedBaseHeadSha: run.baseHeadSha!,
        humanApproved: true,
        ...over,
      });
    return { r, run, store, approve };
  }

  it("refuses a candidate edited after its tests ran", async () => {
    const { r, run, approve } = await ready();
    put(run.candidatePath!, "add.mjs", "export const add = () => 'tampered';\n");
    expect(approve().status).toBe("paused_stale_candidate");
    expect(read(r, "add.mjs")).toBe(MATH_REPO["add.mjs"]);
  });

  it("refuses another folder, another file list, another repo or an unknown run", async () => {
    const { r, run, approve } = await ready();
    const other = repo(MATH_REPO);
    for (const over of [
      { candidatePath: run.workers[0]!.worktreePath },
      { includedFiles: ["add.mjs"] },
      { repoRoot: other },
      { runId: "nope" },
    ]) {
      expect(approve(over).status).toBe("paused_stale_candidate");
    }
    expect(read(r, "add.mjs")).toBe(MATH_REPO["add.mjs"]);
  });

  it("merges once and rejects a duplicate approval", async () => {
    const { r, run, store, approve } = await ready();
    expect(approve().status).toBe("applied");
    expect(read(r, "add.mjs")).toContain("a + b");
    expect(approve().status).toBe("already_merged");
    expect(store.getWorkflow(run.runId)?.status).toBe("completed");
  });
});

describe("parallel worker replacement", { timeout: 30_000 }, () => {
  it("replaces a worker whose provider fails with the next ready route, and says so", async () => {
    const calls: string[] = [];
    const run = await new ParallelRunner().run(
      memoryStore(),
      parallelRequest(repo(MATH_REPO), {
        subtaskInvoker: async ({ subtask, candidate }) => {
          calls.push(`${subtask.id}:${candidate.modelId}`);
          if (subtask.id === "mul" && candidate.modelId === "qwen3.5:4b") throw new Error("fetch failed ECONNREFUSED");
          return { text: goodReply(subtask.id) };
        },
      }),
    );
    expect(run.status).toBe("awaiting_merge_approval");
    const mul = run.workers.find((w) => w.subtaskId === "mul")!;
    expect(mul.modelId).toBe("backup");
    expect(mul.fallbackUsed).toBe(true);
    expect(mul.fallbackReason).toMatch(/ECONNREFUSED/);
    expect(calls.filter((c) => c === "mul:qwen3.5:4b")).toHaveLength(1);
  });

  it("stops after every route fails and never replaces a pinned worker", async () => {
    const failing = async () => {
      throw new Error("fetch failed");
    };
    const exhausted = await new ParallelRunner().run(memoryStore(), parallelRequest(repo(MATH_REPO), { subtaskInvoker: failing }));
    expect(exhausted.status).toBe("failed");

    const cfg = buildDefaultTeamConfig();
    cfg.builder = { ...cfg.builder, primary: { provider: "ollama", modelId: "qwen3.5:4b" }, pinned: true };
    const seen = new Set<string>();
    const pinned = await new ParallelRunner().run(
      memoryStore(),
      parallelRequest(repo(MATH_REPO), {
        teamConfig: cfg,
        subtaskInvoker: async ({ candidate }) => {
          seen.add(candidate.modelId);
          throw new Error("fetch failed");
        },
      }),
    );
    expect(pinned.status).toBe("failed");
    expect([...seen]).toEqual(["qwen3.5:4b"]);
  });
});
