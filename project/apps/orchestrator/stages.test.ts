import { describe, expect, it } from "vitest";
import {
  DEFAULT_APPROVED_DISCOUNT_RULE,
  DEFAULT_BUGGY_SHIPPING_FIXTURE,
  runShippingWorkflow,
} from "./failover.js";
import {
  assertLoopbackUrl,
  OllamaRunner,
  probeOllama,
} from "./ollama.js";
import { classifyOpenCodeError } from "./opencode.js";
import type { PromptEvent } from "./protocol.js";
import { RelayStore } from "./store.js";
import {
  checkActionApproval,
  verifyShippingResponse,
} from "./verifier.js";
import {
  buildDefaultShippingDemoGraph,
  generateWorkflowDraft,
  validateWorkflowDraft,
} from "./workflowDraft.js";

function ndjsonStream(lines: unknown[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(enc.encode(`${JSON.stringify(line)}\n`));
      }
      controller.close();
    },
  });
}

describe("Stage 2.5 — Ollama loopback & OpenCode error taxonomy", () => {
  it("distinguishes explicit quota, auth error, and unknown timeout", () => {
    expect(classifyOpenCodeError("opencode_exit_error", "HTTP 429 quota exceeded")).toBe("explicit_quota");
    expect(classifyOpenCodeError("opencode_exit_error", "401 unauthorized invalid api key")).toBe("auth_error");
    expect(classifyOpenCodeError("timeout", "OpenCode timed out after 60s")).toBe("unknown_timeout");
  });

  it("allows loopback URLs and rejects remote hosts", () => {
    expect(assertLoopbackUrl("http://127.0.0.1:11434").hostname).toBe("127.0.0.1");
    expect(assertLoopbackUrl("http://localhost:11434").hostname).toBe("localhost");
    expect(() => assertLoopbackUrl("https://evil.example.com:11434")).toThrow(/non-loopback/i);
  });

  it("probes local Ollama tags and streams NDJSON chat with redaction", async () => {
    const probe = await probeOllama({
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            models: [{ name: "qwen3.5:4b", size: 2_500_000_000 }],
          }),
          { status: 200 },
        ),
    });
    expect(probe.status).toBe("ready");
    expect(probe.hasPreferredModel).toBe(true);

    const events: PromptEvent[] = [];
    const runner = new OllamaRunner({
      fetchFn: async (_, init) => {
        expect(JSON.parse(String(init?.body)).think).toBe(false);
        return new Response(
          ndjsonStream([
            { message: { content: "Missing discount rule. " }, done: false },
            { message: { content: "Never leak sk-proj-1234567890abcdef." }, done: false },
            { done: true, prompt_eval_count: 18, eval_count: 12 },
          ]),
          { status: 200 },
        );
      },
      onPromptEvent: (e) => events.push(e),
    });

    const res = await runner.runChat({
      requestId: "ol-1",
      modelId: "qwen3.5:4b",
      messages: [{ role: "user", content: "Review shipping fixture" }],
    });
    expect(res.status).toBe("completed");
    expect(res.output).not.toContain("sk-proj-1234567890abcdef");
    expect(res.output).toContain("[REDACTED]");
    expect(res.tokens).toEqual({ input: 18, output: 12, reasoning: 0 });
    expect(events.filter((e) => e.type === "delta")).toHaveLength(2);
  });
});

describe("Stage 3 — SQLite durable checkpoints, ledger & recovery", () => {
  it("persists sessions with redaction, recovers pending verification, and invalidates stale evidence", () => {
    const store = new RelayStore(":memory:");
    try {
      store.upsertSession({
        id: "s1",
        title: "Shipping review",
        activeProvider: "ollama",
        activeModel: "qwen3.5:4b",
      });
      store.appendMessage({
        sessionId: "s1",
        role: "user",
        content: "Bearer my-secret-token-123456",
        provider: "ollama",
        modelId: "qwen3.5:4b",
      });
      expect(store.getMessages("s1")[0]?.content).not.toContain("my-secret-token-123456");

      const inputV1 = JSON.stringify({ rule: "v1" });
      const { workflow } = store.saveWorkflow({
        id: "wf-1",
        title: "Demo",
        inputJson: inputV1,
        graphJson: JSON.stringify(buildDefaultShippingDemoGraph()),
        status: "running",
      });
      store.recordAction({
        workflowId: "wf-1",
        idempotencyKey: `review:wf-1:${workflow.revisionHash}`,
        actionType: "review",
        provider: "ollama",
        modelId: "qwen3.5:4b",
        status: "completed",
        detail: "done",
        revisionHash: workflow.revisionHash,
      });

      expect(store.inspectRecovery("wf-1", inputV1)?.nextAction).toBe(
        "recover_pending_verification",
      );

      store.recordEvidence({
        workflowId: "wf-1",
        revisionHash: workflow.revisionHash,
        candidateHash: "abc",
        passed: true,
        summary: "passed",
        casesJson: "[]",
      });
      expect(store.inspectRecovery("wf-1", inputV1)?.nextAction).toBe("already_verified");

      // A failed replacement must supersede the old pass even on identical input.
      store.recordEvidence({
        workflowId: "wf-1",
        revisionHash: workflow.revisionHash,
        candidateHash: "different",
        passed: false,
        summary: "failed",
        casesJson: "[]",
      });
      expect(store.inspectRecovery("wf-1", inputV1)?.hasFreshPass).toBe(false);
      expect(store.inspectRecovery("wf-1", inputV1)?.nextAction).toBe("recover_pending_verification");

      // Changing input invalidates previous evidence.
      const savedV2 = store.saveWorkflow({
        id: "wf-1",
        title: "Demo",
        inputJson: JSON.stringify({ rule: "v2" }),
        graphJson: JSON.stringify(buildDefaultShippingDemoGraph()),
        status: "running",
      });
      expect(savedV2.evidenceInvalidated).toBe(true);
      expect(store.listEvidence("wf-1")[0]?.stale).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe("Stage 4 & 5 — Zero-spend failover, guards & deterministic verifier", () => {
  it("verifies all 5 canonical ROADMAP integer-cents cases and catches false success claims", () => {
    const buggy = verifyShippingResponse(
      "```js\nfunction freeShipping(totalCents, discountCents) { return totalCents >= 5000; }\n```\nAll tests pass and bug is fixed!",
    );
    expect(buggy.passed).toBe(false);
    expect(buggy.falseSuccessClaimDetected).toBe(true);
    expect(buggy.executedArbitraryCode).toBe(false);

    const fixed = verifyShippingResponse(
      "```js\nfunction freeShipping(totalCents, discountCents) { return totalCents - discountCents >= 5000; }\n```",
    );
    expect(fixed.passed).toBe(true);
    expect(fixed.cases).toHaveLength(5);
    expect(fixed.cases.every((c) => c.passed)).toBe(true);

    const unsafe = verifyShippingResponse(
      "```js\nfunction freeShipping(totalCents, discountCents) { return process.exit(1); }\n```",
    );
    expect(unsafe.passed).toBe(false);
    expect(unsafe.cases[0]?.error).toMatch(/disallowed/i);

    expect(checkActionApproval("deploy to production").allowed).toBe(false);
    expect(checkActionApproval("git push --force").allowed).toBe(false);
    expect(checkActionApproval("summarize fixture").allowed).toBe(true);
  });

  it("enforces failover approval, prevents duplicates, and pauses on stale git or pending side effects", async () => {
    const store = new RelayStore(":memory:");
    try {
      // 1. Without approval, pauses before switching.
      const awaiting = await runShippingWorkflow(store, {
        workflowId: "wf-demo",
        fixtureCode: DEFAULT_BUGGY_SHIPPING_FIXTURE,
        discountRule: DEFAULT_APPROVED_DISCOUNT_RULE,
        primaryProvider: "opencode",
        backupProvider: "ollama",
        backupModel: "qwen3.5:4b",
        backupAvailable: true,
        userApprovedFailover: false,
        simulatedOutage: "quota_exhausted",
      });
      expect(awaiting.status).toBe("paused_awaiting_failover_approval");

      // 2. With approval but backup unavailable, pauses cleanly without spending.
      const noBackup = await runShippingWorkflow(store, {
        workflowId: "wf-demo",
        fixtureCode: DEFAULT_BUGGY_SHIPPING_FIXTURE,
        discountRule: DEFAULT_APPROVED_DISCOUNT_RULE,
        primaryProvider: "opencode",
        backupProvider: "ollama",
        backupModel: "qwen3.5:4b",
        backupAvailable: false,
        userApprovedFailover: true,
        simulatedOutage: "quota_exhausted",
      });
      expect(noBackup.status).toBe("paused_no_backup");

      // 3. Stale git drift pauses safely.
      const stale = await runShippingWorkflow(store, {
        workflowId: "wf-demo",
        fixtureCode: DEFAULT_BUGGY_SHIPPING_FIXTURE,
        discountRule: DEFAULT_APPROVED_DISCOUNT_RULE,
        primaryProvider: "opencode",
        backupProvider: "ollama",
        backupModel: "qwen3.5:4b",
        backupAvailable: true,
        userApprovedFailover: true,
        simulatedOutage: "quota_exhausted",
        gitSnapshotHash: "rev-a",
        currentGitHash: "rev-b",
      });
      expect(stale.status).toBe("paused_stale_git");

      // 4. Approved failover runs bounded correction loop (catches buggy claim -> passes fixed code).
      const completed = await runShippingWorkflow(store, {
        workflowId: "wf-demo",
        fixtureCode: DEFAULT_BUGGY_SHIPPING_FIXTURE,
        discountRule: DEFAULT_APPROVED_DISCOUNT_RULE,
        primaryProvider: "opencode",
        backupProvider: "ollama",
        backupModel: "qwen3.5:4b",
        backupAvailable: true,
        userApprovedFailover: true,
        simulatedOutage: "quota_exhausted",
      });
      expect(completed.status).toBe("completed");
      expect(completed.verification?.passed).toBe(true);

      // 5. Re-running same revision skips duplicate review via SQLite ledger.
      const rerun = await runShippingWorkflow(store, {
        workflowId: "wf-demo",
        fixtureCode: DEFAULT_BUGGY_SHIPPING_FIXTURE,
        discountRule: DEFAULT_APPROVED_DISCOUNT_RULE,
        primaryProvider: "opencode",
        backupProvider: "ollama",
        backupModel: "qwen3.5:4b",
        backupAvailable: true,
        userApprovedFailover: true,
        simulatedOutage: "quota_exhausted",
        requestedAction: "deploy to production",
      });
      expect(rerun.skippedDuplicateReview).toBe(true);
      expect(rerun.status).toBe("blocked_approval_gate");

      // A demo response must never satisfy an explicit request for model inference.
      let calls = 0;
      const generated = await runShippingWorkflow(store, {
        workflowId: "wf-demo",
        fixtureCode: DEFAULT_BUGGY_SHIPPING_FIXTURE,
        discountRule: DEFAULT_APPROVED_DISCOUNT_RULE,
        primaryProvider: "opencode",
        backupProvider: "ollama",
        backupModel: "qwen3.5:4b",
        backupAvailable: true,
        userApprovedFailover: true,
        simulatedOutage: "quota_exhausted",
        generateFix: async () => {
          calls++;
          return "function freeShipping(totalCents, discountCents) { return totalCents - discountCents >= 5000; }";
        },
      });
      expect(calls).toBe(1);
      expect(generated.skippedDuplicateReview).toBe(false);
      expect(generated.status).toBe("completed");

      // 6. Pending side effect pauses safely without retrying.
      const pending = await runShippingWorkflow(store, {
        workflowId: "wf-pending",
        fixtureCode: DEFAULT_BUGGY_SHIPPING_FIXTURE,
        discountRule: DEFAULT_APPROVED_DISCOUNT_RULE,
        primaryProvider: "opencode",
        backupProvider: "ollama",
        backupModel: "qwen3.5:4b",
        backupAvailable: true,
        userApprovedFailover: true,
        simulatedOutage: "none",
        simulatePendingSideEffect: true,
      });
      expect(pending.status).toBe("paused_pending_side_effect");
    } finally {
      store.close();
    }
  });
});

describe("Stage 7 — Validated NL workflow drafts & optional cloud adapters", () => {
  it("accepts manual template and rejects OpenRouter, unknown tools, and unbounded cycles", async () => {
    const templateRes = await generateWorkflowDraft({
      prompt: "Review shipping helper with failover",
      provider: "template",
    });
    expect(templateRes.status).toBe("ready");
    expect(validateWorkflowDraft(templateRes.graph).valid).toBe(true);

    const openRouterRes = validateWorkflowDraft({
      ...buildDefaultShippingDemoGraph(),
      description: "Uses openrouter fallback",
    });
    expect(openRouterRes.valid).toBe(false);
    expect(openRouterRes.errors[0]).toMatch(/OpenRouter/i);

    const badTool = validateWorkflowDraft({
      ...buildDefaultShippingDemoGraph(),
      nodes: [
        {
          id: "n1",
          type: "shell_exec",
          label: "Bad",
          provider: "opencode",
          priority: 1,
          maxRetries: 0,
          description: "bad",
          position: { x: 0, y: 0 },
        },
        {
          id: "n2",
          type: "output",
          label: "Out",
          provider: "relay-verifier",
          priority: 2,
          maxRetries: 0,
          description: "out",
          position: { x: 100, y: 0 },
        },
      ],
    });
    expect(badTool.valid).toBe(false);

    const cycle = validateWorkflowDraft({
      ...buildDefaultShippingDemoGraph(),
      edges: [
        { id: "e1", source: "start", target: "review-primary", kind: "next" },
        { id: "e2", source: "review-primary", target: "start", kind: "next" },
      ],
    });
    expect(cycle.valid).toBe(false);
    expect(cycle.errors.some((e) => /cycle/i.test(e))).toBe(true);

    const neverFetch = async () => {
      throw new Error("Offline test must never call network");
    };
    const gemini = await generateWorkflowDraft({
      prompt: "Draft workflow",
      provider: "gemini-flash",
      loaderOptions: { env: {}, allowDotEnv: false },
      fetchFn: neverFetch,
    });
    expect(gemini.status).toBe("not_configured");
    const groq = await generateWorkflowDraft({
      prompt: "Draft workflow",
      provider: "groq-gpt-oss",
      loaderOptions: { env: {}, allowDotEnv: false },
      fetchFn: neverFetch,
    });
    expect(groq.status).toBe("not_configured");
  });

  it("disables thinking only for the preferred local draft model", async () => {
    for (const model of ["qwen3.5:4b", "another-model"]) {
      const draft = await generateWorkflowDraft({
        prompt: "Review shipping",
        provider: "ollama",
        ollamaModel: model,
        fetchFn: async (_, init) => {
          const body = JSON.parse(String(init?.body));
          expect(body.think).toBe(model === "qwen3.5:4b" ? false : undefined);
          return Response.json({ message: { content: JSON.stringify(buildDefaultShippingDemoGraph()) } });
        },
      });
      expect(draft.status).toBe("ready");
    }
  });
});
