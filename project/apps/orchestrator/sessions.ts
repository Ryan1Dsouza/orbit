import { spawn, type ChildProcess } from "node:child_process";
import type { RelayStore } from "./store.js";
import { getWorktreeDiff, type ManagedWorktree } from "./worktrees.js";

export type SessionLifecycleState =
  | "detected"
  | "ready"
  | "running"
  | "paused"
  | "takeover"
  | "blocked"
  | "failed"
  | "completed"
  | "stopped";

export interface RouteCandidate {
  provider: string;
  modelId: string;
  roleFit: Array<"brain" | "builder" | "reviewer">;
  capabilityScore: number; // 1..100
  health: "ready" | "degraded" | "quota_exhausted" | "blocked" | "offline";
  costTier: "zero_cost" | "free_tier_unverified" | "paid";
  userPriority: number; // lower = higher user preference (1 = top)
  autonomous: boolean;
  reason?: string;
}

export interface RouteDecision {
  selected: RouteCandidate | null;
  ranked: Array<{ candidate: RouteCandidate; score: number; eligible: boolean; explanation: string }>;
  reason: string;
}

/**
 * Intelligent deterministic route selector (combines capability, role fit, health, strict
 * zero-cost policy, user priority, and availability). Never picks paid or blocked routes silently.
 */
export function selectEligibleRoute(
  role: "brain" | "builder" | "reviewer",
  candidates: readonly RouteCandidate[],
  options: { excludeProviders?: readonly string[]; requireZeroCost?: boolean } = {},
): RouteDecision {
  const excluded = new Set(options.excludeProviders ?? []);
  const requireZeroCost = options.requireZeroCost ?? true;

  const ranked = candidates.map((c) => {
    const reasons: string[] = [];
    let eligible = true;

    if (!c.roleFit.includes(role)) {
      eligible = false;
      reasons.push(`not suited for ${role}`);
    }
    if (excluded.has(c.provider)) {
      eligible = false;
      reasons.push("excluded after failure/outage");
    }
    if (requireZeroCost && c.costTier === "paid") {
      eligible = false;
      reasons.push("paid route disallowed");
    }
    if (c.health === "blocked" || c.health === "offline" || c.health === "quota_exhausted") {
      eligible = false;
      reasons.push(`health=${c.health}`);
    }
    if (!c.autonomous) {
      eligible = false;
      reasons.push("client-initiated/assisted only (no autonomous dispatch)");
    }

    const healthBonus = c.health === "ready" ? 40 : c.health === "degraded" ? 10 : -100;
    const costBonus = c.costTier === "zero_cost" ? 25 : c.costTier === "free_tier_unverified" ? 5 : -100;
    const priorityBonus = Math.max(0, 30 - c.userPriority * 5);
    const score = eligible ? c.capabilityScore + healthBonus + costBonus + priorityBonus : -1;

    return {
      candidate: c,
      score,
      eligible,
      explanation: eligible
        ? `eligible (score ${score}: cap=${c.capabilityScore}, health=${c.health}, cost=${c.costTier}, prio=${c.userPriority})`
        : `ineligible (${reasons.join("; ")})`,
    };
  });

  ranked.sort((a, b) => b.score - a.score);
  const best = ranked.find((r) => r.eligible)?.candidate ?? null;
  const reason = best
    ? `Selected ${best.provider}/${best.modelId} for ${role} (${ranked.find((r) => r.candidate === best)?.explanation}).`
    : `No eligible autonomous zero-cost route available for ${role}.`;

  return { selected: best, ranked, reason };
}

export interface RecoveryCheckpoint {
  taskId: string;
  worktreeId: string;
  diffHash: string;
  remainingGoal: string;
  approvedChanges: Array<{ relPath: string; sha256: string | null }>;
  scopedFiles: Array<{ relPath: string; sha256: string }>;
  failingTests: {
    commandLabel: string;
    exitCode: number | null;
    stdout: string;
    stderr: string;
  } | null;
  previousSessionId: string;
  replacementSessionId: string | null;
  previousProvider: string;
  replacementProvider: string | null;
  attemptCount: number;
  maxRetries: number;
  faultKind: "injected_interruption" | "process_crash" | "timeout" | "quota_exhausted";
  faultInjection: boolean;
  recoveryLabel: "injected_fault_same_model" | "same_model_recovery" | "cross_provider_recovery" | "none";
  humanEditsDetected: boolean;
  explicitUserStop: boolean;
  status: "interrupted" | "awaiting_patch_approval" | "paused_user_control" | "paused_retry_budget" | "paused_no_eligible_route" | "recovered_passed";
  recordedAt: string;
}

export class SessionSupervisor {
  private readonly liveChildren = new Map<string, ChildProcess>();
  private readonly liveAborts = new Map<string, AbortController>();
  private readonly sessionFences = new Map<string, number>();
  private readonly activeTaskFence = new Map<string, number>();
  private fenceSeq = 0;

  /** Registers an AbortController for a live writer session so pause/takeover/stop cancels it immediately. */
  registerAbort(sessionId: string, controller: AbortController): void {
    this.liveAborts.set(sessionId, controller);
  }

  /** Assigns a monotonically increasing fencing token for a task's active writer session. */
  issueFence(taskId: string, sessionId: string): number {
    this.fenceSeq += 1;
    const token = this.fenceSeq;
    this.sessionFences.set(sessionId, token);
    this.activeTaskFence.set(taskId, token);
    return token;
  }

  /** Revokes a writer's fencing token so any late output or write attempt is rejected. */
  fenceWriter(taskId: string, sessionId: string): void {
    this.fenceSeq += 1;
    this.activeTaskFence.set(taskId, this.fenceSeq);
    this.sessionFences.set(sessionId, -1);
    const abort = this.liveAborts.get(sessionId);
    if (abort) {
      this.liveAborts.delete(sessionId);
      try {
        abort.abort();
      } catch {
        // Already aborted.
      }
    }
    this.killTrackedChild(sessionId);
  }

  /** Returns true only if `sessionId` still holds the current valid writer fence for `taskId`. */
  isWriterFenceValid(taskId: string, sessionId: string, token?: number): boolean {
    const expected = this.activeTaskFence.get(taskId);
    const actual = token ?? this.sessionFences.get(sessionId);
    if (expected === undefined || actual === undefined || actual < 0) return false;
    return actual === expected;
  }

  /** Acquires the single-writer lock for a task. Fails honestly if another writer holds it. */
  startWriterSession(
    store: RelayStore,
    input: {
      sessionId: string;
      taskId: string;
      projectRoot?: string | null;
      role: "brain" | "builder" | "reviewer";
      provider: string;
      modelId: string;
      worktree?: ManagedWorktree;
      decisionSummary?: string;
    },
  ): { ok: true; session: Record<string, unknown> } | { ok: false; error: string } {
    const existing = store.listManagedSessions({ taskId: input.taskId });
    const lockHolder = existing.find(
      (s) =>
        s.id !== input.sessionId &&
        s.hasWriterLock === true &&
        (s.status === "running" || s.status === "paused"),
    );
    if (lockHolder) {
      return {
        ok: false,
        error: `Task "${input.taskId}" already has active writer session ${String(lockHolder.id)} (${String(lockHolder.provider)}). Pause, stop, or take over before starting another writer.`,
      };
    }

    const diffHash = input.worktree ? getWorktreeDiff(input.worktree).patchHash : null;
    if (input.worktree) {
      store.saveWorktree({
        ...input.worktree,
        patchHash: diffHash,
        status: "active",
      });
    }

    const fenceToken = this.issueFence(input.taskId, input.sessionId);
    void fenceToken;

    const session = store.upsertManagedSession({
      id: input.sessionId,
      taskId: input.taskId,
      projectRoot: input.projectRoot ?? input.worktree?.repoRoot ?? null,
      role: input.role,
      provider: input.provider,
      modelId: input.modelId,
      worktreeId: input.worktree?.id ?? null,
      status: "running",
      hasWriterLock: input.role === "builder",
      lastDiffHash: diffHash,
      retryCount: 0,
      outputLog: `[session started · fence#${fenceToken}] ${input.role} on ${input.provider}/${input.modelId}\n`,
      decisionSummary: input.decisionSummary ?? null,
    });

    store.appendTaskMemory({
      taskId: input.taskId,
      projectRoot: input.projectRoot ?? input.worktree?.repoRoot ?? null,
      kind: "decision",
      source: "supervisor",
      content: { sessionId: input.sessionId, fenceToken, role: input.role, provider: input.provider, modelId: input.modelId, summary: input.decisionSummary },
    });
    return { ok: true, session };
  }

    /**
     * Appends live streamed output to the durable SQLite session log.
     * Rejects and logs late output from fenced, paused, taken-over, or stopped writers.
     */
    appendOutput(store: RelayStore, sessionId: string, chunk: string, fenceToken ?: number): boolean {
      const s = store.getManagedSession(sessionId);
      if (!s) return false;
      const status = String(s.status);
      const taskId = String(s.taskId);
      const fencedByToken =
        fenceToken !== undefined && !this.isWriterFenceValid(taskId, sessionId, fenceToken);
      const fencedByMap =
        this.sessionFences.get(sessionId) === -1;
      const inactive =
        status === "failed" || status === "stopped" || status === "takeover" || status === "paused";
      if (fencedByToken || fencedByMap || inactive) {
        store.appendTaskMemory({
          taskId,
          projectRoot: s.projectRoot as string | null,
          kind: "recovery",
          source: "supervisor",
          content: {
            code: "late_output_rejected",
            sessionId,
            status,
            droppedPreview: chunk.slice(0, 120),
          },
        });
        return false;
      }
      store.upsertManagedSession({
        id: sessionId,
        taskId,
        projectRoot: s.projectRoot as string | null,
        role: String(s.role),
        provider: String(s.provider),
        modelId: String(s.modelId),
        worktreeId: s.worktreeId as string | null,
        status,
        pid: s.pid as number | null,
        hasWriterLock: Boolean(s.hasWriterLock),
        lastDiffHash: s.lastDiffHash as string | null,
        retryCount: Number(s.retryCount),
        outputLog: `${String(s.outputLog)}${chunk}`,
        decisionSummary: s.decisionSummary as string | null,
      });
      return true;
    }

    pauseSession(store: RelayStore, sessionId: string, reason = "Paused by user"): Record<string, unknown> | null {
      const s = store.getManagedSession(sessionId);
      if (!s) return null;
      this.fenceWriter(String(s.taskId), sessionId);
      return store.upsertManagedSession({
        id: sessionId,
        taskId: String(s.taskId),
        projectRoot: s.projectRoot as string | null,
        role: String(s.role),
        provider: String(s.provider),
        modelId: String(s.modelId),
        worktreeId: s.worktreeId as string | null,
        status: "paused",
        pid: null,
        hasWriterLock: false,
        lastDiffHash: s.lastDiffHash as string | null,
        retryCount: Number(s.retryCount),
        outputLog: `${String(s.outputLog)}[paused] ${reason}\n`,
        decisionSummary: reason,
      });
    }

    /** Human takeover: cancels & fences agent writer, relinquishes lock, snapshots diff hash. */
    humanTakeover(
      store: RelayStore,
      sessionId: string,
      worktree ?: ManagedWorktree,
    ): { session: Record<string, unknown>; diffHashAtTakeover: string | null } | null {
      const s = store.getManagedSession(sessionId);
      if (!s) return null;
      this.fenceWriter(String(s.taskId), sessionId);
      const snap = worktree ? getWorktreeDiff(worktree) : null;
      const updated = store.upsertManagedSession({
        id: sessionId,
        taskId: String(s.taskId),
        projectRoot: s.projectRoot as string | null,
        role: String(s.role),
        provider: String(s.provider),
        modelId: String(s.modelId),
        worktreeId: s.worktreeId as string | null,
        status: "takeover",
        pid: null,
        // Explicitly relinquish automated writer lock to the human!
        hasWriterLock: false,
        lastDiffHash: snap?.patchHash ?? (s.lastDiffHash as string | null),
        retryCount: Number(s.retryCount),
        outputLog: `${String(s.outputLog)}[takeover] Writer fenced & control relinquished to human operator (diff hash: ${snap?.patchHash.slice(0, 10) ?? "none"}).\n`,
        decisionSummary: "Human operator took over writer control.",
      });
      store.appendTaskMemory({
        taskId: String(s.taskId),
        projectRoot: s.projectRoot as string | null,
        kind: "takeover",
        source: "human",
        content: { sessionId, diffHashAtTakeover: snap?.patchHash ?? null, changedFiles: snap?.changedFiles ?? [] },
      });
      return { session: updated, diffHashAtTakeover: snap?.patchHash ?? null };
    }

    /**
     * Resumes a paused or taken-over session AFTER rechecking the actual worktree diff hash so
     * human edits made during takeover are acknowledged and NEVER silently overwritten.
     */
    resumeSession(
      store: RelayStore,
      sessionId: string,
      worktree ?: ManagedWorktree,
    ): { session: Record<string, unknown>; humanEditsDetected: boolean; newDiffHash: string | null } | null {
      const s = store.getManagedSession(sessionId);
      if (!s) return null;
      const previousHash = s.lastDiffHash as string | null;
      const snap = worktree ? getWorktreeDiff(worktree) : null;
      const newHash = snap?.patchHash ?? previousHash;
      const humanEditsDetected = Boolean(previousHash && newHash && previousHash !== newHash);
      const fenceToken = this.issueFence(String(s.taskId), sessionId);

      const updated = store.upsertManagedSession({
        id: sessionId,
        taskId: String(s.taskId),
        projectRoot: s.projectRoot as string | null,
        role: String(s.role),
        provider: String(s.provider),
        modelId: String(s.modelId),
        worktreeId: s.worktreeId as string | null,
        status: "running",
        pid: null,
        hasWriterLock: String(s.role) === "builder",
        lastDiffHash: newHash,
        retryCount: Number(s.retryCount),
        outputLog: `${String(s.outputLog)}[resumed · fence#${fenceToken}] ${humanEditsDetected ? `Detected human edits (hash ${previousHash?.slice(0, 8)} -> ${newHash?.slice(0, 8)}); continuing from updated tree.` : "Diff unchanged; resuming safely."}\n`,
        decisionSummary: humanEditsDetected ? "Resumed after reconciling human edits." : "Resumed from checkpoint.",
      });
      if (humanEditsDetected) {
        store.appendTaskMemory({
          taskId: String(s.taskId),
          projectRoot: s.projectRoot as string | null,
          kind: "file",
          source: "human",
          content: { sessionId, note: "Human edited worktree during takeover", previousHash, newHash, changedFiles: snap?.changedFiles ?? [] },
        });
      }
      return { session: updated, humanEditsDetected, newDiffHash: newHash };
    }

    stopSession(store: RelayStore, sessionId: string, reason = "Stopped by user"): Record<string, unknown> | null {
      const s = store.getManagedSession(sessionId);
      if (!s) return null;
      this.fenceWriter(String(s.taskId), sessionId);
      store.appendTaskMemory({
        taskId: String(s.taskId),
        projectRoot: s.projectRoot as string | null,
        kind: "recovery",
        source: "human",
        content: { code: "explicit_user_stop", explicitUserStop: true, sessionId, reason },
      });
      return store.upsertManagedSession({
        id: sessionId,
        taskId: String(s.taskId),
        projectRoot: s.projectRoot as string | null,
        role: String(s.role),
        provider: String(s.provider),
        modelId: String(s.modelId),
        worktreeId: s.worktreeId as string | null,
        status: "stopped",
        pid: null,
        hasWriterLock: false,
        lastDiffHash: s.lastDiffHash as string | null,
        retryCount: Number(s.retryCount),
        outputLog: `${String(s.outputLog)}[stopped · fenced] ${reason}\n`,
        decisionSummary: reason,
      });
    }

    /**
     * Spawns a real disposable local child worker process in the worktree (used for real process
     * termination + recovery verification, distinct from provider outages).
     */
    spawnDisposableChild(
      store: RelayStore,
      sessionId: string,
      cwd: string,
      inlineScript: string,
    ): { pid: number; exitPromise: Promise<number | null> } {
      const child = spawn(process.execPath, ["-e", inlineScript], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const pid = child.pid ?? 0;
      this.liveChildren.set(sessionId, child);

      const s = store.getManagedSession(sessionId);
      if (s) {
        store.upsertManagedSession({
          id: sessionId,
          taskId: String(s.taskId),
          projectRoot: s.projectRoot as string | null,
          role: String(s.role),
          provider: String(s.provider),
          modelId: String(s.modelId),
          worktreeId: s.worktreeId as string | null,
          status: "running",
          pid,
          hasWriterLock: Boolean(s.hasWriterLock),
          lastDiffHash: s.lastDiffHash as string | null,
          retryCount: Number(s.retryCount),
          outputLog: `${String(s.outputLog)}[pid ${pid}] started disposable writer process\n`,
          decisionSummary: s.decisionSummary as string | null,
        });
      }

      child.stdout?.on("data", (d: Buffer) => this.appendOutput(store, sessionId, d.toString()));
      child.stderr?.on("data", (d: Buffer) => this.appendOutput(store, sessionId, d.toString()));

      const exitPromise = new Promise<number | null>((resolve) => {
        child.once("exit", (code) => {
          this.liveChildren.delete(sessionId);
          resolve(code);
        });
      });
      return { pid, exitPromise };
    }

    killTrackedChild(sessionId: string): boolean {
      const child = this.liveChildren.get(sessionId);
      if (!child || !child.pid) return false;
      try {
        if (process.platform === "win32") {
          spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
            stdio: "ignore",
            windowsHide: true,
          }).unref();
        } else {
          child.kill("SIGKILL");
        }
        this.liveChildren.delete(sessionId);
        return true;
      } catch {
        return false;
      }
    }

    /**
     * Automatic replacement after a crash, timeout, or quota failure: checkpoints partial edits,
     * stops old writer, picks the next eligible route via the intelligent router, records handoff
     * memory in SQLite, and spawns a replacement session within bounded retries.
     */
    recoverAndReplace(
      store: RelayStore,
      input: {
      crashedSessionId: string;
      worktree: ManagedWorktree;
      failureKind: "injected_interruption" | "process_crash" | "timeout" | "quota_exhausted";
      faultInjection: boolean;
      candidates: readonly RouteCandidate[];
      maxRetries?: number;
      allowSameModelFallback?: boolean;
      remainingGoal?: string;
      approvedChanges?: Array<{ relPath: string; sha256: string | null }>;
      scopedFiles?: Array<{ relPath: string; sha256: string }>;
      failingTests?: {
        commandLabel: string;
        exitCode: number | null;
        stdout: string;
        stderr: string;
      } | null;
      humanEditsDetected?: boolean;
    },
    ): {
      status: "replaced" | "paused_user_control" | "paused_retry_budget" | "paused_no_eligible_route";
      oldSession: Record<string, unknown>;
      newSession: Record<string, unknown> | null;
      newFenceToken: number | null;
      routeDecision: RouteDecision;
      reconciledDiffHash: string;
      changedFiles: string[];
      recoveryLabel: RecoveryCheckpoint["recoveryLabel"];
      checkpoint: RecoveryCheckpoint;
    } {
      const old = store.getManagedSession(input.crashedSessionId);
      if (!old) throw new Error(`Session not found: ${input.crashedSessionId}`);

      const taskId = String(old.taskId);
      const oldStatus = String(old.status);
      const snap = getWorktreeDiff(input.worktree);
      const maxRetries = input.maxRetries ?? 2;
      const nextRetry = Number(old.retryCount ?? 0) + 1;
      const tag = input.faultInjection ? "[FAULT INJECTION]" : "[RUNTIME OUTAGE]";

      // Hard stop: never auto-continue after explicit user stop, pause, or active human takeover!
      const memEntries = store.listTaskMemory(taskId, 30);
      const explicitStop =
        oldStatus === "stopped" ||
        memEntries.some((m) => {
          try {
            const c = JSON.parse(String(m.contentJson)) as { explicitUserStop?: boolean };
            return c.explicitUserStop === true;
          } catch {
            return false;
          }
        });

      if (explicitStop || oldStatus === "paused" || oldStatus === "takeover") {
        const checkpoint: RecoveryCheckpoint = {
          taskId,
          worktreeId: input.worktree.id,
          diffHash: snap.patchHash,
          remainingGoal: input.remainingGoal ?? "",
          approvedChanges: input.approvedChanges ?? [],
          scopedFiles: input.scopedFiles ?? [],
          failingTests: input.failingTests ?? null,
          previousSessionId: input.crashedSessionId,
          replacementSessionId: null,
          previousProvider: String(old.provider),
          replacementProvider: null,
          attemptCount: Number(old.retryCount ?? 0),
          maxRetries,
          faultKind: input.failureKind,
          faultInjection: input.faultInjection,
          recoveryLabel: "none",
          humanEditsDetected: Boolean(input.humanEditsDetected),
          explicitUserStop: explicitStop,
          status: "paused_user_control",
          recordedAt: new Date().toISOString(),
        };
        return {
          status: "paused_user_control",
          oldSession: old,
          newSession: null,
          newFenceToken: null,
          routeDecision: {
            selected: null,
            ranked: [],
            reason: explicitStop
              ? "Explicit user stop recorded; automatic continuation blocked."
              : `Session is in user-controlled state (${oldStatus}); automatic replacement paused.`,
          },
          reconciledDiffHash: snap.patchHash,
          changedFiles: snap.changedFiles,
          recoveryLabel: "none",
          checkpoint,
        };
      }

      // Cancel & fence the old writer before inspecting/reconciling edits so late output is rejected.
      this.fenceWriter(taskId, input.crashedSessionId);

      const markedOld = store.upsertManagedSession({
        id: input.crashedSessionId,
        taskId,
        projectRoot: old.projectRoot as string | null,
        role: String(old.role),
        provider: String(old.provider),
        modelId: String(old.modelId),
        worktreeId: input.worktree.id,
        status: "failed",
        pid: null,
        hasWriterLock: false,
        lastDiffHash: snap.patchHash,
        retryCount: nextRetry,
        outputLog: `${String(old.outputLog)}${tag} ${input.failureKind} detected (writer fenced). Reconciled ${snap.changedFiles.length} partial file(s) (hash ${snap.patchHash.slice(0, 10)}).\n`,
        decisionSummary: `${tag} Fenced & replaced after ${input.failureKind}.`,
      });

      const routeDecision = selectEligibleRoute("builder", input.candidates, {
        excludeProviders: input.allowSameModelFallback ? [] : [String(old.provider)],
        requireZeroCost: true,
      });

      const recoveryLabel: RecoveryCheckpoint["recoveryLabel"] = !routeDecision.selected
        ? "none"
        : routeDecision.selected.provider === String(old.provider)
          ? input.faultInjection
            ? "injected_fault_same_model"
            : "same_model_recovery"
          : "cross_provider_recovery";

      if (nextRetry > maxRetries) {
        const checkpoint: RecoveryCheckpoint = {
          taskId,
          worktreeId: input.worktree.id,
          diffHash: snap.patchHash,
          remainingGoal: input.remainingGoal ?? "",
          approvedChanges: input.approvedChanges ?? [],
          scopedFiles: input.scopedFiles ?? [],
          failingTests: input.failingTests ?? null,
          previousSessionId: input.crashedSessionId,
          replacementSessionId: null,
          previousProvider: String(old.provider),
          replacementProvider: null,
          attemptCount: nextRetry,
          maxRetries,
          faultKind: input.failureKind,
          faultInjection: input.faultInjection,
          recoveryLabel: "none",
          humanEditsDetected: Boolean(input.humanEditsDetected),
          explicitUserStop: false,
          status: "paused_retry_budget",
          recordedAt: new Date().toISOString(),
        };
        store.appendTaskMemory({
          taskId,
          projectRoot: old.projectRoot as string | null,
          kind: "recovery",
          source: "supervisor",
          content: checkpoint,
        });
        return {
          status: "paused_retry_budget",
          oldSession: markedOld,
          newSession: null,
          newFenceToken: null,
          routeDecision,
          reconciledDiffHash: snap.patchHash,
          changedFiles: snap.changedFiles,
          recoveryLabel: "none",
          checkpoint,
        };
      }

      if (!routeDecision.selected) {
        const checkpoint: RecoveryCheckpoint = {
          taskId,
          worktreeId: input.worktree.id,
          diffHash: snap.patchHash,
          remainingGoal: input.remainingGoal ?? "",
          approvedChanges: input.approvedChanges ?? [],
          scopedFiles: input.scopedFiles ?? [],
          failingTests: input.failingTests ?? null,
          previousSessionId: input.crashedSessionId,
          replacementSessionId: null,
          previousProvider: String(old.provider),
          replacementProvider: null,
          attemptCount: nextRetry,
          maxRetries,
          faultKind: input.failureKind,
          faultInjection: input.faultInjection,
          recoveryLabel: "none",
          humanEditsDetected: Boolean(input.humanEditsDetected),
          explicitUserStop: false,
          status: "paused_no_eligible_route",
          recordedAt: new Date().toISOString(),
        };
        store.appendTaskMemory({
          taskId,
          projectRoot: old.projectRoot as string | null,
          kind: "recovery",
          source: "supervisor",
          content: checkpoint,
        });
        return {
          status: "paused_no_eligible_route",
          oldSession: markedOld,
          newSession: null,
          newFenceToken: null,
          routeDecision,
          reconciledDiffHash: snap.patchHash,
          changedFiles: snap.changedFiles,
          recoveryLabel: "none",
          checkpoint,
        };
      }

      const replacementId = `${input.crashedSessionId}-r${nextRetry}`;
      const newFenceToken = this.issueFence(taskId, replacementId);
      const newSession = store.upsertManagedSession({
        id: replacementId,
        taskId,
        projectRoot: old.projectRoot as string | null,
        role: "builder",
        provider: routeDecision.selected.provider,
        modelId: routeDecision.selected.modelId,
        worktreeId: input.worktree.id,
        status: "running",
        pid: null,
        hasWriterLock: true,
        lastDiffHash: snap.patchHash,
        retryCount: nextRetry,
        outputLog: `[replacement · fence#${newFenceToken} · ${recoveryLabel}] Taking over from ${input.crashedSessionId} (${tag} ${input.failureKind}). Starting from reconciled diff hash ${snap.patchHash.slice(0, 10)}.\n`,
        decisionSummary: `${recoveryLabel}: ${routeDecision.reason}`,
      });

      const checkpoint: RecoveryCheckpoint = {
        taskId,
        worktreeId: input.worktree.id,
        diffHash: snap.patchHash,
        remainingGoal: input.remainingGoal ?? "",
        approvedChanges: input.approvedChanges ?? [],
        scopedFiles: input.scopedFiles ?? [],
        failingTests: input.failingTests ?? null,
        previousSessionId: input.crashedSessionId,
        replacementSessionId: replacementId,
        previousProvider: String(old.provider),
        replacementProvider: routeDecision.selected.provider,
        attemptCount: nextRetry,
        maxRetries,
        faultKind: input.failureKind,
        faultInjection: input.faultInjection,
        recoveryLabel,
        humanEditsDetected: Boolean(input.humanEditsDetected),
        explicitUserStop: false,
        status: "interrupted",
        recordedAt: new Date().toISOString(),
      };

      store.appendTaskMemory({
        taskId,
        projectRoot: old.projectRoot as string | null,
        kind: "recovery",
        source: "supervisor",
        content: checkpoint,
      });

      store.appendTaskMemory({
        taskId,
        projectRoot: old.projectRoot as string | null,
        kind: "handoff",
        source: "supervisor",
        content: {
          fromSessionId: input.crashedSessionId,
          toSessionId: replacementId,
          fromProvider: old.provider,
          toProvider: routeDecision.selected.provider,
          toModelId: routeDecision.selected.modelId,
          recoveryLabel,
          reconciledFiles: snap.changedFiles,
          reconciledDiffHash: snap.patchHash,
        },
      });

      return {
        status: "replaced",
        oldSession: markedOld,
        newSession,
        newFenceToken,
        routeDecision,
        reconciledDiffHash: snap.patchHash,
        changedFiles: snap.changedFiles,
        recoveryLabel,
        checkpoint,
      };
    }
  }
