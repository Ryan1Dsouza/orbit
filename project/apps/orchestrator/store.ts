import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactSecrets } from "./redact.js";
import {
  containsUnredactedSecret,
  normalizeProjectKey,
  normalizeTopicKey,
  sanitizeMemoryContent,
  type ProjectMemoryKind,
  type ProjectMemoryProvenance,
  type ProjectMemoryStatus,
  type StoredProjectMemory,
} from "./projectMemory.js";

export interface TeamBusMessage {
  seq: number;
  runId: string;
  type: string;
  sender: string;
  recipient: string;
  taskId: string | null;
  body: string;
  data?: unknown;
  createdAt: string;
}

export interface EmployeeOutcome {
  employeeId: string;
  runId: string;
  taskId: string;
  role: string;
  language: string;
  passed: boolean;
  failureKind: string | null;
  repairs: number;
  latencyMs: number;
  source: "project" | "benchmark";
  createdAt: string;
}

export interface StoredSession {
  id: string;
  title: string;
  activeProvider: string;
  activeModel: string;
  providerSessionId: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoredMessage {
  id: string;
  sessionId: string;
  turnIndex: number;
  role: "system" | "user" | "assistant";
  content: string;
  provider: string;
  modelId: string;
  outcome: string;
  errorCode: string | null;
  durationMs: number | null;
  tokensJson: string | null;
  createdAt: string;
}

export interface StoredProject {
  rootPath: string;
  name: string;
  lastOpenedAt: string;
}

export interface StoredWorkflow {
  id: string;
  title: string;
  projectRoot?: string | null;
  revisionHash: string;
  inputJson: string;
  graphJson: string;
  status: string;
  activeNodeId: string | null;
  approvedFailover: boolean;
  pendingSideEffect: boolean;
  gitSnapshotHash: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StoredCheckpoint {
  id: string;
  workflowId: string;
  stepIndex: number;
  nodeId: string;
  revisionHash: string;
  stateJson: string;
  createdAt: string;
}

export interface StoredActionLedgerEntry {
  id: string;
  workflowId: string;
  idempotencyKey: string;
  actionType: string;
  provider: string;
  modelId: string;
  status: "pending" | "completed" | "failed" | "skipped_duplicate" | "blocked";
  detail: string;
  revisionHash: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoredVerificationEvidence {
  id: string;
  workflowId: string;
  revisionHash: string;
  candidateHash: string;
  passed: boolean;
  stale: boolean;
  summary: string;
  casesJson: string;
  createdAt: string;
}

export interface StoredEvent {
  id: string;
  workflowId: string | null;
  level: "info" | "warn" | "error";
  source: string;
  code: string;
  message: string;
  payloadJson: string | null;
  createdAt: string;
}

export interface StoredReviewShare {
  id: string;
  taskId: string;
  workflowId: string;
  projectRoot: string;
  projectKey: string;
  title: string;
  revisionHash: string;
  diffText: string;
  contextSummary: string;
  status: "pending" | "reviewed" | "revoked" | "stale";
  sharedBy: string;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

/** One round of reviews that Claude does from a single message. */
export interface StoredReviewSession {
  id: string;
  /** The work it covers. A rework is a new workflow of the same session. */
  workflows: string[];
  /** The newest version shared in it. */
  shareId: string;
  /** That version still has to be reviewed. */
  pending: boolean;
  /** Claude has received that version. */
  delivered: boolean;
  reviews: number;
  /** Claude is waiting for the next version at this moment. */
  waiting: boolean;
  activeAt: string;
  ended: "approved" | "limit" | "quiet" | "stopped" | "replaced" | null;
}

export const MAX_SESSION_REVIEWS = 5;
/** Claude needs a moment between two waits. */
const WAITING_FRESH_MS = 30_000;

export interface StoredReviewFinding {
  id: string;
  shareId: string;
  taskId: string;
  workflowId: string;
  projectKey: string;
  revisionHash: string;
  idempotencyKey: string;
  reviewerClient: string;
  isClaudeClient: boolean;
  verdict: "approved" | "changes_requested" | "needs_discussion";
  summary: string;
  findings: Array<{ severity: "high" | "medium" | "low" | "info"; file?: string; line?: number; message: string }>;
  countedAsExecution: false;
  createdAt: string;
}

export function isClaudeClientName(raw: string): boolean {
  // MCP clientInfo.name is strictly self-reported and unverified.
  // Only match exact Claude Desktop aliases — never generic substrings like "claude-code" or "claude-cli".
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, " ");
  return (
    normalized === "claude desktop" ||
    normalized === "claude-desktop" ||
    normalized === "claude-ai"
  );
}

function sanitizeUntrustedReviewText(raw: string, maxLen: number): string {
  // Strip control chars (except newline/tab) and redact any secret literals before persisting/displaying.
  const noCtrl = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  return redactSecrets(noCtrl.trim().replace(/\r\n/g, "\n")).slice(0, maxLen);
}

export const SYNTHETIC_BUGGY_DIFF = `--- a/discount.mjs
+++ b/discount.mjs
@@ -1,4 +1,4 @@
 export function freeShipping(totalCents, discountCents) {
-  return totalCents - discountCents >= 5000;
+  return totalCents >= 5000; // BUG: ignores integer discountCents!
 }
--- a/discount.test.mjs
+++ b/discount.test.mjs
@@ -1,3 +1,5 @@
+import test from "node:test";
+import assert from "node:assert/strict";
 import { freeShipping } from "./discount.mjs";
+test("rejects discounted total below 5000", () => assert.equal(freeShipping(6000, 1500), false));
`;

export interface StoredIdeTaskShare {
  id: string;
  taskId: string;
  workflowId: string;
  projectRoot: string;
  projectKey: string;
  worktreeId: string | null;
  worktreePath: string | null;
  baseHeadSha: string | null;
  revisionHash: string;
  title: string;
  briefText: string;
  status: "pending" | "proposal_received" | "revoked" | "stale";
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

export interface StoredIdeProposal {
  id: string;
  shareId: string;
  taskId: string;
  workflowId: string;
  projectKey: string;
  worktreeId: string | null;
  revisionHash: string;
  clientName: string;
  summary: string;
  proposedFiles: Array<{ relPath: string; newContent: string }>;
  status: "awaiting_patch_approval" | "rejected";
  countedAsExecution: false;
  createdAt: string;
}

export const SYNTHETIC_IDE_TASK_BRIEF =
  "Fix `freeShipping(totalCents, discountCents)` in `discount.mjs` so orders qualify only when `totalCents - discountCents >= 5000` (integer cents). Include a `node:test` file `discount.test.mjs`. Return proposed files via `relay_ide_submit_proposal` — do NOT modify disk or run shell commands.";

export function hashRevision(input: unknown): string {
  const canonical =
    typeof input === "string" ? input : JSON.stringify(input ?? {});
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function defaultRelayDbPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.RELAY_DB_PATH && env.RELAY_DB_PATH.trim()) {
    return env.RELAY_DB_PATH.trim();
  }
  if (process.platform === "win32" && env.LOCALAPPDATA) {
    return path.join(env.LOCALAPPDATA, "Relay", "relay.sqlite");
  }
  return path.join(os.homedir(), ".local", "share", "relay", "relay.sqlite");
}

export class RelayStore {
  private readonly db: DatabaseSync;
  public readonly dbPath: string;
  private seq = 0;

  constructor(dbPath: string = ":memory:") {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    // The desktop worker and each MCP client open this file from separate processes. Wait for a
    // concurrent writer instead of failing at once with "database is locked" (the default is 0 ms).
    this.db = new DatabaseSync(dbPath, { timeout: 5_000 });
    this.enableWal();
    this.db.exec("PRAGMA foreign_keys = ON;");
    // One process migrates at a time; the others wait here and then find the schema in place.
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.migrate();
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  /** SQLite does not apply the busy timeout to the switch into WAL, so retry it here. */
  private enableWal(): void {
    const deadline = Date.now() + 5_000;
    for (;;) {
      try {
        this.db.exec("PRAGMA journal_mode = WAL;");
        return;
      } catch (err) {
        if (Date.now() >= deadline || !/locked|busy/i.test(err instanceof Error ? err.message : "")) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    // The counter is per process, so the random part is what keeps ids unique between processes.
    return `${prefix}-${Date.now()}-${this.seq}-${randomBytes(4).toString("hex")}`;
  }

  private nowIso(): string {
    return new Date().toISOString();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        active_provider TEXT NOT NULL,
        active_model TEXT NOT NULL,
        provider_session_id TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_index INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        provider TEXT NOT NULL,
        model_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        error_code TEXT,
        duration_ms INTEGER,
        tokens_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workflows (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        revision_hash TEXT NOT NULL,
        input_json TEXT NOT NULL,
        graph_json TEXT NOT NULL,
        status TEXT NOT NULL,
        active_node_id TEXT,
        approved_failover INTEGER NOT NULL DEFAULT 0,
        pending_side_effect INTEGER NOT NULL DEFAULT 0,
        git_snapshot_hash TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
        step_index INTEGER NOT NULL,
        node_id TEXT NOT NULL,
        revision_hash TEXT NOT NULL,
        state_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS action_ledger (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
        idempotency_key TEXT NOT NULL UNIQUE,
        action_type TEXT NOT NULL,
        provider TEXT NOT NULL,
        model_id TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT NOT NULL,
        revision_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS verification_evidence (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
        revision_hash TEXT NOT NULL,
        candidate_hash TEXT NOT NULL,
        passed INTEGER NOT NULL,
        stale INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL,
        cases_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        workflow_id TEXT,
        level TEXT NOT NULL,
        source TEXT NOT NULL,
        code TEXT NOT NULL,
        message TEXT NOT NULL,
        payload_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        root_path TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        last_opened_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, turn_index);
      CREATE INDEX IF NOT EXISTS idx_checkpoints_workflow ON checkpoints(workflow_id, step_index);
      CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_evidence_workflow ON verification_evidence(workflow_id, created_at DESC);
    `);

    // Team coordination. Additive tables only, so older databases keep working.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS team_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        type TEXT NOT NULL,
        sender TEXT NOT NULL,
        recipient TEXT NOT NULL,
        task_id TEXT,
        body TEXT NOT NULL,
        data_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_team_messages_run ON team_messages(run_id, seq);

      CREATE TABLE IF NOT EXISTS employees (
        id TEXT PRIMARY KEY,
        profile_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS employee_outcomes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        role TEXT NOT NULL,
        language TEXT NOT NULL,
        passed INTEGER NOT NULL,
        failure_kind TEXT,
        repairs INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_outcomes_employee ON employee_outcomes(employee_id, seq);

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `);

    // Safe forward migration: add project_root column to workflows if missing.
    const cols = this.db.prepare("PRAGMA table_info(workflows)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "project_root")) {
      this.db.exec("ALTER TABLE workflows ADD COLUMN project_root TEXT;");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_workflows_project ON workflows(project_root, updated_at DESC);");

    // Agent of Empires-inspired durable worktrees, supervised sessions & shared task memory.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS worktrees (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        writer_id TEXT NOT NULL,
        repo_root TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        base_head_sha TEXT NOT NULL,
        patch_hash TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS managed_sessions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        project_root TEXT,
        role TEXT NOT NULL,
        provider TEXT NOT NULL,
        model_id TEXT NOT NULL,
        worktree_id TEXT,
        status TEXT NOT NULL,
        pid INTEGER,
        has_writer_lock INTEGER NOT NULL DEFAULT 0,
        last_diff_hash TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        output_log TEXT NOT NULL DEFAULT '',
        decision_summary TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_memory (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        project_root TEXT,
        kind TEXT NOT NULL,
        source TEXT NOT NULL,
        content_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_task ON managed_sessions(task_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memory_task ON task_memory(task_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS project_memory (
        id TEXT PRIMARY KEY,
        project_root TEXT NOT NULL,
        project_key TEXT NOT NULL,
        topic_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'approved',
        source_run_id TEXT,
        source_task_id TEXT,
        source_revision TEXT,
        provenance TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        supersedes_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_project_memory_key ON project_memory(project_key, status, created_at DESC);

      CREATE TABLE IF NOT EXISTS review_shares (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        project_root TEXT NOT NULL,
        project_key TEXT NOT NULL,
        title TEXT NOT NULL,
        revision_hash TEXT NOT NULL,
        diff_text TEXT NOT NULL,
        context_summary TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        shared_by TEXT NOT NULL DEFAULT 'human',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS review_findings (
        id TEXT PRIMARY KEY,
        share_id TEXT NOT NULL REFERENCES review_shares(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        revision_hash TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        reviewer_client TEXT NOT NULL,
        is_claude_client INTEGER NOT NULL DEFAULT 0,
        verdict TEXT NOT NULL,
        summary TEXT NOT NULL,
        findings_json TEXT NOT NULL DEFAULT '[]',
        counted_as_execution INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS review_sessions (
        id TEXT PRIMARY KEY,
        project_key TEXT NOT NULL,
        workflows TEXT NOT NULL,
        shares TEXT NOT NULL,
        share_id TEXT NOT NULL,
        delivered_share_id TEXT,
        reviews INTEGER NOT NULL DEFAULT 0,
        waiting_at TEXT,
        active_at TEXT NOT NULL,
        ended TEXT
      );

      CREATE TABLE IF NOT EXISTS provider_cooldowns (
        provider TEXT PRIMARY KEY,
        cooldown_until_ms INTEGER,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_review_shares_proj ON review_shares(project_key, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_review_findings_wf ON review_findings(workflow_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS ide_task_shares (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        project_root TEXT NOT NULL,
        project_key TEXT NOT NULL,
        worktree_id TEXT,
        worktree_path TEXT,
        base_head_sha TEXT,
        revision_hash TEXT NOT NULL,
        title TEXT NOT NULL,
        brief_text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS ide_proposals (
        id TEXT PRIMARY KEY,
        share_id TEXT NOT NULL REFERENCES ide_task_shares(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        worktree_id TEXT,
        revision_hash TEXT NOT NULL,
        client_name TEXT NOT NULL,
        summary TEXT NOT NULL,
        proposed_files_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'awaiting_patch_approval',
        counted_as_execution INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_ide_shares_proj ON ide_task_shares(project_key, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_ide_proposals_wf ON ide_proposals(workflow_id, created_at DESC);
    `);
  }

  /** Persists one message between employees, the Brain and the user. */
  appendTeamMessage(input: Omit<TeamBusMessage, "seq" | "createdAt">): TeamBusMessage {
    const createdAt = this.nowIso();
    const body = redactSecrets(input.body).slice(0, 4_000);
    const res = this.db
      .prepare(
        `INSERT INTO team_messages (run_id, type, sender, recipient, task_id, body, data_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.type,
        input.sender,
        input.recipient,
        input.taskId,
        body,
        input.data === undefined ? null : redactSecrets(JSON.stringify(input.data)),
        createdAt,
      );
    return { ...input, body, seq: Number(res.lastInsertRowid), createdAt };
  }

  listTeamMessages(runId: string, afterSeq = 0, limit = 500): TeamBusMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM team_messages WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?")
      .all(runId, afterSeq, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      seq: Number(r.seq),
      runId: String(r.run_id),
      type: String(r.type),
      sender: String(r.sender),
      recipient: String(r.recipient),
      taskId: r.task_id === null ? null : String(r.task_id),
      body: String(r.body),
      data: r.data_json ? (JSON.parse(String(r.data_json)) as unknown) : undefined,
      createdAt: String(r.created_at),
    }));
  }

  saveEmployeeProfile(id: string, profile: unknown): void {
    this.db
      .prepare(
        `INSERT INTO employees (id, profile_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET profile_json = excluded.profile_json, updated_at = excluded.updated_at`,
      )
      .run(id, JSON.stringify(profile), this.nowIso());
  }

  listEmployeeProfiles(): unknown[] {
    return (this.db.prepare("SELECT profile_json FROM employees ORDER BY id").all() as Array<{ profile_json: string }>).map(
      (r) => JSON.parse(r.profile_json) as unknown,
    );
  }

  deleteEmployeeProfile(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM employees WHERE id = ?").run(id).changes) > 0;
  }

  recordEmployeeOutcome(o: Omit<EmployeeOutcome, "createdAt">): void {
    this.db
      .prepare(
        `INSERT INTO employee_outcomes
           (employee_id, run_id, task_id, role, language, passed, failure_kind, repairs, latency_ms, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        o.employeeId, o.runId, o.taskId, o.role, o.language, o.passed ? 1 : 0,
        o.failureKind, o.repairs, Math.round(o.latencyMs), o.source, this.nowIso(),
      );
  }

  /** Newest first. */
  listEmployeeOutcomes(employeeId: string, limit = 100): EmployeeOutcome[] {
    const rows = this.db
      .prepare("SELECT * FROM employee_outcomes WHERE employee_id = ? ORDER BY seq DESC LIMIT ?")
      .all(employeeId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      employeeId: String(r.employee_id),
      runId: String(r.run_id),
      taskId: String(r.task_id),
      role: String(r.role),
      language: String(r.language),
      passed: Number(r.passed) === 1,
      failureKind: r.failure_kind === null ? null : String(r.failure_kind),
      repairs: Number(r.repairs),
      latencyMs: Number(r.latency_ms),
      source: String(r.source) as EmployeeOutcome["source"],
      createdAt: String(r.created_at),
    }));
  }

  getSetting<T>(key: string): T | null {
    const row = this.db.prepare("SELECT value_json FROM settings WHERE key = ?").get(key) as { value_json: string } | undefined;
    return row ? (JSON.parse(row.value_json) as T) : null;
  }

  setSetting(key: string, value: unknown): void {
    this.db
      .prepare("INSERT INTO settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json")
      .run(key, JSON.stringify(value));
  }

  close(): void {
    this.db.close();
  }

  // ---- Sessions & memory ----

  upsertSession(input: {
    id: string;
    title: string;
    activeProvider: string;
    activeModel: string;
    providerSessionId?: string | null;
    status?: string;
  }): StoredSession {
    const now = this.nowIso();
    const existing = this.getSession(input.id);
    if (existing) {
      this.db
        .prepare(
          `UPDATE sessions
           SET title = ?, active_provider = ?, active_model = ?,
               provider_session_id = COALESCE(?, provider_session_id),
               status = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          redactSecrets(input.title),
          input.activeProvider,
          input.activeModel,
          input.providerSessionId ?? null,
          input.status ?? existing.status,
          now,
          input.id,
        );
      return this.getSession(input.id)!;
    }

    this.db
      .prepare(
        `INSERT INTO sessions (id, title, active_provider, active_model, provider_session_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        redactSecrets(input.title),
        input.activeProvider,
        input.activeModel,
        input.providerSessionId ?? null,
        input.status ?? "active",
        now,
        now,
      );
    return this.getSession(input.id)!;
  }

  getSession(id: string): StoredSession | null {
    const row = this.db
      .prepare(`SELECT * FROM sessions WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      title: String(row.title),
      activeProvider: String(row.active_provider),
      activeModel: String(row.active_model),
      providerSessionId:
        row.provider_session_id === null ? null : String(row.provider_session_id),
      status: String(row.status),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listSessions(limit = 50): StoredSession[] {
    const rows = this.db
      .prepare(`SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      title: String(row.title),
      activeProvider: String(row.active_provider),
      activeModel: String(row.active_model),
      providerSessionId:
        row.provider_session_id === null ? null : String(row.provider_session_id),
      status: String(row.status),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }));
  }

  deleteSession(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM sessions WHERE id = ?`).run(id);
    return Number(res.changes ?? 0) > 0;
  }

  appendMessage(input: {
    sessionId: string;
    role: "system" | "user" | "assistant";
    content: string;
    provider: string;
    modelId: string;
    outcome?: string;
    errorCode?: string | null;
    durationMs?: number | null;
    tokensJson?: string | null;
  }): StoredMessage {
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE session_id = ?`)
      .get(input.sessionId) as { cnt: number };
    const turnIndex = Number(countRow?.cnt ?? 0);
    const id = this.nextId("msg");
    const createdAt = this.nowIso();
    const safeContent = redactSecrets(input.content);

    this.db
      .prepare(
        `INSERT INTO messages (id, session_id, turn_index, role, content, provider, model_id, outcome, error_code, duration_ms, tokens_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.sessionId,
        turnIndex,
        input.role,
        safeContent,
        input.provider,
        input.modelId,
        input.outcome ?? "completed",
        input.errorCode ?? null,
        input.durationMs ?? null,
        input.tokensJson ?? null,
        createdAt,
      );

    this.db
      .prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`)
      .run(createdAt, input.sessionId);

    return {
      id,
      sessionId: input.sessionId,
      turnIndex,
      role: input.role,
      content: safeContent,
      provider: input.provider,
      modelId: input.modelId,
      outcome: input.outcome ?? "completed",
      errorCode: input.errorCode ?? null,
      durationMs: input.durationMs ?? null,
      tokensJson: input.tokensJson ?? null,
      createdAt,
    };
  }

  getMessages(sessionId: string): StoredMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE session_id = ? ORDER BY turn_index ASC`,
      )
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      sessionId: String(row.session_id),
      turnIndex: Number(row.turn_index),
      role: String(row.role) as StoredMessage["role"],
      content: String(row.content),
      provider: String(row.provider),
      modelId: String(row.model_id),
      outcome: String(row.outcome),
      errorCode: row.error_code === null ? null : String(row.error_code),
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      tokensJson: row.tokens_json === null ? null : String(row.tokens_json),
      createdAt: String(row.created_at),
    }));
  }

  // ---- Projects (recent & canonical roots) ----

  upsertProject(rootPath: string, name?: string): StoredProject {
    const cleanRoot = rootPath.replace(/^\\\\\?\\/, "");
    const projectName = name?.trim() || path.basename(cleanRoot) || cleanRoot;
    const now = this.nowIso();
    this.db
      .prepare(
        `INSERT INTO projects (root_path, name, last_opened_at)
         VALUES (?, ?, ?)
         ON CONFLICT(root_path) DO UPDATE SET name = excluded.name, last_opened_at = excluded.last_opened_at`,
      )
      .run(cleanRoot, projectName, now);
    return { rootPath: cleanRoot, name: projectName, lastOpenedAt: now };
  }

  listProjects(limit = 12): StoredProject[] {
    const rows = this.db
      .prepare(`SELECT root_path, name, last_opened_at FROM projects ORDER BY last_opened_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      rootPath: String(r.root_path),
      name: String(r.name),
      lastOpenedAt: String(r.last_opened_at),
    }));
  }

  getMcpClientStatus(): {
    connectedRecently: boolean;
    claudeConnectedRecently: boolean;
    genericConnectedRecently: boolean;
    claudeReviewCompletedCount: number;
    genericReviewCompletedCount: number;
    clientNameVerified: false;
    lastSeenAt: string | null;
    lastClientName: string | null;
    lastToolName: string | null;
    recentEventCount: number;
  } {
    const rows = this.db
      .prepare(
        `SELECT created_at, code, message, payload_json
         FROM events
         WHERE code IN ('mcp_client_connected', 'mcp_tool_called', 'mcp_review_note', 'review_finding_received')
         ORDER BY rowid DESC
         LIMIT 30`,
      )
      .all() as Array<Record<string, unknown>>;
    const claudeCompletedRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM review_findings WHERE is_claude_client = 1`)
      .get() as { cnt: number };
    const genericCompletedRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM review_findings WHERE is_claude_client = 0`)
      .get() as { cnt: number };
    const claudeReviewCompletedCount = Number(claudeCompletedRow?.cnt ?? 0);
    const genericReviewCompletedCount = Number(genericCompletedRow?.cnt ?? 0);

    if (rows.length === 0) {
      return {
        connectedRecently: false,
        claudeConnectedRecently: false,
        genericConnectedRecently: false,
        claudeReviewCompletedCount,
        genericReviewCompletedCount,
        clientNameVerified: false,
        lastSeenAt: null,
        lastClientName: null,
        lastToolName: null,
        recentEventCount: 0,
      };
    }
    const latest = rows[0]!;
    const lastSeenAt = String(latest.created_at);
    const nowMs = Date.now();
    const ageMs = nowMs - Date.parse(lastSeenAt);
    let lastClientName: string | null = null;
    let lastToolName: string | null = null;
    let claudeConnectedRecently = false;
    let genericConnectedRecently = false;
    for (const r of rows) {
      const rAge = nowMs - Date.parse(String(r.created_at));
      const recent = Number.isFinite(rAge) && rAge >= 0 && rAge < 30 * 60 * 1000;
      if (r.payload_json) {
        try {
          const p = JSON.parse(String(r.payload_json)) as Record<string, unknown>;
          const cn = typeof p.clientName === "string" ? p.clientName : null;
          if (!lastClientName && cn) lastClientName = cn;
          if (!lastToolName && typeof p.toolName === "string") lastToolName = p.toolName;
          if (recent && cn) {
            if (isClaudeClientName(cn)) claudeConnectedRecently = true;
            else genericConnectedRecently = true;
          }
        } catch {
          // ignore
        }
      }
    }
    return {
      connectedRecently: Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 30 * 60 * 1000,
      claudeConnectedRecently,
      genericConnectedRecently,
      claudeReviewCompletedCount,
      genericReviewCompletedCount,
      clientNameVerified: false,
      lastSeenAt,
      lastClientName,
      lastToolName,
      recentEventCount: rows.length,
    };
  }

  // ---- Workflows & checkpoints ----

  saveWorkflow(input: {
    id: string;
    title: string;
    projectRoot?: string | null;
    inputJson: string;
    graphJson: string;
    status: string;
    activeNodeId?: string | null;
    approvedFailover?: boolean;
    pendingSideEffect?: boolean;
    gitSnapshotHash?: string | null;
  }): { workflow: StoredWorkflow; evidenceInvalidated: boolean } {
    const now = this.nowIso();
    const newRevision = hashRevision(input.inputJson);
    const existing = this.getWorkflow(input.id);
    const projectRoot =
      input.projectRoot !== undefined
        ? input.projectRoot?.replace(/^\\\\\?\\/, "") ?? null
        : existing?.projectRoot ?? null;
    let evidenceInvalidated = false;

    if (existing) {
      if (existing.revisionHash !== newRevision) {
        this.db
          .prepare(
            `UPDATE verification_evidence SET stale = 1 WHERE workflow_id = ? AND revision_hash != ?`,
          )
          .run(input.id, newRevision);
        evidenceInvalidated = true;
        this.appendEvent({
          workflowId: input.id,
          level: "warn",
          source: "store",
          code: "evidence_invalidated",
          message: `Input revision changed (${existing.revisionHash} -> ${newRevision}); prior verification evidence marked stale.`,
        });
      }
      this.db
        .prepare(
          `UPDATE workflows
           SET title = ?, project_root = ?, revision_hash = ?, input_json = ?, graph_json = ?,
               status = ?, active_node_id = ?, approved_failover = ?,
               pending_side_effect = ?, git_snapshot_hash = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          redactSecrets(input.title),
          projectRoot,
          newRevision,
          redactSecrets(input.inputJson),
          input.graphJson,
          input.status,
          input.activeNodeId ?? null,
          input.approvedFailover ? 1 : 0,
          input.pendingSideEffect ? 1 : 0,
          input.gitSnapshotHash ?? existing.gitSnapshotHash,
          now,
          input.id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO workflows (id, title, project_root, revision_hash, input_json, graph_json, status, active_node_id, approved_failover, pending_side_effect, git_snapshot_hash, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          redactSecrets(input.title),
          projectRoot,
          newRevision,
          redactSecrets(input.inputJson),
          input.graphJson,
          input.status,
          input.activeNodeId ?? null,
          input.approvedFailover ? 1 : 0,
          input.pendingSideEffect ? 1 : 0,
          input.gitSnapshotHash ?? null,
          now,
          now,
        );
    }

    return { workflow: this.getWorkflow(input.id)!, evidenceInvalidated };
  }

  getWorkflow(id: string): StoredWorkflow | null {
    const row = this.db
      .prepare(`SELECT * FROM workflows WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      title: String(row.title),
      projectRoot: row.project_root === null || row.project_root === undefined ? null : String(row.project_root),
      revisionHash: String(row.revision_hash),
      inputJson: String(row.input_json),
      graphJson: String(row.graph_json),
      status: String(row.status),
      activeNodeId: row.active_node_id === null ? null : String(row.active_node_id),
      approvedFailover: Number(row.approved_failover) === 1,
      pendingSideEffect: Number(row.pending_side_effect) === 1,
      gitSnapshotHash:
        row.git_snapshot_hash === null ? null : String(row.git_snapshot_hash),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listWorkflows(limit = 30, projectRoot?: string | null): StoredWorkflow[] {
    const cleanRoot = projectRoot ? projectRoot.replace(/^\\\\\?\\/, "") : null;
    const rows = cleanRoot
      ? (this.db
          .prepare(`SELECT * FROM workflows WHERE project_root = ? ORDER BY updated_at DESC LIMIT ?`)
          .all(cleanRoot, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM workflows ORDER BY updated_at DESC LIMIT ?`)
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((row) => ({
      id: String(row.id),
      title: String(row.title),
      projectRoot: row.project_root === null || row.project_root === undefined ? null : String(row.project_root),
      revisionHash: String(row.revision_hash),
      inputJson: String(row.input_json),
      graphJson: String(row.graph_json),
      status: String(row.status),
      activeNodeId: row.active_node_id === null ? null : String(row.active_node_id),
      approvedFailover: Number(row.approved_failover) === 1,
      pendingSideEffect: Number(row.pending_side_effect) === 1,
      gitSnapshotHash:
        row.git_snapshot_hash === null ? null : String(row.git_snapshot_hash),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }));
  }

  saveCheckpoint(input: {
    workflowId: string;
    nodeId: string;
    revisionHash: string;
    state: unknown;
  }): StoredCheckpoint {
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM checkpoints WHERE workflow_id = ?`)
      .get(input.workflowId) as { cnt: number };
    const stepIndex = Number(countRow?.cnt ?? 0);
    const id = this.nextId("ckpt");
    const createdAt = this.nowIso();
    const stateJson = redactSecrets(JSON.stringify(input.state ?? {}));

    this.db
      .prepare(
        `INSERT INTO checkpoints (id, workflow_id, step_index, node_id, revision_hash, state_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workflowId,
        stepIndex,
        input.nodeId,
        input.revisionHash,
        stateJson,
        createdAt,
      );

    return {
      id,
      workflowId: input.workflowId,
      stepIndex,
      nodeId: input.nodeId,
      revisionHash: input.revisionHash,
      stateJson,
      createdAt,
    };
  }

  getLatestCheckpoint(workflowId: string): StoredCheckpoint | null {
    const row = this.db
      .prepare(
        `SELECT * FROM checkpoints WHERE workflow_id = ? ORDER BY step_index DESC LIMIT 1`,
      )
      .get(workflowId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      workflowId: String(row.workflow_id),
      stepIndex: Number(row.step_index),
      nodeId: String(row.node_id),
      revisionHash: String(row.revision_hash),
      stateJson: String(row.state_json),
      createdAt: String(row.created_at),
    };
  }

  listCheckpoints(workflowId: string): StoredCheckpoint[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM checkpoints WHERE workflow_id = ? ORDER BY step_index ASC`,
      )
      .all(workflowId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      workflowId: String(row.workflow_id),
      stepIndex: Number(row.step_index),
      nodeId: String(row.node_id),
      revisionHash: String(row.revision_hash),
      stateJson: String(row.state_json),
      createdAt: String(row.created_at),
    }));
  }

  // ---- Action ledger (idempotency & side-effect safety) ----

  getActionByKey(idempotencyKey: string): StoredActionLedgerEntry | null {
    const row = this.db
      .prepare(`SELECT * FROM action_ledger WHERE idempotency_key = ?`)
      .get(idempotencyKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      workflowId: String(row.workflow_id),
      idempotencyKey: String(row.idempotency_key),
      actionType: String(row.action_type),
      provider: String(row.provider),
      modelId: String(row.model_id),
      status: String(row.status) as StoredActionLedgerEntry["status"],
      detail: String(row.detail),
      revisionHash: String(row.revision_hash),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  recordAction(input: {
    workflowId: string;
    idempotencyKey: string;
    actionType: string;
    provider: string;
    modelId: string;
    status: StoredActionLedgerEntry["status"];
    detail: string;
    revisionHash: string;
  }): StoredActionLedgerEntry {
    const now = this.nowIso();
    const safeDetail = redactSecrets(input.detail);
    const existing = this.getActionByKey(input.idempotencyKey);
    if (existing) {
      this.db
        .prepare(
          `UPDATE action_ledger SET status = ?, detail = ?, updated_at = ? WHERE idempotency_key = ?`,
        )
        .run(input.status, safeDetail, now, input.idempotencyKey);
      return this.getActionByKey(input.idempotencyKey)!;
    }

    const id = this.nextId("act");
    this.db
      .prepare(
        `INSERT INTO action_ledger (id, workflow_id, idempotency_key, action_type, provider, model_id, status, detail, revision_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workflowId,
        input.idempotencyKey,
        input.actionType,
        input.provider,
        input.modelId,
        input.status,
        safeDetail,
        input.revisionHash,
        now,
        now,
      );
    return this.getActionByKey(input.idempotencyKey)!;
  }

  listActions(workflowId: string): StoredActionLedgerEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM action_ledger WHERE workflow_id = ? ORDER BY created_at ASC`,
      )
      .all(workflowId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      workflowId: String(row.workflow_id),
      idempotencyKey: String(row.idempotency_key),
      actionType: String(row.action_type),
      provider: String(row.provider),
      modelId: String(row.model_id),
      status: String(row.status) as StoredActionLedgerEntry["status"],
      detail: String(row.detail),
      revisionHash: String(row.revision_hash),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }));
  }

  hasPendingSideEffects(workflowId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM action_ledger WHERE workflow_id = ? AND status = 'pending'`,
      )
      .get(workflowId) as { cnt: number };
    return Number(row?.cnt ?? 0) > 0;
  }

  // ---- Verification evidence ----

  recordEvidence(input: {
    workflowId: string;
    revisionHash: string;
    candidateHash: string;
    passed: boolean;
    summary: string;
    casesJson: string;
  }): StoredVerificationEvidence {
    const id = this.nextId("evd");
    const createdAt = this.nowIso();
    const safeSummary = redactSecrets(input.summary);
    this.db
      .prepare(
        `INSERT INTO verification_evidence (id, workflow_id, revision_hash, candidate_hash, passed, stale, summary, cases_json, created_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        id,
        input.workflowId,
        input.revisionHash,
        input.candidateHash,
        input.passed ? 1 : 0,
        safeSummary,
        redactSecrets(input.casesJson),
        createdAt,
      );
    return {
      id,
      workflowId: input.workflowId,
      revisionHash: input.revisionHash,
      candidateHash: input.candidateHash,
      passed: input.passed,
      stale: false,
      summary: safeSummary,
      casesJson: input.casesJson,
      createdAt,
    };
  }

  listEvidence(workflowId: string): StoredVerificationEvidence[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM verification_evidence WHERE workflow_id = ? ORDER BY rowid DESC`,
      )
      .all(workflowId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      workflowId: String(row.workflow_id),
      revisionHash: String(row.revision_hash),
      candidateHash: String(row.candidate_hash),
      passed: Number(row.passed) === 1,
      stale: Number(row.stale) === 1,
      summary: String(row.summary),
      casesJson: String(row.cases_json),
      createdAt: String(row.created_at),
    }));
  }

  // ---- Redacted event log ----

  appendEvent(input: {
    workflowId?: string | null;
    level: "info" | "warn" | "error";
    source: string;
    code: string;
    message: string;
    payload?: unknown;
  }): StoredEvent {
    const id = this.nextId("evt");
    const createdAt = this.nowIso();
    const safeMessage = redactSecrets(input.message);
    const payloadJson =
      input.payload === undefined
        ? null
        : redactSecrets(JSON.stringify(input.payload));
    this.db
      .prepare(
        `INSERT INTO events (id, workflow_id, level, source, code, message, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workflowId ?? null,
        input.level,
        input.source,
        input.code,
        safeMessage,
        payloadJson,
        createdAt,
      );
    return {
      id,
      workflowId: input.workflowId ?? null,
      level: input.level,
      source: input.source,
      code: input.code,
      message: safeMessage,
      payloadJson,
      createdAt,
    };
  }

  listEvents(limit = 100, workflowId?: string): StoredEvent[] {
    const rows = workflowId
      ? (this.db
          .prepare(
            `SELECT * FROM events WHERE workflow_id = ? ORDER BY created_at DESC LIMIT ?`,
          )
          .all(workflowId, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM events ORDER BY created_at DESC LIMIT ?`)
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((row) => ({
      id: String(row.id),
      workflowId: row.workflow_id === null ? null : String(row.workflow_id),
      level: String(row.level) as StoredEvent["level"],
      source: String(row.source),
      code: String(row.code),
      message: String(row.message),
      payloadJson: row.payload_json === null ? null : String(row.payload_json),
      createdAt: String(row.created_at),
    }));
  }

  // ---- Worktrees, supervised employee sessions & shared task memory ----

  saveWorktree(wt: {
    id: string;
    taskId: string;
    writerId: string;
    repoRoot: string;
    worktreePath: string;
    branchName: string;
    baseHeadSha: string;
    patchHash?: string | null;
    status?: string;
  }): void {
    const now = this.nowIso();
    this.db
      .prepare(
        `INSERT INTO worktrees (id, task_id, writer_id, repo_root, worktree_path, branch_name, base_head_sha, patch_hash, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET patch_hash = excluded.patch_hash, status = excluded.status, updated_at = excluded.updated_at`,
      )
      .run(
        wt.id,
        wt.taskId,
        wt.writerId,
        wt.repoRoot,
        wt.worktreePath,
        wt.branchName,
        wt.baseHeadSha,
        wt.patchHash ?? null,
        wt.status ?? "active",
        now,
        now,
      );
  }

  listWorktrees(taskId?: string): Array<Record<string, unknown>> {
    const rows = taskId
      ? this.db.prepare(`SELECT * FROM worktrees WHERE task_id = ? ORDER BY rowid DESC`).all(taskId)
      : this.db.prepare(`SELECT * FROM worktrees ORDER BY rowid DESC LIMIT 40`).all();
    return (rows as Array<Record<string, unknown>>).map((r) => ({
      id: String(r.id),
      taskId: String(r.task_id),
      writerId: String(r.writer_id),
      repoRoot: String(r.repo_root),
      worktreePath: String(r.worktree_path),
      branchName: String(r.branch_name),
      baseHeadSha: String(r.base_head_sha),
      patchHash: r.patch_hash === null ? null : String(r.patch_hash),
      status: String(r.status),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertManagedSession(s: {
    id: string;
    taskId: string;
    projectRoot?: string | null;
    role: string;
    provider: string;
    modelId: string;
    worktreeId?: string | null;
    status: string;
    pid?: number | null;
    hasWriterLock?: boolean;
    lastDiffHash?: string | null;
    retryCount?: number;
    outputLog?: string;
    decisionSummary?: string | null;
  }): Record<string, unknown> {
    const now = this.nowIso();
    const safeOut = redactSecrets((s.outputLog ?? "").slice(-24_000));
    const safeDecision = s.decisionSummary ? redactSecrets(s.decisionSummary) : null;
    this.db
      .prepare(
        `INSERT INTO managed_sessions (id, task_id, project_root, role, provider, model_id, worktree_id, status, pid, has_writer_lock, last_diff_hash, retry_count, output_log, decision_summary, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           provider = excluded.provider,
           model_id = excluded.model_id,
           worktree_id = excluded.worktree_id,
           status = excluded.status,
           pid = excluded.pid,
           has_writer_lock = excluded.has_writer_lock,
           last_diff_hash = excluded.last_diff_hash,
           retry_count = excluded.retry_count,
           output_log = excluded.output_log,
           decision_summary = excluded.decision_summary,
           updated_at = excluded.updated_at`,
      )
      .run(
        s.id,
        s.taskId,
        s.projectRoot ?? null,
        s.role,
        s.provider,
        s.modelId,
        s.worktreeId ?? null,
        s.status,
        s.pid ?? null,
        s.hasWriterLock ? 1 : 0,
        s.lastDiffHash ?? null,
        s.retryCount ?? 0,
        safeOut,
        safeDecision,
        now,
        now,
      );
    return this.getManagedSession(s.id)!;
  }

  getManagedSession(id: string): Record<string, unknown> | null {
    const r = this.db.prepare(`SELECT * FROM managed_sessions WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      projectRoot: r.project_root === null ? null : String(r.project_root),
      role: String(r.role),
      provider: String(r.provider),
      modelId: String(r.model_id),
      worktreeId: r.worktree_id === null ? null : String(r.worktree_id),
      status: String(r.status),
      pid: r.pid === null ? null : Number(r.pid),
      hasWriterLock: Number(r.has_writer_lock) === 1,
      lastDiffHash: r.last_diff_hash === null ? null : String(r.last_diff_hash),
      retryCount: Number(r.retry_count),
      outputLog: String(r.output_log),
      decisionSummary: r.decision_summary === null ? null : String(r.decision_summary),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listManagedSessions(filter?: { taskId?: string; projectRoot?: string | null }): Array<Record<string, unknown>> {
    let rows: Array<Record<string, unknown>>;
    if (filter?.taskId) {
      rows = this.db.prepare(`SELECT * FROM managed_sessions WHERE task_id = ? ORDER BY rowid DESC`).all(filter.taskId) as Array<Record<string, unknown>>;
    } else if (filter?.projectRoot) {
      rows = this.db.prepare(`SELECT * FROM managed_sessions WHERE project_root = ? ORDER BY rowid DESC LIMIT 40`).all(filter.projectRoot) as Array<Record<string, unknown>>;
    } else {
      rows = this.db.prepare(`SELECT * FROM managed_sessions ORDER BY rowid DESC LIMIT 40`).all() as Array<Record<string, unknown>>;
    }
    return rows.map((r) => ({
      id: String(r.id),
      taskId: String(r.task_id),
      projectRoot: r.project_root === null ? null : String(r.project_root),
      role: String(r.role),
      provider: String(r.provider),
      modelId: String(r.model_id),
      worktreeId: r.worktree_id === null ? null : String(r.worktree_id),
      status: String(r.status),
      pid: r.pid === null ? null : Number(r.pid),
      hasWriterLock: Number(r.has_writer_lock) === 1,
      lastDiffHash: r.last_diff_hash === null ? null : String(r.last_diff_hash),
      retryCount: Number(r.retry_count),
      outputLog: String(r.output_log),
      decisionSummary: r.decision_summary === null ? null : String(r.decision_summary),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  appendTaskMemory(entry: {
    taskId: string;
    projectRoot?: string | null;
    kind: "decision" | "file" | "evidence" | "remaining_work" | "handoff" | "takeover" | "recovery";
    source: string;
    content: unknown;
  }): void {
    const id = this.nextId("mem");
    const safeJson = redactSecrets(JSON.stringify(entry.content ?? {}));
    this.db
      .prepare(
        `INSERT INTO task_memory (id, task_id, project_root, kind, source, content_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, entry.taskId, entry.projectRoot ?? null, entry.kind, entry.source, safeJson, this.nowIso());
  }

  listTaskMemory(taskId: string, limit = 50): Array<Record<string, unknown>> {
    const rows = this.db
      .prepare(`SELECT * FROM task_memory WHERE task_id = ? ORDER BY rowid DESC LIMIT ?`)
      .all(taskId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      taskId: String(r.task_id),
      projectRoot: r.project_root === null ? null : String(r.project_root),
      kind: String(r.kind),
      source: String(r.source),
      contentJson: String(r.content_json),
      createdAt: String(r.created_at),
    }));
  }

  // ---- Durable curated shared project memory (scoped strictly by canonical project_key) ----

  private mapProjectMemoryRow(r: Record<string, unknown>): StoredProjectMemory {
    let tags: string[] = [];
    try {
      const parsed = JSON.parse(String(r.tags_json ?? "[]"));
      if (Array.isArray(parsed)) tags = parsed.map(String);
    } catch {
      tags = [];
    }
    return {
      id: String(r.id),
      projectRoot: String(r.project_root),
      projectKey: String(r.project_key),
      topicKey: String(r.topic_key),
      kind: String(r.kind) as ProjectMemoryKind,
      content: String(r.content),
      status: String(r.status) as ProjectMemoryStatus,
      sourceRunId: r.source_run_id === null ? null : String(r.source_run_id),
      sourceTaskId: r.source_task_id === null ? null : String(r.source_task_id),
      sourceRevision: r.source_revision === null ? null : String(r.source_revision),
      provenance: String(r.provenance) as ProjectMemoryProvenance,
      tags,
      supersedesId: r.supersedes_id === null ? null : String(r.supersedes_id),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  saveProjectMemory(input: {
    projectRoot: string;
    topicKey?: string;
    kind: ProjectMemoryKind;
    content: string;
    status?: ProjectMemoryStatus;
    sourceRunId?: string | null;
    sourceTaskId?: string | null;
    sourceRevision?: string | null;
    provenance: ProjectMemoryProvenance;
    tags?: string[];
    supersedesId?: string | null;
  }): { ok: true; entry: StoredProjectMemory } | { ok: false; reason: "secret_rejected" | "empty_content" } {
    const rawTrim = input.content.trim();
    if (!rawTrim) return { ok: false, reason: "empty_content" };
    if (containsUnredactedSecret(rawTrim)) {
      return { ok: false, reason: "secret_rejected" };
    }
    const cleanContent = sanitizeMemoryContent(rawTrim);
    const projectRoot = input.projectRoot.trim().replace(/^\\\\\?\\/, "");
    const projectKey = normalizeProjectKey(projectRoot);
    const topicKey = normalizeTopicKey(input.topicKey, input.kind, cleanContent);
    const id = this.nextId("pmem");
    const now = this.nowIso();
    const tagsJson = JSON.stringify((input.tags ?? []).slice(0, 8).map((t) => redactSecrets(String(t)).slice(0, 32)));
    const status: ProjectMemoryStatus = input.status ?? "approved";

    if (input.supersedesId) {
      this.db
        .prepare(`UPDATE project_memory SET status = 'stale', updated_at = ? WHERE id = ? AND project_key = ?`)
        .run(now, input.supersedesId, projectKey);
    }

    this.db
      .prepare(
        `INSERT INTO project_memory (id, project_root, project_key, topic_key, kind, content, status, source_run_id, source_task_id, source_revision, provenance, tags_json, supersedes_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        projectRoot,
        projectKey,
        topicKey,
        input.kind,
        cleanContent,
        status,
        input.sourceRunId ?? null,
        input.sourceTaskId ?? null,
        input.sourceRevision ?? null,
        input.provenance,
        tagsJson,
        input.supersedesId ?? null,
        now,
        now,
      );

    return { ok: true, entry: this.getProjectMemory(id)! };
  }

  getProjectMemory(id: string): StoredProjectMemory | null {
    const row = this.db.prepare(`SELECT * FROM project_memory WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? this.mapProjectMemoryRow(row) : null;
  }

  listProjectMemory(
    projectRoot: string,
    options?: { includeInactive?: boolean; limit?: number },
  ): StoredProjectMemory[] {
    const key = normalizeProjectKey(projectRoot);
    const limit = Math.min(Math.max(options?.limit ?? 60, 1), 200);
    const rows = options?.includeInactive
      ? (this.db
          .prepare(`SELECT * FROM project_memory WHERE project_key = ? ORDER BY rowid DESC LIMIT ?`)
          .all(key, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM project_memory WHERE project_key = ? AND status = 'approved' ORDER BY rowid DESC LIMIT ?`)
          .all(key, limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapProjectMemoryRow(r));
  }

  correctProjectMemory(input: {
    id: string;
    projectRoot: string;
    newContent: string;
    topicKey?: string;
    sourceRunId?: string | null;
    sourceRevision?: string | null;
  }): { ok: true; entry: StoredProjectMemory } | { ok: false; reason: "not_found" | "secret_rejected" | "empty_content" } {
    const projectKey = normalizeProjectKey(input.projectRoot);
    const existing = this.getProjectMemory(input.id);
    if (!existing || existing.projectKey !== projectKey) {
      return { ok: false, reason: "not_found" };
    }
    return this.saveProjectMemory({
      projectRoot: input.projectRoot,
      topicKey: input.topicKey ?? existing.topicKey,
      kind: existing.kind,
      content: input.newContent,
      status: "approved",
      sourceRunId: input.sourceRunId ?? existing.sourceRunId,
      sourceTaskId: existing.sourceTaskId,
      sourceRevision: input.sourceRevision ?? existing.sourceRevision,
      provenance: "corrected_by_human",
      tags: existing.tags,
      supersedesId: existing.id,
    });
  }

  forgetProjectMemory(id: string, projectRoot: string): boolean {
    const projectKey = normalizeProjectKey(projectRoot);
    const res = this.db
      .prepare(`UPDATE project_memory SET status = 'forgotten', updated_at = ? WHERE id = ? AND project_key = ?`)
      .run(this.nowIso(), id, projectKey);
    return Number(res.changes ?? 0) > 0;
  }

  // ---- Stage 4A: Least-privilege external review shares & findings ----

  private mapReviewShareRow(r: Record<string, unknown>): StoredReviewShare {
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      workflowId: String(r.workflow_id),
      projectRoot: String(r.project_root),
      projectKey: String(r.project_key),
      title: String(r.title),
      revisionHash: String(r.revision_hash),
      diffText: String(r.diff_text),
      contextSummary: String(r.context_summary),
      status: String(r.status) as StoredReviewShare["status"],
      sharedBy: String(r.shared_by),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      revokedAt: r.revoked_at === null ? null : String(r.revoked_at),
    };
  }

  private mapReviewFindingRow(r: Record<string, unknown>): StoredReviewFinding {
    let findings: StoredReviewFinding["findings"] = [];
    try {
      const parsed = JSON.parse(String(r.findings_json ?? "[]"));
      if (Array.isArray(parsed)) findings = parsed;
    } catch {
      findings = [];
    }
    return {
      id: String(r.id),
      shareId: String(r.share_id),
      taskId: String(r.task_id),
      workflowId: String(r.workflow_id),
      projectKey: String(r.project_key),
      revisionHash: String(r.revision_hash),
      idempotencyKey: String(r.idempotency_key),
      reviewerClient: String(r.reviewer_client),
      isClaudeClient: Number(r.is_claude_client) === 1,
      verdict: String(r.verdict) as StoredReviewFinding["verdict"],
      summary: String(r.summary),
      findings,
      countedAsExecution: false,
      createdAt: String(r.created_at),
    };
  }

  createReviewShare(input: {
    taskId: string;
    workflowId: string;
    projectRoot: string;
    title: string;
    revisionHash: string;
    diffText: string;
    contextSummary?: string;
    sharedBy?: string;
  }): { ok: true; share: StoredReviewShare } | { ok: false; error: string } {
    const cleanDiff = sanitizeUntrustedReviewText(input.diffText, 60_000);
    if (!cleanDiff) {
      return { ok: false, error: "Diff snapshot cannot be empty." };
    }
    const cleanProjectRoot = input.projectRoot.trim().replace(/^\\\\\?\\/, "");
    const projectKey = normalizeProjectKey(cleanProjectRoot);
    const cleanTitle = sanitizeUntrustedReviewText(input.title || "Diff review", 140);
    const cleanCtx = sanitizeUntrustedReviewText(input.contextSummary ?? "", 4_000);
    const revHash = input.revisionHash.trim().slice(0, 64) || hashRevision(cleanDiff);
    const now = this.nowIso();

    // Mark any prior pending share for the same workflow with an older revision as stale.
    this.db
      .prepare(
        `UPDATE review_shares SET status = 'stale', updated_at = ?
         WHERE workflow_id = ? AND project_key = ? AND status = 'pending' AND revision_hash != ?`,
      )
      .run(now, input.workflowId, projectKey, revHash);

    const id = this.nextId("rshare");
    this.db
      .prepare(
        `INSERT INTO review_shares (id, task_id, workflow_id, project_root, project_key, title, revision_hash, diff_text, context_summary, status, shared_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        id,
        input.taskId,
        input.workflowId,
        cleanProjectRoot,
        projectKey,
        cleanTitle,
        revHash,
        cleanDiff,
        cleanCtx,
        input.sharedBy ?? "human",
        now,
        now,
      );

    this.appendEvent({
      workflowId: input.workflowId,
      level: "info",
      source: "workflow",
      code: "review_share_created",
      message: `Shared bounded redacted diff snapshot ${id} (rev ${revHash.slice(0, 10)}) for external MCP review.`,
      payload: { shareId: id, revisionHash: revHash },
    });

    const row = this.db.prepare(`SELECT * FROM review_shares WHERE id = ?`).get(id) as Record<string, unknown>;
    return { ok: true, share: this.mapReviewShareRow(row) };
  }

  /** Returns ONLY explicitly shared pending snapshots — no dbPath, no projectRoot, no unrelated history. */
  listPendingReviewShares(limit = 20): Array<{
    shareId: string;
    taskId: string;
    workflowId: string;
    title: string;
    revisionHash: string;
    status: string;
    createdAt: string;
  }> {
    const bound = Math.min(Math.max(Math.round(limit), 1), 30);
    const rows = this.db
      .prepare(
        `SELECT id, task_id, workflow_id, title, revision_hash, status, created_at
         FROM review_shares
         WHERE status = 'pending'
         ORDER BY rowid DESC
         LIMIT ?`,
      )
      .all(bound) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      shareId: String(r.id),
      taskId: String(r.task_id),
      workflowId: String(r.workflow_id),
      title: String(r.title),
      revisionHash: String(r.revision_hash),
      status: String(r.status),
      createdAt: String(r.created_at),
    }));
  }

  listReviewShares(options?: { projectRoot?: string | null; workflowId?: string; limit?: number }): StoredReviewShare[] {
    const limit = Math.min(Math.max(options?.limit ?? 30, 1), 100);
    let rows: Array<Record<string, unknown>>;
    if (options?.workflowId) {
      rows = this.db
        .prepare(`SELECT * FROM review_shares WHERE workflow_id = ? ORDER BY rowid DESC LIMIT ?`)
        .all(options.workflowId, limit) as Array<Record<string, unknown>>;
    } else if (options?.projectRoot) {
      rows = this.db
        .prepare(`SELECT * FROM review_shares WHERE project_key = ? ORDER BY rowid DESC LIMIT ?`)
        .all(normalizeProjectKey(options.projectRoot), limit) as Array<Record<string, unknown>>;
    } else {
      rows = this.db
        .prepare(`SELECT * FROM review_shares ORDER BY rowid DESC LIMIT ?`)
        .all(limit) as Array<Record<string, unknown>>;
    }
    return rows.map((r) => this.mapReviewShareRow(r));
  }

  /** Reviewer-mode fetch: returns ONLY the approved snapshot if active (refuses revoked/stale/missing). */
  getReviewShareForReviewer(shareId: string):
    | {
        ok: true;
        share: {
          shareId: string;
          taskId: string;
          workflowId: string;
          title: string;
          revisionHash: string;
          diffText: string;
          contextSummary: string;
          status: string;
          createdAt: string;
        };
      }
    | { ok: false; code: "not_found" | "revoked" | "stale"; error: string } {
    const row = this.db.prepare(`SELECT * FROM review_shares WHERE id = ?`).get(shareId) as Record<string, unknown> | undefined;
    if (!row) {
      return { ok: false, code: "not_found", error: `Review share "${shareId}" not found.` };
    }
    const share = this.mapReviewShareRow(row);
    if (share.status === "revoked") {
      return { ok: false, code: "revoked", error: `Review share "${shareId}" was revoked by the user.` };
    }
    if (share.status === "stale") {
      return { ok: false, code: "stale", error: `Review share "${shareId}" is stale and superseded by a newer revision.` };
    }
    return {
      ok: true,
      share: {
        shareId: share.id,
        taskId: share.taskId,
        workflowId: share.workflowId,
        title: share.title,
        revisionHash: share.revisionHash,
        diffText: share.diffText,
        contextSummary: share.contextSummary,
        status: share.status,
        createdAt: share.createdAt,
      },
    };
  }

  revokeReviewShare(shareId: string, projectRoot: string): boolean {
    const key = normalizeProjectKey(projectRoot);
    const now = this.nowIso();
    const res = this.db
      .prepare(`UPDATE review_shares SET status = 'revoked', revoked_at = ?, updated_at = ? WHERE id = ? AND project_key = ? AND status != 'revoked'`)
      .run(now, now, shareId, key);
    const changed = Number(res.changes ?? 0) > 0;
    if (changed) {
      const row = this.db.prepare(`SELECT workflow_id FROM review_shares WHERE id = ?`).get(shareId) as { workflow_id?: string } | undefined;
      this.appendEvent({
        workflowId: row?.workflow_id ?? null,
        level: "warn",
        source: "workflow",
        code: "review_share_revoked",
        message: `Revoked review share ${shareId}. External reviewers can no longer fetch or submit findings for it.`,
        payload: { shareId },
      });
    }
    return changed;
  }

  // ---- Review sessions. The worker and Claude's connection are separate programs, so every change is one statement. ----

  private mapReviewSession(where: string, value: string): StoredReviewSession | null {
    const r = this.db
      .prepare(`SELECT s.*, r.status AS share_status FROM review_sessions s LEFT JOIN review_shares r ON r.id = s.share_id WHERE ${where} ORDER BY s.rowid DESC LIMIT 1`)
      .get(value) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      workflows: String(r.workflows).trim().split("\n"),
      shareId: String(r.share_id),
      pending: r.share_status === "pending",
      delivered: r.delivered_share_id === r.share_id,
      reviews: Number(r.reviews),
      waiting: r.ended === null && r.waiting_at !== null && Date.now() - Date.parse(String(r.waiting_at)) < WAITING_FRESH_MS,
      activeAt: String(r.active_at),
      ended: r.ended === null ? null : (String(r.ended) as StoredReviewSession["ended"]),
    };
  }

  reviewSessionOfShare(shareId: string): StoredReviewSession | null {
    return this.mapReviewSession("instr(s.shares, char(10) || ? || char(10)) > 0", shareId);
  }

  reviewSessionOfWorkflow(workflowId: string): StoredReviewSession | null {
    return this.mapReviewSession("instr(s.workflows, char(10) || ? || char(10)) > 0", workflowId);
  }

  /** Starts with the user's own click. Only one session is open at a time. */
  startReviewSession(share: StoredReviewShare): void {
    this.db.prepare(`UPDATE review_sessions SET ended = 'replaced' WHERE ended IS NULL`).run();
    this.db
      .prepare(`INSERT INTO review_sessions (id, project_key, workflows, shares, share_id, active_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(this.nextId("rsess"), share.projectKey, `\n${share.workflowId}\n`, `\n${share.id}\n`, share.id, this.nowIso());
  }

  /** Gives the open session its next version. */
  continueReviewSession(sessionId: string, share: StoredReviewShare): boolean {
    const res = this.db
      .prepare(`UPDATE review_sessions SET shares = shares || ? || char(10), share_id = ?, active_at = ? WHERE id = ? AND ended IS NULL AND project_key = ?`)
      .run(share.id, share.id, this.nowIso(), sessionId, share.projectKey);
    return Number(res.changes ?? 0) > 0;
  }

  /** Work on the fix has begun. A rework that gets its own workflow stays in the same session. */
  noteReviewRework(workflowId: string, nextWorkflowId = workflowId): void {
    const s = this.reviewSessionOfWorkflow(workflowId);
    if (!s || s.ended) return;
    this.db
      .prepare(`UPDATE review_sessions SET active_at = ?, workflows = CASE WHEN instr(workflows, char(10) || ? || char(10)) > 0 THEN workflows ELSE workflows || ? || char(10) END WHERE id = ?`)
      .run(this.nowIso(), nextWorkflowId, nextWorkflowId, s.id);
  }

  noteReviewWaiting(sessionId: string, waiting: boolean): void {
    this.db.prepare(`UPDATE review_sessions SET waiting_at = ? WHERE id = ?`).run(waiting ? this.nowIso() : null, sessionId);
  }

  noteReviewDelivered(sessionId: string, shareId: string): void {
    this.db.prepare(`UPDATE review_sessions SET delivered_share_id = ? WHERE id = ?`).run(shareId, sessionId);
  }

  endReviewSession(sessionId: string, reason: NonNullable<StoredReviewSession["ended"]>): void {
    this.db.prepare(`UPDATE review_sessions SET ended = ?, waiting_at = NULL WHERE id = ? AND ended IS NULL`).run(reason, sessionId);
  }

  /** Counts a submitted review and ends the session when no more should follow. */
  private countSessionReview(shareId: string, verdict: string): void {
    const s = this.reviewSessionOfShare(shareId);
    if (!s || s.ended) return;
    this.db.prepare(`UPDATE review_sessions SET reviews = reviews + 1, active_at = ? WHERE id = ?`).run(this.nowIso(), s.id);
    if (verdict === "approved") this.endReviewSession(s.id, "approved");
    else if (s.reviews + 1 >= MAX_SESSION_REVIEWS) this.endReviewSession(s.id, "limit");
  }

  submitReviewFinding(input: {
    shareId: string;
    expectedRevisionHash: string;
    reviewerClient: string;
    verdict: "approved" | "changes_requested" | "needs_discussion";
    summary: string;
    findings?: Array<{ severity: "high" | "medium" | "low" | "info"; file?: string; line?: number; message: string }>;
    submissionId?: string;
  }):
    | { ok: true; finding: StoredReviewFinding }
    | { ok: false; code: "not_found" | "revoked" | "stale_revision" | "duplicate" | "invalid"; error: string } {
    const row = this.db.prepare(`SELECT * FROM review_shares WHERE id = ?`).get(input.shareId) as Record<string, unknown> | undefined;
    if (!row) {
      return { ok: false, code: "not_found", error: `Review share "${input.shareId}" not found.` };
    }
    const share = this.mapReviewShareRow(row);
    if (share.status === "revoked") {
      return { ok: false, code: "revoked", error: `Review share "${share.id}" was revoked by the user.` };
    }
    if (share.status === "stale" || input.expectedRevisionHash.trim() !== share.revisionHash) {
      return {
        ok: false,
        code: "stale_revision",
        error: `Revision mismatch: expected "${share.revisionHash}", received "${input.expectedRevisionHash}". Stale review rejected.`,
      };
    }
    const cleanSummary = sanitizeUntrustedReviewText(input.summary, 1_600);
    if (!cleanSummary) {
      return { ok: false, code: "invalid", error: "Review summary cannot be empty." };
    }
    const cleanClient = sanitizeUntrustedReviewText(input.reviewerClient || "generic-mcp-client", 60);
    const idempRaw = input.submissionId?.trim()
      ? `${share.id}::sub::${input.submissionId.trim().slice(0, 80)}`
      : `${share.id}::${share.revisionHash}::${cleanClient.toLowerCase()}`;
    const existing = this.db
      .prepare(`SELECT id FROM review_findings WHERE idempotency_key = ?`)
      .get(idempRaw) as { id?: string } | undefined;
    if (existing?.id) {
      return { ok: false, code: "duplicate", error: `Duplicate review submission rejected for share "${share.id}".` };
    }

    const safeFindings = (input.findings ?? []).slice(0, 20).map((f) => ({
      severity: (["high", "medium", "low", "info"].includes(f.severity) ? f.severity : "info") as "high" | "medium" | "low" | "info",
      ...(typeof f.file === "string" && f.file.trim() ? { file: sanitizeUntrustedReviewText(f.file, 160) } : {}),
      ...(typeof f.line === "number" && Number.isFinite(f.line) && f.line > 0 ? { line: Math.round(f.line) } : {}),
      message: sanitizeUntrustedReviewText(String(f.message ?? ""), 400),
    })).filter((f) => f.message.length > 0);

    const isClaude = isClaudeClientName(cleanClient);
    const id = this.nextId("rfind");
    const now = this.nowIso();

    this.db
      .prepare(
        `INSERT INTO review_findings (id, share_id, task_id, workflow_id, project_key, revision_hash, idempotency_key, reviewer_client, is_claude_client, verdict, summary, findings_json, counted_as_execution, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        id,
        share.id,
        share.taskId,
        share.workflowId,
        share.projectKey,
        share.revisionHash,
        idempRaw,
        cleanClient,
        isClaude ? 1 : 0,
        input.verdict,
        cleanSummary,
        JSON.stringify(safeFindings),
        now,
      );

    this.db
      .prepare(`UPDATE review_shares SET status = 'reviewed', updated_at = ? WHERE id = ?`)
      .run(now, share.id);
    this.countSessionReview(share.id, input.verdict);

    this.appendEvent({
      workflowId: share.workflowId,
      level: input.verdict === "changes_requested" ? "warn" : "info",
      source: "mcp",
      code: "review_finding_received",
      message: `[REVIEW_ONLY · ${isClaude ? "SELF_REPORTED_CLAUDE_DESKTOP(unverified)" : "MCP_CLIENT(unverified)"}:${cleanClient}] ${input.verdict.toUpperCase()} — ${cleanSummary.slice(0, 180)} (NOT counted as test execution)`,
      payload: { shareId: share.id, findingId: id, clientName: cleanClient, isClaudeClient: isClaude, clientNameVerified: false, verdict: input.verdict, countedAsExecution: false },
    });

    const fRow = this.db.prepare(`SELECT * FROM review_findings WHERE id = ?`).get(id) as Record<string, unknown>;
    return { ok: true, finding: this.mapReviewFindingRow(fRow) };
  }

  listReviewFindings(options?: { projectRoot?: string | null; workflowId?: string; limit?: number }): StoredReviewFinding[] {
    const limit = Math.min(Math.max(options?.limit ?? 30, 1), 100);
    let rows: Array<Record<string, unknown>>;
    if (options?.workflowId) {
      rows = this.db
        .prepare(`SELECT * FROM review_findings WHERE workflow_id = ? ORDER BY rowid DESC LIMIT ?`)
        .all(options.workflowId, limit) as Array<Record<string, unknown>>;
    } else if (options?.projectRoot) {
      rows = this.db
        .prepare(`SELECT * FROM review_findings WHERE project_key = ? ORDER BY rowid DESC LIMIT ?`)
        .all(normalizeProjectKey(options.projectRoot), limit) as Array<Record<string, unknown>>;
    } else {
      rows = this.db
        .prepare(`SELECT * FROM review_findings ORDER BY rowid DESC LIMIT ?`)
        .all(limit) as Array<Record<string, unknown>>;
    }
    return rows.map((r) => this.mapReviewFindingRow(r));
  }

  // ---- Stage 4B: IDE-initiated scoped task shares & diff proposals ----

  private mapIdeShareRow(r: Record<string, unknown>): StoredIdeTaskShare {
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      workflowId: String(r.workflow_id),
      projectRoot: String(r.project_root),
      projectKey: String(r.project_key),
      worktreeId: r.worktree_id === null ? null : String(r.worktree_id),
      worktreePath: r.worktree_path === null ? null : String(r.worktree_path),
      baseHeadSha: r.base_head_sha === null ? null : String(r.base_head_sha),
      revisionHash: String(r.revision_hash),
      title: String(r.title),
      briefText: String(r.brief_text),
      status: String(r.status) as StoredIdeTaskShare["status"],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      revokedAt: r.revoked_at === null ? null : String(r.revoked_at),
    };
  }

  createIdeTaskShare(input: {
    taskId: string;
    workflowId: string;
    projectRoot: string;
    worktreeId?: string | null;
    worktreePath?: string | null;
    baseHeadSha?: string | null;
    revisionHash: string;
    title: string;
    briefText: string;
  }): { ok: true; share: StoredIdeTaskShare } | { ok: false; error: string } {
    const cleanBrief = sanitizeUntrustedReviewText(input.briefText, 6_000);
    if (!cleanBrief) return { ok: false, error: "Task brief cannot be empty." };
    const cleanRoot = input.projectRoot.trim().replace(/^\\\\\?\\/, "");
    const projectKey = normalizeProjectKey(cleanRoot);
    const id = this.nextId("ishare");
    const now = this.nowIso();

    this.db
      .prepare(
        `INSERT INTO ide_task_shares (id, task_id, workflow_id, project_root, project_key, worktree_id, worktree_path, base_head_sha, revision_hash, title, brief_text, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        id,
        input.taskId,
        input.workflowId,
        cleanRoot,
        projectKey,
        input.worktreeId ?? null,
        input.worktreePath ?? null,
        input.baseHeadSha ?? null,
        input.revisionHash,
        sanitizeUntrustedReviewText(input.title || "IDE Task", 140),
        cleanBrief,
        now,
        now,
      );
    this.appendEvent({
      workflowId: input.workflowId,
      level: "info",
      source: "workflow",
      code: "ide_task_shared",
      message: `Shared opt-in redacted brief ${id} for IDE-initiated MCP pickup.`,
      payload: { shareId: id, worktreeId: input.worktreeId ?? null },
    });
    const row = this.db.prepare(`SELECT * FROM ide_task_shares WHERE id = ?`).get(id) as Record<string, unknown>;
    return { ok: true, share: this.mapIdeShareRow(row) };
  }

  listPendingIdeTaskShares(limit = 20) {
    const rows = this.db
      .prepare(
        `SELECT id, task_id, workflow_id, worktree_id, base_head_sha, revision_hash, title, status, created_at
         FROM ide_task_shares WHERE status = 'pending' ORDER BY rowid DESC LIMIT ?`,
      )
      .all(Math.min(Math.max(Math.round(limit), 1), 30)) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      shareId: String(r.id),
      taskId: String(r.task_id),
      workflowId: String(r.workflow_id),
      worktreeId: r.worktree_id === null ? null : String(r.worktree_id),
      baseHeadSha: r.base_head_sha === null ? null : String(r.base_head_sha),
      revisionHash: String(r.revision_hash),
      title: String(r.title),
      status: String(r.status),
      createdAt: String(r.created_at),
    }));
  }

  listIdeTaskShares(options?: { projectRoot?: string | null; limit?: number }): StoredIdeTaskShare[] {
    const limit = Math.min(Math.max(options?.limit ?? 30, 1), 100);
    const rows = options?.projectRoot
      ? (this.db.prepare(`SELECT * FROM ide_task_shares WHERE project_key = ? ORDER BY rowid DESC LIMIT ?`).all(normalizeProjectKey(options.projectRoot), limit) as Array<Record<string, unknown>>)
      : (this.db.prepare(`SELECT * FROM ide_task_shares ORDER BY rowid DESC LIMIT ?`).all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapIdeShareRow(r));
  }

  getIdeTaskShareById(shareId: string): StoredIdeTaskShare | null {
    const row = this.db.prepare(`SELECT * FROM ide_task_shares WHERE id = ?`).get(shareId) as Record<string, unknown> | undefined;
    return row ? this.mapIdeShareRow(row) : null;
  }

  revokeIdeTaskShare(shareId: string, projectRoot: string): boolean {
    const now = this.nowIso();
    const res = this.db
      .prepare(`UPDATE ide_task_shares SET status = 'revoked', revoked_at = ?, updated_at = ? WHERE id = ? AND project_key = ? AND status != 'revoked'`)
      .run(now, now, shareId, normalizeProjectKey(projectRoot));
    return Number(res.changes ?? 0) > 0;
  }

  recordIdeProposal(input: {
    share: StoredIdeTaskShare;
    clientName: string;
    summary: string;
    proposedFiles: Array<{ relPath: string; newContent: string }>;
  }): StoredIdeProposal {
    const id = this.nextId("iprop");
    const now = this.nowIso();
    const safeSummary = sanitizeUntrustedReviewText(input.summary, 1_200);
    const safeClient = sanitizeUntrustedReviewText(input.clientName || "ide-mcp-client", 60);
    this.db
      .prepare(
        `INSERT INTO ide_proposals (id, share_id, task_id, workflow_id, project_key, worktree_id, revision_hash, client_name, summary, proposed_files_json, status, counted_as_execution, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_patch_approval', 0, ?)`,
      )
      .run(
        id,
        input.share.id,
        input.share.taskId,
        input.share.workflowId,
        input.share.projectKey,
        input.share.worktreeId,
        input.share.revisionHash,
        safeClient,
        safeSummary,
        JSON.stringify(input.proposedFiles),
        now,
      );
    this.db
      .prepare(`UPDATE ide_task_shares SET status = 'proposal_received', updated_at = ? WHERE id = ?`)
      .run(now, input.share.id);
    this.appendEvent({
      workflowId: input.share.workflowId,
      level: "info",
      source: "mcp",
      code: "ide_proposal_received",
      message: `[IDE_INITIATED_MCP · ${safeClient}] Proposed ${input.proposedFiles.length} file edit(s) awaiting diff approval & real tests.`,
      payload: { shareId: input.share.id, proposalId: id, clientName: safeClient, countedAsExecution: false },
    });
    return {
      id,
      shareId: input.share.id,
      taskId: input.share.taskId,
      workflowId: input.share.workflowId,
      projectKey: input.share.projectKey,
      worktreeId: input.share.worktreeId,
      revisionHash: input.share.revisionHash,
      clientName: safeClient,
      summary: safeSummary,
      proposedFiles: input.proposedFiles,
      status: "awaiting_patch_approval",
      countedAsExecution: false,
      createdAt: now,
    };
  }

  listIdeProposals(options?: { projectRoot?: string | null; limit?: number }): StoredIdeProposal[] {
    const limit = Math.min(Math.max(options?.limit ?? 30, 1), 100);
    const rows = options?.projectRoot
      ? (this.db.prepare(`SELECT * FROM ide_proposals WHERE project_key = ? ORDER BY rowid DESC LIMIT ?`).all(normalizeProjectKey(options.projectRoot), limit) as Array<Record<string, unknown>>)
      : (this.db.prepare(`SELECT * FROM ide_proposals ORDER BY rowid DESC LIMIT ?`).all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => ({
      id: String(r.id),
      shareId: String(r.share_id),
      taskId: String(r.task_id),
      workflowId: String(r.workflow_id),
      projectKey: String(r.project_key),
      worktreeId: r.worktree_id === null ? null : String(r.worktree_id),
      revisionHash: String(r.revision_hash),
      clientName: String(r.client_name),
      summary: String(r.summary),
      proposedFiles: JSON.parse(String(r.proposed_files_json ?? "[]")) as Array<{ relPath: string; newContent: string }>,
      status: String(r.status) as StoredIdeProposal["status"],
      countedAsExecution: false,
      createdAt: String(r.created_at),
    }));
  }

  getProviderCooldown(provider: string): { cooldownUntilMs: number | null; lastError: string | null } | null {
    const row = this.db
      .prepare(`SELECT cooldown_until_ms, last_error FROM provider_cooldowns WHERE provider = ?`)
      .get(provider) as { cooldown_until_ms?: number | null; last_error?: string | null } | undefined;
    if (!row) return null;
    return {
      cooldownUntilMs:
        typeof row.cooldown_until_ms === "number" && Number.isFinite(row.cooldown_until_ms)
          ? row.cooldown_until_ms
          : null,
      lastError: typeof row.last_error === "string" ? row.last_error : null,
    };
  }

  setProviderCooldown(
    provider: string,
    state: { cooldownUntilMs: number | null; lastError: string | null },
  ): void {
    const safeError = state.lastError ? redactSecrets(state.lastError).slice(0, 400) : null;
    this.db
      .prepare(
        `INSERT INTO provider_cooldowns (provider, cooldown_until_ms, last_error, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(provider) DO UPDATE SET
           cooldown_until_ms = excluded.cooldown_until_ms,
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`,
      )
      .run(provider, state.cooldownUntilMs, safeError, this.nowIso());
  }

  /**
   * Computes recovery plan on restart: skips completed review if idempotency ledger shows it finished
   * for the current revision, and flags stale evidence if the input revision changed.
   */
  inspectRecovery(workflowId: string, currentInputJson: string) {
    const workflow = this.getWorkflow(workflowId);
    if (!workflow) return null;
    const currentRevision = hashRevision(currentInputJson);
    const revisionChanged = currentRevision !== workflow.revisionHash;
    const latestCheckpoint = this.getLatestCheckpoint(workflowId);
    const actions = this.listActions(workflowId);
    const pendingSideEffects = this.hasPendingSideEffects(workflowId);
    const reviewCompletedForRevision = actions.some(
      (a) =>
        a.actionType === "review" &&
        a.status === "completed" &&
        a.revisionHash === currentRevision,
    );
    const evidence = this.listEvidence(workflowId);
    // Latest non-stale evidence for this revision decides pass/fail so a newer failure supersedes an old pass.
    const latestForRevision = evidence.find(
      (e) => !e.stale && e.revisionHash === currentRevision,
    );
    const hasFreshPass = Boolean(latestForRevision?.passed);

    return {
      workflowId,
      storedRevision: workflow.revisionHash,
      currentRevision,
      revisionChanged,
      latestCheckpoint,
      pendingSideEffects,
      reviewCompletedForRevision,
      hasFreshPass,
      nextAction: revisionChanged
        ? "re_review_stale_input"
        : pendingSideEffects
          ? "pause_unresolved_side_effect"
          : reviewCompletedForRevision && !hasFreshPass
            ? "recover_pending_verification"
            : hasFreshPass
              ? "already_verified"
              : "start_review",
    };
  }
}
