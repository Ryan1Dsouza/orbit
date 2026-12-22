import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildAdapterMatrix } from "./adapters.js";
import { selectEligibleRoute, SessionSupervisor, type RouteCandidate } from "./sessions.js";
import { RelayStore } from "./store.js";
import { runApprovedProjectTest } from "./workspace.js";
import {
  applyApprovedWorktreeToMain,
  buildCombinedCandidate,
  createIsolatedWorktree,
  detectWorktreeConflicts,
  getWorktreeDiff,
  inspectGitRepo,
  safeRemoveCandidateWorktree,
  safeRemoveWorktree,
} from "./worktrees.js";

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      GIT_AUTHOR_NAME: "Relay Test",
      GIT_AUTHOR_EMAIL: "relay-test@example.local",
      GIT_COMMITTER_NAME: "Relay Test",
      GIT_COMMITTER_EMAIL: "relay-test@example.local",
    },
  }).trim();
}

function makeDisposableGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-git-aoe-"));
  git(dir, ["init", "-b", "main"]);
  fs.writeFileSync(
    path.join(dir, "math.mjs"),
    "export function add(a, b) {\n  return a;\n}\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "math.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { add } from "./math.mjs";
import { mul } from "./mul.mjs";

test("math ops", () => {
  assert.equal(add(2, 3), 5);
  assert.equal(mul(3, 4), 12);
});
`,
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "mul.mjs"), "export function mul(a, b) {\n  return 0;\n}\n", "utf8");
  fs.writeFileSync(path.join(dir, "USER_NOTES.txt"), "initial user note\n", "utf8");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "initial broken repo"]);
  // Dirty user edit in main that Relay must preserve untouched!
  fs.writeFileSync(path.join(dir, "USER_NOTES.txt"), "initial user note\ndirty edit in main\n", "utf8");
  return dir;
}

describe("AoE-inspired Git worktrees, conflicts, combined candidate & dirty preservation", () => {
  it("isolates two writers, detects conflicts, verifies combined candidate (red -> green), preserves dirty main edits, and refuses force cleanup", async () => {
    const repo = makeDisposableGitRepo();
    const wtRoot = path.join(path.dirname(repo), `${path.basename(repo)}.relay-worktrees`);
    try {
      const info = inspectGitRepo(repo);
      expect(info.isGitRepo).toBe(true);
      expect(info.isDirty).toBe(true);
      expect(info.dirtyFiles).toContain("USER_NOTES.txt");

      // Baseline test in main is RED
      const red = await runApprovedProjectTest(repo, { commandId: "node-test" });
      expect(red.passed).toBe(false);
      expect(red.exitCode).toBe(1);

      // Two isolated sibling worktrees off recorded HEAD
      const wtA = createIsolatedWorktree(repo, "task-1", "writer-a");
      const wtB = createIsolatedWorktree(repo, "task-1", "writer-b");
      expect(wtA.baseHeadSha).toBe(info.headSha);
      expect(wtB.baseHeadSha).toBe(info.headSha);
      expect(wtA.branchName).not.toBe(wtB.branchName);

      // Writer A fixes math.mjs, Writer B fixes mul.mjs (disjoint -> clean merge candidate!)
      fs.writeFileSync(path.join(wtA.worktreePath, "math.mjs"), "export function add(a, b) {\n  return a + b;\n}\n", "utf8");
      fs.writeFileSync(path.join(wtB.worktreePath, "mul.mjs"), "export function mul(a, b) {\n  return a * b;\n}\n", "utf8");
      // Secret file inside worktree is excluded from diff!
      fs.writeFileSync(path.join(wtA.worktreePath, ".env"), "SECRET=do-not-leak-123456\n", "utf8");
      const diffA = getWorktreeDiff(wtA);
      expect(diffA.changedFiles).toEqual(["math.mjs"]);
      expect(diffA.excludedSecretFiles).toContain(".env");
      expect(diffA.diffText).not.toContain("do-not-leak-123456");

      // Main still untouched and dirty user file preserved!
      expect(fs.readFileSync(path.join(repo, "math.mjs"), "utf8")).toContain("return a;");
      expect(fs.readFileSync(path.join(repo, "USER_NOTES.txt"), "utf8")).toContain("dirty edit in main");

      // Combined candidate merges both disjoint writers and passes REAL node --test!
      const combined = buildCombinedCandidate(repo, [wtA, wtB]);
      expect(combined.status).toBe("ready");
      expect(combined.includedFiles).toEqual(["math.mjs", "mul.mjs"]);
      const greenCandidate = await runApprovedProjectTest(combined.candidatePath!, { commandId: "node-test" });
      expect(greenCandidate.passed).toBe(true);
      expect(greenCandidate.exitCode).toBe(0);

      // Approval gate blocks applying to main without humanApproved: true
      const unapproved = applyApprovedWorktreeToMain(repo, combined.candidatePath!, combined.includedFiles, combined.baseHeadSha, {
        humanApproved: false,
      });
      expect(unapproved.status).toBe("paused_approval_required");

      // Dirty overlap guard refuses to overwrite user's dirty file
      const dirtyBlocked = applyApprovedWorktreeToMain(repo, combined.candidatePath!, ["USER_NOTES.txt"], combined.baseHeadSha, {
        humanApproved: true,
      });
      expect(dirtyBlocked.status).toBe("paused_dirty_overlap");

      // Approved apply updates main safely while keeping dirty USER_NOTES.txt untouched!
      const applied = applyApprovedWorktreeToMain(repo, combined.candidatePath!, combined.includedFiles, combined.baseHeadSha, {
        humanApproved: true,
      });
      expect(applied.status).toBe("applied");
      expect(fs.readFileSync(path.join(repo, "USER_NOTES.txt"), "utf8")).toContain("dirty edit in main");

      const greenMain = await runApprovedProjectTest(repo, { commandId: "node-test" });
      expect(greenMain.passed).toBe(true);

      // Conflict detection: Writer B also edits math.mjs differently -> CONFLICT!
      fs.writeFileSync(path.join(wtB.worktreePath, "math.mjs"), "export function add(a, b) {\n  return a + b + 1;\n}\n", "utf8");
      const conflict = detectWorktreeConflicts([wtA, wtB]);
      expect(conflict.hasConflict).toBe(true);
      expect(conflict.overlappingFiles).toEqual(["math.mjs"]);
      const blockedCandidate = buildCombinedCandidate(repo, [wtA, wtB]);
      expect(blockedCandidate.status).toBe("conflict");

      // Safe remove refuses to force-delete dirty worktree!
      const rmA = safeRemoveWorktree(wtA);
      expect(rmA.removed).toBe(false);
      expect(rmA.reason).toMatch(/never force-deletes/i);

      // Candidate worktree is clean of tracked changes? Test safe removal helper.
      safeRemoveCandidateWorktree(repo, combined.candidatePath!);
    } finally {
      // Test fixture cleanup only (not Relay production cleanup).
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("Supervised sessions, takeover, real child crash recovery & intelligent routing", () => {
  it("enforces single-writer lock, human takeover diff recheck, and real local process crash replacement", async () => {
    const repo = makeDisposableGitRepo();
    const wtRoot = path.join(path.dirname(repo), `${path.basename(repo)}.relay-worktrees`);
    const store = new RelayStore(":memory:");
    const sup = new SessionSupervisor();

    try {
      const wt = createIsolatedWorktree(repo, "task-sup", "writer-1");

      // 1. Acquire single-writer lock; second writer for same task is blocked!
      const s1 = sup.startWriterSession(store, {
        sessionId: "sess-1",
        taskId: "task-sup",
        projectRoot: repo,
        role: "builder",
        provider: "ollama",
        modelId: "qwen3.5:4b",
        worktree: wt,
      });
      expect(s1.ok).toBe(true);

      const s2 = sup.startWriterSession(store, {
        sessionId: "sess-2",
        taskId: "task-sup",
        projectRoot: repo,
        role: "builder",
        provider: "groq",
        modelId: "openai/gpt-oss-120b",
        worktree: wt,
      });
      expect(s2.ok).toBe(false);

      // 2. Human takeover relinquishes lock, edits worktree, resume detects human edits!
      const taken = sup.humanTakeover(store, "sess-1", wt);
      expect(taken?.session.status).toBe("takeover");
      expect(taken?.session.hasWriterLock).toBe(false);
      fs.writeFileSync(path.join(wt.worktreePath, "math.mjs"), "export function add(a, b) {\n  return a + b;\n}\n", "utf8");
      const resumed = sup.resumeSession(store, "sess-1", wt);
      expect(resumed?.humanEditsDetected).toBe(true);
      expect(resumed?.session.hasWriterLock).toBe(true);

      // 3. Real disposable local child process writes partial edit, then gets terminated (fault injection)!
      const proc = sup.spawnDisposableChild(
        store,
        "sess-1",
        wt.worktreePath,
        "require('node:fs').writeFileSync('partial.txt','wip'); console.log('wrote partial'); setInterval(()=>{},1000);",
      );
      expect(proc.pid).toBeGreaterThan(0);
      await new Promise((r) => setTimeout(r, 250));
      const killed = sup.killTrackedChild("sess-1");
      expect(killed).toBe(true);
      await proc.exitPromise;

      // 4. Recover & replace reconciles partial edits and picks next eligible zero-cost route!
      const candidates: RouteCandidate[] = [
        { provider: "ollama", modelId: "qwen3.5:4b", roleFit: ["builder"], capabilityScore: 70, health: "ready", costTier: "zero_cost", userPriority: 1, autonomous: true },
        { provider: "groq", modelId: "openai/gpt-oss-120b", roleFit: ["builder"], capabilityScore: 88, health: "ready", costTier: "free_tier_unverified", userPriority: 2, autonomous: true },
        { provider: "codex-cli", modelId: "codex", roleFit: ["builder"], capabilityScore: 95, health: "blocked", costTier: "paid", userPriority: 1, autonomous: false },
        { provider: "claude-desktop-mcp", modelId: "claude", roleFit: ["reviewer"], capabilityScore: 92, health: "ready", costTier: "zero_cost", userPriority: 1, autonomous: false },
      ];
      const rec = sup.recoverAndReplace(store, {
        crashedSessionId: "sess-1",
        worktree: wt,
        failureKind: "process_crash",
        faultInjection: true,
        candidates,
        maxRetries: 2,
      });
      expect(rec.status).toBe("replaced");
      expect(rec.changedFiles).toContain("partial.txt");
      expect(rec.newSession?.provider).toBe("groq");
      expect(rec.newSession?.hasWriterLock).toBe(true);
      expect(store.listTaskMemory("task-sup").some((m) => m.kind === "recovery")).toBe(true);
      expect(store.listTaskMemory("task-sup").some((m) => m.kind === "handoff")).toBe(true);

      // 5. Direct route selector favors verified zero_cost + userPriority:1 (ollama), falls back to groq when ollama excluded,
      // and never picks paid, blocked, or client-initiated MCP routes!
      const decision = selectEligibleRoute("builder", candidates, { requireZeroCost: true });
      expect(decision.selected?.provider).toBe("ollama");
      const fallbackDecision = selectEligibleRoute("builder", candidates, {
        excludeProviders: ["ollama"],
        requireZeroCost: true,
      });
      expect(fallbackDecision.selected?.provider).toBe("groq");
      expect(decision.ranked.find((r) => r.candidate.provider === "codex-cli")?.eligible).toBe(false);

      // 6. Honest adapter matrix separates ready/unverified/cooldown/blocked/missing dynamically
      const matrix = buildAdapterMatrix({ ollamaReady: true, opencodeVersion: "opencode v2.6.6", opencodeFreeCount: 9, store });
      expect(matrix.find((a) => a.id === "ollama")?.status).toBe("ready");
      expect(matrix.find((a) => a.id === "opencode")?.status).toBe("unverified");
      expect(matrix.find((a) => a.id === "codex-cli")?.status).toBe("blocked");
      expect(matrix.find((a) => a.id === "claude-desktop-mcp")?.zeroCostVerified).toBe(true);
    } finally {
      store.close();
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
