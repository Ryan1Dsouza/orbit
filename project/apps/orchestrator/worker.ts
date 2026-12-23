import readline from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSharedContextEnvelope,
  ingestAssistedResponse,
  RELAY_CONNECTORS,
  type ConnectorId,
} from "./connectors.js";
import { probeAntigravityAcp } from "./acpAdapter.js";
import { AcpClientManager } from "./acpClient.js";
import type { AgySetup } from "./agySetup.js";
import type { AcpDispatcher } from "./antigravityWorker.js";
import { openClaudeReviewChat } from "./claudeDesktop.js";
import { IdeAutoRunner } from "./ideAutoRun.js";
import { buildAdapterMatrix } from "./adapters.js";
import { buildCliAdapterCatalog } from "./cliAdapters.js";
import { ExternalCliRunner, type ExternalCliProvider } from "./externalCliRunner.js";
import { loadScopedApiKey } from "./envLoader.js";
import { discoverAgents, resolveOfficialCliLaunch, type DiscoveryOptions } from "./discovery.js";
import { buildAntigravityMcpConfigPreview, buildIdeAgentCatalog, buildClaudeDesktopConfigPreview } from "./ideAgents.js";
import { detectIdes } from "./ideDetector.js";
import {
  selectEligibleRoute,
  type RouteCandidate,
} from "./sessions.js";
import {
  applyApprovedWorktreeToMain,
  createIsolatedWorktree,
  getWorktreeDiff,
  initEmptyGitRepoWithBaselineCommit,
  inspectGitRepo,
  safeRemoveWorktree,
  type ManagedWorktree,
} from "./worktrees.js";
import { existsSync, mkdirSync } from "node:fs";
import { MCP_PROTOCOL_VERSION, MCP_TOOLS } from "./mcpServer.js";
import {
  applyApprovedPatch,
  detectApprovedTestRunners,
  previewPatch,
  rollbackPatch,
  runApprovedProjectTest,
  scanWorkspaceContext,
  type ApprovedTestCommandId,
  type PatchFileEdit,
  type RollbackSnapshot,
} from "./workspace.js";
import {
  buildContextPreview,
  DEFAULT_APPROVED_DISCOUNT_RULE,
  DEFAULT_BUGGY_SHIPPING_FIXTURE,
  runShippingWorkflow,
  type WorkflowStepRecord,
  type SimulatedOutage,
} from "./failover.js";
import {
  OllamaRunner,
  PREFERRED_OLLAMA_MODEL,
  probeOllama,
  type ChatMessage,
  type OllamaRunnerOptions,
} from "./ollama.js";
import { classifyOpenCodeError, OpenCodeRunner, type OpenCodeRunnerOptions } from "./opencode.js";
import {
  CancelPromptParamsSchema,
  EmptyParamsSchema,
  JSON_RPC_ERRORS,
  JsonRpcRequestSchema,
  PROTOCOL_VERSION,
  RunPromptParamsSchema,
  type CancelPromptResult,
  type DiagnosticEvent,
  type JsonRpcErrorResponse,
  type JsonRpcId,
  type JsonRpcNotification,
  type JsonRpcSuccessResponse,
  type PingResult,
  type PromptEvent,
  type ProviderProbeRecord,
  type ShutdownResult,
} from "./protocol.js";
import { redactSecrets } from "./redact.js";
import { defaultRelayDbPath, hashRevision, RelayStore, SYNTHETIC_BUGGY_DIFF, SYNTHETIC_IDE_TASK_BRIEF } from "./store.js";
import {
  approveMergeCandidate,
  ParallelRunner,
  type ParallelSubtaskInput,
} from "./parallelRunner.js";
import {
  buildDefaultTeamConfig,
  TeamConfigSchema,
  TeamOrchestrator,
  type TeamEvent,
  type TeamRunnerOptions,
} from "./teamEngine.js";
import { createProjectServices } from "./projectRpc.js";
import { checkActionApproval, verifyShippingResponse } from "./verifier.js";
import {
  buildDefaultShippingDemoGraph,
  generateWorkflowDraft,
  getCloudDraftAdapterSpecs,
  validateWorkflowDraft,
  type DraftProviderId,
  type WorkflowGraph,
} from "./workflowDraft.js";

export type WorkerOutgoingMessage =
  | JsonRpcSuccessResponse
  | JsonRpcErrorResponse
  | JsonRpcNotification;

export interface WorkerHandlerOptions {
  discoveryOptions?: DiscoveryOptions;
  runnerOptions?: OpenCodeRunnerOptions;
  runner?: OpenCodeRunner;
  ollamaOptions?: OllamaRunnerOptions;
  ollamaRunner?: OllamaRunner;
  teamOptions?: TeamRunnerOptions;
  store?: RelayStore;
  /** Test seams for Antigravity. */
  acp?: AcpDispatcher;
  agySetup?: AgySetup;
  dbPath?: string;
  onNotification?: (note: JsonRpcNotification) => void;
  onShutdownRequested?: () => void;
}

function errorResponse(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function successResponse(
  id: JsonRpcId,
  result: unknown,
): JsonRpcSuccessResponse {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

function validateEmptyParams(params: unknown): boolean {
  if (params === undefined) {
    return true;
  }
  return EmptyParamsSchema.safeParse(params).success;
}

export function createWorkerHandler(options: WorkerHandlerOptions = {}) {
  let noteSeq = 0;
  let lastOpenCode: "unverified" | "responded" | "unknown_timeout" | "explicit_quota" = "unverified";
  let ownsStore = false;
  let storeInstance: RelayStore | null = options.store ?? null;

  const getStore = (): RelayStore => {
    if (!storeInstance) {
      const targetPath = options.dbPath ?? defaultRelayDbPath();
      storeInstance = new RelayStore(targetPath);
      ownsStore = true;
    }
    return storeInstance;
  };

  const emitDiagnostic = (event: DiagnosticEvent) => {
    const safeMsg = redactSecrets(event.message);
    options.onNotification?.({
      jsonrpc: "2.0",
      method: "diagnostic",
      params: {
        ...event,
        message: safeMsg,
      },
    });
    if (storeInstance) {
      try {
        storeInstance.appendEvent({
          level: event.level,
          source: event.source,
          code: event.code,
          message: safeMsg,
          payload: event.target ? { target: event.target } : undefined,
        });
      } catch {
        // Non-fatal if DB is closing.
      }
    }
  };

  const emitPromptEvent = (event: PromptEvent) => {
    options.onNotification?.({
      jsonrpc: "2.0",
      method: "prompt_event",
      params: event,
    });
  };

  const emitTeamEvent = (event: TeamEvent) => {
    options.onNotification?.({
      jsonrpc: "2.0",
      method: "team_event",
      params: event,
    } as unknown as JsonRpcNotification);
  };

  const runner =
    options.runner ??
    new OpenCodeRunner({
      ...options.runnerOptions,
      discoveryOptions:
        options.runnerOptions?.discoveryOptions ?? options.discoveryOptions,
      cooldownStore:
        options.runnerOptions?.cooldownStore ?? {
          get: (provider) => getStore().getProviderCooldown(provider),
          set: (provider, state) => getStore().setProviderCooldown(provider, state),
        },
      onDiagnostic: (event) => emitDiagnostic(event),
      onPromptEvent: (event) => emitPromptEvent(event),
    });

  const acpManager = new AcpClientManager();
  const ideAutoRunner = new IdeAutoRunner((store, r) => (options.acp ?? acpManager).dispatchTask(store, r),
    (live) => options.onNotification?.({ jsonrpc: "2.0", method: "team_event", params: live } as unknown as JsonRpcNotification));
  const externalCliRunner = new ExternalCliRunner(runner);

  const teamOrchestrator = new TeamOrchestrator({
    ...options.teamOptions,
    ollamaBaseUrl:
      options.teamOptions?.ollamaBaseUrl ?? options.ollamaOptions?.baseUrl,
    opencodeRunner: options.teamOptions?.opencodeRunner ?? runner,
    externalCliRunner: options.teamOptions?.externalCliRunner ?? externalCliRunner,
    fetchFn: options.teamOptions?.fetchFn ?? options.ollamaOptions?.fetchFn,
    onTeamEvent: (ev) => {
      options.teamOptions?.onTeamEvent?.(ev);
      emitTeamEvent(ev);
    },
  });
  const sessionSupervisor = teamOrchestrator.getSupervisor();

  const parallelRunner = new ParallelRunner({
    supervisor: sessionSupervisor,
    ollamaBaseUrl:
      options.teamOptions?.ollamaBaseUrl ?? options.ollamaOptions?.baseUrl,
    opencodeRunner: options.teamOptions?.opencodeRunner ?? runner,
    externalCliRunner: options.teamOptions?.externalCliRunner ?? externalCliRunner,
    fetchFn: options.teamOptions?.fetchFn ?? options.ollamaOptions?.fetchFn,
    loaderOptions: options.teamOptions?.loaderOptions,
    candidatePoolProvider: (s, cfg, opts) => teamOrchestrator.buildCandidatePool(s, cfg, opts),
    onTeamEvent: (ev) => {
      options.teamOptions?.onTeamEvent?.(ev);
      emitTeamEvent(ev);
    },
  });

  // Created on first use so requests that never touch projects do not open the database.
  let projectServices: ReturnType<typeof createProjectServices> | null = null;
  const getProjectServices = () =>
    (projectServices ??= createProjectServices({
      store: getStore(),
      orchestrator: teamOrchestrator,
      opencodeRunner: options.teamOptions?.opencodeRunner ?? runner,
      externalCliRunner: options.teamOptions?.externalCliRunner ?? externalCliRunner,
      acp: options.acp ?? acpManager,
      agySetup: options.agySetup,
      fetchFn: options.teamOptions?.fetchFn ?? options.ollamaOptions?.fetchFn,
      ollamaBaseUrl: options.teamOptions?.ollamaBaseUrl ?? options.ollamaOptions?.baseUrl,
      loaderOptions: options.teamOptions?.loaderOptions,
      onEvent: (msg) =>
        options.onNotification?.({
          jsonrpc: "2.0",
          method: "team_event",
          params: { type: "project_message", runId: msg.runId, timestamp: msg.createdAt, projectMessage: msg },
        } as unknown as JsonRpcNotification),
      onLive: (live) => options.onNotification?.({ jsonrpc: "2.0", method: "team_event", params: live } as unknown as JsonRpcNotification),
    }));

  const ollamaRunner =
    options.ollamaRunner ??
    new OllamaRunner({
      ...options.ollamaOptions,
      onDiagnostic: (event) => emitDiagnostic(event),
      onPromptEvent: (event) => emitPromptEvent(event),
    });

  const makeWorkerDiagnostic = (
    level: DiagnosticEvent["level"],
    code: string,
    message: string,
  ): DiagnosticEvent => {
    noteSeq += 1;
    const now = (options.discoveryOptions?.now ?? (() => new Date()))();
    return {
      id: `worker-${now.getTime()}-${noteSeq}`,
      timestamp: now.toISOString(),
      level,
      source: "worker",
      code,
      message,
    };
  };

  const parseRequest = (
    rawLine: string,
  ):
    | { ok: true; id: JsonRpcId; method: string; params: unknown }
    | { ok: false; response: JsonRpcErrorResponse | null } => {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      return { ok: false, response: null };
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch {
      return {
        ok: false,
        response: errorResponse(
          null,
          JSON_RPC_ERRORS.PARSE_ERROR,
          "Malformed JSON received by Relay worker.",
        ),
      };
    }

    const reqResult = JsonRpcRequestSchema.safeParse(parsedJson);
    if (!reqResult.success) {
      const candidateId =
        parsedJson &&
          typeof parsedJson === "object" &&
          "id" in parsedJson &&
          (typeof (parsedJson as { id: unknown }).id === "string" ||
            (typeof (parsedJson as { id: unknown }).id === "number" &&
              Number.isInteger((parsedJson as { id: unknown }).id)))
          ? ((parsedJson as { id: JsonRpcId }).id ?? null)
          : null;
      return {
        ok: false,
        response: errorResponse(
          candidateId,
          JSON_RPC_ERRORS.INVALID_REQUEST,
          "Invalid JSON-RPC 2.0 request envelope.",
        ),
      };
    }

    // Both request paths must reject ambiguous consent before any provider or DB work.
    const flags = reqParamsAsRecord(reqResult.data.params);
    for (const field of [
      "userApprovedFailover", "humanApprovedAction", "humanApproved",
      "useLiveOllama", "backupAvailable", "simulatePendingSideEffect",
    ]) {
      if (Object.hasOwn(flags, field) && typeof flags[field] !== "boolean") {
        return {
          ok: false,
          response: errorResponse(reqResult.data.id, JSON_RPC_ERRORS.INVALID_PARAMS,
            `${field} must be a boolean.`),
        };
      }
    }
    return {
      ok: true,
      id: reqResult.data.id,
      method: reqResult.data.method,
      params: reqResult.data.params,
    };
  };

  const cancelAll = () => {
    runner.cancelAll();
    ollamaRunner.cancelAll();
    teamOrchestrator.cancelAll();
    parallelRunner.cancelAll();
    projectServices?.runner.interruptAll();
    projectServices?.previews.closeAll();
  };

  const handleSyncRequest = (
    req: { id: JsonRpcId; method: string; params: unknown },
  ): JsonRpcSuccessResponse | JsonRpcErrorResponse => {
    switch (req.method) {
      case "worker.ping": {
        if (!validateEmptyParams(req.params)) {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "worker.ping does not accept parameters.",
          );
        }
        const result: PingResult = {
          status: "ready",
          protocolVersion: PROTOCOL_VERSION,
          pid: options.discoveryOptions?.pid ?? process.pid,
          nodeVersion: options.discoveryOptions?.nodeVersion ?? process.version,
          platform: options.discoveryOptions?.platform ?? process.platform,
        };
        return successResponse(req.id, result);
      }

      case "agents.discover": {
        if (!validateEmptyParams(req.params)) {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "agents.discover does not accept custom commands, paths, or parameters.",
          );
        }
        const snapshot = discoverAgents(options.discoveryOptions);
        for (const diag of snapshot.diagnostics) {
          emitDiagnostic(diag);
        }
        return successResponse(req.id, snapshot);
      }

      case "prompt.cancel": {
        const parsedParams = CancelPromptParamsSchema.safeParse(req.params);
        if (!parsedParams.success) {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "prompt.cancel requires a valid requestId.",
          );
        }
        const ocCancelled = runner.cancel(parsedParams.data.requestId);
        const olCancelled = ollamaRunner.cancel(parsedParams.data.requestId);
        const result: CancelPromptResult = {
          requestId: parsedParams.data.requestId,
          cancelled: ocCancelled || olCancelled,
        };
        return successResponse(req.id, result);
      }

      case "sessions.list": {
        const store = getStore();
        return successResponse(req.id, {
          dbPath: store.dbPath,
          sessions: store.listSessions(50),
        });
      }

      case "sessions.get": {
        const id = (req.params as { sessionId?: unknown } | undefined)?.sessionId;
        if (typeof id !== "string" || !id) {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "sessions.get requires sessionId.",
          );
        }
        const store = getStore();
        return successResponse(req.id, {
          session: store.getSession(id),
          messages: store.getMessages(id),
        });
      }

      case "sessions.delete": {
        const id = (req.params as { sessionId?: unknown } | undefined)?.sessionId;
        if (typeof id !== "string" || !id) {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "sessions.delete requires sessionId.",
          );
        }
        const store = getStore();
        return successResponse(req.id, { deleted: store.deleteSession(id) });
      }

      case "workflow.state": {
        const p = (req.params as { workflowId?: unknown } | undefined) ?? {};
        const workflowId =
          typeof p.workflowId === "string" && p.workflowId
            ? p.workflowId
            : "shipping-policy-demo";
        const store = getStore();
        const workflow = store.getWorkflow(workflowId);
        const defaultGraph = buildDefaultShippingDemoGraph();
        let graph: WorkflowGraph = defaultGraph;
        if (workflow?.graphJson) {
          const parsed = validateWorkflowDraft(workflow.graphJson);
          if (parsed.valid && parsed.graph) {
            graph = parsed.graph;
          }
        }
        const checkpoints = store.listCheckpoints(workflowId);
        const latestSteps: WorkflowStepRecord[] = [];
        // Stop at this run's trigger even when multiple runs share the same revision.
        for (let i = checkpoints.length - 1; i >= 0; i--) {
          const cp = checkpoints[i]!;
          if (cp.revisionHash !== workflow?.revisionHash) break;
          const node = graph.nodes.find(n => n.id === cp.nodeId);
          try {
            const s = JSON.parse(cp.stateJson);
            if (!node || typeof s.detail !== "string" || typeof s.provider !== "string" ||
              !["pending", "running", "completed", "failed", "paused", "skipped", "blocked"].includes(s.status)) {
              latestSteps.length = 0;
              break;
            }
            latestSteps.unshift({
              nodeId: cp.nodeId, label: typeof s.label === "string" ? s.label : node.label,
              status: s.status, provider: s.provider, detail: s.detail, timestamp: cp.createdAt,
              ...(s.simulated === true ? { simulated: true } : {})
            });
            if (s.runStart === true || node.type === "trigger") break;
          } catch {
            latestSteps.length = 0;
            break;
          }
        }
        const defaultInputJson = JSON.stringify({
          fixtureCode: DEFAULT_BUGGY_SHIPPING_FIXTURE,
          discountRule: DEFAULT_APPROVED_DISCOUNT_RULE,
        });
        return successResponse(req.id, {
          dbPath: store.dbPath,
          workflowId,
          workflow,
          graph,
          checkpoints,
          latestSteps,
          actions: store.listActions(workflowId),
          evidence: store.listEvidence(workflowId),
          events: store.listEvents(60, workflowId),
          recovery: store.inspectRecovery(workflowId, workflow?.inputJson ?? defaultInputJson),
          defaultFixture: {
            fixtureCode: DEFAULT_BUGGY_SHIPPING_FIXTURE,
            discountRule: DEFAULT_APPROVED_DISCOUNT_RULE,
          },
          optionalCloudAdapters: getCloudDraftAdapterSpecs(),
          connectors: RELAY_CONNECTORS,
        });
      }

      case "connectors.list": {
        return successResponse(req.id, {
          connectors: RELAY_CONNECTORS,
        });
      }

      case "connectors.exportHandoff": {
        const p = reqParamsAsRecord(req.params);
        const targetConnector = String(p.targetConnector ?? "claude-desktop-free") as ConnectorId;
        const result = buildSharedContextEnvelope({
          workflowId:
            typeof p.workflowId === "string" && p.workflowId
              ? p.workflowId
              : "shipping-policy-demo",
          targetConnector,
          fixtureCode:
            typeof p.fixtureCode === "string" && p.fixtureCode.trim()
              ? p.fixtureCode
              : DEFAULT_BUGGY_SHIPPING_FIXTURE,
          approvedRule:
            typeof p.approvedRule === "string" && p.approvedRule.trim()
              ? p.approvedRule
              : DEFAULT_APPROVED_DISCOUNT_RULE,
          priorSummary:
            typeof p.priorSummary === "string" ? p.priorSummary : undefined,
          requestedAction:
            typeof p.requestedAction === "string" ? p.requestedAction : "",
          humanApproved: Boolean(p.humanApproved),
        });
        if (result.envelope) {
          getStore().appendEvent({
            workflowId: result.envelope.workflowId,
            level: "info",
            source: "workflow",
            code: "assisted_handoff_exported",
            message: `[MANUAL_ASSISTED] Prepared sanitized handoff brief for ${result.connector.label} (no repo files, no credentials).`,
          });
        }
        return successResponse(req.id, result);
      }

      case "connectors.ingestResponse": {
        const p = reqParamsAsRecord(req.params);
        const connectorId = String(p.connectorId ?? "claude-desktop-free") as ConnectorId;
        const pastedResponse =
          typeof p.pastedResponse === "string" ? p.pastedResponse : "";
        if (!pastedResponse.trim()) {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "connectors.ingestResponse requires non-empty pastedResponse.",
          );
        }
        const revisionHash =
          typeof p.revisionHash === "string" && p.revisionHash
            ? p.revisionHash
            : hashRevision({
              fixture: DEFAULT_BUGGY_SHIPPING_FIXTURE,
              rule: DEFAULT_APPROVED_DISCOUNT_RULE,
            });
        const ingested = ingestAssistedResponse(getStore(), {
          workflowId:
            typeof p.workflowId === "string" && p.workflowId
              ? p.workflowId
              : "shipping-policy-demo",
          connectorId,
          revisionHash,
          pastedResponse,
          requestedAction:
            typeof p.requestedAction === "string" ? p.requestedAction : "",
          humanApprovedAction: Boolean(p.humanApprovedAction),
        });
        return successResponse(req.id, ingested);
      }

      case "workflow.contextPreview": {
        const p = (req.params as Record<string, unknown> | undefined) ?? {};
        const preview = buildContextPreview({
          workflowId:
            typeof p.workflowId === "string" && p.workflowId
              ? p.workflowId
              : "shipping-policy-demo",
          fixtureCode:
            typeof p.fixtureCode === "string" && p.fixtureCode.trim()
              ? p.fixtureCode
              : DEFAULT_BUGGY_SHIPPING_FIXTURE,
          discountRule:
            typeof p.discountRule === "string" && p.discountRule.trim()
              ? p.discountRule
              : DEFAULT_APPROVED_DISCOUNT_RULE,
          backupModel:
            typeof p.backupModel === "string" && p.backupModel
              ? p.backupModel
              : PREFERRED_OLLAMA_MODEL,
        });
        return successResponse(req.id, preview);
      }

      case "workflow.resolvePending": {
        const p = (req.params as Record<string, unknown> | undefined) ?? {};
        const workflowId =
          typeof p.workflowId === "string" && p.workflowId
            ? p.workflowId
            : "shipping-policy-demo";
        const store = getStore();
        const actions = store.listActions(workflowId);
        let resolved = 0;
        for (const a of actions) {
          if (a.status === "pending") {
            store.recordAction({
              workflowId,
              idempotencyKey: a.idempotencyKey,
              actionType: a.actionType,
              provider: a.provider,
              modelId: a.modelId,
              status: "completed",
              detail: `${a.detail} [Resolved by human operator]`,
              revisionHash: a.revisionHash,
            });
            resolved += 1;
          }
        }
        const wf = store.getWorkflow(workflowId);
        if (wf) {
          store.saveWorkflow({
            id: wf.id,
            title: wf.title,
            inputJson: wf.inputJson,
            graphJson: wf.graphJson,
            status: "ready",
            activeNodeId: "start",
            approvedFailover: wf.approvedFailover,
            pendingSideEffect: false,
          });
        }
        store.appendEvent({
          workflowId,
          level: "info",
          source: "workflow",
          code: "pending_resolved",
          message: `Operator reconciled ${resolved} pending side effect(s).`,
        });
        return successResponse(req.id, { workflowId, resolved });
      }

      case "verifier.check": {
        const p = (req.params as Record<string, unknown> | undefined) ?? {};
        const responseText =
          typeof p.responseText === "string" ? p.responseText : "";
        const requestedAction =
          typeof p.requestedAction === "string" ? p.requestedAction : "";
        const humanApprovedAction = Boolean(p.humanApprovedAction);
        return successResponse(req.id, {
          verification: verifyShippingResponse(responseText),
          approvalGate: checkActionApproval(requestedAction, humanApprovedAction),
        });
      }

      case "draft.validate": {
        const p = (req.params as Record<string, unknown> | undefined) ?? {};
        return successResponse(req.id, validateWorkflowDraft(p.draft ?? p));
      }

      case "events.list": {
        const p = (req.params as { limit?: unknown; workflowId?: unknown } | undefined) ?? {};
        const limit =
          typeof p.limit === "number" && p.limit > 0 && p.limit <= 300
            ? Math.round(p.limit)
            : 100;
        const workflowId =
          typeof p.workflowId === "string" && p.workflowId ? p.workflowId : undefined;
        const store = getStore();
        return successResponse(req.id, {
          dbPath: store.dbPath,
          events: store.listEvents(limit, workflowId),
        });
      }

      case "projects.list": {
        const store = getStore();
        return successResponse(req.id, {
          dbPath: store.dbPath,
          projects: store.listProjects(12),
        });
      }

      case "projects.open": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.rootDir !== "string" || !p.rootDir.trim()) {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "projects.open requires rootDir.");
        }
        const scan = scanWorkspaceContext(p.rootDir.trim(), {
          maxFiles: 80,
          maxBytesPerFile: 8_000,
          maxTotalBytes: 96_000,
        });
        const project = getStore().upsertProject(scan.rootDir);
        const gitInfo = inspectGitRepo(scan.rootDir);
        const runners = detectApprovedTestRunners(scan.rootDir);
        return successResponse(req.id, { project, scan, gitInfo, runners });
      }

      case "projects.create": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.parentDir !== "string" || !p.parentDir.trim() || typeof p.name !== "string" || !p.name.trim()) {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "projects.create requires parentDir and name.",
          );
        }
        const rawName = p.name.trim();
        // Reject path traversal, separators, reserved Windows characters, or empty/dot-only names.
        if (
          rawName === "." ||
          rawName === ".." ||
          /[<>:"/\\|?*\u0000-\u001f]/.test(rawName) ||
          /[. ]$/.test(rawName)
        ) {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "Invalid project folder name. Avoid slashes, '..', or reserved characters (<>:\"/\\|?*).",
          );
        }
        const parentDir = p.parentDir.trim();
        if (!existsSync(parentDir)) {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            `Parent folder does not exist: ${parentDir}`,
          );
        }
        const target = path.resolve(parentDir, rawName);
        if (existsSync(target)) {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            `Target folder already exists: ${target}. Choose a different name or use Open project.`,
          );
        }
        mkdirSync(target, { recursive: false });
        const initGitRequested = p.initGit === true;
        const gitInit = initGitRequested ? initEmptyGitRepoWithBaselineCommit(target) : null;
        const scan = scanWorkspaceContext(target, {
          maxFiles: 80,
          maxBytesPerFile: 8_000,
          maxTotalBytes: 96_000,
        });
        const gitInfo = gitInit?.gitInfo ?? inspectGitRepo(scan.rootDir);
        const runners = detectApprovedTestRunners(scan.rootDir);
        const project = getStore().upsertProject(scan.rootDir, rawName);
        return successResponse(req.id, { project, scan, gitInfo, runners, gitInit });
      }

      case "worktrees.initGit": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.repoDir !== "string" || !p.repoDir.trim()) {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "worktrees.initGit requires repoDir.");
        }
        const res = initEmptyGitRepoWithBaselineCommit(p.repoDir.trim());
        const runners = existsSync(p.repoDir.trim()) ? detectApprovedTestRunners(p.repoDir.trim()) : [];
        return successResponse(req.id, { ...res, runners });
      }

      case "workspace.runners": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.rootDir !== "string" || !p.rootDir.trim()) {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "workspace.runners requires rootDir.");
        }
        return successResponse(req.id, { runners: detectApprovedTestRunners(p.rootDir.trim()) });
      }

      case "mcp.status": {
        const store = getStore();
        return successResponse(req.id, store.getMcpClientStatus());
      }

      case "worktrees.inspect": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.repoDir !== "string" || !p.repoDir.trim()) {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "worktrees.inspect requires repoDir.");
        }
        return successResponse(req.id, inspectGitRepo(p.repoDir.trim()));
      }

      case "worktrees.create": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.repoDir !== "string" || typeof p.taskId !== "string" || typeof p.writerId !== "string") {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "worktrees.create requires repoDir, taskId, and writerId.",
          );
        }
        const wt = createIsolatedWorktree(p.repoDir.trim(), p.taskId, p.writerId);
        getStore().saveWorktree(wt);
        return successResponse(req.id, wt);
      }

      case "worktrees.diff": {
        const p = reqParamsAsRecord(req.params);
        const wt = p.worktree as ManagedWorktree | undefined;
        if (!wt || typeof wt.worktreePath !== "string") {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "worktrees.diff requires worktree.");
        }
        return successResponse(req.id, getWorktreeDiff(wt));
      }

      case "worktrees.list": {
        const p = reqParamsAsRecord(req.params);
        const taskId = typeof p.taskId === "string" && p.taskId ? p.taskId : undefined;
        return successResponse(req.id, { worktrees: getStore().listWorktrees(taskId) });
      }

      case "worktrees.apply": {
        const p = reqParamsAsRecord(req.params);
        if (
          typeof p.repoDir !== "string" ||
          typeof p.sourceWorktreePath !== "string" ||
          !Array.isArray(p.changedFiles) ||
          typeof p.expectedBaseHeadSha !== "string"
        ) {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid worktrees.apply params.");
        }
        return successResponse(
          req.id,
          applyApprovedWorktreeToMain(
            p.repoDir,
            p.sourceWorktreePath,
            p.changedFiles as string[],
            p.expectedBaseHeadSha,
            { humanApproved: p.humanApproved === true },
          ),
        );
      }

      case "worktrees.remove": {
        const p = reqParamsAsRecord(req.params);
        const wt = p.worktree as ManagedWorktree | undefined;
        if (!wt || typeof wt.worktreePath !== "string") {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "worktrees.remove requires worktree.");
        }
        return successResponse(req.id, safeRemoveWorktree(wt));
      }

      case "supervised.list": {
        const p = reqParamsAsRecord(req.params);
        return successResponse(req.id, {
          sessions: getStore().listManagedSessions({
            taskId: typeof p.taskId === "string" && p.taskId ? p.taskId : undefined,
            projectRoot: typeof p.projectRoot === "string" && p.projectRoot ? p.projectRoot : undefined,
          }),
        });
      }

      case "supervised.upsert": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.id !== "string" || typeof p.taskId !== "string" || typeof p.role !== "string" || typeof p.provider !== "string" || typeof p.modelId !== "string") {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "supervised.upsert requires id, taskId, role, provider, modelId.");
        }
        const saved = getStore().upsertManagedSession({
          id: p.id,
          taskId: p.taskId,
          projectRoot: typeof p.projectRoot === "string" ? p.projectRoot : null,
          role: p.role,
          provider: p.provider,
          modelId: p.modelId,
          worktreeId: typeof p.worktreeId === "string" ? p.worktreeId : null,
          status: typeof p.status === "string" ? p.status : "running",
          pid: typeof p.pid === "number" ? p.pid : null,
          hasWriterLock: Boolean(p.hasWriterLock),
          lastDiffHash: typeof p.lastDiffHash === "string" ? p.lastDiffHash : null,
          retryCount: typeof p.retryCount === "number" ? p.retryCount : 0,
          outputLog: typeof p.outputLog === "string" ? p.outputLog : "",
          decisionSummary: typeof p.decisionSummary === "string" ? p.decisionSummary : null,
        });
        return successResponse(req.id, saved);
      }

      case "supervised.reconcileRestart": {
        // Distinguishes live reconnect (PID in liveSessionIds) from dead process needing safe restore/relaunch.
        // Preserves explicit "stopped" status and never replays edits blindly.
        const p = reqParamsAsRecord(req.params);
        const liveIds = new Set(Array.isArray(p.liveSessionIds) ? p.liveSessionIds.map(String) : []);
        const store = getStore();
        const sessions = store.listManagedSessions({
          projectRoot: typeof p.projectRoot === "string" && p.projectRoot ? p.projectRoot : undefined,
        });
        const live: string[] = [];
        const deadNeedsRelaunch: string[] = [];
        const preservedStopped: string[] = [];
        for (const s of sessions) {
          const sid = String(s.id);
          const st = String(s.status);
          if (liveIds.has(sid)) {
            live.push(sid);
          } else if (st === "stopped") {
            preservedStopped.push(sid);
          } else if (st === "running" || st === "takeover") {
            store.upsertManagedSession({
              id: sid,
              taskId: String(s.taskId),
              projectRoot: s.projectRoot as string | null,
              role: String(s.role),
              provider: String(s.provider),
              modelId: String(s.modelId),
              worktreeId: s.worktreeId as string | null,
              status: "exited_restart",
              pid: null,
              hasWriterLock: false,
              lastDiffHash: s.lastDiffHash as string | null,
              retryCount: Number(s.retryCount ?? 0),
              outputLog: `${String(s.outputLog ?? "")}\n[restart] Previous process is no longer live. Safe relaunch required — no edits replayed.\n`,
              decisionSummary: "Dead after restart; relaunch or recover manually.",
            });
            deadNeedsRelaunch.push(sid);
          }
        }
        return successResponse(req.id, { live, deadNeedsRelaunch, preservedStopped });
      }

      case "supervised.pause": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.sessionId !== "string") {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "supervised.pause requires sessionId.");
        }
        return successResponse(
          req.id,
          sessionSupervisor.pauseSession(getStore(), p.sessionId, typeof p.reason === "string" ? p.reason : undefined),
        );
      }

      case "supervised.takeover": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.sessionId !== "string") {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "supervised.takeover requires sessionId.");
        }
        return successResponse(
          req.id,
          sessionSupervisor.humanTakeover(getStore(), p.sessionId, p.worktree as ManagedWorktree | undefined),
        );
      }

      case "supervised.resume": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.sessionId !== "string") {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "supervised.resume requires sessionId.");
        }
        return successResponse(
          req.id,
          sessionSupervisor.resumeSession(getStore(), p.sessionId, p.worktree as ManagedWorktree | undefined),
        );
      }

      case "supervised.stop": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.sessionId !== "string") {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "supervised.stop requires sessionId.");
        }
        return successResponse(
          req.id,
          sessionSupervisor.stopSession(getStore(), p.sessionId, typeof p.reason === "string" ? p.reason : undefined),
        );
      }

      case "memory.list": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.taskId !== "string" || !p.taskId) {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "memory.list requires taskId.");
        }
        return successResponse(req.id, { entries: getStore().listTaskMemory(p.taskId) });
      }

      case "memory.project.list": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.projectRoot !== "string" || !p.projectRoot.trim()) {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "memory.project.list requires projectRoot.");
        }
        return successResponse(req.id, {
          entries: getStore().listProjectMemory(p.projectRoot.trim(), {
            includeInactive: Boolean(p.includeInactive),
            limit: typeof p.limit === "number" ? p.limit : 60,
          }),
        });
      }

      case "memory.project.save": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.projectRoot !== "string" || !p.projectRoot.trim() || typeof p.content !== "string") {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "memory.project.save requires projectRoot and content.");
        }
        const kindRaw = String(p.kind ?? "decision");
        const kind = (["decision", "convention", "constraint", "outcome"].includes(kindRaw) ? kindRaw : "decision") as
          | "decision"
          | "convention"
          | "constraint"
          | "outcome";
        const provRaw = String(p.provenance ?? "human_approved");
        const provenance = (["human_approved", "verified_test", "team_run", "corrected_by_human"].includes(provRaw)
          ? provRaw
          : "human_approved") as "human_approved" | "verified_test" | "team_run" | "corrected_by_human";
        const saved = getStore().saveProjectMemory({
          projectRoot: p.projectRoot.trim(),
          topicKey: typeof p.topicKey === "string" ? p.topicKey : undefined,
          kind,
          content: p.content,
          sourceRunId: typeof p.sourceRunId === "string" ? p.sourceRunId : null,
          sourceTaskId: typeof p.sourceTaskId === "string" ? p.sourceTaskId : null,
          sourceRevision: typeof p.sourceRevision === "string" ? p.sourceRevision : null,
          provenance,
          tags: Array.isArray(p.tags) ? p.tags.map(String) : [],
          supersedesId: typeof p.supersedesId === "string" ? p.supersedesId : null,
        });
        return successResponse(req.id, saved);
      }

      case "memory.project.correct": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.id !== "string" || typeof p.projectRoot !== "string" || typeof p.newContent !== "string") {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "memory.project.correct requires id, projectRoot, and newContent.");
        }
        const corrected = getStore().correctProjectMemory({
          id: p.id,
          projectRoot: p.projectRoot.trim(),
          newContent: p.newContent,
          topicKey: typeof p.topicKey === "string" ? p.topicKey : undefined,
          sourceRunId: typeof p.sourceRunId === "string" ? p.sourceRunId : null,
          sourceRevision: typeof p.sourceRevision === "string" ? p.sourceRevision : null,
        });
        return successResponse(req.id, corrected);
      }

      case "memory.project.forget": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.id !== "string" || typeof p.projectRoot !== "string") {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "memory.project.forget requires id and projectRoot.");
        }
        return successResponse(req.id, {
          ok: getStore().forgetProjectMemory(p.id, p.projectRoot.trim()),
        });
      }

      case "router.select": {
        const p = reqParamsAsRecord(req.params);
        const role = (["brain", "builder", "reviewer"].includes(String(p.role)) ? String(p.role) : "builder") as
          | "brain"
          | "builder"
          | "reviewer";
        const candidates = Array.isArray(p.candidates) ? (p.candidates as RouteCandidate[]) : [];
        return successResponse(req.id, selectEligibleRoute(role, candidates));
      }

      case "ide.detect": {
        return successResponse(req.id, detectIdes());
      }

      case "externalCli.status": {
        const snap = discoverAgents(options.discoveryOptions);
        const ocRt = runner.getRuntimeStatus();
        const items = (["opencode", "codex", "claude-cli"] as const).map((id) => {
          const rec = snap.agents.find((a) => a.id === id);
          const launch = resolveOfficialCliLaunch(id, rec?.executablePath ?? null);
          return {
            id: id === "claude-cli" ? "claude-code" : id,
            detected: rec?.cliStatus === "detected",
            resolvedVia: rec?.resolvedVia ?? null,
            shimPath: launch.shimPath,
            resolvedCommand: launch.command,
            prefixArgs: launch.prefixArgs,
            resolutionKind: launch.resolutionKind,
            failClosedDefault: id !== "opencode",
            requiresOptInForSpend: id !== "opencode",
            opencodeCooldown: id === "opencode" ? ocRt.state === "cooldown" : false,
            opencodeState: id === "opencode" ? ocRt.state : null,
          };
        });
        return successResponse(req.id, { items });
      }

      case "externalCli.cancel": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.runId !== "string" || !p.runId) {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "externalCli.cancel requires runId.");
        }
        return successResponse(req.id, { runId: p.runId, cancelled: externalCliRunner.cancel(p.runId) });
      }

      case "acp.probe": {
        return successResponse(req.id, probeAntigravityAcp());
      }

      case "acp.cancel": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.runId !== "string" || !p.runId) {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "acp.cancel requires runId.");
        }
        return successResponse(req.id, { runId: p.runId, cancelled: acpManager.cancel(p.runId) });
      }

      case "ide.share.create": {
        const p = reqParamsAsRecord(req.params);
        const synthetic = p.syntheticDemo === true;
        const projectRoot = typeof p.projectRoot === "string" && p.projectRoot.trim()
          ? p.projectRoot.trim()
          : path.resolve(process.cwd());
        const workflowId =
          typeof p.workflowId === "string" && p.workflowId.trim()
            ? p.workflowId.trim()
            : `ide-task-${Date.now()}`;
        const title = synthetic
          ? "Synthetic shipping discount fix (IDE MCP)"
          : typeof p.title === "string" && p.title.trim()
            ? p.title.trim()
            : "IDE MCP task";
        const briefText = synthetic ? SYNTHETIC_IDE_TASK_BRIEF : String(p.briefText ?? "");
        const revHash =
          typeof p.revisionHash === "string" && p.revisionHash.trim()
            ? p.revisionHash.trim()
            : hashRevision({ workflowId, briefText });
        const store = getStore();
        if (!store.getWorkflow(workflowId)) {
          store.saveWorkflow({
            id: workflowId,
            title,
            projectRoot,
            inputJson: JSON.stringify({ syntheticDemo: synthetic, ideInitiated: true }),
            graphJson: JSON.stringify({ kind: "ide_mcp_task_share" }),
            status: "awaiting_ide_proposal",
            activeNodeId: "builder",
            approvedFailover: false,
            pendingSideEffect: false,
          });
        }
        return successResponse(
          req.id,
          store.createIdeTaskShare({
            taskId: typeof p.taskId === "string" && p.taskId.trim() ? p.taskId.trim() : workflowId,
            workflowId,
            projectRoot,
            worktreeId: typeof p.worktreeId === "string" ? p.worktreeId : null,
            worktreePath: typeof p.worktreePath === "string" ? p.worktreePath : null,
            baseHeadSha: typeof p.baseHeadSha === "string" ? p.baseHeadSha : null,
            revisionHash: revHash,
            title,
            briefText,
          }),
        );
      }

      case "ide.share.list": {
        const p = reqParamsAsRecord(req.params);
        return successResponse(req.id, {
          runs: ideAutoRunner.status(),
          shares: getStore().listIdeTaskShares({
            projectRoot: typeof p.projectRoot === "string" && p.projectRoot.trim() ? p.projectRoot.trim() : undefined,
          }),
        });
      }

      case "ide.share.revoke": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.shareId !== "string" || typeof p.projectRoot !== "string") {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "ide.share.revoke requires shareId and projectRoot.");
        }
        return successResponse(req.id, { ok: getStore().revokeIdeTaskShare(p.shareId.trim(), p.projectRoot.trim()) });
      }

      case "ide.proposals.list": {
        const p = reqParamsAsRecord(req.params);
        const proposals = getStore().listIdeProposals({
          projectRoot: typeof p.projectRoot === "string" && p.projectRoot.trim() ? p.projectRoot.trim() : undefined,
        });
        return successResponse(req.id, { proposals });
      }

      case "ide.configPreview": {
        const p = reqParamsAsRecord(req.params);
        const mcpServerScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "mcpServer.js");
        const store = getStore();
        return successResponse(
          req.id,
          buildAntigravityMcpConfigPreview({
            mcpServerScript,
            dbPath: store.dbPath !== ":memory:" ? store.dbPath : undefined,
            workspaceRoot: typeof p.workspaceRoot === "string" ? p.workspaceRoot : null,
          }),
        );
      }

      case "review.share.create": {
        const p = reqParamsAsRecord(req.params);
        const projectRoot = typeof p.projectRoot === "string" && p.projectRoot.trim()
          ? p.projectRoot.trim()
          : path.resolve(process.cwd());
        const synthetic = p.syntheticDemo === true;
        const workflowId =
          typeof p.workflowId === "string" && p.workflowId.trim()
            ? p.workflowId.trim()
            : synthetic
              ? `synthetic-review-${Date.now()}`
              : `review-${Date.now()}`;
        const taskId = typeof p.taskId === "string" && p.taskId.trim() ? p.taskId.trim() : workflowId;
        const title = synthetic
          ? "Synthetic buggy integer-cents shipping review"
          : typeof p.title === "string" && p.title.trim()
            ? p.title.trim()
            : "Shared diff review";
        const diffText = synthetic ? SYNTHETIC_BUGGY_DIFF : String(p.diffText ?? "");
        const contextSummary = synthetic
          ? "Disposable example (no private files or secrets). Rule: freeShipping requires totalCents - discountCents >= 5000."
          : String(p.contextSummary ?? "");
        const revisionHash =
          typeof p.revisionHash === "string" && p.revisionHash.trim()
            ? p.revisionHash.trim()
            : hashRevision({ workflowId, diffText });
        const store = getStore();
        // Claude only gets a version by itself when it is the next one of work the user asked it to review.
        const session = p.continueSession === true ? store.reviewSessionOfWorkflow(workflowId) : null;
        if (p.continueSession === true && (!session?.waiting || session.pending)) {
          return successResponse(req.id, { ok: false, error: "Claude is no longer waiting." });
        }
        if (!store.getWorkflow(workflowId)) {
          store.saveWorkflow({
            id: workflowId,
            title,
            projectRoot: synthetic ? projectRoot : projectRoot,
            inputJson: JSON.stringify({ syntheticDemo: synthetic, sharedForReview: true }),
            graphJson: JSON.stringify({ kind: "external_review_share" }),
            status: "awaiting_external_review",
            activeNodeId: "reviewer",
            approvedFailover: false,
            pendingSideEffect: false,
          });
        }
        const shared = store.createReviewShare({
          taskId,
          workflowId,
          projectRoot,
          title,
          revisionHash,
          diffText,
          contextSummary,
          sharedBy: "human",
        });
        if (shared.ok && session && !store.continueReviewSession(session.id, shared.share)) {
          store.revokeReviewShare(shared.share.id, projectRoot);
          return successResponse(req.id, { ok: false, error: "Claude is no longer waiting." });
        }
        if (shared.ok && p.openClaude === true) store.startReviewSession(shared.share);
        const claudeOpened = shared.ok && p.openClaude === true && openClaudeReviewChat();
        return successResponse(req.id, { ...shared, claudeOpened });
      }

      case "review.share.list": {
        const p = reqParamsAsRecord(req.params);
        const store = getStore();
        return successResponse(req.id, {
          session: typeof p.workflowId === "string" ? store.reviewSessionOfWorkflow(p.workflowId.trim()) : null,
          shares: store.listReviewShares({
            projectRoot: typeof p.projectRoot === "string" && p.projectRoot.trim() ? p.projectRoot.trim() : undefined,
            workflowId: typeof p.workflowId === "string" && p.workflowId.trim() ? p.workflowId.trim() : undefined,
          }),
        });
      }

      case "review.share.revoke": {
        const p = reqParamsAsRecord(req.params);
        // Only sends Claude home. What it already found stays.
        if (typeof p.stopWaitingFor === "string") {
          const session = getStore().reviewSessionOfWorkflow(p.stopWaitingFor.trim());
          if (session) getStore().endReviewSession(session.id, "stopped");
          return successResponse(req.id, { ok: true });
        }
        if (typeof p.shareId !== "string" || typeof p.projectRoot !== "string") {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "review.share.revoke requires shareId and projectRoot.");
        }
        const revoked = getStore().revokeReviewShare(p.shareId.trim(), p.projectRoot.trim());
        const session = revoked ? getStore().reviewSessionOfShare(p.shareId.trim()) : null;
        if (session) getStore().endReviewSession(session.id, "stopped");
        return successResponse(req.id, { ok: revoked });
      }

      case "review.findings.list": {
        const p = reqParamsAsRecord(req.params);
        return successResponse(req.id, {
          findings: getStore().listReviewFindings({
            projectRoot: typeof p.projectRoot === "string" && p.projectRoot.trim() ? p.projectRoot.trim() : undefined,
            workflowId: typeof p.workflowId === "string" && p.workflowId.trim() ? p.workflowId.trim() : undefined,
          }),
        });
      }

      case "review.claude.configPreview": {
        const mcpServerScript = path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          "mcpServer.js",
        );
        const store = getStore();
        return successResponse(
          req.id,
          buildClaudeDesktopConfigPreview({
            mcpServerScript,
            dbPath: store.dbPath !== ":memory:" ? store.dbPath : undefined,
          }),
        );
      }

      case "mcp.info": {
        return successResponse(req.id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          serverScript: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "mcpServer.js"),
          registeredGlobally: false,
          tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
        });
      }

      case "workspace.scan": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.rootDir !== "string" || !p.rootDir.trim()) {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "workspace.scan requires rootDir.");
        }
        return successResponse(
          req.id,
          scanWorkspaceContext(p.rootDir.trim(), {
            maxFiles: typeof p.maxFiles === "number" ? p.maxFiles : 60,
            // For reading on screen. Models get the smaller default.
            ...(p.forViewing === true ? { maxFiles: 400, maxBytesPerFile: 120_000, maxTotalBytes: 2_000_000 } : {}),
          }),
        );
      }

      case "workspace.previewPatch": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.rootDir !== "string" || !Array.isArray(p.edits)) {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "workspace.previewPatch requires rootDir and edits[].",
          );
        }
        return successResponse(req.id, previewPatch(p.rootDir.trim(), p.edits as PatchFileEdit[]));
      }

      case "workspace.applyPatch": {
        const p = reqParamsAsRecord(req.params);
        if (typeof p.rootDir !== "string" || !Array.isArray(p.edits)) {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "workspace.applyPatch requires rootDir and edits[].",
          );
        }
        const humanApproved = p.humanApproved === true;
        const result = applyApprovedPatch(p.rootDir.trim(), p.edits as PatchFileEdit[], {
          humanApproved,
        });
        if (result.status === "applied") {
          getStore().appendEvent({
            level: "info",
            source: "workflow",
            code: "workspace_patch_applied",
            message: result.message,
          });
        }
        return successResponse(req.id, result);
      }

      case "workspace.rollback": {
        const p = reqParamsAsRecord(req.params);
        const snap = p.rollbackSnapshot as RollbackSnapshot | undefined;
        if (!snap || typeof snap.rootDir !== "string" || !Array.isArray(snap.entries)) {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "workspace.rollback requires rollbackSnapshot.",
          );
        }
        const res = rollbackPatch(snap);
        getStore().appendEvent({
          level: "warn",
          source: "workflow",
          code: "workspace_patch_rolled_back",
          message: `Rolled back ${res.restored.length} restored, ${res.removed.length} removed file(s).`,
        });
        return successResponse(req.id, res);
      }

      case "team.configDefault": {
        return successResponse(req.id, {
          config: buildDefaultTeamConfig(),
          cloudAdapters: getCloudDraftAdapterSpecs(),
        });
      }

      case "team.cancel": {
        const runId = (req.params as { runId?: unknown } | undefined)?.runId;
        if (typeof runId !== "string" || !runId) {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "team.cancel requires runId.",
          );
        }
        return successResponse(req.id, {
          runId,
          cancelled: teamOrchestrator.cancel(runId),
        });
      }

      case "parallel.cancel": {
        const runId = (req.params as { runId?: unknown } | undefined)?.runId;
        if (typeof runId !== "string" || !runId) {
          return errorResponse(req.id, JSON_RPC_ERRORS.INVALID_PARAMS, "parallel.cancel requires runId.");
        }
        return successResponse(req.id, {
          runId,
          cancelled: parallelRunner.cancel(runId),
        });
      }

      case "parallel.merge": {
        const p = reqParamsAsRecord(req.params);
        if (
          typeof p.runId !== "string" ||
          typeof p.repoRoot !== "string" ||
          typeof p.candidatePath !== "string" ||
          typeof p.expectedBaseHeadSha !== "string" ||
          !Array.isArray(p.includedFiles)
        ) {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "parallel.merge requires runId, repoRoot, candidatePath, includedFiles[], and expectedBaseHeadSha.",
          );
        }
        return successResponse(
          req.id,
          approveMergeCandidate(getStore(), {
            runId: p.runId,
            repoRoot: p.repoRoot.trim(),
            candidatePath: p.candidatePath.trim(),
            includedFiles: p.includedFiles.map(String),
            expectedBaseHeadSha: p.expectedBaseHeadSha.trim(),
            humanApproved: p.humanApproved === true,
          }),
        );
      }

      case "team.history": {
        const p = reqParamsAsRecord(req.params);
        const projectRoot =
          typeof p.projectRoot === "string" && p.projectRoot.trim()
            ? p.projectRoot.trim()
            : null;
        const store = getStore();
        const workflows = store.listWorkflows(30, projectRoot);
        const runs = workflows.map((wf) => ({
          ...wf,
          checkpoints: store.listCheckpoints(wf.id),
          actions: store.listActions(wf.id),
          evidence: store.listEvidence(wf.id),
        }));
        return successResponse(req.id, {
          dbPath: store.dbPath,
          projectRoot,
          runs,
        });
      }

      case "worker.shutdown": {
        if (!validateEmptyParams(req.params)) {
          return errorResponse(
            req.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "worker.shutdown does not accept parameters.",
          );
        }
        cancelAll();
        emitDiagnostic(
          makeWorkerDiagnostic(
            "info",
            "worker_shutting_down",
            "Worker received shutdown request and is exiting cleanly.",
          ),
        );
        if (ownsStore && storeInstance) {
          try {
            storeInstance.close();
          } catch {
            // Ignore close errors during exit.
          }
          storeInstance = null;
        }
        options.onShutdownRequested?.();
        const result: ShutdownResult = { ok: true };
        return successResponse(req.id, result);
      }

      default:
        return errorResponse(
          req.id,
          JSON_RPC_ERRORS.METHOD_NOT_FOUND,
          `Unknown method: ${req.method}`,
        );
    }
  };

  const handleLine = (
    rawLine: string,
  ): JsonRpcSuccessResponse | JsonRpcErrorResponse | null => {
    const parsed = parseRequest(rawLine);
    if (!parsed.ok) {
      return parsed.response;
    }

    try {
      return handleSyncRequest(parsed);
    } catch (err) {
      const message = redactSecrets(
        err instanceof Error ? err.message : "Unexpected worker error.",
      );
      emitDiagnostic(makeWorkerDiagnostic("error", "worker_error", message));
      return errorResponse(parsed.id, JSON_RPC_ERRORS.INTERNAL_ERROR, message);
    }
  };

  const handleLineAsync = async (
    rawLine: string,
  ): Promise<JsonRpcSuccessResponse | JsonRpcErrorResponse | null> => {
    const parsed = parseRequest(rawLine);
    if (!parsed.ok) {
      return parsed.response;
    }

    try {
      if (/^(?:project|employees|brain|keys|agy)\./.test(parsed.method)) {
        const services = getProjectServices();
        if (services.handles(parsed.method)) {
          return successResponse(parsed.id, await services.handle(parsed.method, parsed.params));
        }
      }
      if (parsed.method === "providers.probe") {
        if (!validateEmptyParams(parsed.params)) {
          return errorResponse(
            parsed.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "providers.probe does not accept parameters.",
          );
        }
        const [opencodeProbe, ollamaProbe] = await Promise.all([
          runner.probeProviders(),
          probeOllama({ fetchFn: options.ollamaOptions?.fetchFn, baseUrl: options.ollamaOptions?.baseUrl }),
        ]);

        const providers: ProviderProbeRecord[] = opencodeProbe.providers.map((p) => {
          if (p.id === "opencode") {
            return {
              ...p,
              discoveryStatus: p.detected ? "detected" : "missing",
              authStatus: "unverified",
              liveStatus: lastOpenCode === "responded" ? "responded" :
                lastOpenCode === "unknown_timeout" ? "previously_timed_out" : "unverified",
              quotaStatus: lastOpenCode === "explicit_quota" ? "previously_exhausted" : "unverified",
              timeoutStatus: lastOpenCode === "unknown_timeout" ? "previously_timed_out" : "none",
              handoffMode: "direct_cli",
              reason: `${p.reason} Live status reflects the last OpenCode request in this worker.`,
            };
          }
          if (p.id === "ollama") {
            return {
              id: "ollama",
              label: "Ollama (local loopback)",
              kind: "loopback",
              detected: p.detected || ollamaProbe.reachable,
              selectable: ollamaProbe.reachable && ollamaProbe.models.length > 0,
              status: ollamaProbe.reachable && ollamaProbe.models.length > 0 ? "ready" : "unavailable",
              version: null,
              executablePath: p.executablePath,
              directExecutablePath: null,
              models: [],
              ollamaModels: ollamaProbe.models.map((m) => m.name),
              excludedNonFreeCount: 0,
              reason: ollamaProbe.reason,
              discoveryStatus: p.detected || ollamaProbe.reachable ? "detected" : "missing",
              authStatus: "not_required_local",
              liveStatus: ollamaProbe.reachable ? "reachable_loopback" : "unreachable",
              quotaStatus: "not_applicable",
              timeoutStatus: "none",
              handoffMode: "loopback_http",
            };
          }
          if (p.id === "claude-desktop") {
            return {
              ...p,
              discoveryStatus: p.detected ? "detected" : "missing",
              authStatus: "unverified",
              liveStatus: "unverified",
              quotaStatus: "unverified",
              timeoutStatus: "none",
              handoffMode: "assisted_mcp_later",
              reason:
                "Claude Desktop (Free) is separate from optional Claude Code CLI. Assisted handoff / MCP experiment planned later.",
            };
          }
          return {
            ...p,
            discoveryStatus: p.detected ? "detected" : "missing",
            authStatus: p.id === "claude-cli" ? "not_configured" : "unverified",
            liveStatus: "unverified",
            quotaStatus: "unverified",
            timeoutStatus: "none",
            handoffMode: "none",
          };
        });

        return successResponse(parsed.id, {
          probedAt: opencodeProbe.probedAt,
          providers,
          ollama: ollamaProbe,
          diagnostics: opencodeProbe.diagnostics,
          optionalCloudAdapters: getCloudDraftAdapterSpecs(),
          connectors: RELAY_CONNECTORS,
        });
      }

      if (parsed.method === "prompt.run") {
        const parsedParams = RunPromptParamsSchema.safeParse(parsed.params);
        if (!parsedParams.success) {
          return errorResponse(
            parsed.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "Invalid prompt.run parameters. Only agents 'opencode' and 'ollama' with a bounded text prompt are accepted.",
          );
        }

        const p = parsedParams.data;
        if (p.agent === "ollama") {
          const store = getStore();
          const sessionId = p.sessionId ?? `local-${Date.now()}`;
          let messages: ChatMessage[] = [];
          if (store) {
            store.upsertSession({
              id: sessionId,
              title: p.prompt.slice(0, 72),
              activeProvider: "ollama",
              activeModel: p.modelId,
            });
            messages = store
              .getMessages(sessionId)
              .map((m) => ({ role: m.role, content: m.content }));
          }
          messages.push({ role: "user", content: p.prompt });
          if (store) {
            store.appendMessage({
              sessionId,
              role: "user",
              content: p.prompt,
              provider: "ollama",
              modelId: p.modelId,
            });
          }

          const result = await ollamaRunner.runChat({
            requestId: p.requestId,
            modelId: p.modelId,
            messages,
            sessionId,
            timeoutMs: p.timeoutMs,
          });

          if (store) {
            store.appendMessage({
              sessionId,
              role: "assistant",
              content: result.output || result.error || "",
              provider: "ollama",
              modelId: p.modelId,
              outcome: result.status,
              errorCode: result.errorCode,
              durationMs: result.durationMs,
              tokensJson: result.tokens ? JSON.stringify(result.tokens) : null,
            });
          }
          return successResponse(parsed.id, result);
        }

        const result = await runner.runPrompt({
          ...p,
          agent: "opencode",
        });
        const classification = classifyOpenCodeError(result.errorCode, result.error);
        lastOpenCode = result.status === "completed" && result.output.trim() ? "responded" :
          classification === "explicit_quota" || classification === "unknown_timeout"
            ? classification : "unverified";
        return successResponse(parsed.id, result);
      }

      if (parsed.method === "workflow.run") {
        // The native host kills the worker after 90s. Reserve time for SQLite and IPC.
        const deadline = performance.now() + 80_000;
        const p = (parsed.params as Record<string, unknown> | undefined) ?? {};
        const store = getStore();
        const simulatedOutage = (
          ["none", "quota_exhausted", "worker_outage", "timeout"].includes(
            String(p.simulatedOutage ?? "none"),
          )
            ? String(p.simulatedOutage ?? "none")
            : "none"
        ) as SimulatedOutage;

        let graph: WorkflowGraph | undefined;
        if (p.graph !== undefined) {
          const validated = validateWorkflowDraft(p.graph);
          if (!validated.valid || !validated.graph) {
            return errorResponse(
              parsed.id,
              JSON_RPC_ERRORS.INVALID_PARAMS,
              `Invalid workflow graph: ${validated.errors.join("; ")}`,
            );
          }
          graph = validated.graph;
        }

        const fixtureCode =
          typeof p.fixtureCode === "string" && p.fixtureCode.trim()
            ? p.fixtureCode
            : DEFAULT_BUGGY_SHIPPING_FIXTURE;
        const discountRule =
          typeof p.discountRule === "string" && p.discountRule.trim()
            ? p.discountRule
            : DEFAULT_APPROVED_DISCOUNT_RULE;
        const backupModel =
          typeof p.backupModel === "string" && p.backupModel.trim()
            ? p.backupModel
            : PREFERRED_OLLAMA_MODEL;

        const useLiveOllama = Boolean(p.useLiveOllama);
        let backupAvailable = Boolean(p.backupAvailable ?? true);
        let generateFix:
          | ((ctx: {
            provider: "opencode" | "ollama";
            modelId: string;
            attempt: number;
            previousFeedback?: string;
            contextPreview: { fixtureSnippet: string; approvedRule: string };
          }) => Promise<string>)
          | undefined;

        if (useLiveOllama) {
          const olProbe = await probeOllama({
            fetchFn: options.ollamaOptions?.fetchFn,
            baseUrl: options.ollamaOptions?.baseUrl,
          });
          backupAvailable = olProbe.reachable && olProbe.models.some((m) => m.name === backupModel);
          // Keep live requests distinct from fixtures even when the probe fails.
          generateFix = async (ctx) => {
            if (ctx.provider !== "ollama") {
              throw new Error("OpenCode live review is unavailable in this workflow.");
            }
            if (!backupAvailable || !p.userApprovedFailover) {
              throw new Error("Local failover needs an available model and explicit approval.");
            }
            const prompt = ctx.previousFeedback
              ? `Previous attempt failed deterministic tests: ${ctx.previousFeedback}\nReturn ONLY the corrected JS function freeShipping(totalCents, discountCents) in a fenced js code block implementing: ${ctx.contextPreview.approvedRule}`
              : `Review this synthetic shipping helper and return the corrected JS function freeShipping(totalCents, discountCents) in a fenced js code block.\nFixture:\n${ctx.contextPreview.fixtureSnippet}\nRule:\n${ctx.contextPreview.approvedRule}`;
            const remaining = Math.floor(deadline - performance.now());
            if (remaining < 1000) throw new Error("Workflow deadline reached before local inference.");
            const res = await ollamaRunner.runChat({
              requestId: `wf-${Date.now()}-${ctx.attempt}`,
              modelId: ctx.modelId,
              messages: [{ role: "user", content: prompt }],
              timeoutMs: Math.min(60_000, remaining),
            });
            if (res.status !== "completed") {
              throw new Error(res.error ?? "Local Ollama failed during workflow run.");
            }
            return res.output;
          };
        }

        const outcome = await runShippingWorkflow(
          store,
          {
            workflowId:
              typeof p.workflowId === "string" && p.workflowId
                ? p.workflowId
                : "shipping-policy-demo",
            fixtureCode,
            discountRule,
            primaryProvider: "opencode",
            backupProvider: "ollama",
            backupModel,
            backupAvailable,
            userApprovedFailover: Boolean(p.userApprovedFailover),
            simulatedOutage,
            requestedAction:
              typeof p.requestedAction === "string" ? p.requestedAction : "",
            humanApprovedAction: Boolean(p.humanApprovedAction),
            gitSnapshotHash:
              typeof p.gitSnapshotHash === "string"
                ? p.gitSnapshotHash
                : hashRevision({ fixtureCode, discountRule }),
            currentGitHash:
              typeof p.currentGitHash === "string" ? p.currentGitHash : undefined,
            simulatePendingSideEffect: Boolean(p.simulatePendingSideEffect),
            maxRetries:
              typeof p.maxRetries === "number" ? p.maxRetries : undefined,
            maxCorrectionLoops:
              typeof p.maxCorrectionLoops === "number"
                ? p.maxCorrectionLoops
                : undefined,
            generateFix,
          },
          graph,
        );
        return successResponse(parsed.id, {
          ...outcome,
          dbPath: store.dbPath,
          checkpoints: store.listCheckpoints(outcome.workflowId),
          actions: store.listActions(outcome.workflowId),
          evidence: store.listEvidence(outcome.workflowId),
          events: store.listEvents(60, outcome.workflowId),
        });
      }

      if (parsed.method === "workspace.runTests") {
        const p = reqParamsAsRecord(parsed.params);
        if (typeof p.rootDir !== "string" || typeof p.commandId !== "string") {
          return errorResponse(
            parsed.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "workspace.runTests requires rootDir and commandId.",
          );
        }
        const res = await runApprovedProjectTest(p.rootDir.trim(), {
          commandId: p.commandId as ApprovedTestCommandId,
          scriptRelPath: typeof p.scriptRelPath === "string" ? p.scriptRelPath : undefined,
          timeoutMs: typeof p.timeoutMs === "number" ? p.timeoutMs : undefined,
          store: getStore(),
          workflowId: typeof p.workflowId === "string" ? p.workflowId : undefined,
        });
        return successResponse(parsed.id, res);
      }

      if (parsed.method === "externalCli.run") {
        const p = reqParamsAsRecord(parsed.params);
        const provider = String(p.provider ?? "") as ExternalCliProvider;
        if (!["opencode", "codex", "claude-code"].includes(provider)) {
          return errorResponse(parsed.id, JSON_RPC_ERRORS.INVALID_PARAMS, "externalCli.run requires provider opencode | codex | claude-code.");
        }
        if (typeof p.projectRoot !== "string" || typeof p.worktreePath !== "string" || typeof p.prompt !== "string" || typeof p.modelId !== "string") {
          return errorResponse(parsed.id, JSON_RPC_ERRORS.INVALID_PARAMS, "externalCli.run requires projectRoot, worktreePath, modelId, and prompt.");
        }
        const role = (["manager", "builder", "reviewer"].includes(String(p.role)) ? String(p.role) : "builder") as
          | "manager"
          | "builder"
          | "reviewer";
        const runId = typeof p.runId === "string" && p.runId ? p.runId : `extcli-${Date.now()}`;
        const res = await externalCliRunner.run(getStore(), {
          runId,
          taskId: typeof p.taskId === "string" && p.taskId ? p.taskId : runId,
          projectRoot: p.projectRoot.trim(),
          worktreeId: typeof p.worktreeId === "string" && p.worktreeId.trim() ? p.worktreeId.trim() : undefined,
          worktreePath: p.worktreePath.trim(),
          role,
          provider,
          modelId: p.modelId.trim(),
          prompt: p.prompt.trim(),
          // Fail-closed: only explicit boolean true enables paid/subscription routes.
          userOptInPaidOrSubscription: p.userOptInPaidOrSubscription === true,
          pinned: p.pinned === true,
          timeoutMs: typeof p.timeoutMs === "number" ? p.timeoutMs : undefined,
          onChunk: (chunk) => {
            options.onNotification?.({
              jsonrpc: "2.0",
              method: "prompt_event",
              params: {
                requestId: runId,
                agent: provider,
                type: "delta",
                text: chunk,
                timestamp: new Date().toISOString(),
              },
            });
          },
        });
        return successResponse(parsed.id, res);
      }

      if (parsed.method === "acp.dispatch") {
        const p = reqParamsAsRecord(parsed.params);
        // A shared task runs in the background; ide.share.list reports its progress.
        if (typeof p.shareId === "string") {
          const { ok, error } = ideAutoRunner.start(getStore(), p.shareId, {
            modelId: typeof p.modelId === "string" && p.modelId.trim() ? p.modelId.trim() : undefined,
            rework: typeof p.reworkOf === "string" && typeof p.feedback === "string" && p.feedback.trim() ? { proposalId: p.reworkOf, feedback: p.feedback.trim() } : undefined,
          });
          return successResponse(parsed.id, { ok, error });
        }
        if (typeof p.projectRoot !== "string" || typeof p.worktreePath !== "string" || typeof p.prompt !== "string") {
          return errorResponse(parsed.id, JSON_RPC_ERRORS.INVALID_PARAMS, "acp.dispatch requires projectRoot, worktreePath, and prompt.");
        }
        const role = (["manager", "builder", "reviewer"].includes(String(p.role)) ? String(p.role) : "builder") as
          | "manager"
          | "builder"
          | "reviewer";
        const res = await acpManager.dispatchTask(getStore(), {
          runId: typeof p.runId === "string" && p.runId ? p.runId : `acp-${Date.now()}`,
          taskId: typeof p.taskId === "string" && p.taskId ? p.taskId : `acp-task-${Date.now()}`,
          projectRoot: p.projectRoot.trim(),
          worktreeId: typeof p.worktreeId === "string" && p.worktreeId.trim() ? p.worktreeId.trim() : undefined,
          worktreePath: p.worktreePath.trim(),
          role,
          modelId: typeof p.modelId === "string" && p.modelId.trim() ? p.modelId.trim() : undefined,
          prompt: p.prompt.trim(),
          timeoutMs: typeof p.timeoutMs === "number" ? p.timeoutMs : undefined,
        });
        return successResponse(parsed.id, res);
      }

      if (parsed.method === "cli.adapters") {
        const olProbe = await probeOllama({
          fetchFn: options.ollamaOptions?.fetchFn,
          baseUrl: options.ollamaOptions?.baseUrl,
        });
        const ocRt = runner.getRuntimeStatus();
        return successResponse(parsed.id, {
          adapters: buildCliAdapterCatalog({
            ollamaReady: olProbe.reachable && olProbe.models.length > 0,
            ollamaModels: olProbe.models.map((m) => m.name),
            opencodeRuntime: ocRt,
          }),
        });
      }

      if (parsed.method === "opencode.checkAvailability") {
        const p = reqParamsAsRecord(parsed.params);
        const res = await runner.checkAvailability({
          modelId: typeof p.modelId === "string" && p.modelId.trim() ? p.modelId.trim() : "opencode/deepseek-v4.1-flash-free",
          timeoutMs: typeof p.timeoutMs === "number" ? p.timeoutMs : 25_000,
          requestId: typeof p.requestId === "string" && p.requestId.trim() ? p.requestId.trim() : undefined,
          allowLiveProbe: p.allowLiveProbe !== false,
        });
        return successResponse(parsed.id, res);
      }

      if (parsed.method === "groq.checkModels") {
        // Read-only authenticated list access check ONLY — never claims generation works.
        const checkedAt = new Date().toISOString();
        const apiKey = loadScopedApiKey("GROQ_API_KEY");
        if (!apiKey) {
          return successResponse(parsed.id, {
            ok: false,
            configured: false,
            status: 0,
            modelCount: 0,
            hasTargetModel: false,
            generationVerified: false,
            checkedAt,
            error: "GROQ_API_KEY not configured.",
          });
        }
        try {
          const fetchFn = options.ollamaOptions?.fetchFn ?? fetch;
          const r = await fetchFn("https://api.groq.com/openai/v1/models", {
            method: "GET",
            headers: { authorization: `Bearer ${apiKey}` },
            signal: AbortSignal.timeout(10_000),
          });
          const body = await r.text();
          let ids: string[] = [];
          try {
            const j = JSON.parse(body) as { data?: Array<{ id?: unknown }> };
            ids = (j.data ?? []).map((x) => (typeof x?.id === "string" ? x.id : "")).filter(Boolean);
          } catch {
            // Non-JSON error body handled below.
          }
          return successResponse(parsed.id, {
            ok: r.ok,
            configured: true,
            status: r.status,
            modelCount: ids.length,
            hasTargetModel: ids.includes("openai/gpt-oss-120b"),
            generationVerified: false,
            checkedAt,
            error: r.ok
              ? null
              : r.status === 401
                ? "HTTP 401: invalid/rejected API key."
                : r.status === 403
                  ? "HTTP 403: access/network forbidden (distinct from 401 key error)."
                  : r.status === 429
                    ? "HTTP 429: rate/quota limit reached."
                    : redactSecrets(body, [apiKey]).slice(0, 180) || r.statusText,
          });
        } catch (err) {
          return successResponse(parsed.id, {
            ok: false,
            configured: true,
            status: 0,
            modelCount: 0,
            hasTargetModel: false,
            generationVerified: false,
            checkedAt,
            error: redactSecrets(err instanceof Error ? err.message : String(err), [apiKey]).slice(0, 180),
          });
        }
      }

      if (parsed.method === "adapters.matrix") {
        const olProbe = await probeOllama({
          fetchFn: options.ollamaOptions?.fetchFn,
          baseUrl: options.ollamaOptions?.baseUrl,
        });
        const ocProbe = await runner.probeProviders();
        const oc = ocProbe.providers.find((x) => x.id === "opencode");
        return successResponse(parsed.id, {
          adapters: buildAdapterMatrix({
            ollamaReady: olProbe.reachable && olProbe.models.length > 0,
            opencodeVersion: oc?.version ?? null,
            opencodeFreeCount: oc?.models?.length ?? 0,
            opencodeRuntime: runner.getRuntimeStatus(),
            store: getStore(),
          }),
        });
      }

      if (parsed.method === "ide.agents") {
        const p = reqParamsAsRecord(parsed.params);
        const olProbe = await probeOllama({
          fetchFn: options.ollamaOptions?.fetchFn,
          baseUrl: options.ollamaOptions?.baseUrl,
        });
        const mcpServerScript = path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          "mcpServer.js",
        );
        return successResponse(
          parsed.id,
          buildIdeAgentCatalog({
            ollamaReady: olProbe.reachable && olProbe.models.length > 0,
            ollamaModels: olProbe.models.map((m) => m.name),
            mcpServerScript,
            store: getStore(),
            customEndpointUrl: typeof p.customEndpointUrl === "string" ? p.customEndpointUrl : null,
            customModelId: typeof p.customModelId === "string" ? p.customModelId : null,
          }),
        );
      }

      if (parsed.method === "workspace.applyAndRepair") {
        const p = reqParamsAsRecord(parsed.params);
        if (typeof p.rootDir !== "string" || !Array.isArray(p.edits)) {
          return errorResponse(
            parsed.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "workspace.applyAndRepair requires rootDir and edits[].",
          );
        }
        let teamConfig = buildDefaultTeamConfig();
        if (p.teamConfig !== undefined) {
          const parsedCfg = TeamConfigSchema.safeParse(p.teamConfig);
          if (!parsedCfg.success) {
            return errorResponse(parsed.id, JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid teamConfig.");
          }
          teamConfig = parsedCfg.data;
        }
        const res = await teamOrchestrator.applyAndRepairWorkspace(getStore(), {
          runId: typeof p.runId === "string" && p.runId ? p.runId : `repair-${Date.now()}`,
          rootDir: p.rootDir.trim(),
          worktreeId: typeof p.worktreeId === "string" && p.worktreeId.trim() ? p.worktreeId.trim() : undefined,
          goal: typeof p.goal === "string" ? p.goal : "Apply approved patch and pass tests",
          edits: p.edits as PatchFileEdit[],
          humanApproved: p.humanApproved === true,
          commandId: (typeof p.commandId === "string" ? p.commandId : "node-test") as ApprovedTestCommandId,
          scriptRelPath: typeof p.scriptRelPath === "string" ? p.scriptRelPath : undefined,
          maxRepairRounds: typeof p.maxRepairRounds === "number" ? Math.min(Math.max(Math.round(p.maxRepairRounds), 0), 2) : 2,
          teamConfig,
          timeoutMsPerCall: typeof p.timeoutMsPerCall === "number" ? p.timeoutMsPerCall : undefined,
          simulateInterruptAfterFirstEdit: Boolean(p.simulateInterruptAfterFirstEdit),
        });
        return successResponse(parsed.id, res);
      }

      if (parsed.method === "team.recover") {
        const p = reqParamsAsRecord(parsed.params);
        if (typeof p.worktreeId !== "string" || !p.worktreeId.trim()) {
          return errorResponse(parsed.id, JSON_RPC_ERRORS.INVALID_PARAMS, "team.recover requires worktreeId.");
        }
        let teamConfig = buildDefaultTeamConfig();
        if (p.teamConfig !== undefined) {
          const parsedCfg = TeamConfigSchema.safeParse(p.teamConfig);
          if (!parsedCfg.success) {
            return errorResponse(parsed.id, JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid teamConfig.");
          }
          teamConfig = parsedCfg.data;
        }
        const res = await teamOrchestrator.recoverInterruptedTask(getStore(), {
          runId: typeof p.runId === "string" && p.runId ? p.runId : `recover-${Date.now()}`,
          worktreeId: p.worktreeId.trim(),
          crashedSessionId: typeof p.crashedSessionId === "string" && p.crashedSessionId ? p.crashedSessionId : undefined,
          allowSameModelFallback: typeof p.allowSameModelFallback === "boolean" ? p.allowSameModelFallback : true,
          maxRetries: typeof p.maxRetries === "number" ? p.maxRetries : undefined,
          teamConfig,
          timeoutMsPerCall: typeof p.timeoutMsPerCall === "number" ? p.timeoutMsPerCall : undefined,
        });
        return successResponse(parsed.id, res);
      }

      if (parsed.method === "parallel.run") {
        const p = reqParamsAsRecord(parsed.params);
        const goal = typeof p.goal === "string" ? p.goal.trim() : "";
        const projectRoot = typeof p.projectRoot === "string" ? p.projectRoot.trim() : "";
        if (!goal || !projectRoot) {
          return errorResponse(
            parsed.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "parallel.run requires non-empty goal and projectRoot.",
          );
        }
        let teamConfig = buildDefaultTeamConfig();
        if (p.teamConfig !== undefined) {
          const parsedCfg = TeamConfigSchema.safeParse(p.teamConfig);
          if (!parsedCfg.success) {
            return errorResponse(parsed.id, JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid teamConfig.");
          }
          teamConfig = parsedCfg.data;
        }
        const authorizedProviders = Array.isArray(p.authorizedProviders)
          ? p.authorizedProviders.filter((x): x is "codex" | "claude-code" => x === "codex" || x === "claude-code")
          : [];
        const subtasks = Array.isArray(p.subtasks)
          ? (p.subtasks as ParallelSubtaskInput[])
          : undefined;
        const result = await parallelRunner.run(getStore(), {
          runId: typeof p.runId === "string" && p.runId ? p.runId : undefined,
          goal,
          projectRoot,
          subtasks,
          teamConfig,
          commandId: (typeof p.commandId === "string" ? p.commandId : "node-test") as ApprovedTestCommandId,
          scriptRelPath: typeof p.scriptRelPath === "string" ? p.scriptRelPath : undefined,
          runBaselineTest: p.runBaselineTest === true,
          runReviewer: p.runReviewer !== false,
          requireZeroCost: typeof p.requireZeroCost === "boolean" ? p.requireZeroCost : true,
          authorizedProviders,
          timeoutMsPerCall: typeof p.timeoutMsPerCall === "number" ? p.timeoutMsPerCall : undefined,
        });
        return successResponse(parsed.id, result);
      }

      if (parsed.method === "team.run") {
        const p = reqParamsAsRecord(parsed.params);
        const goal = typeof p.goal === "string" ? p.goal.trim() : "";
        if (!goal) {
          return errorResponse(
            parsed.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            "team.run requires a non-empty goal.",
          );
        }
        let teamConfig = buildDefaultTeamConfig();
        if (p.teamConfig !== undefined) {
          const parsedCfg = TeamConfigSchema.safeParse(p.teamConfig);
          if (!parsedCfg.success) {
            return errorResponse(
              parsed.id,
              JSON_RPC_ERRORS.INVALID_PARAMS,
              "Invalid teamConfig.",
            );
          }
          teamConfig = parsedCfg.data;
        }
        const simRaw = String(p.simulateFailRole ?? "none");
        const simulateFailRole = (
          ["none", "manager", "builder", "reviewer"].includes(simRaw)
            ? simRaw
            : "none"
        ) as "none" | "manager" | "builder" | "reviewer";

        const authorizedProviders = Array.isArray(p.authorizedProviders)
          ? p.authorizedProviders.filter((x): x is "codex" | "claude-code" => x === "codex" || x === "claude-code")
          : [];

        const result = await teamOrchestrator.runTeam(getStore(), {
          runId: typeof p.runId === "string" && p.runId ? p.runId : undefined,
          goal,
          projectRoot:
            typeof p.projectRoot === "string" && p.projectRoot.trim()
              ? p.projectRoot.trim()
              : undefined,
          worktreeId:
            typeof p.worktreeId === "string" && p.worktreeId.trim()
              ? p.worktreeId.trim()
              : undefined,
          teamConfig,
          workspaceHint:
            typeof p.workspaceHint === "string" && p.workspaceHint
              ? p.workspaceHint
              : undefined,
          assistedBuilderLabel:
            typeof p.assistedBuilderLabel === "string" && p.assistedBuilderLabel.trim()
              ? p.assistedBuilderLabel.trim()
              : undefined,
          simulateCrashBeforeApply: Boolean(p.simulateCrashBeforeApply),
          simulateFailRole,
          requireZeroCost: typeof p.requireZeroCost === "boolean" ? p.requireZeroCost : true,
          authorizedProviders,
          timeoutMsPerCall:
            typeof p.timeoutMsPerCall === "number"
              ? p.timeoutMsPerCall
              : undefined,
        });
        return successResponse(parsed.id, result);
      }

      if (parsed.method === "draft.generate") {
        const p = (reqParamsAsRecord(parsed.params));
        const provider = String(p.provider ?? "template") as DraftProviderId;
        if (!["template", "ollama", "gemini-flash", "groq-gpt-oss"].includes(provider)) {
          return errorResponse(
            parsed.id,
            JSON_RPC_ERRORS.INVALID_PARAMS,
            `Unsupported draft provider "${provider}". OpenRouter is disallowed.`,
          );
        }
        const draftRes = await generateWorkflowDraft({
          prompt: typeof p.prompt === "string" ? p.prompt : "",
          provider,
          ollamaBaseUrl: options.ollamaOptions?.baseUrl,
          ollamaModel:
            typeof p.ollamaModel === "string" && p.ollamaModel
              ? p.ollamaModel
              : PREFERRED_OLLAMA_MODEL,
          fetchFn: options.ollamaOptions?.fetchFn,
        });
        return successResponse(parsed.id, draftRes);
      }

      return handleSyncRequest(parsed);
    } catch (err) {
      const message = redactSecrets(
        err instanceof Error ? err.message : "Unexpected worker error.",
      );
      emitDiagnostic(makeWorkerDiagnostic("error", "worker_error", message));
      return errorResponse(parsed.id, JSON_RPC_ERRORS.INTERNAL_ERROR, message);
    }
  };

  return {
    handleLine,
    handleLineAsync,
    cancelAll,
    emitReady: () => {
      emitDiagnostic(
        makeWorkerDiagnostic(
          "info",
          "worker_ready",
          `Relay worker ready (pid ${options.discoveryOptions?.pid ?? process.pid}, Node ${options.discoveryOptions?.nodeVersion ?? process.version}).`,
        ),
      );
    },
  };
}

function reqParamsAsRecord(params: unknown): Record<string, unknown> {
  return params && typeof params === "object"
    ? (params as Record<string, unknown>)
    : {};
}

export function startStdioWorker(): void {
  let shuttingDown = false;

  const writeMessage = (msg: WorkerOutgoingMessage) => {
    try {
      process.stdout.write(`${JSON.stringify(msg)}\n`);
    } catch {
      // Parent closed stdout; exit cleanly on close.
    }
  };

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  const exitCleanly = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    handler.cancelAll();
    rl.close();
    // Allow stdout flush before exiting.
    setImmediate(() => process.exit(0));
  };

  const handler = createWorkerHandler({
    onNotification: (note) => writeMessage(note),
    onShutdownRequested: () => {
      // Flush response line first, then close.
      setImmediate(exitCleanly);
    },
  });

  handler.emitReady();

  rl.on("line", (line) => {
    if (shuttingDown) {
      return;
    }
    // Dispatch concurrently so prompt.cancel arrives immediately while prompt.run streams.
    void handler.handleLineAsync(line).then((response) => {
      if (response) {
        writeMessage(response);
      }
    });
  });

  rl.on("close", () => {
    exitCleanly();
  });

  process.stdin.on("end", exitCleanly);
  process.on("SIGTERM", exitCleanly);
  process.on("SIGINT", exitCleanly);
}

function isMainModule(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  const currentFile = path.resolve(fileURLToPath(import.meta.url));
  const invokedFile = path.resolve(process.argv[1]);
  // Rust canonicalize() returns a namespaced Windows path while Node normalizes import.meta.url.
  return path.toNamespacedPath(currentFile) === path.toNamespacedPath(invokedFile);
}

if (isMainModule()) {
  startStdioWorker();
}
