import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { discoverAgents, resolveOfficialCliLaunch } from "./discovery.js";
import { loadScopedApiKey, type ScopedKeyLoaderOptions } from "./envLoader.js";
import { ExternalCliRunner } from "./externalCliRunner.js";
import {
  DEFAULT_OLLAMA_BASE_URL,
  PREFERRED_OLLAMA_MODEL,
  type FetchLike,
} from "./ollama.js";
import { CutOffError } from "./failures.js";
import type { OpenCodeRunner } from "./opencode.js";
import {
  assignEmployeeForSubtask,
  buildHostFallbackPlan,
  validateBrainPlan,
  type EmployeeAssignmentDecision,
  type EmployeeCandidate,
  type PlanSubtask,
  type ValidatedPlan,
} from "./planner.js";
import {
  retrieveRelevantProjectMemory,
  type StoredProjectMemory,
} from "./projectMemory.js";
import { redactSecrets } from "./redact.js";
import { SessionSupervisor, type RecoveryCheckpoint, type RouteCandidate } from "./sessions.js";
import { hashRevision, type RelayStore } from "./store.js";
import { getWorktreeDiff, inspectGitRepo, type ManagedWorktree } from "./worktrees.js";
import {
  checkActionApproval,
  verifyShippingResponse,
  type VerificationResult,
} from "./verifier.js";
import { isEventStream, readEvents } from "./sse.js";
import { GEMINI_FLASH_ENDPOINT, GEMINI_FLASH_MODEL, GROQ_CHAT_ENDPOINT, GROQ_MODEL } from "./workflowDraft.js";
import { screenRepairEdits } from "./repairPolicy.js";
import {
  applyApprovedPatch,
  mergeRollbackSnapshots,
  previewPatch,
  runApprovedProjectTest,
  scanWorkspaceContext,
  sha256Text,
  validateRelPath,
  type ApprovedTestCommandId,
  type PatchFileEdit,
  type PatchPreviewResult,
  type ProjectTestResult,
  type RollbackSnapshot,
} from "./workspace.js";

export const TeamProviderIdSchema = z.enum([
  "groq",
  "gemini",
  "ollama",
  "opencode",
  "codex",
  "claude-code",
  "custom-openai",
]);
export type TeamProviderId = z.infer<typeof TeamProviderIdSchema>;

export const TeamRoleIdSchema = z.enum([
  "manager",
  "builder",
  "reviewer",
  "tester",
]);
export type TeamRoleId = z.infer<typeof TeamRoleIdSchema>;

export const RoleModelTargetSchema = z.strictObject({
  provider: TeamProviderIdSchema,
  modelId: z.string().min(1).max(160),
});
export type RoleModelTarget = z.infer<typeof RoleModelTargetSchema>;

export const RoleAssignmentSchema = z.strictObject({
  primary: RoleModelTargetSchema,
  fallbacks: z.array(RoleModelTargetSchema).max(3).default([]),
  pinned: z.boolean().optional(),
});
export type RoleAssignment = z.infer<typeof RoleAssignmentSchema>;

export const CustomOpenAiConfigSchema = z.strictObject({
  baseUrl: z.string().url().max(300),
  modelId: z.string().min(1).max(160),
  label: z.string().min(1).max(80).default("Custom OpenAI-Compatible (Kaggle / Colab / LM Studio)"),
  /** For Qwen3 and similar on llama.cpp, vLLM or SGLang: answer directly instead of thinking first. Other servers may refuse the field. */
  disableThinking: z.boolean().optional(),
});
export type CustomOpenAiConfig = z.infer<typeof CustomOpenAiConfigSchema>;

export const TeamConfigSchema = z.strictObject({
  manager: RoleAssignmentSchema,
  builder: RoleAssignmentSchema,
  reviewer: RoleAssignmentSchema,
  maxRounds: z.number().int().min(1).max(3).default(2),
  customEndpoint: CustomOpenAiConfigSchema.nullable().optional(),
});
export type TeamConfig = z.infer<typeof TeamConfigSchema>;

export function buildDefaultTeamConfig(): TeamConfig {
  return {
    // Default Brain: local Ollama qwen3.5:4b (zero spend); optional cloud 32B tried when configured.
    manager: {
      primary: { provider: "ollama", modelId: PREFERRED_OLLAMA_MODEL },
      fallbacks: [
        { provider: "groq", modelId: GROQ_MODEL },
        { provider: "gemini", modelId: GEMINI_FLASH_MODEL },
      ],
    },
    builder: {
      primary: { provider: "ollama", modelId: PREFERRED_OLLAMA_MODEL },
      fallbacks: [
        { provider: "groq", modelId: GROQ_MODEL },
        { provider: "gemini", modelId: GEMINI_FLASH_MODEL },
      ],
    },
    reviewer: {
      primary: { provider: "groq", modelId: GROQ_MODEL },
      fallbacks: [
        { provider: "gemini", modelId: GEMINI_FLASH_MODEL },
        { provider: "ollama", modelId: PREFERRED_OLLAMA_MODEL },
      ],
    },
    maxRounds: 2,
    customEndpoint: null,
  };
}

export interface TeamMessage {
  id: string;
  runId: string;
  round: number;
  role: TeamRoleId;
  provider: string;
  modelId: string;
  status: "completed" | "failed" | "failover" | "blocked" | "approved" | "changes_requested";
  content: string;
  failoverFrom?: string;
  simulated?: boolean;
  durationMs: number;
  timestamp: string;
}

export interface TeamEvent {
  runId: string;
  type: "run_started" | "role_started" | "role_failover" | "role_message" | "verify_result" | "run_finished";
  role?: TeamRoleId;
  round?: number;
  provider?: string;
  modelId?: string;
  status?: string;
  message?: string;
  entry?: TeamMessage;
  verification?: VerificationResult;
  timestamp: string;
}

export interface SubtaskExecutionRecord {
  id: string;
  title: string;
  role: "manager" | "builder" | "reviewer";
  dependsOn: string[];
  acceptanceCheck: string;
  status: "completed" | "failed" | "paused_no_eligible_route" | "skipped";
  assignedProvider: string | null;
  assignedModelId: string | null;
  pinned: boolean;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  assignmentReason: string;
  outputSummary: string;
  durationMs: number;
}

export interface TeamRunResult {
  runId: string;
  goal: string;
  projectRoot?: string | null;
  worktreeId?: string | null;
  worktreePath?: string | null;
  branchName?: string | null;
  baseHeadSha?: string | null;
  mainTouched?: boolean;
  pendingStatus?: string | null;
  attributionLabel?: "primary" | "same_model_fallback" | "cross_provider_fallback" | "injected_fault" | "external_limit";
  revisionHash: string;
  status:
  | "completed"
  | "failed"
  | "blocked_approval_gate"
  | "awaiting_patch_approval"
  | "awaiting_assisted_builder"
  | "paused_crash_recovery"
  | "paused_no_eligible_route"
  | "cancelled";
  roundsCompleted: number;
  messages: TeamMessage[];
  finalOutput: string | null;
  verification: VerificationResult | null;
  patchPreview?: PatchPreviewResult | null;
  proposedEdits?: PatchFileEdit[] | null;
  testResult?: ProjectTestResult | null;
  rollbackSnapshot?: RollbackSnapshot | null;
  failoverCount: number;
  supervisorNote?: string;
  plan?: ValidatedPlan | null;
  planSource?: "brain" | "host_fallback";
  planValidationError?: string | null;
  subtaskResults?: SubtaskExecutionRecord[];
  routingDecisions?: EmployeeAssignmentDecision[];
  memoryUsed?: StoredProjectMemory[];
  memoryExcludedConflicts?: Array<{ topicKey: string; entryIds: string[]; reason: string }>;
  sameModelRoles?: boolean;
  pausedReason?: string | null;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  summary: string;
  teamConfig: TeamConfig;
}

export interface TeamRunRequest {
  runId?: string;
  goal: string;
  projectRoot?: string;
  /** P0 B: binds run strictly to an existing Relay-managed worktree owned by projectRoot. */
  worktreeId?: string;
  teamConfig?: TeamConfig;
  workspaceHint?: string;
  /** When set, Relay pauses honestly instead of silently substituting local Qwen. */
  assistedBuilderLabel?: string;
  /** Clearly labeled simulated crash checkpoint test (saves recovery state without mutating files). */
  simulateCrashBeforeApply?: boolean;
  simulateFailRole?: "none" | "manager" | "builder" | "reviewer";
  /** Optional explicit candidate pool (used by deterministic offline routing tests). */
  candidatePoolOverride?: EmployeeCandidate[];
  /** Enforces strict zero-cost routing (default true; prevents silent spending). */
  requireZeroCost?: boolean;
  /** Per-run, provider-specific authorization (default [] = OFF). Never inferred from installed status. */
  authorizedProviders?: Array<"codex" | "claude-code">;
  /** Test seam ONLY — never exposed via RPC. */
  externalCliFixtures?: Partial<Record<"codex" | "claude-code", { command: string; args: string[]; label: string }>>;
  timeoutMsPerCall?: number;
}

/**
 * Extracts proposed file edits from Builder output using fenced blocks labeled with `path=...`
 * (e.g. ```js path=math.mjs) or a JSON fenced block containing `{ "edits": [...] }`.
 */
export function extractProposedFileEdits(
  text: string,
  rootDir: string,
): { edits: PatchFileEdit[]; rejectedPaths: string[] } {
  const byPath = new Map<string, PatchFileEdit>();
  const rejectedPaths: string[] = [];

  const addEdit = (rawRel: string, content: string) => {
    try {
      const { absPath, relPath } = validateRelPath(rootDir, rawRel.trim());
      byPath.set(relPath, {
        relPath,
        // Read from disk, not from the bounded context scan, which omits files in large checkouts.
        expectedSha256: existsSync(absPath) ? sha256Text(readFileSync(absPath, "utf8")) : null,
        newContent: content.endsWith("\n") ? content : `${content}\n`,
      });
    } catch {
      rejectedPaths.push(rawRel.trim());
    }
  };

  // Format 1: ```lang path=relative/file.ext
  const fenceRegex = /```[^\r\n`]*?\b(?:path|file)=([^\s`]+)[^\r\n]*\r?\n([\s\S]*?)```/gi;
  for (const m of text.matchAll(fenceRegex)) {
    if (m[1] && m[2] !== undefined) {
      addEdit(m[1], m[2]);
    }
  }

  // Format 2: JSON { "edits": [{ "relPath": "...", "newContent": "..." }] }
  if (byPath.size === 0) {
    const jsonBlocks = Array.from(text.matchAll(/```json\s*\r?\n([\s\S]*?)```/gi)).map((m) => m[1] ?? "");
    for (const raw of jsonBlocks) {
      try {
        const parsed = JSON.parse(raw) as { edits?: Array<{ relPath?: unknown; path?: unknown; newContent?: unknown; content?: unknown }> };
        if (Array.isArray(parsed.edits)) {
          for (const e of parsed.edits) {
            const p = typeof e.relPath === "string" ? e.relPath : typeof e.path === "string" ? e.path : "";
            const c = typeof e.newContent === "string" ? e.newContent : typeof e.content === "string" ? e.content : null;
            if (p && c !== null) addEdit(p, c);
          }
        }
      } catch {
        // Ignore invalid JSON blocks.
      }
    }
  }

  return { edits: Array.from(byPath.values()), rejectedPaths };
}

export interface TeamRunnerOptions {
  fetchFn?: FetchLike;
  ollamaBaseUrl?: string;
  opencodeRunner?: OpenCodeRunner;
  externalCliRunner?: ExternalCliRunner;
  loaderOptions?: ScopedKeyLoaderOptions;
  now?: () => Date;
  onTeamEvent?: (event: TeamEvent) => void;
}

const DEFAULT_CALL_TIMEOUT_MS = 35_000;

function isLoopbackHost(hostname: string): boolean {
  return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(hostname.toLowerCase());
}

export function validateCustomEndpointUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (/openrouter/i.test(parsed.hostname)) {
    throw new Error("OpenRouter is disallowed by project policy (DECISIONS.md #7).");
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
    throw new Error("Custom OpenAI-compatible endpoint must use HTTPS (or HTTP loopback).");
  }
  return parsed;
}

interface OllamaReply { done_reason?: unknown; message?: { content?: unknown }; prompt_eval_count?: unknown; eval_count?: unknown }

/** Reads one JSON object per line and joins them into the reply an unstreamed call would give. */
async function readOllamaStream(body: ReadableStream<Uint8Array>, onText: (piece: string) => void): Promise<OllamaReply> {
  let text = "";
  let rest = "";
  let last: OllamaReply = {};
  const take = (line: string) => {
    if (!line.trim()) return;
    const part = JSON.parse(line) as OllamaReply & { error?: unknown };
    if (part.error) throw new Error(`Ollama: ${String(part.error)}`);
    if (typeof part.message?.content === "string" && part.message.content) {
      text += part.message.content;
      onText(part.message.content);
    }
    last = part;
  };
  const reader = body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    rest += done ? decoder.decode() : decoder.decode(value, { stream: true });
    const lines = rest.split("\n");
    rest = lines.pop()!;
    lines.forEach(take);
    if (done) break;
  }
  take(rest);
  return { ...last, message: { content: text } };
}

const GEMINI_THINKING_ROOM = 2_000;

export async function callSingleTarget(options: {
  target: RoleModelTarget;
  system: string;
  user: string;
  timeoutMs: number;
  signal: AbortSignal;
  fetchFn: FetchLike;
  ollamaBaseUrl: string;
  opencodeRunner?: OpenCodeRunner;
  externalCliRunner?: ExternalCliRunner;
  store?: RelayStore;
  runId?: string;
  taskId?: string;
  projectRoot?: string | null;
  worktreeId?: string | null;
  worktreePath?: string | null;
  role?: "manager" | "builder" | "reviewer";
  pinned?: boolean;
  authorizedProviders?: ReadonlyArray<"codex" | "claude-code">;
  externalCliFixtures?: Partial<Record<"codex" | "claude-code", { command: string; args: string[]; label: string }>>;
  onChunk?: (chunk: string) => void;
  /** Hears the reply while it is written, where the provider can stream. */
  onText?: (piece: string) => void;
  loaderOptions?: ScopedKeyLoaderOptions;
  customEndpoint?: CustomOpenAiConfig | null;
  /** Room for the reply. The defaults suit short reviews, not whole files. */
  maxOutputTokens?: number;
  /** Local models only: prompt plus reply. Ollama silently drops the start of longer prompts. */
  contextTokens?: number;
  /** Constrains the reply to this JSON schema where the provider supports it. */
  jsonSchema?: unknown;
  temperature?: number;
}): Promise<{ text: string; tokens?: { input: number; output: number }; model?: string }> {
  const combined = new AbortController();
  const onParentAbort = () => combined.abort();
  options.signal.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => combined.abort(), options.timeoutMs);

  let secretToRedact: string[] = [];
  try {
    // Stage 4C: Unified permission-gated dispatch for Codex CLI & Claude Code CLI through ExternalCliRunner.
    if (options.target.provider === "codex" || options.target.provider === "claude-code") {
      const cliProvider = options.target.provider;
      const authorized = Boolean(options.authorizedProviders?.includes(cliProvider));
      if (!authorized) {
        throw new Error(
          `Fail-closed gate: ${cliProvider} requires explicit per-run opt-in for potential subscription or paid usage. Zero quota spent; never spawned.`,
        );
      }
      if (!options.externalCliRunner || !options.store) {
        throw new Error(`External CLI runner not attached for ${cliProvider}.`);
      }
      const targetDir = options.worktreePath ?? options.projectRoot;
      if (!targetDir) {
        throw new Error(`${cliProvider} requires an approved project or isolated worktree folder.`);
      }
      const cliRunId = `${options.runId ?? "team"}-${cliProvider}-${options.role ?? "builder"}-${Date.now()}`;
      const onCancel = () => {
        options.externalCliRunner?.cancel(cliRunId);
      };
      options.signal.addEventListener("abort", onCancel, { once: true });
      try {
        const res = await options.externalCliRunner.run(options.store, {
          runId: cliRunId,
          taskId: options.taskId ?? options.runId ?? cliRunId,
          projectRoot: options.projectRoot ?? targetDir,
          worktreeId: options.worktreeId ?? undefined,
          worktreePath: targetDir,
          role: options.role ?? "builder",
          provider: cliProvider,
          modelId: options.target.modelId,
          prompt: `${options.system}\n\n${options.user}`,
          userOptInPaidOrSubscription: true,
          pinned: options.pinned,
          timeoutMs: options.timeoutMs,
          fixtureOverride: options.externalCliFixtures?.[cliProvider],
          onChunk: (chunk) => {
            if (!options.signal.aborted) {
              options.onChunk?.(chunk);
            }
          },
        });
        if (options.signal.aborted) {
          throw new Error("Run cancelled by user.");
        }
        if (res.status !== "completed" && res.status !== "awaiting_patch_approval") {
          throw new Error(res.error ?? `${cliProvider} returned ${res.status}.`);
        }
        if (!res.output.trim()) {
          throw new Error(`${cliProvider} returned empty output.`);
        }
        return { text: res.output.trim() };
      } finally {
        options.signal.removeEventListener("abort", onCancel);
      }
    }

    // P0 A: Route OpenCode strictly through OpenCodeRunner (deny-all permissions, isolated dir, cooldown respect).
    if (options.target.provider === "opencode") {
      if (!options.opencodeRunner) {
        throw new Error("OpenCode runner is not attached in this worker.");
      }
      const reqId = `team-oc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const onCancel = () => {
        options.opencodeRunner?.cancel(reqId);
      };
      options.signal.addEventListener("abort", onCancel, { once: true });
      try {
        const res = await options.opencodeRunner.runPrompt({
          requestId: reqId,
          agent: "opencode",
          modelId: options.target.modelId,
          prompt: `${options.system}\n\n${options.user}`,
          timeoutMs: options.timeoutMs,
        });
        if (res.status !== "completed" || !res.output.trim()) {
          throw new Error(
            res.error ?? `OpenCode returned ${res.status} (${res.errorCode ?? "unknown"}).`,
          );
        }
        return {
          text: res.output.trim(),
          tokens: res.tokens ? { input: res.tokens.input, output: res.tokens.output } : undefined,
        };
      } finally {
        options.signal.removeEventListener("abort", onCancel);
      }
    }

    if (options.target.provider === "ollama") {
      const url = new URL(options.ollamaBaseUrl);
      if (!isLoopbackHost(url.hostname)) {
        throw new Error("Refusing non-loopback Ollama host.");
      }
      const res = await options.fetchFn(`${url.origin}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: options.target.modelId,
          stream: Boolean(options.onText),
          keep_alive: "10m",
          ...(options.target.modelId === PREFERRED_OLLAMA_MODEL ? { think: false } : {}),
          ...(options.jsonSchema ? { format: options.jsonSchema } : {}),
          options: {
            temperature: options.temperature ?? 0.2,
            num_predict: options.maxOutputTokens ?? 512,
            ...(options.contextTokens ? { num_ctx: options.contextTokens } : {}),
          },
          messages: [
            { role: "system", content: options.system },
            { role: "user", content: options.user },
          ],
        }),
        signal: combined.signal,
      });
      if (!res.ok) {
        throw new Error(`Ollama HTTP ${res.status}`);
      }
      const data = (options.onText && res.body ? await readOllamaStream(res.body, options.onText) : await res.json()) as OllamaReply;
      const text = typeof data.message?.content === "string" ? data.message.content.trim() : "";
      if (!text) throw new Error("Ollama returned empty text.");
      if (options.maxOutputTokens && data.done_reason === "length") {
        throw new CutOffError(options.maxOutputTokens, text);
      }
      return {
        text,
        tokens: {
          input: typeof data.prompt_eval_count === "number" ? data.prompt_eval_count : 0,
          output: typeof data.eval_count === "number" ? data.eval_count : 0,
        },
      };
    }

    if (options.target.provider === "groq") {
      const apiKey = loadScopedApiKey("GROQ_API_KEY", options.loaderOptions);
      if (!apiKey) {
        throw new Error("GROQ_API_KEY is not configured.");
      }
      secretToRedact = [apiKey];
      const groqModel = options.target.modelId || GROQ_MODEL;
      const res = await options.fetchFn(GROQ_CHAT_ENDPOINT, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: groqModel,
          ...(options.onText ? { stream: true } : {}),
          temperature: options.temperature ?? 0.2,
          max_tokens: options.maxOutputTokens ?? 900,
          ...(options.jsonSchema ? { response_format: { type: "json_object" } } : {}),
          ...(/gpt-oss/i.test(groqModel) ? { reasoning_effort: "low" } : {}),
          messages: [
            // Groq only promises some JSON, so the shape is spelled out.
            { role: "system", content: options.jsonSchema ? `${options.system}\n\nJSON SCHEMA:\n${JSON.stringify(options.jsonSchema)}` : options.system },
            { role: "user", content: options.user },
          ],
        }),
        signal: combined.signal,
      });
      if (!res.ok) {
        const body = redactSecrets(await res.text(), secretToRedact).slice(0, 220);
        const hint =
          res.status === 401
            ? " (auth invalid/missing)"
            : res.status === 403
              ? " (access/network forbidden — distinct from 401)"
              : res.status === 429
                ? " (rate/quota limit reached)"
                : "";
        throw new Error(`Groq HTTP ${res.status}${hint}: ${body || res.statusText}`);
      }
      if (options.onText && res.body && isEventStream(res)) {
        let text = "";
        let ended: unknown;
        await readEvents(res.body, (d) => {
          const c = (d as { choices?: { finish_reason?: unknown; delta?: { content?: unknown } }[]; error?: { message?: string } });
          if (c.error) throw new Error(`Groq: ${redactSecrets(c.error.message ?? "stream failed", secretToRedact)}`);
          const piece = c.choices?.[0]?.delta?.content;
          ended = c.choices?.[0]?.finish_reason ?? ended;
          if (typeof piece !== "string" || !piece) return;
          text += piece;
          options.onText!(piece);
        });
        if (options.maxOutputTokens && ended === "length") throw new CutOffError(options.maxOutputTokens, text.trim());
        if (!text.trim()) throw new Error("Groq returned empty text.");
        return { text: text.trim() };
      }
      const data = (await res.json()) as {
        choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown; reasoning?: unknown } }>;
      };
      const choice = data.choices?.[0];
      const text =
        typeof choice?.message?.content === "string"
          ? choice.message.content.trim()
          : "";
      if (!text) {
        if (choice?.finish_reason === "length" && choice.message?.reasoning) {
          throw new Error("Groq exhausted max_tokens during reasoning before emitting final content (finish_reason=length).");
        }
        throw new Error("Groq returned empty text.");
      }
      return { text };
    }

    if (options.target.provider === "gemini") {
      const apiKey = loadScopedApiKey("GEMINI_API_KEY", options.loaderOptions);
      if (!apiKey) {
        throw new Error("GEMINI_API_KEY is not configured.");
      }
      secretToRedact = [apiKey];
      const streaming = Boolean(options.onText);
      const model = options.target.modelId && /^[\w.-]+$/.test(options.target.modelId) ? options.target.modelId : GEMINI_FLASH_MODEL;
      const address = GEMINI_FLASH_ENDPOINT.replace(`${GEMINI_FLASH_MODEL}:generateContent`, `${model}:${streaming ? "streamGenerateContent?alt=sse" : "generateContent"}`);
      const res = await options.fetchFn(address, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: options.system }] },
          contents: [{ role: "user", parts: [{ text: options.user }] }],
          generationConfig: {
            temperature: options.temperature ?? 0.2,
            // Gemini counts its thinking as output, so a short answer needs room for both.
            maxOutputTokens: (options.maxOutputTokens ?? 900) + GEMINI_THINKING_ROOM,
            ...(options.jsonSchema ? { responseMimeType: "application/json", responseJsonSchema: options.jsonSchema } : {}),
          },
        }),
        signal: combined.signal,
      });
      if (!res.ok) {
        const body = redactSecrets(await res.text(), secretToRedact).slice(0, 220);
        throw new Error(`Gemini HTTP ${res.status}: ${body || res.statusText}`);
      }
      type Piece = { candidates?: Array<{ finishReason?: unknown; content?: { parts?: Array<{ text?: unknown; thought?: unknown }> } }> };
      const said = (d: Piece) => d.candidates?.[0]?.content?.parts?.map((p) => (typeof p?.text === "string" && p.thought !== true ? p.text : "")).join("") ?? "";
      let text = "";
      let ended: unknown;
      if (streaming && res.body && isEventStream(res)) {
        await readEvents(res.body, (d) => {
          const piece = said(d as Piece);
          ended = (d as Piece).candidates?.[0]?.finishReason ?? ended;
          text += piece;
          if (piece) options.onText!(piece);
        });
      } else {
        const data = (await res.json()) as Piece;
        text = said(data);
        ended = data.candidates?.[0]?.finishReason;
      }
      text = text.trim();
      if (options.maxOutputTokens && ended === "MAX_TOKENS") throw new CutOffError(options.maxOutputTokens, text);
      if (!text) throw new Error("Gemini returned empty text.");
      return { text, model };
    }

    // custom-openai (Kaggle T4x2 / Colab / LM Studio hook — opt-in, no default paid calls)
    if (!options.customEndpoint?.baseUrl) {
      throw new Error("No custom OpenAI-compatible endpoint URL configured (e.g. Kaggle/Colab/LM Studio).");
    }
    const base = validateCustomEndpointUrl(options.customEndpoint.baseUrl);
    const endpoint = base.pathname.endsWith("/chat/completions")
      ? base.toString()
      : `${base.origin}${base.pathname.replace(/\/+$/, "")}/chat/completions`;
    const customApiKey = loadScopedApiKey("CUSTOM_OPENAI_API_KEY", options.loaderOptions);
    if (customApiKey) secretToRedact = [customApiKey];
    const res = await options.fetchFn(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(customApiKey ? { authorization: `Bearer ${customApiKey}` } : {}),
      },
      body: JSON.stringify({
        model: options.target.modelId || options.customEndpoint.modelId,
        temperature: options.temperature ?? 0.2,
        max_tokens: options.maxOutputTokens ?? 900,
        ...(options.jsonSchema
          ? { response_format: { type: "json_schema", json_schema: { name: "reply", schema: options.jsonSchema } } }
          : {}),
        ...(options.customEndpoint.disableThinking ? { chat_template_kwargs: { enable_thinking: false } } : {}),
        messages: [
          { role: "system", content: options.system },
          { role: "user", content: options.user },
        ],
      }),
      signal: combined.signal,
    });
    if (!res.ok) {
      const body = redactSecrets(await res.text()).slice(0, 220);
      throw new Error(`Custom endpoint HTTP ${res.status}: ${body || res.statusText}`);
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: unknown }; finish_reason?: string }>;
      model?: unknown;
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
    };
    // Reasoning models write their thoughts first. Only what follows is the answer.
    const text =
      typeof data.choices?.[0]?.message?.content === "string"
        ? data.choices[0].message.content.replace(/^\s*<think>[\s\S]*?<\/think>/, "").trim()
        : "";
    if (options.maxOutputTokens && data.choices?.[0]?.finish_reason === "length") {
      // An unfinished thought is not an answer.
      throw new CutOffError(options.maxOutputTokens, text.startsWith("<think>") ? "" : text);
    }
    if (!text) throw new Error("Custom endpoint returned empty text.");
    const count = (n: unknown) => (typeof n === "number" ? n : 0);
    return {
      text, tokens: { input: count(data.usage?.prompt_tokens), output: count(data.usage?.completion_tokens) },
      ...(typeof data.model === "string" ? { model: data.model.slice(0, 160) } : {}),
    };
  } catch (err) {
    if (options.signal.aborted) {
      throw new Error("Run cancelled by user.");
    }
    if (err instanceof CutOffError) throw err;
    if (err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message))) {
      throw new Error(`Timed out after ${Math.round(options.timeoutMs / 1000)}s.`);
    }
    throw new Error(redactSecrets(err instanceof Error ? err.message : String(err), secretToRedact));
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", onParentAbort);
  }
}

function isShippingFixtureGoal(goal: string): boolean {
  return /\b(freeShipping|free[- ]shipping|totalCents|discountCents|shipping[- ]policy)\b/i.test(
    goal,
  );
}

function parseReviewVerdict(text: string): "approved" | "changes_requested" {
  const upper = text.toUpperCase();
  if (/\bVERDICT\s*:\s*CHANGES_REQUESTED\b/.test(upper)) {
    return "changes_requested";
  }
  const firstLine = upper.trim().split(/\r?\n/, 1)[0]?.trim();
  return firstLine === "VERDICT: APPROVED" ? "approved" : "changes_requested";
}

export class TeamOrchestrator {
  private readonly fetchFn: FetchLike;
  private readonly ollamaBaseUrl: string;
  private readonly opencodeRunner?: OpenCodeRunner;
  private readonly externalCliRunner: ExternalCliRunner;
  private readonly loaderOptions?: ScopedKeyLoaderOptions;
  private readonly now: () => Date;
  private readonly onTeamEvent?: (event: TeamEvent) => void;
  private readonly active = new Map<string, { ctrl: AbortController; taskId?: string; sessionId?: string }>();
  private readonly supervisor = new SessionSupervisor();
  private readonly autoRecoveryAttempted = new Set<string>();
  private seq = 0;

  constructor(options: TeamRunnerOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.ollamaBaseUrl = options.ollamaBaseUrl ?? DEFAULT_OLLAMA_BASE_URL;
    this.opencodeRunner = options.opencodeRunner;
    this.externalCliRunner = options.externalCliRunner ?? new ExternalCliRunner(options.opencodeRunner);
    this.loaderOptions = options.loaderOptions;
    this.now = options.now ?? (() => new Date());
    this.onTeamEvent = options.onTeamEvent;
  }

  /** Expose the shared supervisor so worker RPCs (pause/takeover/stop/resume) fence live runs directly. */
  getSupervisor(): SessionSupervisor {
    return this.supervisor;
  }

  private resolveBoundWorktree(
    store: RelayStore,
    worktreeId: string,
    expectedProjectRoot?: string | null,
  ): ManagedWorktree {
    const match = store.listWorktrees().find((w) => String(w.id) === worktreeId);
    if (!match) {
      throw new Error(`Worktree "${worktreeId}" not found in Relay store. Refusing to fall back to main folder.`);
    }
    const wtRepoRoot = String(match.repoRoot).replace(/^\\\\\?\\/, "");
    const wtPath = String(match.worktreePath).replace(/^\\\\\?\\/, "");
    if (expectedProjectRoot && wtRepoRoot.toLowerCase() !== expectedProjectRoot.toLowerCase()) {
      throw new Error(`Worktree "${worktreeId}" belongs to "${wtRepoRoot}", not "${expectedProjectRoot}". Refusing mismatched root.`);
    }
    const wtInfo = inspectGitRepo(wtPath);
    if (!wtInfo.isGitRepo || wtInfo.headSha !== String(match.baseHeadSha)) {
      throw new Error(`Worktree "${worktreeId}" is stale or detached from recorded base HEAD (${String(match.baseHeadSha).slice(0, 7)}).`);
    }
    return {
      id: String(match.id),
      taskId: String(match.taskId),
      writerId: String(match.writerId),
      repoRoot: wtRepoRoot,
      worktreePath: wtPath,
      branchName: String(match.branchName),
      baseHeadSha: String(match.baseHeadSha),
      createdAt: String(match.createdAt ?? this.now().toISOString()),
    };
  }

  private nextMsgId(prefix: string): string {
    this.seq += 1;
    return `${prefix}-${this.now().getTime()}-${this.seq}`;
  }

  cancel(runId: string): boolean {
    const entry = this.active.get(runId);
    if (!entry) return false;
    entry.ctrl.abort();
    if (entry.taskId && entry.sessionId) {
      this.supervisor.fenceWriter(entry.taskId, entry.sessionId);
    }
    return true;
  }

  cancelAll(): void {
    for (const entry of this.active.values()) {
      entry.ctrl.abort();
      if (entry.taskId && entry.sessionId) {
        this.supervisor.fenceWriter(entry.taskId, entry.sessionId);
      }
    }
    this.externalCliRunner.cancelAll();
  }

  /**
   * Runs an unattended Manager -> Builder -> Reviewer -> Deterministic Tester team loop
   * with automatic per-role model failover, bounded corrections, SQLite checkpoints, and approval gates.
   */
  async runTeam(store: RelayStore, request: TeamRunRequest): Promise<TeamRunResult> {
    const startedDate = this.now();
    const startedAt = startedDate.toISOString();
    const runId = request.runId ?? `team-${startedDate.getTime()}`;
    const goal = redactSecrets(request.goal.trim());
    const config = TeamConfigSchema.parse(request.teamConfig ?? buildDefaultTeamConfig());
    const maxRounds = config.maxRounds;
    const timeoutMs = Math.min(Math.max(request.timeoutMsPerCall ?? DEFAULT_CALL_TIMEOUT_MS, 2000), 90_000);
    const revisionHash = hashRevision({ goal, config });
    const messages: TeamMessage[] = [];
    let failoverCount = 0;
    let activePlan: ValidatedPlan | null = null;
    let planSource: "brain" | "host_fallback" = "host_fallback";
    let planValidationError: string | null = null;
    const subtaskResults: SubtaskExecutionRecord[] = [];
    const routingDecisions: EmployeeAssignmentDecision[] = [];
    const executedRoleTargets = new Set<string>();
    let memoryUsed: StoredProjectMemory[] = [];
    let memoryExcludedConflicts: Array<{ topicKey: string; entryIds: string[]; reason: string }> = [];
    let memoryContextBlock = "";
    let pausedReason: string | null = null;

    const controller = new AbortController();
    this.active.set(runId, { ctrl: controller });

    const emit = (ev: Omit<TeamEvent, "runId" | "timestamp">) => {
      this.onTeamEvent?.({
        ...ev,
        runId,
        timestamp: this.now().toISOString(),
      });
    };

    const recordMessage = (msg: Omit<TeamMessage, "id" | "runId" | "timestamp">): TeamMessage => {
      const full: TeamMessage = {
        ...msg,
        id: this.nextMsgId("tmsg"),
        runId,
        content: redactSecrets(msg.content),
        timestamp: this.now().toISOString(),
      };
      messages.push(full);
      store.saveCheckpoint({
        workflowId: runId,
        nodeId: full.role,
        revisionHash,
        state: {
          round: full.round,
          role: full.role,
          provider: full.provider,
          modelId: full.modelId,
          status: full.status,
          simulated: full.simulated ?? false,
          content: full.content,
        },
      });
      store.appendEvent({
        workflowId: runId,
        level:
          full.status === "failed" || full.status === "blocked"
            ? "error"
            : full.status === "failover" || full.status === "changes_requested"
              ? "warn"
              : "info",
        source: "workflow",
        code: `team_${full.role}_${full.status}`,
        message: `${full.simulated ? "[SIMULATED] " : ""}[R${full.round} ${full.role} · ${full.provider}/${full.modelId}] ${full.content.slice(0, 180)}`,
      });
      emit({
        type: "role_message",
        role: full.role,
        round: full.round,
        provider: full.provider,
        modelId: full.modelId,
        status: full.status,
        entry: full,
      });
      return full;
    };

    // Persist workflow header immediately, scoped to canonical projectRoot (original repo).
    const cleanProjectRoot = request.projectRoot?.trim().replace(/^\\\\\?\\/, "") || null;
    // P0 B: Strictly verify worktreeId ownership, canonical path & base HEAD drift BEFORE any reads/writes!
    let boundWorktree: {
      id: string;
      taskId: string;
      writerId: string;
      repoRoot: string;
      worktreePath: string;
      branchName: string;
      baseHeadSha: string;
    } | null = null;
    if (request.worktreeId) {
      const match = store.listWorktrees().find((w) => String(w.id) === request.worktreeId);
      if (!match) {
        throw new Error(`Worktree "${request.worktreeId}" not found in Relay store. Refusing to fall back to main folder.`);
      }
      const wtRepoRoot = String(match.repoRoot).replace(/^\\\\\?\\/, "");
      const wtPath = String(match.worktreePath).replace(/^\\\\\?\\/, "");
      if (cleanProjectRoot && wtRepoRoot.toLowerCase() !== cleanProjectRoot.toLowerCase()) {
        throw new Error(`Worktree "${request.worktreeId}" belongs to "${wtRepoRoot}", not "${cleanProjectRoot}". Refusing mismatched root.`);
      }
      const wtInfo = inspectGitRepo(wtPath);
      if (!wtInfo.isGitRepo || wtInfo.headSha !== String(match.baseHeadSha)) {
        throw new Error(`Worktree "${request.worktreeId}" is stale or detached from recorded base HEAD (${String(match.baseHeadSha).slice(0, 7)}).`);
      }
      boundWorktree = {
        id: String(match.id),
        taskId: String(match.taskId),
        writerId: String(match.writerId),
        repoRoot: wtRepoRoot,
        worktreePath: wtPath,
        branchName: String(match.branchName),
        baseHeadSha: String(match.baseHeadSha),
      };
    }
    const historyProjectRoot = boundWorktree ? boundWorktree.repoRoot : cleanProjectRoot;
    const targetWorkspaceRoot = boundWorktree ? boundWorktree.worktreePath : cleanProjectRoot;
    let attributionLabel: TeamRunResult["attributionLabel"] = "primary";
    let pendingStatus: string | null = null;

    if (historyProjectRoot) {
      store.upsertProject(historyProjectRoot);
    }
    const builderSessionId = `sess-${runId}-builder`;
    if (targetWorkspaceRoot && !request.assistedBuilderLabel) {
      const lockRes = this.supervisor.startWriterSession(store, {
        sessionId: builderSessionId,
        taskId: boundWorktree?.taskId ?? runId,
        projectRoot: historyProjectRoot,
        role: "builder",
        provider: config.builder.primary.provider,
        modelId: config.builder.primary.modelId,
        worktree: boundWorktree
          ? { ...boundWorktree, createdAt: startedAt }
          : undefined,
        decisionSummary: boundWorktree
          ? `Isolated write bound strictly to worktree ${boundWorktree.branchName}`
          : "Scoped workspace run",
      });
      if (!lockRes.ok) {
        throw new Error(lockRes.error);
      }
    }

    // Register run abort with supervisor so pause/takeover/stop cancels and fences it immediately.
    if (targetWorkspaceRoot && !request.assistedBuilderLabel) {
      this.supervisor.registerAbort(builderSessionId, controller);
      this.active.set(runId, { ctrl: controller, taskId: boundWorktree?.taskId ?? runId, sessionId: builderSessionId });
    }

    store.saveWorkflow({
      id: runId,
      title: goal.slice(0, 100) || "Team run",
      projectRoot: historyProjectRoot,
      inputJson: JSON.stringify({
        goal,
        projectRoot: historyProjectRoot,
        worktreeId: boundWorktree?.id ?? null,
        targetWorkspaceRoot,
        workspaceHint: request.workspaceHint ?? null,
      }),
      graphJson: JSON.stringify({ kind: "team_run", config }),
      status: "running",
      activeNodeId: "manager",
      approvedFailover: true,
      pendingSideEffect: false,
    });

    emit({ type: "run_started", message: `Team started on goal: ${goal.slice(0, 120)}` });

    const finish = (
      status: TeamRunResult["status"],
      summary: string,
      finalOutput: string | null,
      verification: VerificationResult | null,
      roundsCompleted: number,
      extra?: {
        patchPreview?: PatchPreviewResult | null;
        proposedEdits?: PatchFileEdit[] | null;
        supervisorNote?: string;
      },
    ): TeamRunResult => {
      this.active.delete(runId);
      // Release writer lock on terminal states; keep paused lock on crash/awaiting approval.
      if (targetWorkspaceRoot && !request.assistedBuilderLabel) {
        const keepStatus =
          status === "awaiting_patch_approval" || status === "paused_crash_recovery"
            ? "paused"
            : status === "cancelled"
              ? "stopped"
              : status === "failed"
                ? "failed"
                : "completed";
        store.upsertManagedSession({
          id: builderSessionId,
          taskId: boundWorktree?.taskId ?? runId,
          projectRoot: historyProjectRoot,
          role: "builder",
          provider: config.builder.primary.provider,
          modelId: config.builder.primary.modelId,
          worktreeId: boundWorktree?.id ?? null,
          status: keepStatus,
          hasWriterLock: false,
          lastDiffHash: extra?.patchPreview?.patchId ?? null,
          retryCount: failoverCount,
          outputLog: summary,
          decisionSummary: `${attributionLabel}: ${summary}`,
        });
      }
      store.appendTaskMemory({
        taskId: boundWorktree?.taskId ?? runId,
        projectRoot: historyProjectRoot,
        kind: status === "completed" ? "evidence" : "remaining_work",
        source: "teamEngine",
        content: {
          runId,
          status,
          attributionLabel,
          pendingStatus,
          worktreeId: boundWorktree?.id ?? null,
          remainingGoal: status === "completed" ? null : goal,
          planSource,
          planValidationError,
          subtasks: subtaskResults.map((s) => ({
            id: s.id,
            role: s.role,
            status: s.status,
            provider: s.assignedProvider,
            modelId: s.assignedModelId,
            pinned: s.pinned,
            fallbackUsed: s.fallbackUsed,
            fallbackReason: s.fallbackReason,
          })),
          memoryIdsUsed: memoryUsed.map((m) => m.id),
          pausedReason,
          summary,
        },
      });
      const sameModelRoles = executedRoleTargets.size === 1 && subtaskResults.filter((s) => s.status === "completed").length >= 2;
      const completedAt = this.now().toISOString();
      const durationMs = Math.max(0, this.now().getTime() - startedDate.getTime());
      store.saveWorkflow({
        id: runId,
        title: goal.slice(0, 100) || "Team run",
        projectRoot: historyProjectRoot,
        inputJson: JSON.stringify({
          goal,
          projectRoot: historyProjectRoot,
          worktreeId: boundWorktree?.id ?? null,
          targetWorkspaceRoot,
          workspaceHint: request.workspaceHint ?? null,
        }),
        graphJson: JSON.stringify({
          kind: "team_run",
          config,
          plan: activePlan,
          planSource,
          planValidationError,
          subtaskResults,
          routingDecisions,
          memoryIdsUsed: memoryUsed.map((m) => m.id),
          sameModelRoles,
          pausedReason,
        }),
        status,
        activeNodeId: status === "completed" ? "tester" : status,
        approvedFailover: true,
        pendingSideEffect:
          status === "awaiting_patch_approval" ||
          status === "paused_crash_recovery" ||
          status === "paused_no_eligible_route",
      });
      emit({ type: "run_finished", status, message: summary });
      return {
        runId,
        goal,
        projectRoot: historyProjectRoot,
        worktreeId: boundWorktree?.id ?? null,
        worktreePath: boundWorktree?.worktreePath ?? null,
        branchName: boundWorktree?.branchName ?? null,
        baseHeadSha: boundWorktree?.baseHeadSha ?? null,
        mainTouched: false,
        pendingStatus,
        attributionLabel,
        revisionHash,
        status,
        roundsCompleted,
        messages,
        finalOutput,
        verification,
        patchPreview: extra?.patchPreview ?? null,
        proposedEdits: extra?.proposedEdits ?? null,
        supervisorNote: extra?.supervisorNote,
        plan: activePlan,
        planSource,
        planValidationError,
        subtaskResults,
        routingDecisions,
        memoryUsed,
        memoryExcludedConflicts,
        sameModelRoles,
        pausedReason,
        failoverCount,
        startedAt,
        completedAt,
        durationMs,
        summary,
        teamConfig: config,
      };
    };

    try {
      // Safety gate before starting any work.
      const gate = checkActionApproval(goal, false);
      if (!gate.allowed) {
        recordMessage({
          round: 0,
          role: "manager",
          provider: "relay-policy",
          modelId: "approval-gate",
          status: "blocked",
          content: gate.reason,
          durationMs: 0,
        });
        return finish("blocked_approval_gate", gate.reason, null, null, 0);
      }

      const callRoleWithFailover = async (
        role: "manager" | "builder" | "reviewer",
        round: number,
        system: string,
        user: string,
      ): Promise<{ target: RoleModelTarget; text: string } | null> => {
        const assignment = config[role];
        const chain: RoleModelTarget[] = [assignment.primary, ...assignment.fallbacks];
        const simulateFail = request.simulateFailRole === role;

        for (let idx = 0; idx < chain.length; idx++) {
          if (controller.signal.aborted) {
            return null;
          }
          const target = chain[idx]!;
          const t0 = this.now().getTime();
          emit({
            type: "role_started",
            role,
            round,
            provider: target.provider,
            modelId: target.modelId,
            message: `${role} running on ${target.provider} (${target.modelId})...`,
          });

          const idempKey = `team:${runId}:r${round}:${role}:${idx}:${target.provider}`;
          try {
            if (simulateFail && idx === 0) {
              throw new Error(
                `SIMULATED quota limit (429) on ${target.provider}/${target.modelId}`,
              );
            }
            const res = await callSingleTarget({
              target,
              system,
              user,
              timeoutMs,
              signal: controller.signal,
              fetchFn: this.fetchFn,
              ollamaBaseUrl: this.ollamaBaseUrl,
              opencodeRunner: this.opencodeRunner,
              externalCliRunner: this.externalCliRunner,
              store,
              runId,
              taskId: boundWorktree?.taskId ?? runId,
              projectRoot: historyProjectRoot,
              worktreeId: boundWorktree?.id ?? null,
              worktreePath: targetWorkspaceRoot,
              role,
              pinned: assignment.pinned,
              authorizedProviders: request.authorizedProviders,
              externalCliFixtures: request.externalCliFixtures,
              onChunk: (chunk) => {
                if (controller.signal.aborted) {
                  store.appendTaskMemory({
                    taskId: boundWorktree?.taskId ?? runId,
                    projectRoot: historyProjectRoot,
                    kind: "recovery",
                    source: "supervisor",
                    content: { code: "late_output_rejected", runId, role, provider: target.provider, droppedPreview: chunk.slice(0, 120) },
                  });
                  return;
                }
                emit({
                  type: "role_message",
                  role,
                  round,
                  provider: target.provider,
                  modelId: target.modelId,
                  status: "streaming",
                  message: chunk,
                  entry: {
                    id: `${runId}-${role}-stream`,
                    runId,
                    round,
                    role,
                    provider: target.provider,
                    modelId: target.modelId,
                    status: "completed",
                    content: chunk,
                    durationMs: Math.max(0, this.now().getTime() - t0),
                    timestamp: this.now().toISOString(),
                  },
                });
              },
              loaderOptions: this.loaderOptions,
              customEndpoint: config.customEndpoint,
            });
            if (idx > 0 && attributionLabel !== "external_limit") {
              const primary = chain[0]!;
              attributionLabel = simulateFail
                ? "injected_fault"
                : target.provider === primary.provider
                  ? "same_model_fallback"
                  : "cross_provider_fallback";
            }
            store.recordAction({
              workflowId: runId,
              idempotencyKey: idempKey,
              actionType: `team_${role}`,
              provider: target.provider,
              modelId: target.modelId,
              status: "completed",
              detail: res.text.slice(0, 600),
              revisionHash,
            });
            return { target, text: res.text };
          } catch (err) {
            const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
            store.recordAction({
              workflowId: runId,
              idempotencyKey: idempKey,
              actionType: `team_${role}`,
              provider: target.provider,
              modelId: target.modelId,
              status: "failed",
              detail: errMsg,
              revisionHash,
            });
            if (controller.signal.aborted) {
              return null;
            }
            if (/free-limit|usage limit|cooldown|429/i.test(errMsg)) {
              pendingStatus = `external_limit:${target.provider}`;
              if (attributionLabel === "primary") attributionLabel = "external_limit";
            }
            const next = chain[idx + 1];
            const isSim = simulateFail && idx === 0;
            if (next) {
              failoverCount += 1;
              recordMessage({
                round,
                role,
                provider: target.provider,
                modelId: target.modelId,
                status: "failover",
                content: `${target.provider}/${target.modelId} failed (${errMsg}). Auto-switching to backup ${next.provider}/${next.modelId}.`,
                failoverFrom: `${target.provider}/${target.modelId}`,
                simulated: isSim,
                durationMs: Math.max(0, this.now().getTime() - t0),
              });
              emit({
                type: "role_failover",
                role,
                round,
                provider: next.provider,
                modelId: next.modelId,
                message: `Switched ${role} from ${target.provider} to ${next.provider}`,
              });
            } else {
              recordMessage({
                round,
                role,
                provider: target.provider,
                modelId: target.modelId,
                status: "failed",
                content: `All configured models for ${role} failed. Last error: ${errMsg}`,
                simulated: isSim,
                durationMs: Math.max(0, this.now().getTime() - t0),
              });
            }
          }
        }
        return null;
      };

      // Read scoped workspace context from targetWorkspaceRoot (bound worktree when isolated!).
      let workspaceContextText = "";
      if (targetWorkspaceRoot) {
        const ws = scanWorkspaceContext(targetWorkspaceRoot, {
          maxFiles: 30,
          maxBytesPerFile: 8_000,
          maxTotalBytes: 48_000,
        });
        workspaceContextText =
          ws.files.length === 0
            ? `Active target root: ${ws.rootDir} (EMPTY folder — you may propose brand-new files).`
            : `Active target root: ${ws.rootDir}${boundWorktree ? ` [ISOLATED WORKTREE branch=${boundWorktree.branchName}]` : ""} (${ws.fileCount} files, ${ws.excludedSecretsCount} secret file(s) excluded)\n` +
            ws.files
              .map((f) => `--- FILE: ${f.relPath} (sha256:${f.sha256.slice(0, 10)}) ---\n${f.preview}`)
              .join("\n\n");
      }

      // Honest IDE Builder guard: never silently substitute local Qwen when the user explicitly
      // selected an assisted/MCP IDE builder (e.g., Antigravity Helium/Hydrogen, Cursor, VS Code).
      if (request.assistedBuilderLabel) {
        recordMessage({
          round: 0,
          role: "builder",
          provider: "ide-assisted",
          modelId: request.assistedBuilderLabel,
          status: "blocked",
          content: `Selected Builder "${request.assistedBuilderLabel}" is client-initiated / assisted (no autonomous outbound ACP/API trigger). Relay paused without silently falling back to local Qwen. Run ${request.assistedBuilderLabel} inside your IDE using Relay's MCP tools (relay_list_tasks, relay_get_workspace_context, relay_review_diff, relay_run_tests), or explicitly switch Builder to a direct automated route in Team.`,
          durationMs: 0,
        });
        return finish(
          "awaiting_assisted_builder",
          `Waiting for ${request.assistedBuilderLabel} (no silent fallback to local Qwen).`,
          null,
          null,
          0,
          { supervisorNote: "Deterministic host respected user's selected IDE Builder." },
        );
      }

      // Retrieve bounded, relevant, approved shared project memory (scoped strictly to historyProjectRoot).
      if (historyProjectRoot) {
        const currentGitHead = inspectGitRepo(targetWorkspaceRoot ?? historyProjectRoot).headSha ?? null;
        const allProjMem = store.listProjectMemory(historyProjectRoot, { includeInactive: true, limit: 120 });
        const retrieved = retrieveRelevantProjectMemory(allProjMem, {
          projectRoot: historyProjectRoot,
          goal,
          hint: request.workspaceHint,
          maxEntries: 6,
          maxChars: 1800,
          currentRevision: currentGitHead,
        });
        memoryUsed = retrieved.used;
        memoryExcludedConflicts = retrieved.excludedConflicts;
        memoryContextBlock = retrieved.contextBlock;
      }

      // Build live eligible candidate pool (real health, cooldown, zero-cost policy, workload).
      const requireZeroCost = request.requireZeroCost ?? true;
      const candidatePool =
        request.candidatePoolOverride ??
        (await this.buildCandidatePool(store, config, {
          authorizedProviders: request.authorizedProviders,
          externalCliFixtures: request.externalCliFixtures,
        }));
      const knownCandidateIds = candidatePool.map((c) => c.id);
      const failedProviders = new Set<string>();

      const resolvePinnedId = (role: "manager" | "builder" | "reviewer") =>
        config[role].pinned ? `${config[role].primary.provider}/${config[role].primary.modelId}` : null;
      const resolvePreferredId = (role: "manager" | "builder" | "reviewer") =>
        `${config[role].primary.provider}/${config[role].primary.modelId}`;

      // Step 1: Brain (Manager) decomposes goal into a small validated plan with dependencies,
      // allowed candidate IDs, and acceptance checks. Never assumes installed means usable.
      const shippingMode = !targetWorkspaceRoot && isShippingFixtureGoal(goal);
      const managerStart = this.now().getTime();
      const brainProbeSubtask: PlanSubtask = {
        id: "plan",
        title: "Decompose goal into validated subtask plan",
        role: "manager",
        dependsOn: [],
        allowedCandidateIds: knownCandidateIds,
        acceptanceCheck: "Valid acyclic JSON plan using only allowed candidate IDs",
        requiresWriter: false,
      };
      const brainDecision = assignEmployeeForSubtask(brainProbeSubtask, candidatePool, {
        nowMs: this.now().getTime(),
        requireZeroCost,
        pinnedCandidateId: resolvePinnedId("manager"),
        preferredCandidateId: resolvePreferredId("manager"),
      });
      routingDecisions.push(brainDecision);

      let brainPlanText = "";
      let supervisorNote: string | undefined;

      if (!brainDecision.selected && config.manager.pinned) {
        pausedReason = brainDecision.reason;
        subtaskResults.push({
          id: "plan",
          title: brainProbeSubtask.title,
          role: "manager",
          dependsOn: [],
          acceptanceCheck: brainProbeSubtask.acceptanceCheck,
          status: "paused_no_eligible_route",
          assignedProvider: null,
          assignedModelId: null,
          pinned: true,
          fallbackUsed: false,
          fallbackReason: null,
          assignmentReason: brainDecision.reason,
          outputSummary: brainDecision.reason,
          durationMs: 0,
        });
        recordMessage({
          round: 1,
          role: "manager",
          provider: "relay-supervisor",
          modelId: "route-gate",
          status: "blocked",
          content: brainDecision.reason,
          durationMs: 0,
        });
        return finish("paused_no_eligible_route", brainDecision.reason, null, null, 0, {
          supervisorNote: brainDecision.reason,
        });
      }

      if (!brainDecision.selected && !request.simulateFailRole) {
        // Brain has no eligible route — host supervisor creates a safe fallback plan & checks if Builder/Reviewer are eligible.
        activePlan = buildHostFallbackPlan(goal, candidatePool, { workspaceMode: Boolean(targetWorkspaceRoot) });
        planSource = "host_fallback";
        planValidationError = brainDecision.reason;
        supervisorNote = `Brain unavailable (${brainDecision.reason}); host supervisor used safe fallback plan.`;
        brainPlanText = activePlan.subtasks.map((s) => `- [${s.id}/${s.role}] ${s.title}`).join("\n");
        subtaskResults.push({
          id: "plan",
          title: brainProbeSubtask.title,
          role: "manager",
          dependsOn: [],
          acceptanceCheck: brainProbeSubtask.acceptanceCheck,
          status: "skipped",
          assignedProvider: "relay-supervisor",
          assignedModelId: "deterministic-host",
          pinned: false,
          fallbackUsed: true,
          fallbackReason: brainDecision.reason,
          assignmentReason: supervisorNote,
          outputSummary: brainPlanText,
          durationMs: Math.max(0, this.now().getTime() - managerStart),
        });
        recordMessage({
          round: 1,
          role: "manager",
          provider: "relay-supervisor",
          modelId: "deterministic-host",
          status: "failover",
          content: supervisorNote,
          durationMs: Math.max(0, this.now().getTime() - managerStart),
        });
      } else {
        if (brainDecision.selected && !request.simulateFailRole) {
          config.manager = {
            primary: {
              provider: brainDecision.selected.provider,
              modelId: brainDecision.selected.modelId,
            },
            fallbacks: config.manager.pinned
              ? []
              : config.manager.fallbacks.filter(
                (f) =>
                  `${f.provider}/${f.modelId}` !== brainDecision.selected!.id &&
                  candidatePool.some(
                    (c) =>
                      c.id === `${f.provider}/${f.modelId}` &&
                      c.autonomous &&
                      c.health !== "offline" &&
                      c.health !== "blocked" &&
                      c.health !== "unverified" &&
                      c.health !== "quota_exhausted" &&
                      (!requireZeroCost || c.costTier !== "paid"),
                  ),
              ),
            pinned: config.manager.pinned,
          };
        }
        const planCandidatesDesc = candidatePool
          .filter((c) => c.autonomous && c.health !== "offline" && c.health !== "blocked" && c.health !== "unverified" && c.health !== "quota_exhausted")
          .map((c) => `${c.id} (roles=${c.roleFit.join("|")}, cost=${c.costTier}, health=${c.health})`)
          .join(", ");
        const planPrompt = [
          `Goal: ${goal}`,
          request.workspaceHint ? `Workspace hint: ${request.workspaceHint}` : "",
          memoryContextBlock,
          workspaceContextText,
          `Allowed candidate IDs (use ONLY IDs from this exact list): ${knownCandidateIds.join(", ")}`,
          `Currently eligible: ${planCandidatesDesc || "none"}`,
          `Respond with a small JSON object ONLY (no extra commentary) following this exact schema:`,
          `{"goalSummary":"short summary","subtasks":[{"id":"plan","title":"...","role":"manager","dependsOn":[],"allowedCandidateIds":["<id>"],"acceptanceCheck":"..."},{"id":"build","title":"...","role":"builder","dependsOn":["plan"],"allowedCandidateIds":["<id>"],"acceptanceCheck":"..."},{"id":"review","title":"...","role":"reviewer","dependsOn":["build"],"allowedCandidateIds":["<id>"],"acceptanceCheck":"..."}]}`,
        ]
          .filter(Boolean)
          .join("\n\n");

        const planRes = await callRoleWithFailover(
          "manager",
          1,
          shippingMode
            ? "You are the Project Manager / Brain in Relay. Decompose fixing freeShipping(totalCents, discountCents) using integer cents subtraction (`totalCents - discountCents >= 5000`) into a small validated JSON plan with 1-3 subtasks, dependencies, exact allowedCandidateIds from the prompt, and acceptance checks."
            : targetWorkspaceRoot
              ? "You are the Brain / Planner in Relay. Decompose the goal into a small validated JSON plan (1-4 subtasks) using ONLY the exact allowedCandidateIds provided, respecting project memory constraints and naming exact relative file paths and node --test checks."
              : "You are the Project Manager / Brain in Relay. Decompose the goal into a small validated JSON plan (1-4 subtasks) with dependencies, ONLY allowedCandidateIds from the prompt, and clear acceptance checks.",
          planPrompt,
        );

        if (!planRes) {
          if (controller.signal.aborted) {
            return finish("cancelled", "Team run cancelled during planning.", null, null, 0);
          }
          activePlan = buildHostFallbackPlan(goal, candidatePool, { workspaceMode: Boolean(targetWorkspaceRoot) });
          planSource = "host_fallback";
          planValidationError = "Brain failed on configured routes.";
          brainPlanText = targetWorkspaceRoot
            ? `Host Supervisor fallback plan (Brain unavailable): implement the minimal change requested in "${goal}" using safe relative file paths inside the workspace, include a runnable node:test (*.test.mjs) file if missing, and stop for diff approval before writing disk.`
            : `Host Supervisor fallback plan (Brain unavailable): satisfy "${goal}" concisely with verifiable output.`;
          supervisorNote = "Brain failed on configured routes; deterministic host supervisor continued safely.";
          subtaskResults.push({
            id: "plan",
            title: brainProbeSubtask.title,
            role: "manager",
            dependsOn: [],
            acceptanceCheck: brainProbeSubtask.acceptanceCheck,
            status: "skipped",
            assignedProvider: "relay-supervisor",
            assignedModelId: "deterministic-host",
            pinned: false,
            fallbackUsed: true,
            fallbackReason: "Brain failed on configured routes.",
            assignmentReason: supervisorNote,
            outputSummary: brainPlanText,
            durationMs: Math.max(0, this.now().getTime() - managerStart),
          });
          recordMessage({
            round: 1,
            role: "manager",
            provider: "relay-supervisor",
            modelId: "deterministic-host",
            status: "failover",
            content: supervisorNote,
            durationMs: Math.max(0, this.now().getTime() - managerStart),
          });
        } else {
          executedRoleTargets.add(`${planRes.target.provider}/${planRes.target.modelId}`);
          const validated = validateBrainPlan(planRes.text, { knownCandidateIds });
          if (validated.valid) {
            activePlan = validated.plan;
            planSource = "brain";
            brainPlanText = [
              `Plan (${activePlan.goalSummary}):`,
              ...activePlan.subtasks.map(
                (s) => `- [${s.id}/${s.role}${s.dependsOn.length ? ` after ${s.dependsOn.join(",")}` : ""}] ${s.title} (accept: ${s.acceptanceCheck})`,
              ),
            ].join("\n");
          } else {
            activePlan = buildHostFallbackPlan(goal, candidatePool, { workspaceMode: Boolean(targetWorkspaceRoot) });
            planSource = "host_fallback";
            planValidationError = validated.error;
            // Preserve Brain's text if it was plain-text prose while recording the structured rejection.
            brainPlanText = planRes.text;
            supervisorNote = `Host rejected invalid Brain plan (${validated.error}); using bounded fallback plan.`;
          }
          if (brainDecision.fallbackUsed) {
            failoverCount += 1;
          }
          subtaskResults.push({
            id: "plan",
            title: brainProbeSubtask.title,
            role: "manager",
            dependsOn: [],
            acceptanceCheck: brainProbeSubtask.acceptanceCheck,
            status: "completed",
            assignedProvider: planRes.target.provider,
            assignedModelId: planRes.target.modelId,
            pinned: brainDecision.pinned,
            fallbackUsed: brainDecision.fallbackUsed,
            fallbackReason: brainDecision.fallbackReason,
            assignmentReason: brainDecision.reason,
            outputSummary: brainPlanText.slice(0, 400),
            durationMs: Math.max(0, this.now().getTime() - managerStart),
          });
          recordMessage({
            round: 1,
            role: "manager",
            provider: planRes.target.provider,
            modelId: planRes.target.modelId,
            status: "completed",
            content: planRes.text,
            durationMs: Math.max(0, this.now().getTime() - managerStart),
          });
        }
      }

      // Resolve Builder & Reviewer subtask assignments dynamically from the validated plan!
      const planBuilderSubtask: PlanSubtask =
        activePlan.subtasks.find((s) => s.role === "builder") ?? {
          id: "build",
          title: "Implement change",
          role: "builder",
          dependsOn: ["plan"],
          allowedCandidateIds: knownCandidateIds,
          acceptanceCheck: "Matches goal and memory constraints",
          requiresWriter: true,
        };
      const planReviewerSubtask: PlanSubtask =
        activePlan.subtasks.find((s) => s.role === "reviewer") ?? {
          id: "review",
          title: "Review change",
          role: "reviewer",
          dependsOn: [planBuilderSubtask.id],
          allowedCandidateIds: knownCandidateIds,
          acceptanceCheck: "Explicit VERDICT: APPROVED or CHANGES_REQUESTED",
          requiresWriter: false,
        };

      const builderDecision = assignEmployeeForSubtask(planBuilderSubtask, candidatePool, {
        nowMs: this.now().getTime(),
        requireZeroCost,
        pinnedCandidateId: resolvePinnedId("builder"),
        preferredCandidateId: resolvePreferredId("builder"),
        excludeProviders: Array.from(failedProviders),
      });
      routingDecisions.push(builderDecision);

      if (!builderDecision.selected) {
        pausedReason = builderDecision.reason;
        subtaskResults.push({
          id: planBuilderSubtask.id,
          title: planBuilderSubtask.title,
          role: "builder",
          dependsOn: planBuilderSubtask.dependsOn,
          acceptanceCheck: planBuilderSubtask.acceptanceCheck,
          status: "paused_no_eligible_route",
          assignedProvider: null,
          assignedModelId: null,
          pinned: builderDecision.pinned,
          fallbackUsed: false,
          fallbackReason: null,
          assignmentReason: builderDecision.reason,
          outputSummary: builderDecision.reason,
          durationMs: 0,
        });
        recordMessage({
          round: 1,
          role: "builder",
          provider: "relay-supervisor",
          modelId: "route-gate",
          status: "blocked",
          content: builderDecision.reason,
          durationMs: 0,
        });
        return finish("paused_no_eligible_route", builderDecision.reason, null, null, 0, {
          supervisorNote: builderDecision.reason,
        });
      }

      // Apply chosen eligible employee to active builder config for dispatch (preserving fallbacks if not pinned).
      const assignedBuilderTarget: RoleModelTarget = {
        provider: builderDecision.selected.provider,
        modelId: builderDecision.selected.modelId,
      };
      if (builderDecision.fallbackUsed) failoverCount += 1;
      config.builder = {
        primary: assignedBuilderTarget,
        fallbacks: config.builder.pinned
          ? []
          : config.builder.fallbacks.filter(
            (f) =>
              `${f.provider}/${f.modelId}` !== builderDecision.selected!.id &&
              candidatePool.some(
                (c) =>
                  c.id === `${f.provider}/${f.modelId}` &&
                  c.autonomous &&
                  c.health !== "offline" &&
                  c.health !== "blocked" &&
                  c.health !== "unverified" &&
                  c.health !== "quota_exhausted" &&
                  (!requireZeroCost || c.costTier !== "paid"),
              ),
          ),
        pinned: config.builder.pinned,
      };

      const reviewerDecision = assignEmployeeForSubtask(planReviewerSubtask, candidatePool, {
        nowMs: this.now().getTime(),
        requireZeroCost,
        pinnedCandidateId: resolvePinnedId("reviewer"),
        preferredCandidateId: resolvePreferredId("reviewer"),
      });
      routingDecisions.push(reviewerDecision);
      if (reviewerDecision.selected) {
        if (reviewerDecision.fallbackUsed) failoverCount += 1;
        config.reviewer = {
          primary: {
            provider: reviewerDecision.selected.provider,
            modelId: reviewerDecision.selected.modelId,
          },
          fallbacks: config.reviewer.pinned
            ? []
            : config.reviewer.fallbacks.filter(
              (f) =>
                `${f.provider}/${f.modelId}` !== reviewerDecision.selected!.id &&
                candidatePool.some(
                  (c) =>
                    c.id === `${f.provider}/${f.modelId}` &&
                    c.autonomous &&
                    c.health !== "offline" &&
                    c.health !== "blocked" &&
                    c.health !== "unverified" &&
                    c.health !== "quota_exhausted" &&
                    (!requireZeroCost || c.costTier !== "paid"),
                ),
            ),
          pinned: config.reviewer.pinned,
        };
      }

      if (!reviewerDecision.selected && config.reviewer.pinned) {
        pausedReason = reviewerDecision.reason;
        subtaskResults.push({
          id: planReviewerSubtask.id,
          title: planReviewerSubtask.title,
          role: "reviewer",
          dependsOn: planReviewerSubtask.dependsOn,
          acceptanceCheck: planReviewerSubtask.acceptanceCheck,
          status: "paused_no_eligible_route",
          assignedProvider: null,
          assignedModelId: null,
          pinned: true,
          fallbackUsed: false,
          fallbackReason: null,
          assignmentReason: reviewerDecision.reason,
          outputSummary: reviewerDecision.reason,
          durationMs: 0,
        });
        recordMessage({
          round: 1,
          role: "reviewer",
          provider: "relay-supervisor",
          modelId: "route-gate",
          status: "blocked",
          content: reviewerDecision.reason,
          durationMs: 0,
        });
        return finish("paused_no_eligible_route", reviewerDecision.reason, null, null, 0, {
          supervisorNote: reviewerDecision.reason,
        });
      }

      let feedback = "";
      let latestOutput: string | null = null;
      let latestVerification: VerificationResult | null = null;

      // Step 2–4: Unattended Builder -> Reviewer -> Deterministic Tester / Diff Preview loop.
      for (let round = 1; round <= maxRounds; round++) {
        if (controller.signal.aborted) {
          return finish("cancelled", "Team run cancelled by user.", latestOutput, latestVerification, round - 1);
        }

        const bStart = this.now().getTime();
        const builderPrompt = [
          `Goal: ${goal}`,
          `Plan:\n${brainPlanText}`,
          memoryContextBlock,
          workspaceContextText ? workspaceContextText : "",
          feedback ? `Feedback from previous round (FIX THESE ISSUES):\n${feedback}` : "",
          targetWorkspaceRoot
            ? "Output each file you want to create or update inside a fenced code block with `path=<relative-path>` on the opening fence line, e.g.:\n```js path=src/discount.mjs\n...\n```\n```js path=src/discount.test.mjs\nimport test from 'node:test';\n...\n```\nUse standard Node.js ES modules (`node:test` and `node:assert/strict`) with zero external npm dependencies. Do NOT modify `.env` or files outside the workspace."
            : shippingMode
              ? "Return the corrected pure JavaScript function `function freeShipping(totalCents, discountCents) { return ...; }` inside a fenced ```js code block using a single pure return expression (or safe Number.isInteger/typeof early-return guard), plus a 1-sentence summary."
              : "Produce the complete solution concisely in plain text / fenced code block as appropriate. Do not emit deploy or destructive commands.",
        ]
          .filter(Boolean)
          .join("\n\n");

        const buildRes = await callRoleWithFailover(
          "builder",
          round,
          "You are the Builder / Software Engineer in Relay. Deliver accurate, minimal, working output matching the plan, respecting project memory conventions, and addressing any reviewer or test feedback.",
          builderPrompt,
        );
        if (!buildRes) {
          subtaskResults.push({
            id: planBuilderSubtask.id,
            title: planBuilderSubtask.title,
            role: "builder",
            dependsOn: planBuilderSubtask.dependsOn,
            acceptanceCheck: planBuilderSubtask.acceptanceCheck,
            status: "failed",
            assignedProvider: builderDecision.selected.provider,
            assignedModelId: builderDecision.selected.modelId,
            pinned: builderDecision.pinned,
            fallbackUsed: builderDecision.fallbackUsed,
            fallbackReason: builderDecision.fallbackReason,
            assignmentReason: builderDecision.reason,
            outputSummary: "Builder failed on all configured routes.",
            durationMs: Math.max(0, this.now().getTime() - bStart),
          });
          return finish(
            controller.signal.aborted ? "cancelled" : "failed",
            controller.signal.aborted
              ? "Team run cancelled during build."
              : "Builder role failed on all configured providers.",
            latestOutput,
            latestVerification,
            round,
            { supervisorNote },
          );
        }
        latestOutput = buildRes.text;
        executedRoleTargets.add(`${buildRes.target.provider}/${buildRes.target.modelId}`);
        subtaskResults.push({
          id: planBuilderSubtask.id,
          title: planBuilderSubtask.title,
          role: "builder",
          dependsOn: planBuilderSubtask.dependsOn,
          acceptanceCheck: planBuilderSubtask.acceptanceCheck,
          status: "completed",
          assignedProvider: buildRes.target.provider,
          assignedModelId: buildRes.target.modelId,
          pinned: builderDecision.pinned,
          fallbackUsed: builderDecision.fallbackUsed || `${buildRes.target.provider}/${buildRes.target.modelId}` !== builderDecision.selected.id,
          fallbackReason: builderDecision.fallbackReason,
          assignmentReason: builderDecision.reason,
          outputSummary: buildRes.text.slice(0, 320),
          durationMs: Math.max(0, this.now().getTime() - bStart),
        });
        recordMessage({
          round,
          role: "builder",
          provider: buildRes.target.provider,
          modelId: buildRes.target.modelId,
          status: "completed",
          content: buildRes.text,
          durationMs: Math.max(0, this.now().getTime() - bStart),
        });

        // Workspace build mode: extract proposed edits, validate paths, review diff, and STOP for approval!
        if (targetWorkspaceRoot) {
          const { edits, rejectedPaths } = extractProposedFileEdits(buildRes.text, targetWorkspaceRoot);
          if (rejectedPaths.length > 0) {
            recordMessage({
              round,
              role: "tester",
              provider: "relay-policy",
              modelId: "path-guard",
              status: "blocked",
              content: `Rejected unsafe/secret/outside-workspace path(s): ${rejectedPaths.join(", ")}`,
              durationMs: 0,
            });
          }
          if (edits.length > 0) {
            const patchPreview = previewPatch(targetWorkspaceRoot, edits);
            const rStart = this.now().getTime();
            const revRes = reviewerDecision.selected
              ? await callRoleWithFailover(
                "reviewer",
                round,
                "You are the independent Code Reviewer in Relay. Inspect this unified diff against the goal and project memory conventions. Start with `VERDICT: APPROVED` or `VERDICT: CHANGES_REQUESTED`, then 1-3 crisp bullets. Reviewer approval NEVER replaces real test execution.",
                [`Goal: ${goal}`, memoryContextBlock, `Diff:\n${patchPreview.files.map((f) => f.diffText).join("\n\n")}`]
                  .filter(Boolean)
                  .join("\n\n"),
              )
              : null;
            if (revRes) {
              executedRoleTargets.add(`${revRes.target.provider}/${revRes.target.modelId}`);
              subtaskResults.push({
                id: planReviewerSubtask.id,
                title: planReviewerSubtask.title,
                role: "reviewer",
                dependsOn: planReviewerSubtask.dependsOn,
                acceptanceCheck: planReviewerSubtask.acceptanceCheck,
                status: "completed",
                assignedProvider: revRes.target.provider,
                assignedModelId: revRes.target.modelId,
                pinned: reviewerDecision.pinned,
                fallbackUsed: reviewerDecision.fallbackUsed,
                fallbackReason: reviewerDecision.fallbackReason,
                assignmentReason: reviewerDecision.reason,
                outputSummary: revRes.text.slice(0, 320),
                durationMs: Math.max(0, this.now().getTime() - rStart),
              });
              recordMessage({
                round,
                role: "reviewer",
                provider: revRes.target.provider,
                modelId: revRes.target.modelId,
                status: parseReviewVerdict(revRes.text),
                content: revRes.text,
                durationMs: Math.max(0, this.now().getTime() - rStart),
              });
            } else {
              subtaskResults.push({
                id: planReviewerSubtask.id,
                title: planReviewerSubtask.title,
                role: "reviewer",
                dependsOn: planReviewerSubtask.dependsOn,
                acceptanceCheck: planReviewerSubtask.acceptanceCheck,
                status: "skipped",
                assignedProvider: null,
                assignedModelId: null,
                pinned: reviewerDecision.pinned,
                fallbackUsed: false,
                fallbackReason: reviewerDecision.reason,
                assignmentReason: reviewerDecision.reason,
                outputSummary: "Reviewer unavailable; skipped without faking approval.",
                durationMs: Math.max(0, this.now().getTime() - rStart),
              });
            }

            if (request.simulateCrashBeforeApply) {
              recordMessage({
                round,
                role: "tester",
                provider: "relay-supervisor",
                modelId: "crash-simulation",
                status: "failover",
                simulated: true,
                content: `[SIMULATED CRASH RECOVERY] Checkpointed ${edits.length} proposed file edit(s) before disk write. Zero files mutated; resume by approving the diff.`,
                durationMs: 0,
              });
              return finish(
                "paused_crash_recovery",
                `[SIMULATED CRASH RECOVERY] Saved ${edits.length} file edit(s) safely before applying. No disk writes performed.`,
                latestOutput,
                null,
                round,
                { patchPreview, proposedEdits: edits, supervisorNote },
              );
            }

            return finish(
              "awaiting_patch_approval",
              `Proposed ${edits.length} file edit(s) (+${patchPreview.totalAdded}/-${patchPreview.totalRemoved}). Review and click Approve & Apply to write and run real tests.`,
              latestOutput,
              null,
              round,
              { patchPreview, proposedEdits: edits, supervisorNote },
            );
          }
          // If Builder didn't emit path-labeled blocks, loop once with feedback.
          feedback =
            "You did not include any fenced code block with `path=<relative-path>`. Wrap every file you create/edit in ```js path=<file.mjs> ... ```.";
          continue;
        }

        // Safety gate on Builder output.
        const outputGate = checkActionApproval(buildRes.text, false);
        if (!outputGate.allowed) {
          recordMessage({
            round,
            role: "tester",
            provider: "relay-policy",
            modelId: "approval-gate",
            status: "blocked",
            content: outputGate.reason,
            durationMs: 0,
          });
          return finish("blocked_approval_gate", outputGate.reason, latestOutput, null, round);
        }

        // Reviewer critiques Builder independently.
        const rStart = this.now().getTime();
        const revRes = await callRoleWithFailover(
          "reviewer",
          round,
          "You are the independent Code Reviewer in Relay. Check the Builder's solution strictly against the goal, project memory conventions, and edge cases. Start your very first line with exactly `VERDICT: APPROVED` or `VERDICT: CHANGES_REQUESTED`, then give 1-3 crisp bullets.",
          [`Goal: ${goal}`, `Plan:\n${brainPlanText}`, memoryContextBlock, `Builder Output:\n${buildRes.text}`]
            .filter(Boolean)
            .join("\n\n"),
        );
        if (!revRes) {
          return finish(
            controller.signal.aborted ? "cancelled" : "failed",
            controller.signal.aborted
              ? "Team run cancelled during review."
              : "Reviewer role failed on all configured providers.",
            latestOutput,
            latestVerification,
            round,
          );
        }
        executedRoleTargets.add(`${revRes.target.provider}/${revRes.target.modelId}`);
        subtaskResults.push({
          id: planReviewerSubtask.id,
          title: planReviewerSubtask.title,
          role: "reviewer",
          dependsOn: planReviewerSubtask.dependsOn,
          acceptanceCheck: planReviewerSubtask.acceptanceCheck,
          status: "completed",
          assignedProvider: revRes.target.provider,
          assignedModelId: revRes.target.modelId,
          pinned: reviewerDecision.pinned,
          fallbackUsed: reviewerDecision.fallbackUsed,
          fallbackReason: reviewerDecision.fallbackReason,
          assignmentReason: reviewerDecision.reason,
          outputSummary: revRes.text.slice(0, 320),
          durationMs: Math.max(0, this.now().getTime() - rStart),
        });
        const verdict = parseReviewVerdict(revRes.text);
        recordMessage({
          round,
          role: "reviewer",
          provider: revRes.target.provider,
          modelId: revRes.target.modelId,
          status: verdict,
          content: revRes.text,
          durationMs: Math.max(0, this.now().getTime() - rStart),
        });

        // Deterministic Tester (Relay code outside all models!).
        const tStart = this.now().getTime();
        if (shippingMode) {
          latestVerification = verifyShippingResponse(buildRes.text);
          store.recordEvidence({
            workflowId: runId,
            revisionHash,
            candidateHash: latestVerification.candidateHash,
            passed: latestVerification.passed,
            summary: latestVerification.summary,
            casesJson: JSON.stringify(latestVerification.cases),
          });
          recordMessage({
            round,
            role: "tester",
            provider: "relay-verifier",
            modelId: "deterministic-zero-eval",
            status: latestVerification.passed ? "approved" : "failed",
            content: `${latestVerification.summary} ${latestVerification.claimAnalysis}`,
            durationMs: Math.max(0, this.now().getTime() - tStart),
          });
          emit({
            type: "verify_result",
            role: "tester",
            round,
            verification: latestVerification,
          });

          if (latestVerification.passed && verdict === "approved") {
            return finish(
              "completed",
              `Team completed in ${round} round(s) with ${failoverCount} failover(s). Verified 5/5 integer-cents fixtures safely.`,
              latestOutput,
              latestVerification,
              round,
              { supervisorNote },
            );
          }

          feedback = [
            !latestVerification.passed ? `TEST FAILURE: ${latestVerification.summary}` : "",
            verdict === "changes_requested" ? `REVIEWER CRITIQUE:\n${revRes.text}` : "",
          ]
            .filter(Boolean)
            .join("\n\n");
        } else {
          // General task mode: check reviewer verdict + safety gate.
          recordMessage({
            round,
            role: "tester",
            provider: "relay-verifier",
            modelId: "safety-and-verdict-gate",
            status: verdict === "approved" ? "approved" : "changes_requested",
            content:
              verdict === "approved"
                ? "No restricted deploy/destructive commands detected and independent Reviewer approved."
                : "Reviewer requested revisions; triggering automatic bounded correction round.",
            durationMs: Math.max(0, this.now().getTime() - tStart),
          });
          if (verdict === "approved") {
            return finish(
              "completed",
              `Team completed in ${round} round(s) with ${failoverCount} failover(s). Reviewer approved and safety gate passed (no automated shipping fixture matched this prompt).`,
              latestOutput,
              null,
              round,
            );
          }
          feedback = revRes.text;
        }
      }

      // Max rounds reached — report honestly.
      // Approved runs already returned above. Retain the draft for inspection.
      return finish(
        "failed",
        `Reached the limit of ${maxRounds} round(s) without satisfying all checks. ` +
        (latestVerification && !latestVerification.passed
          ? latestVerification.summary
          : "Reviewer approval is still required."),
        latestOutput,
        latestVerification,
        maxRounds,
        { supervisorNote },
      );
    } finally {
      this.active.delete(runId);
    }
  }

  /**
   * Deterministic Host Supervisor: applies a human-approved patch (with stale check & rollback
   * snapshot), runs real allowlisted project tests, and executes bounded repair rounds using
   * real failure logs if tests fail. Never counts reviewer approval as test execution.
   */
  async applyAndRepairWorkspace(
    store: RelayStore,
    request: {
      runId: string;
      rootDir: string;
      /** P0 B: When set, strictly verifies ownership & applies/tests ONLY inside the bound worktree. */
      worktreeId?: string;
      goal: string;
      edits: PatchFileEdit[];
      humanApproved: boolean;
      commandId?: ApprovedTestCommandId;
      scriptRelPath?: string;
      maxRepairRounds?: number;
      teamConfig?: TeamConfig;
      timeoutMsPerCall?: number;
      /** Injects a single real interruption AFTER first approved edit is written and red test runs. */
      simulateInterruptAfterFirstEdit?: boolean;
    },
  ): Promise<{
    status:
    | "passed"
    | "failed"
    | "awaiting_patch_approval"
    | "interrupted_recoverable"
    | "paused_approval_required"
    | "paused_stale"
    | "rolled_back_error";
    targetRoot: string;
    historyProjectRoot: string;
    worktreeId: string | null;
    /** True when approved files were written to the project folder itself rather than a worktree. */
    mainTouched: boolean;
    repairRounds: number;
    appliedFiles: string[];
    rollbackSnapshots: RollbackSnapshot[];
    testResults: ProjectTestResult[];
    repairNotes: string[];
    recoveryCheckpoint?: RecoveryCheckpoint | null;
    autoRecoveryAttempted?: boolean;
    autoRecoveryStatus?: string | null;
    patchPreview?: PatchPreviewResult | null;
    proposedEdits?: PatchFileEdit[] | null;
    recoveryLabel?: RecoveryCheckpoint["recoveryLabel"];
    replacementProvider?: string | null;
    replacementModelId?: string | null;
    summary: string;
  }> {
    const requestedRoot = request.rootDir.trim().replace(/^\\\\\?\\/, "");
    let historyProjectRoot = requestedRoot;
    let cleanRoot = requestedRoot;
    let resolvedWorktreeId: string | null = null;
    let boundWt: ManagedWorktree | null = null;
    if (request.worktreeId) {
      boundWt = this.resolveBoundWorktree(store, request.worktreeId, requestedRoot);
      historyProjectRoot = boundWt.repoRoot;
      cleanRoot = boundWt.worktreePath;
      resolvedWorktreeId = boundWt.id;
    }
    const config = TeamConfigSchema.parse(request.teamConfig ?? buildDefaultTeamConfig());
    const commandId: ApprovedTestCommandId = request.commandId ?? "node-test";
    const maxRepairRounds = Math.min(Math.max(request.maxRepairRounds ?? 2, 0), 2);
    const timeoutMs = Math.min(Math.max(request.timeoutMsPerCall ?? DEFAULT_CALL_TIMEOUT_MS, 2000), 90_000);
    const rollbackSnapshots: RollbackSnapshot[] = [];
    const testResults: ProjectTestResult[] = [];
    const repairNotes: string[] = [];
    const appliedFiles: string[] = [];

    if (!store.getWorkflow(request.runId)) {
      store.saveWorkflow({
        id: request.runId,
        title: request.goal.slice(0, 100) || "Workspace build",
        projectRoot: historyProjectRoot,
        inputJson: JSON.stringify({ goal: request.goal, rootDir: historyProjectRoot, worktreeId: resolvedWorktreeId }),
        graphJson: JSON.stringify({ kind: "workspace_repair" }),
        status: "running",
        activeNodeId: "tester",
        approvedFailover: true,
        pendingSideEffect: false,
      });
    }

    const firstApply = applyApprovedPatch(cleanRoot, request.edits, {
      humanApproved: request.humanApproved,
    });
    if (firstApply.status !== "applied") {
      store.saveWorkflow({
        id: request.runId,
        title: request.goal.slice(0, 100) || "Workspace build",
        projectRoot: historyProjectRoot,
        inputJson: JSON.stringify({ goal: request.goal, rootDir: historyProjectRoot, worktreeId: resolvedWorktreeId }),
        graphJson: JSON.stringify({ kind: "workspace_repair" }),
        status: firstApply.status,
        activeNodeId: "tester",
        approvedFailover: true,
        pendingSideEffect: firstApply.status === "paused_stale",
      });
      return {
        status: firstApply.status,
        targetRoot: cleanRoot,
        historyProjectRoot,
        worktreeId: resolvedWorktreeId,
        mainTouched: !boundWt && appliedFiles.length > 0,
        repairRounds: 0,
        appliedFiles: [],
        rollbackSnapshots: [],
        testResults: [],
        repairNotes: [],
        summary: firstApply.message,
      };
    }

    appliedFiles.push(...firstApply.filesWritten);
    if (firstApply.rollbackSnapshot) rollbackSnapshots.push(firstApply.rollbackSnapshot);
    store.appendEvent({
      workflowId: request.runId,
      level: "info",
      source: "workflow",
      code: "workspace_patch_applied",
      message: `${resolvedWorktreeId ? `[worktree ${resolvedWorktreeId}] ` : ""}${firstApply.message}`,
    });

    // Run real deterministic tests!
    let latestTest = await runApprovedProjectTest(cleanRoot, {
      commandId,
      scriptRelPath: request.scriptRelPath,
      store,
      workflowId: request.runId,
    });
    testResults.push(latestTest);

    if (latestTest.passed) {
      store.saveProjectMemory({
        projectRoot: historyProjectRoot,
        topicKey: `outcome:${appliedFiles.slice(0, 2).join("+") || "patch"}`,
        kind: "outcome",
        content: `Verified passing (${latestTest.commandLabel}, exit 0) after approved change to ${appliedFiles.join(", ")} for goal: ${request.goal.slice(0, 140)}`,
        sourceRunId: request.runId,
        sourceTaskId: boundWt?.taskId ?? request.runId,
        sourceRevision: inspectGitRepo(cleanRoot).headSha ?? null,
        provenance: "verified_test",
        tags: appliedFiles.slice(0, 5),
      });
      store.saveWorkflow({
        id: request.runId,
        title: request.goal.slice(0, 100) || "Workspace build",
        projectRoot: historyProjectRoot,
        inputJson: JSON.stringify({ goal: request.goal, rootDir: historyProjectRoot, worktreeId: resolvedWorktreeId }),
        graphJson: JSON.stringify({ kind: "workspace_repair" }),
        status: "completed",
        activeNodeId: "tester",
        approvedFailover: true,
        pendingSideEffect: false,
      });
      return {
        status: "passed",
        targetRoot: cleanRoot,
        historyProjectRoot,
        worktreeId: resolvedWorktreeId,
        mainTouched: !boundWt && appliedFiles.length > 0,
        repairRounds: 0,
        appliedFiles,
        rollbackSnapshots,
        testResults,
        repairNotes,
        summary: `Applied ${appliedFiles.length} file(s); ${latestTest.commandLabel} passed (exit 0, ${latestTest.durationMs}ms).`,
      };
    }

    // If requested, inject an interruption right AFTER the first approved edit is preserved and real red test ran.
    if (request.simulateInterruptAfterFirstEdit && boundWt) {
      const taskId = boundWt.taskId;
      const oldSessionId = `sess-${request.runId}-builder`;
      if (!store.getManagedSession(oldSessionId)) {
        this.supervisor.startWriterSession(store, {
          sessionId: oldSessionId,
          taskId,
          projectRoot: historyProjectRoot,
          role: "builder",
          provider: config.builder.primary.provider,
          modelId: config.builder.primary.modelId,
          worktree: boundWt,
          decisionSummary: "Initial writer before injected interruption.",
        });
      }
      this.supervisor.fenceWriter(taskId, oldSessionId);
      const wtSnap = getWorktreeDiff(boundWt);
      const ws = scanWorkspaceContext(cleanRoot, { maxFiles: 30, maxBytesPerFile: 8_000, maxTotalBytes: 48_000 });
      const checkpoint: RecoveryCheckpoint = {
        taskId,
        worktreeId: boundWt.id,
        diffHash: wtSnap.patchHash,
        remainingGoal: request.goal,
        approvedChanges: appliedFiles.map((relPath) => ({
          relPath,
          sha256: ws.files.find((f) => f.relPath === relPath)?.sha256 ?? null,
        })),
        scopedFiles: ws.files.map((f) => ({ relPath: f.relPath, sha256: f.sha256 })),
        failingTests: {
          commandLabel: latestTest.commandLabel,
          exitCode: latestTest.exitCode,
          stdout: latestTest.stdout.slice(0, 2500),
          stderr: latestTest.stderr.slice(0, 2500),
        },
        previousSessionId: oldSessionId,
        replacementSessionId: null,
        previousProvider: config.builder.primary.provider,
        replacementProvider: null,
        attemptCount: 0,
        maxRetries: maxRepairRounds || 2,
        faultKind: "injected_interruption",
        faultInjection: true,
        recoveryLabel: "none",
        humanEditsDetected: false,
        explicitUserStop: false,
        status: "interrupted",
        recordedAt: this.now().toISOString(),
      };
      store.upsertManagedSession({
        id: oldSessionId,
        taskId,
        projectRoot: historyProjectRoot,
        role: "builder",
        provider: config.builder.primary.provider,
        modelId: config.builder.primary.modelId,
        worktreeId: boundWt.id,
        status: "failed",
        hasWriterLock: false,
        lastDiffHash: wtSnap.patchHash,
        retryCount: 0,
        outputLog: `[FAULT INJECTION] Interrupted after preserving ${appliedFiles.join(", ")} (real test exit ${latestTest.exitCode ?? "timeout"}).\n`,
        decisionSummary: "[FAULT INJECTION] Writer fenced; ready for supervised recovery.",
      });
      store.appendTaskMemory({
        taskId,
        projectRoot: historyProjectRoot,
        kind: "recovery",
        source: "supervisor",
        content: checkpoint,
      });
      store.saveWorkflow({
        id: request.runId,
        title: request.goal.slice(0, 100) || "Workspace build",
        projectRoot: historyProjectRoot,
        inputJson: JSON.stringify({ goal: request.goal, rootDir: historyProjectRoot, worktreeId: resolvedWorktreeId }),
        graphJson: JSON.stringify({ kind: "workspace_repair" }),
        status: "interrupted_recoverable",
        activeNodeId: "builder",
        approvedFailover: true,
        pendingSideEffect: true,
      });
      return {
        status: "interrupted_recoverable",
        targetRoot: cleanRoot,
        historyProjectRoot,
        worktreeId: resolvedWorktreeId,
        mainTouched: !boundWt && appliedFiles.length > 0,
        repairRounds: 0,
        appliedFiles,
        rollbackSnapshots,
        testResults,
        repairNotes: ["[FAULT INJECTION] Interrupted after preserving first approved edit and capturing failing test output."],
        recoveryCheckpoint: checkpoint,
        summary: `[FAULT INJECTION] Interrupted after ${appliedFiles.join(", ")} (real test exit ${latestTest.exitCode ?? "timeout"}). Writer fenced & recovery state saved.`,
      };
    }

    // Bounded repair loop using actual failure logs (no fake success claims).
    const controller = new AbortController();
    const repairSessionId = `sess-${request.runId}-builder`;
    if (boundWt) {
      this.supervisor.registerAbort(repairSessionId, controller);
    }
    let lastInterruptionKind: "timeout" | "quota_exhausted" | "process_crash" | null = null;
    let lastInterruptionReason = "";
    const failedProviders = new Set<string>();
    let refusedRepairs: string[] = [];

    const saveInterruptedCheckpoint = (
      faultKind: "timeout" | "quota_exhausted" | "process_crash",
      reason: string,
      opts?: { preserveUserControlStatus?: "stopped" | "paused" | "takeover" | null },
    ) => {
      if (!boundWt) return null;
      const taskId = boundWt.taskId;
      const existingSess = store.getManagedSession(repairSessionId);
      const userStatus = opts?.preserveUserControlStatus ?? null;
      if (!existingSess) {
        this.supervisor.startWriterSession(store, {
          sessionId: repairSessionId,
          taskId,
          projectRoot: historyProjectRoot,
          role: "builder",
          provider: config.builder.primary.provider,
          modelId: config.builder.primary.modelId,
          worktree: boundWt,
          decisionSummary: `Builder interrupted during repair: ${reason}`,
        });
      }
      this.supervisor.fenceWriter(taskId, repairSessionId);
      const wtSnap = getWorktreeDiff(boundWt);
      const wsNow = scanWorkspaceContext(cleanRoot, {
        maxFiles: 30,
        maxBytesPerFile: 8_000,
        maxTotalBytes: 48_000,
      });
      const checkpoint: RecoveryCheckpoint = {
        taskId,
        worktreeId: boundWt.id,
        diffHash: wtSnap.patchHash,
        remainingGoal: request.goal,
        approvedChanges: Array.from(new Set(appliedFiles)).map((relPath) => ({
          relPath,
          sha256: wsNow.files.find((f) => f.relPath === relPath)?.sha256 ?? null,
        })),
        scopedFiles: wsNow.files.map((f) => ({ relPath: f.relPath, sha256: f.sha256 })),
        failingTests: {
          commandLabel: latestTest.commandLabel,
          exitCode: latestTest.exitCode,
          stdout: latestTest.stdout.slice(0, 2500),
          stderr: latestTest.stderr.slice(0, 2500),
        },
        previousSessionId: repairSessionId,
        replacementSessionId: null,
        previousProvider: config.builder.primary.provider,
        replacementProvider: null,
        attemptCount: 0,
        maxRetries: maxRepairRounds || 2,
        faultKind,
        faultInjection: false,
        recoveryLabel: "none",
        humanEditsDetected: false,
        explicitUserStop: userStatus === "stopped",
        status: userStatus ? "paused_user_control" : "interrupted",
        recordedAt: this.now().toISOString(),
      };
      store.upsertManagedSession({
        id: repairSessionId,
        taskId,
        projectRoot: historyProjectRoot,
        role: "builder",
        provider: config.builder.primary.provider,
        modelId: config.builder.primary.modelId,
        worktreeId: boundWt.id,
        status: userStatus ?? "failed",
        hasWriterLock: false,
        lastDiffHash: wtSnap.patchHash,
        retryCount: 0,
        outputLog: `[${userStatus ? `user_${userStatus}` : `interrupted · ${faultKind}`}] ${reason}\nPreserved approved edit(s): ${appliedFiles.join(", ")} (real test exit ${latestTest.exitCode ?? "timeout"}).\n`,
        decisionSummary: userStatus
          ? `Preserved user-controlled state (${userStatus}); automatic continuation blocked.`
          : `Writer fenced after ${faultKind}; recoverable checkpoint saved.`,
      });
      store.appendTaskMemory({
        taskId,
        projectRoot: historyProjectRoot,
        kind: "recovery",
        source: "supervisor",
        content: checkpoint,
      });
      store.saveWorkflow({
        id: request.runId,
        title: request.goal.slice(0, 100) || "Workspace build",
        projectRoot: historyProjectRoot,
        inputJson: JSON.stringify({ goal: request.goal, rootDir: historyProjectRoot, worktreeId: resolvedWorktreeId }),
        graphJson: JSON.stringify({ kind: "workspace_repair" }),
        status: "interrupted_recoverable",
        activeNodeId: "builder",
        approvedFailover: true,
        pendingSideEffect: true,
      });
      return checkpoint;
    };

    for (let r = 1; r <= maxRepairRounds; r++) {
      // Respect explicit user stop, pause, or active human takeover before dispatching any repair call.
      if (boundWt) {
        const curSess = store.getManagedSession(repairSessionId);
        const curStatus = curSess ? String(curSess.status) : null;
        if (curStatus === "stopped" || curStatus === "paused" || curStatus === "takeover") {
          const cp = saveInterruptedCheckpoint("process_crash", `Builder in user-controlled state (${curStatus}).`, {
            preserveUserControlStatus: curStatus,
          });
          return {
            status: "interrupted_recoverable",
            targetRoot: cleanRoot,
            historyProjectRoot,
            worktreeId: resolvedWorktreeId,
            mainTouched: !boundWt && appliedFiles.length > 0,
            repairRounds: r - 1,
            appliedFiles: Array.from(new Set(appliedFiles)),
            rollbackSnapshots,
            testResults,
            repairNotes: [...repairNotes, `Stopped repair loop: session is ${curStatus}.`],
            recoveryCheckpoint: cp,
            autoRecoveryAttempted: false,
            autoRecoveryStatus: "paused_user_control",
            summary: `Repair paused because session is ${curStatus}. Existing edits preserved.`,
          };
        }
      }

      const ws = scanWorkspaceContext(cleanRoot, { maxFiles: 30, maxBytesPerFile: 8_000, maxTotalBytes: 48_000 });
      const contextText = ws.files
        .map((f) => `--- FILE: ${f.relPath} (sha256:${f.sha256.slice(0, 10)}) ---\n${f.preview}`)
        .join("\n\n");
      const refusalText = refusedRepairs.length
        ? `\n\nYOUR PREVIOUS REPAIR WAS REFUSED:\n${refusedRepairs.join("\n")}`
        : "";
      const chain = [config.builder.primary, ...config.builder.fallbacks];
      let repairReply = "";
      let usedLabel = "";
      for (const target of chain) {
        try {
          const out = await callSingleTarget({
            target,
            system:
              "You are the Builder in Relay performing a bounded repair after a REAL failing test run. Return the corrected file(s) inside fenced blocks labeled `path=<relative-path>` (e.g. ```js path=calc.mjs). Minimal fix only. Change only the files listed as approved. In a test file you may only correct imports; never change its assertions, and never add a second copy of a module to satisfy a wrong import path.",
            user: `Goal: ${request.goal}\nApproved files: ${firstApply.filesWritten.join(", ")}${refusalText}\n\nREAL TEST FAILURE (${latestTest.commandLabel}, exit ${latestTest.exitCode ?? "timeout"}):\nSTDOUT:\n${latestTest.stdout.slice(0, 2500)}\nSTDERR:\n${latestTest.stderr.slice(0, 2500)}\n\nCURRENT WORKSPACE:\n${contextText}`,
            timeoutMs,
            signal: controller.signal,
            fetchFn: this.fetchFn,
            ollamaBaseUrl: this.ollamaBaseUrl,
            opencodeRunner: this.opencodeRunner,
            loaderOptions: this.loaderOptions,
            customEndpoint: config.customEndpoint,
          });
          repairReply = out.text;
          usedLabel = `${target.provider}/${target.modelId}`;
          lastInterruptionKind = null;
          lastInterruptionReason = "";
          break;
        } catch (err) {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err));
          failedProviders.add(target.provider);
          repairNotes.push(`Repair R${r} ${target.provider} failed: ${msg}`);
          if (/timed?\s*out|abort/i.test(msg)) {
            lastInterruptionKind = "timeout";
            lastInterruptionReason = msg;
          } else if (/quota|rate[_ -]?limit|429|free-limit|cooldown/i.test(msg)) {
            lastInterruptionKind = "quota_exhausted";
            lastInterruptionReason = msg;
          } else if (/fetch failed|econnrefused|econnreset|enotfound|disconnect|socket|http 5\d\d|offline/i.test(msg)) {
            lastInterruptionKind = "process_crash";
            lastInterruptionReason = msg;
          }
        }
      }
      if (!repairReply) {
        // Real timeout / disconnect / outage after preserving partial approved edits -> checkpoint & fence!
        if (boundWt && appliedFiles.length > 0 && lastInterruptionKind) {
          // Capture user-controlled status BEFORE saveInterruptedCheckpoint overwrites status to "failed".
          const preFenceSess = store.getManagedSession(repairSessionId);
          const preFenceStatus = preFenceSess ? String(preFenceSess.status) : null;
          const cp = saveInterruptedCheckpoint(lastInterruptionKind, lastInterruptionReason);
          const autoKey = `${request.runId}::${boundWt.id}`;
          const alreadyAttempted = this.autoRecoveryAttempted.has(autoKey);
          const explicitStop =
            preFenceStatus === "stopped" ||
            preFenceStatus === "paused" ||
            preFenceStatus === "takeover" ||
            store.listTaskMemory(boundWt.taskId, 30).some((m) => {
              try {
                return (JSON.parse(String(m.contentJson)) as { explicitUserStop?: boolean }).explicitUserStop === true;
              } catch {
                return false;
              }
            });

          // Automatically attempt at most ONE replacement proposal using a verified available
          // local zero-cost route (never retry the failed route, never auto-apply, never override user stop).
          if (!alreadyAttempted && !explicitStop && !failedProviders.has("ollama")) {
            this.autoRecoveryAttempted.add(autoKey);
            const autoCandidates: RouteCandidate[] = [
              {
                provider: "ollama",
                modelId: PREFERRED_OLLAMA_MODEL,
                roleFit: ["builder"],
                capabilityScore: 75,
                health: await this.probeOllamaCandidateHealth(PREFERRED_OLLAMA_MODEL),
                costTier: "zero_cost",
                userPriority: 1,
                autonomous: true,
              },
            ];
            const autoRec = await this.recoverInterruptedTask(store, {
              runId: request.runId,
              worktreeId: boundWt.id,
              crashedSessionId: repairSessionId,
              allowSameModelFallback: false,
              maxRetries: maxRepairRounds || 2,
              teamConfig: config,
              timeoutMsPerCall: timeoutMs,
              candidates: autoCandidates,
            });
            if (autoRec.status === "awaiting_patch_approval" && autoRec.patchPreview && autoRec.proposedEdits.length > 0) {
              store.recordAction({
                workflowId: request.runId,
                idempotencyKey: `auto-recovery:${request.runId}:r${r}:${autoRec.replacementProvider}`,
                actionType: "auto_recovery_replacement",
                provider: autoRec.replacementProvider ?? "unknown",
                modelId: autoRec.replacementModelId ?? "unknown",
                status: "completed",
                detail: `[${autoRec.recoveryLabel}] Primary ${config.builder.primary.provider}/${config.builder.primary.modelId} failed (${lastInterruptionKind}: ${lastInterruptionReason}). Proposed replacement diff awaiting approval.`,
                revisionHash: autoRec.reconciledDiffHash,
              });
              store.saveWorkflow({
                id: request.runId,
                title: request.goal.slice(0, 100) || "Workspace build",
                projectRoot: historyProjectRoot,
                inputJson: JSON.stringify({ goal: request.goal, rootDir: historyProjectRoot, worktreeId: resolvedWorktreeId }),
                graphJson: JSON.stringify({
                  kind: "auto_recovery_replacement",
                  primaryProvider: config.builder.primary.provider,
                  primaryModelId: config.builder.primary.modelId,
                  replacementProvider: autoRec.replacementProvider,
                  replacementModelId: autoRec.replacementModelId,
                  recoveryLabel: autoRec.recoveryLabel,
                  interruptionKind: lastInterruptionKind,
                  interruptionReason: lastInterruptionReason,
                }),
                status: "awaiting_patch_approval",
                activeNodeId: "builder",
                approvedFailover: true,
                pendingSideEffect: true,
              });
              return {
                status: "awaiting_patch_approval",
                targetRoot: cleanRoot,
                historyProjectRoot,
                worktreeId: resolvedWorktreeId,
                mainTouched: !boundWt && appliedFiles.length > 0,
                repairRounds: r,
                appliedFiles: Array.from(new Set(appliedFiles)),
                rollbackSnapshots,
                testResults,
                repairNotes: [
                  ...repairNotes,
                  `[auto-recovery] Dispatched 1 replacement proposal via ${autoRec.replacementProvider}/${autoRec.replacementModelId} (approval required; nothing auto-applied).`,
                ],
                recoveryCheckpoint: autoRec.checkpoint,
                autoRecoveryAttempted: true,
                autoRecoveryStatus: autoRec.status,
                patchPreview: autoRec.patchPreview,
                proposedEdits: autoRec.proposedEdits,
                recoveryLabel: autoRec.recoveryLabel,
                replacementProvider: autoRec.replacementProvider,
                replacementModelId: autoRec.replacementModelId,
                summary: `Builder interrupted (${lastInterruptionKind}). Auto-dispatched ${autoRec.replacementProvider}/${autoRec.replacementModelId} replacement proposal (+${autoRec.patchPreview.totalAdded}/-${autoRec.patchPreview.totalRemoved}). Review & approve diff before applying.`,
              };
            }
            return {
              status: "interrupted_recoverable",
              targetRoot: cleanRoot,
              historyProjectRoot,
              worktreeId: resolvedWorktreeId,
              mainTouched: !boundWt && appliedFiles.length > 0,
              repairRounds: r,
              appliedFiles: Array.from(new Set(appliedFiles)),
              rollbackSnapshots,
              testResults,
              repairNotes: [
                ...repairNotes,
                `[auto-recovery] Attempted 1 local replacement check: ${autoRec.status} (${autoRec.summary}).`,
              ],
              recoveryCheckpoint: autoRec.checkpoint,
              autoRecoveryAttempted: true,
              autoRecoveryStatus: autoRec.status,
              summary: `Builder interrupted (${lastInterruptionKind}). Automatic replacement paused (${autoRec.status}). Manual recovery available once a route is ready.`,
            };
          }

          const skippedReason = alreadyAttempted
            ? "already attempted"
            : explicitStop
              ? "blocked by user stop/pause/takeover"
              : "no eligible distinct local zero-cost route";
          if (!alreadyAttempted && !explicitStop) {
            this.autoRecoveryAttempted.add(autoKey);
          }
          return {
            status: "interrupted_recoverable",
            targetRoot: cleanRoot,
            historyProjectRoot,
            worktreeId: resolvedWorktreeId,
            mainTouched: !boundWt && appliedFiles.length > 0,
            repairRounds: r,
            appliedFiles: Array.from(new Set(appliedFiles)),
            rollbackSnapshots,
            testResults,
            repairNotes: [...repairNotes, `[auto-recovery skipped] ${skippedReason}.`],
            recoveryCheckpoint: cp,
            autoRecoveryAttempted: !alreadyAttempted && !explicitStop,
            autoRecoveryStatus: alreadyAttempted
              ? "skipped_duplicate"
              : explicitStop
                ? "paused_user_control"
                : "paused_no_eligible_route",
            summary: `Builder interrupted (${lastInterruptionKind}: ${lastInterruptionReason}). Preserved ${appliedFiles.join(", ")} (real test exit ${latestTest.exitCode ?? "timeout"}); writer fenced & recovery checkpoint saved.`,
          };
        }
        break;
      }

      const extracted = extractProposedFileEdits(repairReply, cleanRoot);
      if (extracted.edits.length === 0) {
        repairNotes.push(`Repair R${r} (${usedLabel}) returned no safe path-labeled file edits.`);
        continue;
      }

      // The user approved specific files, not whatever a model returns next.
      const screened = screenRepairEdits(cleanRoot, extracted.edits, firstApply.filesWritten);
      refusedRepairs = screened.refused.map((x) => `${x.relPath}: ${x.reason}`);
      for (const refusal of refusedRepairs) repairNotes.push(`Repair R${r} (${usedLabel}) refused ${refusal}`);
      if (screened.accepted.length === 0) continue;

      const applied = applyApprovedPatch(cleanRoot, screened.accepted, { humanApproved: true });
      if (applied.status !== "applied") {
        repairNotes.push(`Repair R${r} apply stopped: ${applied.message}`);
        break;
      }
      appliedFiles.push(...applied.filesWritten);
      if (applied.rollbackSnapshot && rollbackSnapshots[0]) {
        rollbackSnapshots[0] = mergeRollbackSnapshots(rollbackSnapshots[0], applied.rollbackSnapshot);
      }
      repairNotes.push(`Repair R${r} (${usedLabel}) updated ${applied.filesWritten.join(", ")}.`);

      latestTest = await runApprovedProjectTest(cleanRoot, {
        commandId,
        scriptRelPath: request.scriptRelPath,
        store,
        workflowId: request.runId,
      });
      testResults.push(latestTest);
      if (latestTest.passed) {
        store.saveProjectMemory({
          projectRoot: historyProjectRoot,
          topicKey: `outcome:${Array.from(new Set(appliedFiles)).slice(0, 2).join("+") || "patch"}`,
          kind: "outcome",
          content: `Verified passing after ${r} repair round(s) (${latestTest.commandLabel}, exit 0) touching ${Array.from(new Set(appliedFiles)).join(", ")} for goal: ${request.goal.slice(0, 140)}`,
          sourceRunId: request.runId,
          sourceTaskId: boundWt?.taskId ?? request.runId,
          sourceRevision: inspectGitRepo(cleanRoot).headSha ?? null,
          provenance: "verified_test",
          tags: Array.from(new Set(appliedFiles)).slice(0, 5),
        });
        store.saveWorkflow({
          id: request.runId,
          title: request.goal.slice(0, 100) || "Workspace build",
          projectRoot: historyProjectRoot,
          inputJson: JSON.stringify({ goal: request.goal, rootDir: historyProjectRoot, worktreeId: resolvedWorktreeId }),
          graphJson: JSON.stringify({ kind: "workspace_repair" }),
          status: "completed",
          activeNodeId: "tester",
          approvedFailover: true,
          pendingSideEffect: false,
        });
        return {
          status: "passed",
          targetRoot: cleanRoot,
          historyProjectRoot,
          worktreeId: resolvedWorktreeId,
          mainTouched: !boundWt && appliedFiles.length > 0,
          repairRounds: r,
          appliedFiles: Array.from(new Set(appliedFiles)),
          rollbackSnapshots,
          testResults,
          repairNotes,
          summary: `Passed after ${r} bounded repair round(s) (${latestTest.commandLabel}, exit 0, ${latestTest.durationMs}ms).`,
        };
      }
    }

    store.saveWorkflow({
      id: request.runId,
      title: request.goal.slice(0, 100) || "Workspace build",
      projectRoot: historyProjectRoot,
      inputJson: JSON.stringify({ goal: request.goal, rootDir: historyProjectRoot, worktreeId: resolvedWorktreeId }),
      graphJson: JSON.stringify({ kind: "workspace_repair" }),
      status: "failed",
      activeNodeId: "tester",
      approvedFailover: true,
      pendingSideEffect: false,
    });
    return {
      status: "failed",
      targetRoot: cleanRoot,
      historyProjectRoot,
      worktreeId: resolvedWorktreeId,
      mainTouched: !boundWt && appliedFiles.length > 0,
      repairRounds: maxRepairRounds,
      appliedFiles: Array.from(new Set(appliedFiles)),
      rollbackSnapshots,
      testResults,
      repairNotes,
      summary: `Tests still failing after ${maxRepairRounds} repair round(s) (exit ${latestTest.exitCode ?? "timeout"}). Rollback snapshot(s) available.`,
    };
  }

  async buildCandidatePool(
    store: RelayStore,
    config: TeamConfig,
    options: {
      authorizedProviders?: ReadonlyArray<"codex" | "claude-code">;
      externalCliFixtures?: Partial<Record<"codex" | "claude-code", { command: string; args: string[]; label: string }>>;
    } = {},
  ): Promise<EmployeeCandidate[]> {
    const runningSessions = store.listManagedSessions().filter((s) => s.status === "running");
    const workloadFor = (provider: string, modelId: string) =>
      runningSessions.filter(
        (s) => String(s.provider) === provider && String(s.modelId) === modelId,
      ).length;

    const ocRt = this.opencodeRunner?.getRuntimeStatus();
    const rolePriority = new Map<string, number>();
    const roleFits = new Map<string, Set<"manager" | "builder" | "reviewer">>();
    const register = (role: "manager" | "builder" | "reviewer", target: RoleModelTarget, prio: number) => {
      const id = `${target.provider}/${target.modelId}`;
      const existingPrio = rolePriority.get(id);
      if (existingPrio === undefined || prio < existingPrio) {
        rolePriority.set(id, prio);
      }
      const fits = roleFits.get(id) ?? new Set();
      fits.add(role);
      roleFits.set(id, fits);
    };

    for (const role of ["manager", "builder", "reviewer"] as const) {
      register(role, config[role].primary, 1);
      config[role].fallbacks.forEach((f, idx) => register(role, f, idx + 2));
    }

    const candidates: EmployeeCandidate[] = [];
    const seen = new Set<string>();
    const targets: Array<{ provider: TeamProviderId; modelId: string }> = [
      config.manager.primary,
      ...config.manager.fallbacks,
      config.builder.primary,
      ...config.builder.fallbacks,
      config.reviewer.primary,
      ...config.reviewer.fallbacks,
      { provider: "codex", modelId: "codex-exec" },
    ];

    for (const t of targets) {
      const id = `${t.provider}/${t.modelId}`;
      if (seen.has(id)) continue;
      seen.add(id);

      let health: EmployeeCandidate["health"] = "offline";
      let costTier: EmployeeCandidate["costTier"] = "free_tier_unverified";
      let autonomous = true;
      let cooldownUntilMs: number | null = null;
      let reason = "";

      if (t.provider === "ollama") {
        health = await this.probeOllamaCandidateHealth(t.modelId);
        costTier = "zero_cost";
        reason = health === "ready" ? "Verified reachable on loopback." : "Ollama loopback unreachable or model missing.";
      } else if (t.provider === "opencode") {
        const st = ocRt?.state ?? "unverified";
        health =
          st === "ready"
            ? "ready"
            : st === "cooldown"
              ? "quota_exhausted"
              : st === "blocked"
                ? "blocked"
                : "unverified";
        cooldownUntilMs = ocRt?.cooldownUntilMs ?? null;
        costTier = ocRt?.pricingVerified ? "zero_cost" : "free_tier_unverified";
        reason = ocRt?.lastError ?? `OpenCode runtime state: ${st}.`;
      } else if (t.provider === "groq") {
        health = loadScopedApiKey("GROQ_API_KEY", this.loaderOptions) ? "degraded" : "offline";
        reason = health === "degraded" ? "Backend key present (free-tier unverified)." : "GROQ_API_KEY not configured.";
      } else if (t.provider === "gemini") {
        health = loadScopedApiKey("GEMINI_API_KEY", this.loaderOptions) ? "degraded" : "offline";
        reason = health === "degraded" ? "Backend key present (free-tier unverified)." : "GEMINI_API_KEY not configured.";
      } else if (t.provider === "custom-openai") {
        health = config.customEndpoint?.baseUrl ? "degraded" : "offline";
        costTier = "zero_cost";
        reason = health === "degraded" ? "Custom endpoint configured." : "Custom endpoint not configured.";
      } else if (t.provider === "codex" || t.provider === "claude-code") {
        const authorized = Boolean(options.authorizedProviders?.includes(t.provider));
        if (!authorized) {
          health = "blocked";
          costTier = "paid";
          autonomous = false;
          reason = `Fail-closed: ${t.provider} requires explicit per-run opt-in (potential subscription/API spend). Zero quota spent.`;
        } else if (options.externalCliFixtures?.[t.provider]) {
          health = "ready";
          costTier = "free_tier_unverified";
          autonomous = true;
          reason = `Authorized test fixture configured for ${t.provider}.`;
        } else {
          const agentId = t.provider === "codex" ? "codex" : "claude-cli";
          const rec = discoverAgents().agents.find((a) => a.id === agentId);
          const launch = resolveOfficialCliLaunch(agentId, rec?.executablePath ?? null);
          if (launch.command) {
            health = "ready";
            costTier = "free_tier_unverified";
            autonomous = true;
            reason = `Authorized by user for this run (${launch.resolutionKind}: ${launch.command}).`;
          } else {
            health = "offline";
            costTier = "paid";
            autonomous = false;
            reason =
              launch.resolutionKind === "missing"
                ? `${t.provider} CLI not installed on PATH.`
                : `Found ${launch.shimPath}, but safe binary entrypoint unresolved.`;
          }
        }
      }

      // Judge by recorded results, not by brand. With no record every employee starts equal.
      const judged = store.listEmployeeOutcomes(id).filter((o) => o.passed || o.failureKind === "verification");
      const capabilityScore = Math.round(((judged.filter((o) => o.passed).length + 1) / (judged.length + 2)) * 100);

      const fits = roleFits.get(id);
      candidates.push({
        id,
        provider: t.provider,
        modelId: t.modelId,
        roleFit: fits && fits.size > 0 ? Array.from(fits) : ["manager", "builder", "reviewer"],
        capabilityScore,
        health,
        costTier,
        userPriority: rolePriority.get(id) ?? 5,
        cooldownUntilMs,
        activeWorkload: workloadFor(t.provider, t.modelId),
        autonomous,
        reason,
      });
    }

    return candidates;
  }

  private async probeOllamaCandidateHealth(modelId: string): Promise<RouteCandidate["health"]> {
    try {
      const url = new URL(this.ollamaBaseUrl);
      if (!isLoopbackHost(url.hostname)) return "blocked";
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 3_000);
      try {
        const res = await this.fetchFn(`${url.origin}/api/tags`, { signal: ac.signal });
        if (!res.ok) return "offline";
        const data = (await res.json()) as { models?: Array<{ name?: string }> };
        const names = (data.models ?? []).map((m) => String(m.name ?? ""));
        return names.length > 0 && (names.includes(modelId) || names.some((n) => n.startsWith(modelId)))
          ? "ready"
          : "offline";
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return "offline";
    }
  }

  /**
   * Real end-to-end interrupted coding-task recovery:
   *  1. Resolves stored worktree server-side (never trusts arbitrary caller paths).
   *  2. Refuses auto-continuation after explicit user stop / pause / human takeover.
   *  3. Calls SessionSupervisor.recoverAndReplace to fence old writer & reconcile diff hash (detecting human edits).
   *  4. Dispatches eligible replacement builder with persisted remaining goal, approved changes, scoped context & failing tests.
   *  5. Rejects late output if fenced mid-flight.
   *  6. ALWAYS stops at awaiting_patch_approval so new edits require explicit human approval before writing & rerunning tests.
   */
  async recoverInterruptedTask(
    store: RelayStore,
    request: {
      runId: string;
      worktreeId: string;
      crashedSessionId?: string;
      allowSameModelFallback?: boolean;
      maxRetries?: number;
      teamConfig?: TeamConfig;
      timeoutMsPerCall?: number;
      candidates?: RouteCandidate[];
    },
  ): Promise<{
    status:
    | "awaiting_patch_approval"
    | "paused_user_control"
    | "paused_retry_budget"
    | "paused_no_eligible_route"
    | "failed";
    worktreeId: string;
    historyProjectRoot: string;
    mainTouched: false;
    humanEditsDetected: boolean;
    recoveryLabel: RecoveryCheckpoint["recoveryLabel"];
    replacementSessionId: string | null;
    replacementProvider: string | null;
    replacementModelId: string | null;
    reconciledDiffHash: string;
    patchPreview: PatchPreviewResult | null;
    proposedEdits: PatchFileEdit[];
    lateOutputRejected: boolean;
    checkpoint: RecoveryCheckpoint;
    summary: string;
  }> {
    const wt = this.resolveBoundWorktree(store, request.worktreeId);
    const config = TeamConfigSchema.parse(request.teamConfig ?? buildDefaultTeamConfig());
    const timeoutMs = Math.min(Math.max(request.timeoutMsPerCall ?? DEFAULT_CALL_TIMEOUT_MS, 2000), 90_000);
    const memEntries = store.listTaskMemory(wt.taskId, 40);

    // Load latest persisted recovery checkpoint for this task.
    let savedCheckpoint: RecoveryCheckpoint | null = null;
    for (const m of memEntries) {
      if (m.kind !== "recovery") continue;
      try {
        const parsed = JSON.parse(String(m.contentJson)) as Partial<RecoveryCheckpoint>;
        if (parsed.worktreeId === wt.id && typeof parsed.remainingGoal === "string") {
          savedCheckpoint = parsed as RecoveryCheckpoint;
          break;
        }
      } catch {
        // Skip unrelated recovery records.
      }
    }

    const oldSessionId =
      request.crashedSessionId ??
      savedCheckpoint?.previousSessionId ??
      `sess-${request.runId}-builder`;

    const currentSnap = getWorktreeDiff(wt);
    const humanEditsDetected = Boolean(
      savedCheckpoint?.diffHash && savedCheckpoint.diffHash !== currentSnap.patchHash,
    );

    const ws = scanWorkspaceContext(wt.worktreePath, {
      maxFiles: 30,
      maxBytesPerFile: 8_000,
      maxTotalBytes: 48_000,
    });
    const recMem = retrieveRelevantProjectMemory(
      store.listProjectMemory(wt.repoRoot, { includeInactive: true, limit: 120 }),
      {
        projectRoot: wt.repoRoot,
        goal: savedCheckpoint?.remainingGoal ?? "Recover interrupted task",
        maxEntries: 6,
        maxChars: 1500,
        currentRevision: inspectGitRepo(wt.worktreePath).headSha ?? null,
      },
    );

    let candidates: RouteCandidate[];
    if (request.candidates) {
      candidates = request.candidates;
    } else {
      // Never assume health is "ready" — verify actual local/config eligibility before dispatching.
      const checkHealth = async (provider: TeamProviderId, modelId: string): Promise<RouteCandidate["health"]> => {
        if (provider === "codex" || provider === "claude-code") return "blocked";
        if (provider === "ollama") {
          try {
            const url = new URL(this.ollamaBaseUrl);
            if (!isLoopbackHost(url.hostname)) return "blocked";
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 3_000);
            try {
              const res = await this.fetchFn(`${url.origin}/api/tags`, { signal: ac.signal });
              if (!res.ok) return "offline";
              const data = (await res.json()) as { models?: Array<{ name?: string }> };
              const names = (data.models ?? []).map((m) => String(m.name ?? ""));
              return names.length > 0 && (names.includes(modelId) || names.some((n) => n.startsWith(modelId)))
                ? "ready"
                : "offline";
            } finally {
              clearTimeout(timer);
            }
          } catch {
            return "offline";
          }
        }
        if (provider === "opencode") {
          const st = this.opencodeRunner?.getRuntimeStatus().state;
          if (st === "ready") return "ready";
          if (st === "cooldown") return "quota_exhausted";
          if (st === "blocked") return "blocked";
          return "offline";
        }
        if (provider === "groq") {
          return loadScopedApiKey("GROQ_API_KEY", this.loaderOptions) ? "degraded" : "offline";
        }
        if (provider === "gemini") {
          return loadScopedApiKey("GEMINI_API_KEY", this.loaderOptions) ? "degraded" : "offline";
        }
        if (provider === "custom-openai") {
          return config.customEndpoint?.baseUrl ? "degraded" : "offline";
        }
        return "offline";
      };

      const targets: RoleModelTarget[] = [config.builder.primary, ...config.builder.fallbacks];
      candidates = [];
      for (let idx = 0; idx < targets.length; idx++) {
        const t = targets[idx]!;
        const health = await checkHealth(t.provider, t.modelId);
        candidates.push({
          provider: t.provider,
          modelId: t.modelId,
          roleFit: ["builder"],
          capabilityScore: Math.max(50, 75 - idx * 5),
          health,
          costTier: t.provider === "ollama" ? "zero_cost" : "free_tier_unverified",
          userPriority: idx + 1,
          autonomous: t.provider !== "codex" && t.provider !== "claude-code" && health !== "blocked",
        });
      }
    }

    const rec = this.supervisor.recoverAndReplace(store, {
      crashedSessionId: oldSessionId,
      worktree: wt,
      failureKind: savedCheckpoint?.faultKind ?? "injected_interruption",
      faultInjection: savedCheckpoint?.faultInjection ?? true,
      candidates,
      maxRetries: request.maxRetries ?? savedCheckpoint?.maxRetries ?? 2,
      allowSameModelFallback: request.allowSameModelFallback ?? true,
      remainingGoal: savedCheckpoint?.remainingGoal ?? "Finish remaining failing tests in worktree",
      approvedChanges: savedCheckpoint?.approvedChanges ?? [],
      scopedFiles: ws.files.map((f) => ({ relPath: f.relPath, sha256: f.sha256 })),
      failingTests: savedCheckpoint?.failingTests ?? null,
      humanEditsDetected,
    });

    if (rec.status !== "replaced" || !rec.newSession || !rec.routeDecision.selected) {
      store.saveWorkflow({
        id: request.runId,
        title: (savedCheckpoint?.remainingGoal ?? "Interrupted task").slice(0, 100),
        projectRoot: wt.repoRoot,
        inputJson: JSON.stringify({ worktreeId: wt.id, remainingGoal: savedCheckpoint?.remainingGoal ?? "" }),
        graphJson: JSON.stringify({ kind: "recovery" }),
        status: rec.status,
        activeNodeId: "builder",
        approvedFailover: true,
        pendingSideEffect: true,
      });
      const pausedStatus = rec.status as
        | "paused_user_control"
        | "paused_retry_budget"
        | "paused_no_eligible_route";
      return {
        status: pausedStatus,
        worktreeId: wt.id,
        historyProjectRoot: wt.repoRoot,
        mainTouched: false,
        humanEditsDetected,
        recoveryLabel: "none",
        replacementSessionId: null,
        replacementProvider: null,
        replacementModelId: null,
        reconciledDiffHash: rec.reconciledDiffHash,
        patchPreview: null,
        proposedEdits: [],
        lateOutputRejected: false,
        checkpoint: rec.checkpoint,
        summary: rec.routeDecision.reason,
      };
    }

    const repSessionId = String(rec.newSession.id);
    const repTarget: RoleModelTarget = {
      provider: rec.routeDecision.selected.provider as TeamProviderId,
      modelId: rec.routeDecision.selected.modelId,
    };
    const controller = new AbortController();
    this.supervisor.registerAbort(repSessionId, controller);

    const contextText = ws.files
      .map((f) => `--- FILE: ${f.relPath} (sha256:${f.sha256.slice(0, 10)}) ---\n${f.preview}`)
      .join("\n\n");
    const failLog = savedCheckpoint?.failingTests
      ? `${savedCheckpoint.failingTests.commandLabel} (exit ${savedCheckpoint.failingTests.exitCode ?? "timeout"})\nSTDOUT:\n${savedCheckpoint.failingTests.stdout.slice(0, 2000)}\nSTDERR:\n${savedCheckpoint.failingTests.stderr.slice(0, 2000)}`
      : "No saved failing test output.";

    const prompt = [
      `RECOVERED TASK (worktreeId=${wt.id}, diffHash=${rec.reconciledDiffHash.slice(0, 12)}, recovery=${rec.recoveryLabel})`,
      `Remaining goal: ${savedCheckpoint?.remainingGoal ?? "Fix failing tests in workspace."}`,
      `Previously approved changes preserved: ${(savedCheckpoint?.approvedChanges ?? []).map((a) => a.relPath).join(", ") || "none"}`,
      recMem.contextBlock,
      humanEditsDetected
        ? "NOTICE: Human edited files in the worktree after interruption. Preserve those human edits and build on the CURRENT workspace state below!"
        : "",
      `Failing tests:\n${failLog}`,
      `Current scoped workspace (secrets excluded):\n${contextText}`,
      "Output ONLY the minimal updated file(s) needed to pass the remaining failing tests inside fenced code blocks labeled `path=<relative-path>` (e.g. ```js path=mul.mjs). Do NOT touch unrelated files or .env.",
    ]
      .filter(Boolean)
      .join("\n\n");

    let replacementText = "";
    try {
      const out = await callSingleTarget({
        target: repTarget,
        system:
          "You are a replacement Builder taking over an interrupted coding task in an isolated Git worktree. Respect preserved edits and any human edits; fix ONLY the remaining failing tests.",
        user: prompt,
        timeoutMs,
        signal: controller.signal,
        fetchFn: this.fetchFn,
        ollamaBaseUrl: this.ollamaBaseUrl,
        opencodeRunner: this.opencodeRunner,
        loaderOptions: this.loaderOptions,
        customEndpoint: config.customEndpoint,
      });
      replacementText = out.text;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.supervisor.appendOutput(store, repSessionId, `[failed] ${msg}\n`, rec.newFenceToken ?? undefined);
      store.upsertManagedSession({
        id: repSessionId,
        taskId: wt.taskId,
        projectRoot: wt.repoRoot,
        role: "builder",
        provider: repTarget.provider,
        modelId: repTarget.modelId,
        worktreeId: wt.id,
        status: "failed",
        hasWriterLock: false,
        lastDiffHash: rec.reconciledDiffHash,
        retryCount: rec.checkpoint.attemptCount,
        outputLog: `[replacement failed] ${msg}\n`,
        decisionSummary: msg,
      });
      return {
        status: "failed",
        worktreeId: wt.id,
        historyProjectRoot: wt.repoRoot,
        mainTouched: false,
        humanEditsDetected,
        recoveryLabel: rec.recoveryLabel,
        replacementSessionId: repSessionId,
        replacementProvider: repTarget.provider,
        replacementModelId: repTarget.modelId,
        reconciledDiffHash: rec.reconciledDiffHash,
        patchPreview: null,
        proposedEdits: [],
        lateOutputRejected: false,
        checkpoint: rec.checkpoint,
        summary: `Replacement ${repTarget.provider}/${repTarget.modelId} failed: ${msg}`,
      };
    }

    // Verify fence wasn't revoked (e.g., by pause/takeover/stop) while the replacement model was running!
    const accepted = this.supervisor.appendOutput(
      store,
      repSessionId,
      replacementText.slice(0, 1200) + "\n",
      rec.newFenceToken ?? undefined,
    );
    if (!accepted) {
      return {
        status: "paused_user_control",
        worktreeId: wt.id,
        historyProjectRoot: wt.repoRoot,
        mainTouched: false,
        humanEditsDetected,
        recoveryLabel: rec.recoveryLabel,
        replacementSessionId: repSessionId,
        replacementProvider: repTarget.provider,
        replacementModelId: repTarget.modelId,
        reconciledDiffHash: rec.reconciledDiffHash,
        patchPreview: null,
        proposedEdits: [],
        lateOutputRejected: true,
        checkpoint: { ...rec.checkpoint, status: "paused_user_control" },
        summary: "Replacement output rejected because writer session was fenced/stopped while running.",
      };
    }

    const { edits } = extractProposedFileEdits(replacementText, wt.worktreePath);
    const patchPreview = edits.length > 0 ? previewPatch(wt.worktreePath, edits) : null;
    const finalCheckpoint: RecoveryCheckpoint = {
      ...rec.checkpoint,
      status: edits.length > 0 ? "awaiting_patch_approval" : "interrupted",
    };

    store.upsertManagedSession({
      id: repSessionId,
      taskId: wt.taskId,
      projectRoot: wt.repoRoot,
      role: "builder",
      provider: repTarget.provider,
      modelId: repTarget.modelId,
      worktreeId: wt.id,
      status: "paused",
      hasWriterLock: false,
      lastDiffHash: patchPreview?.patchId ?? rec.reconciledDiffHash,
      retryCount: rec.checkpoint.attemptCount,
      outputLog: `[replacement proposed] ${edits.length} file edit(s) awaiting approval (${rec.recoveryLabel}).\n`,
      decisionSummary: `${rec.recoveryLabel}: awaiting human diff approval.`,
    });
    store.appendTaskMemory({
      taskId: wt.taskId,
      projectRoot: wt.repoRoot,
      kind: "recovery",
      source: "supervisor",
      content: finalCheckpoint,
    });
    store.saveWorkflow({
      id: request.runId,
      title: finalCheckpoint.remainingGoal.slice(0, 100) || "Recovered task",
      projectRoot: wt.repoRoot,
      inputJson: JSON.stringify({
        worktreeId: wt.id,
        remainingGoal: finalCheckpoint.remainingGoal,
        recoveryLabel: rec.recoveryLabel,
      }),
      graphJson: JSON.stringify({ kind: "recovery" }),
      status: edits.length > 0 ? "awaiting_patch_approval" : "failed",
      activeNodeId: "builder",
      approvedFailover: true,
      pendingSideEffect: true,
    });

    return {
      status: edits.length > 0 ? "awaiting_patch_approval" : "failed",
      worktreeId: wt.id,
      historyProjectRoot: wt.repoRoot,
      mainTouched: false,
      humanEditsDetected,
      recoveryLabel: rec.recoveryLabel,
      replacementSessionId: repSessionId,
      replacementProvider: repTarget.provider,
      replacementModelId: repTarget.modelId,
      reconciledDiffHash: rec.reconciledDiffHash,
      patchPreview,
      proposedEdits: edits,
      lateOutputRejected: false,
      checkpoint: finalCheckpoint,
      summary:
        edits.length > 0
          ? `[${rec.recoveryLabel}] Replacement ${repTarget.provider}/${repTarget.modelId} proposed ${edits.length} edit(s) (+${patchPreview!.totalAdded}/-${patchPreview!.totalRemoved}). Approve diff to apply & rerun real tests.`
          : `Replacement ${repTarget.provider}/${repTarget.modelId} returned no safe path-labeled file edits.`,
    };
  }
}
