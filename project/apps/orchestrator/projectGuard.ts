/**
 * Pure project-isolation helpers used by App.tsx and verified directly by unit tests.
 * Prevents late async responses from Project A overwriting Project B (including rapid A-B-A switches)
 * and prevents stale approvals from targeting the wrong root or changed revision.
 */

export interface ProjectScopeToken {
  generation: number;
  projectRoot: string | null;
}

export function normalizeRootForCompare(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.trim().replace(/^\\\\\?\\/, "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export class ProjectScopeGuard {
  private generation = 0;
  private activeRoot: string | null = null;

  beginProject(root: string | null): ProjectScopeToken {
    this.generation += 1;
    this.activeRoot = root ? root.trim() : null;
    return { generation: this.generation, projectRoot: this.activeRoot };
  }

  capture(): ProjectScopeToken {
    return { generation: this.generation, projectRoot: this.activeRoot };
  }

  isCurrent(token: ProjectScopeToken): boolean {
    return (
      token.generation === this.generation &&
      normalizeRootForCompare(token.projectRoot) === normalizeRootForCompare(this.activeRoot)
    );
  }

  getActiveRoot(): string | null {
    return this.activeRoot;
  }

  getGeneration(): number {
    return this.generation;
  }
}

export function validateApprovalTarget(input: {
  activeProjectRoot: string | null | undefined;
  targetProjectRoot: string | null | undefined;
  expectedRevision?: string | null;
  currentRevision?: string | null;
}): { ok: true } | { ok: false; reason: string } {
  const activeNorm = normalizeRootForCompare(input.activeProjectRoot);
  const targetNorm = normalizeRootForCompare(input.targetProjectRoot);
  if (!activeNorm) {
    return { ok: false, reason: "No active project selected." };
  }
  if (targetNorm && targetNorm !== activeNorm) {
    return {
      ok: false,
      reason: `Stale approval blocked: proposal belongs to "${input.targetProjectRoot}", not active project "${input.activeProjectRoot}".`,
    };
  }
  if (
    input.expectedRevision &&
    input.currentRevision &&
    input.expectedRevision !== input.currentRevision
  ) {
    return {
      ok: false,
      reason: `Stale approval blocked: revision changed (${input.expectedRevision.slice(0, 8)} -> ${input.currentRevision.slice(0, 8)}).`,
    };
  }
  return { ok: true };
}

export type ApprovedRunnerId = "node-test" | "vitest" | "node-script";

export interface ApprovedRunnerSpec {
  id: ApprovedRunnerId;
  label: string;
  available: boolean;
  detectedTestFiles: string[];
  reason: string;
}

export interface ReconciledRunnerSelection {
  runnerId: ApprovedRunnerId;
  scriptPath: string;
  changed: boolean;
  fallbackReason: string | null;
}

export function normalizeScriptRelPath(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Reconciles persisted runner/script UI state against the active project/worktree's
 * freshly detected approved runners so stale selections from a previous project never linger.
 */
export function reconcileRunnerSelection(
  runners: readonly ApprovedRunnerSpec[],
  currentRunnerId: ApprovedRunnerId,
  currentScriptPath: string,
): ReconciledRunnerSelection {
  const normScript = normalizeScriptRelPath(currentScriptPath);
  if (runners.length === 0) {
    const changed = currentRunnerId !== "node-test" || normScript !== "";
    return {
      runnerId: "node-test",
      scriptPath: "",
      changed,
      fallbackReason: changed ? "Reset runner selection because no project runner scan is loaded." : null,
    };
  }

  let target = runners.find((r) => r.id === currentRunnerId);
  let fallbackReason: string | null = null;
  if (!target || !target.available) {
    const replacement =
      runners.find((r) => r.id === "node-test" && r.available) ??
      runners.find((r) => r.id !== "node-script" && r.available) ??
      runners.find((r) => r.available) ??
      runners[0]!;
    fallbackReason = `Runner "${currentRunnerId}" is unavailable in this workspace; switched to "${replacement.id}".`;
    target = replacement;
  }

  if (target.id === "node-script") {
    const match = target.detectedTestFiles.find(
      (f) => normalizeScriptRelPath(f) === normScript,
    );
    if (match) {
      return {
        runnerId: "node-script",
        scriptPath: match,
        changed: currentRunnerId !== "node-script" || currentScriptPath !== match,
        fallbackReason,
      };
    }
    if (target.detectedTestFiles.length > 0) {
      const first = target.detectedTestFiles[0]!;
      return {
        runnerId: "node-script",
        scriptPath: first,
        changed: true,
        fallbackReason: normScript
          ? `Approved script "${normScript}" not found in this workspace; selected "${first}".`
          : fallbackReason,
      };
    }
    const fallback =
      runners.find((r) => r.id === "node-test" && r.available) ??
      runners.find((r) => r.id !== "node-script" && r.available) ??
      runners[0]!;
    return {
      runnerId: fallback.id,
      scriptPath: "",
      changed: true,
      fallbackReason: `No *.test.{js,mjs,cjs} script detected in this workspace; switched to "${fallback.id}".`,
    };
  }

  return {
    runnerId: target.id,
    scriptPath: "",
    changed: currentRunnerId !== target.id || currentScriptPath !== "",
    fallbackReason,
  };
}

export type ApprovedTestPayloadResult =
  | {
      ok: true;
      commandId: ApprovedRunnerId;
      scriptRelPath?: string;
      label: string;
    }
  | {
      ok: false;
      commandId: ApprovedRunnerId;
      reason: string;
    };

/**
 * Builds and validates the exact RPC payload sent by terminal, apply/repair, and parallel test paths.
 * Refuses unavailable runners and arbitrary or unlisted script paths fail-closed.
 */
export function buildApprovedTestPayload(
  runners: readonly ApprovedRunnerSpec[],
  runnerId: ApprovedRunnerId,
  scriptPath: string,
): ApprovedTestPayloadResult {
  const normScript = normalizeScriptRelPath(scriptPath);
  if (runners.length === 0) {
    if (runnerId === "node-script") {
      return {
        ok: false,
        commandId: runnerId,
        reason: "Approved script list is not loaded for this workspace. Refresh or select node --test.",
      };
    }
    if (runnerId === "vitest") {
      return {
        ok: false,
        commandId: runnerId,
        reason: "Local vitest availability has not been scanned for this workspace.",
      };
    }
    return { ok: true, commandId: "node-test", label: "node --test" };
  }

  const runner = runners.find((r) => r.id === runnerId);
  if (!runner || !runner.available) {
    return {
      ok: false,
      commandId: runnerId,
      reason: `Test runner "${runnerId}" is unavailable in this workspace.`,
    };
  }

  if (runnerId === "node-script") {
    if (!normScript) {
      return {
        ok: false,
        commandId: runnerId,
        reason: "Select an approved *.test.{js,mjs,cjs} script before running node-script.",
      };
    }
    const allowed = runner.detectedTestFiles.find(
      (f) => normalizeScriptRelPath(f) === normScript,
    );
    if (!allowed) {
      return {
        ok: false,
        commandId: runnerId,
        reason: `Refused unapproved or stale script "${normScript}". Choose one of the detected *.test.{js,mjs,cjs} files in this workspace.`,
      };
    }
    return {
      ok: true,
      commandId: "node-script",
      scriptRelPath: allowed,
      label: `node ${allowed}`,
    };
  }

  if (runnerId === "vitest") {
    return {
      ok: true,
      commandId: "vitest",
      label: "Local vitest",
    };
  }

  return {
    ok: true,
    commandId: "node-test",
    label: "node --test",
  };
}
