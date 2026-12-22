import {
  spawn as nodeSpawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { discoverAgents, type DiscoveryOptions } from "./discovery.js";
import {
  DEFAULT_PROMPT_TIMEOUT_MS,
  type DiagnosticEvent,
  type OpenCodeModel,
  type ProbeProvidersResult,
  type PromptEvent,
  type PromptTokens,
  type ProviderProbeRecord,
  type RunPromptParams,
  type RunPromptResult,
} from "./protocol.js";
import { collectSensitiveEnvValues, redactSecrets } from "./redact.js";

const PROBE_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_CHARS = 120_000;
const MAX_STDERR_CHARS = 4_000;
const RELAY_AGENT_NAME = "relay-text";

export type OpenCodeErrorClass =
  | "explicit_quota"
  | "auth_error"
  | "unknown_timeout"
  | "runtime_error"
  | "cancelled"
  | "none";

/**
 * Classifies OpenCode CLI errors honestly so Relay distinguishes explicit quota exhaustion,
 * authentication failures, and unknown timeouts without guessing or retrying paid routes.
 */
export function classifyOpenCodeError(
  errorCode: string | null | undefined,
  message: string | null | undefined,
): OpenCodeErrorClass {
  if (!errorCode && !message) {
    return "none";
  }
  const text = `${errorCode ?? ""} ${message ?? ""}`.toLowerCase();
  if (errorCode === "cancelled") {
    return "cancelled";
  }
  if (
    /\b(quota|rate[_ -]?limit|too many requests|429|usage limit|limit exceeded|credits? exhausted|insufficient[_ -]?quota)\b/.test(
      text,
    )
  ) {
    return "explicit_quota";
  }
  if (
    /\b(unauthori[sz]ed|forbidden|401|403|invalid api key|auth(entication)? failed|sign[- ]?in required|login required|token expired)\b/.test(
      text,
    )
  ) {
    return "auth_error";
  }
  if (errorCode === "timeout" || /\b(timed? out|timeout|aborted)\b/.test(text)) {
    return "unknown_timeout";
  }
  return "runtime_error";
}

export interface DirectExecutable {
  executable: string;
  prefixArgs: string[];
  directPath: string;
}

export interface ShimFsAdapter {
  isFile(filePath: string): boolean;
  readText(filePath: string): string;
}

const defaultShimFs: ShimFsAdapter = {
  isFile(filePath: string): boolean {
    try {
      return statSync(filePath).isFile();
    } catch {
      return false;
    }
  },
  readText(filePath: string): string {
    return readFileSync(filePath, "utf8");
  },
};

function isInsideDir(baseDir: string, targetPath: string, pathMod: typeof path.win32 | typeof path.posix): boolean {
  const rel = pathMod.relative(pathMod.resolve(baseDir), pathMod.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith("..") && !pathMod.isAbsolute(rel);
}

/**
 * Resolves a discovered CLI path to a direct executable suitable for `spawn(..., { shell: false })`.
 * On Windows, parses standard npm `.cmd` wrappers pointing inside the shim's own directory rather than
 * invoking `cmd.exe`. Refuses unknown shell scripts so no shell interpolation can ever occur.
 */
export function resolveDirectExecutable(
  detectedPath: string,
  platform: NodeJS.Platform = process.platform,
  fs: ShimFsAdapter = defaultShimFs,
  nodeExecPath: string = process.execPath,
): DirectExecutable {
  const lower = detectedPath.toLowerCase();
  if (platform !== "win32") {
    if (!fs.isFile(detectedPath)) {
      throw new Error(`OpenCode executable does not exist: ${detectedPath}`);
    }
    return { executable: detectedPath, prefixArgs: [], directPath: detectedPath };
  }

  if (lower.endsWith(".exe") || lower.endsWith(".com")) {
    if (!fs.isFile(detectedPath)) {
      throw new Error(`OpenCode executable does not exist: ${detectedPath}`);
    }
    return { executable: detectedPath, prefixArgs: [], directPath: detectedPath };
  }

  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    const shimDir = path.win32.dirname(detectedPath);
    let content = "";
    try {
      content = fs.readText(detectedPath);
    } catch (err) {
      throw new Error(
        `Unable to inspect Windows shim ${detectedPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Standard npm exe wrapper: "%dp0%\node_modules\opencode-ai\bin\opencode.exe" %*
    const exeMatch = content.match(/"%dp0%\\([^"\r\n]+?\.exe)"\s+%\*/i);
    if (exeMatch?.[1]) {
      const candidate = path.win32.resolve(shimDir, exeMatch[1]);
      if (isInsideDir(shimDir, candidate, path.win32) && fs.isFile(candidate)) {
        return { executable: candidate, prefixArgs: [], directPath: candidate };
      }
    }

    // Standard npm Node wrapper: "%~dp0\node_modules\...\bin.js" %*
    const jsMatch = content.match(
      /"%(?:~?dp0)%\\([^"\r\n]+?\.(?:c|m)?js)"\s+%\*/i,
    );
    if (jsMatch?.[1]) {
      const candidate = path.win32.resolve(shimDir, jsMatch[1]);
      if (isInsideDir(shimDir, candidate, path.win32) && fs.isFile(candidate)) {
        return {
          executable: nodeExecPath,
          prefixArgs: [candidate],
          directPath: candidate,
        };
      }
    }

    // Known OpenCode npm layout fallbacks next to shim (v2 @opencode/cli and v1 opencode-ai).
    for (const rel of [
      ["node_modules", "@opencode", "cli", "bin", "opencode.exe"],
      ["node_modules", "opencode-ai", "bin", "opencode.exe"],
    ]) {
      const knownFallback = path.win32.join(shimDir, ...rel);
      if (fs.isFile(knownFallback)) {
        return {
          executable: knownFallback,
          prefixArgs: [],
          directPath: knownFallback,
        };
      }
    }

    throw new Error(
      `Refusing to execute Windows shim ${detectedPath} through cmd.exe because no verified direct binary target was found inside ${shimDir}.`,
    );
  }

  throw new Error(`Unsupported executable format for direct spawn: ${detectedPath}`);
}

export interface ParsedModelsOutput {
  freeModels: OpenCodeModel[];
  excludedNonFreeCount: number;
}

/**
 * Parses `opencode models opencode --verbose` output.
 * Only models meeting ALL of the following are returned as selectable:
 *   - providerID === "opencode"
 *   - id starts with "opencode/"
 *   - id ends with "-free" (explicitly labeled free model ID)
 *   - cost.input === 0 and cost.output === 0 (and cache read/write 0 if present)
 */
export function parseOpenCodeVerboseModels(stdout: string): ParsedModelsOutput {
  const lines = stdout.split(/\r?\n/);
  const freeModels: OpenCodeModel[] = [];
  const seen = new Set<string>();
  let excludedNonFreeCount = 0;

  let i = 0;
  while (i < lines.length) {
    const header = lines[i]?.trim() ?? "";
    if (!header.startsWith("opencode/") || /\s/.test(header)) {
      i += 1;
      continue;
    }

    // Collect the following JSON metadata object if present.
    let jsonBuf = "";
    let depth = 0;
    let started = false;
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j] ?? "";
      if (!started && next.trim() === "") {
        j += 1;
        continue;
      }
      if (!started && !next.trim().startsWith("{")) {
        break;
      }
      started = true;
      jsonBuf += `${next}\n`;
      for (const ch of next) {
        if (ch === "{") depth += 1;
        else if (ch === "}") depth -= 1;
      }
      j += 1;
      if (depth === 0) {
        break;
      }
    }

    i = started ? j : i + 1;

    if (seen.has(header)) {
      continue;
    }
    seen.add(header);

    if (!jsonBuf.trim()) {
      excludedNonFreeCount += 1;
      continue;
    }

    let meta: Record<string, unknown>;
    try {
      meta = JSON.parse(jsonBuf) as Record<string, unknown>;
    } catch {
      excludedNonFreeCount += 1;
      continue;
    }

    const providerID = typeof meta.providerID === "string" ? meta.providerID : "";
    const cost = meta.cost as
      | { input?: unknown; output?: unknown; cache?: { read?: unknown; write?: unknown } }
      | undefined;
    const inputCost = typeof cost?.input === "number" ? cost.input : NaN;
    const outputCost = typeof cost?.output === "number" ? cost.output : NaN;
    const cacheRead =
      typeof cost?.cache?.read === "number" ? cost.cache.read : 0;
    const cacheWrite =
      typeof cost?.cache?.write === "number" ? cost.cache.write : 0;

    const isZeroCost =
      inputCost === 0 &&
      outputCost === 0 &&
      cacheRead === 0 &&
      cacheWrite === 0;
    const isExplicitlyFreeId =
      header.startsWith("opencode/") && header.endsWith("-free");

    if (providerID === "opencode" && isZeroCost && isExplicitlyFreeId) {
      const limit = meta.limit as { context?: unknown; output?: unknown } | undefined;
      freeModels.push({
        id: header,
        name: typeof meta.name === "string" && meta.name.trim() ? meta.name : header,
        provider: "opencode",
        explicitlyFree: true,
        status: typeof meta.status === "string" ? meta.status : "unknown",
        contextLimit:
          typeof limit?.context === "number" && Number.isInteger(limit.context) && limit.context > 0
            ? limit.context
            : null,
        outputLimit:
          typeof limit?.output === "number" && Number.isInteger(limit.output) && limit.output > 0
            ? limit.output
            : null,
      });
    } else {
      excludedNonFreeCount += 1;
    }
  }

  // Sort active models first, then lexicographically.
  freeModels.sort((a, b) => {
    const aActive = a.status === "active" ? 0 : 1;
    const bActive = b.status === "active" ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    return a.id.localeCompare(b.id);
  });

  return { freeModels, excludedNonFreeCount };
}

export function buildOpenCodeModelsArgs(
  prefixArgs: readonly string[],
  majorVersion: 1 | 2,
): string[] {
  return majorVersion === 2
    ? [...prefixArgs, "models", "--standalone"]
    : [...prefixArgs, "models", "opencode", "--verbose"];
}

export function isOpenCodeV2(versionText: string | null | undefined): boolean {
  if (!versionText) return false;
  return /\bv?2\.\d+/i.test(versionText);
}

/**
 * Parses OpenCode v2 `opencode models` plain-line output (v2 removed `--verbose` and `[provider]`).
 * Strictly accepts `opencode/*-free` lines only.
 */
export function parseOpenCodePlainModels(stdout: string): ParsedModelsOutput {
  const freeModels: OpenCodeModel[] = [];
  const seen = new Set<string>();
  let excludedNonFreeCount = 0;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const id = rawLine.trim();
    if (!id.startsWith("opencode/") || /\s/.test(id) || seen.has(id)) {
      continue;
    }
    seen.add(id);
    if (id.endsWith("-free")) {
      freeModels.push({
        id,
        name: id.slice("opencode/".length),
        provider: "opencode",
        explicitlyFree: true,
        status: "listed",
        contextLimit: null,
        outputLimit: null,
      });
    } else {
      excludedNonFreeCount += 1;
    }
  }

  freeModels.sort((a, b) => a.id.localeCompare(b.id));
  return { freeModels, excludedNonFreeCount };
}

export function isExplicitlyFreeModelId(
  modelId: string,
  discoveredFreeModels: readonly OpenCodeModel[],
): boolean {
  return discoveredFreeModels.some(
    (model) =>
      model.id === modelId &&
      model.provider === "opencode" &&
      model.explicitlyFree === true &&
      model.id.startsWith("opencode/") &&
      model.id.endsWith("-free"),
  );
}

/**
 * Generates a strict text-only OpenCode config that disables all tools and denies all permissions
 * inside the disposable isolated working directory.
 */
export function buildOpenCodeTextOnlyConfig(): string {
  const deniedPermissions = {
    "*": "deny",
    bash: "deny",
    edit: "deny",
    write: "deny",
    patch: "deny",
    read: "deny",
    glob: "deny",
    grep: "deny",
    list: "deny",
    webfetch: "deny",
    websearch: "deny",
    task: "deny",
    todowrite: "deny",
    todoread: "deny",
    skill: "deny",
    doom_loop: "deny",
    external_directory: "deny",
  };
  const disabledTools = {
    bash: false,
    edit: false,
    write: false,
    patch: false,
    read: false,
    glob: false,
    grep: false,
    list: false,
    webfetch: false,
    websearch: false,
    task: false,
    todowrite: false,
    todoread: false,
    skill: false,
  };
  return JSON.stringify({
    permission: deniedPermissions,
    tools: disabledTools,
    agent: {
      [RELAY_AGENT_NAME]: {
        description: "Relay Stage 2 text-only review agent (no tools allowed)",
        mode: "primary",
        permission: deniedPermissions,
        tools: disabledTools,
      },
    },
  });
}

export function buildOpenCodeRunArgs(options: {
  modelId: string;
  prompt: string;
  sessionId?: string | null;
  isolatedDir: string;
  majorVersion?: 1 | 2;
}): string[] {
  const args =
    options.majorVersion === 2
      ? [
          "run",
          "--standalone",
          "--archived",
          "--format",
          "json",
          "--agent",
          RELAY_AGENT_NAME,
          "--model",
          options.modelId,
        ]
      : [
          "run",
          "--format",
          "json",
          "--pure",
          "--agent",
          RELAY_AGENT_NAME,
          "--model",
          options.modelId,
          "--dir",
          options.isolatedDir,
        ];
  if (options.sessionId) {
    args.push("--session", options.sessionId);
  }
  // Terminate option parsing so prompts beginning with "-" are never interpreted as CLI flags.
  args.push("--", options.prompt);
  return args;
}

export interface ParsedOpenCodeEvent {
  sessionId?: string;
  text?: string;
  toolAttempt?: string;
  errorMessage?: string;
  cost?: number | null;
  tokens?: PromptTokens | null;
  finished?: boolean;
}

function extractSessionId(obj: Record<string, unknown>): string | undefined {
  for (const key of ["sessionID", "sessionId", "session_id"]) {
    const val = obj[key];
    if (typeof val === "string" && /^[A-Za-z0-9._-]+$/.test(val)) {
      return val;
    }
  }
  const part = obj.part;
  if (part && typeof part === "object") {
    for (const key of ["sessionID", "sessionId", "session_id"]) {
      const val = (part as Record<string, unknown>)[key];
      if (typeof val === "string" && /^[A-Za-z0-9._-]+$/.test(val)) {
        return val;
      }
    }
  }
  return undefined;
}

export function parseOpenCodeJsonLine(rawLine: string): ParsedOpenCodeEvent | null {
  const trimmed = rawLine.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const type = typeof obj.type === "string" ? obj.type : "";
  const sessionId = extractSessionId(obj);
  const part =
    obj.part && typeof obj.part === "object"
      ? (obj.part as Record<string, unknown>)
      : null;

  if (type === "text") {
    const text =
      typeof part?.text === "string"
        ? part.text
        : typeof obj.text === "string"
          ? obj.text
          : typeof obj.delta === "string"
            ? obj.delta
            : undefined;
    return { sessionId, text };
  }

  if (type === "tool_use" || type === "tool_call" || part?.type === "tool") {
    const toolName =
      typeof part?.tool === "string"
        ? part.tool
        : typeof obj.tool === "string"
          ? obj.tool
          : "unknown";
    return { sessionId, toolAttempt: toolName };
  }

  if (type === "error") {
    const errObj = obj.error as
      | {
          message?: unknown;
          data?: { message?: unknown };
          name?: unknown;
          type?: unknown;
          retryAfterMs?: unknown;
        }
      | undefined;
    const baseMessage =
      typeof errObj?.data?.message === "string"
        ? errObj.data.message
        : typeof errObj?.message === "string"
          ? errObj.message
          : typeof errObj?.name === "string"
            ? errObj.name
            : typeof obj.message === "string"
              ? obj.message
              : "OpenCode reported an error.";
    const errType =
      typeof errObj?.type === "string" ? `[${errObj.type}] ` : "";
    const retryNote =
      typeof errObj?.retryAfterMs === "number" && Number.isFinite(errObj.retryAfterMs)
        ? ` (retry after ~${Math.max(1, Math.round(errObj.retryAfterMs / 60_000))} min)`
        : "";
    return { sessionId, errorMessage: `${errType}${baseMessage}${retryNote}` };
  }

  if (type === "step_finish") {
    const cost =
      typeof part?.cost === "number" && Number.isFinite(part.cost) && part.cost >= 0
        ? part.cost
        : null;
    const rawTokens = part?.tokens as
      | { input?: unknown; output?: unknown; reasoning?: unknown }
      | undefined;
    const tokens: PromptTokens | null =
      rawTokens &&
      typeof rawTokens.input === "number" &&
      typeof rawTokens.output === "number"
        ? {
            input: Math.max(0, Math.round(rawTokens.input)),
            output: Math.max(0, Math.round(rawTokens.output)),
            reasoning:
              typeof rawTokens.reasoning === "number"
                ? Math.max(0, Math.round(rawTokens.reasoning))
                : 0,
          }
        : null;
    return { sessionId, cost, tokens, finished: true };
  }

  if (sessionId) {
    return { sessionId };
  }
  return null;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface CooldownPersistenceAdapter {
  get(provider: string): { cooldownUntilMs: number | null; lastError: string | null } | null;
  set(provider: string, state: { cooldownUntilMs: number | null; lastError: string | null }): void;
}

export interface OpenCodeRunnerOptions {
  discoveryOptions?: DiscoveryOptions;
  shimFs?: ShimFsAdapter;
  spawnFn?: SpawnFn;
  killProcessTree?: (child: ChildProcess) => void;
  now?: () => Date;
  onPromptEvent?: (event: PromptEvent) => void;
  onDiagnostic?: (event: DiagnosticEvent) => void;
  cooldownStore?: CooldownPersistenceAdapter;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

function defaultKillProcessTree(child: ChildProcess, platform: NodeJS.Platform) {
  if (!child.pid) {
    return;
  }
  if (platform === "win32") {
    try {
      const killer = nodeSpawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } catch {
      try {
        child.kill();
      } catch {
        // Already exited.
      }
    }
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Already exited.
  }
}

function buildIsolatedEnv(
  baseEnv: NodeJS.ProcessEnv,
  configJson: string,
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    OPENCODE_CONFIG_CONTENT: configJson,
    NO_COLOR: "1",
  };
}

interface BufferedCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  error?: string;
}

function runCommandBuffered(
  spawnFn: SpawnFn,
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; platform: NodeJS.Platform; killTree: (child: ChildProcess) => void },
): Promise<BufferedCommandResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const finish = (res: BufferedCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    let child: ChildProcess;
    try {
      child = spawnFn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      finish({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      options.killTree(child);
      finish({ stdout, stderr, exitCode: null, timedOut: true });
    }, options.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < 512_000) {
        stdout += chunk.toString();
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < 32_000) {
        stderr += chunk.toString();
      }
    });
    child.on("error", (err) => {
      finish({
        stdout,
        stderr,
        exitCode: null,
        timedOut: false,
        error: err.message,
      });
    });
    child.on("close", (code) => {
      finish({ stdout, stderr, exitCode: code, timedOut });
    });
  });
}

interface ActiveRun {
  requestId: string;
  child: ChildProcess;
  tempDir: string;
  cancel: () => void;
}

export interface OpenCodeRuntimeStatus {
  state: "missing" | "installed" | "unverified" | "ready" | "cooldown" | "blocked";
  version: string | null;
  lastCheckedAt: string | null;
  lastLiveSuccessAt?: string | null;
  cooldownUntilMs: number | null;
  cooldownScope?: string | null;
  lastError: string | null;
  freeModelCount: number;
  pricingVerified: boolean;
}

export interface OpenCodeAvailabilityCheckResult {
  status: "ready" | "cooldown" | "unavailable" | "model_not_found" | "error" | "timeout" | "cancelled";
  modelId: string;
  spawnedInference: boolean;
  deduplicated: boolean;
  remainingMs: number;
  cooldownUntilMs: number | null;
  cooldownScope: string | null;
  lastCheckedAt: string;
  lastLiveSuccessAt: string | null;
  freeModelCount: number;
  errorCode: string | null;
  message: string;
}

export class OpenCodeRunner {
  private readonly spawnFn: SpawnFn;
  private readonly shimFs: ShimFsAdapter;
  private readonly now: () => Date;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly discoveryOptions: DiscoveryOptions;
  private readonly onPromptEvent?: (event: PromptEvent) => void;
  private readonly onDiagnostic?: (event: DiagnosticEvent) => void;
  private readonly killTree: (child: ChildProcess) => void;
  private readonly cooldownStore?: CooldownPersistenceAdapter;
  private readonly activeRuns = new Map<string, ActiveRun>();
  private discoveredFreeModels: OpenCodeModel[] = [];
  private cachedDirectExec: DirectExecutable | null = null;
  private majorVersion: 1 | 2 = 1;
  private lastVersionText: string | null = null;
  private lastCheckedAt: string | null = null;
  private lastLiveSuccessAt: string | null = null;
  private cooldownUntilMs: number | null = null;
  private cooldownScope: string | null = null;
  private lastOutcomeState: OpenCodeRuntimeStatus["state"] = "unverified";
  private lastFailureReason: string | null = null;
  private availabilityCheckInFlight: Promise<OpenCodeAvailabilityCheckResult> | null = null;
  private diagSeq = 0;

  private syncCooldownFromStore(): void {
    if (!this.cooldownStore) return;
    try {
      const saved = this.cooldownStore.get("opencode");
      if (!saved) return;
      const nowMs = this.now().getTime();
      if (saved.cooldownUntilMs && saved.cooldownUntilMs > nowMs) {
        this.cooldownUntilMs = saved.cooldownUntilMs;
        this.cooldownScope = /free-limit/i.test(saved.lastError ?? "")
          ? "provider.free-limit"
          : "rate_limit";
        this.lastOutcomeState = "cooldown";
        if (saved.lastError) this.lastFailureReason = saved.lastError;
      } else if (saved.cooldownUntilMs && saved.cooldownUntilMs <= nowMs) {
        this.cooldownUntilMs = null;
        this.cooldownScope = null;
        if (this.lastOutcomeState === "cooldown") {
          this.lastOutcomeState = this.discoveredFreeModels.length > 0 ? "unverified" : "installed";
        }
        this.lastFailureReason = null;
        this.cooldownStore.set("opencode", { cooldownUntilMs: null, lastError: null });
      }
    } catch {
      // Non-fatal if store unavailable during startup/shutdown.
    }
  }

  private persistCooldown(cooldownUntilMs: number | null, lastError: string | null): void {
    if (!this.cooldownStore) return;
    try {
      this.cooldownStore.set("opencode", { cooldownUntilMs, lastError });
    } catch {
      // Non-fatal if store is closing.
    }
  }

  /** Returns live, freshness-tracked OpenCode capability state (never hardcoded stale status). */
  getRuntimeStatus(): OpenCodeRuntimeStatus {
    this.syncCooldownFromStore();
    const nowMs = this.now().getTime();
    if (this.cooldownUntilMs && nowMs < this.cooldownUntilMs) {
      return {
        state: "cooldown",
        version: this.lastVersionText,
        lastCheckedAt: this.lastCheckedAt,
        lastLiveSuccessAt: this.lastLiveSuccessAt,
        cooldownUntilMs: this.cooldownUntilMs,
        cooldownScope: this.cooldownScope ?? "provider.free-limit",
        lastError: this.lastFailureReason,
        freeModelCount: this.discoveredFreeModels.length,
        pricingVerified: this.majorVersion === 1 && this.discoveredFreeModels.length > 0,
      };
    }
    if (this.cooldownUntilMs && nowMs >= this.cooldownUntilMs) {
      this.cooldownUntilMs = null;
      this.cooldownScope = null;
      if (this.lastOutcomeState === "cooldown") {
        this.lastOutcomeState = this.discoveredFreeModels.length > 0 ? "unverified" : "installed";
      }
      this.persistCooldown(null, null);
    }
    const state: OpenCodeRuntimeStatus["state"] = !this.cachedDirectExec
      ? this.lastCheckedAt
        ? "missing"
        : "unverified"
      : this.lastOutcomeState;
    return {
      state,
      version: this.lastVersionText,
      lastCheckedAt: this.lastCheckedAt,
      lastLiveSuccessAt: this.lastLiveSuccessAt,
      cooldownUntilMs: this.cooldownUntilMs,
      cooldownScope: this.cooldownScope,
      lastError: this.lastFailureReason,
      freeModelCount: this.discoveredFreeModels.length,
      pricingVerified: this.majorVersion === 1 && this.discoveredFreeModels.length > 0,
    };
  }

  constructor(options: OpenCodeRunnerOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.spawnFn = options.spawnFn ?? nodeSpawn;
    this.shimFs = options.shimFs ?? defaultShimFs;
    this.now = options.now ?? (() => new Date());
    this.discoveryOptions = options.discoveryOptions ?? {
      env: this.env,
      platform: this.platform,
      now: this.now,
    };
    this.onPromptEvent = options.onPromptEvent;
    this.onDiagnostic = options.onDiagnostic;
    this.cooldownStore = options.cooldownStore;
    this.killTree =
      options.killProcessTree ??
      ((child) => defaultKillProcessTree(child, this.platform));
    this.syncCooldownFromStore();
  }

  private redact(text: string): string {
    return redactSecrets(text, collectSensitiveEnvValues(this.env));
  }

  private emitDiag(
    level: DiagnosticEvent["level"],
    code: string,
    message: string,
    target?: string,
  ): DiagnosticEvent {
    this.diagSeq += 1;
    const now = this.now();
    const event: DiagnosticEvent = {
      id: `opencode-${now.getTime()}-${this.diagSeq}`,
      timestamp: now.toISOString(),
      level,
      source: "opencode",
      code,
      message: this.redact(message),
      ...(target ? { target } : {}),
    };
    this.onDiagnostic?.(event);
    return event;
  }

  private emitPrompt(event: PromptEvent) {
    const safeEvent: PromptEvent = {
      ...event,
      ...(event.text !== undefined ? { text: this.redact(event.text) } : {}),
      ...(event.message !== undefined
        ? { message: this.redact(event.message) }
        : {}),
    };
    this.onPromptEvent?.(safeEvent);
  }

  private createDisposableDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "relay-opencode-"));
    writeFileSync(
      path.join(dir, "opencode.json"),
      buildOpenCodeTextOnlyConfig(),
      { encoding: "utf8" },
    );
    return dir;
  }

  private removeDisposableDir(dir: string) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of disposable temp dir.
    }
  }

  /** Test helper / cache inspection: list currently verified explicitly-free models. */
  getVerifiedFreeModels(): OpenCodeModel[] {
    return [...this.discoveredFreeModels];
  }

  /**
   * Probes known providers safely using documented noninteractive status/model commands only.
   * Does not read credentials or send prompts to any provider.
   */
  async probeProviders(): Promise<ProbeProvidersResult> {
    const diagnostics: DiagnosticEvent[] = [];
    const snapshot = discoverAgents(this.discoveryOptions);
    const byId = new Map(snapshot.agents.map((a) => [a.id, a]));
    const claudeDesktop = snapshot.companionApps.find(
      (c) => c.id === "claude-desktop",
    );
    const antigravityIde = snapshot.companionApps.find(
      (c) => c.id === "antigravity-ide",
    );

    const openCodeAgent = byId.get("opencode");
    const providers: ProviderProbeRecord[] = [];

    if (!openCodeAgent || openCodeAgent.cliStatus !== "detected" || !openCodeAgent.executablePath) {
      this.discoveredFreeModels = [];
      this.cachedDirectExec = null;
      const reason =
        "OpenCode CLI was not detected on PATH. Install OpenCode CLI and refresh discovery.";
      diagnostics.push(
        this.emitDiag("warn", "opencode_missing", reason, "opencode"),
      );
      providers.push({
        id: "opencode",
        label: "OpenCode CLI",
        kind: "cli",
        detected: false,
        selectable: false,
        status: "unavailable",
        version: null,
        executablePath: null,
        directExecutablePath: null,
        models: [],
        excludedNonFreeCount: 0,
        reason,
      });
    } else {
      let directExec: DirectExecutable | null = null;
      let resolveError: string | null = null;
      try {
        directExec = resolveDirectExecutable(
          openCodeAgent.executablePath,
          this.platform,
          this.shimFs,
        );
      } catch (err) {
        resolveError = err instanceof Error ? err.message : String(err);
      }

      if (!directExec || resolveError) {
        this.discoveredFreeModels = [];
        this.cachedDirectExec = null;
        const reason = resolveError ?? "Could not resolve direct OpenCode executable.";
        diagnostics.push(
          this.emitDiag("error", "opencode_shim_error", reason, "opencode"),
        );
        providers.push({
          id: "opencode",
          label: "OpenCode CLI",
          kind: "cli",
          detected: true,
          selectable: false,
          status: "error",
          version: null,
          executablePath: openCodeAgent.executablePath,
          directExecutablePath: null,
          models: [],
          excludedNonFreeCount: 0,
          reason: this.redact(reason),
        });
      } else {
        this.cachedDirectExec = directExec;
        const tempDir = this.createDisposableDir();
        try {
          const env = buildIsolatedEnv(this.env, buildOpenCodeTextOnlyConfig());

          const versionRes = await runCommandBuffered(
            this.spawnFn,
            directExec.executable,
            [...directExec.prefixArgs, "--version"],
            {
              cwd: tempDir,
              env,
              timeoutMs: PROBE_TIMEOUT_MS,
              platform: this.platform,
              killTree: this.killTree,
            },
          );
          const versionText = this.redact(versionRes.stdout.trim()).split(/\r?\n/)[0]?.trim() || null;
          this.majorVersion = isOpenCodeV2(versionText) ? 2 : 1;
          this.lastVersionText = versionText;
          this.lastCheckedAt = this.now().toISOString();

          const modelsArgs = buildOpenCodeModelsArgs(
            directExec.prefixArgs,
            this.majorVersion,
          );

          const modelsRes = await runCommandBuffered(
            this.spawnFn,
            directExec.executable,
            modelsArgs,
            {
              cwd: tempDir,
              env,
              timeoutMs: PROBE_TIMEOUT_MS,
              platform: this.platform,
              killTree: this.killTree,
            },
          );

          if (modelsRes.timedOut) {
            this.discoveredFreeModels = [];
            const reason = `OpenCode model probe timed out after ${PROBE_TIMEOUT_MS / 1000}s.`;
            diagnostics.push(
              this.emitDiag("error", "opencode_probe_timeout", reason, "opencode"),
            );
            providers.push({
              id: "opencode",
              label: "OpenCode CLI",
              kind: "cli",
              detected: true,
              selectable: false,
              status: "error",
              version: versionText,
              executablePath: openCodeAgent.executablePath,
              directExecutablePath: directExec.directPath,
              models: [],
              excludedNonFreeCount: 0,
              reason,
            });
          } else if (modelsRes.error || modelsRes.exitCode !== 0) {
            this.discoveredFreeModels = [];
            const errDetail = this.redact(
              modelsRes.error ||
                modelsRes.stderr.trim() ||
                `exit code ${modelsRes.exitCode ?? "unknown"}`,
            ).slice(0, 300);
            const reason = `OpenCode model probe failed: ${errDetail}`;
            diagnostics.push(
              this.emitDiag("error", "opencode_probe_failed", reason, "opencode"),
            );
            providers.push({
              id: "opencode",
              label: "OpenCode CLI",
              kind: "cli",
              detected: true,
              selectable: false,
              status: "error",
              version: versionText,
              executablePath: openCodeAgent.executablePath,
              directExecutablePath: directExec.directPath,
              models: [],
              excludedNonFreeCount: 0,
              reason,
            });
          } else {
            const parsed =
              this.majorVersion === 2
                ? parseOpenCodePlainModels(modelsRes.stdout)
                : parseOpenCodeVerboseModels(modelsRes.stdout);
            this.discoveredFreeModels = parsed.freeModels;

            if (parsed.freeModels.length === 0) {
              const reason =
                "No explicitly free OpenCode model IDs (opencode/*-free with zero cost) were returned. Paid and ambiguous models are blocked.";
              diagnostics.push(
                this.emitDiag("warn", "opencode_no_free_models", reason, "opencode"),
              );
              providers.push({
                id: "opencode",
                label: "OpenCode CLI",
                kind: "cli",
                detected: true,
                selectable: false,
                status: "unavailable",
                version: versionText,
                executablePath: openCodeAgent.executablePath,
                directExecutablePath: directExec.directPath,
                models: [],
                excludedNonFreeCount: parsed.excludedNonFreeCount,
                reason,
              });
            } else {
              this.syncCooldownFromStore();
              const inCooldown = Boolean(this.cooldownUntilMs && this.now().getTime() < this.cooldownUntilMs);
              const waitMin = inCooldown && this.cooldownUntilMs
                ? Math.max(1, Math.ceil((this.cooldownUntilMs - this.now().getTime()) / 60_000))
                : 0;
              const reason = inCooldown
                ? `Discovered ${parsed.freeModels.length} -free OpenCode model ID(s), but OpenCode is in persisted cooldown (~${waitMin} min left): ${this.lastFailureReason ?? "free-limit"}.`
                : this.majorVersion === 2
                  ? `Discovered ${parsed.freeModels.length} -free OpenCode model ID(s) via --standalone (${parsed.excludedNonFreeCount} non-free/ambiguous model(s) excluded). v2 plain output omits pricing JSON; discovery does not imply live readiness.`
                  : `Verified ${parsed.freeModels.length} explicitly free OpenCode model(s) (zero cost, -free suffix). ${parsed.excludedNonFreeCount} non-free/ambiguous opencode model(s) excluded; no paid default allowed.`;
              diagnostics.push(
                this.emitDiag(inCooldown ? "warn" : "info", inCooldown ? "opencode_in_cooldown" : "opencode_probe_ready", reason, "opencode"),
              );
              providers.push({
                id: "opencode",
                label: "OpenCode CLI",
                kind: "cli",
                detected: true,
                selectable: !inCooldown,
                status: inCooldown || this.majorVersion === 2 ? "unavailable" : "ready",
                version: versionText,
                executablePath: openCodeAgent.executablePath,
                directExecutablePath: directExec.directPath,
                models: parsed.freeModels,
                excludedNonFreeCount: parsed.excludedNonFreeCount,
                reason,
                ...(inCooldown
                  ? {
                      discoveryStatus: "detected" as const,
                      authStatus: "unverified" as const,
                      liveStatus: "unverified" as const,
                      quotaStatus: "previously_exhausted" as const,
                    }
                  : this.majorVersion === 2
                    ? {
                        discoveryStatus: "detected" as const,
                        authStatus: "unverified" as const,
                        liveStatus: "unverified" as const,
                        quotaStatus: "unverified" as const,
                      }
                    : {}),
              });
            }
          }
        } finally {
          this.removeDisposableDir(tempDir);
        }
      }
    }

    // Codex: explicitly unavailable until a verified safe zero-spend route is established.
    const codexAgent = byId.get("codex");
    providers.push({
      id: "codex",
      label: "Codex CLI",
      kind: "cli",
      detected: codexAgent?.cliStatus === "detected",
      selectable: false,
      status: "unavailable",
      version: null,
      executablePath: codexAgent?.executablePath ?? null,
      directExecutablePath: null,
      models: [],
      excludedNonFreeCount: 0,
      reason:
        codexAgent?.cliStatus === "detected"
          ? "Detected on PATH, but unavailable in Stage 2: no verified zero-spend route is established and Relay does not read Codex credentials."
          : "Codex CLI was not detected on PATH.",
    });

    // Ollama: deferred to Stage 4 backup route.
    const ollamaAgent = byId.get("ollama");
    providers.push({
      id: "ollama",
      label: "Ollama (local backup)",
      kind: "cli",
      detected: ollamaAgent?.cliStatus === "detected",
      selectable: false,
      status: "unavailable",
      version: null,
      executablePath: ollamaAgent?.executablePath ?? null,
      directExecutablePath: null,
      models: [],
      excludedNonFreeCount: 0,
      reason:
        ollamaAgent?.cliStatus === "detected"
          ? "Detected on PATH. Local backup routing is deferred to Stage 4 (not invoked in Stage 2)."
          : "Ollama CLI was not detected on PATH.",
    });

    // Separate Claude Code CLI vs Claude Desktop Free (MCP later).
    const claudeAgent = byId.get("claude-cli");
    providers.push({
      id: "claude-cli",
      label: "Claude Code CLI",
      kind: "cli",
      detected: claudeAgent?.cliStatus === "detected",
      selectable: false,
      status: "unavailable",
      version: null,
      executablePath: claudeAgent?.executablePath ?? null,
      directExecutablePath: null,
      models: [],
      excludedNonFreeCount: 0,
      reason:
        claudeAgent?.cliStatus === "detected"
          ? "Separate optional Claude Code CLI detected. Not enabled in Stage 2 (no zero-spend route configured)."
          : "Separate optional Claude Code CLI (claude) is not installed on PATH.",
    });

    providers.push({
      id: "claude-desktop",
      label: "Claude Desktop (Free)",
      kind: "desktop",
      detected: Boolean(claudeDesktop?.installed),
      selectable: false,
      status: "unavailable",
      version: null,
      executablePath: claudeDesktop?.path ?? null,
      directExecutablePath: null,
      models: [],
      excludedNonFreeCount: 0,
      reason: claudeDesktop?.installed
        ? "Installed separately from Claude Code CLI. Claude Desktop Free via MCP is planned for a later experiment, not Stage 2."
        : "Claude Desktop was not detected in standard install paths.",
    });

    const agyAgent = byId.get("agy");
    providers.push({
      id: "agy",
      label: "Antigravity CLI (agy)",
      kind: "cli",
      detected: agyAgent?.cliStatus === "detected",
      selectable: false,
      status: "unavailable",
      version: null,
      executablePath: agyAgent?.executablePath ?? null,
      directExecutablePath: null,
      models: [],
      excludedNonFreeCount: 0,
      reason: antigravityIde?.installed
        ? "Antigravity IDE is installed separately, but agy CLI is not on PATH and no Stage 2 CLI runner is enabled."
        : "agy CLI was not detected on PATH.",
    });

    return {
      probedAt: this.now().toISOString(),
      providers,
      diagnostics,
    };
  }

  /**
   * Executes one bounded, text-only, isolated OpenCode CLI turn and streams redacted events.
   */
  async runPrompt(params: RunPromptParams): Promise<RunPromptResult> {
    const startedDate = this.now();
    const startedAt = startedDate.toISOString();
    const timeoutMs = params.timeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;

    const failImmediate = (
      errorCode: string,
      message: string,
    ): RunPromptResult => {
      const completedAt = this.now().toISOString();
      const safeMessage = this.redact(message);
      this.emitDiag("warn", errorCode, safeMessage, "opencode");
      this.emitPrompt({
        requestId: params.requestId,
        timestamp: completedAt,
        type: "error",
        agent: "opencode",
        modelId: params.modelId,
        sessionId: params.sessionId ?? null,
        code: errorCode,
        message: safeMessage,
        durationMs: 0,
        exitCode: null,
      });
      return {
        requestId: params.requestId,
        status: "error",
        agent: "opencode",
        modelId: params.modelId,
        sessionId: params.sessionId ?? null,
        output: "",
        startedAt,
        completedAt,
        durationMs: 0,
        exitCode: null,
        error: safeMessage,
        errorCode,
        cost: null,
        tokens: null,
        isolatedRun: true,
        toolsRestricted: true,
      };
    };

    if (this.activeRuns.size > 0) {
      return failImmediate(
        "run_in_progress",
        "Another OpenCode prompt is already running. Wait for it to finish or cancel it first.",
      );
    }

    // Respect persisted retry-after cooldown without spawning or looping repeated 429 requests.
    this.syncCooldownFromStore();
    const nowMs = this.now().getTime();
    if (this.cooldownUntilMs && nowMs < this.cooldownUntilMs) {
      const waitMin = Math.max(1, Math.ceil((this.cooldownUntilMs - nowMs) / 60_000));
      return failImmediate(
        "quota_cooldown",
        `OpenCode is in cooldown for ~${waitMin} min after a prior rate/usage limit (${this.lastFailureReason ?? "free-limit"}). Not retrying automatically.`,
      );
    }

    if (this.discoveredFreeModels.length === 0 || !this.cachedDirectExec) {
      await this.probeProviders();
    }

    if (!this.cachedDirectExec) {
      return failImmediate(
        "opencode_unavailable",
        "OpenCode CLI is not available. Confirm installation and run Probe providers.",
      );
    }

    if (!isExplicitlyFreeModelId(params.modelId, this.discoveredFreeModels)) {
      return failImmediate(
        "model_not_allowed",
        `Model "${params.modelId}" is rejected. Only explicitly free discovered OpenCode models (opencode/*-free with zero cost) are allowed.`,
      );
    }

    const tempDir = this.createDisposableDir();
    const configJson = buildOpenCodeTextOnlyConfig();
    const args = [
      ...this.cachedDirectExec.prefixArgs,
      ...buildOpenCodeRunArgs({
        modelId: params.modelId,
        prompt: params.prompt,
        sessionId: params.sessionId ?? null,
        isolatedDir: tempDir,
        majorVersion: this.majorVersion,
      }),
    ];

    this.emitDiag(
      "info",
      "prompt_run_started",
      `Starting isolated text-only OpenCode run with ${params.modelId}${params.sessionId ? ` (session ${params.sessionId})` : " (new session)"}.`,
      "opencode",
    );
    this.emitPrompt({
      requestId: params.requestId,
      timestamp: startedAt,
      type: "started",
      agent: "opencode",
      modelId: params.modelId,
      sessionId: params.sessionId ?? null,
      message: "Starting isolated text-only OpenCode CLI process...",
    });

    return await new Promise<RunPromptResult>((resolve) => {
      let output = "";
      let stderrBuf = "";
      let sessionId: string | null = params.sessionId ?? null;
      let cost: number | null = null;
      let tokens: PromptTokens | null = null;
      let lastErrorMessage: string | null = null;
      let settled = false;
      let outcome: "completed" | "cancelled" | "timeout" | "error" = "completed";
      let errorCode: string | null = null;
      let rl: readline.Interface | null = null;
      let timer: NodeJS.Timeout | null = null;

      const elapsed = () => Math.max(0, this.now().getTime() - startedDate.getTime());

      const finalize = (exitCode: number | null) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        rl?.close();
        this.activeRuns.delete(params.requestId);
        this.removeDisposableDir(tempDir);

        const completedAt = this.now().toISOString();
        const durationMs = elapsed();
        const safeOutput = this.redact(output);
        let safeError = lastErrorMessage ? this.redact(lastErrorMessage) : null;

        if (outcome === "completed" && (exitCode !== 0 || lastErrorMessage)) {
          outcome = "error";
          const errClass = classifyOpenCodeError(errorCode, lastErrorMessage);
          if (errClass === "explicit_quota") {
            errorCode = "quota_exhausted";
            this.lastOutcomeState = "cooldown";
            this.lastFailureReason = lastErrorMessage ?? "Usage limit reached.";
            const minMatch = lastErrorMessage?.match(/retry after ~(\d+)\s*min/i);
            const cooldownMs = minMatch ? Number(minMatch[1]) * 60_000 : 10 * 60_000;
            this.cooldownUntilMs = this.now().getTime() + cooldownMs;
            this.cooldownScope = /free-limit/i.test(lastErrorMessage ?? "")
              ? "provider.free-limit"
              : "rate_limit";
            this.persistCooldown(this.cooldownUntilMs, this.lastFailureReason);
          } else if (errClass === "auth_error") {
            errorCode = "auth_error";
            this.lastOutcomeState = "blocked";
            this.lastFailureReason = lastErrorMessage ?? "Authentication error.";
          } else if (!errorCode) {
            errorCode = exitCode !== 0 ? "opencode_exit_error" : "opencode_error";
            this.lastFailureReason = lastErrorMessage ?? `exit code ${exitCode ?? "unknown"}`;
          }
          if (!safeError) {
            const stderrSummary = this.redact(stderrBuf.trim()).slice(0, 400);
            safeError = stderrSummary
              ? `OpenCode exited with code ${exitCode ?? "unknown"}: ${stderrSummary}`
              : `OpenCode exited with code ${exitCode ?? "unknown"} without returning output.`;
          }
        } else if (outcome === "completed" && safeOutput.trim()) {
          this.lastOutcomeState = "ready";
          this.lastFailureReason = null;
          this.cooldownUntilMs = null;
          this.cooldownScope = null;
          this.lastLiveSuccessAt = completedAt;
          this.persistCooldown(null, null);
        }
        this.lastCheckedAt = completedAt;

        if (outcome === "completed" && !safeOutput.trim()) {
          outcome = "error";
          errorCode = "empty_response";
          safeError =
            "OpenCode finished cleanly but returned no text response. Try refreshing models or retrying.";
        }

        if (outcome === "cancelled") {
          errorCode = "cancelled";
          safeError = safeError ?? "Run cancelled by user. Child process stopped.";
          this.emitDiag("info", "prompt_run_cancelled", safeError, "opencode");
          this.emitPrompt({
            requestId: params.requestId,
            timestamp: completedAt,
            type: "cancelled",
            agent: "opencode",
            modelId: params.modelId,
            sessionId,
            message: safeError,
            code: errorCode,
            durationMs,
            exitCode,
          });
        } else if (outcome === "timeout") {
          errorCode = "timeout";
          safeError =
            safeError ??
            `OpenCode timed out after ${Math.round(timeoutMs / 1000)}s. Child process stopped.`;
          this.emitDiag("warn", "prompt_run_timeout", safeError, "opencode");
          this.emitPrompt({
            requestId: params.requestId,
            timestamp: completedAt,
            type: "timeout",
            agent: "opencode",
            modelId: params.modelId,
            sessionId,
            message: safeError,
            code: errorCode,
            durationMs,
            exitCode,
          });
        } else if (outcome === "error") {
          this.emitDiag(
            "error",
            errorCode ?? "opencode_error",
            safeError ?? "OpenCode run failed.",
            "opencode",
          );
          this.emitPrompt({
            requestId: params.requestId,
            timestamp: completedAt,
            type: "error",
            agent: "opencode",
            modelId: params.modelId,
            sessionId,
            message: safeError ?? "OpenCode run failed.",
            code: errorCode ?? "opencode_error",
            durationMs,
            exitCode,
          });
        } else {
          this.emitDiag(
            "info",
            "prompt_run_completed",
            `OpenCode run completed in ${durationMs} ms using ${params.modelId}.`,
            "opencode",
          );
          this.emitPrompt({
            requestId: params.requestId,
            timestamp: completedAt,
            type: "completed",
            agent: "opencode",
            modelId: params.modelId,
            sessionId,
            durationMs,
            exitCode,
            cost,
            tokens,
          });
        }

        resolve({
          requestId: params.requestId,
          status: outcome,
          agent: "opencode",
          modelId: params.modelId,
          sessionId,
          output: safeOutput,
          startedAt,
          completedAt,
          durationMs,
          exitCode,
          error: safeError,
          errorCode,
          cost,
          tokens,
          isolatedRun: true,
          toolsRestricted: true,
        });
      };

      let child: ChildProcess;
      try {
        child = this.spawnFn(this.cachedDirectExec!.executable, args, {
          cwd: tempDir,
          env: buildIsolatedEnv(this.env, configJson),
          stdio: ["ignore", "pipe", "pipe"],
          shell: false,
          windowsHide: true,
        });
      } catch (err) {
        outcome = "error";
        errorCode = "spawn_failed";
        lastErrorMessage = `Failed to spawn OpenCode CLI: ${err instanceof Error ? err.message : String(err)}`;
        finalize(null);
        return;
      }

      const cancelRun = () => {
        if (settled) return;
        outcome = "cancelled";
        errorCode = "cancelled";
        lastErrorMessage = "Run cancelled by user. Child process stopped.";
        this.killTree(child);
        finalize(null);
      };

      this.activeRuns.set(params.requestId, {
        requestId: params.requestId,
        child,
        tempDir,
        cancel: cancelRun,
      });

      timer = setTimeout(() => {
        if (settled) return;
        outcome = "timeout";
        errorCode = "timeout";
        lastErrorMessage = `OpenCode timed out after ${Math.round(timeoutMs / 1000)}s. Child process stopped.`;
        this.killTree(child);
        finalize(null);
      }, timeoutMs);

      if (child.stdout) {
        rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        rl.on("line", (rawLine) => {
          if (settled) return;
          const parsed = parseOpenCodeJsonLine(rawLine);
          if (!parsed) {
            return;
          }
          if (parsed.sessionId && parsed.sessionId !== sessionId) {
            sessionId = parsed.sessionId;
            this.emitPrompt({
              requestId: params.requestId,
              timestamp: this.now().toISOString(),
              type: "session",
              agent: "opencode",
              modelId: params.modelId,
              sessionId,
            });
          }
          if (parsed.toolAttempt) {
            const msg = `Model attempted tool "${parsed.toolAttempt}" which is denied in Relay Stage 2 text-only mode.`;
            this.emitDiag("warn", "tool_blocked", msg, "opencode");
            this.emitPrompt({
              requestId: params.requestId,
              timestamp: this.now().toISOString(),
              type: "tool_blocked",
              agent: "opencode",
              modelId: params.modelId,
              sessionId,
              message: msg,
            });
          }
          if (parsed.text && output.length < MAX_OUTPUT_CHARS) {
            const remaining = MAX_OUTPUT_CHARS - output.length;
            const chunk = parsed.text.slice(0, remaining);
            output += chunk;
            this.emitPrompt({
              requestId: params.requestId,
              timestamp: this.now().toISOString(),
              type: "delta",
              agent: "opencode",
              modelId: params.modelId,
              sessionId,
              text: chunk,
            });
          }
          if (parsed.errorMessage) {
            lastErrorMessage = parsed.errorMessage;
          }
          if (parsed.cost !== undefined && parsed.cost !== null) {
            cost = (cost ?? 0) + parsed.cost;
          }
          if (parsed.tokens) {
            tokens = {
              input: (tokens?.input ?? 0) + parsed.tokens.input,
              output: (tokens?.output ?? 0) + parsed.tokens.output,
              reasoning: (tokens?.reasoning ?? 0) + parsed.tokens.reasoning,
            };
          }
        });
      }

      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (stderrBuf.length < MAX_STDERR_CHARS) {
          stderrBuf += chunk.toString();
        }
      });

      child.on("error", (err) => {
        if (settled) return;
        outcome = "error";
        errorCode = "spawn_error";
        lastErrorMessage = `OpenCode process error: ${err.message}`;
        finalize(null);
      });

      child.on("close", (code) => {
        finalize(code);
      });
    });
  }

  /**
   * Deduplicated availability check for OpenCode:
   *  - Always refreshes local CLI discovery/model list first.
   *  - NEVER sends inference while persisted cooldown is active (no early dispatch!).
   *  - After expiry, runs ONE bounded synthetic nonce probe pinned to a discovered -free model
   *    (default opencode/deepseek-v4.1-flash-free), zero fallback, zero retries.
   *  - Restores eligibility on proven recovery without silently changing active Team assignments.
   */
  async checkAvailability(options?: {
    modelId?: string;
    timeoutMs?: number;
    requestId?: string;
    allowLiveProbe?: boolean;
  }): Promise<OpenCodeAvailabilityCheckResult> {
    if (this.availabilityCheckInFlight) {
      const shared = await this.availabilityCheckInFlight;
      return { ...shared, deduplicated: true };
    }

    const pinnedModel = options?.modelId?.trim() || "opencode/deepseek-v4.1-flash-free";
    const task = (async (): Promise<OpenCodeAvailabilityCheckResult> => {
      const checkedAt = this.now().toISOString();
      this.syncCooldownFromStore();
      await this.probeProviders();
      this.syncCooldownFromStore();

      const nowMs = this.now().getTime();
      if (!this.cachedDirectExec) {
        return {
          status: "unavailable",
          modelId: pinnedModel,
          spawnedInference: false,
          deduplicated: false,
          remainingMs: 0,
          cooldownUntilMs: null,
          cooldownScope: null,
          lastCheckedAt: checkedAt,
          lastLiveSuccessAt: this.lastLiveSuccessAt,
          freeModelCount: this.discoveredFreeModels.length,
          errorCode: "opencode_unavailable",
          message: "OpenCode CLI is not available on PATH.",
        };
      }

      if (this.cooldownUntilMs && nowMs < this.cooldownUntilMs) {
        const remainingMs = this.cooldownUntilMs - nowMs;
        const waitMin = Math.max(1, Math.ceil(remainingMs / 60_000));
        return {
          status: "cooldown",
          modelId: pinnedModel,
          spawnedInference: false,
          deduplicated: false,
          remainingMs,
          cooldownUntilMs: this.cooldownUntilMs,
          cooldownScope: this.cooldownScope ?? "provider.free-limit",
          lastCheckedAt: checkedAt,
          lastLiveSuccessAt: this.lastLiveSuccessAt,
          freeModelCount: this.discoveredFreeModels.length,
          errorCode: "quota_cooldown",
          message: `OpenCode is still in persisted cooldown (~${waitMin} min left, scope: ${this.cooldownScope ?? "provider.free-limit"}). Discovery refreshed; zero inference dispatched.`,
        };
      }

      if (!isExplicitlyFreeModelId(pinnedModel, this.discoveredFreeModels)) {
        return {
          status: "model_not_found",
          modelId: pinnedModel,
          spawnedInference: false,
          deduplicated: false,
          remainingMs: 0,
          cooldownUntilMs: null,
          cooldownScope: null,
          lastCheckedAt: checkedAt,
          lastLiveSuccessAt: this.lastLiveSuccessAt,
          freeModelCount: this.discoveredFreeModels.length,
          errorCode: "model_not_allowed",
          message: `Pinned model "${pinnedModel}" was not found among ${this.discoveredFreeModels.length} discovered -free OpenCode models.`,
        };
      }

      if (options?.allowLiveProbe === false) {
        return {
          status: "unavailable",
          modelId: pinnedModel,
          spawnedInference: false,
          deduplicated: false,
          remainingMs: 0,
          cooldownUntilMs: null,
          cooldownScope: null,
          lastCheckedAt: checkedAt,
          lastLiveSuccessAt: this.lastLiveSuccessAt,
          freeModelCount: this.discoveredFreeModels.length,
          errorCode: "probe_deferred",
          message: `Cooldown elapsed and ${pinnedModel} is discovered, but live inference probe was deferred (discovery only).`,
        };
      }

      const nonce = `RELAY_OK_${this.now().getTime().toString(36).toUpperCase()}`;
      const res = await this.runPrompt({
        requestId: options?.requestId ?? `oc-avail-${this.now().getTime()}`,
        agent: "opencode",
        modelId: pinnedModel,
        prompt: `Reply with the exact token: ${nonce}`,
        timeoutMs: Math.min(Math.max(options?.timeoutMs ?? 25_000, 1_500), 35_000),
      });

      const finishedAt = this.now().toISOString();
      if (res.status === "completed" && res.output.trim().length > 0) {
        return {
          status: "ready",
          modelId: pinnedModel,
          spawnedInference: true,
          deduplicated: false,
          remainingMs: 0,
          cooldownUntilMs: null,
          cooldownScope: null,
          lastCheckedAt: finishedAt,
          lastLiveSuccessAt: this.lastLiveSuccessAt ?? finishedAt,
          freeModelCount: this.discoveredFreeModels.length,
          errorCode: null,
          message: `Live check succeeded on ${pinnedModel}. Eligibility restored (active Team assignments unchanged).`,
        };
      }

      const afterStatus = this.getRuntimeStatus();
      const remainingMs =
        afterStatus.cooldownUntilMs && afterStatus.cooldownUntilMs > this.now().getTime()
          ? afterStatus.cooldownUntilMs - this.now().getTime()
          : 0;
      const mappedStatus: OpenCodeAvailabilityCheckResult["status"] =
        res.status === "cancelled"
          ? "cancelled"
          : res.status === "timeout"
            ? "timeout"
            : afterStatus.state === "cooldown"
              ? "cooldown"
              : "error";
      return {
        status: mappedStatus,
        modelId: pinnedModel,
        spawnedInference: true,
        deduplicated: false,
        remainingMs,
        cooldownUntilMs: afterStatus.cooldownUntilMs,
        cooldownScope: afterStatus.cooldownScope ?? null,
        lastCheckedAt: finishedAt,
        lastLiveSuccessAt: this.lastLiveSuccessAt,
        freeModelCount: this.discoveredFreeModels.length,
        errorCode: res.errorCode,
        message: res.error ?? `Availability check ended with ${res.status}.`,
      };
    })();

    this.availabilityCheckInFlight = task;
    try {
      return await task;
    } finally {
      if (this.availabilityCheckInFlight === task) {
        this.availabilityCheckInFlight = null;
      }
    }
  }

  cancel(requestId: string): boolean {
    const active = this.activeRuns.get(requestId);
    if (!active) {
      return false;
    }
    active.cancel();
    return true;
  }

  cancelAll(): void {
    for (const active of Array.from(this.activeRuns.values())) {
      active.cancel();
    }
  }
}
