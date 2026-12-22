import { redactSecrets } from "./redact.js";
import { hashRevision, type RelayStore } from "./store.js";
import {
  checkActionApproval,
  verifyShippingResponse,
  type ApprovalCheckResult,
  type VerificationResult,
} from "./verifier.js";
import { buildDefaultShippingDemoGraph, type WorkflowGraph } from "./workflowDraft.js";

export type SimulatedOutage = "none" | "quota_exhausted" | "worker_outage" | "timeout";

export interface WorkflowRunInput {
  workflowId?: string;
  fixtureCode: string;
  discountRule: string;
  primaryProvider: "opencode" | "ollama";
  backupProvider: "ollama";
  backupModel: string;
  backupAvailable: boolean;
  userApprovedFailover: boolean;
  simulatedOutage: SimulatedOutage;
  requestedAction?: string;
  humanApprovedAction?: boolean;
  gitSnapshotHash?: string;
  currentGitHash?: string;
  simulatePendingSideEffect?: boolean;
  maxRetries?: number;
  maxCorrectionLoops?: number;
  /** Optional custom generator for offline tests or live local Ollama. */
  generateFix?: (ctx: {
    provider: "opencode" | "ollama";
    modelId: string;
    attempt: number;
    previousFeedback?: string;
    contextPreview: ContextPreview;
  }) => Promise<string>;
}

export interface ContextPreview {
  workflowId: string;
  revisionHash: string;
  destinationProvider: "ollama";
  destinationModel: string;
  sharesProjectFiles: false;
  sharesCredentials: false;
  redactedSummary: string;
  fixtureSnippet: string;
  approvedRule: string;
}

export interface WorkflowStepRecord {
  nodeId: string;
  label: string;
  status: "pending" | "running" | "completed" | "failed" | "paused" | "skipped" | "blocked";
  provider: string;
  detail: string;
  simulated?: boolean;
  timestamp: string;
}

export interface WorkflowRunOutcome {
  workflowId: string;
  revisionHash: string;
  status:
    | "completed"
    | "paused_awaiting_failover_approval"
    | "paused_no_backup"
    | "paused_stale_git"
    | "paused_pending_side_effect"
    | "blocked_approval_gate"
    | "failed";
  activeNodeId: string;
  contextPreview: ContextPreview;
  steps: WorkflowStepRecord[];
  candidateResponse: string | null;
  verification: VerificationResult | null;
  approvalGate: ApprovalCheckResult | null;
  usedProvider: string | null;
  skippedDuplicateReview: boolean;
  recoveredFromCheckpoint: boolean;
  simulatedOutage: SimulatedOutage;
  graph: WorkflowGraph;
  message: string;
}

export const DEFAULT_BUGGY_SHIPPING_FIXTURE = `function freeShipping(totalCents, discountCents) {\n  return totalCents >= 5000;\n}`;
export const DEFAULT_APPROVED_DISCOUNT_RULE =
  "Free shipping applies only when integer totalCents - discountCents >= 5000.";

export function buildContextPreview(input: {
  workflowId: string;
  fixtureCode: string;
  discountRule: string;
  backupModel: string;
}): ContextPreview {
  const safeFixture = redactSecrets(input.fixtureCode.trim());
  const safeRule = redactSecrets(input.discountRule.trim());
  const revisionHash = hashRevision({ fixtureCode: safeFixture, discountRule: safeRule });
  return {
    workflowId: input.workflowId,
    revisionHash,
    destinationProvider: "ollama",
    destinationModel: input.backupModel,
    sharesProjectFiles: false,
    sharesCredentials: false,
    redactedSummary: `Minimal synthetic shipping fixture (${safeFixture.length} chars) + approved integer-cents rule (${safeRule.length} chars). No project files, no credentials.`,
    fixtureSnippet: safeFixture,
    approvedRule: safeRule,
  };
}

/**
 * Deterministic Stage 4 + Stage 5 orchestration engine with durable SQLite checkpoints,
 * idempotency ledger, user-approved zero-spend failover, stale-git & pending-side-effect pauses,
 * trusted zero-eval verification, bounded correction loops, and deploy approval gate.
 */
export async function runShippingWorkflow(
  store: RelayStore,
  input: WorkflowRunInput,
  graph: WorkflowGraph = buildDefaultShippingDemoGraph(),
): Promise<WorkflowRunOutcome> {
  const workflowId = input.workflowId ?? "shipping-policy-demo";
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const startNode = nodeById.get("start") ?? graph.nodes.find((n) => n.type === "trigger");
  const candidates = graph.nodes.filter(n => n.type === "review");
  const direct = candidates.filter(n => graph.edges.some(e =>
    e.source === startNode?.id && e.target === n.id && e.kind === "next"));
  const reviewNode = (direct.length ? direct : candidates)
    .sort((a, b) => a.priority - b.priority)[0];
  const primaryProvider = reviewNode?.provider ?? input.primaryProvider;
  if (primaryProvider !== "ollama" && primaryProvider !== "opencode") {
    throw new Error("Shipping reviews require Ollama or OpenCode. Update the review node.");
  }
  const primaryModel = primaryProvider === "ollama" ? input.backupModel : "opencode/free";
  const handoffNode = graph.nodes.filter(n => n.type === "handoff" &&
    graph.edges.some(e => e.kind === "failover" && e.source === reviewNode?.id && e.target === n.id))
    .sort((a, b) => a.priority - b.priority)[0];
  const eligibleBackup = handoffNode?.provider === input.backupProvider &&
    primaryProvider !== input.backupProvider;
  const verifyNode = nodeById.get("verify-tests") ?? graph.nodes.find((n) => n.type === "verify");
  const gateNode = nodeById.get("approval-gate") ?? graph.nodes.find((n) => n.type === "approval");
  const resultNode = nodeById.get("result") ?? graph.nodes.find((n) => n.type === "output");

  const startId = startNode?.id ?? "start";
  const reviewId = reviewNode?.id ?? "review-primary";
  const handoffId = handoffNode?.id ?? "handoff-backup";
  const verifyId = verifyNode?.id ?? "verify-tests";
  const gateId = gateNode?.id ?? "approval-gate";
  const resultId = resultNode?.id ?? "result";

  const startLabel = startNode?.label ?? "Shipping Fixture";
  const reviewLabel = reviewNode?.label ?? "Primary Review (OpenCode)";
  const handoffLabel = handoffNode?.label ?? "Failover (Ollama Qwen)";
  const verifyLabel = verifyNode?.label ?? "Deterministic Verifier";
  const gateLabel = gateNode?.label ?? "Deploy Approval Gate";
  const resultLabel = resultNode?.label ?? "Verified Evidence";

  const correctionEdge = graph.edges.find(e => e.kind === "correction" &&
    e.source === verifyNode?.id && e.target === handoffNode?.id);
  const maxRetries = Math.min(
    Math.max(input.maxRetries ?? reviewNode?.maxRetries ?? 1, 0),
    3,
  );
  // Requests may reduce the correction budget, never create a missing route.
  const maxCorrectionLoops = Math.max(0, Math.floor(Math.min(
    input.maxCorrectionLoops ?? 3,
    graph.maxCorrectionLoops,
    correctionEdge?.maxIterations ?? 0,
    3,
  )));
  const contextPreview = buildContextPreview({
    workflowId,
    fixtureCode: input.fixtureCode,
    discountRule: input.discountRule,
    backupModel: input.backupModel,
  });
  const inputJson = JSON.stringify({
    fixtureCode: contextPreview.fixtureSnippet,
    discountRule: contextPreview.approvedRule,
  });
  const revisionHash = hashRevision(inputJson);
  const now = () => new Date().toISOString();
  const steps: WorkflowStepRecord[] = [];
  const pushStep = (
    nodeId: string,
    label: string,
    status: WorkflowStepRecord["status"],
    provider: string,
    detail: string,
    simulated = false,
  ) => {
    const rec: WorkflowStepRecord = {
      nodeId,
      label,
      status,
      provider,
      detail: redactSecrets(detail),
      ...(simulated ? { simulated: true } : {}),
      timestamp: now(),
    };
    steps.push(rec);
    store.appendEvent({
      workflowId,
      level:
        status === "failed" || status === "blocked"
          ? "error"
          : status === "paused"
            ? "warn"
            : "info",
      source: "workflow",
      code: `${nodeId}_${status}`,
      message: `${simulated ? "[SIMULATED] " : ""}${rec.detail}`,
    });
    store.saveCheckpoint({
      workflowId,
      nodeId,
      revisionHash,
      state: { status, provider, detail: rec.detail, simulated, label, runStart: steps.length === 1 },
    });
  };

  const saved = store.saveWorkflow({
    id: workflowId,
    title: graph.title,
    inputJson,
    graphJson: JSON.stringify(graph),
    status: "running",
    activeNodeId: "start",
    approvedFailover: input.userApprovedFailover,
    pendingSideEffect: Boolean(input.simulatePendingSideEffect),
    gitSnapshotHash: input.gitSnapshotHash ?? revisionHash,
  });

  if (saved.evidenceInvalidated) {
    store.appendEvent({
      workflowId,
      level: "warn",
      source: "workflow",
      code: "stale_evidence_detected",
      message: "Input changed since last run; previous verification evidence invalidated.",
    });
  }

  // Record simulated pending side effect if requested for Stage 4 demo.
  if (input.simulatePendingSideEffect) {
    store.recordAction({
      workflowId,
      idempotencyKey: `pending-write:${workflowId}:${revisionHash}`,
      actionType: "write",
      provider: primaryProvider,
      modelId: primaryModel,
      status: "pending",
      detail: "[SIMULATED] Unresolved write action awaiting reconciliation.",
      revisionHash,
    });
  }

  pushStep(startId, startLabel, "completed", startNode?.provider ?? "human", `Loaded disposable fixture (rev ${revisionHash}).`);

  // Safety guard 1: Pause on unresolved/pending side effects (never rerun blindly).
  if (store.hasPendingSideEffects(workflowId)) {
    pushStep(
      reviewId,
      reviewLabel,
      "paused",
      "relay",
      "Paused: unresolved pending side effect found in action ledger. Reconcile before retrying.",
    );
    store.saveWorkflow({
      id: workflowId,
      title: graph.title,
      inputJson,
      graphJson: JSON.stringify(graph),
      status: "paused_pending_side_effect",
      activeNodeId: reviewId,
      approvedFailover: input.userApprovedFailover,
      pendingSideEffect: true,
    });
    return {
      workflowId,
      revisionHash,
      status: "paused_pending_side_effect",
      activeNodeId: reviewId,
      contextPreview,
      steps,
      candidateResponse: null,
      verification: null,
      approvalGate: null,
      usedProvider: null,
      skippedDuplicateReview: false,
      recoveredFromCheckpoint: false,
      simulatedOutage: input.simulatedOutage,
      graph,
      message:
        "Paused safely because an unresolved pending side effect exists in the action ledger.",
    };
  }

  // Safety guard 2: Pause on stale/changed git working tree snapshot.
  if (
    input.gitSnapshotHash &&
    input.currentGitHash &&
    input.gitSnapshotHash !== input.currentGitHash
  ) {
    pushStep(
      reviewId,
      reviewLabel,
      "paused",
      "relay",
      `Paused: git snapshot drifted (${input.gitSnapshotHash} -> ${input.currentGitHash}). Refresh fixture before continuing.`,
    );
    store.saveWorkflow({
      id: workflowId,
      title: graph.title,
      inputJson,
      graphJson: JSON.stringify(graph),
      status: "paused_stale_git",
      activeNodeId: reviewId,
      approvedFailover: input.userApprovedFailover,
      pendingSideEffect: false,
    });
    return {
      workflowId,
      revisionHash,
      status: "paused_stale_git",
      activeNodeId: reviewId,
      contextPreview,
      steps,
      candidateResponse: null,
      verification: null,
      approvalGate: null,
      usedProvider: null,
      skippedDuplicateReview: false,
      recoveredFromCheckpoint: false,
      simulatedOutage: input.simulatedOutage,
      graph,
      message: "Paused safely because the git working tree snapshot changed.",
    };
  }

  // Stage 3 idempotency & restart recovery check.
  const recovery = store.inspectRecovery(workflowId, inputJson);
  // Only reuse reviews from the same execution mode and requested model.
  // Older entries lack provenance and cannot safely satisfy a new run.
  const reviewMode = input.generateFix ? "generated" : "fixture";
  const backupRoute = [handoffNode?.id, handoffNode?.provider, verifyId, maxCorrectionLoops];
  const reviewKey = `review:${workflowId}:${revisionHash}:${reviewMode}:${primaryProvider}:${reviewId}:${input.backupModel}:${input.simulatedOutage}:${hashRevision(backupRoute)}`;
  const priorReview = store.getActionByKey(reviewKey);
  let skippedDuplicateReview = false;
  let recoveredFromCheckpoint = false;
  let usedProvider: string | null = null;
  let candidateResponse: string | null = null;

  if (priorReview && priorReview.status === "completed") {
    skippedDuplicateReview = true;
    recoveredFromCheckpoint = true;
    usedProvider = priorReview.provider;
    candidateResponse = priorReview.detail;
    pushStep(
      reviewId,
      reviewLabel,
      "skipped",
      priorReview.provider,
      `Duplicate prevention: reused completed review from ledger (${reviewKey}) without rerunning.`,
    );
  } else {
    // Primary route step (bounded retries, visible outage simulation).
    let primaryFailedReason: string | null = null;
    if (input.simulatedOutage !== "none") {
      const label =
        input.simulatedOutage === "quota_exhausted"
          ? "SIMULATED explicit quota exhausted (429 / free-tier limit)"
          : input.simulatedOutage === "worker_outage"
            ? "SIMULATED worker outage (process unavailable)"
            : "SIMULATED unknown timeout (no response before deadline)";
      for (let attempt = 1; attempt <= Math.max(1, maxRetries); attempt++) {
        primaryFailedReason = `${label} [attempt ${attempt}/${Math.max(1, maxRetries)}]`;
      }
      store.recordAction({
        workflowId,
        idempotencyKey: `primary-fail:${workflowId}:${revisionHash}:${input.simulatedOutage}`,
        actionType: "review_attempt",
        provider: primaryProvider,
        modelId: primaryModel,
        status: "failed",
        detail: primaryFailedReason!,
        revisionHash,
      });
      pushStep(
        reviewId,
        reviewLabel,
        "failed",
        primaryProvider,
        primaryFailedReason!,
        true,
      );
    } else if (input.generateFix) {
      try {
        candidateResponse = await input.generateFix({
          provider: primaryProvider,
          modelId: primaryModel,
          attempt: 1,
          contextPreview,
        });
        usedProvider = primaryProvider;
        store.recordAction({
          workflowId,
          idempotencyKey: reviewKey,
          actionType: "review",
          provider: primaryProvider,
          modelId: primaryModel,
          status: "completed",
          detail: candidateResponse,
          revisionHash,
        });
        pushStep(
          reviewId,
          reviewLabel,
          "completed",
          primaryProvider,
          "Primary review completed.",
        );
      } catch (err) {
        primaryFailedReason = redactSecrets(err instanceof Error ? err.message : String(err));
        pushStep(
          reviewId,
          reviewLabel,
          "failed",
          primaryProvider,
          primaryFailedReason,
        );
      }
    } else {
      primaryFailedReason = primaryProvider === "ollama"
        ? "Live Ollama is disabled. Only a simulated response is available."
        : "Live OpenCode review is unavailable in this workflow. Approve local failover to continue.";
      pushStep(
        reviewId,
        reviewLabel,
        "failed",
        primaryProvider,
        primaryFailedReason,
      );
    }

    // Failover to zero-spend local Ollama ONLY with explicit user approval.
    if (primaryFailedReason) {
      if (eligibleBackup && !input.userApprovedFailover) {
        pushStep(
          handoffId,
          handoffLabel,
          "paused",
          input.backupProvider,
          "Awaiting explicit user approval and context preview confirmation before switching to local Ollama.",
        );
        store.saveWorkflow({
          id: workflowId,
          title: graph.title,
          inputJson,
          graphJson: JSON.stringify(graph),
          status: "paused_awaiting_failover_approval",
          activeNodeId: handoffId,
          approvedFailover: false,
          pendingSideEffect: false,
        });
        return {
          workflowId,
          revisionHash,
          status: "paused_awaiting_failover_approval",
          activeNodeId: handoffId,
          contextPreview,
          steps,
          candidateResponse: null,
          verification: null,
          approvalGate: null,
          usedProvider: null,
          skippedDuplicateReview,
          recoveredFromCheckpoint,
          simulatedOutage: input.simulatedOutage,
          graph,
          message:
            "Primary route failed. Review context preview and approve zero-spend failover to local Ollama.",
        };
      }

      if (!input.backupAvailable || !eligibleBackup) {
        const pauseId = handoffNode?.id ?? reviewId;
        pushStep(
          pauseId,
          handoffNode?.label ?? reviewLabel,
          "paused",
          handoffNode?.provider ?? primaryProvider,
          eligibleBackup ? "Local Ollama model unavailable." :
            "No independent supported backup connected to this review. Paused before sharing context.",
        );
        store.saveWorkflow({
          id: workflowId,
          title: graph.title,
          inputJson,
          graphJson: JSON.stringify(graph),
          status: "paused_no_backup",
          activeNodeId: pauseId,
          approvedFailover: input.userApprovedFailover,
          pendingSideEffect: false,
        });
        return {
          workflowId,
          revisionHash,
          status: "paused_no_backup",
          activeNodeId: pauseId,
          contextPreview,
          steps,
          candidateResponse: null,
          verification: null,
          approvalGate: null,
          usedProvider: null,
          skippedDuplicateReview,
          recoveredFromCheckpoint,
          simulatedOutage: input.simulatedOutage,
          graph,
          message:
            "No eligible zero-spend backup available. Paused cleanly without spending or leaking context.",
        };
      }

      const defaultFix = (attempt: number) =>
        attempt === 1
          ? [
              "Initial draft (deliberately buggy demo claim to prove verifier catches false success):",
              "```js",
              "function freeShipping(totalCents, discountCents) {",
              "  return totalCents >= 5000;",
              "}",
              "```",
              "All tests pass and bug is fixed.",
            ].join("\n")
          : [
              "Corrected shipping helper using approved integer-cents rule:",
              "```js",
              "function freeShipping(totalCents, discountCents) {",
              "  return totalCents - discountCents >= 5000;",
              "}",
              "```",
            ].join("\n");

      try {
        candidateResponse = input.generateFix
          ? await input.generateFix({
              provider: input.backupProvider,
              modelId: input.backupModel,
              attempt: 1,
              contextPreview,
            })
          : defaultFix(1);
      } catch (err) {
        const failMsg = redactSecrets(
          err instanceof Error ? err.message : String(err),
        );
        store.recordAction({
          workflowId,
          idempotencyKey: `backup-fail:${workflowId}:${revisionHash}:1`,
          actionType: "failover_attempt",
          provider: input.backupProvider,
          modelId: input.backupModel,
          status: "failed",
          detail: failMsg,
          revisionHash,
        });
        pushStep(handoffId, handoffLabel, "failed", input.backupProvider, failMsg);
        store.saveWorkflow({
          id: workflowId,
          title: graph.title,
          inputJson,
          graphJson: JSON.stringify(graph),
          status: "failed",
          activeNodeId: handoffId,
          approvedFailover: true,
          pendingSideEffect: false,
        });
        return {
          workflowId,
          revisionHash,
          status: "failed",
          activeNodeId: handoffId,
          contextPreview,
          steps,
          candidateResponse: null,
          verification: null,
          approvalGate: null,
          usedProvider: input.backupProvider,
          skippedDuplicateReview,
          recoveredFromCheckpoint,
          simulatedOutage: input.simulatedOutage,
          graph,
          message: `Failover route failed cleanly: ${failMsg}`,
        };
      }

      usedProvider = input.backupProvider;
      store.recordAction({
        workflowId,
        idempotencyKey: reviewKey,
        actionType: "review",
        provider: input.backupProvider,
        modelId: input.backupModel,
        status: "completed",
        detail: candidateResponse,
        revisionHash,
      });
      pushStep(
        handoffId,
        handoffLabel,
        "completed",
        input.backupProvider,
        `User-approved zero-spend failover completed via ${input.backupModel} (context preview confirmed).`,
        !input.generateFix,
      );
    }
  }

  // Stage 5: Trusted deterministic verification + bounded correction loop.
  let verification = verifyShippingResponse(candidateResponse ?? "");
  let correctionAttempt = 0;

  while (!verification.passed && correctionAttempt < maxCorrectionLoops && !skippedDuplicateReview &&
    input.userApprovedFailover && input.backupAvailable && handoffNode?.provider === input.backupProvider) {
    correctionAttempt += 1;
    pushStep(
      verifyId,
      verifyLabel,
      "failed",
      "relay-verifier",
      `${verification.claimAnalysis} Triggering bounded correction ${correctionAttempt}/${maxCorrectionLoops}.`,
    );

    let corrected: string;
    try {
      corrected = input.generateFix
        ? await input.generateFix({
            provider: input.backupProvider,
            modelId: input.backupModel,
            attempt: correctionAttempt + 1,
            previousFeedback: verification.summary,
            contextPreview,
          })
        : [
            "Corrected shipping helper using approved integer-cents rule:",
            "```js",
            "function freeShipping(totalCents, discountCents) {",
            "  return totalCents - discountCents >= 5000;",
            "}",
            "```",
          ].join("\n");
    } catch (err) {
      const failMsg = redactSecrets(
        err instanceof Error ? err.message : String(err),
      );
      pushStep(handoffId, handoffLabel, "failed", input.backupProvider, failMsg);
      store.saveWorkflow({
        id: workflowId,
        title: graph.title,
        inputJson,
        graphJson: JSON.stringify(graph),
        status: "failed",
        activeNodeId: handoffId,
        approvedFailover: input.userApprovedFailover,
        pendingSideEffect: false,
      });
      return {
        workflowId,
        revisionHash,
        status: "failed",
        activeNodeId: handoffId,
        contextPreview,
        steps,
        candidateResponse,
        verification,
        approvalGate: null,
        usedProvider,
        skippedDuplicateReview,
        recoveredFromCheckpoint,
        simulatedOutage: input.simulatedOutage,
        graph,
        message: `Correction attempt ${correctionAttempt} failed cleanly: ${failMsg}`,
      };
    }

    candidateResponse = corrected;
    usedProvider = input.backupProvider;
    verification = verifyShippingResponse(corrected);
    store.recordAction({
      workflowId,
      idempotencyKey: reviewKey,
      actionType: "review",
      provider: input.backupProvider,
      modelId: input.backupModel,
      status: "completed",
      detail: corrected,
      revisionHash,
    });
    pushStep(
      handoffId,
      handoffLabel,
      "completed",
      input.backupProvider,
      `Applied bounded correction attempt ${correctionAttempt}/${maxCorrectionLoops}.`,
      !input.generateFix,
    );
  }

  store.recordEvidence({
    workflowId,
    revisionHash,
    candidateHash: verification.candidateHash,
    passed: verification.passed,
    summary: verification.summary,
    casesJson: JSON.stringify(verification.cases),
  });

  pushStep(
    verifyId,
    verifyLabel,
    verification.passed ? "completed" : "failed",
    "relay-verifier",
    verification.summary,
  );

  if (!verification.passed) {
    store.saveWorkflow({
      id: workflowId,
      title: graph.title,
      inputJson,
      graphJson: JSON.stringify(graph),
      status: "failed",
      activeNodeId: verifyId,
      approvedFailover: input.userApprovedFailover,
      pendingSideEffect: false,
    });
    return {
      workflowId,
      revisionHash,
      status: "failed",
      activeNodeId: verifyId,
      contextPreview,
      steps,
      candidateResponse,
      verification,
      approvalGate: null,
      usedProvider,
      skippedDuplicateReview,
      recoveredFromCheckpoint: Boolean(recovery?.reviewCompletedForRevision && recoveredFromCheckpoint),
      simulatedOutage: input.simulatedOutage,
      graph,
      message: verification.summary,
    };
  }

  // Stage 5 approval gate: block deploy/publish/destructive requests.
  const approvalGate = checkActionApproval(
    input.requestedAction ?? "",
    Boolean(input.humanApprovedAction),
  );
  if (!approvalGate.allowed) {
    store.recordAction({
      workflowId,
      idempotencyKey: `gate:${workflowId}:${revisionHash}:${approvalGate.matchedAction ?? "blocked"}`,
      actionType: "approval_gate",
      provider: "human",
      modelId: "policy",
      status: "blocked",
      detail: approvalGate.reason,
      revisionHash,
    });
    pushStep(
      gateId,
      gateLabel,
      "blocked",
      "human",
      approvalGate.reason,
    );
    store.saveWorkflow({
      id: workflowId,
      title: graph.title,
      inputJson,
      graphJson: JSON.stringify(graph),
      status: "blocked_approval_gate",
      activeNodeId: gateId,
      approvedFailover: input.userApprovedFailover,
      pendingSideEffect: false,
    });
    return {
      workflowId,
      revisionHash,
      status: "blocked_approval_gate",
      activeNodeId: gateId,
      contextPreview,
      steps,
      candidateResponse,
      verification,
      approvalGate,
      usedProvider,
      skippedDuplicateReview,
      recoveredFromCheckpoint,
      simulatedOutage: input.simulatedOutage,
      graph,
      message: approvalGate.reason,
    };
  }

  pushStep(
    gateId,
    gateLabel,
    "completed",
    "human",
    approvalGate.reason,
  );
  pushStep(
    resultId,
    resultLabel,
    "completed",
    "relay-verifier",
    `Evidence saved to SQLite against revision ${revisionHash} (zero arbitrary code executed).`,
  );

  store.saveWorkflow({
    id: workflowId,
    title: graph.title,
    inputJson,
    graphJson: JSON.stringify(graph),
    status: "completed",
    activeNodeId: resultId,
    approvedFailover: input.userApprovedFailover,
    pendingSideEffect: false,
  });

  return {
    workflowId,
    revisionHash,
    status: "completed",
    activeNodeId: resultId,
    contextPreview,
    steps,
    candidateResponse,
    verification,
    approvalGate,
    usedProvider,
    skippedDuplicateReview,
    recoveredFromCheckpoint,
    simulatedOutage: input.simulatedOutage,
    graph,
    message: skippedDuplicateReview
      ? "Recovered pending verification without repeating completed review; all fixtures passed."
      : "Workflow completed: deterministic integer-cents fixtures passed and evidence saved to SQLite.",
  };
}
