import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { approveMergeCandidate, ParallelRunner } from "./parallelRunner.js";
import type { EmployeeCandidate } from "./planner.js";
import { RelayStore } from "./store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

function initDisposableRepo(files: Record<string, string>, dirtySentinel = "USER_DIRTY_SENTINEL=keep\n"): {
  repoDir: string;
  baseHead: string;
} {
  const repoDir = makeTempDir("relay-s5-repo-");
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.email", "relay-test@example.invalid"]);
  git(repoDir, ["config", "user.name", "Relay Test"]);
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(repoDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body, "utf8");
  }
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "initial broken fixture"]);
  // Add an uncommitted dirty sentinel file that Relay must NEVER touch or overwrite.
  writeFileSync(path.join(repoDir, "SENTINEL.txt"), dirtySentinel, "utf8");
  const baseHead = git(repoDir, ["rev-parse", "HEAD"]);
  return { repoDir, baseHead };
}

function makePool(): EmployeeCandidate[] {
  return [
    {
      id: "ollama/qwen3.5:4b",
      provider: "ollama",
      modelId: "qwen3.5:4b",
      roleFit: ["manager", "builder", "reviewer"],
      capabilityScore: 76,
      health: "ready",
      costTier: "zero_cost",
      userPriority: 1,
      activeWorkload: 0,
      autonomous: true,
    },
    {
      id: "ollama/qwen-b",
      provider: "ollama",
      modelId: "qwen-b",
      roleFit: ["builder", "reviewer"],
      capabilityScore: 74,
      health: "ready",
      costTier: "zero_cost",
      userPriority: 2,
      activeWorkload: 0,
      autonomous: true,
    },
  ];
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    // Clean any sibling worktrees folder created beside temp repo.
    const sib = `${dir}.relay-worktrees`;
    if (existsSync(sib)) {
      try {
        rmSync(sib, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
});

describe("Stage 5 parallel development (fixture invokers + real git worktrees + real node --test)", () => {
  it("runs 2 independent writers concurrently in separate worktrees, combines cleanly, red->green tests pass, main & dirty sentinel untouched until explicit merge", async () => {
    const { repoDir, baseHead } = initDisposableRepo({
      "add.mjs": "export function add(a, b) { return 0; }\n",
      "mul.mjs": "export function mul(a, b) { return 0; }\n",
      "math.test.mjs":
        `import test from "node:test";\n` +
        `import assert from "node:assert/strict";\n` +
        `import { add } from "./add.mjs";\n` +
        `import { mul } from "./mul.mjs";\n` +
        `test("add works", () => assert.equal(add(2, 3), 5));\n` +
        `test("mul works", () => assert.equal(mul(3, 4), 12));\n`,
    });
    const store = new RelayStore(":memory:");
    const runner = new ParallelRunner();
    const events: string[] = [];

    const res = await runner.run(store, {
      runId: "par-distinct-1",
      goal: "Fix add and mul in separate worktrees",
      projectRoot: repoDir,
      commandId: "node-test",
      runBaselineTest: true,
      candidatePoolOverride: makePool(),
      subtasks: [
        { id: "fix-add", title: "Fix add.mjs", role: "builder", targetFiles: ["add.mjs"] },
        { id: "fix-mul", title: "Fix mul.mjs", role: "builder", targetFiles: ["mul.mjs"] },
      ],
      subtaskInvoker: async ({ subtask }) => {
        events.push(`start:${subtask.id}`);
        await delay(90);
        events.push(`end:${subtask.id}`);
        if (subtask.id === "fix-add") {
          return { text: "```js path=add.mjs\nexport function add(a, b) { return a + b; }\n```" };
        }
        if (subtask.id === "fix-mul") {
          return { text: "```js path=mul.mjs\nexport function mul(a, b) { return a * b; }\n```" };
        }
        return { text: "VERDICT: APPROVED\nBoth functions fixed cleanly." };
      },
    });

    expect(res.mode).toBe("parallel_worktrees");
    expect(res.maxObservedConcurrency).toBe(2);
    expect(res.baseHeadSha).toBe(baseHead);
    expect(res.status).toBe("awaiting_merge_approval");
    expect(res.mainTouched).toBe(false);
    expect(res.baselineTestResult?.passed).toBe(false); // RED before
    expect(res.combinedTestResult?.passed).toBe(true); // GREEN after
    expect(res.combinedTestResult?.exitCode).toBe(0);
    expect(res.reviewerNote?.countedAsExecution).toBe(false);
    expect(res.sameModelRoles).toBe(true);
    expect(res.includedFiles).toEqual(["add.mjs", "mul.mjs"]);
    expect(res.workers[0]?.worktreeId).not.toBe(res.workers[1]?.worktreeId);
    // Main repo MUST remain untouched before explicit approval.
    expect(readFileSync(path.join(repoDir, "add.mjs"), "utf8")).toContain("return 0");
    expect(readFileSync(path.join(repoDir, "SENTINEL.txt"), "utf8")).toContain("USER_DIRTY_SENTINEL=keep");

    // Merge without approval must refuse.
    const denied = approveMergeCandidate(store, {
      runId: res.runId,
      repoRoot: repoDir,
      candidatePath: res.candidatePath!,
      includedFiles: res.includedFiles,
      expectedBaseHeadSha: baseHead,
      humanApproved: false,
    });
    expect(denied.status).toBe("paused_approval_required");

    // Explicit approval merges cleanly and preserves dirty sentinel.
    const approved = approveMergeCandidate(store, {
      runId: res.runId,
      repoRoot: repoDir,
      candidatePath: res.candidatePath!,
      includedFiles: res.includedFiles,
      expectedBaseHeadSha: baseHead,
      humanApproved: true,
    });
    expect(approved.status).toBe("applied");
    expect(readFileSync(path.join(repoDir, "add.mjs"), "utf8")).toContain("return a + b");
    expect(readFileSync(path.join(repoDir, "mul.mjs"), "utf8")).toContain("return a * b");
    expect(readFileSync(path.join(repoDir, "SENTINEL.txt"), "utf8")).toContain("USER_DIRTY_SENTINEL=keep");
    expect(store.getWorkflow(res.runId)?.status).toBe("completed");
    store.close();
  }, 25_000);

  it("surfaces deliberate file conflict as conflict_needs_resolution without modifying main", async () => {
    const { repoDir } = initDisposableRepo({
      "shared.mjs": "export const val = 0;\n",
    });
    const store = new RelayStore(":memory:");
    const runner = new ParallelRunner();

    const res = await runner.run(store, {
      runId: "par-conflict-1",
      goal: "Both workers edit shared.mjs",
      projectRoot: repoDir,
      runReviewer: false,
      candidatePoolOverride: makePool(),
      subtasks: [
        { id: "w-a", title: "Edit shared A", role: "builder" },
        { id: "w-b", title: "Edit shared B", role: "builder" },
      ],
      subtaskInvoker: async ({ subtask }) => ({
        text:
          subtask.id === "w-a"
            ? "```js path=shared.mjs\nexport const val = 1;\n```"
            : "```js path=shared.mjs\nexport const val = 2;\n```",
      }),
    });

    expect(res.status).toBe("conflict_needs_resolution");
    expect(res.conflictReport?.hasConflict).toBe(true);
    expect(res.conflictReport?.overlappingFiles).toEqual(["shared.mjs"]);
    expect(res.candidatePath).toBeNull();
    expect(readFileSync(path.join(repoDir, "shared.mjs"), "utf8")).toContain("val = 0");
    expect(readFileSync(path.join(repoDir, "SENTINEL.txt"), "utf8")).toContain("USER_DIRTY_SENTINEL=keep");
    store.close();
  }, 20_000);

  it("enforces dependency ordering (dependent waits for both parallel prerequisites and receives outputs)", async () => {
    const { repoDir } = initDisposableRepo({
      "a.mjs": "export const a = 0;\n",
      "b.mjs": "export const b = 0;\n",
      "sum.test.mjs":
        `import test from "node:test";\nimport assert from "node:assert/strict";\n` +
        `import { a } from "./a.mjs";\nimport { b } from "./b.mjs";\n` +
        `test("sum", () => assert.equal(a + b, 7));\n`,
    });
    const store = new RelayStore(":memory:");
    const runner = new ParallelRunner();
    const order: string[] = [];
    let receivedDeps: Record<string, string> = {};

    const res = await runner.run(store, {
      runId: "par-deps-1",
      goal: "Build a and b in parallel then summarize",
      projectRoot: repoDir,
      commandId: "node-test",
      runReviewer: false,
      candidatePoolOverride: makePool(),
      subtasks: [
        { id: "part-a", title: "Set a=3", role: "builder" },
        { id: "part-b", title: "Set b=4", role: "builder" },
        { id: "summary", title: "Verify outputs", role: "reviewer", dependsOn: ["part-a", "part-b"] },
      ],
      subtaskInvoker: async ({ subtask, dependencyOutputs }) => {
        order.push(`start:${subtask.id}`);
        if (subtask.id === "summary") {
          receivedDeps = { ...dependencyOutputs };
          return { text: "VERDICT: APPROVED\nBoth prerequisites complete." };
        }
        await delay(50);
        order.push(`done:${subtask.id}`);
        return {
          text:
            subtask.id === "part-a"
              ? "```js path=a.mjs\nexport const a = 3;\n```"
              : "```js path=b.mjs\nexport const b = 4;\n```",
        };
      },
    });

    expect(res.status).toBe("awaiting_merge_approval");
    expect(order.indexOf("start:summary")).toBeGreaterThan(order.indexOf("done:part-a"));
    expect(order.indexOf("start:summary")).toBeGreaterThan(order.indexOf("done:part-b"));
    expect(Object.keys(receivedDeps).sort()).toEqual(["part-a", "part-b"]);
    expect(res.combinedTestResult?.passed).toBe(true);
    store.close();
  }, 20_000);

  it("isolates one worker failure while preserving sibling worktree and never marks run passed", async () => {
    const { repoDir } = initDisposableRepo({
      "ok.mjs": "export const ok = false;\n",
      "bad.mjs": "export const bad = false;\n",
    });
    const store = new RelayStore(":memory:");
    const runner = new ParallelRunner();

    const res = await runner.run(store, {
      runId: "par-fail-1",
      goal: "One worker succeeds, one crashes",
      projectRoot: repoDir,
      runReviewer: false,
      candidatePoolOverride: makePool(),
      subtasks: [
        { id: "good", title: "Fix ok.mjs", role: "builder" },
        { id: "boom", title: "Failing worker", role: "builder" },
        { id: "after", title: "Dependent skipped", role: "reviewer", dependsOn: ["boom"] },
      ],
      subtaskInvoker: async ({ subtask }) => {
        if (subtask.id === "boom") throw new Error("Simulated worker crash");
        return { text: "```js path=ok.mjs\nexport const ok = true;\n```" };
      },
    });

    expect(res.status).toBe("failed");
    const good = res.workers.find((w) => w.subtaskId === "good")!;
    const boom = res.workers.find((w) => w.subtaskId === "boom")!;
    const after = res.workers.find((w) => w.subtaskId === "after")!;
    expect(good.status).toBe("completed");
    expect(good.changedFiles).toEqual(["ok.mjs"]);
    expect(boom.status).toBe("failed");
    expect(after.status).toBe("skipped");
    expect(readFileSync(path.join(repoDir, "ok.mjs"), "utf8")).toContain("false");
    store.close();
  }, 20_000);

  it("cancels active workers cleanly with no post-cancel writes to main", async () => {
    const { repoDir } = initDisposableRepo({
      "a.mjs": "export const a = 0;\n",
      "b.mjs": "export const b = 0;\n",
    });
    const store = new RelayStore(":memory:");
    const runner = new ParallelRunner();

    const runPromise = runner.run(store, {
      runId: "par-cancel-1",
      goal: "Slow workers cancelled mid-flight",
      projectRoot: repoDir,
      runReviewer: false,
      candidatePoolOverride: makePool(),
      subtasks: [
        { id: "w-1", title: "Slow A", role: "builder" },
        { id: "w-2", title: "Slow B", role: "builder" },
      ],
      subtaskInvoker: async ({ signal }) => {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 5000);
          signal.addEventListener("abort", () => {
            clearTimeout(t);
            reject(new Error("aborted"));
          });
        });
        return { text: "```js path=a.mjs\nexport const a = 99;\n```" };
      },
    });

    await delay(120);
    expect(runner.cancel("par-cancel-1")).toBe(true);
    const res = await runPromise;

    expect(res.status).toBe("cancelled");
    expect(readFileSync(path.join(repoDir, "a.mjs"), "utf8")).toContain("a = 0");
    store.close();
  }, 15_000);

  it("rejects stale base HEAD before combining into candidate", async () => {
    const { repoDir } = initDisposableRepo({
      "a.mjs": "export const a = 0;\n",
      "b.mjs": "export const b = 0;\n",
    });
    const store = new RelayStore(":memory:");
    const runner = new ParallelRunner();

    const res = await runner.run(store, {
      runId: "par-stale-1",
      goal: "Base HEAD advances during worker execution",
      projectRoot: repoDir,
      runReviewer: false,
      candidatePoolOverride: makePool(),
      subtasks: [
        { id: "w-a", title: "Fix a", role: "builder" },
        { id: "w-b", title: "Fix b", role: "builder" },
      ],
      subtaskInvoker: async ({ subtask }) => {
        if (subtask.id === "w-a") {
          // Simulate external commit advancing main while workers are in flight.
          writeFileSync(path.join(repoDir, "EXTERNAL.txt"), "external commit\n", "utf8");
          git(repoDir, ["add", "EXTERNAL.txt"]);
          git(repoDir, ["commit", "-m", "external advance"]);
          return { text: "```js path=a.mjs\nexport const a = 1;\n```" };
        }
        await delay(80);
        return { text: "```js path=b.mjs\nexport const b = 2;\n```" };
      },
    });

    expect(res.status).toBe("paused_stale");
    expect(res.candidatePath).toBeNull();
    store.close();
  }, 20_000);

  it("falls back to sequential mode (limit=1) on non-git folder and rejects duplicate subtask IDs", async () => {
    const plainDir = makeTempDir("relay-s5-nongit-");
    writeFileSync(path.join(plainDir, "index.mjs"), "export const x = 1;\n", "utf8");
    const store = new RelayStore(":memory:");
    const runner = new ParallelRunner();

    const res = await runner.run(store, {
      runId: "par-seq-1",
      goal: "Plain folder fallback",
      projectRoot: plainDir,
      runReviewer: false,
      candidatePoolOverride: makePool(),
      subtasks: [
        { id: "only-a", title: "First", role: "builder" },
        { id: "only-b", title: "Second", role: "builder" },
      ],
      subtaskInvoker: async () => ({ text: "done" }),
    });
    expect(res.mode).toBe("sequential_fallback");
    expect(res.concurrencyLimit).toBe(1);
    expect(res.maxObservedConcurrency).toBe(1);

    await expect(
      runner.run(store, {
        runId: "par-dup-1",
        goal: "Duplicate subtask IDs must be rejected",
        projectRoot: plainDir,
        candidatePoolOverride: makePool(),
        subtasks: [
          { id: "dup", title: "One", role: "builder" },
          { id: "dup", title: "Two", role: "builder" },
        ],
      }),
    ).rejects.toThrow(/Duplicate subtask ID/);
    store.close();
  }, 15_000);
});
