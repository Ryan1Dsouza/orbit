import { redactSecrets } from "./redact.js";
import { hashRevision, type RelayStore } from "./store.js";
import {
  checkActionApproval,
  ROADMAP_SHIPPING_CASES,
  verifyShippingResponse,
  type ApprovalCheckResult,
  type VerificationResult,
} from "./verifier.js";

export type ConnectorId =
  | "ollama-local"
  | "opencode-free"
  | "claude-desktop-free"
  | "claude-code-cli"
  | "antigravity-ide"
  | "codex-cli";

export type ExecutionMode = "automated_local" | "automated_cli_gated" | "manual_assisted";

export interface ConnectorDescriptor {
  id: ConnectorId;
  label: string;
  separateFrom?: string;
  mode: ExecutionMode;
  approvalRequired: boolean;
  liveDelegationEnabled: boolean;
  supportedInterface: string;
  description: string;
}

export const RELAY_CONNECTORS: readonly ConnectorDescriptor[] = [
  {
    id: "ollama-local",
    label: "Ollama (qwen3.5:4b)",
    mode: "automated_local",
    approvalRequired: false,
    liveDelegationEnabled: true,
    supportedInterface: "Loopback HTTP (127.0.0.1:11434/api/chat)",
    description:
      "Automated local loopback streaming chat with zero external spend and session persistence.",
  },
  {
    id: "opencode-free",
    label: "OpenCode CLI (free-only)",
    mode: "automated_cli_gated",
    approvalRequired: true,
    liveDelegationEnabled: false,
    supportedInterface: "Direct CLI binary (fixed argv, isolated dir, denied tools)",
    description:
      "Automated explicitly-free CLI adapter; live retries paused after prior free-tier quota/timeout.",
  },
  {
    id: "claude-desktop-free",
    label: "Claude Desktop Free",
    separateFrom: "claude-code-cli",
    mode: "manual_assisted",
    approvalRequired: true,
    liveDelegationEnabled: false,
    supportedInterface: "Manual copy/paste handoff + optional MCP manifest preview",
    description:
      "Separate desktop app (no live delegation or UI automation). Export a redacted brief, run manually in Claude Desktop, and paste the reply back for deterministic verification.",
  },
  {
    id: "claude-code-cli",
    label: "Claude Code CLI (optional)",
    separateFrom: "claude-desktop-free",
    mode: "manual_assisted",
    approvalRequired: true,
    liveDelegationEnabled: false,
    supportedInterface: "Manual task-brief export (approval-gated)",
    description:
      "Separate optional CLI tool (distinct from Claude Desktop Free). Not auto-invoked; task export only.",
  },
  {
    id: "antigravity-ide",
    label: "Antigravity IDE",
    separateFrom: "agy CLI",
    mode: "manual_assisted",
    approvalRequired: true,
    liveDelegationEnabled: false,
    supportedInterface: "Manual IDE handoff brief (distinct from agy CLI)",
    description:
      "Separate IDE application (no UI automation or automatic delegation). Export a scoped task brief and paste the returned patch for trusted verification.",
  },
  {
    id: "codex-cli",
    label: "Codex CLI",
    mode: "manual_assisted",
    approvalRequired: true,
    liveDelegationEnabled: false,
    supportedInterface: "Manual read-only task contract export (zero credential reads)",
    description:
      "No verified zero-spend automated route configured. Exports a redacted synthetic brief and acceptance criteria with explicit approval gate.",
  },
];

export interface SharedContextEnvelope {
  id: string;
  workflowId: string;
  revisionHash: string;
  targetConnector: ConnectorId;
  executionMode: ExecutionMode;
  approvalRequired: boolean;
  sharesProjectFiles: false;
  sharesCredentials: false;
  fixtureCode: string;
  approvedRule: string;
  priorSummary: string;
  acceptanceCases: readonly string[];
  handoffBriefMarkdown: string;
  mcpManifestPreview?: {
    protocolVersion: string;
    serverName: string;
    registeredGlobally: false;
    note: string;
    tools: Array<{ name: string; description: string; readOnly: true }>;
  };
  createdAt: string;
}

export function buildSharedContextEnvelope(input: {
  workflowId?: string;
  targetConnector: ConnectorId;
  fixtureCode: string;
  approvedRule: string;
  priorSummary?: string;
  requestedAction?: string;
  humanApproved?: boolean;
}): {
  envelope: SharedContextEnvelope | null;
  approvalGate: ApprovalCheckResult;
  connector: ConnectorDescriptor;
} {
  const connector = RELAY_CONNECTORS.find((c) => c.id === input.targetConnector);
  if (!connector) {
    throw new Error(`Unknown connector id: ${input.targetConnector}`);
  }

  const approvalGate = checkActionApproval(
    input.requestedAction ?? "",
    Boolean(input.humanApproved),
  );
  if (!approvalGate.allowed) {
    return { envelope: null, approvalGate, connector };
  }

  const workflowId = input.workflowId ?? "shipping-policy-demo";
  const safeFixture = redactSecrets(input.fixtureCode.trim());
  const safeRule = redactSecrets(input.approvedRule.trim());
  const safePrior = redactSecrets((input.priorSummary ?? "None yet.").trim());
  const revisionHash = hashRevision({ fixture: safeFixture, rule: safeRule });
  const acceptanceCases = ROADMAP_SHIPPING_CASES.map((c) => c.label);

  const handoffBriefMarkdown = [
    `# Relay Assisted Handoff (${connector.label})`,
    `- **Workflow:** \`${workflowId}\` (rev \`${revisionHash}\`)`,
    `- **Mode:** \`${connector.mode}\` (manual paste back into Relay — zero automated delegation)`,
    `- **Scope:** Disposable synthetic fixture only. No repository files or credentials included.`,
    "",
    "## Current Fixture",
    "```js",
    safeFixture,
    "```",
    "",
    "## Approved Rule (Integer Cents)",
    safeRule,
    "",
    "## Prior Context Summary",
    safePrior,
    "",
    "## Acceptance Cases (Verified Independently by Relay)",
    ...acceptanceCases.map((c) => `- ${c}`),
    "",
    "Return ONLY the corrected `function freeShipping(totalCents, discountCents)` in a fenced ```js block.",
  ].join("\n");

  const mcpManifestPreview =
    connector.id === "claude-desktop-free"
      ? {
          protocolVersion: "2024-11-05",
          serverName: "relay-shipping-sandbox-preview",
          registeredGlobally: false as const,
          note: "Read-only MCP preview for optional later Claude Desktop setup. Relay does NOT modify global Claude Desktop configuration.",
          tools: [
            {
              name: "relay_get_shipping_fixture",
              description: "Returns the disposable synthetic shipping fixture and approved integer-cents rule.",
              readOnly: true as const,
            },
            {
              name: "relay_verify_shipping_fix",
              description: "Evaluates a pure candidate freeShipping function against the 5 ROADMAP cases without eval.",
              readOnly: true as const,
            },
          ],
        }
      : undefined;

  return {
    connector,
    approvalGate,
    envelope: {
      id: `hoff-${revisionHash}-${connector.id}`,
      workflowId,
      revisionHash,
      targetConnector: connector.id,
      executionMode: connector.mode,
      approvalRequired: connector.approvalRequired,
      sharesProjectFiles: false,
      sharesCredentials: false,
      fixtureCode: safeFixture,
      approvedRule: safeRule,
      priorSummary: safePrior,
      acceptanceCases,
      handoffBriefMarkdown,
      mcpManifestPreview,
      createdAt: new Date().toISOString(),
    },
  };
}

export interface AssistedIngestionResult {
  connector: ConnectorDescriptor;
  executionMode: "manual_assisted";
  verification: VerificationResult;
  approvalGate: ApprovalCheckResult;
  recordedActionKey: string;
}

/**
 * Ingests a response manually pasted by the user from Claude Desktop Free, Antigravity IDE,
 * Claude Code CLI, or Codex CLI into the shared SQLite workflow ledger and verifies it
 * independently using the trusted zero-eval Stage 5 verifier.
 */
export function ingestAssistedResponse(
  store: RelayStore,
  input: {
    workflowId?: string;
    connectorId: ConnectorId;
    revisionHash: string;
    pastedResponse: string;
    requestedAction?: string;
    humanApprovedAction?: boolean;
  },
): AssistedIngestionResult {
  const connector = RELAY_CONNECTORS.find((c) => c.id === input.connectorId);
  if (!connector) {
    throw new Error(`Unknown connector id: ${input.connectorId}`);
  }
  const workflowId = input.workflowId ?? "shipping-policy-demo";
  const safeResponse = redactSecrets(input.pastedResponse);
  // Ensure parent workflow row exists so ingesting a manual reply works even on a fresh SQLite DB.
  if (!store.getWorkflow(workflowId)) {
    store.saveWorkflow({
      id: workflowId,
      title: "Assisted handoff workflow",
      inputJson: JSON.stringify({ revisionHash: input.revisionHash }),
      graphJson: "{}",
      status: "ready",
      activeNodeId: null,
      approvedFailover: false,
      pendingSideEffect: false,
    });
  }
  const approvalGate = checkActionApproval(
    input.requestedAction ?? "",
    Boolean(input.humanApprovedAction),
  );
  const verification = verifyShippingResponse(safeResponse);

  const recordedActionKey = `assisted:${workflowId}:${input.revisionHash}:${connector.id}:${verification.candidateHash}`;
  store.recordAction({
    workflowId,
    idempotencyKey: recordedActionKey,
    actionType: "assisted_handoff_response",
    provider: connector.id,
    modelId: "manual_assisted",
    status: !approvalGate.allowed
      ? "blocked"
      : verification.passed
        ? "completed"
        : "failed",
    detail: `[MANUAL_ASSISTED] ${approvalGate.allowed ? verification.summary : approvalGate.reason}`,
    revisionHash: input.revisionHash,
  });

  store.recordEvidence({
    workflowId,
    revisionHash: input.revisionHash,
    candidateHash: verification.candidateHash,
    passed: verification.passed && approvalGate.allowed,
    summary: `[MANUAL_ASSISTED:${connector.id}] ${verification.summary}`,
    casesJson: JSON.stringify(verification.cases),
  });

  store.appendEvent({
    workflowId,
    level: verification.passed && approvalGate.allowed ? "info" : "warn",
    source: "workflow",
    code: "assisted_response_verified",
    message: `[MANUAL_ASSISTED] Ingested ${connector.label} response: ${verification.summary}`,
  });

  return {
    connector,
    executionMode: "manual_assisted",
    verification,
    approvalGate,
    recordedActionKey,
  };
}
