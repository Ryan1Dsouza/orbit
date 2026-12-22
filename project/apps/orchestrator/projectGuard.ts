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

export function stripMatchingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Validates a user-entered absolute folder path (Windows drive, UNC, extended-length \\?\, or POSIX).
 * Accepts surrounding quotes from Windows "Copy as path" and rejects relative or malformed paths.
 */
export function validateAbsoluteFolderPath(
  raw: string,
): { ok: true; path: string } | { ok: false; reason: string } {
  const cleaned = stripMatchingQuotes(raw);
  if (!cleaned) {
    return { ok: false, reason: "Enter an absolute folder path (for example, C:\\Projects\\my-app)." };
  }
  if (/[\x00-\x1f]/.test(cleaned)) {
    return { ok: false, reason: "Folder path contains invalid control characters." };
  }

  let remainder = "";
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(cleaned)) {
    remainder = cleaned.slice(7);
  } else if (/^\\\\[^\\/\s]+[\\/][^\\/\s]+/.test(cleaned)) {
    remainder = cleaned.replace(/^\\\\[^\\/\s]+[\\/][^\\/\s]+/, "");
  } else if (/^[A-Za-z]:[\\/]/.test(cleaned)) {
    remainder = cleaned.slice(3);
  } else if (cleaned.startsWith("/")) {
    remainder = cleaned.slice(1);
  } else {
    return {
      ok: false,
      reason: `Path must be absolute (start with a drive letter like C:\\, UNC \\\\server\\share, or /). Got: "${cleaned}".`,
    };
  }

  if (/[<>:"|?*]/.test(remainder)) {
    return { ok: false, reason: "Folder path contains invalid characters (< > : \" | ? *)." };
  }

  return { ok: true, path: cleaned };
}

/**
 * Validates a new project folder name (single segment only, no traversal or Windows-reserved chars).
 */
export function validateProjectFolderName(
  raw: string,
): { ok: true; name: string } | { ok: false; reason: string } {
  const name = raw.trim();
  if (!name) {
    return { ok: false, reason: "Enter a project folder name." };
  }
  if (name === "." || name === "..") {
    return { ok: false, reason: 'Project folder name cannot be "." or "..".' };
  }
  if (/[\\/]/.test(name)) {
    return { ok: false, reason: "Project folder name cannot contain path separators (/ or \\)." };
  }
  if (/[\x00-\x1f<>:"|?*]/.test(name)) {
    return { ok: false, reason: "Project folder name contains invalid characters." };
  }
  if (/[. ]$/.test(name)) {
    return { ok: false, reason: "Project folder name cannot end with a dot or space." };
  }
  return { ok: true, name };
}

export type FolderPickerKind = "open" | "parent";

export interface FolderPickerTicket {
  seq: number;
  kind: FolderPickerKind;
  projectGeneration: number;
}

/**
 * Coordinates native folder picker invocations so:
 * 1. Only one OS dialog can be in flight at a time (prevents duplicate dialogs).
 * 2. Manual Open/Create invalidates any pending/stuck dialog response so late callbacks cannot overwrite state.
 */
export class FolderPickerGuard {
  private nextSeq = 1;
  private activeSeq: number | null = null;
  private activeKind: FolderPickerKind | null = null;
  private invalidatedBelowSeq = 0;

  begin(kind: FolderPickerKind, projectGeneration: number): FolderPickerTicket | null {
    if (this.activeSeq !== null) return null;
    const seq = this.nextSeq++;
    this.activeSeq = seq;
    this.activeKind = kind;
    return { seq, kind, projectGeneration };
  }

  isActive(): boolean {
    return this.activeSeq !== null;
  }

  getActiveKind(): FolderPickerKind | null {
    return this.activeKind;
  }

  invalidatePending(): void {
    this.invalidatedBelowSeq = this.nextSeq;
  }

  isCurrent(ticket: FolderPickerTicket, currentProjectGeneration: number): boolean {
    return (
      ticket.seq >= this.invalidatedBelowSeq &&
      ticket.seq === this.activeSeq &&
      ticket.projectGeneration === currentProjectGeneration
    );
  }

  finish(ticket: FolderPickerTicket): void {
    if (this.activeSeq === ticket.seq) {
      this.activeSeq = null;
      this.activeKind = null;
    }
  }
}
