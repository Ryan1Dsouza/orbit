import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildSharedContextEnvelope,
  ingestAssistedResponse,
  RELAY_CONNECTORS,
} from "./connectors.js";
import { getScopedKeyStatus, loadScopedApiKey } from "./envLoader.js";
import { RelayStore } from "./store.js";
import { createWorkerHandler } from "./worker.js";
import {
  buildDefaultShippingDemoGraph,
  GEMINI_FLASH_ENDPOINT,
  generateWorkflowDraft,
  getCloudDraftAdapterSpecs,
  GROQ_CHAT_ENDPOINT,
} from "./workflowDraft.js";

describe("Scoped backend-only .env loader (no secret leaks)", () => {
  it("loads only the single allowlisted key and hides value in status checks", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "relay-env-test-"));
    const dotEnvPath = path.join(dir, ".env");
    const fakeGem = "fake-gemini-key-test-123456";
    const fakeGroq = "fake-groq-key-test-987654";
    writeFileSync(
      dotEnvPath,
      `# comment\nGEMINI_API_KEY="${fakeGem}"\nGROQ_API_KEY=${fakeGroq}\nUNRELATED_SECRET=nope-123456\n`,
      "utf8",
    );
    try {
      const opts = { env: {}, dotEnvPath };
      expect(loadScopedApiKey("GEMINI_API_KEY", opts)).toBe(fakeGem);
      expect(loadScopedApiKey("GROQ_API_KEY", opts)).toBe(fakeGroq);

      const status = getScopedKeyStatus("GEMINI_API_KEY", opts);
      expect(status).toEqual({
        keyName: "GEMINI_API_KEY",
        configured: true,
        source: "project_dotenv",
      });
      expect(JSON.stringify(status)).not.toContain(fakeGem);

      const specs = getCloudDraftAdapterSpecs(opts);
      expect(specs.every((s) => s.configured === true)).toBe(true);
      expect(JSON.stringify(specs)).not.toContain(fakeGem);
      expect(JSON.stringify(specs)).not.toContain(fakeGroq);
      expect(JSON.stringify(specs)).not.toContain("UNRELATED_SECRET");

      expect(() =>
        loadScopedApiKey("UNRELATED_SECRET" as "GEMINI_API_KEY", opts),
      ).toThrow(/Disallowed/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Gemini Flash & Groq GPT-OSS 120B adapters (offline mocked fetch)", () => {
  it("calls official Gemini endpoint with header auth, validates draft, and redacts errors", async () => {
    const fakeKey = "fake-gemini-header-secret-9999";
    let seenUrl = "";
    let seenHeader = "";

    const okRes = await generateWorkflowDraft({
      prompt: "Shipping failover workflow",
      provider: "gemini-flash",
      loaderOptions: { env: { GEMINI_API_KEY: fakeKey }, allowDotEnv: false },
      fetchFn: async (url, init) => {
        seenUrl = String(url);
        seenHeader = new Headers(init?.headers).get("x-goog-api-key") ?? "";
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: JSON.stringify(buildDefaultShippingDemoGraph()) },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(seenUrl).toBe(GEMINI_FLASH_ENDPOINT);
    expect(seenUrl).not.toContain(fakeKey);
    expect(seenHeader).toBe(fakeKey);
    expect(okRes.status).toBe("ready");
    expect(okRes.graph?.nodes.length).toBeGreaterThanOrEqual(2);

    const errRes = await generateWorkflowDraft({
      prompt: "Shipping failover workflow",
      provider: "gemini-flash",
      loaderOptions: { env: { GEMINI_API_KEY: fakeKey }, allowDotEnv: false },
      fetchFn: async () =>
        new Response(`Quota exceeded (429) for key ${fakeKey}`, { status: 429 }),
    });
    expect(errRes.status).toBe("unreachable");
    expect(errRes.message).toMatch(/429|quota/i);
    expect(JSON.stringify(errRes)).not.toContain(fakeKey);
  });

  it("calls official Groq endpoint with Bearer header, rejects invalid drafts, and redacts errors", async () => {
    const fakeKey = "fake-groq-bearer-secret-8888";
    let seenUrl = "";
    let seenAuth = "";

    const badDraftRes = await generateWorkflowDraft({
      prompt: "Shipping failover workflow",
      provider: "groq-gpt-oss",
      loaderOptions: { env: { GROQ_API_KEY: fakeKey }, allowDotEnv: false },
      fetchFn: async (url, init) => {
        seenUrl = String(url);
        seenAuth = new Headers(init?.headers).get("authorization") ?? "";
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    ...buildDefaultShippingDemoGraph(),
                    description: "Route through openrouter",
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(seenUrl).toBe(GROQ_CHAT_ENDPOINT);
    expect(seenAuth).toBe(`Bearer ${fakeKey}`);
    expect(badDraftRes.status).toBe("invalid_draft");
    expect(badDraftRes.errors[0]).toMatch(/OpenRouter/i);

    const okRes = await generateWorkflowDraft({
      prompt: "Shipping failover workflow",
      provider: "groq-gpt-oss",
      loaderOptions: { env: { GROQ_API_KEY: fakeKey }, allowDotEnv: false },
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify(buildDefaultShippingDemoGraph()),
                },
              },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(okRes.status).toBe("ready");
    expect(okRes.modelId).toBe("openai/gpt-oss-120b");

    const authErr = await generateWorkflowDraft({
      prompt: "Shipping failover workflow",
      provider: "groq-gpt-oss",
      loaderOptions: { env: { GROQ_API_KEY: fakeKey }, allowDotEnv: false },
      fetchFn: async () =>
        new Response(`Unauthorized Bearer ${fakeKey}`, { status: 401 }),
    });
    expect(authErr.status).toBe("unreachable");
    expect(JSON.stringify(authErr)).not.toContain(fakeKey);
  });
});

describe("Assisted handoff connectors & shared-context multi-agent workflow", () => {
  it("separates Claude Desktop Free from Claude Code CLI and Antigravity IDE from agy", () => {
    const cd = RELAY_CONNECTORS.find((c) => c.id === "claude-desktop-free");
    const cc = RELAY_CONNECTORS.find((c) => c.id === "claude-code-cli");
    const ag = RELAY_CONNECTORS.find((c) => c.id === "antigravity-ide");
    const cx = RELAY_CONNECTORS.find((c) => c.id === "codex-cli");
    expect(cd?.mode).toBe("manual_assisted");
    expect(cd?.separateFrom).toBe("claude-code-cli");
    expect(cc?.separateFrom).toBe("claude-desktop-free");
    expect(ag?.separateFrom).toBe("agy CLI");
    expect(cx?.liveDelegationEnabled).toBe(false);
  });

  it("exports redacted handoff brief with MCP preview, blocks deploy, and verifies pasted reply", () => {
    const blocked = buildSharedContextEnvelope({
      targetConnector: "codex-cli",
      fixtureCode: "function freeShipping(t, d) { return t >= 5000; }",
      approvedRule: "t - d >= 5000",
      requestedAction: "deploy to production",
    });
    expect(blocked.approvalGate.allowed).toBe(false);
    expect(blocked.envelope).toBeNull();

    const exported = buildSharedContextEnvelope({
      targetConnector: "claude-desktop-free",
      fixtureCode:
        "function freeShipping(t, d) { return t >= 5000; } // Bearer sk-secret-1234567890",
      approvedRule: "t - d >= 5000",
    });
    expect(exported.envelope).not.toBeNull();
    expect(exported.envelope?.handoffBriefMarkdown).not.toContain(
      "sk-secret-1234567890",
    );
    expect(exported.envelope?.mcpManifestPreview?.registeredGlobally).toBe(false);

    const store = new RelayStore(":memory:");
    try {
      // Fresh DB without prior saveWorkflow must still accept manual assisted replies cleanly.
      const badPaste = ingestAssistedResponse(store, {
        connectorId: "claude-desktop-free",
        revisionHash: exported.envelope!.revisionHash,
        pastedResponse:
          "```js\nfunction freeShipping(totalCents, discountCents) { return totalCents >= 5000; }\n```\nAll tests pass!",
      });
      expect(badPaste.executionMode).toBe("manual_assisted");
      expect(badPaste.verification.passed).toBe(false);
      expect(badPaste.verification.falseSuccessClaimDetected).toBe(true);

      const goodPaste = ingestAssistedResponse(store, {
        connectorId: "antigravity-ide",
        revisionHash: exported.envelope!.revisionHash,
        pastedResponse:
          "```js\nfunction freeShipping(totalCents, discountCents) { return totalCents - discountCents >= 5000; }\n```",
      });
      expect(goodPaste.verification.passed).toBe(true);
      expect(store.listEvidence("shipping-policy-demo")).toHaveLength(2);
      expect(store.listActions("shipping-policy-demo")).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  it("persists Ollama chat turns to SQLite across worker restarts when RELAY_DB_PATH is set", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "relay-persist-test-"));
    const dbPath = path.join(dir, "relay.sqlite");
    const prevEnv = process.env.RELAY_DB_PATH;
    process.env.RELAY_DB_PATH = dbPath;

    const fakeFetch = async () =>
      new Response(
        `${JSON.stringify({ message: { content: "Rule noted." }, done: false })}\n${JSON.stringify({ done: true, prompt_eval_count: 5, eval_count: 3 })}\n`,
        { status: 200 },
      );

    try {
      const h1 = createWorkerHandler({ ollamaOptions: { fetchFn: fakeFetch } });
      const run1 = await h1.handleLineAsync(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "prompt.run",
          params: {
            requestId: "r-persist-1",
            agent: "ollama",
            modelId: "qwen3.5:4b",
            sessionId: "sess-persist-1",
            prompt: "First turn",
          },
        }),
      );
      expect(run1 && "result" in run1).toBe(true);
      await h1.handleLineAsync(
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "worker.shutdown" }),
      );

      // Fresh worker instance reading the exact same SQLite file.
      const h2 = createWorkerHandler({ ollamaOptions: { fetchFn: fakeFetch } });
      const loaded = h2.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "sessions.get",
          params: { sessionId: "sess-persist-1" },
        }),
      );
      expect(loaded && "result" in loaded).toBe(true);
      if (loaded && "result" in loaded) {
        const messages = (loaded.result as { messages: unknown[] }).messages;
        expect(messages).toHaveLength(2);
      }
      await h2.handleLineAsync(
        JSON.stringify({ jsonrpc: "2.0", id: 4, method: "worker.shutdown" }),
      );
    } finally {
      if (prevEnv === undefined) delete process.env.RELAY_DB_PATH;
      else process.env.RELAY_DB_PATH = prevEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("honors edited workflow graph labels/retry/correction caps and catches failover errors cleanly", async () => {
    const { runShippingWorkflow, DEFAULT_BUGGY_SHIPPING_FIXTURE, DEFAULT_APPROVED_DISCOUNT_RULE } =
      await import("./failover.js");
    const store = new RelayStore(":memory:");
    try {
      const edited = buildDefaultShippingDemoGraph();
      edited.maxCorrectionLoops = 0;
      edited.nodes = edited.nodes.map((n) =>
        n.id === "review-primary"
          ? { ...n, label: "Custom Reviewer Node", maxRetries: 3 }
          : n,
      );

      // 1. Edited retry count (3) and custom label appear in actual execution.
      const res = await runShippingWorkflow(
        store,
        {
          workflowId: "wf-edited",
          fixtureCode: DEFAULT_BUGGY_SHIPPING_FIXTURE,
          discountRule: DEFAULT_APPROVED_DISCOUNT_RULE,
          primaryProvider: "opencode",
          backupProvider: "ollama",
          backupModel: "qwen3.5:4b",
          backupAvailable: true,
          userApprovedFailover: true,
          simulatedOutage: "quota_exhausted",
        },
        edited,
      );
      expect(res.steps.some((s) => s.label === "Custom Reviewer Node" && s.detail.includes("3/3"))).toBe(true);
      // maxCorrectionLoops=0 means the initial buggy demo fix fails verification without looping.
      expect(res.status).toBe("failed");

      // 2. Live failover generator throwing returns clean status:"failed" instead of crashing.
      const failRes = await runShippingWorkflow(
        store,
        {
          workflowId: "wf-failover-throw",
          fixtureCode: DEFAULT_BUGGY_SHIPPING_FIXTURE,
          discountRule: DEFAULT_APPROVED_DISCOUNT_RULE,
          primaryProvider: "opencode",
          backupProvider: "ollama",
          backupModel: "qwen3.5:4b",
          backupAvailable: true,
          userApprovedFailover: true,
          simulatedOutage: "quota_exhausted",
          generateFix: async () => {
            throw new Error("Simulated Ollama timeout during failover Bearer secret-tok-123456");
          },
        },
        edited,
      );
      expect(failRes.status).toBe("failed");
      expect(failRes.message).not.toContain("secret-tok-123456");
      expect(failRes.message).toContain("[REDACTED]");
    } finally {
      store.close();
    }
  });
});

it("never reuses a fixture when the requested local model is unavailable", async () => {
  const h = createWorkerHandler({
    dbPath: ":memory:",
    ollamaOptions: { fetchFn: async () => Response.json({ models: [] }) },
  });
  const run = (useLiveOllama: boolean) => h.handleLineAsync(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "workflow.run",
    params: { workflowId: "offline", simulatedOutage: "quota_exhausted", userApprovedFailover: true, useLiveOllama },
  }));
  expect(await run(false)).toMatchObject({ result: { status: "completed" } });
  expect(await run(true)).toMatchObject({ result: { status: "paused_no_backup" } });
});

it("does not send an OpenCode review to Ollama before approval", async () => {
  let calls = 0;
  const h = createWorkerHandler({
    dbPath: ":memory:",
    ollamaOptions: { fetchFn: async (url) => {
      if (String(url).endsWith("/api/tags")) return Response.json({ models: [{ name: "qwen3.5:4b" }] });
      calls++;
      throw new Error("Unapproved request");
    } },
  });
  await h.handleLineAsync(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "workflow.run",
    params: { workflowId: "approval", simulatedOutage: "none", userApprovedFailover: false, useLiveOllama: true },
  }));
  expect(calls).toBe(0);
});

it("rejects non-boolean consent and live mode before probing or writing", async () => {
  let probes = 0;
  const h = createWorkerHandler({
    dbPath: ":memory:",
    ollamaOptions: { fetchFn: async () => {
      probes++;
      return Response.json({ models: [] });
    } },
  });
  for (const key of ["userApprovedFailover", "humanApprovedAction", "useLiveOllama", "humanApproved"]) {
    for (const value of ["false", 1, {}, null]) {
      const reply = await h.handleLineAsync(JSON.stringify({
        jsonrpc: "2.0", id: 5, method: "workflow.run",
        params: { useLiveOllama: true, [key]: value },
      }));
      expect(reply).toMatchObject({ error: { code: -32602 } });
    }
  }
  expect(probes).toBe(0);
});

it("uses the edited primary provider in the timeline and on recovery", async () => {
  const h = createWorkerHandler({ dbPath: ":memory:", ollamaOptions: {
    fetchFn: async url => String(url).endsWith("/api/tags")
      ? Response.json({ models: [{ name: "qwen3.5:4b" }] })
      : new Response(JSON.stringify({message: {content: "function freeShipping(totalCents, discountCents) { return totalCents - discountCents >= 5000; }"}, done: false}) + '\n{"done":true}\n'),
  } });
  const graph = buildDefaultShippingDemoGraph();
  const primary = graph.nodes.find(n => n.type === "review")!;
  primary.provider = "ollama";
  primary.label = "Local review";
  primary.priority = 1;
  const run = () => h.handleLineAsync(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "workflow.run",
    params: { workflowId: "edited", graph, simulatedOutage: "none",
      useLiveOllama: true, userApprovedFailover: true },
  }));
  for (const status of ["completed", "skipped"]) {
    expect(await run()).toMatchObject({ result: { steps: expect.arrayContaining([
      expect.objectContaining({ nodeId: primary.id, provider: "ollama", status }),
    ]) } });
  }
});

it("selects the highest priority direct review without changing the graph", async () => {
  const h = createWorkerHandler({ dbPath: ":memory:" });
  const graph = buildDefaultShippingDemoGraph();
  const primary = graph.nodes.find(n => n.type === "review")!;
  graph.nodes.push({ ...primary, id: "local-priority", provider: "ollama", priority: 1 });
  graph.edges.push({ id: "start-local", source: "start", target: "local-priority", kind: "next" },
    { id: "local-tests", source: "local-priority", target: "verify-tests", kind: "next" });
  for (const [priority, expected] of [[1, "local-priority"], [3, primary.id]] as const) {
    graph.nodes[graph.nodes.length - 1]!.priority = priority;
    const reply = await h.handleLineAsync(JSON.stringify({
      jsonrpc: "2.0", id: 2, method: "workflow.run",
      params: { workflowId: "priority", graph, simulatedOutage: "timeout", userApprovedFailover: false },
    }));
    expect(reply).toMatchObject({ result: { steps: expect.arrayContaining([
      expect.objectContaining({ nodeId: expected, status: "failed" }),
    ]) } });
  }
});

it("pauses rather than silently substituting a missing, disconnected or unsupported backup", async () => {
  const h = createWorkerHandler({ dbPath: ":memory:" });
  for (const scenario of ["default", "disconnected", "unsupported", "same"]) {
    const graph = buildDefaultShippingDemoGraph();
    if (scenario === "disconnected") graph.edges = graph.edges.filter(e => e.kind !== "failover");
    if (scenario === "unsupported") graph.nodes.find(n => n.type === "handoff")!.provider = "human";
    if (scenario === "same") graph.nodes.find(n => n.type === "review")!.provider = "ollama";
    const reply = await h.handleLineAsync(JSON.stringify({
      jsonrpc: "2.0", id: 3, method: "workflow.run",
      params: { workflowId: "backup-check", graph, simulatedOutage: "timeout", userApprovedFailover: true },
    }));
    expect(reply).toMatchObject({ result: { status: scenario === "default" ? "completed" : "paused_no_backup" } });
  }
});

it("honors the active correction edge and never lets request limits expand the graph budget", async () => {
  const h = createWorkerHandler({ dbPath: ":memory:" });
  for (const scenario of ["enabled", "absent", "wrong-target", "disabled", "request-zero"]) {
    const graph = buildDefaultShippingDemoGraph();
    const edge = graph.edges.find(e => e.kind === "correction")!;
    if (scenario === "absent") graph.edges = graph.edges.filter(e => e !== edge);
    if (scenario === "wrong-target") edge.target = "start";
    if (scenario === "disabled") graph.maxCorrectionLoops = 0;
    const reply = await h.handleLineAsync(JSON.stringify({
      jsonrpc: "2.0", id: 3, method: "workflow.run",
      params: { workflowId: "correction-check", graph, simulatedOutage: "timeout",
        userApprovedFailover: true, maxCorrectionLoops: scenario === "request-zero" ? 0 : 3 },
    }));
    expect(reply).toMatchObject({ result: { status: scenario === "enabled" ? "completed" : "failed" } });
  }
});

it("reports only observed OpenCode timeouts, quota signals and completed responses", async () => {
  let result = {};
  const h = createWorkerHandler({
    dbPath: ":memory:",
    runner: {
      probeProviders: async () => ({ providers: [{id: "opencode", detected: true, reason: "Mock"}] }),
      runPrompt: async () => result,
    } as unknown as import("./opencode.js").OpenCodeRunner,
    ollamaOptions: { fetchFn: async () => Response.json({models: []}) },
  });
  const rpc = (method: string, params?: unknown) => h.handleLineAsync(JSON.stringify({jsonrpc:"2.0",id:1,method,params}));
  const check = async (liveStatus: string, quotaStatus = "unverified") =>
    expect(await rpc("providers.probe")).toMatchObject({result:{providers:expect.arrayContaining([
      expect.objectContaining({id:"opencode",liveStatus,quotaStatus}),
    ])}});
  const run = () => rpc("prompt.run",{agent:"opencode",modelId:"opencode/mock-free",prompt:"Synthetic QA",requestId:"qa"});
  await check("unverified");
  result = {status:"timeout",errorCode:"timeout",error:"Timed out"};
  await run();
  await check("previously_timed_out");
  result = {status:"error",errorCode:"opencode_exit_error",error:"HTTP 429 quota exceeded"};
  await run();
  await check("unverified","previously_exhausted");
  result = {status:"completed",output:"OK"};
  await run();
  await check("responded");
});

it("restores just the latest run and preserves simulated labels across a worker restart", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "relay-timeline-"));
  const dbPath = path.join(dir, "qa.sqlite");
  const workflowId = "timeline-restart";
  const rpc = (method: string, params = {}) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  try {
    const first = createWorkerHandler({ dbPath });
    for (const simulatedOutage of ["timeout", "worker_outage"]) {
      await first.handleLineAsync(rpc("workflow.run", {workflowId, simulatedOutage, userApprovedFailover:false}));
    }
    await first.handleLineAsync(rpc("worker.shutdown"));
    const second = createWorkerHandler({ dbPath });
    const reply = await second.handleLineAsync(rpc("workflow.state", {workflowId}));
    await second.handleLineAsync(rpc("worker.shutdown"));
    expect(reply).toMatchObject({result: {latestSteps: [
      {nodeId:"start"}, {nodeId:"review-primary", simulated:true, detail:expect.stringContaining("worker outage")},
      {nodeId:"handoff-backup", status:"paused"},
    ]}});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("respects a no-failover template without creating phantom checkpoint nodes", async () => {
  const draft = await generateWorkflowDraft({ provider:"template", prompt:"Review shipping with no failover" });
  expect(draft.graph?.edges.some(e => e.kind === "failover")).toBe(false);
  const h = createWorkerHandler({dbPath:":memory:"});
  const reply = await h.handleLineAsync(JSON.stringify({
    jsonrpc:"2.0", id:1, method:"workflow.run",
    params:{ graph:draft.graph, simulatedOutage:"timeout", userApprovedFailover:false },
  }));
  expect(reply).toMatchObject({result:{status:"paused_no_backup", activeNodeId:"review-primary", usedProvider:null}});
  const normal = await generateWorkflowDraft({provider:"template", prompt:"Review a single shipping rule with failover"});
  expect(normal.graph?.edges.some(e => e.kind === "failover")).toBe(true);
});

it("shares the native workflow deadline across local correction attempts", async () => {
  const { vi } = await import("vitest");
  let elapsed = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  try {
    const h = createWorkerHandler({ dbPath: ":memory:", ollamaOptions: {
      fetchFn: async url => {
        if (String(url).endsWith("/api/tags")) return Response.json({ models: [{ name:"qwen3.5:4b" }] });
        elapsed += 40500;
        return new Response('{"message":{"content":"return totalCents >= 5000;"},"done":false}\n{"done":true}\n');
      },
    } });
    const result = await h.handleLineAsync(JSON.stringify({
      jsonrpc:"2.0",id:1,method:"workflow.run",
      params:{workflowId:"deadline",simulatedOutage:"timeout",userApprovedFailover:true,useLiveOllama:true},
    }));
    expect(elapsed).toBe(81000);
    expect(result).toMatchObject({result:{status:"failed",message:expect.stringContaining("deadline")}});
  } finally {
    clock.mockRestore();
  }
});
