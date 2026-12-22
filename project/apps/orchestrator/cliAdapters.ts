import { discoverAgents, resolveOfficialCliLaunch } from "./discovery.js";
import type { OpenCodeRuntimeStatus } from "./opencode.js";

export type CliAdapterId = "ollama" | "opencode" | "codex" | "claude-code";

export interface CliAdapterDescriptor {
  id: CliAdapterId;
  label: string;
  installed: boolean;
  executablePath: string | null;
  resolvedCommand?: string | null;
  resolutionKind?: string;
  supportedModels: string[];
  rolesSupported: Array<"manager" | "builder" | "reviewer">;
  /** Clean separation between structured autonomous execution and interactive PTY. */
  structuredProtocol: {
    supported: boolean;
    commandPreview: string;
    parseMode: "ndjson_http" | "jsonl_cli" | "stream_json_cli" | "unavailable";
    eligibleForAutoRun: boolean;
  };
  interactivePty: {
    supported: boolean;
    allowedInRelay: boolean;
    argvTemplate: string[];
    gateReason: string | null;
  };
  costPolicy: "zero_cost_local" | "unverified_pricing" | "gated_no_spend";
  cooldownUntilMs: number | null;
  status: "ready" | "unverified" | "cooldown" | "blocked" | "missing";
  reason: string;
  setupInstructions: string;
}

const SAFE_MODEL_RE = /^[a-zA-Z0-9._:/-]+$/;

/** Builds fixed argv for supported CLI adapters — NEVER uses shell interpolation. */
export function buildStructuredCliArgv(
  adapterId: CliAdapterId,
  options: { modelId: string; prompt?: string; majorVersion?: number },
): { ok: true; argv: string[]; mode: "ndjson_http" | "jsonl_cli" | "stream_json_cli" } | { ok: false; reason: string } {
  if (!SAFE_MODEL_RE.test(options.modelId)) {
    return { ok: false, reason: `Unsafe model identifier "${options.modelId}".` };
  }
  if (adapterId === "ollama") {
    return { ok: true, argv: ["run", options.modelId], mode: "ndjson_http" };
  }
  if (adapterId === "opencode") {
    const argv =
      (options.majorVersion ?? 2) >= 2
        ? ["run", "--standalone", "--format", "json", "--model", options.modelId]
        : ["run", "--format", "json", "--model", options.modelId];
    return { ok: true, argv, mode: "jsonl_cli" };
  }
  if (adapterId === "codex") {
    return {
      ok: true,
      // "codex-exec" is Relay's name for "the model set in Codex itself". Relay also uses folders without Git for its tests.
      argv: ["exec", "--json", "--sandbox", "read-only", "--skip-git-repo-check", ...(options.modelId === "codex-exec" ? [] : ["--model", options.modelId])],
      mode: "jsonl_cli",
    };
  }
  return {
    ok: true,
    // Claude Code refuses stream-json in print mode without --verbose.
    argv: ["-p", "--verbose", "--output-format", "stream-json", "--permission-mode", "plan", "--model", options.modelId],
    mode: "stream_json_cli",
  };
}

/**
 * Unified honest catalog separating structured autonomous protocols from interactive PTY sessions.
 * Never extracts third-party credentials, never bypasses permissions, never retries cooldowns.
 */
export function buildCliAdapterCatalog(options: {
  ollamaReady: boolean;
  ollamaModels: string[];
  opencodeRuntime?: OpenCodeRuntimeStatus;
  opencodeFreeModels?: string[];
  nowMs?: number;
}): CliAdapterDescriptor[] {
  const nowMs = options.nowMs ?? Date.now();
  const discovery = discoverAgents();
  const byId = new Map(discovery.agents.map((a) => [a.id, a]));

  const ol = byId.get("ollama");
  const oc = byId.get("opencode");
  const ocLaunch = resolveOfficialCliLaunch("opencode", oc?.executablePath ?? null);
  const ocRt = options.opencodeRuntime;
  const cx = byId.get("codex");
  const cxLaunch = resolveOfficialCliLaunch("codex", cx?.executablePath ?? null);
  const cc = byId.get("claude-cli");
  const ccLaunch = resolveOfficialCliLaunch("claude-cli", cc?.executablePath ?? null);

  const ocInCooldown = Boolean(ocRt?.state === "cooldown" && (!ocRt.cooldownUntilMs || ocRt.cooldownUntilMs > nowMs));
  const ocStatus: CliAdapterDescriptor["status"] =
    oc?.cliStatus !== "detected"
      ? "missing"
      : ocInCooldown
        ? "cooldown"
        : ocRt?.state === "ready"
          ? "ready"
          : ocRt?.state === "blocked"
            ? "blocked"
            : "unverified";

  return [
    {
      id: "ollama",
      label: "Ollama (local loopback)",
      installed: Boolean(ol?.cliStatus === "detected" || options.ollamaReady),
      executablePath: ol?.executablePath ?? null,
      supportedModels: options.ollamaModels.length > 0 ? options.ollamaModels : ["qwen3.5:4b"],
      rolesSupported: ["manager", "builder", "reviewer"],
      structuredProtocol: {
        supported: true,
        commandPreview: "POST http://127.0.0.1:11434/api/chat (NDJSON streaming)",
        parseMode: "ndjson_http",
        eligibleForAutoRun: options.ollamaReady && options.ollamaModels.length > 0,
      },
      interactivePty: {
        supported: true,
        allowedInRelay: Boolean(ol?.cliStatus === "detected" || options.ollamaReady),
        argvTemplate: ["run", "<modelId>"],
        gateReason: options.ollamaReady ? null : "Start `ollama serve` on 127.0.0.1:11434 first.",
      },
      costPolicy: "zero_cost_local",
      cooldownUntilMs: null,
      status: options.ollamaReady ? "ready" : ol?.cliStatus === "detected" ? "unverified" : "missing",
      reason: options.ollamaReady
        ? "Loopback HTTP & interactive ConPTY both verified with zero external spend."
        : "Ollama loopback server not reachable at 127.0.0.1:11434.",
      setupInstructions: "Install Ollama and run `ollama serve` on 127.0.0.1:11434 with `qwen3.5:4b` pulled.",
    },
    {
      id: "opencode",
      label: "OpenCode CLI",
      installed: oc?.cliStatus === "detected",
      executablePath: oc?.executablePath ?? null,
      resolvedCommand: ocLaunch.command,
      resolutionKind: ocLaunch.resolutionKind,
      supportedModels: options.opencodeFreeModels ?? [],
      rolesSupported: ["manager", "builder", "reviewer"],
      structuredProtocol: {
        supported: true,
        commandPreview: "opencode run --standalone --format json --model <free-id> (strict deny-all)",
        parseMode: "jsonl_cli",
        eligibleForAutoRun: ocStatus === "ready",
      },
      interactivePty: {
        supported: true,
        allowedInRelay: false,
        argvTemplate: ["opencode", "--model", "<free-id>"],
        gateReason:
          "Interactive PTY is gated because OpenCode currently requires strict deny-all config overrides and honors HTTP 429 cooldown.",
      },
      costPolicy: "unverified_pricing",
      cooldownUntilMs: ocRt?.cooldownUntilMs ?? null,
      status: ocStatus,
      reason:
        ocStatus === "missing"
          ? "OpenCode CLI not found on PATH."
          : ocStatus === "cooldown"
            ? `Rate/usage limit cooldown active (${ocRt?.lastError ?? "429"}). No retries performed.`
            : ocStatus === "ready"
              ? "Live verified with strict deny-all permissions."
              : ocStatus === "blocked"
                ? `Blocked: ${ocRt?.lastError ?? "permission or auth error"}.`
                : "Installed, not live-verified in this Relay session. v2 omits JSON pricing metadata.",
      setupInstructions:
        "Use only confirmed zero-cost `-free` model IDs via Relay's strict deny-all managed runner. Do not bypass cooldowns or permissions.",
    },
    {
      id: "codex",
      label: "Codex CLI (`codex exec`)",
      installed: cx?.cliStatus === "detected",
      executablePath: cx?.executablePath ?? null,
      resolvedCommand: cxLaunch.command,
      resolutionKind: cxLaunch.resolutionKind,
      supportedModels: ["codex-exec"],
      rolesSupported: ["builder", "reviewer"],
      structuredProtocol: {
        supported: true,
        commandPreview: "codex exec --json --sandbox read-only (GATED)",
        parseMode: "jsonl_cli",
        eligibleForAutoRun: false,
      },
      interactivePty: {
        supported: true,
        allowedInRelay: false,
        argvTemplate: ["codex"],
        gateReason:
          "Zero-cost / non-subscription authorization is unverified. Relay never reads Codex credentials or consumes subscription quota.",
      },
      costPolicy: "gated_no_spend",
      cooldownUntilMs: null,
      status: cx?.cliStatus === "detected" ? "blocked" : "missing",
      reason:
        cx?.cliStatus === "detected"
          ? "CLI detected, gated pending explicit zero-cost / non-subscription authorization."
          : "Codex CLI is not installed on PATH.",
      setupInstructions:
        "Install Codex CLI manually if desired. Auto-dispatch remains disabled until zero-cost authorization is explicitly verified.",
    },
    {
      id: "claude-code",
      label: "Claude Code CLI (optional)",
      installed: cc?.cliStatus === "detected",
      executablePath: cc?.executablePath ?? null,
      resolvedCommand: ccLaunch.command,
      resolutionKind: ccLaunch.resolutionKind,
      supportedModels: [],
      rolesSupported: ["builder", "reviewer"],
      structuredProtocol: {
        supported: true,
        commandPreview: "claude -p --output-format stream-json (GATED)",
        parseMode: "stream_json_cli",
        eligibleForAutoRun: false,
      },
      interactivePty: {
        supported: true,
        allowedInRelay: false,
        argvTemplate: ["claude"],
        gateReason:
          "Billing/free-tier eligibility is unverified. Relay works without Claude Code (use Claude Desktop client-initiated MCP instead).",
      },
      costPolicy: "gated_no_spend",
      cooldownUntilMs: null,
      status: cc?.cliStatus === "detected" ? "blocked" : "missing",
      reason:
        cc?.cliStatus === "detected"
          ? "CLI detected, gated pending verified free-tier billing."
          : "Claude Code CLI is not installed on PATH (not required for Claude Desktop MCP).",
      setupInstructions:
        "Optional. For Claude Desktop (Free), copy the MCP snippet under Team -> Claude Desktop instead of installing Claude Code.",
    },
  ];
}
