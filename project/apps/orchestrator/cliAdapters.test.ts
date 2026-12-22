import { describe, expect, it } from "vitest";
import { buildCliAdapterCatalog, buildStructuredCliArgv } from "./cliAdapters.js";
import { RelayStore } from "./store.js";

describe("Stage 3 structured CLI adapters & restart session reconciliation", () => {
  it("separates structured protocols from interactive PTY and gates unauthorized/cooldown CLIs", () => {
    // Safe fixed argv only — unsafe shell characters rejected!
    expect(buildStructuredCliArgv("ollama", { modelId: "qwen3.5:4b;rm -rf /" }).ok).toBe(false);
    const olArgv = buildStructuredCliArgv("ollama", { modelId: "qwen3.5:4b" });
    expect(olArgv.ok).toBe(true);
    const ocArgv = buildStructuredCliArgv("opencode", { modelId: "opencode/deepseek-v4.1-flash-free", majorVersion: 2 });
    expect(ocArgv.ok).toBe(true);
    if (ocArgv.ok) expect(ocArgv.argv).toContain("--standalone");
    const cxArgv = buildStructuredCliArgv("codex", { modelId: "codex-exec" });
    expect(cxArgv.ok).toBe(true);
    if (cxArgv.ok) expect(cxArgv.argv).toEqual(["exec", "--json", "--sandbox", "read-only", "--skip-git-repo-check"]);
    const ccArgv = buildStructuredCliArgv("claude-code", { modelId: "sonnet" });
    expect(ccArgv.ok).toBe(true);
    if (ccArgv.ok) expect(ccArgv.argv).toEqual(["-p", "--verbose", "--output-format", "stream-json", "--permission-mode", "plan", "--model", "sonnet"]);

    const now = Date.now();
    const cat = buildCliAdapterCatalog({
      ollamaReady: true,
      ollamaModels: ["qwen3.5:4b"],
      opencodeRuntime: {
        state: "cooldown",
        version: "opencode v2.6.6",
        lastCheckedAt: new Date(now).toISOString(),
        cooldownUntilMs: now + 60_000,
        lastError: "HTTP 429 free-limit",
        freeModelCount: 9,
        pricingVerified: false,
      },
      opencodeFreeModels: ["opencode/deepseek-v4.1-flash-free"],
      nowMs: now,
    });

    const byId = new Map(cat.map((c) => [c.id, c]));
    expect(byId.get("ollama")?.structuredProtocol.eligibleForAutoRun).toBe(true);
    expect(byId.get("ollama")?.interactivePty.allowedInRelay).toBe(true);
    expect(byId.get("opencode")?.structuredProtocol.eligibleForAutoRun).toBe(false);
    expect(byId.get("opencode")?.interactivePty.allowedInRelay).toBe(false);
    expect(byId.get("opencode")?.setupInstructions).toMatch(/deny-all/i);
    expect(byId.get("codex")?.structuredProtocol.eligibleForAutoRun).toBe(false);
    expect(byId.get("claude-code")?.structuredProtocol.eligibleForAutoRun).toBe(false);
  });

  it("reconciles sessions on restart: distinguishes live reconnect from dead relaunch and preserves explicit stop", () => {
    const store = new RelayStore(":memory:");
    try {
      store.upsertManagedSession({
        id: "live-1",
        taskId: "t1",
        role: "builder",
        provider: "ollama",
        modelId: "qwen3.5:4b",
        status: "running",
        pid: 101,
      });
      store.upsertManagedSession({
        id: "dead-1",
        taskId: "t2",
        role: "builder",
        provider: "ollama",
        modelId: "qwen3.5:4b",
        status: "takeover",
        pid: 202,
      });
      store.upsertManagedSession({
        id: "stopped-1",
        taskId: "t3",
        role: "builder",
        provider: "ollama",
        modelId: "qwen3.5:4b",
        status: "stopped",
        pid: null,
      });

      const liveIds = new Set(["live-1"]);
      const dead: string[] = [];
      const stopped: string[] = [];
      for (const s of store.listManagedSessions()) {
        const sid = String(s.id);
        const st = String(s.status);
        if (liveIds.has(sid)) continue;
        if (st === "stopped") stopped.push(sid);
        else if (st === "running" || st === "takeover") {
          store.upsertManagedSession({
            id: sid,
            taskId: String(s.taskId),
            role: String(s.role),
            provider: String(s.provider),
            modelId: String(s.modelId),
            status: "exited_restart",
            pid: null,
            hasWriterLock: false,
          });
          dead.push(sid);
        }
      }

      expect(dead).toEqual(["dead-1"]);
      expect(stopped).toEqual(["stopped-1"]);
      expect(store.getManagedSession("live-1")?.status).toBe("running");
      expect(store.getManagedSession("dead-1")?.status).toBe("exited_restart");
      expect(store.getManagedSession("stopped-1")?.status).toBe("stopped");
    } finally {
      store.close();
    }
  });
});
