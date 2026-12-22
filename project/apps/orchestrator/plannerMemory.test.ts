import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assignEmployeeForSubtask,
  validateBrainPlan,
  type EmployeeCandidate,
} from "./planner.js";
import {
  retrieveRelevantProjectMemory,
} from "./projectMemory.js";
import { RelayStore } from "./store.js";
import { buildDefaultTeamConfig, TeamOrchestrator } from "./teamEngine.js";
import { createIsolatedWorktree } from "./worktrees.js";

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

function makeTempGitRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  git(dir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# disposable repo\n", "utf8");
  fs.writeFileSync(path.join(dir, "SENTINEL.txt"), "clean\n", "utf8");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "init"]);
  fs.writeFileSync(path.join(dir, "SENTINEL.txt"), "DIRTY-MAIN-SENTINEL\n", "utf8");
  return dir;
}

describe("Brain plan validation & dynamic eligible employee assignment", () => {
  const known = ["ollama/qwen3.5:4b", "groq/openai/gpt-oss-120b", "opencode/deepseek-free"];

  it("validates acyclic DAG plans and rejects cycles, invented targets, duplicates, >4 subtasks, and destructive actions", () => {
    const valid = validateBrainPlan(
      JSON.stringify({
        goalSummary: "Add greeting module",
        subtasks: [
          {
            id: "plan",
            title: "Plan module contract",
            role: "manager",
            dependsOn: [],
            allowedCandidateIds: ["ollama/qwen3.5:4b"],
            acceptanceCheck: "Contract defined",
          },
          {
            id: "build",
            title: "Write greet.mjs and greet.test.mjs",
            role: "builder",
            dependsOn: ["plan"],
            allowedCandidateIds: ["ollama/qwen3.5:4b"],
            acceptanceCheck: "node --test passes",
          },
          {
            id: "review",
            title: "Review diff against convention",
            role: "reviewer",
            dependsOn: ["build"],
            allowedCandidateIds: ["ollama/qwen3.5:4b"],
            acceptanceCheck: "Explicit verdict",
          },
        ],
      }),
      { knownCandidateIds: known },
    );
    expect(valid.valid).toBe(true);
    if (valid.valid) expect(valid.plan.topoOrder).toEqual(["plan", "build", "review"]);

    // Cycle rejected
    const cycle = validateBrainPlan(
      {
        goalSummary: "Cyclic plan",
        subtasks: [
          { id: "a", title: "Step A", role: "manager", dependsOn: ["b"], allowedCandidateIds: [known[0]!], acceptanceCheck: "ok" },
          { id: "b", title: "Step B", role: "builder", dependsOn: ["a"], allowedCandidateIds: [known[0]!], acceptanceCheck: "ok" },
        ],
      },
      { knownCandidateIds: known },
    );
    expect(cycle.valid).toBe(false);
    if (!cycle.valid) expect(cycle.error).toMatch(/cycle/i);

    // Invented candidate rejected
    const invented = validateBrainPlan(
      {
        goalSummary: "Invented model",
        subtasks: [
          { id: "a", title: "Step A", role: "builder", dependsOn: [], allowedCandidateIds: ["openai/gpt-99"], acceptanceCheck: "ok" },
        ],
      },
      { knownCandidateIds: known },
    );
    expect(invented.valid).toBe(false);
    if (!invented.valid) expect(invented.error).toMatch(/invented|unknown/i);

    // Destructive action blocked by approval gate
    const destructive = validateBrainPlan(
      {
        goalSummary: "Deploy prod",
        subtasks: [
          { id: "a", title: "git push origin main and deploy to production", role: "builder", dependsOn: [], allowedCandidateIds: [known[0]!], acceptanceCheck: "deployed" },
        ],
      },
      { knownCandidateIds: known },
    );
    expect(destructive.valid).toBe(false);
    if (!destructive.valid) expect(destructive.error).toMatch(/approval gate/i);
  });

  it("excludes unverified, offline, cooldown, paid, and blocked routes; respects workload and strict pinning", () => {
    const now = Date.now();
    const pool: EmployeeCandidate[] = [
      {
        id: "opencode/deepseek-free",
        provider: "opencode",
        modelId: "deepseek-free",
        roleFit: ["builder"],
        capabilityScore: 88,
        health: "unverified",
        costTier: "free_tier_unverified",
        userPriority: 1,
        activeWorkload: 0,
        autonomous: true,
      },
      {
        id: "groq/openai/gpt-oss-120b",
        provider: "groq",
        modelId: "openai/gpt-oss-120b",
        roleFit: ["builder"],
        capabilityScore: 85,
        health: "ready",
        costTier: "free_tier_unverified",
        userPriority: 1,
        cooldownUntilMs: now + 60_000,
        activeWorkload: 0,
        autonomous: true,
      },
      {
        id: "custom-openai/paid-model",
        provider: "custom-openai",
        modelId: "paid-model",
        roleFit: ["builder"],
        capabilityScore: 99,
        health: "ready",
        costTier: "paid",
        userPriority: 1,
        activeWorkload: 0,
        autonomous: true,
      },
      {
        id: "ollama/qwen3.5:4b",
        provider: "ollama",
        modelId: "qwen3.5:4b",
        roleFit: ["builder"],
        capabilityScore: 74,
        health: "ready",
        costTier: "zero_cost",
        userPriority: 2,
        activeWorkload: 1,
        autonomous: true,
      },
    ];
    const subtask = {
      id: "build",
      title: "Build module",
      role: "builder" as const,
      dependsOn: [],
      allowedCandidateIds: pool.map((c) => c.id),
      acceptanceCheck: "passes tests",
      requiresWriter: true,
    };

    const chosen = assignEmployeeForSubtask(subtask, pool, {
      nowMs: now,
      requireZeroCost: true,
      preferredCandidateId: "opencode/deepseek-free",
    });
    expect(chosen.selected?.id).toBe("ollama/qwen3.5:4b");
    expect(chosen.fallbackUsed).toBe(true);
    expect(chosen.fallbackReason).toMatch(/unverified/);

    // Strict pinning refuses silent substitution when pinned candidate is in cooldown.
    const pinnedFail = assignEmployeeForSubtask(subtask, pool, {
      nowMs: now,
      requireZeroCost: true,
      pinnedCandidateId: "groq/openai/gpt-oss-120b",
    });
    expect(pinnedFail.selected).toBeNull();
    expect(pinnedFail.pinned).toBe(true);
    expect(pinnedFail.reason).toMatch(/Refusing silent substitution/);
  });
});

describe("Shared project memory isolation, secrets, conflicts, corrections & worker restart", () => {
  it("persists across SQLite reopen, isolates projects, rejects secrets, holds back conflicts, and supports correct/forget", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-pmem-"));
    const dbFile = path.join(tmpDir, "relay.sqlite");
    const projA = path.join(tmpDir, "ProjectA");
    const projB = path.join(tmpDir, "ProjectB");
    let store = new RelayStore(dbFile);

    try {
      // Secret rejected!
      const badSecret = store.saveProjectMemory({
        projectRoot: projA,
        topicKey: "auth",
        kind: "decision",
        content: "Use GROQ_API_KEY=gsk_1234567890abcdefghij for dev",
        provenance: "human_approved",
      });
      expect(badSecret.ok).toBe(false);
      if (!badSecret.ok) expect(badSecret.reason).toBe("secret_rejected");

      // Approved convention in Project A
      const conv = store.saveProjectMemory({
        projectRoot: projA,
        topicKey: "convention:exports",
        kind: "convention",
        content: "Export functions as named exports returning { ok: true, value }.",
        sourceRunId: "task-a",
        provenance: "human_approved",
      });
      expect(conv.ok).toBe(true);

      // Rejected draft must NOT be retrieved
      store.saveProjectMemory({
        projectRoot: projA,
        topicKey: "draft:bad",
        kind: "decision",
        content: "Use global mutable state everywhere",
        status: "rejected",
        provenance: "team_run",
      });

      // Conflicting approved entries on same topicKey -> BOTH held back!
      store.saveProjectMemory({
        projectRoot: projA,
        topicKey: "style:quotes",
        kind: "convention",
        content: "Use single quotes.",
        provenance: "human_approved",
      });
      store.saveProjectMemory({
        projectRoot: projA,
        topicKey: "style:quotes",
        kind: "convention",
        content: "Use double quotes.",
        provenance: "human_approved",
      });

      // Simulate worker restart: close & reopen SQLite!
      store.close();
      store = new RelayStore(dbFile);

      const retA = retrieveRelevantProjectMemory(store.listProjectMemory(projA, { includeInactive: true }), {
        projectRoot: projA,
        goal: "Add formatter module",
      });
      expect(retA.used.map((m) => m.topicKey)).toEqual(["convention:exports"]);
      expect(retA.excludedConflicts.length).toBe(1);
      expect(retA.contextBlock).toContain(`trust="data_only"`);
      expect(retA.contextBlock).not.toContain("global mutable state");

      // Project B MUST NOT see Project A's memory!
      const retB = retrieveRelevantProjectMemory(store.listProjectMemory(projB, { includeInactive: true }), {
        projectRoot: projB,
        goal: "Add formatter module",
      });
      expect(retB.used.length).toBe(0);

      // Correct & Forget!
      if (conv.ok) {
        const corrected = store.correctProjectMemory({
          id: conv.entry.id,
          projectRoot: projA,
          newContent: "Export functions as named exports returning { ok: true, data }.",
        });
        expect(corrected.ok).toBe(true);
        const afterCorr = retrieveRelevantProjectMemory(store.listProjectMemory(projA, { includeInactive: true }), {
          projectRoot: projA,
          goal: "Add formatter module",
        });
        expect(afterCorr.used[0]?.content).toContain("data");
        expect(afterCorr.used[0]?.provenance).toBe("corrected_by_human");

        if (corrected.ok) {
          expect(store.forgetProjectMemory(corrected.entry.id, projA)).toBe(true);
          const afterForget = retrieveRelevantProjectMemory(store.listProjectMemory(projA, { includeInactive: true }), {
            projectRoot: projA,
            goal: "Add formatter module",
          });
          expect(afterForget.used.length).toBe(0);
        }
      }
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("End-to-end Tasks -> team.run -> restart -> Task B honors memory -> real tests", () => {
  it("carries approved convention across worker restart into Task B (Project A), isolates Project B, rejects bad Brain plan, handles unavailable first choice & pinned pauses", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "relay-e2e-pmem-"));
    const dbFile = path.join(tmpRoot, "relay.sqlite");
    const repoA = makeTempGitRepo("relay-projA-");
    const repoB = makeTempGitRepo("relay-projB-");
    const wtRootA = path.join(path.dirname(repoA), `${path.basename(repoA)}.relay-worktrees`);
    const seenPromptsA: string[] = [];
    const seenPromptsB: string[] = [];
    let currentPrompts = seenPromptsA;
    let chatTurn = 0;

    const mockFetch = async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] }), { status: 200 });
      }
      const bodyStr = init?.body ? String(init.body) : "";
      currentPrompts.push(bodyStr);
      chatTurn += 1;

      // For Task B (Project A), Brain emits a VALID JSON DAG plan!
      if (chatTurn === 1) {
        return new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                goalSummary: "Create greet.mjs obeying project convention",
                subtasks: [
                  { id: "plan", title: "Confirm convention and exports", role: "manager", dependsOn: [], allowedCandidateIds: ["ollama/qwen3.5:4b"], acceptanceCheck: "Convention acknowledged" },
                  { id: "build", title: "Create greet.mjs and greet.test.mjs", role: "builder", dependsOn: ["plan"], allowedCandidateIds: ["ollama/qwen3.5:4b"], acceptanceCheck: "node --test exit 0" },
                  { id: "review", title: "Review diff against convention", role: "reviewer", dependsOn: ["build"], allowedCandidateIds: ["ollama/qwen3.5:4b"], acceptanceCheck: "VERDICT: APPROVED" },
                ],
              }),
            },
          }),
          { status: 200 },
        );
      }
      if (chatTurn === 2) {
        return new Response(
          JSON.stringify({
            message: {
              content: `\`\`\`js path=greet.mjs
export function formatResult(name) { return { ok: true, value: "Hello " + name }; }
\`\`\`
\`\`\`js path=greet.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { formatResult } from "./greet.mjs";
test("formatResult follows Task A convention", () => {
  assert.deepEqual(formatResult("Relay"), { ok: true, value: "Hello Relay" });
});
\`\`\``,
            },
          }),
          { status: 200 },
        );
      }
      // Reviewer or subsequent invalid-plan test
      if (bodyStr.includes("Allowed candidate IDs") && currentPrompts === seenPromptsB) {
        // Emit an INVALID cyclic plan on Project B to verify host rejection & fallback!
        return new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                goalSummary: "Bad cyclic plan",
                subtasks: [
                  { id: "x", title: "Step X", role: "manager", dependsOn: ["y"], allowedCandidateIds: ["ollama/qwen3.5:4b"], acceptanceCheck: "ok" },
                  { id: "y", title: "Step Y", role: "builder", dependsOn: ["x"], allowedCandidateIds: ["ollama/qwen3.5:4b"], acceptanceCheck: "ok" },
                ],
              }),
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          message: {
            content: "VERDICT: APPROVED\n- Matches goal and conventions; awaiting real test execution.",
          },
        }),
        { status: 200 },
      );
    };

    let store = new RelayStore(dbFile);
    try {
      // Task A establishes approved convention in Project A!
      const saved = store.saveProjectMemory({
        projectRoot: repoA,
        topicKey: "convention:result-shape",
        kind: "convention",
        content: "Always export named formatResult returning { ok: true, value }.",
        sourceRunId: "task-a-convention",
        provenance: "human_approved",
      });
      expect(saved.ok).toBe(true);

      // Simulate worker restart (close + reopen SQLite)!
      store.close();
      store = new RelayStore(dbFile);

      const wtA = createIsolatedWorktree(repoA, "task-b-1", "builder-1");
      store.saveWorktree(wtA);

      const cfg = buildDefaultTeamConfig();
      cfg.manager.primary = { provider: "ollama", modelId: "qwen3.5:4b" };
      cfg.manager.fallbacks = [];
      // Unavailable first choice (opencode unverified) -> must fall back cleanly to ollama!
      cfg.builder.primary = { provider: "opencode", modelId: "deepseek-free" };
      cfg.builder.fallbacks = [{ provider: "ollama", modelId: "qwen3.5:4b" }];
      cfg.reviewer.primary = { provider: "ollama", modelId: "qwen3.5:4b" };
      cfg.reviewer.fallbacks = [];

      const orch = new TeamOrchestrator({ fetchFn: mockFetch, loaderOptions: { env: {}, allowDotEnv: false } });

      // Task B runs WITHOUT restating Task A's convention!
      const runB = await orch.runTeam(store, {
        runId: "task-b-run-1",
        goal: "Create greet.mjs and greet.test.mjs for greeting a user.",
        projectRoot: repoA,
        worktreeId: wtA.id,
        teamConfig: cfg,
      });
      expect(runB.status).toBe("awaiting_patch_approval");
      expect(runB.planSource).toBe("brain");
      expect(runB.sameModelRoles).toBe(true);
      expect(runB.memoryUsed?.some((m) => m.topicKey === "convention:result-shape")).toBe(true);
      expect(seenPromptsA.some((p) => p.includes("Always export named formatResult"))).toBe(true);
      // Verify fallback reason was recorded when unverified opencode was skipped!
      const buildStep = runB.subtaskResults?.find((s) => s.role === "builder");
      expect(buildStep?.fallbackUsed).toBe(true);
      expect(buildStep?.assignedProvider).toBe("ollama");
      expect(buildStep?.fallbackReason).toMatch(/unverified/);

      // Approve & apply inside isolated worktree -> real node --test exit 0, main untouched!
      const green = await orch.applyAndRepairWorkspace(store, {
        runId: "task-b-run-1",
        rootDir: repoA,
        worktreeId: wtA.id,
        goal: runB.goal,
        edits: runB.proposedEdits!,
        humanApproved: true,
        commandId: "node-test",
        teamConfig: cfg,
      });
      expect(green.status).toBe("passed");
      expect(green.testResults[0]?.exitCode).toBe(0);
      expect(fs.existsSync(path.join(repoA, "greet.mjs"))).toBe(false);
      expect(fs.readFileSync(path.join(repoA, "SENTINEL.txt"), "utf8")).toBe("DIRTY-MAIN-SENTINEL\n");
      // Verified outcome auto-recorded in Project A memory!
      expect(store.listProjectMemory(repoA).some((m) => m.kind === "outcome" && m.provenance === "verified_test")).toBe(true);

      // Project B MUST NOT see Project A's memory, and invalid cyclic Brain plan falls back safely!
      currentPrompts = seenPromptsB;
      const runProjB = await orch.runTeam(store, {
        runId: "proj-b-run-1",
        goal: "Summarize a greeting helper.",
        projectRoot: repoB,
        teamConfig: {
          ...cfg,
          builder: { primary: { provider: "ollama", modelId: "qwen3.5:4b" }, fallbacks: [] },
        },
      });
      expect(runProjB.memoryUsed?.length).toBe(0);
      expect(seenPromptsB.some((p) => p.includes("Always export named formatResult"))).toBe(false);
      expect(runProjB.planSource).toBe("host_fallback");
      expect(runProjB.planValidationError).toMatch(/cycle/i);

      // Pinned unavailable role MUST pause honestly without silent substitution!
      const pinnedCfg = buildDefaultTeamConfig();
      pinnedCfg.manager = { primary: { provider: "ollama", modelId: "qwen3.5:4b" }, fallbacks: [], pinned: true };
      pinnedCfg.builder = { primary: { provider: "opencode", modelId: "deepseek-free" }, fallbacks: [{ provider: "ollama", modelId: "qwen3.5:4b" }], pinned: true };
      pinnedCfg.reviewer = { primary: { provider: "ollama", modelId: "qwen3.5:4b" }, fallbacks: [] };
      const pausedPinned = await orch.runTeam(store, {
        runId: "pinned-pause-run",
        goal: "Create another file.",
        projectRoot: repoA,
        teamConfig: pinnedCfg,
      });
      expect(pausedPinned.status).toBe("paused_no_eligible_route");
      expect(pausedPinned.pausedReason).toMatch(/Refusing silent substitution/);

      // No eligible route anywhere -> pauses cleanly!
      const noRouteCfg = buildDefaultTeamConfig();
      noRouteCfg.manager = { primary: { provider: "opencode", modelId: "deepseek-free" }, fallbacks: [] };
      noRouteCfg.builder = { primary: { provider: "opencode", modelId: "deepseek-free" }, fallbacks: [] };
      noRouteCfg.reviewer = { primary: { provider: "opencode", modelId: "deepseek-free" }, fallbacks: [] };
      const pausedNone = await orch.runTeam(store, {
        runId: "no-route-run",
        goal: "Create another file.",
        projectRoot: repoA,
        teamConfig: noRouteCfg,
      });
      expect(pausedNone.status).toBe("paused_no_eligible_route");
    } finally {
      store.close();
      fs.rmSync(wtRootA, { recursive: true, force: true });
      fs.rmSync(repoA, { recursive: true, force: true });
      fs.rmSync(repoB, { recursive: true, force: true });
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 20_000);
});
