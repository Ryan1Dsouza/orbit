import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildAdapterMatrix } from "./adapters.js";
import type { OpenCodeRunner } from "./opencode.js";
import { RelayStore } from "./store.js";
import { buildDefaultTeamConfig, TeamOrchestrator } from "./teamEngine.js";
import { runApprovedProjectTest } from "./workspace.js";
import { applyApprovedWorktreeToMain, createIsolatedWorktree } from "./worktrees.js";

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
      GIT_AUTHOR_NAME: "Relay P0",
      GIT_AUTHOR_EMAIL: "relay-p0@example.local",
      GIT_COMMITTER_NAME: "Relay P0",
      GIT_COMMITTER_EMAIL: "relay-p0@example.local",
    },
  }).trim();
}

function makeGitFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-p0-git-"));
  git(dir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(dir, "calc.mjs"), "export function sub(a, b) { return a; }\n", "utf8");
  fs.writeFileSync(
    path.join(dir, "calc.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { sub } from "./calc.mjs";
test("subtracts cleanly", () => {
  assert.equal(sub(6000, 1500), 4500);
});
`,
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "SENTINEL.txt"), "clean\n", "utf8");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "init broken fixture"]);
  // Dirty sentinel in main that MUST stay untouched!
  fs.writeFileSync(path.join(dir, "SENTINEL.txt"), "DIRTY-USER-WORK\n", "utf8");
  return dir;
}

describe("P0 A — OpenCode in Team pipeline, dynamic freshness & cooldown", () => {
  it("reports dynamic unverified/cooldown/ready states instead of hardcoded blocked", () => {
    const store = new RelayStore(":memory:");
    try {
      const mUnv = buildAdapterMatrix({
        ollamaReady: true,
        opencodeVersion: "opencode v2.6.6",
        opencodeFreeCount: 9,
        opencodeRuntime: {
          state: "unverified",
          version: "opencode v2.6.6",
          lastCheckedAt: null,
          cooldownUntilMs: null,
          lastError: null,
          freeModelCount: 9,
          pricingVerified: false,
        },
        store,
      });
      const oc1 = mUnv.find((a) => a.id === "opencode")!;
      expect(oc1.status).toBe("unverified");
      expect(oc1.zeroCostVerified).toBe(false);

      const mCool = buildAdapterMatrix({
        ollamaReady: true,
        opencodeRuntime: {
          state: "cooldown",
          version: "opencode v2.6.6",
          lastCheckedAt: new Date().toISOString(),
          cooldownUntilMs: Date.now() + 600_000,
          lastError: "Free usage limit reached",
          freeModelCount: 9,
          pricingVerified: false,
        },
        store,
      });
      expect(mCool.find((a) => a.id === "opencode")?.status).toBe("cooldown");
    } finally {
      store.close();
    }
  });

  it("routes selected OpenCode role through OpenCodeRunner and preserves external_limit fallback attribution", async () => {
    const store = new RelayStore(":memory:");
    let ocCalls = 0;
    const fakeOkRunner = {
      runPrompt: async () => {
        ocCalls += 1;
        return {
          requestId: "r1",
          status: "completed" as const,
          agent: "opencode" as const,
          modelId: "opencode/deepseek-v4.1-flash-free",
          sessionId: "ses-oc-1",
          output: "VERDICT: APPROVED\n- Logic verified.",
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          durationMs: 12,
          exitCode: 0,
          error: null,
          errorCode: null,
          cost: 0,
          tokens: { input: 10, output: 8, reasoning: 0 },
          isolatedRun: true,
          toolsRestricted: true,
        };
      },
      cancel: () => false,
      getRuntimeStatus: () => ({
        state: "ready" as const,
        lastCheckedAt: new Date().toISOString(),
        cooldownUntilMs: null,
        lastError: null,
        freeModelCount: 1,
        pricingVerified: true,
      }),
    } as unknown as OpenCodeRunner;

    const fakeLimitRunner = {
      runPrompt: async () => ({
        requestId: "r2",
        status: "error" as const,
        agent: "opencode" as const,
        modelId: "opencode/deepseek-v4.1-flash-free",
        sessionId: null,
        output: "",
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        durationMs: 8,
        exitCode: 1,
        error: "[provider.free-limit] Free usage limit reached (retry after ~30 min)",
        errorCode: "quota_exhausted",
        cost: null,
        tokens: null,
        isolatedRun: true,
        toolsRestricted: true,
      }),
      cancel: () => false,
      getRuntimeStatus: () => ({
        state: "ready" as const,
        lastCheckedAt: new Date().toISOString(),
        cooldownUntilMs: null,
        lastError: null,
        freeModelCount: 1,
        pricingVerified: true,
      }),
    } as unknown as OpenCodeRunner;

    const localFetch = async (url: string | URL) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          message: {
            content:
              "VERDICT: APPROVED\n```js\nfunction freeShipping(totalCents, discountCents) { return totalCents - discountCents >= 5000; }\n```",
          },
        }),
        { status: 200 },
      );
    };

    try {
      const cfg = buildDefaultTeamConfig();
      cfg.reviewer = {
        primary: { provider: "opencode", modelId: "opencode/deepseek-v4.1-flash-free" },
        fallbacks: [{ provider: "ollama", modelId: "qwen3.5:4b" }],
      };

      const orchOk = new TeamOrchestrator({ fetchFn: localFetch, opencodeRunner: fakeOkRunner });
      const okRun = await orchOk.runTeam(store, {
        runId: "p0a-oc-ok",
        goal: "Fix freeShipping(totalCents, discountCents) so totalCents - discountCents >= 5000",
        teamConfig: cfg,
      });
      expect(ocCalls).toBe(1);
      expect(okRun.status).toBe("completed");
      expect(okRun.messages.some((m) => m.role === "reviewer" && m.provider === "opencode")).toBe(true);

      const orchLim = new TeamOrchestrator({ fetchFn: localFetch, opencodeRunner: fakeLimitRunner });
      const limRun = await orchLim.runTeam(store, {
        runId: "p0a-oc-limit",
        goal: "Fix freeShipping(totalCents, discountCents) so totalCents - discountCents >= 5000",
        teamConfig: cfg,
      });
      expect(limRun.status).toBe("completed");
      expect(limRun.pendingStatus).toBe("external_limit:opencode");
      expect(limRun.attributionLabel).toBe("external_limit");
      expect(limRun.failoverCount).toBe(1);
    } finally {
      store.close();
    }
  });
});

describe("P0 B & C — Worktree binding, main protection, red->green tests & memory", () => {
  it("refuses unknown/mismatched worktreeId, targets ONLY bound worktree, keeps main dirty sentinel untouched, and requires separate merge approval", async () => {
    const repo = makeGitFixture();
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "relay-p0-other-"));
    const wtRoot = path.join(path.dirname(repo), `${path.basename(repo)}.relay-worktrees`);
    const store = new RelayStore(":memory:");

    let step = 0;
    const mockFetch = async (url: string | URL) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] }), { status: 200 });
      }
      step += 1;
      if (step === 1) {
        return new Response(JSON.stringify({ message: { content: "- Fix calc.mjs and verify with node --test." } }), { status: 200 });
      }
      if (step === 2) {
        return new Response(
          JSON.stringify({
            message: {
              content: "```js path=calc.mjs\nexport function sub(a, b) { return a - b; }\n```",
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ message: { content: "VERDICT: APPROVED\n- Fix looks minimal." } }), { status: 200 });
    };

    try {
      const wt = createIsolatedWorktree(repo, "p0b-task", "builder-1");
      store.saveWorktree(wt);

      const cfg = buildDefaultTeamConfig();
      cfg.reviewer.primary = { provider: "ollama", modelId: "qwen3.5:4b" };
      cfg.reviewer.fallbacks = [];
      const orch = new TeamOrchestrator({ fetchFn: mockFetch });

      // 1. Unknown worktreeId rejected
      await expect(
        orch.runTeam(store, { goal: "Fix calc", projectRoot: repo, worktreeId: "wt-does-not-exist", teamConfig: cfg }),
      ).rejects.toThrow(/not found/i);

      // 2. Mismatched projectRoot rejected
      await expect(
        orch.runTeam(store, { goal: "Fix calc", projectRoot: other, worktreeId: wt.id, teamConfig: cfg }),
      ).rejects.toThrow(/belongs to/i);

      // 3. Baseline test in main is RED
      const red = await runApprovedProjectTest(wt.worktreePath, { commandId: "node-test" });
      expect(red.passed).toBe(false);
      expect(red.exitCode).toBe(1);

      // 4. team.run targets ONLY worktree
      const proposed = await orch.runTeam(store, {
        runId: "p0b-run-1",
        goal: "Fix calc.mjs so sub(a, b) subtracts b from a",
        projectRoot: repo,
        worktreeId: wt.id,
        teamConfig: cfg,
      });
      expect(proposed.status).toBe("awaiting_patch_approval");
      expect(proposed.worktreeId).toBe(wt.id);
      expect(proposed.mainTouched).toBe(false);
      // Main still buggy & sentinel still dirty!
      expect(fs.readFileSync(path.join(repo, "calc.mjs"), "utf8")).toContain("return a;");
      expect(fs.readFileSync(path.join(repo, "SENTINEL.txt"), "utf8")).toBe("DIRTY-USER-WORK\n");

      // 5. Approve patch inside worktree -> GREEN test in worktree -> main STILL untouched!
      const applied = await orch.applyAndRepairWorkspace(store, {
        runId: "p0b-run-1",
        rootDir: repo,
        worktreeId: wt.id,
        goal: proposed.goal,
        edits: proposed.proposedEdits!,
        humanApproved: true,
        commandId: "node-test",
        teamConfig: cfg,
      });
      expect(applied.status).toBe("passed");
      expect(applied.worktreeId).toBe(wt.id);
      expect(applied.mainTouched).toBe(false);
      expect(applied.testResults[0]?.exitCode).toBe(0);
      expect(fs.readFileSync(path.join(repo, "calc.mjs"), "utf8")).toContain("return a;");
      expect(fs.readFileSync(path.join(repo, "SENTINEL.txt"), "utf8")).toBe("DIRTY-USER-WORK\n");

      // 6. History scoped to original repo!
      expect(store.listWorkflows(20, repo).map((w) => w.id)).toContain("p0b-run-1");
      expect(store.listTaskMemory(wt.taskId).length).toBeGreaterThanOrEqual(2);

      // 7. Separate explicit merge approval updates main while preserving dirty SENTINEL.txt!
      const merged = applyApprovedWorktreeToMain(repo, wt.worktreePath, ["calc.mjs"], wt.baseHeadSha, {
        humanApproved: true,
      });
      expect(merged.status).toBe("applied");
      expect(fs.readFileSync(path.join(repo, "SENTINEL.txt"), "utf8")).toBe("DIRTY-USER-WORK\n");
      const mainGreen = await runApprovedProjectTest(repo, { commandId: "node-test" });
      expect(mainGreen.passed).toBe(true);
    } finally {
      store.close();
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(other, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("P0 D — Codex CLI gated cleanly inside role pipeline", () => {
  it("blocks Codex auto-run without spawning or reading credentials", async () => {
    const store = new RelayStore(":memory:");
    try {
      const cfg = buildDefaultTeamConfig();
      cfg.builder = { primary: { provider: "codex", modelId: "codex-exec" }, fallbacks: [] };
      const orch = new TeamOrchestrator({
        fetchFn: async () =>
          new Response(JSON.stringify({ message: { content: "- Plan ok." } }), { status: 200 }),
      });
      const res = await orch.runTeam(store, {
        runId: "p0d-codex-gate",
        goal: "Simple helper check",
        teamConfig: cfg,
      });
      expect(["failed", "paused_no_eligible_route"]).toContain(res.status);
      expect(res.messages.some((m) => /zero-cost.*unverified|health=blocked|no eligible/i.test(m.content))).toBe(true);
    } finally {
      store.close();
    }
  });
});
