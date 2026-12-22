import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ScopedKeyLoaderOptions } from "./envLoader.js";
import type { ExternalCliRunner } from "./externalCliRunner.js";
import { DEFAULT_OLLAMA_BASE_URL, type FetchLike } from "./ollama.js";
import type { OpenCodeRunner } from "./opencode.js";
import {
  assignEmployeeForSubtask,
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
import { SessionSupervisor } from "./sessions.js";
import { hashRevision, type RelayStore, type StoredWorkflow } from "./store.js";
import {
  buildDefaultTeamConfig,
  callSingleTarget,
  extractProposedFileEdits,
  type TeamConfig,
  type TeamEvent,
  type TeamRoleId,
} from "./teamEngine.js";
import {
  applyApprovedWorktreeToMain,
  buildCombinedCandidate,
  createIsolatedWorktree,
  detectWorktreeConflicts,
  getWorktreeDiff,
  hashCandidate,
  inspectGitRepo,
  type ApplyWorktreeResult,
  type ConflictReport,
  type ManagedWorktree,
} from "./worktrees.js";
import {
  runApprovedProjectTest,
  scanWorkspaceContext,
  validateRelPath,
  type ApprovedTestCommandId,
  type ProjectTestResult,
} from "./workspace.js";

/** Hard concurrency bound for Stage 5 parallel development. */
export const MAX_PARALLEL_WORKERS = 2;

export interface ParallelSubtaskInput {
  id: string;
  title: string;
  role: "manager" | "builder" | "reviewer";
  dependsOn?: string[];
  allowedCandidateIds?: string[];
  acceptanceCheck?: string;
  /** Optional hint naming the target file(s) this worker owns (shown in prompt, never forced). */
  targetFiles?: string[];
  /** Optional explicit employee preference for this subtask (e.g. cross-provider parallel runs). */
  preferredCandidateId?: string;
  /** When true, refuse silent substitution if preferredCandidateId is unavailable. */
  pinned?: boolean;
  requiresWriter?: boolean;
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
  status:
    | "completed"
    | "failed"
    | "cancelled"
    | "paused_no_eligible_route"
    | "skipped";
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

export type ParallelRunStatus =
  | "awaiting_merge_approval"
  | "conflict_needs_resolution"
  | "paused_stale"
  | "paused_no_eligible_route"
  | "cancelled"
  | "failed";

export interface ParallelRunResult {
  runId: string;
  goal: string;
  projectRoot: string;
  mode: "parallel_worktrees" | "sequential_fallback";
  concurrencyLimit: number;
  maxObservedConcurrency: number;
  baseHeadSha: string | null;
  mainTouched: false;
  status: ParallelRunStatus;
  sameModelRoles: boolean;
  /** True ONLY when >=2 completed writer subtasks ran on genuinely distinct providers (never same-model or fallback). */
  crossProviderParallel: boolean;
  distinctBuilderProviders: string[];
  /** Wall-clock overlap in ms between concurrent writer subtasks (0 if sequential). */
  concurrencyOverlapMs: number;
  fallbackOccurred: boolean;
  plan: ValidatedPlan;
  workers: ParallelWorkerRecord[];
  routingDecisions: EmployeeAssignmentDecision[];
  memoryUsed: StoredProjectMemory[];
  memoryExcludedConflicts: Array<{ topicKey: string; entryIds: string[]; reason: string }>;
  conflictReport: ConflictReport | null;
  candidatePath: string | null;
  candidateHash: string | null;
  includedFiles: string[];
  baselineTestResult: ProjectTestResult | null;
  combinedTestResult: ProjectTestResult | null;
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

export interface ParallelRunRequest {
  runId?: string;
  goal: string;
  projectRoot: string;
  /** Optional explicit subtasks (e.g. 2 parallel module builders + dependent integration/review). */
  subtasks?: ParallelSubtaskInput[];
  teamConfig?: TeamConfig;
  commandId?: ApprovedTestCommandId;
  scriptRelPath?: string;
  runBaselineTest?: boolean;
  runReviewer?: boolean;
  /** Enforces strict zero-cost routing (default true; prevents silent spending). */
  requireZeroCost?: boolean;
  /** Per-run, provider-specific authorization (default [] = OFF). */
  authorizedProviders?: Array<"codex" | "claude-code">;
  /** Optional candidate pool override (deterministic unit tests only; never exposed over RPC). */
  candidatePoolOverride?: EmployeeCandidate[];
  /** Optional per-subtask CLI fixture overrides (deterministic unit tests only; never exposed over RPC). */
  externalCliFixtures?: Partial<
    Record<"codex" | "claude-code", { command: string; args: string[]; label: string }>
  >;
  /** Optional per-subtask call override (unit tests only; never exposed over RPC). */
  subtaskInvoker?: (ctx: {
    subtask: PlanSubtask;
    candidate: EmployeeCandidate;
    worktree: ManagedWorktree | null;
    dependencyOutputs: Record<string, string>;
    signal: AbortSignal;
    onChunk: (chunk: string) => void;
  }) => Promise<{ text: string }>;
  timeoutMsPerCall?: number;
}

export interface ParallelRunnerOptions {
  supervisor?: SessionSupervisor;
  fetchFn?: FetchLike;
  ollamaBaseUrl?: string;
  opencodeRunner?: OpenCodeRunner;
  externalCliRunner?: ExternalCliRunner;
  loaderOptions?: ScopedKeyLoaderOptions;
  candidatePoolProvider?: (
    store: RelayStore,
    config: TeamConfig,
    opts: {
      authorizedProviders?: ReadonlyArray<"codex" | "claude-code">;
      externalCliFixtures?: Partial<
        Record<"codex" | "claude-code", { command: string; args: string[]; label: string }>
      >;
    },
  ) => Promise<EmployeeCandidate[]>;
  now?: () => Date;
  onTeamEvent?: (event: TeamEvent) => void;
}

function parseReviewVerdict(text: string): "approved" | "changes_requested" {
  const upper = text.toUpperCase();
  if (/\bVERDICT\s*:\s*CHANGES_REQUESTED\b/.test(upper)) return "changes_requested";
  return /\bVERDICT\s*:\s*APPROVED\b/.test(upper) ? "approved" : "changes_requested";
}

function writeProposedEditsToDir(
  targetDir: string,
  edits: ReadonlyArray<{ relPath: string; newContent: string }>,
): string[] {
  const written: string[] = [];
  for (const edit of edits) {
    const { absPath, relPath } = validateRelPath(targetDir, edit.relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, edit.newContent, "utf8");
    written.push(relPath);
  }
  return written;
}

export class ParallelRunner {
  private readonly supervisor: SessionSupervisor;
  private readonly fetchFn: FetchLike;
  private readonly ollamaBaseUrl: string;
  private readonly opencodeRunner?: OpenCodeRunner;
  private readonly externalCliRunner?: ExternalCliRunner;
  private readonly loaderOptions?: ScopedKeyLoaderOptions;
  private readonly candidatePoolProvider?: ParallelRunnerOptions["candidatePoolProvider"];
  private readonly now: () => Date;
  private readonly onTeamEvent?: (event: TeamEvent) => void;
  private readonly activeRuns = new Map<
    string,
    { ctrl: AbortController; sessions: Array<{ taskId: string; sessionId: string }> }
  >();

  constructor(options: ParallelRunnerOptions = {}) {
    this.supervisor = options.supervisor ?? new SessionSupervisor();
    this.fetchFn = options.fetchFn ?? fetch;
    this.ollamaBaseUrl = options.ollamaBaseUrl ?? DEFAULT_OLLAMA_BASE_URL;
    this.opencodeRunner = options.opencodeRunner;
    this.externalCliRunner = options.externalCliRunner;
    this.loaderOptions = options.loaderOptions;
    this.candidatePoolProvider = options.candidatePoolProvider;
    this.now = options.now ?? (() => new Date());
    this.onTeamEvent = options.onTeamEvent;
  }

  cancel(runId: string): boolean {
    const entry = this.activeRuns.get(runId);
    if (!entry) return false;
    entry.ctrl.abort();
    for (const s of entry.sessions) {
      this.supervisor.fenceWriter(s.taskId, s.sessionId);
    }
    return true;
  }

  cancelAll(): void {
    for (const runId of Array.from(this.activeRuns.keys())) {
      this.cancel(runId);
    }
  }

  async run(store: RelayStore, request: ParallelRunRequest): Promise<ParallelRunResult> {
    const startedDate = this.now();
    const startedAt = startedDate.toISOString();
    const runId = request.runId ?? `par-${startedDate.getTime()}-${Math.random().toString(36).slice(2, 6)}`;
    const goal = request.goal.trim();
    const config = request.teamConfig ?? buildDefaultTeamConfig();
    const timeoutMs = Math.min(Math.max(request.timeoutMsPerCall ?? 60_000, 1_500), 120_000);
    const commandId: ApprovedTestCommandId = request.commandId ?? "node-test";
    const requireZeroCost = request.requireZeroCost ?? true;

    const cleanProjectRoot = request.projectRoot.trim().replace(/^\\\\\?\\/, "");
    if (!cleanProjectRoot || !existsSync(cleanProjectRoot)) {
      throw new Error(`Project folder does not exist: ${cleanProjectRoot}`);
    }
    store.upsertProject(cleanProjectRoot);

    const gitInfo = inspectGitRepo(cleanProjectRoot);
    const baseHeadSha = gitInfo.headSha;
    const isGitCapable = gitInfo.isGitRepo && Boolean(baseHeadSha);

    const controller = new AbortController();
    const activeEntry = { ctrl: controller, sessions: [] as Array<{ taskId: string; sessionId: string }> };
    this.activeRuns.set(runId, activeEntry);

    const emit = (ev: Omit<TeamEvent, "runId" | "timestamp">) => {
      this.onTeamEvent?.({
        runId,
        timestamp: this.now().toISOString(),
        ...ev,
      });
    };

    const candidatePool =
      request.candidatePoolOverride ??
      (this.candidatePoolProvider
        ? await this.candidatePoolProvider(store, config, {
            authorizedProviders: request.authorizedProviders,
            externalCliFixtures: request.externalCliFixtures,
          })
        : []);
    const knownIds = candidatePool.map((c) => c.id);
    if (knownIds.length === 0) {
      this.activeRuns.delete(runId);
      throw new Error("No employee candidates available for parallel run.");
    }

    // Splitting a goal is the Brain's job. Inventing "part A" and "part B" here would only look like planning.
    if (!request.subtasks?.length) {
      this.activeRuns.delete(runId);
      throw new Error("parallel.run needs explicit subtasks. Use project.start to have the Brain plan the goal.");
    }
    const rawSubtasks = request.subtasks;

    const planCandidateObj = {
      goalSummary: goal.slice(0, 220),
      subtasks: rawSubtasks.slice(0, 4).map((st) => ({
        id: st.id,
        title: st.title,
        role: st.role,
        dependsOn: st.dependsOn ?? [],
        allowedCandidateIds:
          st.allowedCandidateIds && st.allowedCandidateIds.length > 0
            ? st.allowedCandidateIds.slice(0, 6)
            : knownIds.slice(0, 6),
        acceptanceCheck: st.acceptanceCheck ?? `Complete subtask ${st.id} inside isolated worktree`,
        requiresWriter: st.requiresWriter ?? st.role === "builder",
      })),
    };
    const validated = validateBrainPlan(planCandidateObj, { knownCandidateIds: knownIds });
    if (!validated.valid) {
      this.activeRuns.delete(runId);
      throw new Error(`Invalid parallel plan: ${validated.error}`);
    }
    const plan = validated.plan;
    const targetFilesBySubtask = new Map<string, string[]>();
    const preferredBySubtask = new Map<string, string>();
    const pinnedBySubtask = new Map<string, boolean>();
    for (const st of rawSubtasks) {
      if (st.targetFiles?.length) targetFilesBySubtask.set(st.id, st.targetFiles);
      if (st.preferredCandidateId) preferredBySubtask.set(st.id, st.preferredCandidateId);
      if (st.pinned === true) pinnedBySubtask.set(st.id, true);
    }

    const writerCount = plan.subtasks.filter((s) => s.requiresWriter).length;
    const mode: ParallelRunResult["mode"] =
      isGitCapable && writerCount >= 2 ? "parallel_worktrees" : "sequential_fallback";
    const concurrencyLimit = mode === "parallel_worktrees" ? MAX_PARALLEL_WORKERS : 1;

    // Retrieve bounded, approved shared project memory (data only, strictly scoped to projectRoot).
    const allProjMem = store.listProjectMemory(cleanProjectRoot, { includeInactive: true, limit: 120 });
    const memRes = retrieveRelevantProjectMemory(allProjMem, {
      projectRoot: cleanProjectRoot,
      goal,
      maxEntries: 6,
      maxChars: 1800,
      currentRevision: baseHeadSha,
    });

    store.saveWorkflow({
      id: runId,
      title: goal.slice(0, 100) || "Parallel team run",
      projectRoot: cleanProjectRoot,
      inputJson: JSON.stringify({
        goal,
        projectRoot: cleanProjectRoot,
        mode,
        baseHeadSha,
        subtaskIds: plan.subtasks.map((s) => s.id),
      }),
      graphJson: JSON.stringify({
        kind: "parallel_run",
        mode,
        concurrencyLimit,
        baseHeadSha,
        plan,
      }),
      status: "running",
      activeNodeId: "parallel",
      approvedFailover: true,
      pendingSideEffect: false,
    });

    emit({
      type: "run_started",
      message: `Parallel run started (${mode}, limit=${concurrencyLimit}, ${plan.subtasks.length} subtask(s))`,
    });

    const workers: ParallelWorkerRecord[] = [];
    const routingDecisions: EmployeeAssignmentDecision[] = [];
    const workerOutputs = new Map<string, string>();
    const workerWorktrees = new Map<string, ManagedWorktree>();
    const executedTargets = new Set<string>();
    const dispatched = new Set<string>();
    const completedIds = new Set<string>();
    const failedIds = new Set<string>();
    let inFlight = 0;
    let maxObservedConcurrency = 0;
    let baselineTestResult: ProjectTestResult | null = null;
    let combinedTestResult: ProjectTestResult | null = null;
    let conflictReport: ConflictReport | null = null;
    let candidatePath: string | null = null;
    let candidateHash: string | null = null;
    let includedFiles: string[] = [];
    let reviewerNote: ParallelRunResult["reviewerNote"] = null;

    const persistFinal = (status: ParallelRunStatus, summary: string): ParallelRunResult => {
      this.activeRuns.delete(runId);
      const completedAt = this.now().toISOString();
      const durationMs = Math.max(0, this.now().getTime() - startedDate.getTime());
      const completedWorkers = workers.filter((w) => w.status === "completed");
      const sameModelRoles =
        executedTargets.size === 1 && completedWorkers.length >= 2;
      const completedWriters = completedWorkers.filter((w) => w.role === "builder" && w.provider);
      const distinctBuilderProviders = Array.from(new Set(completedWriters.map((w) => w.provider!)));
      const fallbackOccurred = workers.some((w) => w.fallbackUsed);
      const crossProviderParallel =
        mode === "parallel_worktrees" &&
        completedWriters.length >= 2 &&
        distinctBuilderProviders.length >= 2;
      let concurrencyOverlapMs = 0;
      for (let i = 0; i < completedWriters.length; i++) {
        for (let j = i + 1; j < completedWriters.length; j++) {
          const sA = Date.parse(completedWriters[i]!.startedAt);
          const eA = Date.parse(completedWriters[i]!.completedAt);
          const sB = Date.parse(completedWriters[j]!.startedAt);
          const eB = Date.parse(completedWriters[j]!.completedAt);
          const overlap = Math.max(0, Math.min(eA, eB) - Math.max(sA, sB));
          if (overlap > concurrencyOverlapMs) concurrencyOverlapMs = overlap;
        }
      }

      store.saveWorkflow({
        id: runId,
        title: goal.slice(0, 100) || "Parallel team run",
        projectRoot: cleanProjectRoot,
        inputJson: JSON.stringify({
          goal,
          projectRoot: cleanProjectRoot,
          mode,
          baseHeadSha,
          subtaskIds: plan.subtasks.map((s) => s.id),
        }),
        graphJson: JSON.stringify({
          kind: "parallel_run",
          mode,
          concurrencyLimit,
          maxObservedConcurrency,
          concurrencyOverlapMs,
          baseHeadSha,
          sameModelRoles,
          crossProviderParallel,
          distinctBuilderProviders,
          fallbackOccurred,
          plan,
          candidatePath,
          candidateHash,
          includedFiles,
          conflictReport,
          workers: workers.map((w) => ({
            subtaskId: w.subtaskId,
            role: w.role,
            wave: w.wave,
            worktreeId: w.worktreeId,
            branchName: w.branchName,
            provider: w.provider,
            modelId: w.modelId,
            fallbackUsed: w.fallbackUsed,
            fallbackReason: w.fallbackReason,
            status: w.status,
            changedFiles: w.changedFiles,
            durationMs: w.durationMs,
            error: w.error,
          })),
          memoryIdsUsed: memRes.used.map((m) => m.id),
        }),
        status,
        activeNodeId: status === "awaiting_merge_approval" ? "approval" : status,
        approvedFailover: true,
        pendingSideEffect:
          status === "awaiting_merge_approval" ||
          status === "conflict_needs_resolution" ||
          status === "paused_stale",
      });

      store.saveCheckpoint({
        workflowId: runId,
        nodeId: "parallel_summary",
        revisionHash: candidateHash ?? baseHeadSha ?? hashRevision({ runId, status }),
        state: {
          status: status === "awaiting_merge_approval" ? "completed" : status,
          mode,
          baseHeadSha,
          maxObservedConcurrency,
          candidateHash,
          includedFiles,
          conflictFiles: conflictReport?.overlappingFiles ?? [],
          workers: workers.map((w) => ({
            id: w.subtaskId,
            worktreeId: w.worktreeId,
            status: w.status,
            changedFiles: w.changedFiles,
          })),
        },
      });

      store.appendTaskMemory({
        taskId: runId,
        projectRoot: cleanProjectRoot,
        kind: status === "awaiting_merge_approval" ? "evidence" : "remaining_work",
        source: "parallelRunner",
        content: {
          runId,
          status,
          mode,
          baseHeadSha,
          sameModelRoles,
          maxObservedConcurrency,
          candidateHash,
          includedFiles,
          conflictFiles: conflictReport?.overlappingFiles ?? [],
          summary,
        },
      });

      emit({ type: "run_finished", status, message: summary });

      return {
        runId,
        goal,
        projectRoot: cleanProjectRoot,
        mode,
        concurrencyLimit,
        maxObservedConcurrency,
        baseHeadSha,
        mainTouched: false,
        status,
        sameModelRoles,
        crossProviderParallel,
        distinctBuilderProviders,
        concurrencyOverlapMs,
        fallbackOccurred,
        plan,
        workers,
        routingDecisions,
        memoryUsed: memRes.used,
        memoryExcludedConflicts: memRes.excludedConflicts,
        conflictReport,
        candidatePath,
        candidateHash,
        includedFiles,
        baselineTestResult,
        combinedTestResult,
        reviewerNote,
        summary,
        startedAt,
        completedAt,
        durationMs,
      };
    };

    // Optional baseline test run on main (read-only check; never modifies main) for red -> green evidence.
    if (request.runBaselineTest) {
      baselineTestResult = await runApprovedProjectTest(cleanProjectRoot, {
        commandId,
        scriptRelPath: request.scriptRelPath,
        timeoutMs: 20_000,
        store,
        workflowId: runId,
      });
    }

    // Scoped non-secret context snapshot taken once from base repo (read-only).
    const baseScan = scanWorkspaceContext(cleanProjectRoot, {
      maxFiles: 30,
      maxBytesPerFile: 8_000,
      maxTotalBytes: 48_000,
    });
    const baseContextText =
      baseScan.files.length === 0
        ? `Project root: ${baseScan.rootDir} (empty folder).`
        : `Project root: ${baseScan.rootDir}${baseHeadSha ? ` (base HEAD ${baseHeadSha.slice(0, 7)})` : ""} (${baseScan.fileCount} files, ${baseScan.excludedSecretsCount} secret file(s) excluded)\n` +
          baseScan.files
            .map((f) => `--- FILE: ${f.relPath} (sha256:${f.sha256.slice(0, 10)}) ---\n${f.preview}`)
            .join("\n\n");

    const runOneSubtask = async (
      subtask: PlanSubtask,
      wave: number,
      failedRoutes: ReadonlyMap<string, string> = new Map(),
    ): Promise<ParallelWorkerRecord> => {
      const t0Date = this.now();
      const t0 = t0Date.getTime();
      const roleKey: "manager" | "builder" | "reviewer" = subtask.role;
      const subtaskPref = preferredBySubtask.get(subtask.id) ?? null;
      const subtaskPinned = pinnedBySubtask.get(subtask.id) === true;
      const pinnedId = subtaskPinned && subtaskPref
        ? subtaskPref
        : config[roleKey].pinned
          ? `${config[roleKey].primary.provider}/${config[roleKey].primary.modelId}`
          : null;
      const preferredId =
        subtaskPref ?? `${config[roleKey].primary.provider}/${config[roleKey].primary.modelId}`;

      const decision = assignEmployeeForSubtask(
        subtask,
        candidatePool.filter((c) => !failedRoutes.has(c.id)),
        {
          nowMs: t0,
          requireZeroCost,
          pinnedCandidateId: pinnedId,
          preferredCandidateId: preferredId,
        },
      );
      if (failedRoutes.size > 0 && decision.selected) {
        decision.fallbackUsed = true;
        decision.fallbackReason = Array.from(failedRoutes, ([id, why]) => `${id} failed: ${why}`).join("; ");
        decision.reason = `Replacement ${decision.selected.id}. ${decision.fallbackReason}`;
      }
      routingDecisions.push(decision);

      if (!decision.selected) {
        return {
          subtaskId: subtask.id,
          title: subtask.title,
          role: subtask.role,
          wave,
          sessionId: null,
          worktreeId: null,
          worktreePath: null,
          branchName: null,
          baseHeadSha,
          provider: null,
          modelId: null,
          pinned: decision.pinned,
          fallbackUsed: false,
          fallbackReason: null,
          assignmentReason: decision.reason,
          status: "paused_no_eligible_route",
          changedFiles: [],
          rejectedPaths: [],
          diffText: "",
          patchHash: null,
          outputSummary: decision.reason,
          error: decision.reason,
          startedAt: t0Date.toISOString(),
          completedAt: this.now().toISOString(),
          durationMs: Math.max(0, this.now().getTime() - t0),
        };
      }

      const cand = decision.selected;
      const taskKey = `${runId}-${subtask.id}`;
      const sessionId = `sess-${runId}-${subtask.id}`;
      let wt: ManagedWorktree | null = null;
      if (subtask.requiresWriter && isGitCapable) {
        wt = createIsolatedWorktree(cleanProjectRoot, taskKey, subtask.id);
        workerWorktrees.set(subtask.id, wt);
      }

      const lockRes = this.supervisor.startWriterSession(store, {
        sessionId,
        taskId: taskKey,
        projectRoot: cleanProjectRoot,
        role: subtask.role === "manager" ? "brain" : subtask.role,
        provider: cand.provider,
        modelId: cand.modelId,
        worktree: wt ?? undefined,
        decisionSummary: wt
          ? `Parallel wave ${wave} isolated worktree ${wt.branchName}`
          : `Parallel wave ${wave} read-only subtask ${subtask.id}`,
      });
      if (!lockRes.ok) {
        return {
          subtaskId: subtask.id,
          title: subtask.title,
          role: subtask.role,
          wave,
          sessionId,
          worktreeId: wt?.id ?? null,
          worktreePath: wt?.worktreePath ?? null,
          branchName: wt?.branchName ?? null,
          baseHeadSha: wt?.baseHeadSha ?? baseHeadSha,
          provider: cand.provider,
          modelId: cand.modelId,
          pinned: decision.pinned,
          fallbackUsed: decision.fallbackUsed,
          fallbackReason: decision.fallbackReason,
          assignmentReason: decision.reason,
          status: "failed",
          changedFiles: [],
          rejectedPaths: [],
          diffText: "",
          patchHash: null,
          outputSummary: lockRes.error,
          error: lockRes.error,
          startedAt: t0Date.toISOString(),
          completedAt: this.now().toISOString(),
          durationMs: Math.max(0, this.now().getTime() - t0),
        };
      }

      this.supervisor.registerAbort(sessionId, controller);
      activeEntry.sessions.push({ taskId: taskKey, sessionId });

      emit({
        type: "role_started",
        role: subtask.role as TeamRoleId,
        round: wave,
        provider: cand.provider,
        modelId: cand.modelId,
        status: "running",
        message: `[${subtask.id}] started on ${cand.provider}/${cand.modelId}${wt ? ` (${wt.branchName})` : ""}`,
      });

      const depOutputs: Record<string, string> = {};
      for (const depId of subtask.dependsOn) {
        const out = workerOutputs.get(depId);
        if (out) depOutputs[depId] = out.slice(0, 1400);
      }
      const depBlock =
        Object.keys(depOutputs).length > 0
          ? `PREREQUISITE OUTPUTS:\n${Object.entries(depOutputs)
              .map(([k, v]) => `### From ${k}\n${v}`)
              .join("\n\n")}\n\n`
          : "";
      const fileHint = targetFilesBySubtask.get(subtask.id);
      const fileHintLine = fileHint?.length
        ? `Target file(s) owned by this subtask: ${fileHint.join(", ")}. Modify ONLY these files.\n`
        : "";
      const systemPrompt = subtask.requiresWriter
        ? "You are a disciplined software builder working inside an isolated Git worktree. Return ONLY complete file(s) using fenced code blocks labeled with `path=<relative-path>` (e.g. ```js path=add.mjs). Never write secrets, never touch unrelated files, and obey project memory conventions."
        : "You are a concise technical specialist reviewing prerequisite outputs. Never claim tests ran unless host executed them.";
      const userPrompt = [
        `OVERALL GOAL: ${goal}`,
        `YOUR SUBTASK (${subtask.id}): ${subtask.title}`,
        `ACCEPTANCE CHECK: ${subtask.acceptanceCheck}`,
        fileHintLine,
        memRes.contextBlock ? `${memRes.contextBlock}\n` : "",
        depBlock,
        baseContextText,
      ]
        .filter(Boolean)
        .join("\n\n");

      const idempKey = `par:${runId}:${subtask.id}:${cand.provider}:${cand.modelId}`;
      inFlight += 1;
      if (inFlight > maxObservedConcurrency) maxObservedConcurrency = inFlight;

      try {
        const onChunk = (chunk: string) => {
          if (controller.signal.aborted) {
            store.appendTaskMemory({
              taskId: taskKey,
              projectRoot: cleanProjectRoot,
              kind: "recovery",
              source: "parallelRunner",
              content: { code: "late_output_rejected", runId, subtaskId: subtask.id, droppedPreview: chunk.slice(0, 120) },
            });
            return;
          }
          emit({
            type: "role_message",
            role: subtask.role as TeamRoleId,
            round: wave,
            provider: cand.provider,
            modelId: cand.modelId,
            status: "streaming",
            message: `[${subtask.id}] ${chunk}`,
          });
        };

        const rawRes = request.subtaskInvoker
          ? await request.subtaskInvoker({
              subtask,
              candidate: cand,
              worktree: wt,
              dependencyOutputs: depOutputs,
              signal: controller.signal,
              onChunk,
            })
          : await callSingleTarget({
              target: { provider: cand.provider, modelId: cand.modelId },
              system: systemPrompt,
              user: userPrompt,
              timeoutMs,
              signal: controller.signal,
              fetchFn: this.fetchFn,
              ollamaBaseUrl: this.ollamaBaseUrl,
              opencodeRunner: this.opencodeRunner,
              externalCliRunner: this.externalCliRunner,
              store,
              runId,
              taskId: taskKey,
              projectRoot: cleanProjectRoot,
              worktreeId: wt?.id ?? null,
              worktreePath: wt?.worktreePath ?? cleanProjectRoot,
              role: subtask.role,
              pinned: decision.pinned,
              authorizedProviders: request.authorizedProviders,
              externalCliFixtures: request.externalCliFixtures,
              onChunk,
              loaderOptions: this.loaderOptions,
              customEndpoint: config.customEndpoint,
            });

        if (controller.signal.aborted) {
          throw new Error("Run cancelled by user.");
        }

        const safeText = redactSecrets(rawRes.text);
        executedTargets.add(`${cand.provider}/${cand.modelId}`);
        workerOutputs.set(subtask.id, safeText);

        let changedFiles: string[] = [];
        let rejectedPaths: string[] = [];
        let diffText = "";
        let patchHash: string | null = null;

        if (subtask.requiresWriter && wt) {
          const extracted = extractProposedFileEdits(safeText, wt.worktreePath);
          rejectedPaths = extracted.rejectedPaths;
          if (extracted.edits.length > 0) {
            writeProposedEditsToDir(wt.worktreePath, extracted.edits);
          }
          const snap = getWorktreeDiff(wt);
          changedFiles = snap.changedFiles;
          diffText = snap.diffText;
          patchHash = snap.patchHash;
          store.saveWorktree({
            ...wt,
            patchHash,
            status: "completed_pending_combine",
          });
        }

        store.upsertManagedSession({
          id: sessionId,
          taskId: taskKey,
          projectRoot: cleanProjectRoot,
          role: subtask.role === "manager" ? "brain" : subtask.role,
          provider: cand.provider,
          modelId: cand.modelId,
          worktreeId: wt?.id ?? null,
          status: "completed",
          hasWriterLock: false,
          lastDiffHash: patchHash,
          retryCount: 0,
          outputLog: safeText.slice(0, 4000),
          decisionSummary: `Completed wave ${wave}${changedFiles.length ? ` (${changedFiles.join(", ")})` : ""}`,
        });

        store.recordAction({
          workflowId: runId,
          idempotencyKey: idempKey,
          actionType: `parallel_${subtask.role}_${subtask.id}`,
          provider: cand.provider,
          modelId: cand.modelId,
          status: "completed",
          detail: safeText.slice(0, 500),
          revisionHash: patchHash ?? baseHeadSha ?? hashRevision({ runId, subtask: subtask.id }),
        });

        const dur = Math.max(0, this.now().getTime() - t0);
        emit({
          type: "role_message",
          role: subtask.role as TeamRoleId,
          round: wave,
          provider: cand.provider,
          modelId: cand.modelId,
          status: "completed",
          message: `[${subtask.id}] completed in ${dur}ms${changedFiles.length ? ` · files: ${changedFiles.join(", ")}` : ""}`,
        });

        return {
          subtaskId: subtask.id,
          title: subtask.title,
          role: subtask.role,
          wave,
          sessionId,
          worktreeId: wt?.id ?? null,
          worktreePath: wt?.worktreePath ?? null,
          branchName: wt?.branchName ?? null,
          baseHeadSha: wt?.baseHeadSha ?? baseHeadSha,
          provider: cand.provider,
          modelId: cand.modelId,
          pinned: decision.pinned,
          fallbackUsed: decision.fallbackUsed,
          fallbackReason: decision.fallbackReason,
          assignmentReason: decision.reason,
          status: "completed",
          changedFiles,
          rejectedPaths,
          diffText,
          patchHash,
          outputSummary: safeText.slice(0, 400),
          error: null,
          startedAt: t0Date.toISOString(),
          completedAt: this.now().toISOString(),
          durationMs: dur,
        };
      } catch (err) {
        const isCancelled = controller.signal.aborted;
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        store.upsertManagedSession({
          id: sessionId,
          taskId: taskKey,
          projectRoot: cleanProjectRoot,
          role: subtask.role === "manager" ? "brain" : subtask.role,
          provider: cand.provider,
          modelId: cand.modelId,
          worktreeId: wt?.id ?? null,
          status: isCancelled ? "stopped" : "failed",
          hasWriterLock: false,
          lastDiffHash: null,
          retryCount: 0,
          outputLog: msg,
          decisionSummary: isCancelled ? "Cancelled by user" : `Failed: ${msg.slice(0, 120)}`,
        });
        store.recordAction({
          workflowId: runId,
          idempotencyKey: idempKey,
          actionType: `parallel_${subtask.role}_${subtask.id}`,
          provider: cand.provider,
          modelId: cand.modelId,
          status: isCancelled ? "blocked" : "failed",
          detail: msg.slice(0, 500),
          revisionHash: baseHeadSha ?? hashRevision({ runId, subtask: subtask.id }),
        });
        return {
          subtaskId: subtask.id,
          title: subtask.title,
          role: subtask.role,
          wave,
          sessionId,
          worktreeId: wt?.id ?? null,
          worktreePath: wt?.worktreePath ?? null,
          branchName: wt?.branchName ?? null,
          baseHeadSha: wt?.baseHeadSha ?? baseHeadSha,
          provider: cand.provider,
          modelId: cand.modelId,
          pinned: decision.pinned,
          fallbackUsed: decision.fallbackUsed,
          fallbackReason: decision.fallbackReason,
          assignmentReason: decision.reason,
          status: isCancelled ? "cancelled" : "failed",
          changedFiles: [],
          rejectedPaths: [],
          diffText: "",
          patchHash: null,
          outputSummary: msg.slice(0, 300),
          error: msg,
          startedAt: t0Date.toISOString(),
          completedAt: this.now().toISOString(),
          durationMs: Math.max(0, this.now().getTime() - t0),
        };
      } finally {
        inFlight -= 1;
      }
    };

    /**
     * Runs a subtask and, if its provider fails, hands it to the next eligible route in a fresh
     * worktree. Each route is tried at most once; a pinned worker or cancelled run is never replaced.
     */
    const runWithReplacement = async (subtask: PlanSubtask, wave: number): Promise<ParallelWorkerRecord> => {
      const failedRoutes = new Map<string, string>();
      let record = await runOneSubtask(subtask, wave);
      while (record.status === "failed" && !record.pinned && record.provider && !controller.signal.aborted) {
        failedRoutes.set(`${record.provider}/${record.modelId}`, (record.error ?? "unknown error").slice(0, 200));
        const next = await runOneSubtask(subtask, wave, failedRoutes);
        if (next.status === "paused_no_eligible_route") {
          return { ...record, error: `${record.error} No other eligible route is available.` };
        }
        record = next;
      }
      return record;
    };

    // Wave-based topological scheduler with bounded concurrency (MAX_PARALLEL_WORKERS = 2).
    let wave = 0;
    while (completedIds.size + failedIds.size + workers.filter((w) => w.status === "skipped").length < plan.subtasks.length) {
      if (controller.signal.aborted) {
        for (const st of plan.subtasks) {
          if (dispatched.has(st.id) || completedIds.has(st.id) || failedIds.has(st.id)) continue;
          if (workers.some((w) => w.subtaskId === st.id)) continue;
          const nowIso = this.now().toISOString();
          workers.push({
            subtaskId: st.id,
            title: st.title,
            role: st.role,
            wave: wave + 1,
            sessionId: null,
            worktreeId: null,
            worktreePath: null,
            branchName: null,
            baseHeadSha,
            provider: null,
            modelId: null,
            pinned: false,
            fallbackUsed: false,
            fallbackReason: null,
            assignmentReason: "Skipped after run cancellation.",
            status: "skipped",
            changedFiles: [],
            rejectedPaths: [],
            diffText: "",
            patchHash: null,
            outputSummary: "Skipped: run cancelled.",
            error: "Run cancelled.",
            startedAt: nowIso,
            completedAt: nowIso,
            durationMs: 0,
          });
        }
        break;
      }

      // Skip any pending subtask whose dependency already failed/cancelled/paused.
      let skippedAny = false;
      for (const st of plan.subtasks) {
        if (dispatched.has(st.id) || workers.some((w) => w.subtaskId === st.id)) continue;
        if (st.dependsOn.some((dep) => failedIds.has(dep))) {
          const nowIso = this.now().toISOString();
          workers.push({
            subtaskId: st.id,
            title: st.title,
            role: st.role,
            wave: wave + 1,
            sessionId: null,
            worktreeId: null,
            worktreePath: null,
            branchName: null,
            baseHeadSha,
            provider: null,
            modelId: null,
            pinned: false,
            fallbackUsed: false,
            fallbackReason: null,
            assignmentReason: `Skipped because prerequisite failed: ${st.dependsOn.filter((d) => failedIds.has(d)).join(", ")}.`,
            status: "skipped",
            changedFiles: [],
            rejectedPaths: [],
            diffText: "",
            patchHash: null,
            outputSummary: "Skipped due to failed prerequisite.",
            error: "Prerequisite failed.",
            startedAt: nowIso,
            completedAt: nowIso,
            durationMs: 0,
          });
          failedIds.add(st.id);
          skippedAny = true;
        }
      }

      const ready = plan.subtasks.filter(
        (st) =>
          !dispatched.has(st.id) &&
          !workers.some((w) => w.subtaskId === st.id) &&
          st.dependsOn.every((dep) => completedIds.has(dep)),
      );

      if (ready.length === 0) {
        if (skippedAny) continue;
        break;
      }

      wave += 1;
      const batch = ready.slice(0, concurrencyLimit);
      for (const st of batch) dispatched.add(st.id);

      const settled = await Promise.allSettled(batch.map((st) => runWithReplacement(st, wave)));
      for (let i = 0; i < settled.length; i++) {
        const res = settled[i]!;
        const st = batch[i]!;
        if (res.status === "fulfilled") {
          workers.push(res.value);
          if (res.value.status === "completed") completedIds.add(st.id);
          else failedIds.add(st.id);
        } else {
          const nowIso = this.now().toISOString();
          const msg = redactSecrets(res.reason instanceof Error ? res.reason.message : String(res.reason));
          workers.push({
            subtaskId: st.id,
            title: st.title,
            role: st.role,
            wave,
            sessionId: null,
            worktreeId: null,
            worktreePath: null,
            branchName: null,
            baseHeadSha,
            provider: null,
            modelId: null,
            pinned: false,
            fallbackUsed: false,
            fallbackReason: null,
            assignmentReason: msg,
            status: "failed",
            changedFiles: [],
            rejectedPaths: [],
            diffText: "",
            patchHash: null,
            outputSummary: msg,
            error: msg,
            startedAt: nowIso,
            completedAt: nowIso,
            durationMs: 0,
          });
          failedIds.add(st.id);
        }
      }
    }

    if (controller.signal.aborted || workers.some((w) => w.status === "cancelled")) {
      return persistFinal("cancelled", "Parallel run cancelled; active workers fenced and main repo untouched.");
    }

    if (workers.some((w) => w.status === "paused_no_eligible_route") && !workers.some((w) => w.status === "failed")) {
      return persistFinal(
        "paused_no_eligible_route",
        "Paused: one or more subtasks had no eligible autonomous zero-cost route. Main repo untouched.",
      );
    }

    if (workers.some((w) => w.status === "failed")) {
      const failedNames = workers.filter((w) => w.status === "failed").map((w) => w.subtaskId).join(", ");
      const okNames = workers.filter((w) => w.status === "completed").map((w) => w.subtaskId).join(", ");
      return persistFinal(
        "failed",
        `Worker failure isolated (${failedNames} failed${okNames ? `; ${okNames} preserved in isolated worktree` : ""}). Main repo untouched.`,
      );
    }

    // Sequential fallback on non-git folder or single-builder plan: no worktree combination step.
    if (!isGitCapable || workerWorktrees.size === 0) {
      return persistFinal(
        "failed",
        "Parallel worktree combination requires an initialized Git repository with at least one commit and writer edits. Main repo untouched.",
      );
    }

    // Stale base HEAD guard before combining.
    const currentInfo = inspectGitRepo(cleanProjectRoot);
    if (!currentInfo.isGitRepo || currentInfo.headSha !== baseHeadSha) {
      return persistFinal(
        "paused_stale",
        `Main repo HEAD moved (${baseHeadSha?.slice(0, 7) ?? "?"} -> ${currentInfo.headSha?.slice(0, 7) ?? "?"}). Re-run or rebase before combining; main untouched.`,
      );
    }

    const activeWorktrees = Array.from(workerWorktrees.values());
    conflictReport = detectWorktreeConflicts(activeWorktrees);
    if (conflictReport.hasConflict) {
      return persistFinal(
        "conflict_needs_resolution",
        `Conflict detected on ${conflictReport.overlappingFiles.join(", ")}. Human resolution required — Relay never picks a winner or modifies main automatically.`,
      );
    }

    const combined = buildCombinedCandidate(cleanProjectRoot, activeWorktrees);
    if (combined.status === "conflict" || !combined.candidatePath) {
      conflictReport = combined.conflicts;
      return persistFinal(
        "conflict_needs_resolution",
        `Conflict detected on ${combined.conflicts.overlappingFiles.join(", ")}. Human resolution required; main untouched.`,
      );
    }
    candidatePath = combined.candidatePath;
    candidateHash = combined.candidateHash;
    includedFiles = combined.includedFiles;

    // Independent combined verification on the exact detached candidate worktree (`shell: false`).
    combinedTestResult = await runApprovedProjectTest(candidatePath, {
      commandId,
      scriptRelPath: request.scriptRelPath,
      timeoutMs: 25_000,
      store,
      workflowId: runId,
    });
    emit({
      type: "verify_result",
      message: `${combinedTestResult.commandLabel} exit=${combinedTestResult.exitCode ?? "timeout"} (${combinedTestResult.durationMs}ms)`,
    });

    // Optional independent reviewer critique (never counts as test execution!).
    if (request.runReviewer !== false && !controller.signal.aborted) {
      const revSubtask: PlanSubtask = {
        id: "combined-review",
        title: "Review combined candidate diff",
        role: "reviewer",
        dependsOn: [],
        allowedCandidateIds: knownIds,
        acceptanceCheck: "Starts with VERDICT: APPROVED or VERDICT: CHANGES_REQUESTED",
        requiresWriter: false,
      };
      const revDec = assignEmployeeForSubtask(revSubtask, candidatePool, {
        nowMs: this.now().getTime(),
        requireZeroCost,
        pinnedCandidateId: config.reviewer.pinned
          ? `${config.reviewer.primary.provider}/${config.reviewer.primary.modelId}`
          : null,
        preferredCandidateId: `${config.reviewer.primary.provider}/${config.reviewer.primary.modelId}`,
      });
      if (revDec.selected) {
        const revCand = revDec.selected;
        const combinedDiffPreview = workers
          .filter((w) => w.diffText)
          .map((w) => `=== ${w.subtaskId} (${w.branchName}) ===\n${w.diffText.slice(0, 1800)}`)
          .join("\n\n");
        try {
          const revOut = request.subtaskInvoker
            ? await request.subtaskInvoker({
                subtask: revSubtask,
                candidate: revCand,
                worktree: null,
                dependencyOutputs: { combinedDiff: combinedDiffPreview },
                signal: controller.signal,
                onChunk: () => {},
              })
            : await callSingleTarget({
                target: { provider: revCand.provider, modelId: revCand.modelId },
                system: "You are an independent code reviewer. Start with VERDICT: APPROVED or VERDICT: CHANGES_REQUESTED followed by concise rationale. Review is NOT test execution.",
                user: `Goal: ${goal}\nCombined files: ${includedFiles.join(", ")}\nIndependent test result: ${combinedTestResult.commandLabel} exit=${combinedTestResult.exitCode}\n\n${combinedDiffPreview}`,
                timeoutMs: Math.min(timeoutMs, 35_000),
                signal: controller.signal,
                fetchFn: this.fetchFn,
                ollamaBaseUrl: this.ollamaBaseUrl,
                opencodeRunner: this.opencodeRunner,
                externalCliRunner: this.externalCliRunner,
                store,
                runId,
                taskId: `${runId}-review`,
                projectRoot: cleanProjectRoot,
                worktreePath: candidatePath,
                role: "reviewer",
                pinned: revDec.pinned,
                authorizedProviders: request.authorizedProviders,
                externalCliFixtures: request.externalCliFixtures,
                loaderOptions: this.loaderOptions,
                customEndpoint: config.customEndpoint,
              });
          executedTargets.add(`${revCand.provider}/${revCand.modelId}`);
          reviewerNote = {
            provider: revCand.provider,
            modelId: revCand.modelId,
            verdict: parseReviewVerdict(revOut.text),
            summary: redactSecrets(revOut.text).slice(0, 400),
            countedAsExecution: false,
          };
        } catch (err) {
          reviewerNote = {
            provider: revCand.provider,
            modelId: revCand.modelId,
            verdict: "unavailable",
            summary: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 240),
            countedAsExecution: false,
          };
        }
      }
    }

    if (!combinedTestResult.passed) {
      return persistFinal(
        "failed",
        `Combined candidate tests failed (${combinedTestResult.commandLabel} exit ${combinedTestResult.exitCode ?? "timeout"}). Main repo untouched.`,
      );
    }

    const revPart = reviewerNote ? ` Review: ${reviewerNote.verdict} (${reviewerNote.provider}/${reviewerNote.modelId}).` : "";
    return persistFinal(
      "awaiting_merge_approval",
      `Combined ${includedFiles.length} file(s) from ${activeWorktrees.length} isolated worktree(s). ${combinedTestResult.commandLabel} PASSED (exit 0).${revPart} Awaiting explicit approval to merge to main.`,
    );
  }
}

/**
 * Checks an approval against what the run itself recorded, so only the exact candidate that was
 * tested and shown to the user can reach main. Returns null when the merge may proceed.
 */
function refuseMerge(
  run: StoredWorkflow | null,
  input: {
    repoRoot: string;
    candidatePath: string;
    includedFiles: readonly string[];
    expectedBaseHeadSha: string;
  },
): Pick<ApplyWorktreeResult, "status" | "message"> | null {
  const stale = (why: string) => ({
    status: "paused_stale_candidate" as const,
    message: `Nothing was merged: ${why}. Run the task again to get a fresh tested candidate.`,
  });
  if (!run) return stale("this run is not recorded");
  if (run.status === "completed" && run.activeNodeId === "merged") {
    return { status: "already_merged", message: "This run was already merged. Nothing was written again." };
  }
  if (run.status !== "awaiting_merge_approval") return stale(`this run is "${run.status}", not awaiting merge approval`);

  const recorded = JSON.parse(run.graphJson) as {
    candidatePath?: string | null;
    candidateHash?: string | null;
    includedFiles?: string[];
    baseHeadSha?: string | null;
  };
  const samePath = (a?: string | null, b?: string | null) =>
    Boolean(a && b && existsSync(a) && existsSync(b) && realpathSync(a) === realpathSync(b));
  if (!samePath(run.projectRoot, input.repoRoot)) return stale("the approval names a different repository");
  if (!samePath(recorded.candidatePath, input.candidatePath)) return stale("the approval names a different candidate folder");
  if (recorded.baseHeadSha !== input.expectedBaseHeadSha) return stale("the approval names a different base commit");
  if (JSON.stringify([...(recorded.includedFiles ?? [])].sort()) !== JSON.stringify([...input.includedFiles].sort())) {
    return stale("the approval lists different files");
  }
  if (hashCandidate(input.candidatePath, input.expectedBaseHeadSha, input.includedFiles) !== recorded.candidateHash) {
    return stale("the candidate changed after its tests ran");
  }
  return null;
}

/**
 * Applies a verified combined candidate to the main repo ONLY after explicit human approval.
 * Preserves dirty user files and rejects stale base HEAD revisions.
 */
export function approveMergeCandidate(
  store: RelayStore,
  input: {
    runId: string;
    repoRoot: string;
    candidatePath: string;
    includedFiles: readonly string[];
    expectedBaseHeadSha: string;
    humanApproved: boolean;
  },
): ApplyWorktreeResult {
  const run = store.getWorkflow(input.runId);
  const refusal = refuseMerge(run, input);
  if (refusal) {
    return { ...refusal, appliedFiles: [], baseHeadSha: input.expectedBaseHeadSha };
  }
  const res = applyApprovedWorktreeToMain(
    input.repoRoot,
    input.candidatePath,
    input.includedFiles,
    input.expectedBaseHeadSha,
    { humanApproved: input.humanApproved },
  );
  store.recordAction({
    workflowId: input.runId,
    idempotencyKey: `par-merge:${input.runId}:${res.status}:${input.expectedBaseHeadSha.slice(0, 8)}`,
    actionType: "parallel_merge_candidate",
    provider: "relay-host",
    modelId: "human-approval-gate",
    status: res.status === "applied" ? "completed" : "blocked",
    detail: res.message,
    revisionHash: input.expectedBaseHeadSha,
  });
  if (res.status === "applied") {
    const existing = run;
    if (existing) {
      store.saveWorkflow({
        id: existing.id,
        title: existing.title,
        projectRoot: existing.projectRoot,
        inputJson: existing.inputJson,
        graphJson: existing.graphJson,
        status: "completed",
        activeNodeId: "merged",
        approvedFailover: true,
        pendingSideEffect: false,
      });
    }
  }
  return res;
}
