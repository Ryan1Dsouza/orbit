import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { claudeReviewLink } from "./claudeDesktop.js";
import { linkCommand } from "./openLink.js";
import { ProjectPreviews } from "./projectPreview.js";

const dirs: string[] = [];
const previews = new ProjectPreviews();
afterEach(() => {
  previews.closeAll();
  dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
});
function project(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-preview-"));
  dirs.push(root);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}
const raw = (url: string, p: string, host?: string) => new Promise<number>((resolve, reject) => {
  const u = new URL(url);
  http.get({ host: "127.0.0.1", port: u.port, path: p, headers: { host: host ?? u.host } }, (r) => { r.resume(); resolve(r.statusCode!); }).on("error", reject);
});

it("serves a plain page and its modules, but no hidden or outside files", async () => {
  const url = await previews.start(project({ "index.html": "<h1>Tips</h1>", "calc.mjs": "export {}", ".env": "KEY=1", ".git/config": "x" }), null);
  expect(await (await fetch(url)).text()).toBe("<h1>Tips</h1>");
  expect((await fetch(url + "calc.mjs")).headers.get("content-type")).toContain("text/javascript");
  for (const p of ["/.env", "/%2eenv", "/.git/config", "/../../x", "/..%5c..%5cx", "/missing.js"]) expect([p, await raw(url, p)]).toEqual([p, 404]);
  expect(await raw(url, "/", "evil.example")).toBe(403);
});

it("finds a page in public and the files beside it", async () => {
  const url = await previews.start(project({ "public/index.html": "page", "public/style.css": "a{}", "src/ui.js": "1" }), null);
  expect(await (await fetch(url)).text()).toBe("page");
  expect([await raw(url, "/style.css"), await raw(url, "/src/ui.js")]).toEqual([200, 200]);
});

it("starts a project that has its own server, once", async () => {
  const root = project({ "server.mjs": 'import http from "node:http"; http.createServer((q, s) => s.end("from server")).listen(process.env.PORT);' });
  const url = await previews.start(root, "node server.mjs");
  expect(await (await fetch(url)).text()).toBe("from server");
  expect(await previews.start(root, "node server.mjs")).toBe(url);
});

it("says so when there is nothing to open", async () => {
  await expect(previews.start(project({ "a.mjs": "" }), null)).rejects.toThrow(/no web page/);
});

it("opens links without Explorer and only the kinds Relay uses", () => {
  const c = linkCommand(claudeReviewLink(), "win32")!;
  expect(c.command).toMatch(/rundll32\.exe$/);
  expect(c.args.at(-1)).toBe(claudeReviewLink());
  for (const bad of ["file:///C:/x.exe", "https://evil.example/", "http://localhost.evil.example/"]) expect(linkCommand(bad, "win32")).toBeNull();
});

it("follows a run's page: new files change the version, a new folder replaces the old one", async () => {
  const draft = project({ "index.html": "one", "node_modules/x/a.js": "1" });
  const first = (await previews.look("r", draft))!;
  expect((await previews.look("r", draft))).toEqual(first);
  fs.writeFileSync(path.join(draft, "index.html"), "second");
  const second = (await previews.look("r", draft))!;
  expect([second.url, second.version === first.version]).toEqual([first.url, false]);
  expect(await (await fetch(second.url)).text()).toBe("second");
  const combined = (await previews.look("r", project({ "index.html": "combined" })))!;
  expect(await (await fetch(combined.url)).text()).toBe("combined");
  await expect(fetch(first.url)).rejects.toThrow();
  expect(await previews.look("r", project({ "a.mjs": "" }))).toBeNull();
  await expect(fetch(combined.url)).rejects.toThrow();
});

it("runs a program for a look only when asked, keeps it, and stops it before its folder is needed", async () => {
  const root = project({ "index.html": "files", "server.mjs": 'import fs from "node:fs"; import http from "node:http"; http.createServer((q, s) => { fs.writeFileSync(process.env.DATA_DIR + "/n", "x"); s.end(q.url === "/dir" ? process.env.DATA_DIR : "app"); }).listen(process.env.PORT);' });
  expect(await (await fetch((await previews.look("r", root))!.url)).text()).toBe("files");
  const app = (await previews.look("r", root, "node server.mjs"))!;
  expect(await (await fetch(app.url)).text()).toBe("app");
  expect(await previews.look("r", root)).toEqual(app);
  const data = await (await fetch(app.url + "dir")).text();
  expect([fs.readdirSync(root).sort(), fs.existsSync(path.join(data, "n"))]).toEqual([["index.html", "server.mjs"], true]);
  previews.closeLook("r");
  await expect(fetch(app.url)).rejects.toThrow();
  expect(fs.existsSync(data)).toBe(false);
  fs.rmSync(root, { recursive: true });
});
