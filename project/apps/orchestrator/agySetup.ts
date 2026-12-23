import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverAgents } from "./discovery.js";
import { buildSafeCliEnv } from "./externalCliRunner.js";
import { redactSecrets } from "./redact.js";

/** Google's own installer. It checks the download against a published checksum and needs no administrator rights. */
export const AGY_INSTALLER_URL = "https://antigravity.google/cli/install.ps1";

type StepState = "idle" | "running" | "failed";
export interface AgyStatus {
  installed: boolean;
  /** Null when the tool did not say. */
  signedIn: boolean | null;
  /** Shown so that people can see whose plan would be used. */
  account: string | null;
  models: { id: string; label: string }[];
  canInstall: boolean;
  step: { name: "install" | "login" | null; state: StepState; detail: string };
}
interface Ran { code: number | null; output: string }
export interface AgySetupDeps {
  platform?: NodeJS.Platform;
  findAgy?: () => string | null;
  run?: (command: string, args: string[], timeoutMs: number) => Promise<Ran>;
  download?: (url: string) => Promise<string>;
}

const runFile = (command: string, args: string[], timeoutMs: number): Promise<Ran> =>
  new Promise((resolve) => {
    const child = execFile(command, args, { env: buildSafeCliEnv(), windowsHide: true, timeout: timeoutMs, maxBuffer: 2_000_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === "number" ? err.code : null) : 0, output: `${stdout}\n${stderr}`.trim() }));
    child.stdin?.end();
    // A timeout ends only the direct child, so anything it started is stopped too.
    if (process.platform === "win32") {
      const t = setTimeout(() => { if (child.pid && child.exitCode === null) spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true, stdio: "ignore" }).on("error", () => { }); }, Math.max(timeoutMs - 500, 0));
      child.once("exit", () => clearTimeout(t));
    }
  });

async function downloadScript(url: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok || new URL(res.url).origin !== new URL(url).origin) throw new Error(`Google's installer could not be downloaded (HTTP ${res.status}).`);
  return res.text();
}

/** Each line of `agy models` is an id, a tab and a name. */
export const parseAgyModels = (text: string) =>
  text.split(/\r?\n/).flatMap((line) => {
    const m = /^([a-z0-9][a-z0-9._-]*)\t(.+)$/.exec(line.trim());
    return m ? [{ id: m[1]!, label: m[2]!.trim() }] : [];
  });

/** Installs Antigravity's command-line tool and starts its own sign-in. Both happen only when the user asks. */
export class AgySetup {
  private step: AgyStatus["step"] = { name: null, state: "idle", detail: "" };
  private readonly platform: NodeJS.Platform;
  private readonly findAgy: () => string | null;
  private readonly run: NonNullable<AgySetupDeps["run"]>;
  private readonly download: NonNullable<AgySetupDeps["download"]>;

  constructor(d: AgySetupDeps = {}) {
    this.platform = d.platform ?? process.platform;
    this.findAgy = d.findAgy ?? (() => discoverAgents().agents.find((a) => a.id === "agy")?.executablePath ?? null);
    this.run = d.run ?? runFile;
    this.download = d.download ?? downloadScript;
  }

  /** Sends no prompt, so it uses none of the user's plan. */
  async status(): Promise<AgyStatus> {
    const exe = this.findAgy();
    const base = { canInstall: this.platform === "win32", step: { ...this.step } };
    if (!exe) return { ...base, installed: false, signedIn: null, account: null, models: [] };
    const login = await this.run(exe, ["login", "--status"], 12_000);
    const signedIn = login.code === 0 ? true : login.code === 1 ? false : null;
    const account = signedIn ? /signed in as (\S+@\S+)/i.exec(login.output)?.[1] ?? null : null;
    const models = signedIn ? parseAgyModels((await this.run(exe, ["models"], 25_000)).output) : [];
    return { ...base, installed: true, signedIn, account, models };
  }

  install(): { started: boolean; done: Promise<void> } {
    if (this.platform !== "win32") throw new Error("Relay can install Antigravity's tool only on Windows. Follow the steps at antigravity.google/docs/getting-started.");
    if (this.findAgy()) return { started: false, done: Promise.resolve() };
    return this.begin("install", "Downloading and installing. This can take a few minutes.", async () => {
      const script = await this.download(AGY_INSTALLER_URL);
      const dir = mkdtempSync(path.join(os.tmpdir(), "relay-agy-install-"));
      try {
        const file = path.join(dir, "install.ps1");
        writeFileSync(file, script);
        const shell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        const r = await this.run(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], 600_000);
        if (r.code !== 0 || !this.findAgy()) throw new Error(`The installer did not finish. ${redactSecrets(r.output).slice(-400)}`.trim());
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });
  }

  /** Google's page opens in the browser. Relay never sees the password or the token. */
  login(): { started: boolean; done: Promise<void> } {
    const exe = this.findAgy();
    if (!exe) throw new Error("Install Antigravity's tool first.");
    return this.begin("login", "Finish signing in on the page that opened in your browser.", async () => {
      const r = await this.run(exe, ["login"], 300_000);
      if (r.code !== 0) throw new Error("Sign-in did not finish. Try again, or run agy login in a terminal.");
    });
  }

  private begin(name: "install" | "login", detail: string, work: () => Promise<void>): { started: boolean; done: Promise<void> } {
    if (this.step.state === "running") return { started: false, done: Promise.resolve() };
    this.step = { name, state: "running", detail };
    const done = work().then(
      () => { this.step = { name: null, state: "idle", detail: "" }; },
      (err: unknown) => { this.step = { name, state: "failed", detail: err instanceof Error ? err.message : String(err) }; },
    );
    return { started: true, done };
  }
}
