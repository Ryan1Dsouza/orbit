import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

/**
 * Lets the page work in an ordinary browser during `pnpm dev`: scanning and team settings only.
 * Anything that opens a folder, writes project files, starts a run or approves spending stays in the desktop app.
 */
const ALLOWED = new Set([
  "agents.discover", "providers.probe", "adapters.matrix", "acp.probe", "connectors.list", "team.configDefault",
  "ide.agents", "ide.configPreview", "externalCli.status", "projects.list",
  "employees.list", "employees.cliStatus", "employees.discover", "employees.save", "employees.settings",
  "keys.status", "brain.get", "brain.save", "brain.health", "brain.test",
]);
const WORKER = fileURLToPath(new URL("../orchestrator/dist/worker.js", import.meta.url));
const PROJECT = fileURLToPath(new URL("../..", import.meta.url));
const MAX_BODY = 64 * 1024;
const TIMEOUT_MS = 190_000;

interface Reply { result?: unknown; error?: { message: string } }

/** Only this page may call it. Other sites and other local servers are refused. */
function sameLocalPage(req: IncomingMessage): boolean {
  const host = req.headers.host ?? "";
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)
    && req.headers.origin === `http://${host}`
    && req.headers["content-type"] === "application/json";
}

async function readBody(req: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of req) {
    text += String(chunk);
    if (text.length > MAX_BODY) throw new Error("The request is too large.");
  }
  return text;
}

export function workerBridge(): Plugin {
  let child: ChildProcessWithoutNullStreams | null = null;
  let nextId = 1;
  const waiting = new Map<number, (r: Reply) => void>();

  const failAll = (message: string) => {
    for (const done of waiting.values()) done({ error: { message } });
    waiting.clear();
  };

  const start = () => {
    if (child) return child;
    if (!existsSync(WORKER)) throw new Error("Relay's helper is not built yet. Run: pnpm --filter @relay/orchestrator build");
    const started = spawn(process.execPath, [WORKER], { cwd: PROJECT, windowsHide: true });
    child = started;
    createInterface({ input: started.stdout }).on("line", (line) => {
      try {
        const msg = JSON.parse(line) as Reply & { id?: number };
        if (typeof msg.id !== "number") return;
        waiting.get(msg.id)?.(msg);
        waiting.delete(msg.id);
      } catch {
        // Not a protocol line.
      }
    });
    started.stderr.resume();
    started.stdin.on("error", () => { });
    const ended = () => {
      if (child !== started) return;
      child = null;
      failAll("Relay's helper stopped. Try again.");
    };
    started.on("error", ended);
    started.on("exit", ended);
    return started;
  };

  const ask = (method: string, params: unknown) =>
    new Promise<Reply>((resolve) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        waiting.delete(id);
        resolve({ error: { message: `${method} took too long.` } });
      }, TIMEOUT_MS);
      waiting.set(id, (r) => { clearTimeout(timer); resolve(r); });
      start().stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  return {
    name: "relay-worker-bridge",
    apply: "serve",
    configureServer(server) {
      server.httpServer?.on("close", () => child?.stdin.end());
      server.middlewares.use("/__relay", async (req, res) => {
        const send = (status: number, body: Reply) => {
          res.statusCode = status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(body));
        };
        if (req.method !== "POST" || !sameLocalPage(req)) return send(403, { error: { message: "Refused." } });
        try {
          const { method, params } = JSON.parse(await readBody(req)) as { method: string; params?: Record<string, unknown> };
          if (!ALLOWED.has(method)) return send(403, { error: { message: "This needs the Relay desktop app." } });
          if (method === "employees.settings" && params?.allowPaid === true) {
            return send(403, { error: { message: "Allow paid models in the Relay desktop app." } });
          }
          const reply = await ask(method, params ?? {});
          send(200, reply.error ? { error: { message: reply.error.message } } : { result: reply.result });
        } catch (err) {
          send(503, { error: { message: err instanceof Error ? err.message : String(err) } });
        }
      });
    },
  };
}
