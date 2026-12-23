import { waitForNextReview } from "./reviewWait.js";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "./redact.js";
import { defaultRelayDbPath, RelayStore } from "./store.js";
import {
  previewPatch,
  runApprovedProjectTest,
  scanWorkspaceContext,
  validateRelPath,
  type ApprovedTestCommandId,
  type PatchFileEdit,
} from "./workspace.js";
import { inspectGitRepo } from "./worktrees.js";

export const MCP_PROTOCOL_VERSION = "2024-11-05";

export type McpServerMode = "ide" | "reviewer" | "ide-scoped";

/**
 * Least-privilege IDE-initiated tools for Antigravity IDE (`--mode=ide-scoped`) without `agy acp`.
 * Opt-in task pickup of redacted briefs + proposal submission ONLY (no arbitrary paths, no shell/tests, no direct writes).
 */
export const MCP_IDE_SCOPED_TOOLS = [
  {
    name: "relay_ide_list_tasks",
    description:
      "List only task briefs explicitly shared by the user for IDE-initiated pickup (no arbitrary paths, secrets, or global history).",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "number", minimum: 1, maximum: 30 } },
      additionalProperties: false,
    },
  },
  {
    name: "relay_ide_get_task_brief",
    description:
      "Fetch one explicitly shared redacted task brief by shareId. Refuses revoked or stale shares.",
    inputSchema: {
      type: "object",
      properties: { shareId: { type: "string", minLength: 1, maxLength: 96 } },
      required: ["shareId"],
      additionalProperties: false,
    },
  },
  {
    name: "relay_ide_submit_proposal",
    description:
      "Submit proposed file edits for an active shareId. Validates revisionHash, worktree baseHeadSha, and safe relative paths. Stores strictly as awaiting_patch_approval (never writes disk or executes commands).",
    inputSchema: {
      type: "object",
      properties: {
        shareId: { type: "string", minLength: 1, maxLength: 96 },
        expectedRevisionHash: { type: "string", minLength: 1, maxLength: 64 },
        expectedBaseHeadSha: { type: ["string", "null"] },
        summary: { type: "string", minLength: 1, maxLength: 1200 },
        proposedFiles: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          items: {
            type: "object",
            properties: {
              relPath: { type: "string", minLength: 1, maxLength: 200 },
              newContent: { type: "string", maxLength: 40000 },
            },
            required: ["relPath", "newContent"],
            additionalProperties: false,
          },
        },
      },
      required: ["shareId", "expectedRevisionHash", "summary", "proposedFiles"],
      additionalProperties: false,
    },
  },
] as const;

/**
 * Least-privilege tools exposed in `--mode=reviewer` (Claude Desktop Free).
 * NO arbitrary paths, NO global history, NO dbPath, NO shell/test execution, NO edits or approvals.
 */
export const MCP_REVIEWER_TOOLS = [
  {
    name: "relay_list_pending_reviews",
    description:
      "List only diff snapshots explicitly shared by the user for external review (read-only, no filesystem paths or unrelated history).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", minimum: 1, maximum: 30 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "relay_get_shared_diff",
    description:
      "Fetch the bounded, redacted diff snapshot for one explicitly shared pending review by shareId. Refuses revoked or stale shares.",
    inputSchema: {
      type: "object",
      properties: {
        shareId: { type: "string", minLength: 1, maxLength: 96 },
      },
      required: ["shareId"],
      additionalProperties: false,
    },
  },
  {
    name: "relay_submit_review_findings",
    description:
      "Submit structured review findings tied strictly to an active shareId and expectedRevisionHash. Rejects stale/duplicate/revoked submissions. NEVER executes tests, edits files, or approves merges.",
    inputSchema: {
      type: "object",
      properties: {
        shareId: { type: "string", minLength: 1, maxLength: 96 },
        expectedRevisionHash: { type: "string", minLength: 1, maxLength: 64 },
        submissionId: { type: "string", minLength: 1, maxLength: 80 },
        verdict: { type: "string", enum: ["approved", "changes_requested", "needs_discussion"] },
        summary: { type: "string", minLength: 1, maxLength: 1600 },
        findings: {
          type: "array",
          maxItems: 20,
          items: {
            type: "object",
            properties: {
              severity: { type: "string", enum: ["high", "medium", "low", "info"] },
              file: { type: "string", maxLength: 160 },
              line: { type: "number", minimum: 1 },
              message: { type: "string", minLength: 1, maxLength: 400 },
            },
            required: ["severity", "message"],
            additionalProperties: false,
          },
        },
      },
      required: ["shareId", "expectedRevisionHash", "verdict", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "relay_wait_for_next_review",
    description:
      "After submitting findings, wait for the user's next version of the same work. Takes up to three minutes and says what to do next. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        shareId: { type: "string", minLength: 1, maxLength: 96, description: "The shareId you reviewed last." },
      },
      required: ["shareId"],
      additionalProperties: false,
    },
  },
] as const;

export const MCP_TOOLS = [
  {
    name: "relay_list_tasks",
    description:
      "List recent Relay tasks, runs, verification statuses, and checkpoints stored locally in SQLite.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "relay_get_workspace_context",
    description:
      "Read scoped, secret-excluded file context (hashes and redacted previews) from a local workspace directory.",
    inputSchema: {
      type: "object",
      properties: {
        rootDir: { type: "string" },
        maxFiles: { type: "number", minimum: 1, maximum: 80 },
      },
      required: ["rootDir"],
      additionalProperties: false,
    },
  },
  {
    name: "relay_review_diff",
    description:
      "Compute a read-only unified diff preview, stale-file check, secret warning check, and approval-gate check without modifying disk.",
    inputSchema: {
      type: "object",
      properties: {
        rootDir: { type: "string" },
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              relPath: { type: "string" },
              expectedSha256: { type: ["string", "null"] },
              newContent: { type: "string" },
            },
            required: ["relPath", "expectedSha256", "newContent"],
            additionalProperties: false,
          },
        },
      },
      required: ["rootDir", "edits"],
      additionalProperties: false,
    },
  },
  {
    name: "relay_run_tests",
    description:
      "Execute an approved deterministic test command (node-test, vitest, or node-script) with shell: false, timeout, exit code, and redacted logs.",
    inputSchema: {
      type: "object",
      properties: {
        rootDir: { type: "string" },
        commandId: { type: "string", enum: ["node-test", "vitest", "node-script"] },
        scriptRelPath: { type: "string" },
        timeoutMs: { type: "number", minimum: 1000, maximum: 60000 },
        workflowId: { type: "string" },
      },
      required: ["rootDir", "commandId"],
      additionalProperties: false,
    },
  },
  {
    name: "relay_record_review_note",
    description:
      "Record an external IDE/agent review note into Relay's SQLite event ledger (never counted as test execution).",
    inputSchema: {
      type: "object",
      properties: {
        workflowId: { type: "string" },
        source: { type: "string" },
        summary: { type: "string" },
      },
      required: ["workflowId", "source", "summary"],
      additionalProperties: false,
    },
  },
] as const;

export interface McpServerOptions {
  dbPath?: string;
  store?: RelayStore;
  mode?: McpServerMode;
  /** Shorter waits for tests. */
  reviewWait?: { waitMs?: number; quietMs?: number; pollMs?: number };
}

export function createMcpHandler(options: McpServerOptions = {}) {
  const mode: McpServerMode = options.mode ?? "ide";
  let storeInstance: RelayStore | null = options.store ?? null;
  let ownsStore = false;
  let connectedClientName = "unknown-mcp-client";
  /** Waits in progress, so that a client can give one up. */
  const waits = new Map<unknown, AbortController>();

  const getStore = (): RelayStore => {
    if (!storeInstance) {
      storeInstance = new RelayStore(options.dbPath ?? defaultRelayDbPath());
      ownsStore = true;
    }
    return storeInstance;
  };

  const handleRequest = async (rawLine: string): Promise<string | null> => {
    const trimmed = rawLine.trim();
    if (!trimmed) return null;

    let req: { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
    try {
      req = JSON.parse(trimmed);
    } catch {
      return JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    }

    const id = req.id ?? null;
    if (!req.method) {
      return JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid request" },
      });
    }

    if (req.method === "notifications/cancelled") waits.get(req.params?.requestId)?.abort();
    if (req.method === "notifications/initialized" || req.method.startsWith("notifications/")) {
      return null;
    }

    const ok = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result });
    const fail = (code: number, message: string) =>
      JSON.stringify({ jsonrpc: "2.0", id, error: { code, message: redactSecrets(message) } });

    try {
      if (req.method === "initialize") {
        const clientInfo = req.params?.clientInfo as { name?: unknown; version?: unknown } | undefined;
        connectedClientName =
          typeof clientInfo?.name === "string"
            ? redactSecrets(clientInfo.name).slice(0, 60)
            : "unknown-mcp-client";
        try {
          getStore().appendEvent({
            level: "info",
            source: "mcp",
            code: "mcp_client_connected",
            message: `MCP client connected (${mode} mode): ${connectedClientName} (self-reported, unverified; client-initiated stdio).`,
            payload: { clientName: connectedClientName, clientNameVerified: false, mode },
          });
        } catch {
          // Non-fatal heartbeat log.
        }
        return ok({
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: {
            name:
              mode === "reviewer"
                ? "relay-reviewer-mcp"
                : mode === "ide-scoped"
                  ? "relay-ide-scoped-mcp"
                  : "relay-local-mcp",
            version: "0.2.0",
          },
        });
      }

      if (req.method === "ping") {
        return ok({});
      }

      if (req.method === "tools/list") {
        return ok({
          tools:
            mode === "reviewer"
              ? MCP_REVIEWER_TOOLS
              : mode === "ide-scoped"
                ? MCP_IDE_SCOPED_TOOLS
                : MCP_TOOLS,
        });
      }

      if (req.method === "tools/call") {
        const name = String(req.params?.name ?? "");
        const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
        try {
          getStore().appendEvent({
            level: "info",
            source: "mcp",
            code: "mcp_tool_called",
            message: `MCP tool called (${mode}): ${name} by ${connectedClientName} (self-reported, unverified).`,
            payload: { toolName: name, clientName: connectedClientName, clientNameVerified: false, mode },
          });
        } catch {
          // Non-fatal heartbeat log.
        }

        // ---- Least-privilege REVIEWER mode (Claude Desktop Free) ----
        if (mode === "reviewer") {
          if (name === "relay_list_pending_reviews") {
            const limit =
              typeof args.limit === "number" ? Math.min(Math.max(Math.round(args.limit), 1), 30) : 20;
            const reviews = getStore().listPendingReviewShares(limit);
            return ok({
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      mode: "reviewer_least_privilege",
                      notice: "Only user-shared pending diff snapshots appear here. No paths, secrets, or unrelated history exposed.",
                      pendingReviews: reviews,
                    },
                    null,
                    2,
                  ),
                },
              ],
            });
          }

          if (name === "relay_get_shared_diff") {
            const shareId = typeof args.shareId === "string" ? args.shareId.trim() : "";
            if (!shareId) {
              return fail(-32602, "shareId is required.");
            }
            const res = getStore().getReviewShareForReviewer(shareId);
            if (!res.ok) {
              return ok({
                content: [{ type: "text", text: JSON.stringify({ error: res.error, code: res.code }) }],
                isError: true,
              });
            }
            return ok({
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      ...res.share,
                      notice: "Review-only snapshot with provenance. Cannot invoke tests, edit files, or approve merges.",
                    },
                    null,
                    2,
                  ),
                },
              ],
            });
          }

          if (name === "relay_submit_review_findings") {
            const shareId = typeof args.shareId === "string" ? args.shareId.trim() : "";
            const expectedRevisionHash =
              typeof args.expectedRevisionHash === "string" ? args.expectedRevisionHash.trim() : "";
            const verdict = String(args.verdict ?? "");
            const summary = typeof args.summary === "string" ? args.summary : "";
            if (!shareId || !expectedRevisionHash || !["approved", "changes_requested", "needs_discussion"].includes(verdict)) {
              return fail(-32602, "shareId, expectedRevisionHash, verdict, and summary are required.");
            }
            const submitted = getStore().submitReviewFinding({
              shareId,
              expectedRevisionHash,
              reviewerClient: connectedClientName,
              verdict: verdict as "approved" | "changes_requested" | "needs_discussion",
              summary,
              findings: Array.isArray(args.findings)
                ? (args.findings as Array<{ severity: "high" | "medium" | "low" | "info"; file?: string; line?: number; message: string }>)
                : [],
              submissionId: typeof args.submissionId === "string" ? args.submissionId : undefined,
            });
            if (!submitted.ok) {
              return ok({
                content: [{ type: "text", text: JSON.stringify({ submitted: false, code: submitted.code, error: submitted.error }) }],
                isError: true,
              });
            }
            return ok({
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      submitted: true,
                      findingId: submitted.finding.id,
                      shareId: submitted.finding.shareId,
                      workflowId: submitted.finding.workflowId,
                      revisionHash: submitted.finding.revisionHash,
                      isClaudeClient: submitted.finding.isClaudeClient,
                      reportedClientName: connectedClientName,
                      clientVerification: "self_reported_unverified",
                      countedAsExecution: false,
                      notice: "Review recorded in Relay (never counts as test execution or merge approval).",
                      next: getStore().reviewSessionOfShare(shareId)?.ended === null ? `Call relay_wait_for_next_review now with shareId "${shareId}".` : "You are finished.",
                    },
                    null,
                    2,
                  ),
                },
              ],
            });
          }

          if (name === "relay_wait_for_next_review") {
            const shareId = typeof args.shareId === "string" ? args.shareId.trim() : "";
            if (!shareId) return fail(-32602, "shareId is required.");
            const wait = new AbortController();
            waits.set(id, wait);
            try {
              const answer = await waitForNextReview(getStore(), shareId, { ...options.reviewWait, signal: wait.signal });
              return answer && ok({ content: [{ type: "text", text: JSON.stringify(answer) }] });
            } finally {
              waits.delete(id);
            }
          }

          return fail(
            -32601,
            `Tool "${name}" is disallowed in least-privilege reviewer mode. Allowed: ${MCP_REVIEWER_TOOLS.map((t) => t.name).join(", ")}.`,
          );
        }

        // ---- Least-privilege IDE-SCOPED mode (Antigravity IDE without agy acp) ----
        if (mode === "ide-scoped") {
          if (name === "relay_ide_list_tasks") {
            const limit = typeof args.limit === "number" ? Math.min(Math.max(Math.round(args.limit), 1), 30) : 20;
            return ok({
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      mode: "ide_scoped_least_privilege",
                      notice: "Opt-in redacted task briefs only. No arbitrary paths, secrets, shell execution, or direct writes.",
                      tasks: getStore().listPendingIdeTaskShares(limit),
                    },
                    null,
                    2,
                  ),
                },
              ],
            });
          }

          if (name === "relay_ide_get_task_brief") {
            const shareId = typeof args.shareId === "string" ? args.shareId.trim() : "";
            const share = getStore().getIdeTaskShareById(shareId);
            if (!share) {
              return ok({ content: [{ type: "text", text: JSON.stringify({ error: "Task share not found.", code: "not_found" }) }], isError: true });
            }
            if (share.status === "revoked" || share.status === "stale") {
              return ok({ content: [{ type: "text", text: JSON.stringify({ error: `Task share is ${share.status}.`, code: share.status }) }], isError: true });
            }
            return ok({
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      shareId: share.id,
                      taskId: share.taskId,
                      workflowId: share.workflowId,
                      worktreeId: share.worktreeId,
                      baseHeadSha: share.baseHeadSha,
                      revisionHash: share.revisionHash,
                      title: share.title,
                      briefText: share.briefText,
                      notice: "Submit proposed changes via relay_ide_submit_proposal. Relay handles diff approval & real tests.",
                    },
                    null,
                    2,
                  ),
                },
              ],
            });
          }

          if (name === "relay_ide_submit_proposal") {
            const shareId = typeof args.shareId === "string" ? args.shareId.trim() : "";
            const expectedRev = typeof args.expectedRevisionHash === "string" ? args.expectedRevisionHash.trim() : "";
            const expectedBase = typeof args.expectedBaseHeadSha === "string" ? args.expectedBaseHeadSha.trim() : null;
            const summary = typeof args.summary === "string" ? args.summary : "";
            const rawFiles = Array.isArray(args.proposedFiles) ? args.proposedFiles : [];
            const store = getStore();
            const share = store.getIdeTaskShareById(shareId);
            if (!share) {
              return ok({ content: [{ type: "text", text: JSON.stringify({ submitted: false, code: "not_found", error: "Task share not found." }) }], isError: true });
            }
    if (share.status === "revoked") {
      return ok({ content: [{ type: "text", text: JSON.stringify({ submitted: false, code: "revoked", error: "Task share was revoked by the user." }) }], isError: true });
    }
    if (share.status === "stale" || expectedRev !== share.revisionHash) {
      return ok({ content: [{ type: "text", text: JSON.stringify({ submitted: false, code: "stale_revision", error: `Revision mismatch: expected ${share.revisionHash}.` }) }], isError: true });
    }
    const existingProps = store
      .listIdeProposals({ projectRoot: share.projectRoot, limit: 100 })
      .some(
        (p) =>
          p.shareId === share.id &&
          p.revisionHash === share.revisionHash &&
          p.clientName.toLowerCase() === connectedClientName.toLowerCase(),
      );
    if (existingProps) {
      return ok({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              submitted: false,
              code: "duplicate",
              error: `Duplicate proposal rejected for task share "${share.id}".`,
            }),
          },
        ],
        isError: true,
      });
    }
            if (share.baseHeadSha) {
              if (expectedBase !== share.baseHeadSha) {
                return ok({ content: [{ type: "text", text: JSON.stringify({ submitted: false, code: "stale_worktree", error: `Worktree base HEAD mismatch: expected ${share.baseHeadSha}.` }) }], isError: true });
              }
              const targetDir = share.worktreePath ?? share.projectRoot;
              const liveGit = inspectGitRepo(targetDir);
              if (!liveGit.isGitRepo || liveGit.headSha !== share.baseHeadSha) {
                return ok({ content: [{ type: "text", text: JSON.stringify({ submitted: false, code: "stale_worktree", error: "Bound worktree HEAD moved since task was shared." }) }], isError: true });
              }
            }
            const targetDir = share.worktreePath ?? share.projectRoot;
            const validatedFiles: Array<{ relPath: string; newContent: string }> = [];
            for (const f of rawFiles) {
              const rec = f as { relPath?: unknown; newContent?: unknown };
              if (typeof rec.relPath !== "string" || typeof rec.newContent !== "string") {
                return fail(-32602, "Each proposedFiles entry requires string relPath and newContent.");
              }
              try {
                const safe = validateRelPath(targetDir, rec.relPath.trim());
                validatedFiles.push({ relPath: safe.relPath, newContent: rec.newContent });
              } catch (err) {
                return ok({
                  content: [{ type: "text", text: JSON.stringify({ submitted: false, code: "unauthorized_path", error: err instanceof Error ? err.message : "Unauthorized path." }) }],
                  isError: true,
                });
              }
            }
            if (validatedFiles.length === 0) {
              return fail(-32602, "At least one safe proposed file is required.");
            }
            const proposal = store.recordIdeProposal({
              share,
              clientName: connectedClientName,
              summary,
              proposedFiles: validatedFiles,
            });
            return ok({
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      submitted: true,
                      proposalId: proposal.id,
                      workflowId: proposal.workflowId,
                      status: "awaiting_patch_approval",
                      fileCount: proposal.proposedFiles.length,
                      countedAsExecution: false,
                      notice: "Proposal stored awaiting human diff approval & real test execution inside Relay.",
                    },
                    null,
                    2,
                  ),
                },
              ],
            });
          }

          return fail(
            -32601,
            `Tool "${name}" is disallowed in ide-scoped mode. Allowed: relay_ide_list_tasks, relay_ide_get_task_brief, relay_ide_submit_proposal.`,
          );
        }

        // ---- IDE mode (existing Antigravity / VS Code tools preserved) ----
        if (name === "relay_list_tasks") {
          const limit =
            typeof args.limit === "number" ? Math.min(Math.max(Math.round(args.limit), 1), 50) : 20;
          const store = getStore();
          const runs = store.listWorkflows(limit).map((wf) => ({
            id: wf.id,
            title: wf.title,
            status: wf.status,
            updatedAt: wf.updatedAt,
            evidenceCount: store.listEvidence(wf.id).length,
          }));
          return ok({
            content: [{ type: "text", text: JSON.stringify({ dbPath: store.dbPath, runs }, null, 2) }],
          });
        }

        if (name === "relay_get_workspace_context") {
          const rootDir = String(args.rootDir ?? "");
          const maxFiles = typeof args.maxFiles === "number" ? args.maxFiles : 40;
          const ctx = scanWorkspaceContext(rootDir, { maxFiles });
          return ok({
            content: [{ type: "text", text: JSON.stringify(ctx, null, 2) }],
          });
        }

        if (name === "relay_review_diff") {
          const rootDir = String(args.rootDir ?? "");
          const edits = (args.edits ?? []) as PatchFileEdit[];
          const preview = previewPatch(rootDir, edits);
          return ok({
            content: [{ type: "text", text: JSON.stringify(preview, null, 2) }],
          });
        }

        if (name === "relay_run_tests") {
          const rootDir = String(args.rootDir ?? "");
          const commandId = String(args.commandId ?? "") as ApprovedTestCommandId;
          const res = await runApprovedProjectTest(rootDir, {
            commandId,
            scriptRelPath: typeof args.scriptRelPath === "string" ? args.scriptRelPath : undefined,
            timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
            store: getStore(),
            workflowId: typeof args.workflowId === "string" ? args.workflowId : undefined,
          });
          return ok({
            content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
            isError: !res.passed,
          });
        }

        if (name === "relay_record_review_note") {
          const workflowId = String(args.workflowId ?? "");
          const source = redactSecrets(String(args.source ?? "mcp_external")).slice(0, 60);
          const summary = redactSecrets(String(args.summary ?? "")).slice(0, 1200);
          if (!workflowId || !summary) {
            return fail(-32602, "workflowId and summary are required.");
          }
          const store = getStore();
          if (!store.getWorkflow(workflowId)) {
            store.saveWorkflow({
              id: workflowId,
              title: `External note (${source})`,
              inputJson: "{}",
              graphJson: "{}",
              status: "review_note_recorded",
              activeNodeId: "reviewer",
              approvedFailover: false,
              pendingSideEffect: false,
            });
          }
          store.appendEvent({
            workflowId,
            level: "info",
            source: "workflow",
            code: "mcp_review_note",
            message: `[MCP_REVIEW_ONLY · ${source}] ${summary} (not counted as test execution)`,
          });
          return ok({
            content: [
              {
                type: "text",
                text: JSON.stringify({ recorded: true, workflowId, countedAsExecution: false }),
              },
            ],
          });
        }

        return fail(-32601, `Unknown MCP tool: ${name}`);
      }

      return fail(-32601, `Method not found: ${req.method}`);
    } catch (err) {
      return fail(-32000, err instanceof Error ? err.message : String(err));
    }
  };

  const close = () => {
    if (ownsStore && storeInstance) {
      try {
        storeInstance.close();
      } catch {
        // Ignore close errors.
      }
      storeInstance = null;
    }
  };

  return { handleRequest, close, mode };
}

export function parseMcpCliArgs(argv: readonly string[]): { mode: McpServerMode; dbPath?: string } {
  let mode: McpServerMode = "ide";
  let dbPath: string | undefined;
  for (const arg of argv) {
    if (arg === "--mode=reviewer") mode = "reviewer";
    else if (arg === "--mode=ide-scoped") mode = "ide-scoped";
    else if (arg === "--mode=ide") mode = "ide";
    else if (arg.startsWith("--db=") && arg.length > 5) {
      dbPath = arg.slice(5).trim();
    }
  }
  return { mode, dbPath };
}

export function startMcpStdioServer(): void {
  const parsed = parseMcpCliArgs(process.argv.slice(2));
  const server = createMcpHandler({ mode: parsed.mode, dbPath: parsed.dbPath });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    void server.handleRequest(line).then((reply) => {
      if (reply) process.stdout.write(`${reply}\n`);
    });
  });
  const done = () => {
    server.close();
    rl.close();
    process.exit(0);
  };
  rl.on("close", done);
  process.on("SIGTERM", done);
  process.on("SIGINT", done);
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  const currentFile = path.resolve(fileURLToPath(import.meta.url));
  const invokedFile = path.resolve(process.argv[1]);
  // The installed worker is one file that contains this code too, so the name decides which of the two was started.
  return /^mcpServer\./i.test(path.basename(invokedFile)) && path.toNamespacedPath(currentFile) === path.toNamespacedPath(invokedFile);
}

if (isMainModule()) {
  startMcpStdioServer();
}
