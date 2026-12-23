import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DiscoverySnapshotSchema,
  JSON_RPC_ERRORS,
  type JsonRpcNotification,
} from "./protocol.js";
import { createWorkerHandler } from "./worker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const builtWorkerPath =
  path.basename(__dirname) === "dist"
    ? path.join(__dirname, "worker.js")
    : path.join(__dirname, "dist", "worker.js");

describe("createWorkerHandler (offline JSON-RPC protocol)", () => {
  it("handles ping, discover with diagnostics, and shutdown", () => {
    const notes: JsonRpcNotification[] = [];
    let shutdownCalled = false;

    const handler = createWorkerHandler({
      discoveryOptions: {
        platform: "win32",
        env: { PATH: "" },
        fs: {
          isFile: () => false,
          isDirectory: () => false,
          isExecutable: () => false,
          listDir: () => [],
        },
        now: () => new Date("2026-12-21T04:30:00.000Z"),
        pid: 777,
        nodeVersion: "v26.13.1",
      },
      onNotification: (note) => notes.push(note),
      onShutdownRequested: () => {
        shutdownCalled = true;
      },
    });

    handler.emitReady();
    expect(notes.some((n) => n.params.code === "worker_ready")).toBe(true);

    const ping = handler.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "worker.ping" }),
    );
    expect(ping).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { status: "ready", pid: 777, protocolVersion: 1 },
    });

    const discover = handler.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "agents.discover",
        params: {},
      }),
    );
    expect(discover && "result" in discover).toBe(true);
    if (discover && "result" in discover) {
      const parsed = DiscoverySnapshotSchema.parse(discover.result);
      expect(parsed.agents).toHaveLength(5);
      expect(parsed.agents.every((a) => a.authStatus === "unverified")).toBe(
        true,
      );
    }

    const shutdown = handler.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "worker.shutdown" }),
    );
    expect(shutdown).toMatchObject({
      jsonrpc: "2.0",
      id: 3,
      result: { ok: true },
    });
    expect(shutdownCalled).toBe(true);
  });

  it("rejects malformed JSON, invalid envelopes, unknown methods, and injected params", () => {
    const handler = createWorkerHandler();

    expect(handler.handleLine("{bad json")).toMatchObject({
      id: null,
      error: { code: JSON_RPC_ERRORS.PARSE_ERROR },
    });

    expect(handler.handleLine(JSON.stringify({ id: 9 }))).toMatchObject({
      id: 9,
      error: { code: JSON_RPC_ERRORS.INVALID_REQUEST },
    });

    expect(
      handler.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: 10, method: "shell.exec" }),
      ),
    ).toMatchObject({
      id: 10,
      error: { code: JSON_RPC_ERRORS.METHOD_NOT_FOUND },
    });

    expect(
      handler.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "agents.discover",
          params: { command: "whoami" },
        }),
      ),
    ).toMatchObject({
      id: 11,
      error: { code: JSON_RPC_ERRORS.INVALID_PARAMS },
    });
  });
});

describe("built worker stdio subprocess", () => {
  it("responds to ping/discover over stdio and exits cleanly on shutdown", async () => {
    expect(
      existsSync(builtWorkerPath),
      `Missing ${builtWorkerPath} — run pnpm build before pnpm test.`,
    ).toBe(true);

    const child = spawn(process.execPath, [path.toNamespacedPath(builtWorkerPath)], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PATH: "", USERPROFILE: "", LOCALAPPDATA: "" },
    });

    const messages: Array<Record<string, unknown>> = [];
    const rl = readline.createInterface({ input: child.stdout });
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();

    rl.on("line", (line) => {
      const msg = JSON.parse(line) as Record<string, unknown>;
      messages.push(msg);
      if (typeof msg.id === "number") {
        const resolve = waiters.get(msg.id);
        if (resolve) {
          waiters.delete(msg.id);
          resolve(msg);
        }
      }
    });

    const call = (id: number, method: string, params: unknown = {}) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Timed out waiting for ${method}`)),
          3000,
        );
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
        );
      });

    const ping = await call(1, "worker.ping");
    expect(ping.result).toMatchObject({ status: "ready", protocolVersion: 1 });

    const discover = await call(2, "agents.discover");
    const snapshot = DiscoverySnapshotSchema.parse(discover.result);
    expect(snapshot.agents).toHaveLength(5);
    expect(snapshot.agents.every((a) => a.cliStatus === "missing")).toBe(true);

    const shutdown = await call(3, "worker.shutdown");
    expect(shutdown.result).toEqual({ ok: true });

    const exitCode = await new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
    });
    expect(exitCode).toBe(0);
    expect(
      messages.some(
        (m) =>
          m.method === "diagnostic" &&
          (m.params as { code?: string })?.code === "worker_ready",
      ),
    ).toBe(true);
    rl.close();
  });
});
