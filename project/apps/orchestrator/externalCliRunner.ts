import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { buildStructuredCliArgv } from "./cliAdapters.js";
import { discoverAgents, resolveOfficialCliLaunch } from "./discovery.js";
import type { OpenCodeRunner } from "./opencode.js";
import { redactSecrets } from "./redact.js";
import { hashRevision, type RelayStore } from "./store.js";
import { inspectGitRepo } from "./worktrees.js";

export type ExternalCliProvider = "opencode" | "codex" | "claude-code";

export interface ExternalCliRequest {
  runId: string;
  taskId: string;
  projectRoot: string;
  worktreeId?: string;
  worktreePath: string;
  role: "manager" | "builder" | "reviewer";
  provider: ExternalCliProvider;
  modelId: string;
  prompt: string;
  /** Fail-closed default: false. Explicit user opt-in required for any subscription or paid CLI! */
  userOptInPaidOrSubscription?: boolean;
  /** When pinned is true,Relay refuses silent fallback on denial/missing/cooldown. */
  pinned?: boolean;
  timeoutMs?: number;
  /** Test fixture seam ONLY — never exposed to untrusted RPC inputs. */
  fixtureOverride?: { command: string; args: string[]; label: string };
  onChunk?: (chunk: string) => void;
}

export interface ExternalCliResult {
  status:
    | "awaiting_patch_approval"
    | "completed"
    | "blocked_policy_gate"
    | "missing"
    | "cooldown"
    | "blocked_scope"
    | "cancelled"
    | "timed_out"
    | "failed";
  provider: ExternalCliProvider;
  modelId: string;
  role: "manager" | "builder" | "reviewer";
  executionSource: "live_cli" | "fixture" | "not_spawned";
  spawned: boolean;
  pinned: boolean;
  resolvedCommand: string | null;
  output: string;
  proposedFiles: Array<{ relPath: string; newContent: string }>;
  durationMs: number;
  error: string | null;
}

const SAFE_MODEL_RE = /^[a-zA-Z0-9._:/-]+$/;

export function buildSafeCliEnv(): NodeJS.ProcessEnv {
  const allow = [
    "PATH",
    "SystemRoot",
    "SystemDrive",
    "WINDIR",
    "COMSPEC",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "PATHEXT",
    "LANG",
    "OS",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const k of allow) {
    if (process.env[k]) env[k] = process.env[k];
  }
  return env;
}

function validateWorktreeScope(rawPath: string): { ok: true; canonical: string } | { ok: false; error: string } {
  const clean = rawPath.trim().replace(/^\\\\\?\\/, "");
  if (!clean || clean.includes("\0")) return { ok: false, error: "Invalid worktreePath." };
  try {
    const resolved = fs.realpathSync(clean).replace(/^\\\\\?\\/, "");
    if (!fs.statSync(resolved).isDirectory()) return { ok: false, error: "worktreePath must be a directory." };
    if (path.dirname(resolved) === resolved) return { ok: false, error: "Refusing to run CLI at filesystem root." };
    return { ok: true, canonical: resolved };
  } catch (err) {
    return { ok: false, error: `Worktree inaccessible: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function killTreeAndWait(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    const timer = setTimeout(finish, 800);
    child.once("close", () => {
      clearTimeout(timer);
      finish();
    });
    if (process.platform === "win32") {
      try {
        const tk = spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true, stdio: "ignore" });
        tk.once("close", () => {});
      } catch {
        // Fallback below.
      }
    }
    try {
      child.kill();
    } catch {
      clearTimeout(timer);
      finish();
    }
  });
}

function parseJsonlChunk(provider: ExternalCliProvider, rawLine: string): string {
  const trimmed = rawLine.trim();
  if (!trimmed) return "";
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (provider === "codex") {
      // `codex exec --json` emits item.completed / message / delta style JSONL objects.
      const item = obj.item as { type?: unknown; text?: unknown; content?: Array<{ text?: unknown }> } | undefined;
      if (item?.type === "reasoning") return "";
      if (typeof item?.text === "string") return item.text;
      if (Array.isArray(item?.content)) {
        return item.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("");
      }
      if (typeof obj.text === "string") return obj.text;
      if (typeof obj.delta === "string") return obj.delta;
      return "";
    }
    if (provider === "claude-code") {
      // `claude -p --output-format stream-json` emits assistant/result JSONL objects.
      // The final "result" repeats the last message, so the run takes it instead of adding it (see finalResult).
      if (typeof obj.result === "string") return "";
      const msg = obj.message as { content?: Array<{ text?: unknown }> } | undefined;
      if (Array.isArray(msg?.content)) {
        return msg.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("");
      }
      if (typeof obj.text === "string") return obj.text;
      return "";
    }
    return "";
  } catch {
    return trimmed;
  }
}

/** Claude Code ends with one line holding its complete answer. */
function finalResult(provider: ExternalCliProvider, rawLine: string): string | null {
  if (provider !== "claude-code" || !rawLine.includes('"result"')) return null;
  try {
    const obj = JSON.parse(rawLine) as { result?: unknown };
    return typeof obj.result === "string" && obj.result.trim() ? obj.result : null;
  } catch {
    return null;
  }
}

export interface CliStatus { installed: boolean; /** Null when the tool did not say. */ signedIn: boolean | null }

/** Asks the tool itself whether someone is signed in. Sends no prompt and reads no credentials. */
export async function cliStatus(provider: "codex" | "claude-code"): Promise<CliStatus> {
  const agentId = provider === "codex" ? "codex" : "claude-cli";
  const launch = resolveOfficialCliLaunch(agentId, discoverAgents().agents.find((a) => a.id === agentId)?.executablePath ?? null);
  if (!launch.command) return { installed: false, signedIn: null };
  const { command, prefixArgs } = launch;
  return new Promise((resolve) => {
    execFile(command, [...prefixArgs, ...(provider === "codex" ? ["login", "status"] : ["auth", "status"])],
      { env: buildSafeCliEnv(), windowsHide: true, timeout: 15_000 }, (err, stdout, stderr) => {
        const said = /"loggedIn"\s*:\s*(true|false)/.exec(stdout)?.[1];
        const signedIn = said ? said === "true" : /not logged in/i.test(stdout + stderr) ? false : provider === "codex" && !err ? true : null;
        resolve({ installed: true, signedIn });
      });
  });
}

function extractSimpleProposedFiles(output: string): Array<{ relPath: string; newContent: string }> {
  const out: Array<{ relPath: string; newContent: string }> = [];
  const re = /```[^\r\n`]*?\b(?:path|file)=([^\s`]+)[^\r\n]*\r?\n([\s\S]*?)```/gi;
  for (const m of output.matchAll(re)) {
    const rel = m[1]?.trim();
    const content = m[2];
    if (!rel || content === undefined) continue;
    // Block obvious traversal / secret filenames immediately.
    if (rel.includes("..") || path.isAbsolute(rel) || /(^|[\\/])\.env/i.test(rel)) continue;
    out.push({ relPath: rel, newContent: content.endsWith("\n") ? content : `${content}\n` });
  }
  return out;
}

/**
 * Permission-gated managed external CLI runner (Codex CLI, Claude Code CLI, OpenCode).
 * Fails CLOSED by default — never spawns paid/subscription routes without explicit user opt-in,
 * never bypasses OpenCode cooldowns, never uses shell interpolation, and always stops for patch approval.
 */
export class ExternalCliRunner {
  private readonly active = new Map<string, { cancel: () => void }>();

  constructor(private readonly opencodeRunner?: OpenCodeRunner) {}

  cancel(runId: string): boolean {
    const hit = this.active.get(runId);
    if (!hit) return false;
    hit.cancel();
    return true;
  }

  cancelAll(): void {
    for (const entry of this.active.values()) entry.cancel();
  }

  async run(store: RelayStore, req: ExternalCliRequest): Promise<ExternalCliResult> {
    const t0 = Date.now();
    const pinned = Boolean(req.pinned);

    const recordAndReturn = (res: Omit<ExternalCliResult, "durationMs">): ExternalCliResult => {
      const full: ExternalCliResult = { ...res, durationMs: Date.now() - t0 };
      const revHash = hashRevision({ runId: req.runId, provider: req.provider, modelId: req.modelId });
      store.saveWorkflow({
        id: req.runId,
        title: `CLI (${req.role} · ${req.provider}): ${req.prompt.slice(0, 72)}`,
        projectRoot: req.projectRoot,
        inputJson: JSON.stringify({
          worktreeId: req.worktreeId ?? null,
          provider: req.provider,
          modelId: req.modelId,
          pinned,
        }),
        graphJson: JSON.stringify({
          kind: "external_cli_run",
          executionSource: full.executionSource,
          spawned: full.spawned,
          resolvedCommand: full.resolvedCommand,
          error: full.error,
        }),
        status: full.status,
        activeNodeId: req.role,
        approvedFailover: false,
        pendingSideEffect: full.status === "awaiting_patch_approval",
      });
      store.recordAction({
        workflowId: req.runId,
        idempotencyKey: `extcli:${req.runId}:${req.provider}:${req.role}`,
        actionType: `external_cli_${req.role}`,
        provider: req.provider,
        modelId: req.modelId,
        status:
          full.status === "completed" || full.status === "awaiting_patch_approval"
            ? "completed"
            : full.status === "blocked_policy_gate" || full.status === "blocked_scope" || full.status === "cooldown"
              ? "blocked"
              : "failed",
        detail: redactSecrets(full.error ?? full.output.slice(0, 400)),
        revisionHash: revHash,
      });
      store.appendEvent({
        workflowId: req.runId,
        level: full.status === "failed" || full.status === "timed_out" ? "error" : full.spawned ? "info" : "warn",
        source: "workflow",
        code: `external_cli_${full.status}`,
        message: `[${full.executionSource} · ${req.provider}/${req.modelId}${pinned ? " · pinned" : ""}] ${full.error ?? `Finished (${full.proposedFiles.length} proposed file(s))`}`,
      });
      return full;
    };

    if (!SAFE_MODEL_RE.test(req.modelId)) {
      return recordAndReturn({
        status: "blocked_policy_gate",
        provider: req.provider,
        modelId: req.modelId,
        role: req.role,
        executionSource: "not_spawned",
        spawned: false,
        pinned,
        resolvedCommand: null,
        output: "",
        proposedFiles: [],
        error: `Unsafe model identifier "${req.modelId}".`,
      });
    }

    // 1. Validate isolated worktree scope BEFORE spawning anything!
    const wtCheck = validateWorktreeScope(req.worktreePath);
    if (!wtCheck.ok) {
      return recordAndReturn({
        status: "blocked_scope",
        provider: req.provider,
        modelId: req.modelId,
        role: req.role,
        executionSource: "not_spawned",
        spawned: false,
        pinned,
        resolvedCommand: null,
        output: "",
        proposedFiles: [],
        error: wtCheck.error,
      });
    }
    if (req.worktreeId) {
      const wt = store.listWorktrees().find((w) => String(w.id) === req.worktreeId);
      if (!wt) {
        return recordAndReturn({
          status: "blocked_scope",
          provider: req.provider,
          modelId: req.modelId,
          role: req.role,
          executionSource: "not_spawned",
          spawned: false,
          pinned,
          resolvedCommand: null,
          output: "",
          proposedFiles: [],
          error: `Worktree "${req.worktreeId}" not found.`,
        });
      }
      const gitNow = inspectGitRepo(wtCheck.canonical);
      if (!gitNow.isGitRepo || gitNow.headSha !== String(wt.baseHeadSha)) {
        return recordAndReturn({
          status: "blocked_scope",
          provider: req.provider,
          modelId: req.modelId,
          role: req.role,
          executionSource: "not_spawned",
          spawned: false,
          pinned,
          resolvedCommand: null,
          output: "",
          proposedFiles: [],
          error: `Worktree "${req.worktreeId}" is stale relative to recorded base HEAD.`,
        });
      }
    }

    // 2. OpenCode: strictly keep existing cooldown & strict deny-all runner intact!
    if (req.provider === "opencode" && !req.fixtureOverride) {
      const rt = this.opencodeRunner?.getRuntimeStatus();
      if (rt?.state === "cooldown") {
        return recordAndReturn({
          status: "cooldown",
          provider: "opencode",
          modelId: req.modelId,
          role: req.role,
          executionSource: "not_spawned",
          spawned: false,
          pinned,
          resolvedCommand: null,
          output: "",
          proposedFiles: [],
          error: `OpenCode is in HTTP 429 cooldown (${rt.lastError ?? "free-limit"}). No retry attempted.`,
        });
      }
      if (!this.opencodeRunner) {
        return recordAndReturn({
          status: "missing",
          provider: "opencode",
          modelId: req.modelId,
          role: req.role,
          executionSource: "not_spawned",
          spawned: false,
          pinned,
          resolvedCommand: null,
          output: "",
          proposedFiles: [],
          error: "OpenCodeRunner not initialized.",
        });
      }
      const ocRes = await this.opencodeRunner.runPrompt({
        requestId: req.runId,
        agent: "opencode",
        modelId: req.modelId,
        prompt: req.prompt,
        timeoutMs: Math.min(Math.max(req.timeoutMs ?? 60_000, 1_500), 120_000),
      });
      const files = extractSimpleProposedFiles(ocRes.output);
      return recordAndReturn({
        status:
          ocRes.status === "completed"
            ? files.length > 0
              ? "awaiting_patch_approval"
              : "completed"
            : ocRes.status === "cancelled"
              ? "cancelled"
              : ocRes.status === "timeout"
                ? "timed_out"
                : /429|free-limit|cooldown/i.test(ocRes.error ?? "")
                  ? "cooldown"
                  : "failed",
        provider: "opencode",
        modelId: req.modelId,
        role: req.role,
        executionSource: "live_cli",
        spawned: true,
        pinned,
        resolvedCommand: "OpenCodeRunner (strict deny-all)",
        output: redactSecrets(ocRes.output),
        proposedFiles: files,
        error: ocRes.error ? redactSecrets(ocRes.error) : null,
      });
    }

    // 3. Fail-closed gate for subscription/paid CLI routes (Codex & Claude Code)!
    if (req.userOptInPaidOrSubscription !== true) {
      return recordAndReturn({
        status: "blocked_policy_gate",
        provider: req.provider,
        modelId: req.modelId,
        role: req.role,
        executionSource: "not_spawned",
        spawned: false,
        pinned,
        resolvedCommand: null,
        output: "",
        proposedFiles: [],
        error: `Fail-closed gate: ${req.provider} requires explicit user opt-in for subscription or paid usage before spawning. Zero quota spent.`,
      });
    }

    // 4. Resolve safe direct command + fixed argv (NO shell interpolation!).
    let command: string;
    let args: string[];
    let executionSource: "live_cli" | "fixture" = "live_cli";
    if (req.fixtureOverride) {
      command = req.fixtureOverride.command;
      args = req.fixtureOverride.args;
      executionSource = "fixture";
    } else {
      const agents = discoverAgents().agents;
      const agentId = req.provider === "codex" ? "codex" : "claude-cli";
      const found = agents.find((a) => a.id === agentId);
      const launch = resolveOfficialCliLaunch(agentId, found?.executablePath ?? null);
      if (!launch.command) {
        return recordAndReturn({
          status: "missing",
          provider: req.provider,
          modelId: req.modelId,
          role: req.role,
          executionSource: "not_spawned",
          spawned: false,
          pinned,
          resolvedCommand: launch.shimPath,
          output: "",
          proposedFiles: [],
          error:
            launch.resolutionKind === "missing"
              ? `${req.provider} CLI is not installed on PATH.`
              : `Found ${launch.shimPath} shim, but could not resolve official binary/JS entrypoint safely without shell execution.`,
        });
      }
      const built = buildStructuredCliArgv(req.provider === "codex" ? "codex" : "claude-code", { modelId: req.modelId });
      if (!built.ok) {
        return recordAndReturn({
          status: "failed", provider: req.provider, modelId: req.modelId, role: req.role, executionSource: "not_spawned",
          spawned: false, pinned, resolvedCommand: launch.shimPath, output: "", proposedFiles: [], error: built.reason,
        });
      }
      command = launch.command;
      // The prompt goes through stdin: Windows limits a command line to about 32,000 characters.
      args = [...launch.prefixArgs, ...built.argv, ...(req.provider === "codex" ? ["-"] : [])];
    }

    const timeoutMs = Math.min(Math.max(req.timeoutMs ?? 60_000, 1_500), 120_000);
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: wtCheck.canonical,
        stdio: [executionSource === "live_cli" ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
        env: buildSafeCliEnv(),
      });
      // A tool that exits early closes the pipe. Its exit code tells the story.
      child.stdin?.on("error", () => { });
      child.stdin?.end(redactSecrets(req.prompt));
    } catch (err) {
      return recordAndReturn({
        status: "failed",
        provider: req.provider,
        modelId: req.modelId,
        role: req.role,
        executionSource,
        spawned: false,
        pinned,
        resolvedCommand: command,
        output: "",
        proposedFiles: [],
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }

    let cancelled = false;
    let timedOut = false;
    let outputBuf = "";
    let stderrBuf = "";
    const rl = readline.createInterface({ input: child.stdout! });

    rl.on("line", (line) => {
      const whole = finalResult(req.provider, line);
      if (whole !== null) {
        outputBuf = redactSecrets(whole).slice(-64_000);
        return;
      }
      const piece = redactSecrets(parseJsonlChunk(req.provider, line));
      if (!piece) return;
      outputBuf += piece;
      if (outputBuf.length > 64_000) outputBuf = outputBuf.slice(-64_000);
      req.onChunk?.(piece);
    });
    child.stderr?.on("data", (d) => {
      stderrBuf += redactSecrets(String(d));
      if (stderrBuf.length > 4_000) stderrBuf = stderrBuf.slice(-4_000);
    });

    const cancelNow = () => {
      if (cancelled) return;
      cancelled = true;
      void killTreeAndWait(child);
    };
    this.active.set(req.runId, { cancel: cancelNow });
    const timer = setTimeout(() => {
      timedOut = true;
      void killTreeAndWait(child);
    }, timeoutMs);

    const exitCode = await new Promise<number | null>((resolve) => {
      child.once("close", (code) => resolve(code));
      child.once("error", () => resolve(null));
    });
    clearTimeout(timer);
    this.active.delete(req.runId);
    rl.close();
    await killTreeAndWait(child);

    if (cancelled) {
      return recordAndReturn({
        status: "cancelled",
        provider: req.provider,
        modelId: req.modelId,
        role: req.role,
        executionSource,
        spawned: true,
        pinned,
        resolvedCommand: command,
        output: redactSecrets(outputBuf),
        proposedFiles: [],
        error: "External CLI run cancelled by user.",
      });
    }
    if (timedOut) {
      return recordAndReturn({
        status: "timed_out",
        provider: req.provider,
        modelId: req.modelId,
        role: req.role,
        executionSource,
        spawned: true,
        pinned,
        resolvedCommand: command,
        output: redactSecrets(outputBuf),
        proposedFiles: [],
        error: `External CLI run timed out after ${timeoutMs}ms.`,
      });
    }
    if (exitCode !== 0) {
      return recordAndReturn({
        status: "failed",
        provider: req.provider,
        modelId: req.modelId,
        role: req.role,
        executionSource,
        spawned: true,
        pinned,
        resolvedCommand: command,
        output: redactSecrets(outputBuf),
        proposedFiles: [],
        error: redactSecrets(stderrBuf.trim() || `CLI exited with code ${exitCode ?? "unknown"}.`),
      });
    }

    const files = extractSimpleProposedFiles(outputBuf);
    return recordAndReturn({
      status: files.length > 0 ? "awaiting_patch_approval" : "completed",
      provider: req.provider,
      modelId: req.modelId,
      role: req.role,
      executionSource,
      spawned: true,
      pinned,
      resolvedCommand: command,
      output: redactSecrets(outputBuf),
      proposedFiles: files,
      error: null,
    });
  }
}
