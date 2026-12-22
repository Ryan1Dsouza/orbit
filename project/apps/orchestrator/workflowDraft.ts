import { z } from "zod";
import {
  getScopedKeyStatus,
  loadScopedApiKey,
  type ScopedKeyLoaderOptions,
} from "./envLoader.js";
import {
  assertLoopbackUrl,
  DEFAULT_OLLAMA_BASE_URL,
  PREFERRED_OLLAMA_MODEL,
  type FetchLike,
} from "./ollama.js";
import { redactSecrets } from "./redact.js";

export const ALLOWED_NODE_TYPES = [
  "trigger",
  "review",
  "handoff",
  "verify",
  "approval",
  "output",
] as const;

export const ALLOWED_PROVIDERS = [
  "opencode",
  "ollama",
  "relay-verifier",
  "human",
  "gemini-flash",
  "groq-gpt-oss",
] as const;

export const WorkflowNodeSchema = z.strictObject({
  id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
  type: z.enum(ALLOWED_NODE_TYPES),
  label: z.string().min(1).max(80),
  provider: z.enum(ALLOWED_PROVIDERS),
  priority: z.number().int().min(1).max(10).default(5),
  maxRetries: z.number().int().min(0).max(3).default(1),
  description: z.string().min(1).max(240),
  position: z.object({
    x: z.number().finite(),
    y: z.number().finite(),
  }),
});

export const WorkflowEdgeSchema = z.strictObject({
  id: z.string().min(1).max(64),
  source: z.string().min(1).max(64),
  target: z.string().min(1).max(64),
  label: z.string().max(60).optional(),
  kind: z.enum(["next", "failover", "correction"]).default("next"),
  maxIterations: z.number().int().min(1).max(3).optional(),
});

export const WorkflowGraphSchema = z.strictObject({
  id: z.string().min(1).max(64),
  title: z.string().min(1).max(120),
  description: z.string().min(1).max(300),
  maxCorrectionLoops: z.number().int().min(0).max(3).default(2),
  nodes: z.array(WorkflowNodeSchema).min(2).max(12),
  edges: z.array(WorkflowEdgeSchema).min(1).max(20),
});

export type WorkflowNode = z.infer<typeof WorkflowNodeSchema>;
export type WorkflowEdge = z.infer<typeof WorkflowEdgeSchema>;
export type WorkflowGraph = z.infer<typeof WorkflowGraphSchema>;

export const DRAFT_SYSTEM_PROMPT =
  "Output ONLY a valid JSON workflow graph with keys: id, title, description, maxCorrectionLoops (0..3), nodes ([{id, type: trigger|review|handoff|verify|approval|output, label, provider: opencode|ollama|relay-verifier|human|gemini-flash|groq-gpt-oss, priority: 1..10, maxRetries: 0..3, description, position: {x, y}}]), edges ([{id, source, target, kind: next|failover|correction, maxIterations?: 1..3}]). Never invent tools or OpenRouter.";

export function buildDefaultShippingDemoGraph(): WorkflowGraph {
  return {
    id: "shipping-policy-demo",
    title: "Shipping-policy review & verified failover",
    description:
      "Manual template: reviews integer-cents free-shipping logic, allows user-approved zero-spend failover to local Ollama, verifies independently without eval, and blocks deploy behind human approval.",
    maxCorrectionLoops: 2,
    nodes: [
      {
        id: "start",
        type: "trigger",
        label: "Shipping Fixture",
        provider: "human",
        priority: 1,
        maxRetries: 0,
        description: "Disposable integer-cents shipping helper fixture (no repo files).",
        position: { x: 40, y: 120 },
      },
      {
        id: "review-primary",
        type: "review",
        label: "Primary Review (OpenCode)",
        provider: "opencode",
        priority: 2,
        maxRetries: 1,
        description: "Explicitly free OpenCode route; may fail on quota or timeout.",
        position: { x: 260, y: 50 },
      },
      {
        id: "handoff-backup",
        type: "handoff",
        label: "Failover (Ollama Qwen)",
        provider: "ollama",
        priority: 3,
        maxRetries: 1,
        description: "User-approved zero-spend switch to local qwen3.5:4b with context preview.",
        position: { x: 260, y: 210 },
      },
      {
        id: "verify-tests",
        type: "verify",
        label: "Deterministic Verifier",
        provider: "relay-verifier",
        priority: 4,
        maxRetries: 0,
        description: "Trusted integer-cents fixtures (zero eval); catches false success claims.",
        position: { x: 520, y: 120 },
      },
      {
        id: "approval-gate",
        type: "approval",
        label: "Deploy Approval Gate",
        provider: "human",
        priority: 5,
        maxRetries: 0,
        description: "Blocks deploy/publish/destructive actions until explicit human approval.",
        position: { x: 760, y: 120 },
      },
      {
        id: "result",
        type: "output",
        label: "Verified Evidence",
        provider: "relay-verifier",
        priority: 6,
        maxRetries: 0,
        description: "Saves pass/fail evidence against revision hash in SQLite.",
        position: { x: 990, y: 120 },
      },
    ],
    edges: [
      { id: "e-start-review", source: "start", target: "review-primary", kind: "next" },
      { id: "e-review-handoff", source: "review-primary", target: "handoff-backup", label: "approved failover", kind: "failover" },
      { id: "e-review-verify", source: "review-primary", target: "verify-tests", kind: "next" },
      { id: "e-handoff-verify", source: "handoff-backup", target: "verify-tests", kind: "next" },
      { id: "e-verify-handoff", source: "verify-tests", target: "handoff-backup", label: "bounded fix (≤2)", kind: "correction", maxIterations: 2 },
      { id: "e-verify-gate", source: "verify-tests", target: "approval-gate", label: "tests pass", kind: "next" },
      { id: "e-gate-result", source: "approval-gate", target: "result", label: "evidence", kind: "next" },
    ],
  };
}

export interface DraftValidationResult {
  valid: boolean;
  graph: WorkflowGraph | null;
  errors: string[];
}

export function validateWorkflowDraft(raw: unknown): DraftValidationResult {
  const errors: string[] = [];
  const rawText = typeof raw === "string" ? raw : JSON.stringify(raw ?? {});
  if (/\bopenrouter\b/i.test(rawText)) {
    return {
      valid: false,
      graph: null,
      errors: ["OpenRouter is disallowed by project policy (DECISIONS.md #7)."],
    };
  }

  let parsedJson: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return {
        valid: false,
        graph: null,
        errors: ["Workflow draft is not valid JSON."],
      };
    }
  }

  const result = WorkflowGraphSchema.safeParse(parsedJson);
  if (!result.success) {
    for (const issue of result.error.issues) {
      errors.push(`${issue.path.join(".") || "root"}: ${issue.message}`);
    }
    return { valid: false, graph: null, errors };
  }

  const graph = result.data;
  const nodeIds = new Set<string>();
  for (const node of graph.nodes) {
    if (nodeIds.has(node.id)) {
      errors.push(`Duplicate node id: "${node.id}".`);
    }
    nodeIds.add(node.id);
  }

  for (const edge of graph.edges) {
    if (!nodeIds.has(edge.source)) {
      errors.push(`Edge "${edge.id}" references unknown source node "${edge.source}".`);
    }
    if (!nodeIds.has(edge.target)) {
      errors.push(`Edge "${edge.id}" references unknown target node "${edge.target}".`);
    }
    if (edge.kind === "correction" && (!edge.maxIterations || edge.maxIterations > 3)) {
      errors.push(
        `Correction loop edge "${edge.id}" must specify bounded maxIterations (1..3).`,
      );
    }
    if (edge.source === edge.target) {
      errors.push(`Self-loop edge "${edge.id}" on node "${edge.source}" is disallowed.`);
    }
  }

  // Reject unbounded cycles: build DAG using only non-correction edges.
  const adj = new Map<string, string[]>();
  for (const id of nodeIds) adj.set(id, []);
  for (const edge of graph.edges) {
    if (edge.kind !== "correction" && adj.has(edge.source)) {
      adj.get(edge.source)!.push(edge.target);
    }
  }
  const color = new Map<string, 0 | 1 | 2>();
  const hasCycle = (nodeId: string): boolean => {
    const state = color.get(nodeId) ?? 0;
    if (state === 1) return true;
    if (state === 2) return false;
    color.set(nodeId, 1);
    for (const next of adj.get(nodeId) ?? []) {
      if (hasCycle(next)) return true;
    }
    color.set(nodeId, 2);
    return false;
  };
  for (const id of nodeIds) {
    if (hasCycle(id)) {
      errors.push(
        `Unbounded cycle detected involving node "${id}". Only bounded correction edges (maxIterations <= 3) may cycle back.`,
      );
      break;
    }
  }

  if (errors.length > 0) {
    return { valid: false, graph: null, errors };
  }
  return { valid: true, graph, errors: [] };
}

export type DraftProviderId =
  | "template"
  | "ollama"
  | "gemini-flash"
  | "groq-gpt-oss";

export interface OptionalAdapterSpec {
  id: "gemini-flash" | "groq-gpt-oss";
  label: string;
  modelId: string;
  envKeyName: "GEMINI_API_KEY" | "GROQ_API_KEY";
  endpoint: string;
  configured: boolean;
  keySource: "stored" | "process_env" | "project_dotenv" | "missing";
  billingConfirmedZeroCost: false;
  note: string;
}

export const GEMINI_FLASH_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent";
export const GEMINI_FLASH_MODEL = "gemini-3.5-flash-lite";

export const GROQ_CHAT_ENDPOINT =
  "https://api.groq.com/openai/v1/chat/completions";
export const GROQ_MODEL = "openai/gpt-oss-120b";

/**
 * Returns adapter metadata and boolean key-presence ONLY (never exposes key contents, lengths, or prefixes).
 */
export function getCloudDraftAdapterSpecs(
  loaderOptions: ScopedKeyLoaderOptions = {},
): OptionalAdapterSpec[] {
  const geminiStatus = getScopedKeyStatus("GEMINI_API_KEY", loaderOptions);
  const groqStatus = getScopedKeyStatus("GROQ_API_KEY", loaderOptions);
  return [
    {
      id: "gemini-flash",
      label: "Gemini Flash",
      modelId: GEMINI_FLASH_MODEL,
      envKeyName: "GEMINI_API_KEY",
      endpoint: GEMINI_FLASH_ENDPOINT,
      configured: geminiStatus.configured,
      keySource: geminiStatus.source,
      billingConfirmedZeroCost: false,
      note: geminiStatus.configured
        ? "Key present for backend-only runtime loading (value never exposed). Confirm zero-cost/free-tier billing before invoking live."
        : "Backend-only adapter ready. Set GEMINI_API_KEY in project/.env or environment to enable.",
    },
    {
      id: "groq-gpt-oss",
      label: "Groq GPT-OSS 120B (fallback)",
      modelId: GROQ_MODEL,
      envKeyName: "GROQ_API_KEY",
      endpoint: GROQ_CHAT_ENDPOINT,
      configured: groqStatus.configured,
      keySource: groqStatus.source,
      billingConfirmedZeroCost: false,
      note: groqStatus.configured
        ? "Key present for backend-only runtime loading (value never exposed). Confirm zero-cost/free-tier billing before invoking live. No OpenRouter."
        : "Backend-only fallback adapter ready. Set GROQ_API_KEY in project/.env or environment to enable. No OpenRouter.",
    },
  ];
}

/** Static metadata kept for backwards compatibility with existing imports. */
export const OPTIONAL_CLOUD_DRAFT_ADAPTERS = [
  {
    id: "gemini-flash" as const,
    label: "Gemini Flash",
    modelId: GEMINI_FLASH_MODEL,
    envKeyName: "GEMINI_API_KEY" as const,
    endpoint: GEMINI_FLASH_ENDPOINT,
    configured: false as const,
    note: "Official Gemini REST adapter with backend-only scoped GEMINI_API_KEY loading. No OpenRouter.",
  },
  {
    id: "groq-gpt-oss" as const,
    label: "Groq GPT-OSS 120B (fallback)",
    modelId: GROQ_MODEL,
    envKeyName: "GROQ_API_KEY" as const,
    endpoint: GROQ_CHAT_ENDPOINT,
    configured: false as const,
    note: "Official Groq OpenAI-compatible adapter with backend-only scoped GROQ_API_KEY loading. No OpenRouter.",
  },
] as const;

export interface GenerateDraftResult {
  status: "ready" | "not_configured" | "invalid_draft" | "unreachable";
  provider: DraftProviderId;
  modelId?: string;
  graph: WorkflowGraph | null;
  errors: string[];
  message: string;
  rawPreview?: string;
}

function clampTimeout(ms: number | undefined, fallback: number): number {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return fallback;
  return Math.min(Math.max(Math.round(ms), 1_000), 60_000);
}

function stripJsonFences(text: string): string {
  const match = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return match?.[1] ? match[1].trim() : text.trim();
}

async function callGeminiFlashDraft(options: {
  prompt: string;
  apiKey: string;
  fetchFn: FetchLike;
  timeoutMs: number;
}): Promise<GenerateDraftResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const res = await options.fetchFn(GEMINI_FLASH_ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": options.apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: DRAFT_SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: options.prompt }] }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json",
          maxOutputTokens: 2048,
        },
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = redactSecrets(await res.text(), [options.apiKey]).slice(0, 300);
      return {
        status: "unreachable",
        provider: "gemini-flash",
        modelId: GEMINI_FLASH_MODEL,
        graph: null,
        errors: [`Gemini HTTP ${res.status}: ${errText || res.statusText}`],
        message:
          res.status === 429
            ? "Gemini Flash quota/rate limit reached (429). Use Manual template or local Ollama Qwen."
            : res.status === 401 || res.status === 403
              ? "Gemini Flash rejected authentication (401/403). Check GEMINI_API_KEY configuration."
              : `Gemini Flash request failed with HTTP ${res.status}.`,
      };
    }

    const payload = (await res.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: unknown }> };
      }>;
    };
    const rawText =
      payload.candidates?.[0]?.content?.parts
        ?.map((p) => (typeof p?.text === "string" ? p.text : ""))
        .join("") ?? "";
    const cleaned = stripJsonFences(rawText);
    const validated = validateWorkflowDraft(cleaned);
    if (!validated.valid || !validated.graph) {
      return {
        status: "invalid_draft",
        provider: "gemini-flash",
        modelId: GEMINI_FLASH_MODEL,
        graph: null,
        errors: validated.errors,
        message:
          "Gemini Flash draft failed Zod/safety validation and was rejected before preview.",
        rawPreview: redactSecrets(cleaned, [options.apiKey]).slice(0, 400),
      };
    }
    return {
      status: "ready",
      provider: "gemini-flash",
      modelId: GEMINI_FLASH_MODEL,
      graph: validated.graph,
      errors: [],
      message: `Gemini Flash (${GEMINI_FLASH_MODEL}) produced a validated workflow draft. Review before applying.`,
    };
  } catch (err) {
    const isAbort =
      err instanceof Error &&
      (err.name === "AbortError" || /abort/i.test(err.message));
    const safeMsg = redactSecrets(
      err instanceof Error ? err.message : String(err),
      [options.apiKey],
    );
    return {
      status: "unreachable",
      provider: "gemini-flash",
      modelId: GEMINI_FLASH_MODEL,
      graph: null,
      errors: [isAbort ? `Timed out after ${Math.round(options.timeoutMs / 1000)}s.` : safeMsg],
      message: isAbort
        ? "Gemini Flash draft request timed out. Falling back to Manual template works offline."
        : "Gemini Flash endpoint could not be reached.",
    };
  } finally {
    clearTimeout(timer);
  }
}

async function callGroqDraft(options: {
  prompt: string;
  apiKey: string;
  fetchFn: FetchLike;
  timeoutMs: number;
}): Promise<GenerateDraftResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const res = await options.fetchFn(GROQ_CHAT_ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${options.apiKey}`,
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        temperature: 0.1,
        response_format: { type: "json_object" },
        max_tokens: 2048,
        messages: [
          { role: "system", content: DRAFT_SYSTEM_PROMPT },
          { role: "user", content: options.prompt },
        ],
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = redactSecrets(await res.text(), [options.apiKey]).slice(0, 300);
      return {
        status: "unreachable",
        provider: "groq-gpt-oss",
        modelId: GROQ_MODEL,
        graph: null,
        errors: [`Groq HTTP ${res.status}: ${errText || res.statusText}`],
        message:
          res.status === 429
            ? "Groq GPT-OSS 120B quota/rate limit reached (429). Use Manual template or local Ollama Qwen."
            : res.status === 401
              ? "Groq rejected authentication (HTTP 401). Check GROQ_API_KEY configuration."
              : res.status === 403
                ? "Groq denied access/network (HTTP 403 — check VPN/network/policy; distinct from 401 key error)."
                : `Groq request failed with HTTP ${res.status}.`,
      };
    }

    const payload = (await res.json()) as {
      choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown; reasoning?: unknown } }>;
    };
    const choice = payload.choices?.[0];
    const rawText = typeof choice?.message?.content === "string" ? choice.message.content : "";
    if (!rawText.trim() && choice?.finish_reason === "length") {
      return {
        status: "unreachable",
        provider: "groq-gpt-oss",
        modelId: GROQ_MODEL,
        graph: null,
        errors: ["Groq hit token limit during reasoning before emitting final JSON content."],
        message: "Groq returned empty content (finish_reason=length while reasoning). Retry with a shorter prompt or switch to local Ollama Qwen.",
      };
    }
    const cleaned = stripJsonFences(rawText);
    const validated = validateWorkflowDraft(cleaned);
    if (!validated.valid || !validated.graph) {
      return {
        status: "invalid_draft",
        provider: "groq-gpt-oss",
        modelId: GROQ_MODEL,
        graph: null,
        errors: validated.errors,
        message:
          "Groq GPT-OSS 120B draft failed Zod/safety validation and was rejected before preview.",
        rawPreview: redactSecrets(cleaned, [options.apiKey]).slice(0, 400),
      };
    }
    return {
      status: "ready",
      provider: "groq-gpt-oss",
      modelId: GROQ_MODEL,
      graph: validated.graph,
      errors: [],
      message: `Groq (${GROQ_MODEL}) produced a validated workflow draft. Review before applying.`,
    };
  } catch (err) {
    const isAbort =
      err instanceof Error &&
      (err.name === "AbortError" || /abort/i.test(err.message));
    const safeMsg = redactSecrets(
      err instanceof Error ? err.message : String(err),
      [options.apiKey],
    );
    return {
      status: "unreachable",
      provider: "groq-gpt-oss",
      modelId: GROQ_MODEL,
      graph: null,
      errors: [isAbort ? `Timed out after ${Math.round(options.timeoutMs / 1000)}s.` : safeMsg],
      message: isAbort
        ? "Groq draft request timed out. Falling back to Manual template works offline."
        : "Groq endpoint could not be reached.",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function generateWorkflowDraft(options: {
  prompt: string;
  provider: DraftProviderId;
  ollamaBaseUrl?: string;
  ollamaModel?: string;
  fetchFn?: FetchLike;
  timeoutMs?: number;
  loaderOptions?: ScopedKeyLoaderOptions;
}): Promise<GenerateDraftResult> {
  const cleanPrompt = redactSecrets(options.prompt.trim());
  if (!cleanPrompt) {
    return {
      status: "invalid_draft",
      provider: options.provider,
      graph: null,
      errors: ["Enter a short workflow description first."],
      message: "Draft prompt cannot be empty.",
    };
  }

  if (options.provider === "template") {
    const graph = buildDefaultShippingDemoGraph();
    if (/\b(?:(?:no|without|disable)\s+(?:automatic\s+)?failover|single[ -](?:provider|agent|route))\b/i.test(cleanPrompt)) {
      graph.title = "Shipping review without failover";
      graph.description = "Pause on primary failure without sending context to a backup.";
      graph.nodes = graph.nodes.filter(n => n.type !== "handoff");
      graph.edges = graph.edges.filter(e => e.source !== "handoff-backup" && e.target !== "handoff-backup");
      graph.maxCorrectionLoops = 0;
    }
    return {
      status: "ready",
      provider: "template",
      modelId: "manual-template",
      graph,
      errors: [],
      message:
        "Generated validated manual shipping-policy workflow template (keyless, offline).",
    };
  }

  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = clampTimeout(options.timeoutMs, 20_000);

  if (options.provider === "gemini-flash") {
    const apiKey = loadScopedApiKey("GEMINI_API_KEY", options.loaderOptions);
    if (!apiKey) {
      return {
        status: "not_configured",
        provider: "gemini-flash",
        modelId: GEMINI_FLASH_MODEL,
        graph: null,
        errors: [],
        message:
          "GEMINI_API_KEY is not configured in environment or project/.env. Use Manual template or local Ollama qwen3.5:4b instead.",
      };
    }
    return callGeminiFlashDraft({
      prompt: cleanPrompt,
      apiKey,
      fetchFn,
      timeoutMs,
    });
  }

  if (options.provider === "groq-gpt-oss") {
    const apiKey = loadScopedApiKey("GROQ_API_KEY", options.loaderOptions);
    if (!apiKey) {
      return {
        status: "not_configured",
        provider: "groq-gpt-oss",
        modelId: GROQ_MODEL,
        graph: null,
        errors: [],
        message:
          "GROQ_API_KEY is not configured in environment or project/.env. Use Manual template or local Ollama qwen3.5:4b instead.",
      };
    }
    return callGroqDraft({
      prompt: cleanPrompt,
      apiKey,
      fetchFn,
      timeoutMs,
    });
  }

  // Keyless local Ollama Qwen draft generation (strict loopback only).
  let baseUrl: string;
  try {
    baseUrl = assertLoopbackUrl(options.ollamaBaseUrl ?? DEFAULT_OLLAMA_BASE_URL).origin;
  } catch (err) {
    return {
      status: "unreachable",
      provider: "ollama",
      graph: null,
      errors: [err instanceof Error ? err.message : String(err)],
      message: "Refused non-loopback Ollama URL.",
    };
  }

  const model = options.ollamaModel ?? PREFERRED_OLLAMA_MODEL;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), clampTimeout(options.timeoutMs, 45_000));
  try {
    const res = await fetchFn(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        stream: false,
          ...(model === PREFERRED_OLLAMA_MODEL ? { think: false } : {}),
        format: "json",
        messages: [
          { role: "system", content: DRAFT_SYSTEM_PROMPT },
          { role: "user", content: cleanPrompt },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        status: "unreachable",
        provider: "ollama",
        modelId: model,
        graph: null,
        errors: [`Ollama returned HTTP ${res.status}.`],
        message: "Local Ollama could not generate a draft. Falling back to Manual template works offline.",
      };
    }
    const payload = (await res.json()) as { message?: { content?: unknown } };
    const content =
      typeof payload.message?.content === "string"
        ? payload.message.content
        : "";
    const validated = validateWorkflowDraft(stripJsonFences(content));
    if (!validated.valid || !validated.graph) {
      return {
        status: "invalid_draft",
        provider: "ollama",
        modelId: model,
        graph: null,
        errors: validated.errors,
        message:
          "Local Qwen draft failed Zod/safety validation and was rejected before preview.",
        rawPreview: redactSecrets(content).slice(0, 400),
      };
    }
    return {
      status: "ready",
      provider: "ollama",
      modelId: model,
      graph: validated.graph,
      errors: [],
      message: `Local Ollama (${model}) produced a validated workflow draft. Review before applying.`,
    };
  } catch (err) {
    return {
      status: "unreachable",
      provider: "ollama",
      modelId: model,
      graph: null,
      errors: [redactSecrets(err instanceof Error ? err.message : String(err))],
      message: `Local Ollama is not reachable at ${baseUrl}. Use the keyless Manual template instead.`,
    };
  } finally {
    clearTimeout(timer);
  }
}
