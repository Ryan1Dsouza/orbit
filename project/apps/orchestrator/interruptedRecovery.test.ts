import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RelayStore } from "./store.js";
import { buildDefaultTeamConfig, TeamOrchestrator } from "./teamEngine.js";
import { runApprovedProjectTest } from "./workspace.js";
import { createIsolatedWorktree, getWorktreeDiff } from "./worktrees.js";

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
      GIT_AUTHOR_NAME: "Relay RecTest",
      GIT_AUTHOR_EMAIL: "relay-rec@example.local",
      GIT_COMMITTER_NAME: "Relay RecTest",
      GIT_COMMITTER_EMAIL: "relay-rec@example.local",
    },
  }).trim();
}

function makeBrokenTwoFileRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-intrec-"));
  git(dir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(dir, "add.mjs"), "export function add(a, b) { return a; }\n", "utf8");
  fs.writeFileSync(path.join(dir, "mul.mjs"), "export function mul(a, b) { return 0; }\n", "utf8");
  fs.writeFileSync(
    path.join(dir, "math.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { add } from "./add.mjs";
import { mul } from "./mul.mjs";
test("add works", () => assert.equal(add(2, 3), 5));
test("mul works", () => assert.equal(mul(3, 4), 12));
`,
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "SENTINEL.txt"), "clean\n", "utf8");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "broken two-file project"]);
  fs.writeFileSync(path.join(dir, "SENTINEL.txt"), "DIRTY-MAIN-SENTINEL\n", "utf8");
  return dir;
}

describe("Interrupted coding-task recovery (fencing, human takeover, stop guard & bounded retries)", () => {
  it("preserves first edit, fences old writer (rejects late output), detects human edit during takeover, requires approval, and verifies red -> green inside worktree", async () => {
    const repo = makeBrokenTwoFileRepo();
    const wtRoot = path.join(path.dirname(repo), `${path.basename(repo)}.relay-worktrees`);
    const store = new RelayStore(":memory:");
    let seenPrompt = "";

    const mockFetch = async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] }), { status: 200 });
      }
      if (init?.body) seenPrompt = String(init.body);
      return new Response(
        JSON.stringify({
          message: {
            content: "```js path=mul.mjs\nexport function mul(a, b) { return a * b; }\n```",
          },
        }),
        { status: 200 },
      );
    };

    try {
      const wt = createIsolatedWorktree(repo, "int-task-1", "builder-1");
      store.saveWorktree(wt);

      const cfg = buildDefaultTeamConfig();
      cfg.builder.fallbacks = [];
      cfg.reviewer.primary = { provider: "ollama", modelId: "qwen3.5:4b" };
      cfg.reviewer.fallbacks = [];

      const orch = new TeamOrchestrator({ fetchFn: mockFetch });
      const sup = orch.getSupervisor();

      // 1. Baseline tests RED
      const baseRed = await runApprovedProjectTest(wt.worktreePath, { commandId: "node-test" });
      expect(baseRed.passed).toBe(false);
      expect(baseRed.exitCode).toBe(1);

      // 2. Apply first approved edit (fix add.mjs only) & INJECT interruption after real red test!
      const addSha = getWorktreeDiff(wt).changedFiles.length === 0 ? null : null;
      void addSha;
      const ctxAdd = fs.readFileSync(path.join(wt.worktreePath, "add.mjs"), "utf8");
      const crypto = await import("node:crypto");
      const expectedSha = crypto.createHash("sha256").update(ctxAdd, "utf8").digest("hex");

      const interrupted = await orch.applyAndRepairWorkspace(store, {
        runId: "rec-run-1",
        rootDir: repo,
        worktreeId: wt.id,
        goal: "Fix add.mjs and mul.mjs so both node --test tests pass.",
        edits: [{ relPath: "add.mjs", expectedSha256: expectedSha, newContent: "export function add(a, b) { return a + b; }\n" }],
        humanApproved: true,
        commandId: "node-test",
        simulateInterruptAfterFirstEdit: true,
        teamConfig: cfg,
      });
      expect(interrupted.status).toBe("interrupted_recoverable");
      expect(interrupted.appliedFiles).toEqual(["add.mjs"]);
      expect(interrupted.testResults[0]?.exitCode).toBe(1);
      expect(interrupted.recoveryCheckpoint?.worktreeId).toBe(wt.id);
      expect(interrupted.recoveryCheckpoint?.remainingGoal).toMatch(/mul\.mjs/);
      expect(interrupted.recoveryCheckpoint?.approvedChanges[0]?.relPath).toBe("add.mjs");

      // 3. Late output from fenced old writer MUST be rejected & logged!
      const oldSessionId = interrupted.recoveryCheckpoint!.previousSessionId;
      const accepted = sup.appendOutput(store, oldSessionId, "LATE STALE CHUNK SHOULD DROP");
      expect(accepted).toBe(false);
      expect(
        store.listTaskMemory(wt.taskId).some((m) => String(m.contentJson).includes("late_output_rejected")),
      ).toBe(true);

      // 4. Regression: human edits worktree file after interruption -> detected on recovery!
      fs.writeFileSync(path.join(wt.worktreePath, "HUMAN_NOTE.txt"), "edited by human during takeover\n", "utf8");

      // 5. Recover with replacement -> resolves worktree server-side, sees human edit, stops at awaiting_patch_approval!
      const rec = await orch.recoverInterruptedTask(store, {
        runId: "rec-run-1",
        worktreeId: wt.id,
        crashedSessionId: oldSessionId,
        allowSameModelFallback: true,
        teamConfig: cfg,
      });
      expect(rec.status).toBe("awaiting_patch_approval");
      expect(rec.humanEditsDetected).toBe(true);
      expect(rec.recoveryLabel).toBe("injected_fault_same_model");
      expect(seenPrompt).toContain("Human edited files in the worktree");
      // mul.mjs MUST NOT be modified on disk before explicit human approval!
      expect(fs.readFileSync(path.join(wt.worktreePath, "mul.mjs"), "utf8")).toContain("return 0;");

      // 6. Approve replacement edit -> real node --test passes (GREEN)!
      const green = await orch.applyAndRepairWorkspace(store, {
        runId: "rec-run-1",
        rootDir: repo,
        worktreeId: wt.id,
        goal: "Finish mul.mjs",
        edits: rec.proposedEdits,
        humanApproved: true,
        commandId: "node-test",
        teamConfig: cfg,
      });
      expect(green.status).toBe("passed");
      expect(green.testResults[0]?.exitCode).toBe(0);
      expect(green.mainTouched).toBe(false);

      // 7. Human note preserved, add.mjs preserved, main repo completely untouched & dirty sentinel intact!
      expect(fs.readFileSync(path.join(wt.worktreePath, "HUMAN_NOTE.txt"), "utf8")).toContain("edited by human");
      expect(fs.readFileSync(path.join(wt.worktreePath, "add.mjs"), "utf8")).toContain("a + b");
      expect(fs.readFileSync(path.join(repo, "add.mjs"), "utf8")).toContain("return a;");
      expect(fs.readFileSync(path.join(repo, "mul.mjs"), "utf8")).toContain("return 0;");
      expect(fs.readFileSync(path.join(repo, "SENTINEL.txt"), "utf8")).toBe("DIRTY-MAIN-SENTINEL\n");
    } finally {
      store.close();
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  it("blocks automatic continuation after explicit user stop and pauses when no eligible route exists", async () => {
    const repo = makeBrokenTwoFileRepo();
    const wtRoot = path.join(path.dirname(repo), `${path.basename(repo)}.relay-worktrees`);
    const store = new RelayStore(":memory:");
    try {
      const wt = createIsolatedWorktree(repo, "int-stop-1", "builder-1");
      store.saveWorktree(wt);

      const orch = new TeamOrchestrator({ fetchFn: async () => { throw new Error("Must not call LLM"); } });
      const sup = orch.getSupervisor();
      sup.startWriterSession(store, {
        sessionId: "sess-stop-1",
        taskId: wt.taskId,
        projectRoot: repo,
        role: "builder",
        provider: "ollama",
        modelId: "qwen3.5:4b",
        worktree: wt,
      });

      // Explicit user stop MUST block automatic recovery!
      sup.stopSession(store, "sess-stop-1", "User clicked Stop");
      const blockedStop = await orch.recoverInterruptedTask(store, {
        runId: "stop-run-1",
        worktreeId: wt.id,
        crashedSessionId: "sess-stop-1",
      });
      expect(blockedStop.status).toBe("paused_user_control");
      expect(blockedStop.checkpoint.explicitUserStop).toBe(true);

      // No eligible route -> visibly paused!
      const wt2 = createIsolatedWorktree(repo, "int-noroute-1", "builder-1");
      store.saveWorktree(wt2);
      sup.startWriterSession(store, {
        sessionId: "sess-noroute-1",
        taskId: wt2.taskId,
        projectRoot: repo,
        role: "builder",
        provider: "ollama",
        modelId: "qwen3.5:4b",
        worktree: wt2,
      });
      const noRoute = await orch.recoverInterruptedTask(store, {
        runId: "noroute-run-1",
        worktreeId: wt2.id,
        crashedSessionId: "sess-noroute-1",
        allowSameModelFallback: false,
        candidates: [
          { provider: "ollama", modelId: "qwen3.5:4b", roleFit: ["builder"], capabilityScore: 70, health: "ready", costTier: "zero_cost", userPriority: 1, autonomous: true },
        ],
      });
      expect(noRoute.status).toBe("paused_no_eligible_route");
    } finally {
      store.close();
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  it("emits interrupted_recoverable on real timeout/disconnect WITHOUT simulation flag, checks real health, and recovers cleanly", async () => {
    const repo = makeBrokenTwoFileRepo();
    const wtRoot = path.join(path.dirname(repo), `${path.basename(repo)}.relay-worktrees`);
    const store = new RelayStore(":memory:");
    let mode: "disconnect" | "offline" | "online" = "disconnect";

    const mockFetch = async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith("/api/tags")) {
        if (mode === "offline") throw new Error("fetch failed: ECONNREFUSED");
        return new Response(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] }), { status: 200 });
      }
      if (mode === "disconnect") {
        throw new Error("fetch failed: ECONNRESET");
      }
      return new Response(
        JSON.stringify({
          message: {
            content: "```js path=mul.mjs\nexport function mul(a, b) { return a * b; }\n```",
          },
        }),
        { status: 200 },
      );
    };

    try {
      const wt = createIsolatedWorktree(repo, "real-disc-1", "builder-1");
      store.saveWorktree(wt);
      const cfg = buildDefaultTeamConfig();
      cfg.builder.fallbacks = [];
      cfg.reviewer.primary = { provider: "ollama", modelId: "qwen3.5:4b" };
      cfg.reviewer.fallbacks = [];

      const orch = new TeamOrchestrator({ fetchFn: mockFetch, loaderOptions: { env: {}, allowDotEnv: false } });
      const crypto = await import("node:crypto");
      const addSha = crypto.createHash("sha256").update(fs.readFileSync(path.join(wt.worktreePath, "add.mjs"), "utf8"), "utf8").digest("hex");

      // 1. Normal path (NO simulateInterruptAfterFirstEdit flag!): builder disconnects after partial approved edit!
      const interrupted = await orch.applyAndRepairWorkspace(store, {
        runId: "real-disc-run-1",
        rootDir: repo,
        worktreeId: wt.id,
        goal: "Fix add.mjs and mul.mjs so both node --test tests pass.",
        edits: [{ relPath: "add.mjs", expectedSha256: addSha, newContent: "export function add(a, b) { return a + b; }\n" }],
        humanApproved: true,
        commandId: "node-test",
        maxRepairRounds: 2,
        teamConfig: cfg,
      });
      expect(interrupted.status).toBe("interrupted_recoverable");
      expect(interrupted.recoveryCheckpoint?.faultInjection).toBe(false);
      expect(interrupted.recoveryCheckpoint?.faultKind).toBe("process_crash");
      expect(interrupted.appliedFiles).toEqual(["add.mjs"]);
      expect(interrupted.testResults[0]?.exitCode).toBe(1);

      // 2. While Ollama is offline, recoverInterruptedTask must NOT assume health: "ready"!
      mode = "offline";
      const pausedOffline = await orch.recoverInterruptedTask(store, {
        runId: "real-disc-run-1",
        worktreeId: wt.id,
        allowSameModelFallback: true,
        teamConfig: cfg,
      });
      expect(pausedOffline.status).toBe("paused_no_eligible_route");

      // 3. Once Ollama is verified online via /api/tags, recovery dispatches & stops for approval!
      mode = "online";
      const rec = await orch.recoverInterruptedTask(store, {
        runId: "real-disc-run-1",
        worktreeId: wt.id,
        allowSameModelFallback: true,
        teamConfig: cfg,
        maxRetries: 3,
      });
      expect(rec.status).toBe("awaiting_patch_approval");
      expect(rec.proposedEdits.map((e) => e.relPath)).toEqual(["mul.mjs"]);
      expect(fs.readFileSync(path.join(wt.worktreePath, "mul.mjs"), "utf8")).toContain("return 0;");

      // 4. Approve replacement edit -> real node --test GREEN, main untouched!
      const green = await orch.applyAndRepairWorkspace(store, {
        runId: "real-disc-run-1",
        rootDir: repo,
        worktreeId: wt.id,
        goal: "Finish mul.mjs",
        edits: rec.proposedEdits,
        humanApproved: true,
        commandId: "node-test",
        teamConfig: cfg,
      });
      expect(green.status).toBe("passed");
      expect(green.testResults[0]?.exitCode).toBe(0);
      expect(fs.readFileSync(path.join(repo, "add.mjs"), "utf8")).toContain("return a;");
      expect(fs.readFileSync(path.join(repo, "mul.mjs"), "utf8")).toContain("return 0;");
    } finally {
      store.close();
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  it("auto-dispatches ONE verified local Ollama replacement proposal on real interruption without clicking Recover, never auto-applies, and deduplicates", async () => {
    const repo = makeBrokenTwoFileRepo();
    const wtRoot = path.join(path.dirname(repo), `${path.basename(repo)}.relay-worktrees`);
    const store = new RelayStore(":memory:");
    let remoteCalls = 0;
    let ollamaTagsCalls = 0;
    let ollamaChatCalls = 0;

    const mockFetch = async (url: string | URL) => {
      const u = String(url);
      if (u.startsWith("http://127.0.0.1:19998/")) {
        remoteCalls += 1;
        throw new Error("fetch failed: ECONNRESET");
      }
      if (u.endsWith("/api/tags")) {
        ollamaTagsCalls += 1;
        return new Response(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] }), { status: 200 });
      }
      if (u.endsWith("/api/chat")) {
        ollamaChatCalls += 1;
        return new Response(
          JSON.stringify({
            message: {
              content: "```js path=mul.mjs\nexport function mul(a, b) { return a * b; }\n```",
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch URL in test: ${u}`);
    };

    try {
      const wt = createIsolatedWorktree(repo, "auto-rec-1", "builder-1");
      store.saveWorktree(wt);

      const cfg = buildDefaultTeamConfig();
      cfg.customEndpoint = {
        baseUrl: "http://127.0.0.1:19998/v1",
        modelId: "remote-32b",
        label: "Mock Remote 32B",
      };
      cfg.builder.primary = { provider: "custom-openai", modelId: "remote-32b" };
      cfg.builder.fallbacks = [];
      cfg.reviewer.primary = { provider: "ollama", modelId: "qwen3.5:4b" };
      cfg.reviewer.fallbacks = [];

      const orch = new TeamOrchestrator({ fetchFn: mockFetch, loaderOptions: { env: {}, allowDotEnv: false } });
      const crypto = await import("node:crypto");
      const addSha = crypto.createHash("sha256").update(fs.readFileSync(path.join(wt.worktreePath, "add.mjs"), "utf8"), "utf8").digest("hex");

      // 1. Normal call (NO simulateInterruptAfterFirstEdit, NO manual team.recover!):
      // remote builder disconnects -> Relay auto-dispatches 1 verified Ollama proposal and stops for approval!
      const autoRes = await orch.applyAndRepairWorkspace(store, {
        runId: "auto-rec-run-1",
        rootDir: repo,
        worktreeId: wt.id,
        goal: "Fix add.mjs and mul.mjs so both node --test tests pass.",
        edits: [{ relPath: "add.mjs", expectedSha256: addSha, newContent: "export function add(a, b) { return a + b; }\n" }],
        humanApproved: true,
        commandId: "node-test",
        maxRepairRounds: 2,
        teamConfig: cfg,
      });
      expect(autoRes.status).toBe("awaiting_patch_approval");
      expect(autoRes.autoRecoveryAttempted).toBe(true);
      expect(autoRes.autoRecoveryStatus).toBe("awaiting_patch_approval");
      expect(autoRes.replacementProvider).toBe("ollama");
      expect(autoRes.replacementModelId).toBe("qwen3.5:4b");
      expect(autoRes.recoveryCheckpoint?.faultInjection).toBe(false);
      expect(autoRes.recoveryCheckpoint?.faultKind).toBe("process_crash");
      expect(autoRes.proposedEdits?.map((e) => e.relPath)).toEqual(["mul.mjs"]);
      expect(autoRes.patchPreview).toBeTruthy();
      expect(remoteCalls).toBe(1);
      expect(ollamaTagsCalls).toBeGreaterThanOrEqual(1);
      expect(ollamaChatCalls).toBe(1);
      // MUST NOT auto-apply mul.mjs before human approval!
      expect(fs.readFileSync(path.join(wt.worktreePath, "mul.mjs"), "utf8")).toContain("return 0;");
      expect(fs.readFileSync(path.join(wt.worktreePath, "add.mjs"), "utf8")).toContain("a + b");

      // 2. Duplicate guard: calling again with same (runId, worktreeId) MUST NOT re-dispatch auto-recovery!
      const addSha2 = crypto.createHash("sha256").update(fs.readFileSync(path.join(wt.worktreePath, "add.mjs"), "utf8"), "utf8").digest("hex");
      const dupRes = await orch.applyAndRepairWorkspace(store, {
        runId: "auto-rec-run-1",
        rootDir: repo,
        worktreeId: wt.id,
        goal: "Fix add.mjs and mul.mjs so both node --test tests pass.",
        edits: [{ relPath: "add.mjs", expectedSha256: addSha2, newContent: "export function add(a, b) { return a + b; }\n" }],
        humanApproved: true,
        commandId: "node-test",
        maxRepairRounds: 2,
        teamConfig: cfg,
      });
      expect(dupRes.status).toBe("interrupted_recoverable");
      expect(dupRes.autoRecoveryAttempted).toBe(false);
      expect(dupRes.autoRecoveryStatus).toBe("skipped_duplicate");
      expect(ollamaChatCalls).toBe(1); // Strictly NO duplicate Ollama dispatch!

      // 3. Explicit human approval applies mul.mjs -> real node --test GREEN, main untouched!
      const green = await orch.applyAndRepairWorkspace(store, {
        runId: "auto-rec-run-1",
        rootDir: repo,
        worktreeId: wt.id,
        goal: "Finish mul.mjs",
        edits: autoRes.proposedEdits!,
        humanApproved: true,
        commandId: "node-test",
        teamConfig: cfg,
      });
      expect(green.status).toBe("passed");
      expect(green.testResults[0]?.exitCode).toBe(0);
      expect(green.mainTouched).toBe(false);
      expect(fs.readFileSync(path.join(repo, "add.mjs"), "utf8")).toContain("return a;");
      expect(fs.readFileSync(path.join(repo, "mul.mjs"), "utf8")).toContain("return 0;");
      expect(fs.readFileSync(path.join(repo, "SENTINEL.txt"), "utf8")).toBe("DIRTY-MAIN-SENTINEL\n");
    } finally {
      store.close();
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);

  it("never loops the same failed Ollama route and respects explicit user stop/pause/takeover during auto-recovery", async () => {
    const repo = makeBrokenTwoFileRepo();
    const wtRoot = path.join(path.dirname(repo), `${path.basename(repo)}.relay-worktrees`);
    const store = new RelayStore(":memory:");
    let ollamaChatCalls = 0;
    let remoteCalls = 0;

    const mockFetch = async (url: string | URL) => {
      const u = String(url);
      if (u.startsWith("http://127.0.0.1:19998/")) {
        remoteCalls += 1;
        throw new Error("fetch failed: ECONNRESET");
      }
      if (u.endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] }), { status: 200 });
      }
      if (u.endsWith("/api/chat")) {
        ollamaChatCalls += 1;
        throw new Error("fetch failed: ECONNRESET");
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    try {
      const crypto = await import("node:crypto");

      // Case A: Ollama itself fails -> NO retry loop onto Ollama!
      const wtA = createIsolatedWorktree(repo, "auto-noloop-1", "builder-1");
      store.saveWorktree(wtA);
      const cfgA = buildDefaultTeamConfig();
      cfgA.builder.primary = { provider: "ollama", modelId: "qwen3.5:4b" };
      cfgA.builder.fallbacks = [];
      const orch = new TeamOrchestrator({ fetchFn: mockFetch, loaderOptions: { env: {}, allowDotEnv: false } });
      const addShaA = crypto.createHash("sha256").update(fs.readFileSync(path.join(wtA.worktreePath, "add.mjs"), "utf8"), "utf8").digest("hex");

      const noLoop = await orch.applyAndRepairWorkspace(store, {
        runId: "auto-noloop-run-1",
        rootDir: repo,
        worktreeId: wtA.id,
        goal: "Fix add.mjs and mul.mjs.",
        edits: [{ relPath: "add.mjs", expectedSha256: addShaA, newContent: "export function add(a, b) { return a + b; }\n" }],
        humanApproved: true,
        commandId: "node-test",
        maxRepairRounds: 2,
        teamConfig: cfgA,
      });
      expect(noLoop.status).toBe("interrupted_recoverable");
      expect(noLoop.autoRecoveryStatus).toBe("paused_no_eligible_route");
      expect(ollamaChatCalls).toBe(1); // Strictly single failed call, no auto-recovery loop!

      // Case B: Explicit user stop before repair -> zero LLM calls, no auto-recovery!
      const wtB = createIsolatedWorktree(repo, "auto-stop-1", "builder-1");
      store.saveWorktree(wtB);
      const sup = orch.getSupervisor();
      const stoppedRunId = "auto-stop-run-1";
      sup.startWriterSession(store, {
        sessionId: `sess-${stoppedRunId}-builder`,
        taskId: wtB.taskId,
        projectRoot: repo,
        role: "builder",
        provider: "custom-openai",
        modelId: "remote-32b",
        worktree: wtB,
      });
      sup.stopSession(store, `sess-${stoppedRunId}-builder`, "User clicked Stop");

      const cfgB = buildDefaultTeamConfig();
      cfgB.customEndpoint = { baseUrl: "http://127.0.0.1:19998/v1", modelId: "remote-32b", label: "Mock Remote" };
      cfgB.builder.primary = { provider: "custom-openai", modelId: "remote-32b" };
      cfgB.builder.fallbacks = [];
      const addShaB = crypto.createHash("sha256").update(fs.readFileSync(path.join(wtB.worktreePath, "add.mjs"), "utf8"), "utf8").digest("hex");

      const stoppedRes = await orch.applyAndRepairWorkspace(store, {
        runId: stoppedRunId,
        rootDir: repo,
        worktreeId: wtB.id,
        goal: "Fix add.mjs and mul.mjs.",
        edits: [{ relPath: "add.mjs", expectedSha256: addShaB, newContent: "export function add(a, b) { return a + b; }\n" }],
        humanApproved: true,
        commandId: "node-test",
        maxRepairRounds: 2,
        teamConfig: cfgB,
      });
      expect(stoppedRes.status).toBe("interrupted_recoverable");
      expect(stoppedRes.autoRecoveryAttempted).toBe(false);
      expect(stoppedRes.autoRecoveryStatus).toBe("paused_user_control");
      expect(stoppedRes.recoveryCheckpoint?.explicitUserStop).toBe(true);
      expect(store.getManagedSession(`sess-${stoppedRunId}-builder`)?.status).toBe("stopped");
      expect(remoteCalls).toBe(0);
      expect(ollamaChatCalls).toBe(1); // Unchanged from Case A!
      expect(fs.readFileSync(path.join(wtB.worktreePath, "mul.mjs"), "utf8")).toContain("return 0;");
    } finally {
      store.close();
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 15_000);
});
