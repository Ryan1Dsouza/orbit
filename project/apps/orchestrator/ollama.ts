import { collectSensitiveEnvValues, redactSecrets } from "./redact.js";
import type { DiagnosticEvent, PromptEvent, PromptTokens } from "./protocol.js";

export const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
export const PREFERRED_OLLAMA_MODEL = "qwen3.5:4b";

export interface OllamaModelInfo {
  name: string;
  sizeBytes: number | null;
  modifiedAt: string | null;
  family: string | null;
  parameterSize: string | null;
}

export interface OllamaProbeResult {
  reachable: boolean;
  baseUrl: string;
  models: OllamaModelInfo[];
  hasPreferredModel: boolean;
  preferredModel: string;
  status: "ready" | "model_missing" | "server_unreachable" | "invalid_url";
  reason: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface OllamaRunParams {
  requestId: string;
  modelId: string;
  messages: ChatMessage[];
  baseUrl?: string;
  timeoutMs?: number;
  sessionId?: string | null;
}

export interface OllamaRunResult {
  requestId: string;
  status: "completed" | "cancelled" | "timeout" | "error";
  agent: "ollama";
  modelId: string;
  sessionId: string | null;
  output: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  exitCode: number | null;
  error: string | null;
  errorCode: string | null;
  cost: 0;
  tokens: PromptTokens | null;
  isolatedRun: true;
  toolsRestricted: true;
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function assertLoopbackUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid Ollama URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Refusing non-HTTP Ollama URL protocol "${parsed.protocol}".`,
    );
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Refusing non-loopback Ollama host "${parsed.hostname}". Relay only allows local loopback Ollama endpoints.`,
    );
  }
  return parsed;
}

function normalizeBaseUrl(rawUrl: string | undefined): string {
  const url = assertLoopbackUrl(rawUrl || DEFAULT_OLLAMA_BASE_URL);
  return url.origin;
}

export async function probeOllama(options: {
  baseUrl?: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
} = {}): Promise<OllamaProbeResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 2500;
  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(options.baseUrl);
  } catch (err) {
    return {
      reachable: false,
      baseUrl: options.baseUrl ?? DEFAULT_OLLAMA_BASE_URL,
      models: [],
      hasPreferredModel: false,
      preferredModel: PREFERRED_OLLAMA_MODEL,
      status: "invalid_url",
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${baseUrl}/api/tags`, {
      method: "GET",
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        reachable: false,
        baseUrl,
        models: [],
        hasPreferredModel: false,
        preferredModel: PREFERRED_OLLAMA_MODEL,
        status: "server_unreachable",
        reason: `Ollama loopback returned HTTP ${res.status} at ${baseUrl}.`,
      };
    }
    const json = (await res.json()) as {
      models?: Array<{
        name?: unknown;
        size?: unknown;
        modified_at?: unknown;
        details?: { family?: unknown; parameter_size?: unknown };
      }>;
    };
    const models: OllamaModelInfo[] = Array.isArray(json.models)
      ? json.models
          .filter((m) => typeof m?.name === "string" && m.name.trim().length > 0)
          .map((m) => ({
            name: String(m.name),
            sizeBytes: typeof m.size === "number" ? m.size : null,
            modifiedAt:
              typeof m.modified_at === "string" ? m.modified_at : null,
            family:
              typeof m.details?.family === "string" ? m.details.family : null,
            parameterSize:
              typeof m.details?.parameter_size === "string"
                ? m.details.parameter_size
                : null,
          }))
      : [];

    const hasPreferredModel = models.some(
      (m) =>
        m.name === PREFERRED_OLLAMA_MODEL ||
        m.name.startsWith(`${PREFERRED_OLLAMA_MODEL}:`),
    );

    if (models.length === 0) {
      return {
        reachable: true,
        baseUrl,
        models: [],
        hasPreferredModel: false,
        preferredModel: PREFERRED_OLLAMA_MODEL,
        status: "model_missing",
        reason: `Ollama is running at ${baseUrl}, but no local models are installed yet (Relay does not auto-download models).`,
      };
    }

    return {
      reachable: true,
      baseUrl,
      models,
      hasPreferredModel,
      preferredModel: PREFERRED_OLLAMA_MODEL,
      status: hasPreferredModel ? "ready" : "model_missing",
      reason: hasPreferredModel
        ? `Ollama loopback ready at ${baseUrl} with ${PREFERRED_OLLAMA_MODEL} installed (${models.length} local model(s)). Zero external spend.`
        : `Ollama is running at ${baseUrl} with ${models.length} local model(s), but ${PREFERRED_OLLAMA_MODEL} was not found.`,
    };
  } catch (err) {
    const isAbort =
      err instanceof Error &&
      (err.name === "AbortError" || /abort/i.test(err.message));
    return {
      reachable: false,
      baseUrl,
      models: [],
      hasPreferredModel: false,
      preferredModel: PREFERRED_OLLAMA_MODEL,
      status: "server_unreachable",
      reason: isAbort
        ? `Timed out reaching local Ollama at ${baseUrl}. Start Ollama locally to use ${PREFERRED_OLLAMA_MODEL}.`
        : `Local Ollama server is not reachable at ${baseUrl}. Start Ollama locally to use ${PREFERRED_OLLAMA_MODEL}.`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface OllamaRunnerOptions {
  baseUrl?: string;
  fetchFn?: FetchLike;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  onPromptEvent?: (event: PromptEvent) => void;
  onDiagnostic?: (event: DiagnosticEvent) => void;
}

interface ActiveOllamaRun {
  controller: AbortController;
  reason: "cancelled" | "timeout" | null;
}

export class OllamaRunner {
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => Date;
  private readonly onPromptEvent?: (event: PromptEvent) => void;
  private readonly onDiagnostic?: (event: DiagnosticEvent) => void;
  private readonly active = new Map<string, ActiveOllamaRun>();
  private diagSeq = 0;

  constructor(options: OllamaRunnerOptions = {}) {
    this.baseUrl = options.baseUrl ?? DEFAULT_OLLAMA_BASE_URL;
    this.fetchFn = options.fetchFn ?? fetch;
    this.env = options.env ?? process.env;
    this.now = options.now ?? (() => new Date());
    this.onPromptEvent = options.onPromptEvent;
    this.onDiagnostic = options.onDiagnostic;
  }

  private redact(text: string): string {
    return redactSecrets(text, collectSensitiveEnvValues(this.env));
  }

  private emitDiag(
    level: DiagnosticEvent["level"],
    code: string,
    message: string,
  ) {
    this.diagSeq += 1;
    const now = this.now();
    this.onDiagnostic?.({
      id: `ollama-${now.getTime()}-${this.diagSeq}`,
      timestamp: now.toISOString(),
      level,
      source: "ollama",
      code,
      message: this.redact(message),
      target: "ollama",
    });
  }

  private emitPrompt(event: PromptEvent) {
    this.onPromptEvent?.({
      ...event,
      ...(event.text !== undefined ? { text: this.redact(event.text) } : {}),
      ...(event.message !== undefined
        ? { message: this.redact(event.message) }
        : {}),
    });
  }

  async runChat(params: OllamaRunParams): Promise<OllamaRunResult> {
    const startedDate = this.now();
    const startedAt = startedDate.toISOString();
    const timeoutMs = params.timeoutMs ?? 90_000;
    const sessionId = params.sessionId ?? null;

    const fail = (errorCode: string, message: string): OllamaRunResult => {
      const completedAt = this.now().toISOString();
      const safe = this.redact(message);
      this.emitDiag("warn", errorCode, safe);
      this.emitPrompt({
        requestId: params.requestId,
        timestamp: completedAt,
        type: "error",
        agent: "ollama",
        modelId: params.modelId,
        sessionId,
        code: errorCode,
        message: safe,
        durationMs: Math.max(0, this.now().getTime() - startedDate.getTime()),
        exitCode: null,
      });
      return {
        requestId: params.requestId,
        status: "error",
        agent: "ollama",
        modelId: params.modelId,
        sessionId,
        output: "",
        startedAt,
        completedAt,
        durationMs: Math.max(0, this.now().getTime() - startedDate.getTime()),
        exitCode: null,
        error: safe,
        errorCode,
        cost: 0,
        tokens: null,
        isolatedRun: true,
        toolsRestricted: true,
      };
    };

    let baseUrl: string;
    try {
      baseUrl = normalizeBaseUrl(params.baseUrl ?? this.baseUrl);
    } catch (err) {
      return fail(
        "invalid_ollama_url",
        err instanceof Error ? err.message : String(err),
      );
    }

    if (this.active.size > 0) {
      return fail(
        "run_in_progress",
        "Another Ollama chat request is already running. Wait or cancel first.",
      );
    }

    const controller = new AbortController();
    const activeEntry: ActiveOllamaRun = { controller, reason: null };
    this.active.set(params.requestId, activeEntry);

    const timer = setTimeout(() => {
      activeEntry.reason = "timeout";
      controller.abort();
    }, timeoutMs);

    this.emitDiag(
      "info",
      "ollama_chat_started",
      `Starting local loopback Ollama chat with ${params.modelId} at ${baseUrl}.`,
    );
    this.emitPrompt({
      requestId: params.requestId,
      timestamp: startedAt,
      type: "started",
      agent: "ollama",
      modelId: params.modelId,
      sessionId,
      message: `Streaming from local Ollama (${baseUrl})...`,
    });

    let output = "";
    let tokens: PromptTokens | null = null;
    try {
      const response = await this.fetchFn(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: params.modelId,
          messages: params.messages,
          // Keep the local 4B model's thinking phase from consuming the chat deadline.
          ...(params.modelId === PREFERRED_OLLAMA_MODEL ? { think: false } : {}),
          keep_alive: "10m",
          stream: true,
          options: { temperature: 0.2 },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const bodyText = this.redact(await response.text()).slice(0, 400);
        const code =
          response.status === 404 ? "ollama_model_missing" : "ollama_http_error";
        const msg =
          response.status === 404
            ? `Model "${params.modelId}" is not installed in local Ollama. Relay will not auto-download models.`
            : `Ollama HTTP ${response.status}: ${bodyText || response.statusText}`;
        return fail(code, msg);
      }

      if (!response.body) {
        return fail("ollama_empty_stream", "Ollama returned no response stream.");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          newlineIdx = buffer.indexOf("\n");
          if (!line) continue;

          let parsed: {
            message?: { content?: unknown };
            done?: unknown;
            error?: unknown;
            prompt_eval_count?: unknown;
            eval_count?: unknown;
          };
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }

          if (typeof parsed.error === "string" && parsed.error.trim()) {
            return fail("ollama_stream_error", parsed.error);
          }

          const delta =
            typeof parsed.message?.content === "string"
              ? parsed.message.content
              : "";
          if (delta) {
            output += delta;
            this.emitPrompt({
              requestId: params.requestId,
              timestamp: this.now().toISOString(),
              type: "delta",
              agent: "ollama",
              modelId: params.modelId,
              sessionId,
              text: delta,
            });
          }

          if (parsed.done === true) {
            const inputTok =
              typeof parsed.prompt_eval_count === "number"
                ? Math.max(0, Math.round(parsed.prompt_eval_count))
                : 0;
            const outputTok =
              typeof parsed.eval_count === "number"
                ? Math.max(0, Math.round(parsed.eval_count))
                : 0;
            tokens = { input: inputTok, output: outputTok, reasoning: 0 };
          }
        }
      }

      // Process any trailing line without newline.
      const trailing = buffer.trim();
      if (trailing) {
        try {
          const parsed = JSON.parse(trailing) as {
            message?: { content?: unknown };
            prompt_eval_count?: unknown;
            eval_count?: unknown;
            done?: unknown;
          };
          if (typeof parsed.message?.content === "string" && parsed.message.content) {
            output += parsed.message.content;
            this.emitPrompt({
              requestId: params.requestId,
              timestamp: this.now().toISOString(),
              type: "delta",
              agent: "ollama",
              modelId: params.modelId,
              sessionId,
              text: parsed.message.content,
            });
          }
          if (parsed.done === true && !tokens) {
            tokens = {
              input:
                typeof parsed.prompt_eval_count === "number"
                  ? Math.max(0, Math.round(parsed.prompt_eval_count))
                  : 0,
              output:
                typeof parsed.eval_count === "number"
                  ? Math.max(0, Math.round(parsed.eval_count))
                  : 0,
              reasoning: 0,
            };
          }
        } catch {
          // Ignore malformed trailing fragment.
        }
      }

      const safeOutput = this.redact(output);
      const completedAt = this.now().toISOString();
      const durationMs = Math.max(0, this.now().getTime() - startedDate.getTime());

      if (!safeOutput.trim()) {
        return fail(
          "empty_response",
          "Ollama finished cleanly but returned no text.",
        );
      }

      this.emitDiag(
        "info",
        "ollama_chat_completed",
        `Ollama local run completed in ${durationMs} ms using ${params.modelId}.`,
      );
      this.emitPrompt({
        requestId: params.requestId,
        timestamp: completedAt,
        type: "completed",
        agent: "ollama",
        modelId: params.modelId,
        sessionId,
        durationMs,
        exitCode: 0,
        cost: 0,
        tokens,
      });

      return {
        requestId: params.requestId,
        status: "completed",
        agent: "ollama",
        modelId: params.modelId,
        sessionId,
        output: safeOutput,
        startedAt,
        completedAt,
        durationMs,
        exitCode: 0,
        error: null,
        errorCode: null,
        cost: 0,
        tokens,
        isolatedRun: true,
        toolsRestricted: true,
      };
    } catch (err) {
      const completedAt = this.now().toISOString();
      const durationMs = Math.max(0, this.now().getTime() - startedDate.getTime());
      const safeOutput = this.redact(output);

      if (activeEntry.reason === "cancelled") {
        const msg = "Local Ollama run cancelled by user.";
        this.emitDiag("info", "ollama_chat_cancelled", msg);
        this.emitPrompt({
          requestId: params.requestId,
          timestamp: completedAt,
          type: "cancelled",
          agent: "ollama",
          modelId: params.modelId,
          sessionId,
          code: "cancelled",
          message: msg,
          durationMs,
          exitCode: null,
        });
        return {
          requestId: params.requestId,
          status: "cancelled",
          agent: "ollama",
          modelId: params.modelId,
          sessionId,
          output: safeOutput,
          startedAt,
          completedAt,
          durationMs,
          exitCode: null,
          error: msg,
          errorCode: "cancelled",
          cost: 0,
          tokens,
          isolatedRun: true,
          toolsRestricted: true,
        };
      }

      if (activeEntry.reason === "timeout") {
        const msg = `Local Ollama timed out after ${Math.round(timeoutMs / 1000)}s.`;
        this.emitDiag("warn", "ollama_chat_timeout", msg);
        this.emitPrompt({
          requestId: params.requestId,
          timestamp: completedAt,
          type: "timeout",
          agent: "ollama",
          modelId: params.modelId,
          sessionId,
          code: "timeout",
          message: msg,
          durationMs,
          exitCode: null,
        });
        return {
          requestId: params.requestId,
          status: "timeout",
          agent: "ollama",
          modelId: params.modelId,
          sessionId,
          output: safeOutput,
          startedAt,
          completedAt,
          durationMs,
          exitCode: null,
          error: msg,
          errorCode: "timeout",
          cost: 0,
          tokens,
          isolatedRun: true,
          toolsRestricted: true,
        };
      }

      const rawMessage =
        err instanceof Error ? err.message : "Failed connecting to local Ollama.";
      return fail(
        "ollama_unreachable",
        `Could not reach local Ollama at ${baseUrl}: ${rawMessage}. Start Ollama locally and verify ${params.modelId} is installed.`,
      );
    } finally {
      clearTimeout(timer);
      this.active.delete(params.requestId);
    }
  }

  cancel(requestId: string): boolean {
    const entry = this.active.get(requestId);
    if (!entry) return false;
    entry.reason = "cancelled";
    entry.controller.abort();
    return true;
  }

  cancelAll(): void {
    for (const entry of this.active.values()) {
      entry.reason = "cancelled";
      entry.controller.abort();
    }
  }
}
