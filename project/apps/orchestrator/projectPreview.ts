import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { entryFile, freePort, listening } from "./launchCheck.js";
import { redactSecrets } from "./redact.js";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon", ".woff2": "font/woff2",
};
const PAGES = ["index.html", "public/index.html", "src/index.html", "dist/index.html"];

interface Preview { url: string; alive: () => boolean; close: () => void }

/** Serves a plain web page's folder to this computer only. Hidden files such as .env and .git are never served. */
async function servePage(rawRoot: string, page: string): Promise<Preview> {
  const root = realpathSync(rawRoot);
  const pageDir = path.posix.dirname(page);
  const find = (urlPath: string): string | null => {
    const parts = urlPath.split("/").filter(Boolean);
    if (parts.some((p) => p.startsWith(".") || /[\\:\0]/.test(p))) return null;
    // A page in public/ usually asks for /style.css, which lies beside it.
    for (const base of [root, path.join(root, pageDir)]) {
      const file = path.join(base, ...parts);
      if (!existsSync(file) || !statSync(file).isFile()) continue;
      const real = realpathSync(file);
      const rel = path.relative(root, real);
      if (!rel.startsWith("..") && !path.isAbsolute(rel) && !rel.split(path.sep).some((p) => p.startsWith("."))) return real;
    }
    return null;
  };
  const server = http.createServer((req, res) => {
    const refuse = (status: number) => void res.writeHead(status, { "content-type": "text/plain" }).end(status === 404 ? "Not found" : "Refused");
    // Another site must not read the project through a name that points at this computer.
    if (!/^(localhost|127\.0\.0\.1):\d+$/.test(req.headers.host ?? "") || (req.method !== "GET" && req.method !== "HEAD")) return refuse(403);
    try {
      const wanted = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
      if (wanted === "/" && pageDir !== ".") return void res.writeHead(302, { location: `/${page}` }).end();
      const file = find(wanted === "/" ? page : wanted);
      if (!file) return refuse(404);
      res.writeHead(200, { "content-type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : readFileSync(file));
    } catch {
      refuse(400);
    }
  });
  await new Promise<void>((resolve, reject) => void server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}/`,
    alive: () => server.listening,
    close: () => { server.close(); server.closeAllConnections(); },
  };
}

/** Runs the program itself, without credentials in its environment. With `trial`, what it saves is thrown away afterwards. */
async function runProgram(root: string, command: string, trial = false): Promise<Preview> {
  const file = entryFile(root, command);
  if (!file || !existsSync(path.join(root, file))) throw new Error(`The project's start file was not found. Try ${command} in ${root}.`);
  const port = await freePort();
  const dataDir = trial ? mkdtempSync(path.join(os.tmpdir(), "relay-trial-")) : null;
  const child = spawn(process.execPath, [file], {
    cwd: root, shell: false, windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TEMP: process.env.TEMP, TMP: process.env.TMP, PORT: String(port), NO_COLOR: "1", ...(dataDir ? { DATA_DIR: dataDir } : {}) },
  });
  let errors = "";
  child.stderr.on("data", (d: Buffer) => (errors = (errors + d.toString()).slice(-2_000)));
  let ended = false;
  child.once("exit", () => (ended = true)).once("error", () => (ended = true));
  const close = () => {
    if (!ended && child.pid) {
      if (process.platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
      else child.kill("SIGKILL");
    }
    try {
      if (dataDir) rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // The system clears its temporary folder.
    }
  };
  for (const until = Date.now() + 8_000; Date.now() < until && !ended;) {
    if (await listening(port)) return { url: `http://localhost:${port}/`, alive: () => !ended, close };
    await new Promise((r) => setTimeout(r, 150));
  }
  close();
  throw new Error(`The project did not open a page. ${redactSecrets(errors).slice(-600)}`.trim());
}

export const pageIn = (root: string): string | null => PAGES.find((p) => existsSync(path.join(root, p))) ?? null;

/** Changes whenever a file the page could use changes. */
function versionOf(root: string): string {
  const hash = createHash("sha1").update(root);
  let left = 600;
  const walk = (dir: string, depth: number) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules" || left <= 0) continue;
      const file = path.join(dir, e.name);
      if (e.isDirectory() && depth < 6) walk(file, depth + 1);
      else if (e.isFile() && TYPES[path.extname(e.name).toLowerCase()]) {
        left -= 1;
        const s = statSync(file);
        hash.update(`${file}|${s.mtimeMs}|${s.size}`);
      }
    }
  };
  walk(root, 0);
  return hash.digest("hex").slice(0, 12);
}

interface Look { root: string; page: string; app: boolean; preview: Preview }

/** Projects that are open for a look. They stop when Relay's helper stops. */
export class ProjectPreviews {
  private readonly open = new Map<string, Preview>();
  /** At most one for each run, which moves along as the work does. */
  private readonly looks = new Map<string, Look>();
  private queue: Promise<unknown> = Promise.resolve();

  /** Shows a run's page from `root`. Only files are served, unless the user asked for `launch` to be started. */
  look(runId: string, root: string | null, launch: string | null = null): Promise<{ url: string; version: string; app: boolean } | null> {
    const next = this.queue.then(async () => {
      const now = this.looks.get(runId);
      if (now?.app && now.root === root && now.preview.alive()) return { url: now.preview.url, version: "app", app: true };
      const page = root && pageIn(root);
      if (!root || (!page && !launch)) {
        this.closeLook(runId);
        return null;
      }
      if (launch || now?.root !== root || now.page !== page || !now.preview.alive()) {
        this.closeLook(runId);
        this.looks.set(runId, { root, page: page ?? "", app: Boolean(launch), preview: launch ? await runProgram(root, launch, true) : await servePage(root, page!) });
        // Few runs can be on screen at once.
        for (const old of [...this.looks.keys()].slice(0, -4)) this.closeLook(old);
      }
      return { url: this.looks.get(runId)!.preview.url, version: launch ? "app" : versionOf(root), app: Boolean(launch) };
    });
    this.queue = next.catch(() => { });
    return next;
  }

  /** Must come before a run's folders are changed or removed: a running program holds its folder. */
  closeLook(runId: string): void {
    this.looks.get(runId)?.preview.close();
    this.looks.delete(runId);
  }

  async start(root: string, launch: string | null): Promise<string> {
    const running = this.open.get(root);
    if (running?.alive()) return running.url;
    const page = pageIn(root);
    if (!launch && !page) throw new Error(`This project has no web page to open. Its files are in ${root}.`);
    const preview = launch ? await runProgram(root, launch) : await servePage(root, page!);
    this.open.set(root, preview);
    return preview.url;
  }

  closeAll(): void {
    for (const p of this.open.values()) p.close();
    this.open.clear();
    for (const id of [...this.looks.keys()]) this.closeLook(id);
  }
}
