import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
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

/** Runs the merged program itself, without credentials in its environment. */
async function runProgram(root: string, command: string): Promise<Preview> {
  const file = entryFile(root, command);
  if (!file || !existsSync(path.join(root, file))) throw new Error(`The project's start file was not found. Try ${command} in ${root}.`);
  const port = await freePort();
  const child = spawn(process.execPath, [file], {
    cwd: root, shell: false, windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TEMP: process.env.TEMP, TMP: process.env.TMP, PORT: String(port), NO_COLOR: "1" },
  });
  let errors = "";
  child.stderr.on("data", (d: Buffer) => (errors = (errors + d.toString()).slice(-2_000)));
  let ended = false;
  child.once("exit", () => (ended = true)).once("error", () => (ended = true));
  const close = () => {
    if (ended || !child.pid) return;
    if (process.platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
    else child.kill("SIGKILL");
  };
  for (const until = Date.now() + 8_000; Date.now() < until && !ended;) {
    if (await listening(port)) return { url: `http://localhost:${port}/`, alive: () => !ended, close };
    await new Promise((r) => setTimeout(r, 150));
  }
  close();
  throw new Error(`The project did not open a page. ${redactSecrets(errors).slice(-600)}`.trim());
}

/** Merged projects that are open for a look. They stop when Relay's helper stops. */
export class ProjectPreviews {
  private readonly open = new Map<string, Preview>();

  async start(root: string, launch: string | null): Promise<string> {
    const running = this.open.get(root);
    if (running?.alive()) return running.url;
    const page = PAGES.find((p) => existsSync(path.join(root, p)));
    if (!launch && !page) throw new Error(`This project has no web page to open. Its files are in ${root}.`);
    const preview = launch ? await runProgram(root, launch) : await servePage(root, page!);
    this.open.set(root, preview);
    return preview.url;
  }

  closeAll(): void {
    for (const p of this.open.values()) p.close();
    this.open.clear();
  }
}
