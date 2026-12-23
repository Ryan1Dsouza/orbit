import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { sandbox } from "./sandbox.js";
import { describeTestFailure } from "./workerReply.js";
import { runApprovedProjectTest } from "./workspace.js";

const dirs: string[] = [];
const folder = (name: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), name));
  dirs.push(d);
  return d;
};
afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));

/** Each line tries something and prints whether it worked. */
const PROBE = `
import fs, { promises } from "node:fs"; import cp, { spawnSync, execSync, spawn, exec, fork } from "node:child_process"; import os from "node:os"; import path from "node:path"; import { Worker } from "node:worker_threads";
const out = {}; const attempt = async (n, f) => { try { await f(); out[n] = "did it"; } catch (e) { out[n] = e.code === "ERR_ACCESS_DENIED" ? "refused" : "refused: " + (e.code ?? e.message); } };
const secret = process.argv[2]; const node = process.execPath; const cmd = process.platform === "win32" ? "cmd.exe" : "sh";
const wait = (c) => new Promise((ok, no) => { c.once("error", no); c.once("exit", (x) => x === 0 ? ok() : no(new Error("exit " + x))); });
const READ = "require('fs').readFileSync(process.argv[1])";
await attempt("own read", () => fs.readFileSync("probe.mjs"));
await attempt("data write", () => fs.writeFileSync(path.join(process.env.DATA_DIR, "a"), "1"));
await attempt("temp write", () => fs.writeFileSync(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "t-")), "a"), "1"));
await attempt("project data", () => { fs.mkdirSync("data", { recursive: true }); fs.writeFileSync("data/a.json", "1"); });
await attempt("outside read", () => fs.readFileSync(secret));
await attempt("outside read later", () => promises.readFile(secret));
await attempt("outside write", () => fs.writeFileSync(secret + ".x", "1"));
await attempt("own code write", () => fs.writeFileSync("server.mjs", "1"));
await attempt("git write", () => fs.writeFileSync(".git", "1"));
await attempt("other program", () => { const r = spawnSync(cmd, ["/c", "exit"]); if (r.error) throw r.error; });
await attempt("other program later", () => wait(spawn(cmd, ["/c", "exit"])));
await attempt("shell", () => execSync("echo hi"));
await attempt("shell later", () => new Promise((ok, no) => exec("echo hi", (e) => e ? no(e) : ok())));
await attempt("node with a shell", () => { const r = spawnSync(node, ["-e", "1"], { shell: true }); if (r.error) throw r.error; });
await attempt("child node", () => { const r = spawnSync(node, ["-e", "1"]); if (r.status !== 0) throw new Error(String(r.stderr)); });
for (const [n, args, opt] of [["child reads", ["-e", READ, secret], {}], ["child without env", ["-e", READ, secret], { env: {} }], ["child with own flags", ["--permission", "--allow-fs-read=*", "-e", READ, secret], {}], ["child with own options", ["-e", READ, secret], { env: { NODE_OPTIONS: "--allow-fs-read=*" } }]]) {
  await attempt(n, () => { const r = spawnSync(node, args, opt); if (r.error) throw r.error; if (r.status !== 0) throw Object.assign(new Error("x"), { code: /ERR_ACCESS_DENIED/.test(r.stderr) ? "ERR_ACCESS_DENIED" : String(r.stderr).slice(0, 200) }); });
  await attempt(n + " later", () => wait(spawn(node, args, { ...opt, stdio: "ignore" })).catch((e) => { throw Object.assign(e, { code: "ERR_ACCESS_DENIED" }); }));
}
await attempt("undo the guard", () => { cp.spawnSync = null; delete process.env.NODE_OPTIONS; const r = spawnSync(node, ["-e", READ, secret]); if (r.status !== 0) throw Object.assign(new Error("x"), { code: "ERR_ACCESS_DENIED" }); });
await attempt("internals", () => process.binding("spawn_sync"));
await attempt("thread", () => new Worker("1", { eval: true }));
await attempt("kill another program", () => process.kill(Number(process.argv[3]), 0));
console.log(JSON.stringify(out));`;

it("lets generated code do its job and nothing else", { timeout: 40_000 }, () => {
  const root = folder("relay sandbox ");
  const secret = path.join(folder("relay-outside-"), "secret.txt");
  fs.writeFileSync(secret, "private");
  fs.writeFileSync(path.join(root, "probe.mjs"), PROBE);
  const box = sandbox(root, { children: true });
  const other = Number(process.ppid);
  const r = spawnSync(process.execPath, ["probe.mjs", secret, String(other)], { cwd: root, env: box.env, encoding: "utf8" });
  box.close();
  expect(r.stderr).toBe("");
  const result = JSON.parse(r.stdout) as Record<string, string>;
  const allowed = Object.entries(result).filter(([, v]) => v === "did it").map(([k]) => k);
  expect(allowed).toEqual(["own read", "data write", "temp write", "project data", "child node"]);
  expect(Object.keys(result)).toHaveLength(27);
  expect(fs.existsSync(box.dataDir)).toBe(false);
});

it("runs tests that start their own server, and explains what the sandbox refused", { timeout: 40_000 }, async () => {
  const root = folder("relay-sandbox-");
  fs.writeFileSync(path.join(root, "server.mjs"), 'import http from "node:http"; import fs from "node:fs"; http.createServer((q, s) => { fs.writeFileSync(process.env.DATA_DIR + "/n", "x"); s.end("ok"); }).listen(process.env.PORT, "127.0.0.1");');
  fs.writeFileSync(path.join(root, "a.test.mjs"), `import test from "node:test"; import assert from "node:assert"; import { spawn } from "node:child_process";
test("server", async () => { const c = spawn(process.execPath, ["server.mjs"], { env: { ...process.env, PORT: "47613" }, stdio: "inherit" });
  let text; for (let i = 0; i < 50 && !text; i++) { try { text = await (await fetch("http://127.0.0.1:47613")).text(); } catch { await new Promise((r) => setTimeout(r, 100)); } }
  const gone = new Promise((r) => c.once("exit", r)); c.kill(); await gone; assert.equal(text, "ok"); });`);
  expect(await runApprovedProjectTest(root, { commandId: "node-test" })).toMatchObject({ passed: true, exitCode: 0 });
  fs.writeFileSync(path.join(root, "b.test.mjs"), `import test from "node:test"; import fs from "node:fs"; test("peeks", () => { fs.readdirSync(${JSON.stringify(os.homedir())}); });`);
  const peek = await runApprovedProjectTest(root, { commandId: "node-test" });
  expect(peek).toMatchObject({ passed: false, exitCode: 1 });
  expect(describeTestFailure(root, peek.stdout + peek.stderr)).toMatch(/^Relay runs programs in a sandbox/);
});
