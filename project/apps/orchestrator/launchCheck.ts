import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { cleanLaunch } from "./projectPlan.js";
import { redactSecrets } from "./redact.js";

export interface LaunchCheck {
  command: string;
  ok: boolean;
  /** True when the program answered HTTP; false for one that ran and exited cleanly. */
  serves: boolean;
  detail: string;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

export function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port, timeout: 1_000 });
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.once("connect", () => done(true)).once("timeout", () => done(false)).once("error", () => done(false));
  });
}

function get(port: number, url = "/"): Promise<{ status: number; body: string } | null> {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: url, timeout: 1_500 }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (d: string) => (body = body.length < 500_000 ? body + d : body)).on("end", () => resolve({ status: res.statusCode ?? 0, body })).on("error", () => resolve(null));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}

/** The scripts, styles and images a page loads from its own server. */
const ownAssets = (html: string) =>
  [...new Set(Array.from(html.matchAll(/<(?:script|link|img)\b[^>]*?\b(?:src|href)\s*=\s*["']([^"'#]+)["']/gi), (m) => m[1]!))]
    .map((u) => new URL(u, "http://own.invalid/")).filter((u) => u.host === "own.invalid").map((u) => u.pathname + u.search).slice(0, 20);

/** Agreed endpoints that can be called without knowing an id. A POST is sent an empty object, which must be refused, not crash. */
const callable = (names: readonly string[]) =>
  names.flatMap((n) => {
    const m = /^\s*(GET|POST)\s+(\/[^\s:{}<>*]*)(?:\s|$)/i.exec(n);
    return m ? [{ method: m[1]!.toUpperCase(), path: m[2]! }] : [];
  });

function request(port: number, method: string, url: string): Promise<number | null> {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path: url, method, timeout: 3_000, headers: method === "POST" ? { "content-type": "application/json" } : {} }, (res) => {
      res.resume();
      resolve(res.statusCode ?? null);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end(method === "POST" ? "{}" : undefined);
  });
}

/** `npm start` is only followed when it is itself `node <file>`; nothing goes through a shell. */
export function entryFile(root: string, command: string): string | null {
  const m = /^node (.+)$/.exec(command);
  if (m) return m[1]!;
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { scripts?: { start?: string } };
    const start = cleanLaunch(pkg.scripts?.start);
    return start && start !== "npm start" ? start.slice(5) : null;
  } catch {
    return null;
  }
}

/** Why an agreed address was not found: lines that route by a prefix the address does not have. */
function misrouted(root: string, file: string, address: string): string {
  const source = readFileSync(path.join(root, file), "utf8").split(/\r?\n/);
  const at = source.flatMap((l, i) => {
    const prefix = /startsWith\(\s*["'`](\/[^"'`]+)["'`]/.exec(l)?.[1];
    return prefix && !address.startsWith(prefix) ? [`${file}:${i + 1}: ${l.trim().slice(0, 160)}`] : [];
  }).slice(0, 3);
  return ` The contract's addresses must be matched exactly, before anything is looked up as a file.${at.length ? ` This line sends ${address} elsewhere; remove it, and look up files only after all contract addresses:\n${at.join("\n")}\n` : ""}`;
}

/** Starts the finished program briefly, with no credentials in its environment, to prove it starts. */
export async function checkLaunch(root: string, command: string, signal: AbortSignal, options: { expect: "starts" | "answers" | "page"; waitMs?: number; /** Names of agreed endpoints, such as "GET /api/items". */ endpoints?: readonly string[] }): Promise<LaunchCheck> {
  const file = entryFile(root, command);
  const fail = (detail: string): LaunchCheck => ({ command, ok: false, serves: false, detail });
  if (!file || !existsSync(path.join(root, file))) return fail(`${file ?? "A start script"} does not exist.`);
  const port = await freePort();
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "relay-launch-"));
  const child = spawn(process.execPath, [file], {
    cwd: root, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TEMP: process.env.TEMP, TMP: process.env.TMP, PORT: String(port), DATA_DIR: dataDir, NO_COLOR: "1" },
  });
  let output = "";
  const keep = (d: Buffer) => (output = (output + d.toString()).slice(-3_000));
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  let exit: number | null | undefined;
  const exited = new Promise<void>((r) => child.once("exit", (code) => ((exit = code), r())));
  /** Null when every agreed endpoint answers sensibly. */
  const broken = async (): Promise<string | null> => {
    for (const e of callable(options.endpoints ?? [])) {
      const status = await request(port, e.method, e.path);
      if (status !== null && status < 500 && status !== 404) continue;
      await new Promise((r) => setTimeout(r, 200));
      const log = redactSecrets(output).replaceAll(root + path.sep, "").replaceAll(`file:///${root.replaceAll("\\", "/").replaceAll(" ", "%20")}/`, "").slice(-1_200);
      const sent = `${e.method} ${e.path}${e.method === "POST" ? " with the body {}" : ""}`;
      return `It started, but ${sent} ${status !== null ? `answered ${status}.${status === 404 ? misrouted(root, file, e.path) : ""}` : exit !== undefined ? "crashed it." : "got no answer."}${log.trim() ? ` Its output: ${log}` : ""}`;
    }
    return null;
  };
  try {
    const until = Date.now() + (options.waitMs ?? 8_000);
    while (Date.now() < until && !signal.aborted) {
      if (exit !== undefined) {
        return exit === 0
          ? { command, ok: true, serves: false, detail: "It ran and finished without an error." }
          : fail(`It exited with code ${exit}. ${redactSecrets(output).slice(-1_200)}`);
      }
      // Teammates may not have delivered the page yet, so "starts" only asks whether the port opens.
      if (options.expect === "starts") {
        if (await listening(port)) {
          const problem = await broken();
          return problem ? fail(problem) : { command, ok: true, serves: true, detail: "It started and is listening." };
        }
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      const page = await get(port);
      if (page !== null) {
        const { status } = page;
        const problem = await broken();
        if (problem) return fail(problem);
        if (options.expect === "page" && status < 400) {
          for (const asset of ownAssets(page.body)) {
            const got = await get(port, asset);
            if (!got || got.status >= 400) return fail(`The page at / loads ${asset}, but the server ${got ? `answered ${got.status}` : "did not answer"}. The page would not work in a browser. The server must serve the files in its public folder at the addresses the page uses.`);
          }
        }
        return (status < 500 && (status !== 404 || options.expect !== "page"))
          ? { command, ok: true, serves: true, detail: `It started and answered GET / with ${status}.` }
          : fail(`It started, but GET / answered ${status}. Opening the program in a browser would show an error.`);
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return fail(`It kept running but did not listen on the port given in the PORT environment variable. ${redactSecrets(output).slice(-600)}`);
  } finally {
    if (exit === undefined && child.pid) {
      if (process.platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
      else child.kill("SIGKILL");
      await exited;
    }
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
