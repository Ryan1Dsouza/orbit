import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { redactSecrets } from "./redact.js";
import { isSecretRelativePath, sha256Text, validateRelPath } from "./workspace.js";

function runGit(
  cwd: string,
  args: readonly string[],
  options: { allowFailure?: boolean; timeoutMs?: number } = {},
): { ok: boolean; stdout: string; stderr: string; exitCode: number } {
  try {
    const out = execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      timeout: options.timeoutMs ?? 15_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      // Minimal safe env: never leak .env API keys into git hooks/subprocesses.
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    return { ok: true, stdout: out.trimEnd(), stderr: "", exitCode: 0 };
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    const stdout = typeof e.stdout === "string" ? e.stdout : e.stdout?.toString("utf8") ?? "";
    const stderr = typeof e.stderr === "string" ? e.stderr : e.stderr?.toString("utf8") ?? e.message ?? "";
    if (options.allowFailure) {
      return { ok: false, stdout: stdout.trimEnd(), stderr: redactSecrets(stderr).trimEnd(), exitCode: e.status ?? 1 };
    }
    throw new Error(`git ${args[0]} failed: ${redactSecrets(stderr || stdout || "unknown error")}`);
  }
}

export interface GitRepoInfo {
  isGitRepo: boolean;
  isUnbornHead: boolean;
  repoRoot: string;
  headSha: string | null;
  branch: string | null;
  dirtyFiles: string[];
  isDirty: boolean;
}

export function inspectGitRepo(dir: string): GitRepoInfo {
  const realDir = realpathSync(dir);
  const top = runGit(realDir, ["rev-parse", "--show-toplevel"], { allowFailure: true });
  if (!top.ok || !top.stdout.trim()) {
    return {
      isGitRepo: false,
      isUnbornHead: false,
      repoRoot: realDir,
      headSha: null,
      branch: null,
      dirtyFiles: [],
      isDirty: false,
    };
  }
  const repoRoot = realpathSync(top.stdout.trim());
  const head = runGit(repoRoot, ["rev-parse", "HEAD"], { allowFailure: true });
  const branch = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFailure: true });
  const status = runGit(repoRoot, ["status", "--porcelain=v1"], { allowFailure: true });
  const dirtyFiles = status.stdout
    .split(/\r?\n/)
    .map((l) => l.slice(3).trim())
    .filter(Boolean);
  const headSha = head.ok && head.stdout.trim() ? head.stdout.trim() : null;

  return {
    isGitRepo: true,
    isUnbornHead: !headSha,
    repoRoot,
    headSha,
    branch: branch.ok && branch.stdout.trim() ? branch.stdout.trim() : null,
    dirtyFiles,
    isDirty: dirtyFiles.length > 0,
  };
}

export interface InitGitResult {
  ok: boolean;
  status: "initialized" | "already_git_repo" | "parent_git_repo" | "not_empty" | "git_unavailable" | "failed";
  gitInfo: GitRepoInfo | null;
  message: string;
}

/**
 * Safely initializes a brand-new EMPTY directory with Git + an empty baseline commit so
 * isolated worktrees & parallel runs can start without manual shell setup.
 *  - Never reinitializes an existing `.git` folder.
 *  - Never touches or nests inside a parent Git repo.
 *  - Refuses non-empty directories (never stages user files).
 *  - Uses per-command `-c user.name`/`-c user.email` (never modifies global Git config).
 */
export function initEmptyGitRepoWithBaselineCommit(dir: string): InitGitResult {
  if (!existsSync(dir)) {
    return {
      ok: false,
      status: "failed",
      gitInfo: null,
      message: `Directory does not exist: ${dir}`,
    };
  }
  const realDir = realpathSync(dir);

  // Check git CLI availability cleanly first.
  const ver = runGit(realDir, ["--version"], { allowFailure: true });
  if (!ver.ok) {
    return {
      ok: false,
      status: "git_unavailable",
      gitInfo: null,
      message: "Git CLI is not available on PATH. Install Git or continue in plain folder mode (sequential edits only).",
    };
  }

  // Refuse existing repos or parent repos — never reinitialize or nest!
  const existing = inspectGitRepo(realDir);
  if (existing.isGitRepo) {
    const isSameRoot =
      existing.repoRoot.replace(/^\\\\\?\\/, "").toLowerCase() ===
      realDir.replace(/^\\\\\?\\/, "").toLowerCase();
    return {
      ok: false,
      status: isSameRoot ? "already_git_repo" : "parent_git_repo",
      gitInfo: existing,
      message: isSameRoot
        ? existing.isUnbornHead
          ? "This folder is already a Git repository with an unborn HEAD (no commits yet). Relay never auto-commits existing repositories."
          : "This folder is already an initialized Git repository. Relay never reinitializes existing repositories."
        : `This folder sits inside an existing parent Git repository (${existing.repoRoot}). Relay refuses to touch or nest inside parent repos.`,
    };
  }

  // Refuse non-empty directories so user files are never staged or disturbed.
  const entries = readdirSync(realDir);
  if (entries.length > 0) {
    return {
      ok: false,
      status: "not_empty",
      gitInfo: existing,
      message: `Folder is not empty (${entries.length} item(s) present). Relay only auto-initializes brand-new empty folders to protect existing files.`,
    };
  }

  const initRes = runGit(realDir, ["init", "-b", "main"], { allowFailure: true });
  if (!initRes.ok) {
    // Fallback for older git lacking `-b`.
    const fallbackInit = runGit(realDir, ["init"], { allowFailure: true });
    if (!fallbackInit.ok) {
      return {
        ok: false,
        status: "failed",
        gitInfo: null,
        message: `git init failed: ${fallbackInit.stderr || "unknown error"}`,
      };
    }
  }

  const commitRes = runGit(
    realDir,
    [
      "-c",
      "user.name=Relay Local",
      "-c",
      "user.email=relay@local.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "chore: baseline empty commit for Relay worktrees",
    ],
    { allowFailure: true },
  );
  if (!commitRes.ok) {
    return {
      ok: false,
      status: "failed",
      gitInfo: inspectGitRepo(realDir),
      message: `Empty baseline commit failed: ${commitRes.stderr || "check Git installation or permissions"}.`,
    };
  }

  const info = inspectGitRepo(realDir);
  return {
    ok: true,
    status: "initialized",
    gitInfo: info,
    message: `Initialized Git (${info.branch ?? "main"} @ ${info.headSha?.slice(0, 7) ?? "HEAD"}) with empty baseline commit. Isolated worktrees and parallel runs are ready.`,
  };
}

export interface ManagedWorktree {
  id: string;
  taskId: string;
  writerId: string;
  repoRoot: string;
  worktreePath: string;
  branchName: string;
  baseHeadSha: string;
  createdAt: string;
}

function sanitizeSegment(raw: string): string {
  const s = raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return s.slice(0, 32) || "item";
}

/**
 * Creates an isolated Git worktree and branch in a sibling directory off the recorded HEAD SHA.
 * Dirty user edits in `repoRoot` are preserved untouched and never overwritten.
 */
export function createIsolatedWorktree(
  repoDir: string,
  taskId: string,
  writerId: string,
): ManagedWorktree {
  const info = inspectGitRepo(repoDir);
  if (!info.isGitRepo || !info.headSha) {
    throw new Error("Directory must be an initialized Git repository with at least one commit to create a worktree.");
  }

  const safeTask = sanitizeSegment(taskId);
  const safeWriter = sanitizeSegment(writerId);
  const repoBase = path.basename(info.repoRoot);
  const parentDir = path.dirname(info.repoRoot);
  const wtRoot = path.join(parentDir, `${repoBase}.relay-worktrees`);
  mkdirSync(wtRoot, { recursive: true });

  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const worktreePath = path.join(wtRoot, `${safeTask}-${safeWriter}-${suffix}`);
  const branchName = `relay/${safeTask}/${safeWriter}-${suffix}`;

  runGit(info.repoRoot, ["worktree", "add", "-b", branchName, worktreePath, info.headSha]);

  return {
    id: `wt-${safeTask}-${safeWriter}-${suffix}`,
    taskId,
    writerId,
    repoRoot: info.repoRoot,
    worktreePath: realpathSync(worktreePath),
    branchName,
    baseHeadSha: info.headSha,
    createdAt: new Date().toISOString(),
  };
}

export interface WorktreeDiffSnapshot {
  worktreeId: string;
  branchName: string;
  baseHeadSha: string;
  changedFiles: string[];
  untrackedFiles: string[];
  excludedSecretFiles: string[];
  diffText: string;
  patchHash: string;
  isDirty: boolean;
}

/**
 * Reads the real diff + untracked non-secret files inside an isolated worktree without modifying it.
 */
export function getWorktreeDiff(wt: ManagedWorktree): WorktreeDiffSnapshot {
  const status = runGit(wt.worktreePath, ["status", "--porcelain=v1"], { allowFailure: true });
  const trackedSet = new Set<string>();
  const untrackedFiles: string[] = [];
  const excludedSecretFiles: string[] = [];

  for (const rawLine of status.stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const code = rawLine.slice(0, 2);
    const rel = rawLine.slice(3).trim().replace(/\\/g, "/");
    if (!rel) continue;
    if (isSecretRelativePath(rel)) {
      excludedSecretFiles.push(rel);
      continue;
    }
    if (code === "??") {
      untrackedFiles.push(rel);
    } else {
      trackedSet.add(rel);
    }
  }

  const diffRes = runGit(wt.worktreePath, ["diff", wt.baseHeadSha], { allowFailure: true });
  const chunks: string[] = [];
  if (diffRes.stdout.trim()) {
    chunks.push(diffRes.stdout);
  }
  for (const rel of untrackedFiles.sort()) {
    try {
      const { absPath } = validateRelPath(wt.worktreePath, rel);
      const body = readFileSync(absPath, "utf8");
      const lines = body.replace(/\r\n/g, "\n").split("\n").map((l) => `+${l}`).join("\n");
      chunks.push(`--- /dev/null\n+++ b/${rel}\n${lines}`);
    } catch {
      // Skip unreadable/unsafe file.
    }
  }

  const diffText = redactSecrets(chunks.join("\n\n"));
  const changedFiles = Array.from(new Set([...trackedSet, ...untrackedFiles])).sort();
  const patchHash = sha256Text(JSON.stringify({ baseHeadSha: wt.baseHeadSha, changedFiles, diffText }));

  return {
    worktreeId: wt.id,
    branchName: wt.branchName,
    baseHeadSha: wt.baseHeadSha,
    changedFiles,
    untrackedFiles: untrackedFiles.sort(),
    excludedSecretFiles,
    diffText,
    patchHash,
    isDirty: changedFiles.length > 0 || excludedSecretFiles.length > 0,
  };
}

export interface ConflictReport {
  hasConflict: boolean;
  overlappingFiles: string[];
  details: string[];
}

export function detectWorktreeConflicts(
  worktrees: readonly ManagedWorktree[],
): ConflictReport {
  const fileOwners = new Map<string, string[]>();
  const fileHashes = new Map<string, Map<string, string>>();

  for (const wt of worktrees) {
    const snap = getWorktreeDiff(wt);
    for (const rel of snap.changedFiles) {
      const owners = fileOwners.get(rel) ?? [];
      owners.push(wt.writerId);
      fileOwners.set(rel, owners);

      try {
        const { absPath } = validateRelPath(wt.worktreePath, rel);
        const contentHash = existsSync(absPath) ? sha256Text(readFileSync(absPath, "utf8")) : "DELETED";
        const map = fileHashes.get(rel) ?? new Map<string, string>();
        map.set(wt.writerId, contentHash);
        fileHashes.set(rel, map);
      } catch {
        // Ignore unsafe paths here; caught during validation.
      }
    }
  }

  const overlappingFiles: string[] = [];
  const details: string[] = [];
  for (const [rel, owners] of fileOwners.entries()) {
    if (owners.length > 1) {
      const uniqueHashes = new Set((fileHashes.get(rel) ?? new Map()).values());
      if (uniqueHashes.size > 1) {
        overlappingFiles.push(rel);
        details.push(`Conflicting edits to "${rel}" by writers: ${owners.join(", ")}.`);
      } else {
        details.push(`Identical concurrent edit to "${rel}" by writers: ${owners.join(", ")} (auto-compatible).`);
      }
    }
  }

  return {
    hasConflict: overlappingFiles.length > 0,
    overlappingFiles,
    details,
  };
}

export interface CombinedCandidateResult {
  status: "ready" | "conflict";
  candidatePath: string | null;
  candidateHash: string | null;
  includedFiles: string[];
  conflicts: ConflictReport;
  baseHeadSha: string;
}

/**
 * Builds an isolated combined candidate directory off `baseHeadSha` containing non-conflicting
 * edits from multiple concurrent writers. Never mutates the user's main repo directory.
 */
export function buildCombinedCandidate(
  repoDir: string,
  worktrees: readonly ManagedWorktree[],
): CombinedCandidateResult {
  const info = inspectGitRepo(repoDir);
  if (!info.isGitRepo || !info.headSha) {
    throw new Error("Repository must be an initialized Git repository.");
  }
  const baseHeadSha = worktrees[0]?.baseHeadSha ?? info.headSha;
  const conflicts = detectWorktreeConflicts(worktrees);
  if (conflicts.hasConflict) {
    return {
      status: "conflict",
      candidatePath: null,
      candidateHash: null,
      includedFiles: [],
      conflicts,
      baseHeadSha,
    };
  }

  const repoBase = path.basename(info.repoRoot);
  const candidatePath = path.join(
    path.dirname(info.repoRoot),
    `${repoBase}.relay-worktrees`,
    `candidate-${Date.now().toString(36)}`,
  );
  mkdirSync(path.dirname(candidatePath), { recursive: true });
  runGit(info.repoRoot, ["worktree", "add", "--detach", candidatePath, baseHeadSha]);

  const includedFiles: string[] = [];
  const fileDigestParts: string[] = [];
  for (const wt of worktrees) {
    const snap = getWorktreeDiff(wt);
    for (const rel of snap.changedFiles) {
      const src = validateRelPath(wt.worktreePath, rel);
      const dst = validateRelPath(candidatePath, rel);
      if (existsSync(src.absPath)) {
        mkdirSync(path.dirname(dst.absPath), { recursive: true });
        copyFileSync(src.absPath, dst.absPath);
        fileDigestParts.push(`${rel}:${sha256Text(readFileSync(dst.absPath, "utf8"))}`);
      } else if (existsSync(dst.absPath)) {
        unlinkSync(dst.absPath);
        fileDigestParts.push(`${rel}:DELETED`);
      }
      if (!includedFiles.includes(rel)) includedFiles.push(rel);
    }
  }

  const candidateHash = sha256Text(JSON.stringify({ baseHeadSha, files: fileDigestParts.sort() }));
  return {
    status: "ready",
    candidatePath: realpathSync(candidatePath),
    candidateHash,
    includedFiles: includedFiles.sort(),
    conflicts,
    baseHeadSha,
  };
}

export interface ApplyWorktreeResult {
  status: "applied" | "paused_approval_required" | "paused_stale_base" | "paused_dirty_overlap";
  appliedFiles: string[];
  message: string;
  baseHeadSha: string;
}

/**
 * Applies verified non-secret files from an isolated worktree (or combined candidate) back to the
 * main repo ONLY after explicit human approval, verifying base HEAD hasn't drifted and dirty
 * user files will never be overwritten.
 */
export function applyApprovedWorktreeToMain(
  repoDir: string,
  sourceWorktreePath: string,
  changedFiles: readonly string[],
  expectedBaseHeadSha: string,
  options: { humanApproved: boolean },
): ApplyWorktreeResult {
  if (options.humanApproved !== true) {
    return {
      status: "paused_approval_required",
      appliedFiles: [],
      baseHeadSha: expectedBaseHeadSha,
      message: "Approval required before applying worktree changes to main repo.",
    };
  }

  const info = inspectGitRepo(repoDir);
  if (!info.isGitRepo || !info.headSha) {
    throw new Error("Target must be an initialized Git repository.");
  }
  if (info.headSha !== expectedBaseHeadSha) {
    return {
      status: "paused_stale_base",
      appliedFiles: [],
      baseHeadSha: expectedBaseHeadSha,
      message: `Main repo HEAD moved (${expectedBaseHeadSha.slice(0, 7)} -> ${info.headSha.slice(0, 7)}). Re-review before applying.`,
    };
  }

  const dirtyOverlap = changedFiles.filter((f) =>
    info.dirtyFiles.some((d) => d.replace(/\\/g, "/") === f.replace(/\\/g, "/")),
  );
  if (dirtyOverlap.length > 0) {
    return {
      status: "paused_dirty_overlap",
      appliedFiles: [],
      baseHeadSha: expectedBaseHeadSha,
      message: `Refusing to overwrite dirty user file(s) in main repo: ${dirtyOverlap.join(", ")}.`,
    };
  }

  const appliedFiles: string[] = [];
  for (const rel of changedFiles) {
    const src = validateRelPath(sourceWorktreePath, rel);
    const dst = validateRelPath(info.repoRoot, rel);
    if (existsSync(src.absPath)) {
      mkdirSync(path.dirname(dst.absPath), { recursive: true });
      const content = readFileSync(src.absPath, "utf8");
      writeFileSync(dst.absPath, content, "utf8");
      appliedFiles.push(dst.relPath);
    }
  }

  return {
    status: "applied",
    appliedFiles,
    baseHeadSha: expectedBaseHeadSha,
    message: `Applied ${appliedFiles.length} verified file(s) to ${info.repoRoot} without touching unrelated dirty edits.`,
  };
}

/**
 * Safely removes a Relay-managed worktree ONLY if clean (never force-deletes dirty user work).
 */
export function safeRemoveWorktree(wt: ManagedWorktree): { removed: boolean; reason: string } {
  if (!existsSync(wt.worktreePath)) {
    return { removed: false, reason: "Worktree directory already absent." };
  }
  const snap = getWorktreeDiff(wt);
  if (snap.isDirty) {
    return {
      removed: false,
      reason: `Preserved dirty worktree (${snap.changedFiles.length} modified file(s)). Relay never force-deletes edits.`,
    };
  }
  const res = runGit(wt.repoRoot, ["worktree", "remove", wt.worktreePath], { allowFailure: true });
  if (!res.ok) {
    return { removed: false, reason: `Git kept worktree safely: ${res.stderr}` };
  }
  // Double-check cleanup only if directory vanished cleanly.
  if (existsSync(wt.worktreePath)) {
    try {
      rmSync(wt.worktreePath, { recursive: false });
    } catch {
      // Leave intact if non-empty.
    }
  }
  return { removed: true, reason: `Cleanly removed ${wt.worktreePath}.` };
}

/** Helper used only in isolated disposable test fixtures to check candidate cleanup. */
export function safeRemoveCandidateWorktree(repoDir: string, candidatePath: string): boolean {
  const info = inspectGitRepo(repoDir);
  if (!info.isGitRepo || !existsSync(candidatePath)) return false;
  const res = runGit(info.repoRoot, ["worktree", "remove", candidatePath], { allowFailure: true });
  return res.ok;
}
