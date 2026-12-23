export type FixedAgentId =
  | "opencode"
  | "codex"
  | "agy"
  | "ollama"
  | "claude-cli";

export type CompanionAppId = "claude-desktop" | "antigravity-ide";
export type DiagnosticLevel = "info" | "warn" | "error";
export type DiagnosticSource =
  | "host"
  | "worker"
  | "discovery"
  | "opencode"
  | "ollama"
  | "store"
  | "workflow"
  | "verifier"
  | "draft";

export interface DiagnosticEvent {
  id: string;
  timestamp: string;
  level: DiagnosticLevel;
  source: DiagnosticSource;
  code: string;
  message: string;
  target?: string;
}

export interface CompanionAppRecord {
  id: CompanionAppId;
  label: string;
  relatedCliId: FixedAgentId;
  installed: boolean;
  path: string | null;
  detectionMethod: "known_install_path" | "windows_apps";
  note: string;
}

export interface AgentDiscoveryRecord {
  id: FixedAgentId;
  label: string;
  lookupNames: string[];
  cliStatus: "detected" | "missing";
  executablePath: string | null;
  resolvedVia: "exe" | "cmd" | "bat" | "com" | "posix" | null;
  authStatus: "unverified";
  availabilityStatus: "unverified";
  versionCheck: { status: "not_run"; note: string };
  companionAppId: CompanionAppId | null;
  summary: string;
}

export interface DiscoverySnapshot {
  protocolVersion: 1;
  scannedAt: string;
  platform: string;
  workerPid: number;
  nodeVersion: string;
  agents: AgentDiscoveryRecord[];
  companionApps: CompanionAppRecord[];
  diagnostics: DiagnosticEvent[];
}

export interface WorkerStatusResponse {
  state: string;
  pid: number | null;
  nodeVersion: string | null;
  protocolVersion: number | null;
  workerScriptPath: string;
  workerScriptExists: boolean;
  lastError: string | null;
  diagnostics: DiagnosticEvent[];
}

export interface DiscoveryResponse {
  worker: WorkerStatusResponse;
  snapshot: DiscoverySnapshot | null;
  error: string | null;
  diagnostics: DiagnosticEvent[];
}

export interface OpenCodeModel {
  id: string;
  name: string;
  provider: "opencode";
  explicitlyFree: true;
  status: string;
  contextLimit: number | null;
  outputLimit: number | null;
}

export interface ProviderProbeRecord {
  id: "opencode" | "codex" | "claude-cli" | "claude-desktop" | "ollama" | "agy";
  label: string;
  kind: "cli" | "desktop" | "loopback";
  detected: boolean;
  selectable: boolean;
  status: "ready" | "unavailable" | "error";
  version: string | null;
  executablePath: string | null;
  directExecutablePath: string | null;
  models: OpenCodeModel[];
  ollamaModels?: string[];
  excludedNonFreeCount: number;
  reason: string;
  discoveryStatus?: string;
  authStatus?: string;
  liveStatus?: string;
  quotaStatus?: string;
}

export interface OptionalCloudAdapterSpec {
  id: "gemini-flash" | "groq-gpt-oss";
  label: string;
  modelId: string;
  envKeyName: string;
  endpoint: string;
  configured: boolean;
  keySource?: "process_env" | "project_dotenv" | "missing";
  note: string;
}

export interface ProbeProvidersResult {
  probedAt: string;
  providers: ProviderProbeRecord[];
  diagnostics: DiagnosticEvent[];
  optionalCloudAdapters?: OptionalCloudAdapterSpec[];
}

// ---- Dynamic IDE detection ----

export interface DetectedIde {
  id: "antigravity-ide" | "vscode" | "cursor" | "windsurf" | "zed" | "jetbrains";
  label: string;
  running: boolean;
  installed: boolean;
  installPath: string | null;
  matchedProcess: string | null;
  connectionMode: "assisted_handoff" | "mcp_ready_experiment" | "manual_workspace";
  note: string;
}

export interface IdeScanResult {
  scannedAt: string;
  platform: string;
  runningCount: number;
  installedCount: number;
  ides: DetectedIde[];
}

// ---- Employee Team Orchestrator ----

export type TeamProviderId = "groq" | "gemini" | "ollama" | "opencode" | "codex" | "claude-code" | "custom-openai";
export type TeamRoleId = "manager" | "builder" | "reviewer" | "tester";

export interface RoleModelTarget {
  provider: TeamProviderId;
  modelId: string;
}

export interface RoleAssignment {
  primary: RoleModelTarget;
  fallbacks: RoleModelTarget[];
  pinned?: boolean;
}

export interface CustomOpenAiConfig {
  baseUrl: string;
  modelId: string;
  label: string;
}

export interface TeamConfig {
  manager: RoleAssignment;
  builder: RoleAssignment;
  reviewer: RoleAssignment;
  maxRounds: number;
  customEndpoint?: CustomOpenAiConfig | null;
}

export interface TeamMessage {
  id: string;
  runId: string;
  round: number;
  role: TeamRoleId;
  provider: string;
  modelId: string;
  status:
  | "completed"
  | "failed"
  | "failover"
  | "blocked"
  | "approved"
  | "changes_requested";
  content: string;
  failoverFrom?: string;
  simulated?: boolean;
  durationMs: number;
  timestamp: string;
}

export interface TeamEvent {
  runId: string;
  type:
  | "run_started"
  | "role_started"
  | "role_failover"
  | "role_message"
  | "verify_result"
  | "run_finished";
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

export interface VerificationCaseResult {
  id: string;
  label: string;
  totalCents: number;
  discountCents: number;
  expected: boolean;
  actual: boolean | null;
  passed: boolean;
  error?: string;
}

export interface VerificationResult {
  passed: boolean;
  candidateHash: string;
  extractedExpression: string | null;
  cases: VerificationCaseResult[];
  falseSuccessClaimDetected: boolean;
  claimAnalysis: string;
  summary: string;
  executedArbitraryCode: false;
}

export interface ApprovalCheckResult {
  allowed: boolean;
  gate: "allowed_read_only" | "human_approval_required";
  matchedAction: string | null;
  reason: string;
}

export interface StoredProject {
  rootPath: string;
  name: string;
  lastOpenedAt: string;
}

export interface WorkspaceScanFile {
  relPath: string;
  size: number;
  sha256: string;
  preview: string;
  truncated: boolean;
}

export interface WorkspaceScanResult {
  rootDir: string;
  scannedAt: string;
  fileCount: number;
  excludedCount: number;
  excludedSecretsCount: number;
  totalBytes: number;
  files: WorkspaceScanFile[];
}

export interface PatchFileEdit {
  relPath: string;
  expectedSha256: string | null;
  newContent: string;
}

export interface PatchPreviewResult {
  patchId: string;
  rootDir: string;
  createdAt: string;
  staleCount: number;
  totalAdded: number;
  totalRemoved: number;
  approvalRequired: boolean;
  gateReason: string;
  files: Array<{
    relPath: string;
    existed: boolean;
    currentSha256: string | null;
    expectedSha256: string | null;
    stale: boolean;
    addedLines: number;
    removedLines: number;
    diffText: string;
    secretWarning: boolean;
  }>;
}

export interface RollbackSnapshot {
  rollbackId: string;
  rootDir: string;
  createdAt: string;
  entries: Array<{
    relPath: string;
    existed: boolean;
    previousContent: string | null;
    appliedSha256: string;
  }>;
}

export interface ProjectTestResult {
  commandId: "node-test" | "vitest" | "node-script";
  executed: true;
  commandLabel: string;
  exitCode: number | null;
  timedOut: boolean;
  passed: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  revisionHash: string;
}

export interface ApplyAndRepairResult {
  status:
  | "passed"
  | "failed"
  | "awaiting_patch_approval"
  | "interrupted_recoverable"
  | "paused_approval_required"
  | "paused_stale"
  | "rolled_back_error";
  repairRounds: number;
  appliedFiles: string[];
  rollbackSnapshots: RollbackSnapshot[];
  testResults: ProjectTestResult[];
  repairNotes: string[];
  autoRecoveryAttempted?: boolean;
  autoRecoveryStatus?: string | null;
  patchPreview?: PatchPreviewResult | null;
  proposedEdits?: PatchFileEdit[] | null;
  recoveryLabel?: string;
  replacementProvider?: string | null;
  replacementModelId?: string | null;
  summary: string;
}

export interface IdeAgentModelOption {
  id: string;
  label: string;
  provider: string;
  modelId: string;
  dispatchMode: "direct_automated" | "client_initiated_mcp" | "assisted_handoff" | "unavailable";
  accountVerified: boolean;
  selectableForAutoRun: boolean;
  availabilityReason: string;
}

export interface IdeAgentProfile {
  ideId: string;
  ideLabel: string;
  running: boolean;
  installed: boolean;
  detectionDoesNotEqualModelAccess: true;
  agents: IdeAgentModelOption[];
  setupNote: string;
}

export interface ClaudeDesktopMcpStatus {
  installed: boolean;
  configured?: boolean;
  connected?: boolean;
  reviewCompleted?: boolean;
  genericMcpConnected?: boolean;
  genericReviewCount?: number;
  claudeReviewCount?: number;
  appPath: string | null;
  requiresClaudeCode: false;
  dispatchKind: "client_initiated_mcp";
  globalConfigModified: false;
  protocolVersion: string;
  serverScript: string;
  connectedRecently: boolean;
  lastSeenAt: string | null;
  lastClientName: string | null;
  lastToolName: string | null;
  recentEventCount: number;
  tools: Array<{ name: string; description: string }>;
  configSnippetJson: string;
  configPreview?: {
    installKind: "msix" | "standard" | "not_found";
    configPath: string | null;
    configExists: boolean;
    configuredInFile: boolean;
    nodeExecutable: string;
    serverScript: string;
    dbPath: string;
    mergedConfigPreviewJson: string;
    backupAndRollbackSteps: string[];
  };
  setupSteps: string[];
}

export interface StoredReviewShare {
  id: string;
  taskId: string;
  workflowId: string;
  projectRoot: string;
  title: string;
  revisionHash: string;
  diffText: string;
  contextSummary: string;
  status: "pending" | "reviewed" | "revoked" | "stale";
  createdAt: string;
  revokedAt: string | null;
}

/** One round of reviews that Claude does from a single message. */
export interface StoredReviewSession {
  id: string;
  workflows: string[];
  shareId: string;
  pending: boolean;
  delivered: boolean;
  reviews: number;
  waiting: boolean;
  ended: "approved" | "limit" | "quiet" | "stopped" | "replaced" | null;
}

export interface StoredReviewFinding {
  id: string;
  shareId: string;
  taskId: string;
  workflowId: string;
  revisionHash: string;
  reviewerClient: string;
  isClaudeClient: boolean;
  verdict: "approved" | "changes_requested" | "needs_discussion";
  summary: string;
  findings: Array<{ severity: "high" | "medium" | "low" | "info"; file?: string; line?: number; message: string }>;
  countedAsExecution: false;
  createdAt: string;
}

export interface StoredProjectMemory {
  id: string;
  projectRoot: string;
  projectKey: string;
  topicKey: string;
  kind: "decision" | "convention" | "constraint" | "outcome";
  content: string;
  status: "approved" | "rejected" | "stale" | "conflicting" | "forgotten";
  sourceRunId: string | null;
  sourceTaskId: string | null;
  sourceRevision: string | null;
  provenance: string;
  tags: string[];
  supersedesId: string | null;
  createdAt: string;
  updatedAt: string;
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

export interface ValidatedPlan {
  goalSummary: string;
  subtasks: Array<{
    id: string;
    title: string;
    role: "manager" | "builder" | "reviewer";
    dependsOn: string[];
    allowedCandidateIds: string[];
    acceptanceCheck: string;
    requiresWriter: boolean;
  }>;
  topoOrder: string[];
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
  attributionLabel?: string;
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
  supervisorNote?: string;
  plan?: ValidatedPlan | null;
  planSource?: "brain" | "host_fallback";
  planValidationError?: string | null;
  subtaskResults?: SubtaskExecutionRecord[];
  memoryUsed?: StoredProjectMemory[];
  memoryExcludedConflicts?: Array<{ topicKey: string; entryIds: string[]; reason: string }>;
  sameModelRoles?: boolean;
  pausedReason?: string | null;
  failoverCount: number;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  summary: string;
  teamConfig: TeamConfig;
}

export interface StoredHistoryRun {
  id: string;
  title: string;
  revisionHash: string;
  status: string;
  graphJson?: string;
  activeNodeId: string | null;
  createdAt: string;
  updatedAt: string;
  checkpoints: Array<{
    id: string;
    stepIndex: number;
    nodeId: string;
    stateJson: string;
    createdAt: string;
  }>;
  actions: Array<{
    id: string;
    actionType: string;
    provider: string;
    modelId: string;
    status: string;
    detail: string;
  }>;
  evidence: Array<{
    id: string;
    passed: boolean;
    stale: boolean;
    summary: string;
  }>;
}

// ---- Graph / Connectors (preserved for Flow toggle & Diagnostics drawer) ----

export interface WorkflowNodeDef {
  id: string;
  type: "trigger" | "review" | "handoff" | "verify" | "approval" | "output";
  label: string;
  provider:
  | "opencode"
  | "ollama"
  | "relay-verifier"
  | "human"
  | "gemini-flash"
  | "groq-gpt-oss";
  priority: number;
  maxRetries: number;
  description: string;
  position: { x: number; y: number };
}

export interface WorkflowEdgeDef {
  id: string;
  source: string;
  target: string;
  label?: string;
  kind: "next" | "failover" | "correction";
  maxIterations?: number;
}

export interface WorkflowGraph {
  id: string;
  title: string;
  description: string;
  maxCorrectionLoops: number;
  nodes: WorkflowNodeDef[];
  edges: WorkflowEdgeDef[];
}

export interface WorkflowStepRecord {
  nodeId: string;
  label: string;
  status:
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "paused"
  | "skipped"
  | "blocked";
  provider: string;
  detail: string;
  simulated?: boolean;
  timestamp: string;
}

export interface ConnectorDescriptor {
  id:
  | "ollama-local"
  | "opencode-free"
  | "claude-desktop-free"
  | "claude-code-cli"
  | "antigravity-ide"
  | "codex-cli";
  label: string;
  separateFrom?: string;
  mode: "automated_local" | "automated_cli_gated" | "manual_assisted";
  approvalRequired: boolean;
  liveDelegationEnabled: boolean;
  supportedInterface: string;
  description: string;
}

export interface SharedContextEnvelope {
  id: string;
  workflowId: string;
  revisionHash: string;
  targetConnector: ConnectorDescriptor["id"];
  executionMode: ConnectorDescriptor["mode"];
  handoffBriefMarkdown: string;
  mcpManifestPreview?: {
    protocolVersion: string;
    serverName: string;
    registeredGlobally: false;
    note: string;
    tools: Array<{ name: string; description: string; readOnly: true }>;
  };
}

export interface ParallelWorkerRecord {
  subtaskId: string;
  title: string;
  role: "manager" | "builder" | "reviewer";
  wave: number;
  sessionId: string | null;
  worktreeId: string | null;
  worktreePath: string | null;
  branchName: string | null;
  baseHeadSha: string | null;
  provider: string | null;
  modelId: string | null;
  pinned: boolean;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  assignmentReason: string;
  status: "completed" | "failed" | "cancelled" | "paused_no_eligible_route" | "skipped";
  changedFiles: string[];
  rejectedPaths: string[];
  diffText: string;
  patchHash: string | null;
  outputSummary: string;
  error: string | null;
  startedAt: string;
  completedAt: string;
  durationMs: number;
}

export interface ParallelRunResult {
  runId: string;
  goal: string;
  projectRoot: string;
  mode: "parallel_worktrees" | "sequential_fallback";
  concurrencyLimit: number;
  maxObservedConcurrency: number;
  baseHeadSha: string | null;
  mainTouched: false;
  status:
    | "awaiting_merge_approval"
    | "conflict_needs_resolution"
    | "paused_stale"
    | "paused_no_eligible_route"
    | "cancelled"
    | "failed";
  sameModelRoles: boolean;
  crossProviderParallel?: boolean;
  distinctBuilderProviders?: string[];
  concurrencyOverlapMs?: number;
  fallbackOccurred?: boolean;
  workers: ParallelWorkerRecord[];
  conflictReport: { hasConflict: boolean; overlappingFiles: string[]; details: string[] } | null;
  candidatePath: string | null;
  candidateHash: string | null;
  includedFiles: string[];
  combinedTestResult: {
    commandLabel: string;
    exitCode: number | null;
    passed: boolean;
    durationMs: number;
    stdout: string;
    stderr: string;
  } | null;
  reviewerNote: {
    provider: string;
    modelId: string;
    verdict: "approved" | "changes_requested" | "unavailable";
    summary: string;
    countedAsExecution: false;
  } | null;
  summary: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
}
