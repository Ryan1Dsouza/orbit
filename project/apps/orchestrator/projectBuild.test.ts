import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { probeAntigravityAcp } from "./acpAdapter.js";
import { buildIdeAgentCatalog } from "./ideAgents.js";
import { createMcpHandler } from "./mcpServer.js";
import { RelayStore } from "./store.js";
import { buildDefaultTeamConfig, TeamOrchestrator } from "./teamEngine.js";
import { rollbackPatch } from "./workspace.js";

describe("Product revision: project-scoped build, supervisor, IDE agents & Claude MCP", () => {
  it("builds a new project from an EMPTY folder: diff preview -> approval -> failing real test -> bounded repair -> green -> rollback & scoped history", async () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-empty-proj-"));
    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-other-proj-"));
    const store = new RelayStore(":memory:");
    let builderCall = 0;

    const mockFetch = async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] }), { status: 200 });
      }
      // Brain / Builder on Ollama
      if (u.includes("127.0.0.1:11434")) {
        builderCall += 1;
        // Call 1: Brain plan
        if (builderCall === 1) {
          return new Response(
            JSON.stringify({
              message: {
                content:
                  "- Create `discount.mjs` exporting `finalTotalCents(totalCents, discountCents)`.\n- Create `discount.test.mjs` using `node:test`.",
              },
            }),
            { status: 200 },
          );
        }
        // Call 2: Initial Builder produces an intentional bug so REAL node --test FAILS first!
        if (builderCall === 2) {
          return new Response(
            JSON.stringify({
              message: {
                content: `\`\`\`js path=discount.mjs
export function finalTotalCents(totalCents, discountCents) {
  return totalCents;
}
\`\`\`
\`\`\`js path=discount.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { finalTotalCents } from "./discount.mjs";

test("subtracts integer discount", () => {
  assert.equal(finalTotalCents(6000, 1500), 4500);
  assert.equal(finalTotalCents(5000, 5000), 0);
});
\`\`\``,
              },
            }),
            { status: 200 },
          );
        }
        // Call 3: Bounded repair reads REAL stderr/stdout and fixes the bug!
        return new Response(
          JSON.stringify({
            message: {
              content: `\`\`\`js path=discount.mjs
export function finalTotalCents(totalCents, discountCents) {
  return totalCents - discountCents;
}
\`\`\``,
            },
          }),
          { status: 200 },
        );
      }
      // Reviewer on Groq
      if (u.includes("api.groq.com")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "VERDICT: APPROVED\n- Files stay inside workspace; real test must confirm.",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    try {
      const cfg = buildDefaultTeamConfig();
      const orch = new TeamOrchestrator({
        fetchFn: mockFetch,
        loaderOptions: {
          env: { GROQ_API_KEY: "fake-groq-1234567890", GEMINI_API_KEY: "fake-gem-1234567890" },
          allowDotEnv: false,
        },
      });

      // 1. Run team on EMPTY folder -> stops at awaiting_patch_approval (ZERO disk writes yet!)
      const proposed = await orch.runTeam(store, {
        runId: "proj-build-1",
        projectRoot: emptyDir,
        goal: "Build discount.mjs and discount.test.mjs",
        teamConfig: cfg,
      });
      expect(proposed.status).toBe("awaiting_patch_approval");
      expect(proposed.patchPreview?.files.length).toBe(2);
      expect(fs.readdirSync(emptyDir).length).toBe(0);

      // 2. Simulated crash recovery checkpoint writes zero files and labels clearly
      builderCall = 0;
      const crash = await orch.runTeam(store, {
        runId: "proj-crash-1",
        projectRoot: emptyDir,
        goal: "Build discount.mjs and discount.test.mjs",
        teamConfig: cfg,
        simulateCrashBeforeApply: true,
      });
      expect(crash.status).toBe("paused_crash_recovery");
      expect(crash.summary).toMatch(/SIMULATED CRASH RECOVERY/);
      expect(fs.readdirSync(emptyDir).length).toBe(0);

      // 3. Approve & Apply -> REAL node --test fails (R0) -> Bounded repair -> REAL node --test passes (R1)!
      const repaired = await orch.applyAndRepairWorkspace(store, {
        runId: "proj-build-1",
        rootDir: emptyDir,
        goal: "Build discount.mjs and discount.test.mjs",
        edits: proposed.proposedEdits!,
        humanApproved: true,
        commandId: "node-test",
        maxRepairRounds: 2,
        teamConfig: cfg,
      });
      expect(repaired.status).toBe("passed");
      expect(repaired.repairRounds).toBe(1);
      expect(repaired.testResults.length).toBe(2);
      expect(repaired.testResults[0]?.passed).toBe(false);
      expect(repaired.testResults[0]?.exitCode).toBe(1);
      expect(repaired.testResults[1]?.passed).toBe(true);
      expect(repaired.testResults[1]?.exitCode).toBe(0);

      // 4. Scoped project history contains ONLY this project's runs!
      store.upsertProject(otherDir, "other");
      store.saveWorkflow({
        id: "other-run-1",
        title: "Unrelated project run",
        projectRoot: otherDir,
        inputJson: "{}",
        graphJson: "{}",
        status: "completed",
      });
      const scoped = store.listWorkflows(20, emptyDir);
      expect(scoped.map((w) => w.id)).toContain("proj-build-1");
      expect(scoped.map((w) => w.id)).not.toContain("other-run-1");

      // 5. Rollback restores clean empty state of first patch
      const rb = rollbackPatch(repaired.rollbackSnapshots[0]!);
      expect(rb.removed.sort()).toEqual(["discount.mjs", "discount.test.mjs"]);
      expect(fs.readdirSync(emptyDir).length).toBe(0);
    } finally {
      store.close();
      fs.rmSync(emptyDir, { recursive: true, force: true });
      fs.rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it("never silently falls back from an IDE-assisted Builder and survives Brain outage via host supervisor", async () => {
    const store = new RelayStore(":memory:");
    const orch = new TeamOrchestrator({
      fetchFn: async (url: string | URL) => {
        const u = String(url);
        if (u.endsWith("/api/tags")) {
          return new Response(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] }), { status: 200 });
        }
        // Simulate Brain completely down on Groq/Gemini; only Builder/Reviewer respond on Ollama.
        if (u.includes("api.groq.com")) {
          return new Response("down", { status: 503 });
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
      },
      loaderOptions: { env: {}, allowDotEnv: false },
    });

    try {
      // 1. Selecting Antigravity Helium pauses honestly — NO silent fallback to local Qwen!
      const assisted = await orch.runTeam(store, {
        goal: "Build a feature",
        assistedBuilderLabel: "Antigravity IDE · Helium",
      });
      expect(assisted.status).toBe("awaiting_assisted_builder");
      expect(assisted.messages[0]?.content).toMatch(/without silently falling back/i);

      // 2. Even if Brain has zero working providers, deterministic host supervisor continues safely!
      const cfg = buildDefaultTeamConfig();
      cfg.manager = {
        primary: { provider: "groq", modelId: "openai/gpt-oss-120b" },
        fallbacks: [],
      };
      const survived = await orch.runTeam(store, {
        goal: "Fix freeShipping(totalCents, discountCents) so totalCents - discountCents >= 5000",
        teamConfig: cfg,
      });
      expect(survived.status).toBe("completed");
      expect(survived.supervisorNote).toMatch(/Brain (failed|unavailable)/i);
      expect(survived.verification?.passed).toBe(true);
    } finally {
      store.close();
    }
  });

  it("exposes Claude Desktop MCP reviewer with live observed heartbeat and honest IDE agent separation", async () => {
    const store = new RelayStore(":memory:");
    try {
      // Before any MCP client connects -> connectedRecently is FALSE (never fake green!)
      const before = buildIdeAgentCatalog({
        ollamaReady: true,
        ollamaModels: ["qwen3.5:4b"],
        mcpServerScript: "C:\\relay\\mcpServer.js",
        store,
      });
      expect(before.claudeDesktopMcp.connectedRecently).toBe(false);
      expect(before.claudeDesktopMcp.requiresClaudeCode).toBe(false);
      expect(before.claudeDesktopMcp.globalConfigModified).toBe(false);
      expect(before.claudeDesktopMcp.dispatchKind).toBe("client_initiated_mcp");

      const ag = before.ides.find((i) => i.ideId === "antigravity-ide")!;
      expect(ag.detectionDoesNotEqualModelAccess).toBe(true);
      const helium = ag.agents.find((a) => a.modelId === "helium")!;
      // Selectable only where the installed agy tool really offers background sessions.
      expect(helium.selectableForAutoRun).toBe(probeAntigravityAcp().supportsAcp);

      // Real MCP initialize call triggers observed heartbeat in SQLite!
      const mcp = createMcpHandler({ store });
      await mcp.handleRequest(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { clientInfo: { name: "Claude Desktop" } },
        }),
      );
      const after = buildIdeAgentCatalog({
        ollamaReady: true,
        ollamaModels: ["qwen3.5:4b"],
        mcpServerScript: "C:\\relay\\mcpServer.js",
        store,
      });
      expect(after.claudeDesktopMcp.connectedRecently).toBe(true);
      expect(after.claudeDesktopMcp.lastClientName).toBe("Claude Desktop");
    } finally {
      store.close();
    }
  }, 15_000);
});
