import { z } from "zod";

export const PROTOCOL_VERSION = 1 as const;

export const FixedAgentIdSchema = z.enum([
  "opencode",
  "codex",
  "agy",
  "ollama",
  "claude-cli",
]);
export type FixedAgentId = z.infer<typeof FixedAgentIdSchema>;

export const CompanionAppIdSchema = z.enum([
  "claude-desktop",
  "antigravity-ide",
]);
export type CompanionAppId = z.infer<typeof CompanionAppIdSchema>;

export const ResolvedViaSchema = z.enum(["exe", "cmd", "bat", "com", "ps1", "posix"]);
export type ResolvedVia = z.infer<typeof ResolvedViaSchema>;

export const DiagnosticLevelSchema = z.enum(["info", "warn", "error"]);
export type DiagnosticLevel = z.infer<typeof DiagnosticLevelSchema>;

export const DiagnosticSourceSchema = z.enum([
  "host",
  "worker",
  "discovery",
  "opencode",
  "ollama",
  "store",
  "workflow",
  "verifier",
  "draft",
]);
export type DiagnosticSource = z.infer<typeof DiagnosticSourceSchema>;

export const DiagnosticEventSchema = z.object({
  id: z.string().min(1),
  timestamp: z.string().min(1),
  level: DiagnosticLevelSchema,
  source: DiagnosticSourceSchema,
  code: z.string().min(1),
  message: z.string().min(1),
  target: z.string().optional(),
});
export type DiagnosticEvent = z.infer<typeof DiagnosticEventSchema>;

export const CompanionAppRecordSchema = z.object({
  id: CompanionAppIdSchema,
  label: z.string().min(1),
  relatedCliId: FixedAgentIdSchema,
  installed: z.boolean(),
  path: z.string().nullable(),
  detectionMethod: z.enum(["known_install_path", "windows_apps"]),
  note: z.string().min(1),
});
export type CompanionAppRecord = z.infer<typeof CompanionAppRecordSchema>;

export const VersionCheckSchema = z.object({
  status: z.literal("not_run"),
  note: z.string().min(1),
});

export const AgentDiscoveryRecordSchema = z.object({
  id: FixedAgentIdSchema,
  label: z.string().min(1),
  lookupNames: z.array(z.string().min(1)).min(1),
  cliStatus: z.enum(["detected", "missing"]),
  executablePath: z.string().nullable(),
  resolvedVia: ResolvedViaSchema.nullable(),
  authStatus: z.literal("unverified"),
  availabilityStatus: z.literal("unverified"),
  versionCheck: VersionCheckSchema,
  companionAppId: CompanionAppIdSchema.nullable(),
  summary: z.string().min(1),
});
export type AgentDiscoveryRecord = z.infer<typeof AgentDiscoveryRecordSchema>;

export const DiscoverySnapshotSchema = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  scannedAt: z.string().min(1),
  platform: z.string().min(1),
  workerPid: z.number().int().positive(),
  nodeVersion: z.string().min(1),
  policy: z.object({
    pathLookupOnly: z.literal(true),
    executesProbedClis: z.literal(false),
    readsSecrets: z.literal(false),
    fixedAllowlistOnly: z.literal(true),
  }),
  agents: z.array(AgentDiscoveryRecordSchema),
  companionApps: z.array(CompanionAppRecordSchema),
  diagnostics: z.array(DiagnosticEventSchema),
});
export type DiscoverySnapshot = z.infer<typeof DiscoverySnapshotSchema>;

export const PingResultSchema = z.object({
  status: z.literal("ready"),
  protocolVersion: z.literal(PROTOCOL_VERSION),
  pid: z.number().int().positive(),
  nodeVersion: z.string().min(1),
  platform: z.string().min(1),
});
export type PingResult = z.infer<typeof PingResultSchema>;

export const ShutdownResultSchema = z.object({
  ok: z.literal(true),
});
export type ShutdownResult = z.infer<typeof ShutdownResultSchema>;

// ---- Stage 2: Provider probe & streamed OpenCode prompt contracts ----

export const MAX_PROMPT_LENGTH = 16_000;
export const DEFAULT_PROMPT_TIMEOUT_MS = 60_000;
export const MIN_PROMPT_TIMEOUT_MS = 1_000;
export const MAX_PROMPT_TIMEOUT_MS = 180_000;

export const OpenCodeModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  provider: z.literal("opencode"),
  explicitlyFree: z.literal(true),
  status: z.string().min(1),
  contextLimit: z.number().int().positive().nullable(),
  outputLimit: z.number().int().positive().nullable(),
});
export type OpenCodeModel = z.infer<typeof OpenCodeModelSchema>;

export const ProviderRouteIdSchema = z.enum([
  "opencode",
  "codex",
  "claude-cli",
  "claude-desktop",
  "ollama",
  "agy",
]);
export type ProviderRouteId = z.infer<typeof ProviderRouteIdSchema>;

export const ProviderProbeRecordSchema = z.object({
  id: ProviderRouteIdSchema,
  label: z.string().min(1),
  kind: z.enum(["cli", "desktop", "loopback"]),
  detected: z.boolean(),
  selectable: z.boolean(),
  status: z.enum(["ready", "unavailable", "error"]),
  version: z.string().nullable(),
  executablePath: z.string().nullable(),
  directExecutablePath: z.string().nullable(),
  models: z.array(OpenCodeModelSchema),
  ollamaModels: z.array(z.string()).optional(),
  excludedNonFreeCount: z.number().int().nonnegative(),
  reason: z.string().min(1),
  // Stage 2.5 refined status taxonomy:
  discoveryStatus: z.enum(["detected", "missing"]).optional(),
  authStatus: z.enum(["unverified", "not_required_local", "not_configured"]).optional(),
  liveStatus: z
    .enum([
      "unverified",
      "reachable_loopback",
      "responded",
      "unreachable",
      "previously_timed_out",
    ])
    .optional(),
  quotaStatus: z
    .enum(["unverified", "previously_exhausted", "not_applicable"])
    .optional(),
  timeoutStatus: z.enum(["none", "previously_timed_out"]).optional(),
  handoffMode: z
    .enum(["direct_cli", "loopback_http", "assisted_mcp_later", "none"])
    .optional(),
});
export type ProviderProbeRecord = z.infer<typeof ProviderProbeRecordSchema>;

export const ProbeProvidersResultSchema = z.object({
  probedAt: z.string().min(1),
  providers: z.array(ProviderProbeRecordSchema),
  diagnostics: z.array(DiagnosticEventSchema),
});
export type ProbeProvidersResult = z.infer<typeof ProbeProvidersResultSchema>;

export const SafeSessionIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/, "Invalid session identifier format.");

export const SafeRequestIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9._-]+$/, "Invalid request identifier format.");

export const RunPromptAgentSchema = z.enum(["opencode", "ollama"]);
export type RunPromptAgent = z.infer<typeof RunPromptAgentSchema>;

export const RunPromptParamsSchema = z.strictObject({
  requestId: SafeRequestIdSchema,
  agent: RunPromptAgentSchema,
  modelId: z.string().min(1).max(160),
  prompt: z.string().trim().min(1).max(MAX_PROMPT_LENGTH),
  sessionId: SafeSessionIdSchema.nullable().optional(),
  timeoutMs: z
    .number()
    .int()
    .min(MIN_PROMPT_TIMEOUT_MS)
    .max(MAX_PROMPT_TIMEOUT_MS)
    .optional(),
});
export type RunPromptParams = z.infer<typeof RunPromptParamsSchema>;

export const CancelPromptParamsSchema = z.strictObject({
  requestId: SafeRequestIdSchema,
});
export type CancelPromptParams = z.infer<typeof CancelPromptParamsSchema>;

export const PromptTokensSchema = z.object({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  reasoning: z.number().int().nonnegative(),
});
export type PromptTokens = z.infer<typeof PromptTokensSchema>;

export const PromptEventSchema = z.object({
  requestId: SafeRequestIdSchema,
  timestamp: z.string().min(1),
  type: z.enum([
    "started",
    "session",
    "delta",
    "status",
    "tool_blocked",
    "error",
    "completed",
    "cancelled",
    "timeout",
  ]),
  agent: z.enum(["opencode", "ollama", "codex", "claude-code"]),
  modelId: z.string().optional(),
  sessionId: z.string().nullable().optional(),
  text: z.string().optional(),
  message: z.string().optional(),
  code: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  exitCode: z.number().int().nullable().optional(),
  cost: z.number().nonnegative().nullable().optional(),
  tokens: PromptTokensSchema.nullable().optional(),
});
export type PromptEvent = z.infer<typeof PromptEventSchema>;

export const RunPromptResultSchema = z.object({
  requestId: SafeRequestIdSchema,
  status: z.enum(["completed", "cancelled", "timeout", "error"]),
  agent: RunPromptAgentSchema,
  modelId: z.string().min(1),
  sessionId: z.string().nullable(),
  output: z.string(),
  startedAt: z.string().min(1),
  completedAt: z.string().min(1),
  durationMs: z.number().int().nonnegative(),
  exitCode: z.number().int().nullable(),
  error: z.string().nullable(),
  errorCode: z.string().nullable(),
  cost: z.number().nonnegative().nullable(),
  tokens: PromptTokensSchema.nullable(),
  isolatedRun: z.literal(true),
  toolsRestricted: z.literal(true),
});
export type RunPromptResult = z.infer<typeof RunPromptResultSchema>;

export const CancelPromptResultSchema = z.object({
  requestId: SafeRequestIdSchema,
  cancelled: z.boolean(),
});
export type CancelPromptResult = z.infer<typeof CancelPromptResultSchema>;

// ---- JSON-RPC 2.0 envelope ----

export const JsonRpcIdSchema = z.union([z.string(), z.number().int()]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema,
  method: z.string().min(1),
  params: z.unknown().optional(),
});
export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

export const EmptyParamsSchema = z.strictObject({});

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

export interface JsonRpcDiagnosticNotification {
  jsonrpc: "2.0";
  method: "diagnostic";
  params: DiagnosticEvent;
}

export interface JsonRpcPromptEventNotification {
  jsonrpc: "2.0";
  method: "prompt_event";
  params: PromptEvent;
}

export type JsonRpcNotification =
  | JsonRpcDiagnosticNotification
  | JsonRpcPromptEventNotification;

export const JSON_RPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;
