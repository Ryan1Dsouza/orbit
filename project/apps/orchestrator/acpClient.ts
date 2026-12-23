import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { probeAntigravityAcp } from "./acpAdapter.js";
import { redactSecrets } from "./redact.js";
import { hashRevision, type RelayStore } from "./store.js";
import { inspectGitRepo } from "./worktrees.js";

export const ACP_PROTOCOL_VERSION = 1;

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo: { name: string; version?: string; title?: string };
  agentCapabilities: Record<string, unknown>;
  authMethods: Array<Record<string, unknown>>;
  availableModels: string[];
}

export interface AcpRunRequest {
  runId: string;
  taskId: string;
  projectRoot: string;
  worktreeId?: string;
  worktreePath: string;
  role: "manager" | "builder" | "reviewer";
  modelId?: string;
  prompt: string;
  /** Shown in History instead of the start of the prompt. */
  title?: string;
  timeoutMs?: number;
  /** Lets the agent change files inside worktreePath. Commands and anything outside stay refused. */
  editFiles?: boolean;
  /** Test seam ONLY — production uses probed `agy` binary with fixed argv ["acp"]. */
  executableOverride?: { command: string; args: string[] };
  onUpdate?: (ev: { type: "progress" | "chunk" | "permission_denied" | "file"; text: string; /** Set for "file": its path in the project. */ path?: string }) => void;
}

export interface AcpRunResult {
  status:
    | "completed"
    | "cancelled"
    | "timed_out"
    | "unavailable"
    | "blocked_scope"
    | "blocked_model"
    | "blocked_permission"
    | "failed";
  sessionKind: "managed_acp_session" | "none";
  acpSessionId: string | null;
  protocolVersion: number | null;
  agentInfo: { name: string; version?: string } | null;
  availableModels: string[];
  selectedModelId: string | null;
  output: string;
  deniedRequests: string[];
  durationMs: number;
  error: string | null;
}

/** Antigravity reports a used-up limit as a normal answer. Null when the answer is something else. */
export function usageLimit(output: string): string | null {
  const line = /^\s*⚠.*quota reached.*$/im.exec(output)?.[0];
  if (!line) return null;
  const hours = Number(/resets in (\d+)h/i.exec(line)?.[1] ?? NaN);
  const when = Number.isNaN(hours) ? "" : hours >= 48 ? ` It resets in about ${Math.round(hours / 24)} days.` : hours >= 1 ? ` It resets in about ${hours} ${hours === 1 ? "hour" : "hours"}.` : " It resets in less than an hour.";
  return `Antigravity has reached its usage limit.${when}`;
}

function buildSafeAcpEnv(): NodeJS.ProcessEnv {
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
  const out: NodeJS.ProcessEnv = {};
  for (const k of allow) {
    if (process.env[k]) out[k] = process.env[k];
  }
  return out;
}

function validateApprovedWorktree(rawPath: string): { ok: true; canonical: string } | { ok: false; error: string } {
  const clean = rawPath.trim().replace(/^\\\\\?\\/, "");
  if (!clean || clean.includes("\0")) {
    return { ok: false, error: "Invalid worktreePath for managed ACP session." };
  }
  try {
    const resolved = fs.realpathSync(clean).replace(/^\\\\\?\\/, "");
    if (!fs.statSync(resolved).isDirectory()) {
      return { ok: false, error: "ACP worktreePath must be an existing directory." };
    }
    if (path.dirname(resolved) === resolved) {
      return { ok: false, error: "Refusing to start managed ACP session at filesystem root." };
    }
    return { ok: true, canonical: resolved };
  } catch (err) {
    return { ok: false, error: `Worktree path inaccessible: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function killTreeAndWait(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(finish, 800);
    child.once("close", () => {
      clearTimeout(timer);
      finish();
    });
    if (process.platform === "win32") {
      try {
        const tk = spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
          windowsHide: true,
          stdio: "ignore",
        });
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

function killTree(child: ChildProcess): void {
  void killTreeAndWait(child);
}

/**
 * Managed `agy acp` stdio JSON-RPC 2.0 client (separate from existing open IDE chat!).
 * Negotiates protocol version, capabilities, session, and verified model IDs.
 * Denies unauthorized file-write/command permission callbacks server-side.
 */
export class AcpClientManager {
  private readonly active = new Map<string, { child: ChildProcess; cancel: () => void }>();

  cancel(runId: string): boolean {
    const entry = this.active.get(runId);
    if (!entry) return false;
    entry.cancel();
    return true;
  }

  cancelAll(): void {
    for (const entry of this.active.values()) {
      entry.cancel();
    }
  }

  async dispatchTask(store: RelayStore, req: AcpRunRequest): Promise<AcpRunResult> {
    const t0 = Date.now();
    const deniedRequests: string[] = [];

    // 1. Validate isolated approved worktree scope.
    const wtCheck = validateApprovedWorktree(req.worktreePath);
    if (!wtCheck.ok) {
      return {
        status: "blocked_scope",
        sessionKind: "none",
        acpSessionId: null,
        protocolVersion: null,
        agentInfo: null,
        availableModels: [],
        selectedModelId: null,
        output: "",
        deniedRequests,
        durationMs: Date.now() - t0,
        error: wtCheck.error,
      };
    }

    if (req.worktreeId) {
      const storedWt = store.listWorktrees().find((w) => String(w.id) === req.worktreeId);
      if (!storedWt) {
        return {
          status: "blocked_scope",
          sessionKind: "none",
          acpSessionId: null,
          protocolVersion: null,
          agentInfo: null,
          availableModels: [],
          selectedModelId: null,
          output: "",
          deniedRequests,
          durationMs: Date.now() - t0,
          error: `Worktree "${req.worktreeId}" not found in Relay store.`,
        };
      }
      const gitNow = inspectGitRepo(wtCheck.canonical);
      if (!gitNow.isGitRepo || gitNow.headSha !== String(storedWt.baseHeadSha)) {
        return {
          status: "blocked_scope",
          sessionKind: "none",
          acpSessionId: null,
          protocolVersion: null,
          agentInfo: null,
          availableModels: [],
          selectedModelId: null,
          output: "",
          deniedRequests,
          durationMs: Date.now() - t0,
          error: `Worktree "${req.worktreeId}" is stale relative to recorded base HEAD.`,
        };
      }
    }

    // 2. Determine executable (never mistake antigravity-ide.cmd for agy acp!).
    let command: string;
    let args: string[];
    if (req.executableOverride) {
      command = req.executableOverride.command;
      args = req.executableOverride.args;
    } else {
      const probe = probeAntigravityAcp();
      if (!probe.supportsAcp || !probe.cliPath) {
        return {
          status: "unavailable",
          sessionKind: "none",
          acpSessionId: null,
          protocolVersion: null,
          agentInfo: null,
          availableModels: [],
          selectedModelId: null,
          output: "",
          deniedRequests,
          durationMs: Date.now() - t0,
          error: probe.reason,
        };
      }
      command = probe.cliPath;
      args = req.editFiles ? ["acp", "--sandbox"] : ["acp"];
    }

    const timeoutMs = Math.min(Math.max(req.timeoutMs ?? 60_000, 1_500), 300_000);
    const revHash = hashRevision({ runId: req.runId, worktree: wtCheck.canonical, prompt: req.prompt });

    store.saveWorkflow({
      id: req.runId,
      title: req.title ?? `ACP (${req.role}): ${req.prompt.slice(0, 80)}`,
      projectRoot: req.projectRoot,
      inputJson: JSON.stringify({ worktreeId: req.worktreeId ?? null, role: req.role, modelId: req.modelId ?? null }),
      graphJson: JSON.stringify({ kind: "managed_acp_session" }),
      status: "running",
      activeNodeId: req.role,
      approvedFailover: false,
      pendingSideEffect: false,
    });

    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: wtCheck.canonical,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
        env: buildSafeAcpEnv(),
      });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      return {
        status: "failed",
        sessionKind: "none",
        acpSessionId: null,
        protocolVersion: null,
        agentInfo: null,
        availableModels: [],
        selectedModelId: null,
        output: "",
        deniedRequests,
        durationMs: Date.now() - t0,
        error: `Failed to spawn ACP process: ${msg}`,
      };
    }

    let cancelled = false;
    let timedOut = false;
    let outputBuf = "";
    let seq = 1;
    let acpSessionId: string | null = null;
    let negotiatedProto: number | null = null;
    let agentInfo: { name: string; version?: string } | null = null;
    let availableModels: string[] = [];

    const rl = readline.createInterface({ input: child.stdout! });
    const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();

    const sendLine = (obj: Record<string, unknown>) => {
      try {
        if (!child.killed && child.stdin?.writable) {
          child.stdin.write(`${JSON.stringify(obj)}\n`);
        }
      } catch {
        // Ignore write-after-close.
      }
    };

    const callRpc = (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = seq++;
        pending.set(id, { resolve, reject });
        sendLine({ jsonrpc: "2.0", id, method, params });
      });

    const cancelNow = () => {
      if (cancelled) return;
      cancelled = true;
      if (acpSessionId) {
        sendLine({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: acpSessionId } });
      }
      for (const [, p] of pending) p.reject(new Error("ACP session cancelled."));
      pending.clear();
      killTree(child);
    };

    this.active.set(req.runId, { child, cancel: cancelNow });
    const timer = setTimeout(() => {
      timedOut = true;
      for (const [, p] of pending) p.reject(new Error(`ACP session timed out after ${timeoutMs}ms.`));
      pending.clear();
      killTree(child);
    }, timeoutMs);

    rl.on("line", (line) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      // Server-initiated notification: stream progress/chunks (redacted!).
      if (msg.method === "session/update" && msg.id === undefined) {
        const params = msg.params as { update?: { sessionUpdate?: string; type?: string; content?: { text?: string } } } | undefined;
        // Reasoning and tool updates also carry text; only the answer belongs in the output.
        const kind = params?.update?.sessionUpdate ?? params?.update?.type;
        if (req.onUpdate && (kind === "tool_call" || kind === "tool_call_update")) {
          const call = params!.update as { name?: unknown; title?: unknown; args?: Record<string, unknown> };
          const args = Object.entries(call.args ?? {}).filter((a): a is [string, string] => typeof a[1] === "string");
          const target = args.find(([k, v]) => /file|path/i.test(k) && v.length < 400 && !v.includes("\n"))?.[1];
          const rel = target ? path.relative(wtCheck.canonical, path.resolve(wtCheck.canonical, target.replace(/^file:\/\/\/?/, ""))).replace(/\\/g, "/") : null;
          const inside = rel && !rel.startsWith("..") && !path.isAbsolute(rel) && !rel.split("/").some((p) => p.startsWith("."));
          if (kind === "tool_call") req.onUpdate({ type: "progress", text: redactSecrets(`${call.name ?? call.title ?? "tool"}${rel ? ` ${inside ? rel : path.basename(rel)}` : ""}`) });
          if (inside) {
            // A new file arrives whole with the call. After an edit, the file on disk is what counts.
            let content = kind === "tool_call" && /write|create/i.test(String(call.name)) ? args.find(([k]) => /^(?:file_?)?(?:content|text)$/i.test(k))?.[1] : undefined;
            if (content === undefined && kind === "tool_call_update") {
              try {
                const file = path.join(wtCheck.canonical, rel);
                const real = path.relative(fs.realpathSync(wtCheck.canonical), fs.realpathSync(file));
                if (!real.startsWith("..") && !path.isAbsolute(real) && fs.statSync(file).size < 200_000) content = fs.readFileSync(file, "utf8");
              } catch {
                // Not written yet, or already gone.
              }
            }
            if (content !== undefined) req.onUpdate({ type: "file", path: rel, text: content });
          }
        }
        if (kind && kind !== "agent_message_chunk") return;
        const text = redactSecrets(String(params?.update?.content?.text ?? ""));
        if (text) {
          outputBuf += text;
          if (outputBuf.length > 400_000) outputBuf = outputBuf.slice(-400_000);
          req.onUpdate?.({ type: "chunk", text });
        }
        return;
      }

      // Server-initiated callback requesting file write / terminal / permission -> DENY strictly!
      if (typeof msg.method === "string" && (typeof msg.id === "number" || typeof msg.id === "string")) {
        const m = msg.method;
        if (
          m === "session/request_permission" ||
          m.startsWith("fs/") ||
          m.startsWith("terminal/")
        ) {
          deniedRequests.push(m);
          req.onUpdate?.({
            type: "permission_denied",
            text: `Blocked unauthorized ACP callback "${m}" (Relay requires diff approval & deterministic tests).`,
          });
          store.appendEvent({
            workflowId: req.runId,
            level: "warn",
            source: "acp",
            code: "acp_permission_denied",
            message: `Denied unauthorized ACP callback "${m}" during managed session ${acpSessionId ?? "init"}.`,
          });
          if (m === "session/request_permission") {
            sendLine({
              jsonrpc: "2.0",
              id: msg.id,
              result: { outcome: { outcome: "cancelled" } },
            });
          } else {
            sendLine({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32603, message: `Relay denied unauthorized ACP operation: ${m}` },
            });
          }
          return;
        }
      }

      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const waiter = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) {
          const em = (msg.error as { message?: string }).message ?? "ACP RPC error";
          waiter.reject(new Error(redactSecrets(em)));
        } else {
          waiter.resolve((msg.result ?? {}) as Record<string, unknown>);
        }
      }
    });

    child.once("exit", () => {
      for (const [, p] of pending) p.reject(new Error("ACP process exited before replying."));
      pending.clear();
    });

    const finalize = async (status: AcpRunResult["status"], error: string | null): Promise<AcpRunResult> => {
      const used = status === "completed" ? usageLimit(outputBuf) : null;
      if (used) [status, error] = ["failed", used];
      clearTimeout(timer);
      this.active.delete(req.runId);
      rl.close();
      await killTreeAndWait(child);
      const safeOut = redactSecrets(outputBuf);
      const safeErr = error ? redactSecrets(error) : null;
      store.saveCheckpoint({
        workflowId: req.runId,
        nodeId: req.role,
        revisionHash: revHash,
        state: {
          sessionKind: "managed_acp_session",
          acpSessionId,
          status,
          selectedModelId: req.modelId ?? null,
          availableModels,
          deniedRequests,
          error: safeErr,
        },
      });
      store.saveWorkflow({
        id: req.runId,
        title: req.title ?? `ACP (${req.role}): ${req.prompt.slice(0, 80)}`,
        projectRoot: req.projectRoot,
        inputJson: JSON.stringify({ worktreeId: req.worktreeId ?? null, role: req.role, modelId: req.modelId ?? null }),
        graphJson: JSON.stringify({ kind: "managed_acp_session", acpSessionId, availableModels, deniedRequests }),
        status: status === "completed" ? "awaiting_patch_approval" : status,
        activeNodeId: req.role,
        approvedFailover: false,
        pendingSideEffect: status === "completed",
      });
      return {
        status,
        sessionKind: "managed_acp_session",
        acpSessionId,
        protocolVersion: negotiatedProto,
        agentInfo,
        availableModels,
        selectedModelId: req.modelId ?? null,
        output: safeOut,
        deniedRequests,
        durationMs: Date.now() - t0,
        error: safeErr,
      };
    };

    try {
      // 1. ACP initialize (least-privilege clientCapabilities: no fs writes, no terminal!).
      const initRes = await callRpc("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "relay-desktop", title: "Relay", version: "0.1.0" },
      });
      negotiatedProto = typeof initRes.protocolVersion === "number" ? initRes.protocolVersion : ACP_PROTOCOL_VERSION;
      const ai = initRes.agentInfo as { name?: string; version?: string } | undefined;
      agentInfo = { name: String(ai?.name ?? "agy-acp"), version: ai?.version ? String(ai.version) : undefined };
      const caps = (initRes.agentCapabilities ?? {}) as Record<string, unknown>;
      const rawModels = (initRes.models ?? caps.models ?? []) as unknown;
      if (Array.isArray(rawModels)) {
        availableModels = rawModels
          .map((m) => (typeof m === "string" ? m : String((m as { id?: string; modelId?: string })?.id ?? (m as { modelId?: string })?.modelId ?? "")))
          .filter(Boolean);
      }

      // Reject unverified explicit model selection!
      if (req.modelId && availableModels.length > 0 && !availableModels.includes(req.modelId)) {
        return await finalize(
          "blocked_model",
          `Requested model "${req.modelId}" is not in ACP-advertised verified models (${availableModels.join(", ")}).`,
        );
      }

      // 2. ACP session/new scoped strictly to approved canonical worktree.
      const sessRes = await callRpc("session/new", {
        cwd: wtCheck.canonical,
        mcpServers: [],
      });
      acpSessionId = typeof sessRes.sessionId === "string" ? sessRes.sessionId : null;
      if (!acpSessionId) {
        return await finalize("failed", "ACP agent did not return a sessionId.");
      }

      // Antigravity lists its models with the session and takes the choice in a call of its own.
      const offered = (sessRes.models as { availableModels?: { modelId?: unknown }[] } | undefined)?.availableModels;
      if (Array.isArray(offered)) {
        availableModels = offered.flatMap((m) => (typeof m?.modelId === "string" ? [m.modelId] : []));
        if (req.modelId) {
          if (!availableModels.includes(req.modelId)) {
            return await finalize("blocked_model", `Requested model "${req.modelId}" is not offered to this account (${availableModels.join(", ")}).`);
          }
          await callRpc("session/set_model", { sessionId: acpSessionId, modelId: req.modelId });
        }
      }

      if (req.editFiles) {
        const modes = (sessRes.modes as { availableModes?: { id?: unknown }[] } | undefined)?.availableModes ?? [];
        if (!modes.some((m) => m?.id === "accept-edits")) return await finalize("failed", "This version of Antigravity cannot edit files for Relay. Update it and try again.");
        await callRpc("session/set_mode", { sessionId: acpSessionId, modeId: "accept-edits" });
      }

      // 3. ACP session/prompt (streams session/update chunks; denies unauthorized callbacks).
      await callRpc("session/prompt", {
        sessionId: acpSessionId,
        ...(req.modelId ? { modelId: req.modelId } : {}),
        prompt: [{ type: "text", text: redactSecrets(req.prompt) }],
      });

      if (deniedRequests.length > 0 && !outputBuf.trim() && !req.editFiles) {
        return await finalize(
          "blocked_permission",
          `ACP requested disallowed permission(s): ${deniedRequests.join(", ")}.`,
        );
      }
      return await finalize("completed", null);
    } catch (err) {
      if (cancelled) return await finalize("cancelled", "Managed ACP session cancelled by user.");
      if (timedOut) return await finalize("timed_out", `Managed ACP session timed out after ${timeoutMs}ms.`);
      return await finalize("failed", err instanceof Error ? err.message : String(err));
    }
  }
}
