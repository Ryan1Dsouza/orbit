import { describe, expect, it } from "vitest";
import { detectIdes } from "./ideDetector.js";
import { RelayStore } from "./store.js";
import {
  buildDefaultTeamConfig,
  TeamOrchestrator,
  type TeamEvent,
} from "./teamEngine.js";
import { verifyShippingResponse } from "./verifier.js";

describe("verifyShippingResponse (safe defensive guards)", () => {
  it("accepts pure Number.isInteger and typeof numeric early-return guards without eval", () => {
    const intGuard = verifyShippingResponse(`\`\`\`js
function freeShipping(totalCents, discountCents) {
  if (!Number.isInteger(totalCents) || !Number.isInteger(discountCents) || totalCents < 0 || discountCents < 0) {
    return false;
  }
  return totalCents - discountCents >= 5000;
}
\`\`\``);
    expect(intGuard.passed).toBe(true);
    expect(intGuard.executedArbitraryCode).toBe(false);

    const typeofGuard = verifyShippingResponse(`\`\`\`js
function freeShipping(totalCents, discountCents) {
  if (typeof totalCents !== 'number' || typeof discountCents !== 'number' || totalCents < 0 || discountCents < 0) return false;
  return totalCents - discountCents >= 5000;
}
\`\`\``);
    expect(typeofGuard.passed).toBe(true);
    expect(typeofGuard.executedArbitraryCode).toBe(false);

    const unsafeGuard = verifyShippingResponse(`\`\`\`js
function freeShipping(totalCents, discountCents) {
  if (process.exit(1)) { return false; }
  return totalCents - discountCents >= 5000;
}
\`\`\``);
    expect(unsafeGuard.passed).toBe(false);
    expect(unsafeGuard.executedArbitraryCode).toBe(false);
  });
});

describe("detectIdes (dynamic IDE detection)", () => {
  it("distinguishes running, installed, and missing IDEs", () => {
    const res = detectIdes({
      platform: "win32",
      env: {
        LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
        PROGRAMFILES: "C:\\Program Files",
      },
      listProcesses: () => ["explorer.exe", "Antigravity IDE.exe", "node.exe"],
      pathExists: (p) =>
        p.includes("Antigravity IDE") || p.includes("Microsoft VS Code"),
    });

    const byId = new Map(res.ides.map((i) => [i.id, i]));
    expect(byId.get("antigravity-ide")?.running).toBe(true);
    expect(byId.get("vscode")?.running).toBe(false);
    expect(byId.get("vscode")?.installed).toBe(true);
    expect(byId.get("cursor")?.installed).toBe(false);
    expect(res.runningCount).toBe(1);
    expect(res.installedCount).toBe(2);
    // Running IDE is sorted first.
    expect(res.ides[0]?.id).toBe("antigravity-ide");
  });
});

describe("TeamOrchestrator (unattended multi-role employee team)", () => {
  it("runs Manager -> Builder -> Reviewer -> Tester with automatic correction loop and failover", async () => {
    let builderCall = 0;
    const events: TeamEvent[] = [];

    const mockFetch = async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] }), { status: 200 });
      }
      // Manager / Reviewer on Gemini
      if (u.includes("generativelanguage.googleapis.com")) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text:
                        builderCall < 2
                          ? "VERDICT: CHANGES_REQUESTED\n- Missing discount subtraction."
                          : "VERDICT: APPROVED\n- Correctly computes totalCents - discountCents >= 5000.",
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      // Builder on Ollama
      if (u.includes("127.0.0.1:11434")) {
        builderCall += 1;
        return new Response(
          JSON.stringify({
            message: {
              content:
                builderCall === 1
                  ? "```js\nfunction freeShipping(totalCents, discountCents) { return totalCents >= 5000; }\n```\nAll tests pass!"
                  : "```js\nfunction freeShipping(totalCents, discountCents) { return totalCents - discountCents >= 5000; }\n```",
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const store = new RelayStore(":memory:");
    try {
      const orchestrator = new TeamOrchestrator({
        fetchFn: mockFetch,
        loaderOptions: {
          env: { GEMINI_API_KEY: "fake-gem-1234567890", GROQ_API_KEY: "fake-groq-1234567890" },
          allowDotEnv: false,
        },
        onTeamEvent: (ev) => events.push(ev),
      });

      const cfg = buildDefaultTeamConfig();
      cfg.manager.primary = { provider: "groq", modelId: "openai/gpt-oss-120b" };
      cfg.manager.fallbacks = [{ provider: "gemini", modelId: "gemini-3.5-flash-lite" }];
      cfg.reviewer.primary = { provider: "gemini", modelId: "gemini-3.5-flash-lite" };
      cfg.reviewer.fallbacks = [{ provider: "ollama", modelId: "qwen3.5:4b" }];

      const result = await orchestrator.runTeam(store, {
        runId: "team-qa-1",
        goal: "Fix freeShipping(totalCents, discountCents) so integer totalCents - discountCents >= 5000 qualifies.",
        teamConfig: cfg,
        simulateFailRole: "manager", // Proves automatic Manager failover Groq -> Gemini!
      });

      expect(result.status).toBe("completed");
      expect(result.roundsCompleted).toBe(2);
      expect(result.failoverCount).toBe(1);
      expect(result.verification?.passed).toBe(true);
      expect(result.messages.some((m) => m.status === "failover" && m.simulated)).toBe(true);
      expect(events.some((e) => e.type === "role_failover")).toBe(true);
      expect(store.listCheckpoints("team-qa-1").length).toBeGreaterThanOrEqual(6);
      expect(store.listEvidence("team-qa-1").length).toBe(2);
      expect(JSON.stringify(result)).not.toContain("fake-gem-1234567890");
    } finally {
      store.close();
    }
  });

  it("blocks risky deploy goals before calling any LLM and rejects OpenRouter custom endpoints", async () => {
    let called = false;
    const store = new RelayStore(":memory:");
    try {
      const orchestrator = new TeamOrchestrator({
        fetchFn: async () => {
          called = true;
          throw new Error("Should not be called");
        },
      });

      const blocked = await orchestrator.runTeam(store, {
        goal: "Build the helper and deploy to production immediately",
      });
      expect(blocked.status).toBe("blocked_approval_gate");
      expect(called).toBe(false);

      const cfg = buildDefaultTeamConfig();
      cfg.manager = {
        primary: { provider: "custom-openai", modelId: "qwen3-32b" },
        fallbacks: [],
      };
      cfg.customEndpoint = {
        baseUrl: "https://openrouter.ai/api/v1",
        modelId: "qwen3-32b",
        label: "Disallowed",
      };
      const rejected = await orchestrator.runTeam(store, {
        goal: "Plan a clean module",
        teamConfig: cfg,
      });
      expect(rejected.status).toBe("failed");
      expect(rejected.messages[0]?.content).toMatch(/OpenRouter/i);
    } finally {
      store.close();
    }
  });
});

it.each([
  ["Fix freeShipping", "VERDICT: CHANGES_REQUESTED"],
  ["Review a sample", "VERDICT: CHANGES_REQUESTED"],
  ["Review a sample", "No verdict yet"],
  ["Review a sample", "Do not return VERDICT: APPROVED"],
])("does not claim completion for %s with %s", async (goal, review) => {
  const db = new RelayStore(":memory:");
  const config = buildDefaultTeamConfig();
  const role = { primary: { provider: "ollama" as const, modelId: "qwen3.5:4b" }, fallbacks: [] };
  const responses = ["Plan", "function freeShipping(totalCents, discountCents) { return totalCents - discountCents >= 5000; }", review];
  const runner = new TeamOrchestrator({
    fetchFn: async (url: string | URL) => {
      if (String(url).endsWith("/api/tags")) {
        return Response.json({ models: [{ name: "qwen3.5:4b" }] });
      }
      return Response.json({ message: { content: responses.shift() } });
    },
  });
  try {
    const result = await runner.runTeam(db, {goal, teamConfig: {...config, manager: role, builder: role, reviewer: role, maxRounds:1}});
    if (goal.includes("freeShipping")) expect(result.verification?.passed).toBe(true);
    expect(result.status).toBe("failed");
    expect(result.messages.find(m => m.role === "reviewer")?.status).toBe("changes_requested");
    expect(result.finalOutput).toBeTruthy();
  } finally { db.close(); }
});

describe("RELAY-INTEGRATION-0845 — Groq distinctions, readiness matrix & cloud Brain fallback", () => {
  it("distinguishes Groq 401/403/429 and reasoning-length empty content, redacts custom API key, and falls back locally to Ollama", async () => {
    const { callSingleTarget } = await import("./teamEngine.js");
    const { buildAdapterMatrix } = await import("./adapters.js");

    // 401 vs 403 vs 429
    for (const [code, rx] of [
      [401, /auth invalid/i],
      [403, /access\/network forbidden/i],
      [429, /rate\/quota limit/i],
    ] as const) {
      await expect(
        callSingleTarget({
          target: { provider: "groq", modelId: "openai/gpt-oss-120b" },
          system: "sys",
          user: "hi",
          timeoutMs: 5_000,
          signal: new AbortController().signal,
          ollamaBaseUrl: "http://127.0.0.1:11434",
          loaderOptions: { allowDotEnv: false, env: { GROQ_API_KEY: "gsk_test_fake_1234567890" } },
          fetchFn: async () => new Response("nope", { status: code }),
        }),
      ).rejects.toThrow(rx);
    }

    // Reasoning exhausted max_tokens before emitting final content
    await expect(
      callSingleTarget({
        target: { provider: "groq", modelId: "openai/gpt-oss-120b" },
        system: "sys",
        user: "hi",
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        ollamaBaseUrl: "http://127.0.0.1:11434",
        loaderOptions: { allowDotEnv: false, env: { GROQ_API_KEY: "gsk_test_fake_1234567890" } },
        fetchFn: async () =>
          Response.json({
            choices: [{ finish_reason: "length", message: { content: "", reasoning: "thinking..." } }],
          }),
      }),
    ).rejects.toThrow(/exhausted max_tokens during reasoning/i);

    // Custom Brain endpoint blocks non-HTTPS non-loopback & redacts bearer key
    await expect(
      callSingleTarget({
        target: { provider: "custom-openai", modelId: "qwen3-32b" },
        system: "sys",
        user: "hi",
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        ollamaBaseUrl: "http://127.0.0.1:11434",
        customEndpoint: { baseUrl: "http://example.com/v1", modelId: "qwen3-32b", label: "Insecure" },
        loaderOptions: { allowDotEnv: false, env: { CUSTOM_OPENAI_API_KEY: "sk-custom-secret-999999" } },
        fetchFn: async () => Response.json({}),
      }),
    ).rejects.toThrow(/HTTPS/i);

    await expect(
      callSingleTarget({
        target: { provider: "custom-openai", modelId: "qwen3-32b" },
        system: "sys",
        user: "hi",
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        ollamaBaseUrl: "http://127.0.0.1:11434",
        customEndpoint: { baseUrl: "http://127.0.0.1:18888/v1", modelId: "qwen3-32b", label: "Local Fixture" },
        loaderOptions: { allowDotEnv: false, env: { CUSTOM_OPENAI_API_KEY: "sk-custom-secret-999999" } },
        fetchFn: async () => new Response("rejected sk-custom-secret-999999", { status: 401 }),
      }),
    ).rejects.toThrow(/\[REDACTED\]/);

    // Adapter matrix keeps Groq list 200 distinct from generation verification
    const matrix = buildAdapterMatrix({
      ollamaReady: true,
      groqListCheck: {
        ok: true,
        status: 200,
        modelCount: 11,
        hasTargetModel: true,
        checkedAt: "2026-12-22T03:17:00.000Z",
      },
    });
    const groqRow = matrix.find((a) => a.id === "groq")!;
    expect(groqRow.listAccessOk).toBe(true);
    expect(groqRow.generationVerified).toBe(false);
    expect(groqRow.status).toBe("unverified");
  });
});
