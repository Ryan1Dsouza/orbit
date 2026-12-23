import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Runs before any generated code. Node's permission flags do the blocking; this closes what they leave open once
 * child processes are allowed (tests start their own server): only Node itself may be started, always under the same flags.
 */
const GUARD = `
import cp from "node:child_process"; import { syncBuiltinESMExports } from "node:module";
const locked = process.env.NODE_OPTIONS, node = process.execPath.toLowerCase(), own = new Set([process.pid, process.ppid]);
const refuse = (what) => { const e = new Error("Relay's sandbox does not allow this program to start " + what); e.code = "ERR_ACCESS_DENIED"; throw e; };
const isNode = (f) => { const s = String(f).toLowerCase(); return s === node || s === "node" || s === "node.exe"; };
const flags = (a) => a.some((x) => /^--?(?:permission|experimental-permission|allow-|no-permission|import|require|r$|env-file)/.test(String(x)));
const start = cp.ChildProcess.prototype.spawn;
cp.ChildProcess.prototype.spawn = function (o) {
  const args = Array.from(o?.args ?? []).map(String);
  if (!isNode(o?.file) || flags(args.slice(1))) refuse(String(o?.file));
  const env = Array.from(o.envPairs ?? []).filter((p) => !/^NODE_OPTIONS=/i.test(p));
  const r = start.call(this, { ...o, file: process.execPath, args, envPairs: [...env, "NODE_OPTIONS=" + locked] });
  if (this.pid) own.add(this.pid);
  return r;
};
const sync = cp.spawnSync, fileSync = cp.execFileSync;
const safe = (f, a, o) => {
  const list = Array.isArray(a) ? a.map(String) : []; const opt = { ...(Array.isArray(a) ? o : a ?? o) };
  if (!isNode(f) || opt.shell || flags(list)) refuse(String(f));
  return [process.execPath, list, { ...opt, shell: false, env: { ...(opt.env ?? process.env), NODE_OPTIONS: locked } }];
};
cp.spawnSync = (f, a, o) => sync(...safe(f, a, o));
cp.execFileSync = (f, a, o) => fileSync(...safe(f, a, o));
cp.execSync = (c) => refuse(String(c));
const kill = process.kill.bind(process);
process.kill = (pid, s) => (own.has(Number(pid)) ? kill(pid, s) : refuse("a signal to another program"));
for (const k of ["spawnSync", "execFileSync", "execSync"]) Object.defineProperty(cp, k, { writable: false, configurable: false });
Object.defineProperty(cp.ChildProcess.prototype, "spawn", { writable: false, configurable: false });
syncBuiltinESMExports();
`;

const supported = (flag: string) => process.allowedNodeEnvironmentFlags.has(flag);
/** Node 22.13 and newer. */
export const canSandbox = supported("--permission");

export interface Sandbox { env: Record<string, string>; dataDir: string; temp: string; close: () => void }

/**
 * The environment for running generated code: it reads its own folder and writes only to its data folder and a temporary
 * one. It gets no credentials. The internet stays reachable. This is Node's own lock-down, not a virtual machine.
 */
export function sandbox(rawRoot: string, options: { children?: boolean; /** Kept after closing; otherwise data is thrown away. */ dataDir?: string } = {}): Sandbox {
  const root = realpathSync.native(rawRoot);
  const temp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "relay-run-")));
  const dataDir = options.dataDir ?? temp;
  const slash = (p: string) => p.replaceAll("\\", "/");
  // Both spellings: Windows may name the same folder in a short form.
  const read = [...new Set([root, path.resolve(rawRoot), temp, dataDir])];
  const write = [...new Set([temp, dataDir, path.join(root, "data")])];
  const allow = (flag: string, paths: string[]) => paths.flatMap((p) => [`"--allow-fs-${flag}=${slash(p)}"`, `"--allow-fs-${flag}=${slash(p)}/*"`]);
  const flags = canSandbox ? [
    "--permission", ...allow("read", read), ...allow("write", write),
    ...(supported("--allow-net") ? ["--allow-net"] : []), ...(options.children ? ["--allow-child-process"] : []),
    "--disable-warning=ExperimentalWarning", "--disable-warning=SecurityWarning",
    `--import=data:text/javascript;base64,${Buffer.from(GUARD).toString("base64")}`,
  ] : [];
  const pass = (k: string) => (process.env[k] ? { [k]: process.env[k]! } : {});
  return {
    dataDir, temp,
    env: { ...pass("PATH"), ...pass("SYSTEMROOT"), TEMP: temp, TMP: temp, TMPDIR: temp, DATA_DIR: dataDir, NO_COLOR: "1", ...(flags.length ? { NODE_OPTIONS: flags.join(" ") } : {}) },
    close: () => {
      try {
        rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        // The system clears its temporary folder.
      }
    },
  };
}

/**
 * Does what `node --test` does, with every test file locked. The runner itself loads no project code. It stays outside,
 * because Node 26 hands its files an empty permission flag when the runner is locked too.
 */
const TEST_RUNNER = `
import { run } from "node:test"; import { spec } from "node:test/reporters";
process.env.NODE_OPTIONS = process.env.RELAY_LOCK; delete process.env.RELAY_LOCK;
run({ concurrency: true }).on("test:fail", (d) => { if (!d.todo) process.exitCode = 1; }).compose(new spec()).pipe(process.stdout);
`;
export function testCommand(box: Sandbox): { args: string[]; env: Record<string, string> } {
  const { NODE_OPTIONS, ...env } = box.env;
  if (!NODE_OPTIONS) return { args: ["--test"], env };
  // A file, not -e: Node repeats the runner's own arguments for every test file.
  const runner = path.join(box.temp, "relay-test-runner.mjs");
  writeFileSync(runner, TEST_RUNNER);
  return { args: [runner], env: { ...env, RELAY_LOCK: NODE_OPTIONS } };
}

/** Shown to the employee when their program ran into the sandbox. */
export const sandboxHint = (output: string) =>
  /ERR_ACCESS_DENIED/.test(output)
    ? "Relay runs programs in a sandbox. They may read the project, and write only inside process.env.DATA_DIR, os.tmpdir() or the project's data folder. They may start only process.execPath. Change the code to stay within that."
    : null;
