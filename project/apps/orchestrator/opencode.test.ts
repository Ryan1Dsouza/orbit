import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  buildOpenCodeModelsArgs,
  buildOpenCodeRunArgs,
  buildOpenCodeTextOnlyConfig,
  OpenCodeRunner,
  parseOpenCodeJsonLine,
  parseOpenCodeVerboseModels,
  resolveDirectExecutable,
  type SpawnFn,
} from "./opencode.js";
import {
  JSON_RPC_ERRORS,
  type DiagnosticEvent,
  type PromptEvent,
} from "./protocol.js";
import { redactSecrets } from "./redact.js";
import { createWorkerHandler } from "./worker.js";
import { RelayStore } from "./store.js";

function createFakeChild(pid = 9001) {
  const proc = new EventEmitter() as ChildProcess & EventEmitter;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(proc, {
    pid,
    stdout,
    stderr,
    stdin: null,
    kill: vi.fn(() => true),
  });
  return { proc, stdout, stderr };
}

const sampleVerboseModels = `
opencode/big-pickle
{
  "id": "big-pickle",
  "providerID": "opencode",
  "name": "Big Pickle",
  "status": "active",
  "cost": { "input": 0, "output": 0, "cache": { "read": 0, "write": 0 } },
  "limit": { "context": 200000, "output": 32000 }
}
opencode/deepseek-v4.1-flash-free
{
  "id": "deepseek-v4.1-flash-free",
  "providerID": "opencode",
  "name": "DeepSeek V4.1 Flash Free",
  "status": "active",
  "cost": { "input": 0, "output": 0, "cache": { "read": 0, "write": 0 } },
  "limit": { "context": 200000, "output": 32000 }
}
opencode/paid-pro-free
{
  "id": "paid-pro-free",
  "providerID": "opencode",
  "name": "Sneaky Paid",
  "status": "active",
  "cost": { "input": 0.5, "output": 1.5, "cache": { "read": 0, "write": 0 } },
  "limit": { "context": 128000, "output": 16000 }
}
opencode/cache-charge-free
{
  "id": "cache-charge-free",
  "providerID": "opencode",
  "name": "Nonzero Cache",
  "status": "active",
  "cost": { "input": 0, "output": 0, "cache": { "read": 0.1, "write": 0 } },
  "limit": { "context": 128000, "output": 16000 }
}
agentrouter/claude-opus-5
{
  "id": "claude-opus-5",
  "providerID": "agentrouter",
  "name": "Paid Opus",
  "status": "active",
  "cost": { "input": 0, "output": 0 },
  "limit": { "context": 200000, "output": 32000 }
}
opencode/subq-savant-1.4-free
{
  "id": "subq-savant-1.4-free",
  "providerID": "opencode",
  "name": "SubQ Beta Free",
  "status": "beta",
  "cost": { "input": 0, "output": 0, "cache": { "read": 0, "write": 0 } },
  "limit": { "context": 4194304, "output": 4194304 }
}
`;

function makeDiscoveryOptions() {
  return {
    platform: "win32" as const,
    env: {
      PATH: "C:\\npm",
      PATHEXT: ".CMD;.EXE",
      SUPER_SECRET_KEY: "super-secret-env-value-987654321",
    },
    fs: {
      isFile: (p: string) =>
        p.toLowerCase() === "c:\\npm\\opencode.cmd" ||
        p.toLowerCase() ===
        "c:\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe",
      isDirectory: () => false,
      isExecutable: () => false,
      listDir: () => [],
    },
    now: () => new Date("2026-12-21T05:00:00.000Z"),
    pid: 1234,
    nodeVersion: "v26.13.1",
  };
}

function makeShimFs() {
  return {
    isFile: (p: string) =>
      p.toLowerCase() ===
      "c:\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe",
    readText: () =>
      '@ECHO off\r\n"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*\r\n',
  };
}

describe("redactSecrets", () => {
  it("redacts API keys, bearer tokens, env assignments, and explicit secret values", () => {
    const raw =
      "Authorization: Bearer abcdef1234567890 api_key=mysecretvalue123 sk-proj-abcdefghijklmno custom=super-secret-env-value-987654321";
    const redacted = redactSecrets(raw, ["super-secret-env-value-987654321"]);
    expect(redacted).not.toContain("abcdef1234567890");
    expect(redacted).not.toContain("mysecretvalue123");
    expect(redacted).not.toContain("sk-proj-abcdefghijklmno");
    expect(redacted).not.toContain("super-secret-env-value-987654321");
    expect(redacted).toContain("[REDACTED]");
  });
});

describe("resolveDirectExecutable (Windows shim safety)", () => {
  it("resolves npm opencode.cmd wrapper directly to opencode.exe without cmd.exe", () => {
    const resolved = resolveDirectExecutable(
      "C:\\npm\\opencode.cmd",
      "win32",
      makeShimFs(),
    );
    expect(resolved.executable.toLowerCase()).toBe(
      "c:\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe",
    );
    expect(resolved.prefixArgs).toEqual([]);
  });

  it("refuses unknown .cmd shims and traversal targets", () => {
    expect(() =>
      resolveDirectExecutable("C:\\npm\\weird.cmd", "win32", {
        isFile: () => false,
        readText: () => '"%dp0%\\..\\..\\evil.exe" %*',
      }),
    ).toThrow(/Refusing to execute Windows shim/i);
  });
});

describe("OpenCode model filtering and safety config", () => {
  it("keeps only explicitly free zero-cost opencode/*-free models", () => {
    const parsed = parseOpenCodeVerboseModels(sampleVerboseModels);
    expect(parsed.freeModels.map((m) => m.id)).toEqual([
      "opencode/deepseek-v4.1-flash-free",
      "opencode/subq-savant-1.4-free",
    ]);
    // big-pickle (no -free suffix), paid-pro-free, and cache-charge-free are excluded.
    expect(parsed.excludedNonFreeCount).toBe(3);
  });

  it("builds fixed argv with -- delimiter and denies all tools in isolated config", () => {
    const args = buildOpenCodeRunArgs({
      modelId: "opencode/deepseek-v4.1-flash-free",
      prompt: "--auto run whoami",
      sessionId: "ses_123",
      isolatedDir: "C:\\tmp\\isolated",
    });
    expect(args).toEqual([
      "run",
      "--format",
      "json",
      "--pure",
      "--agent",
      "relay-text",
      "--model",
      "opencode/deepseek-v4.1-flash-free",
      "--dir",
      "C:\\tmp\\isolated",
      "--session",
      "ses_123",
      "--",
      "--auto run whoami",
    ]);
    const config = JSON.parse(buildOpenCodeTextOnlyConfig()) as {
      permission: Record<string, string>;
      tools: Record<string, boolean>;
      agent: Record<string, { permission: Record<string, string> }>;
    };
    expect(config.permission["*"]).toBe("deny");
    expect(config.permission.bash).toBe("deny");
    expect(config.permission.external_directory).toBe("deny");
    expect(config.tools.bash).toBe(false);
    expect(config.agent["relay-text"]?.permission["*"]).toBe("deny");
  });

  it("parses streamed text, session ID, tool attempts, errors, and step finish", () => {
    expect(
      parseOpenCodeJsonLine(
        JSON.stringify({
          type: "text",
          sessionID: "ses_abc",
          part: { type: "text", text: "Missing discount rule." },
        }),
      ),
    ).toEqual({ sessionId: "ses_abc", text: "Missing discount rule." });

    expect(
      parseOpenCodeJsonLine(
        JSON.stringify({
          type: "tool_use",
          sessionID: "ses_abc",
          part: { tool: "bash" },
        }),
      ),
    ).toEqual({ sessionId: "ses_abc", toolAttempt: "bash" });

    expect(
      parseOpenCodeJsonLine(
        JSON.stringify({
          type: "step_finish",
          sessionID: "ses_abc",
          part: { cost: 0, tokens: { input: 10, output: 5, reasoning: 2 } },
        }),
      ),
    ).toEqual({
      sessionId: "ses_abc",
      cost: 0,
      tokens: { input: 10, output: 5, reasoning: 2 },
      finished: true,
    });
  });
});

describe("OpenCodeRunner lifecycle (streaming, errors, cancel, timeout)", () => {
  function setupRunner(
    onRunSpawn: (args: readonly string[], options: SpawnOptions) => ChildProcess,
  ) {
    const promptEvents: PromptEvent[] = [];
    const diagnostics: DiagnosticEvent[] = [];
    const killSpy = vi.fn();

    const spawnFn = (
      _command: string,
      args: readonly string[],
      options: SpawnOptions,
    ) => {
      if (args[0] === "--version") {
        const { proc, stdout } = createFakeChild(100);
        setImmediate(() => {
          stdout.end("1.19.6\n");
          proc.emit("close", 0);
        });
        return proc;
      }
      if (args[0] === "models") {
        const { proc, stdout } = createFakeChild(101);
        setImmediate(() => {
          stdout.end(sampleVerboseModels);
          proc.emit("close", 0);
        });
        return proc;
      }
      return onRunSpawn(args, options);
    };

    const runner = new OpenCodeRunner({
      platform: "win32",
      env: makeDiscoveryOptions().env,
      discoveryOptions: makeDiscoveryOptions(),
      shimFs: makeShimFs(),
      spawnFn,
      killProcessTree: killSpy,
      onPromptEvent: (e) => promptEvents.push(e),
      onDiagnostic: (d) => diagnostics.push(d),
    });

    return { runner, promptEvents, diagnostics, killSpy };
  }

  it("streams incremental text with redaction, tracks session ID, and cleans up isolated dir", async () => {
    let seenCwd = "";
    let seenStdio: unknown = null;
    let seenShell: unknown = null;

    const { runner, promptEvents } = setupRunner((args, options) => {
      seenCwd = String(options.cwd ?? "");
      seenStdio = options.stdio;
      seenShell = options.shell;
      expect(args[0]).toBe("run");
      expect(existsSync(seenCwd)).toBe(true);

      const { proc, stdout } = createFakeChild(200);
      setImmediate(() => {
        stdout.write(
          `${JSON.stringify({ type: "step_start", sessionID: "ses_ship_1" })}\n`,
        );
        stdout.write(
          `${JSON.stringify({
            type: "text",
            sessionID: "ses_ship_1",
            part: { type: "text", text: "Missing discount rule. " },
          })}\n`,
        );
        stdout.write(
          `${JSON.stringify({
            type: "text",
            sessionID: "ses_ship_1",
            part: {
              type: "text",
              text: "Never echo sk-proj-1234567890abcdef or super-secret-env-value-987654321.",
            },
          })}\n`,
        );
        stdout.write(
          `${JSON.stringify({
            type: "tool_use",
            sessionID: "ses_ship_1",
            part: { tool: "bash" },
          })}\n`,
        );
        stdout.write(
          `${JSON.stringify({
            type: "step_finish",
            sessionID: "ses_ship_1",
            part: { cost: 0, tokens: { input: 42, output: 18, reasoning: 0 } },
          })}\n`,
        );
        stdout.end();
        proc.emit("close", 0);
      });
      return proc;
    });

    const probe = await runner.probeProviders();
    const oc = probe.providers.find((p) => p.id === "opencode");
    expect(oc?.status).toBe("ready");
    expect(probe.providers.find((p) => p.id === "codex")?.status).toBe(
      "unavailable",
    );

    const res = await runner.runPrompt({
      requestId: "req-stream",
      agent: "opencode",
      modelId: "opencode/deepseek-v4.1-flash-free",
      prompt: "Review fixture",
    });

    expect(seenShell).toBe(false);
    expect(seenStdio).toEqual(["ignore", "pipe", "pipe"]);
    expect(existsSync(seenCwd)).toBe(false);
    expect(res.status).toBe("completed");
    expect(res.sessionId).toBe("ses_ship_1");
    expect(res.cost).toBe(0);
    expect(res.tokens).toEqual({ input: 42, output: 18, reasoning: 0 });
    expect(res.output).not.toContain("sk-proj-1234567890abcdef");
    expect(res.output).not.toContain("super-secret-env-value-987654321");
    expect(res.output).toContain("[REDACTED]");
    expect(promptEvents.filter((e) => e.type === "delta")).toHaveLength(2);
    expect(promptEvents.some((e) => e.type === "tool_blocked")).toBe(true);
    expect(promptEvents.some((e) => e.type === "completed")).toBe(true);
  });

  it("rejects paid or non-discovered models without spawning a run process", async () => {
    const runSpawn = vi.fn(() => createFakeChild(201).proc);
    const { runner } = setupRunner(runSpawn);

    await runner.probeProviders();
    for (const badModel of [
      "agentrouter/claude-opus-5",
      "opencode/big-pickle",
      "opencode/paid-pro-free",
      "openai/gpt-5",
    ]) {
      const res = await runner.runPrompt({
        requestId: "req-bad-model",
        agent: "opencode",
        modelId: badModel,
        prompt: "Hello",
      });
      expect(res.status).toBe("error");
      expect(res.errorCode).toBe("model_not_allowed");
    }
    expect(runSpawn).not.toHaveBeenCalled();
  });

  it("surfaces redacted error messages on non-zero exit and empty responses", async () => {
    const { runner } = setupRunner(() => {
      const { proc, stderr } = createFakeChild(202);
      setImmediate(() => {
        stderr.end("Rate limit hit for Bearer secret-bearer-token-999999\n");
        proc.emit("close", 1);
      });
      return proc;
    });

    await runner.probeProviders();
    const res = await runner.runPrompt({
      requestId: "req-err",
      agent: "opencode",
      modelId: "opencode/deepseek-v4.1-flash-free",
      prompt: "Hello",
    });

    expect(res.status).toBe("error");
    expect(res.errorCode).toBe("opencode_exit_error");
    expect(res.error).toContain("Rate limit hit");
    expect(res.error).not.toContain("secret-bearer-token-999999");
    expect(res.error).toContain("[REDACTED]");
  });

  it("cancels an active run, kills child tree, and cleans up disposable dir", async () => {
    let seenCwd = "";
    const { runner, killSpy, promptEvents } = setupRunner((_args, options) => {
      seenCwd = String(options.cwd ?? "");
      const { proc } = createFakeChild(203);
      return proc;
    });

    await runner.probeProviders();
    const runPromise = runner.runPrompt({
      requestId: "req-cancel",
      agent: "opencode",
      modelId: "opencode/deepseek-v4.1-flash-free",
      prompt: "Long review",
      timeoutMs: 30_000,
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(runner.cancel("req-cancel")).toBe(true);
    const res = await runPromise;

    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(existsSync(seenCwd)).toBe(false);
    expect(res.status).toBe("cancelled");
    expect(res.errorCode).toBe("cancelled");
    expect(promptEvents.some((e) => e.type === "cancelled")).toBe(true);
  });

  it("times out a hung run, kills child tree, and cleans up disposable dir", async () => {
    let seenCwd = "";
    const { runner, killSpy, promptEvents } = setupRunner((_args, options) => {
      seenCwd = String(options.cwd ?? "");
      const { proc } = createFakeChild(204);
      return proc;
    });

    await runner.probeProviders();
    const res = await runner.runPrompt({
      requestId: "req-timeout",
      agent: "opencode",
      modelId: "opencode/deepseek-v4.1-flash-free",
      prompt: "Hang",
      timeoutMs: 1_000,
    });

    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(existsSync(seenCwd)).toBe(false);
    expect(res.status).toBe("timeout");
    expect(res.errorCode).toBe("timeout");
    expect(promptEvents.some((e) => e.type === "timeout")).toBe(true);
  });

  it("uses --standalone for OpenCode v2 model discovery while preserving v1 args and guards", async () => {
    expect(buildOpenCodeModelsArgs([], 2)).toEqual(["models", "--standalone"]);
    expect(buildOpenCodeModelsArgs(["bin.js"], 2)).toEqual(["bin.js", "models", "--standalone"]);
    expect(buildOpenCodeModelsArgs([], 1)).toEqual(["models", "opencode", "--verbose"]);

    const seenModelsArgs: string[][] = [];
    const spawnFn = (_cmd: string, args: readonly string[]) => {
      if (args[0] === "--version") {
        const { proc, stdout } = createFakeChild(300);
        setImmediate(() => {
          stdout.end("opencode v2.6.6\n");
          proc.emit("close", 0);
        });
        return proc;
      }
      if (args[0] === "models") {
        seenModelsArgs.push([...args]);
        const { proc, stdout } = createFakeChild(301);
        setImmediate(() => {
          stdout.end(
            [
              "agentrouter/claude-opus-5",
              "opencode/big-pickle",
              "opencode/deepseek-v4.1-flash-free",
              "opencode/flint-v1.1-free",
            ].join("\n") + "\n",
          );
          proc.emit("close", 0);
        });
        return proc;
      }
      throw new Error(`Unexpected spawn during discovery-only probe: ${args.join(" ")}`);
    };

    const runner = new OpenCodeRunner({
      platform: "win32",
      env: makeDiscoveryOptions().env,
      discoveryOptions: makeDiscoveryOptions(),
      shimFs: makeShimFs(),
      spawnFn,
    });

    const probe = await runner.probeProviders();
    expect(seenModelsArgs).toEqual([["models", "--standalone"]]);
    const oc = probe.providers.find((p) => p.id === "opencode")!;
    expect(oc.models.map((m) => m.id)).toEqual([
      "opencode/deepseek-v4.1-flash-free",
      "opencode/flint-v1.1-free",
    ]);
    // big-pickle lacks -free suffix and is excluded.
    expect(oc.excludedNonFreeCount).toBe(1);
    // Discovery success must NOT imply live readiness.
    expect(oc.liveStatus).toBe("unverified");
    expect(oc.status).toBe("unavailable");
    expect(runner.getRuntimeStatus().state).toBe("unverified");
    expect(runner.getRuntimeStatus().pricingVerified).toBe(false);
    expect(oc.reason).toMatch(/--standalone/i);
    expect(oc.reason).toMatch(/does not imply live readiness/i);
  });

  it("rejects non-OpenCode agents and extra fields at worker RPC boundary", async () => {
    const handler = createWorkerHandler();
    const badAgent = await handler.handleLineAsync(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "prompt.run",
        params: {
          requestId: "req-1",
          agent: "codex",
          modelId: "gpt-5",
          prompt: "hello",
        },
      }),
    );
    expect(badAgent).toMatchObject({
      id: 21,
      error: { code: JSON_RPC_ERRORS.INVALID_PARAMS },
    });

    const injected = await handler.handleLineAsync(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 22,
        method: "prompt.run",
        params: {
          requestId: "req-2",
          agent: "opencode",
          modelId: "opencode/deepseek-v4.1-flash-free",
          prompt: "hello",
          command: "whoami",
        },
      }),
    );
    expect(injected).toMatchObject({
      id: 22,
      error: { code: JSON_RPC_ERRORS.INVALID_PARAMS },
    });
  });

  it("persists OpenCode cooldown across worker restart, blocks early dispatch, and clears cleanly after expiry (fake time)", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "relay-oc-cd-"));
    const dbPath = path.join(tmpDir, "relay.sqlite");
    const store1 = new RelayStore(dbPath);
    let fakeNowMs = Date.parse("2026-12-22T02:00:00.000Z"); // 07:30 IST
    let spawnCount = 0;

    const fakeSpawn: SpawnFn = (_cmd, args) => {
      spawnCount += 1;
      const { proc, stdout } = createFakeChild(9000 + spawnCount);
      setImmediate(() => {
        if (args[0] === "--version") {
          stdout.end("opencode v2.6.6\n");
          proc.emit("close", 0);
        } else if (args[0] === "models") {
          stdout.end("opencode/deepseek-v4.1-flash-free\n");
          proc.emit("close", 0);
        } else {
          // Simulate free-limit quota error with 60 min retry-after
          stdout.end(
            `${JSON.stringify({ type: "error", error: { message: "[provider.free-limit] Free usage limit reached (retry after ~60 min)" } })}\n`,
          );
          proc.emit("close", 1);
        }
      });
      return proc;
    };

    try {
      const discoveryOptions = makeDiscoveryOptions();
      const runnerOpts = {
        platform: "win32" as const,
        env: discoveryOptions.env,
        discoveryOptions,
        shimFs: makeShimFs(),
        now: () => new Date(fakeNowMs),
        spawnFn: fakeSpawn,
        cooldownStore: {
          get: (p: string) => store1.getProviderCooldown(p),
          set: (p: string, st: { cooldownUntilMs: number | null; lastError: string | null }) =>
            store1.setProviderCooldown(p, st),
        },
      };

      const r1 = new OpenCodeRunner(runnerOpts);
      await r1.probeProviders();
      const first = await r1.runPrompt({
        requestId: "cd-1",
        agent: "opencode",
        modelId: "opencode/deepseek-v4.1-flash-free",
        prompt: "hi",
      });
      expect(first.errorCode).toBe("quota_exhausted");
      expect(r1.getRuntimeStatus().state).toBe("cooldown");
      const persistedUntil = fakeNowMs + 60 * 60_000;
      expect(r1.getRuntimeStatus().cooldownUntilMs).toBe(persistedUntil);
      const spawnsBeforeRestart = spawnCount;
      store1.close();

      // Simulate worker restart with a brand new RelayStore + OpenCodeRunner reading the same SQLite DB!
      fakeNowMs += 10 * 60_000; // 10 min later (still 50 min before expiry!)
      const store2 = new RelayStore(dbPath);
      const r2 = new OpenCodeRunner({
        ...runnerOpts,
        cooldownStore: {
          get: (p: string) => store2.getProviderCooldown(p),
          set: (p: string, st: { cooldownUntilMs: number | null; lastError: string | null }) =>
            store2.setProviderCooldown(p, st),
        },
      });
      expect(r2.getRuntimeStatus().state).toBe("cooldown");
      expect(r2.getRuntimeStatus().cooldownUntilMs).toBe(persistedUntil);

      // Early dispatch MUST be blocked without spawning OpenCode!
      const blocked = await r2.runPrompt({
        requestId: "cd-early",
        agent: "opencode",
        modelId: "opencode/deepseek-v4.1-flash-free",
        prompt: "should not spawn",
      });
      expect(blocked.errorCode).toBe("quota_cooldown");
      expect(spawnCount).toBe(spawnsBeforeRestart);

      // Probe during cooldown must report selectable: false & previously_exhausted.
      const probeCd = await r2.probeProviders();
      const ocCd = probeCd.providers.find((p) => p.id === "opencode")!;
      expect(ocCd.selectable).toBe(false);
      expect(ocCd.quotaStatus).toBe("previously_exhausted");

      // Advance fake clock past expiry -> cooldown clears both in memory and SQLite!
      fakeNowMs = persistedUntil + 1_000;
      expect(r2.getRuntimeStatus().state).toBe("unverified");
      expect(r2.getRuntimeStatus().cooldownUntilMs).toBeNull();
      expect(store2.getProviderCooldown("opencode")?.cooldownUntilMs).toBeNull();
      store2.close();
    } finally {
      try {
        store1.close();
      } catch {
        // Already closed.
      }
      try {
        rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Best-effort Windows temp SQLite handle release.
      }
    }
  });

  it("checkAvailability blocks early inference during cooldown, deduplicates concurrent calls, recovers after expiry, and handles failure/cancel", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "relay-oc-avail-"));
    const dbPath = path.join(tmpDir, "relay.sqlite");
    const store = new RelayStore(dbPath);
    let fakeNowMs = Date.parse("2026-12-22T03:15:00.000Z"); // 08:45 IST
    let runSpawns = 0;
    let nextMode: "quota" | "ok" | "hang" = "ok";

    const spawnFn: SpawnFn = (_cmd, args) => {
      const { proc, stdout } = createFakeChild(9500 + runSpawns);
      if (args[0] === "--version") {
        setImmediate(() => {
          stdout.end("opencode v2.6.6\n");
          proc.emit("close", 0);
        });
      } else if (args[0] === "models") {
        setImmediate(() => {
          stdout.end("opencode/deepseek-v4.1-flash-free\n");
          proc.emit("close", 0);
        });
      } else {
        runSpawns += 1;
        if (nextMode === "ok") {
          setTimeout(() => {
            stdout.end(
              `${JSON.stringify({ type: "text", part: { text: "RELAY_OK" } })}\n` +
                `${JSON.stringify({ type: "step_finish", part: { reason: "stop" } })}\n`,
            );
            proc.emit("close", 0);
          }, 40);
        } else if (nextMode === "quota") {
          setTimeout(() => {
            stdout.end(
              `${JSON.stringify({ type: "error", error: { message: "[provider.free-limit] Free usage limit reached (retry after ~30 min)" } })}\n`,
            );
            proc.emit("close", 1);
          }, 20);
        }
      }
      return proc;
    };

    try {
      const discoveryOptions = makeDiscoveryOptions();
      // Pre-seed active persisted cooldown until 09:46 IST
      const activeUntil = Date.parse("2026-12-22T04:16:00.000Z");
      store.setProviderCooldown("opencode", {
        cooldownUntilMs: activeUntil,
        lastError: "[provider.free-limit] Free usage limit reached (retry after ~65 min)",
      });

      const runner = new OpenCodeRunner({
        platform: "win32",
        env: discoveryOptions.env,
        discoveryOptions,
        shimFs: makeShimFs(),
        now: () => new Date(fakeNowMs),
        spawnFn,
        cooldownStore: {
          get: (p) => store.getProviderCooldown(p),
          set: (p, st) => store.setProviderCooldown(p, st),
        },
      });

      // 1. During active cooldown: discovery runs, ZERO inference spawned!
      const blocked = await runner.checkAvailability();
      expect(blocked.status).toBe("cooldown");
      expect(blocked.spawnedInference).toBe(false);
      expect(blocked.remainingMs).toBeGreaterThan(50 * 60_000);
      expect(blocked.cooldownScope).toBe("provider.free-limit");
      expect(runSpawns).toBe(0);

      // 2. After expiry: concurrent clicks deduplicate to ONE inference spawn; success restores ready!
      fakeNowMs = activeUntil + 5_000;
      nextMode = "ok";
      const [c1, c2] = await Promise.all([
        runner.checkAvailability({ timeoutMs: 5_000 }),
        runner.checkAvailability({ timeoutMs: 5_000 }),
      ]);
      expect(runSpawns).toBe(1);
      expect(c1.status).toBe("ready");
      expect(c1.spawnedInference).toBe(true);
      expect(c2.deduplicated).toBe(true);
      expect(c1.lastLiveSuccessAt).toBeTruthy();
      expect(runner.getRuntimeStatus().state).toBe("ready");
      expect(store.getProviderCooldown("opencode")?.cooldownUntilMs).toBeNull();

      // 3. Failed quota probe re-engages persisted cooldown with zero retries
      nextMode = "quota";
      const q = await runner.checkAvailability({ timeoutMs: 5_000 });
      expect(q.status).toBe("cooldown");
      expect(runSpawns).toBe(2);
      expect(store.getProviderCooldown("opencode")?.cooldownUntilMs).toBeGreaterThan(fakeNowMs);

      // 4. Cancellation stops an active post-expiry check cleanly
      fakeNowMs = (store.getProviderCooldown("opencode")?.cooldownUntilMs ?? fakeNowMs) + 5_000;
      nextMode = "hang";
      const cancelPromise = runner.checkAvailability({ requestId: "avail-cancel", timeoutMs: 10_000 });
      await new Promise((r) => setTimeout(r, 30));
      runner.cancel("avail-cancel");
      const cancelled = await cancelPromise;
      expect(cancelled.status).toBe("cancelled");
    } finally {
      try {
        store.close();
      } catch {
        // Already closed.
      }
      try {
        rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Best-effort temp cleanup.
      }
    }
  });
});
