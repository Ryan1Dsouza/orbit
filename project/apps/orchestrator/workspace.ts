import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { redactSecrets } from "./redact.js";
import { sandbox, testCommand } from "./sandbox.js";
import { hashRevision, type RelayStore } from "./store.js";
import { checkActionApproval } from "./verifier.js";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "target",
  ".turbo",
  ".next",
  "build",
  "out",
  "__pycache__",
  ".venv",
  "venv",
  ".cache",
  "coverage",
]);

const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".icns", ".bmp",
  ".exe", ".dll", ".so", ".dylib", ".node", ".wasm",
  ".zip", ".tar", ".gz", ".7z", ".pdf", ".mp4", ".mp3", ".wav",
  ".sqlite", ".sqlite-wal", ".sqlite-shm", ".db", ".woff", ".woff2", ".ttf",
]);

const SECRET_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env($|\.(?!example$).*)/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i,
  /^(credentials|secrets?|tokens?|auth)(\..+)?$/i,
  /^\.(npmrc|pypirc|netrc|git-credentials)$/i,
];

export function isSecretRelativePath(relPath: string): boolean {
  const parts = relPath.replace(/\\/g, "/").split("/");
  return parts.some((segment) =>
    SECRET_FILE_PATTERNS.some((pat) => pat.test(segment)),
  );
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isInsideRoot(rootReal: string, candidateResolved: string): boolean {
  const rel = path.relative(rootReal, candidateResolved);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Validates that a relative path stays strictly inside `rootDir` and does not reference
 * secret files, traversal segments, or symlinks escaping the workspace root.
 */
export function validateRelPath(rootDir: string, relPath: string): { absPath: string; relPath: string } {
  if (!relPath || typeof relPath !== "string") {
    throw new Error("Relative path must be a non-empty string.");
  }
  if (relPath.includes("\0")) {
    throw new Error("Path contains null byte.");
  }
  if (path.isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath) || relPath.startsWith("\\\\")) {
    throw new Error(`Absolute paths are not allowed: ${relPath}`);
  }
  const normalized = path.posix.normalize(relPath.replace(/\\/g, "/")).replace(/^\.\//, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  if (isSecretRelativePath(normalized)) {
    throw new Error(`Secret/credential file access rejected: ${normalized}`);
  }
  const rootReal = realpathSync(rootDir);
  const absPath = path.resolve(rootReal, normalized);
  if (!isInsideRoot(rootReal, absPath)) {
    throw new Error(`Path escapes workspace root: ${relPath}`);
  }
  if (existsSync(absPath)) {
    const realTarget = realpathSync(absPath);
    if (!isInsideRoot(rootReal, realTarget)) {
      throw new Error(`Symlink target escapes workspace root: ${relPath}`);
    }
  }
  return { absPath, relPath: normalized };
}

export interface ScannedFile {
  relPath: string;
  size: number;
  sha256: string;
  preview: string;
  truncated: boolean;
}

export interface WorkspaceContextResult {
  rootDir: string;
  scannedAt: string;
  fileCount: number;
  excludedCount: number;
  excludedSecretsCount: number;
  totalBytes: number;
  files: ScannedFile[];
}

export function scanWorkspaceContext(
  rootDir: string,
  options: { maxFiles?: number; maxBytesPerFile?: number; maxTotalBytes?: number; maxDepth?: number } = {},
): WorkspaceContextResult {
  const maxFiles = options.maxFiles ?? 80;
  const maxBytesPerFile = options.maxBytesPerFile ?? 16_000;
  const maxTotalBytes = options.maxTotalBytes ?? 96_000;
  const maxDepth = options.maxDepth ?? 5;

  const rootReal = realpathSync(rootDir);
  if (!statSync(rootReal).isDirectory()) {
    throw new Error("Workspace path must be a directory.");
  }

  const files: ScannedFile[] = [];
  let excludedCount = 0;
  let excludedSecretsCount = 0;
  let totalBytes = 0;

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || files.length >= maxFiles || totalBytes >= maxTotalBytes) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      excludedCount += 1;
      return;
    }
    for (const name of entries) {
      if (files.length >= maxFiles || totalBytes >= maxTotalBytes) break;
      if (IGNORED_DIRS.has(name)) {
        excludedCount += 1;
        continue;
      }
      const abs = path.join(dir, name);
      const rel = path.relative(rootReal, abs).replace(/\\/g, "/");
      if (isSecretRelativePath(rel)) {
        excludedSecretsCount += 1;
        excludedCount += 1;
        continue;
      }
      let st;
      try {
        st = statSync(abs);
      } catch {
        excludedCount += 1;
        continue;
      }
      if (st.isDirectory()) {
        walk(abs, depth + 1);
        continue;
      }
      if (!st.isFile()) continue;
      const ext = path.extname(name).toLowerCase();
      if (BINARY_EXTENSIONS.has(ext)) {
        excludedCount += 1;
        continue;
      }
      let raw: string;
      try {
        const buf = readFileSync(abs);
        if (buf.includes(0)) {
          excludedCount += 1;
          continue;
        }
        raw = buf.toString("utf8");
      } catch {
        excludedCount += 1;
        continue;
      }
      const hash = sha256Text(raw);
      const redacted = redactSecrets(raw);
      const budgetLeft = Math.max(0, maxTotalBytes - totalBytes);
      const sliceLimit = Math.min(maxBytesPerFile, budgetLeft);
      const truncated = redacted.length > sliceLimit;
      const preview = redacted.slice(0, sliceLimit);
      totalBytes += preview.length;
      files.push({
        relPath: rel,
        size: st.size,
        sha256: hash,
        preview,
        truncated,
      });
    }
  };

  walk(rootReal, 0);

  return {
    rootDir: rootReal,
    scannedAt: new Date().toISOString(),
    fileCount: files.length,
    excludedCount,
    excludedSecretsCount,
    totalBytes,
    files,
  };
}

export interface PatchFileEdit {
  relPath: string;
  /** Pass null for a new file, or the exact sha256 observed before editing for stale protection. */
  expectedSha256: string | null;
  newContent: string;
}

export interface PatchFilePreview {
  relPath: string;
  existed: boolean;
  currentSha256: string | null;
  expectedSha256: string | null;
  stale: boolean;
  addedLines: number;
  removedLines: number;
  diffText: string;
  secretWarning: boolean;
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
  files: PatchFilePreview[];
}

function buildUnifiedDiff(relPath: string, before: string, after: string): {
  diffText: string;
  addedLines: number;
  removedLines: number;
} {
  const aLines = before === "" ? [] : before.replace(/\r\n/g, "\n").split("\n");
  const bLines = after === "" ? [] : after.replace(/\r\n/g, "\n").split("\n");

  let start = 0;
  while (start < aLines.length && start < bLines.length && aLines[start] === bLines[start]) {
    start += 1;
  }
  let endA = aLines.length - 1;
  let endB = bLines.length - 1;
  while (endA >= start && endB >= start && aLines[endA] === bLines[endB]) {
    endA -= 1;
    endB -= 1;
  }

  const out: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`];
  const ctxStart = Math.max(0, start - 2);
  for (let i = ctxStart; i < start; i++) {
    out.push(` ${aLines[i]}`);
  }
  let removedLines = 0;
  for (let i = start; i <= endA; i++) {
    out.push(`-${aLines[i]}`);
    removedLines += 1;
  }
  let addedLines = 0;
  for (let i = start; i <= endB; i++) {
    out.push(`+${bLines[i]}`);
    addedLines += 1;
  }
  const ctxEnd = Math.min(aLines.length - 1, endA + 2);
  for (let i = endA + 1; i <= ctxEnd; i++) {
    out.push(` ${aLines[i]}`);
  }
  // Where the change sits, so that a reader and a reviewer can name the right line.
  const same = start - ctxStart + Math.max(0, ctxEnd - endA);
  const at = (count: number) => `${count ? ctxStart + 1 : ctxStart},${count}`;
  if (addedLines + removedLines > 0) out.splice(2, 0, `@@ -${at(same + removedLines)} +${at(same + addedLines)} @@`);
  return { diffText: redactSecrets(out.join("\n")), addedLines, removedLines };
}

export function previewPatch(
  rootDir: string,
  edits: readonly PatchFileEdit[],
): PatchPreviewResult {
  if (!edits.length) {
    throw new Error("Patch must contain at least one file edit.");
  }
  const rootReal = realpathSync(rootDir);
  const files: PatchFilePreview[] = [];
  let staleCount = 0;
  let totalAdded = 0;
  let totalRemoved = 0;
  let combinedNew = "";

  for (const edit of edits) {
    const { absPath, relPath } = validateRelPath(rootReal, edit.relPath);
    const existed = existsSync(absPath);
    const before = existed ? readFileSync(absPath, "utf8") : "";
    const currentSha256 = existed ? sha256Text(before) : null;
    const stale = currentSha256 !== edit.expectedSha256;
    if (stale) staleCount += 1;
    const { diffText, addedLines, removedLines } = buildUnifiedDiff(
      relPath,
      before,
      edit.newContent,
    );
    totalAdded += addedLines;
    totalRemoved += removedLines;
    combinedNew += `\n${edit.newContent}`;
    const secretWarning = redactSecrets(edit.newContent) !== edit.newContent;
    files.push({
      relPath,
      existed,
      currentSha256,
      expectedSha256: edit.expectedSha256,
      stale,
      addedLines,
      removedLines,
      diffText,
      secretWarning,
    });
  }

  const gate = checkActionApproval(combinedNew, false);
  const patchId = `patch-${sha256Text(JSON.stringify(files.map((f) => [f.relPath, f.currentSha256, f.diffText]))).slice(0, 12)}`;

  return {
    patchId,
    rootDir: rootReal,
    createdAt: new Date().toISOString(),
    staleCount,
    totalAdded,
    totalRemoved,
    approvalRequired: !gate.allowed,
    gateReason: gate.reason,
    files,
  };
}

export interface RollbackEntry {
  relPath: string;
  existed: boolean;
  previousContent: string | null;
  appliedSha256: string;
}

export interface RollbackSnapshot {
  rollbackId: string;
  rootDir: string;
  createdAt: string;
  entries: RollbackEntry[];
}

export interface ApplyPatchResult {
  status: "applied" | "paused_approval_required" | "paused_stale" | "rolled_back_error";
  patchId: string;
  filesWritten: string[];
  staleFiles: string[];
  rollbackSnapshot: RollbackSnapshot | null;
  message: string;
}

export function applyApprovedPatch(
  rootDir: string,
  edits: readonly PatchFileEdit[],
  options: { humanApproved: boolean },
): ApplyPatchResult {
  const preview = previewPatch(rootDir, edits);
  if (options.humanApproved !== true) {
    return {
      status: "paused_approval_required",
      patchId: preview.patchId,
      filesWritten: [],
      staleFiles: [],
      rollbackSnapshot: null,
      message: "Patch NOT applied: explicit human approval is required before writing workspace files.",
    };
  }
  const staleFiles = preview.files.filter((f) => f.stale).map((f) => f.relPath);
  if (staleFiles.length > 0) {
    return {
      status: "paused_stale",
      patchId: preview.patchId,
      filesWritten: [],
      staleFiles,
      rollbackSnapshot: null,
      message: `Patch aborted cleanly because file(s) changed on disk since preview: ${staleFiles.join(", ")}.`,
    };
  }

  const rootReal = realpathSync(rootDir);
  const backups: RollbackEntry[] = [];
  const written: string[] = [];

  try {
    // Capture complete rollback snapshot before mutating disk.
    for (const edit of edits) {
      const { absPath, relPath } = validateRelPath(rootReal, edit.relPath);
      const existed = existsSync(absPath);
      const previousContent = existed ? readFileSync(absPath, "utf8") : null;
      backups.push({
        relPath,
        existed,
        previousContent,
        appliedSha256: sha256Text(edit.newContent),
      });
    }

    for (const edit of edits) {
      const { absPath, relPath } = validateRelPath(rootReal, edit.relPath);
      mkdirSync(path.dirname(absPath), { recursive: true });
      writeFileSync(absPath, edit.newContent, "utf8");
      written.push(relPath);
    }

    const rollbackSnapshot: RollbackSnapshot = {
      rollbackId: `rb-${Date.now()}-${preview.patchId.slice(-6)}`,
      rootDir: rootReal,
      createdAt: new Date().toISOString(),
      entries: backups,
    };

    return {
      status: "applied",
      patchId: preview.patchId,
      filesWritten: written,
      staleFiles: [],
      rollbackSnapshot,
      message: `Applied ${written.length} file edit(s) with rollback snapshot ${rollbackSnapshot.rollbackId}.`,
    };
  } catch (err) {
    // Best-effort atomic rollback of any already-written file.
    for (const entry of backups) {
      if (!written.includes(entry.relPath)) continue;
      try {
        const { absPath } = validateRelPath(rootReal, entry.relPath);
        if (entry.existed && entry.previousContent !== null) {
          writeFileSync(absPath, entry.previousContent, "utf8");
        } else if (!entry.existed && existsSync(absPath)) {
          unlinkSync(absPath);
        }
      } catch {
        // Continue restoring remaining entries.
      }
    }
    return {
      status: "rolled_back_error",
      patchId: preview.patchId,
      filesWritten: [],
      staleFiles: [],
      rollbackSnapshot: null,
      message: `Patch failed and was rolled back: ${redactSecrets(err instanceof Error ? err.message : String(err))}`,
    };
  }
}

/** Folds a later patch into an earlier snapshot, so one rollback undoes both. */
export function mergeRollbackSnapshots(first: RollbackSnapshot, later: RollbackSnapshot): RollbackSnapshot {
  const entries = new Map(first.entries.map((e) => [e.relPath, { ...e }]));
  for (const e of later.entries) {
    const known = entries.get(e.relPath);
    if (known) known.appliedSha256 = e.appliedSha256;
    else entries.set(e.relPath, { ...e });
  }
  return { ...first, entries: Array.from(entries.values()) };
}

/** Restores pre-patch files. A file changed since Relay wrote it is left alone and reported as skipped. */
export function rollbackPatch(snapshot: RollbackSnapshot): {
  restored: string[];
  removed: string[];
  skipped: string[];
} {
  const rootReal = realpathSync(snapshot.rootDir);
  const restored: string[] = [];
  const removed: string[] = [];
  const skipped: string[] = [];

  for (const entry of snapshot.entries) {
    const { absPath, relPath } = validateRelPath(rootReal, entry.relPath);
    if (existsSync(absPath) && sha256Text(readFileSync(absPath, "utf8")) !== entry.appliedSha256) {
      skipped.push(relPath);
      continue;
    }
    if (entry.existed && entry.previousContent !== null) {
      writeFileSync(absPath, entry.previousContent, "utf8");
      restored.push(relPath);
    } else if (!entry.existed) {
      if (existsSync(absPath)) {
        unlinkSync(absPath);
        removed.push(relPath);
      } else {
        skipped.push(relPath);
      }
    }
  }
  return { restored, removed, skipped };
}

export type ApprovedTestCommandId = "node-test" | "vitest" | "node-script";

export interface ProjectTestResult {
  commandId: ApprovedTestCommandId;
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

export interface ApprovedTestRunnerInfo {
  id: ApprovedTestCommandId;
  label: string;
  available: boolean;
  detectedTestFiles: string[];
  reason: string;
}

/**
 * Detects which approved, fixed-argv test runners are available inside `rootDir`.
 * Never executes commands or allows arbitrary shell strings.
 */
export function detectApprovedTestRunners(rootDir: string): ApprovedTestRunnerInfo[] {
  const rootReal = realpathSync(rootDir);
  const scan = scanWorkspaceContext(rootReal, {
    maxFiles: 120,
    maxBytesPerFile: 512,
    maxTotalBytes: 24_000,
  });
  const testScripts = scan.files
    .map((f) => f.relPath)
    .filter((rel) => /(?:^|\/)(?:[^/]+\.)?test\.(?:c|m)?js$/i.test(rel))
    .sort();
  const hasLocalVitest = existsSync(path.join(rootReal, "node_modules", "vitest", "vitest.mjs"));

  return [
    {
      id: "node-test",
      label: "node --test",
      available: true,
      detectedTestFiles: testScripts,
      reason:
        testScripts.length > 0
          ? `Found ${testScripts.length} *.test.{js,mjs,cjs} file(s).`
          : "Node test runner ready, but 0 *.test.* files detected (Relay fails 0-test runs).",
    },
    {
      id: "vitest",
      label: "Local vitest",
      available: hasLocalVitest,
      detectedTestFiles: hasLocalVitest ? testScripts : [],
      reason: hasLocalVitest
        ? "Found workspace node_modules/vitest/vitest.mjs."
        : "Unavailable: no local node_modules/vitest/vitest.mjs in this workspace.",
    },
    {
      id: "node-script",
      label: "Node test script",
      available: testScripts.length > 0,
      detectedTestFiles: testScripts,
      reason:
        testScripts.length > 0
          ? `Select one of ${testScripts.length} approved script(s).`
          : "Unavailable: no *.test.{js,mjs,cjs} script inside workspace.",
    },
  ];
}

/** True when a file could fail on its own: it asserts, throws or sets an exit code. */
function containsChecks(absPath: string): boolean {
  try {
    return /\bassert|\bexpect\s*\(|\bthrow\b|process\.exit/.test(readFileSync(absPath, "utf8"));
  } catch {
    return false;
  }
}

/**
 * Whether a zero exit code is backed by at least one passing check. `node --test` reports a file
 * that registers no tests as one passing test named after the file, so those are discounted.
 */
function ranAnyCheck(root: string, commandId: ApprovedTestCommandId, stdout: string, scriptAbs: string | null): boolean {
  const summaries = Array.from(stdout.matchAll(/^[ℹ#]\s*pass\s+(\d+)/gim));
  const last = summaries[summaries.length - 1];
  if (last) {
    const emptyFiles = Array.from(stdout.matchAll(/^(?:✔|ok \d+ -)\s+(\S.*?\.[cm]?[jt]s)(?:\s+\([\d.]+ms\))?\s*$/gm)).filter(
      (m) => !containsChecks(path.resolve(root, m[1]!)),
    ).length;
    return Number(last[1]) - emptyFiles > 0;
  }
  if (commandId === "node-script") return scriptAbs !== null && containsChecks(scriptAbs);
  return commandId === "vitest";
}

/** Keeps both ends of a long log: failures are usually at the top and the summary at the bottom. */
function clipLog(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n… ${text.length - 2 * half} characters omitted …\n${text.slice(-half)}`;
}

/**
 * Executes ONLY strictly allowlisted deterministic test commands with `shell: false`,
 * closed stdin, bounded timeout, and redacted output logs.
 * Never executes arbitrary shell strings or counts reviewer prose as test execution.
 */
export function runApprovedProjectTest(
  rootDir: string,
  request: {
    commandId: ApprovedTestCommandId;
    scriptRelPath?: string;
    timeoutMs?: number;
    store?: RelayStore;
    workflowId?: string;
  },
): Promise<ProjectTestResult> {
  const rootReal = realpathSync(rootDir);
  const timeoutMs = Math.min(Math.max(request.timeoutMs ?? 20_000, 1_000), 60_000);
  const ctx = scanWorkspaceContext(rootReal, { maxFiles: 40, maxBytesPerFile: 4_000, maxTotalBytes: 40_000 });
  const revisionHash = hashRevision(ctx.files.map((f) => [f.relPath, f.sha256]));

  let executable: string;
  let args: string[];
  let commandLabel: string;
  let scriptAbs: string | null = null;

  if (request.commandId === "node-test") {
    executable = process.execPath;
    args = ["--test"];
    commandLabel = "node --test";
  } else if (request.commandId === "vitest") {
    const localVitest = path.join(rootReal, "node_modules", "vitest", "vitest.mjs");
    if (!existsSync(localVitest)) {
      throw new Error("Local vitest binary not found inside workspace node_modules.");
    }
    executable = process.execPath;
    args = [localVitest, "run"];
    commandLabel = "node node_modules/vitest/vitest.mjs run";
  } else if (request.commandId === "node-script") {
    if (!request.scriptRelPath) {
      throw new Error("commandId 'node-script' requires scriptRelPath.");
    }
    const { absPath, relPath } = validateRelPath(rootReal, request.scriptRelPath);
    if (!/\.(c|m)?js$/i.test(relPath)) {
      throw new Error("Only .js/.mjs/.cjs test scripts are allowed.");
    }
    if (!existsSync(absPath)) {
      throw new Error(`Test script not found: ${relPath}`);
    }
    scriptAbs = absPath;
    executable = process.execPath;
    args = [absPath];
    commandLabel = `node ${relPath}`;
  } else {
    throw new Error(`Disallowed test commandId: ${String(request.commandId)}`);
  }

  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    // Vitest needs native add-ons, which cannot run in the sandbox. It runs only when the project already has it installed.
    const box = request.commandId === "vitest" ? null : sandbox(rootReal, { children: true });
    const locked = box && request.commandId === "node-test" ? testCommand(box) : null;
    const child = spawn(executable, locked?.args ?? args, {
      cwd: rootReal,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      // Minimal safe environment: never leak .env API keys into test subprocesses.
      env: locked?.env ?? box?.env ?? {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        NO_COLOR: "1",
      },
    });

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      box?.close();
      const safeOut = clipLog(redactSecrets(stdout), 12_000);
      const zeroTestsRan = exitCode === 0 && !ranAnyCheck(rootReal, request.commandId, stdout, scriptAbs);
      const baseErr = redactSecrets(stderr).slice(0, 5_600);
      const safeErr = zeroTestsRan
        ? `${baseErr ? `${baseErr}\n` : ""}No tests were executed (${commandLabel} reported 0 tests that ran). Relay refuses to mark 0 tests as passed.`
        : baseErr;
      const passed = !timedOut && exitCode === 0 && !zeroTestsRan;
      const result: ProjectTestResult = {
        commandId: request.commandId,
        executed: true,
        commandLabel,
        exitCode,
        timedOut,
        passed,
        durationMs: Date.now() - started,
        stdout: safeOut,
        stderr: safeErr,
        revisionHash,
      };
      if (request.store && request.workflowId) {
        if (!request.store.getWorkflow(request.workflowId)) {
          request.store.saveWorkflow({
            id: request.workflowId,
            title: `Workspace tests (${commandLabel})`,
            inputJson: JSON.stringify({ rootDir: rootReal, commandId: request.commandId }),
            graphJson: JSON.stringify({ kind: "workspace_test" }),
            status: passed ? "completed" : "failed",
            activeNodeId: "tester",
            approvedFailover: false,
            pendingSideEffect: false,
          });
        }
        request.store.recordEvidence({
          workflowId: request.workflowId,
          revisionHash,
          candidateHash: revisionHash.slice(0, 16),
          passed,
          summary: zeroTestsRan
            ? `${commandLabel} exited 0 but ran 0 tests — marked failed`
            : `${commandLabel} exited ${exitCode ?? "timeout"} in ${result.durationMs}ms`,
          casesJson: JSON.stringify([{ commandLabel, exitCode, timedOut, zeroTestsRan, passed }]),
        });
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      const fallback = setTimeout(() => finish(null), 1_500);
      child.once("close", () => {
        clearTimeout(fallback);
        finish(null);
      });
      try {
        if (process.platform === "win32" && child.pid) {
          const killer = spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
            stdio: "ignore",
            windowsHide: true,
          });
          killer.once("close", () => {
            clearTimeout(fallback);
            setTimeout(() => finish(null), 50);
          });
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        clearTimeout(fallback);
        finish(null);
      }
    }, timeoutMs);

    child.stdout?.on("data", (c: Buffer | string) => {
      stdout += c.toString();
      if (stdout.length > 400_000) stdout = `${stdout.slice(0, 100_000)}\n${stdout.slice(-100_000)}`;
    });
    child.stderr?.on("data", (c: Buffer | string) => {
      if (stderr.length < 16_000) stderr += c.toString();
    });
    child.on("close", (code) => finish(code));
    child.on("error", (err) => {
      stderr += err.message;
      finish(1);
    });
  });
}
