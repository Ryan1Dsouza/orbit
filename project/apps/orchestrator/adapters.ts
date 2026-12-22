import { probeAntigravityAcp } from "./acpAdapter.js";
import { discoverAgents } from "./discovery.js";
import { getScopedKeyStatus } from "./envLoader.js";
import type { OpenCodeRuntimeStatus } from "./opencode.js";
import type { RelayStore } from "./store.js";

export type AdapterStatus =
  | "installed"
  | "detected"
  | "unverified"
  | "ready"
  | "running"
  | "cooldown"
  | "blocked"
  | "missing";

export interface TerminalAdapterReport {
  id:
    | "ollama"
    | "opencode"
    | "codex-cli"
    | "claude-code-cli"
    | "antigravity-acp"
    | "claude-desktop-mcp"
    | "groq"
    | "gemini";
  label: string;
  status: AdapterStatus;
  installed?: boolean;
  configured?: boolean;
  reachable?: boolean;
  listAccessOk?: boolean | null;
  generationVerified?: boolean;
  zeroCostVerified: boolean;
  executablePath: string | null;
  protocol: string;
  autonomousDispatch: boolean;
  lastCheckedAt?: string | null;
  lastLiveSuccessAt?: string | null;
  cooldownUntilMs?: number | null;
  cooldownScope?: string | null;
  reason: string;
  setupGuidance: string;
}

/**
 * Honest unified adapter matrix using live runtime status & freshness (no hardcoded historical 429s).
 * Zero credential extraction, zero subscription consumption, zero paid calls, zero global edits.
 */
export function buildAdapterMatrix(options: {
  ollamaReady: boolean;
  opencodeVersion?: string | null;
  opencodeFreeCount?: number;
  opencodeRuntime?: OpenCodeRuntimeStatus;
  groqListCheck?: { ok: boolean; status: number; modelCount: number; hasTargetModel: boolean; checkedAt: string; error?: string | null } | null;
  store?: RelayStore;
}): TerminalAdapterReport[] {
  const discovery = discoverAgents();
  const byAgent = new Map(discovery.agents.map((a) => [a.id, a]));
  const claudeDesktop = discovery.companionApps.find((c) => c.id === "claude-desktop");
  const acp = probeAntigravityAcp();
  const mcpStatus = options.store?.getMcpClientStatus();

  const oc = byAgent.get("opencode");
  const ocRt = options.opencodeRuntime;
  const codex = byAgent.get("codex");
  const claudeCli = byAgent.get("claude-cli");

  let ocStatus: AdapterStatus = "missing";
  let ocReason = "OpenCode CLI not found on PATH.";
  let ocAuto = false;
  if (oc?.cliStatus === "detected") {
    if (ocRt?.state === "ready") {
      ocStatus = "ready";
      ocAuto = true;
      ocReason = `Last live request succeeded (${options.opencodeFreeCount ?? ocRt.freeModelCount} listed -free model IDs; pricing metadata ${ocRt.pricingVerified ? "verified" : "unverified in v2"}).`;
    } else if (ocRt?.state === "cooldown") {
      const waitMin = ocRt.cooldownUntilMs
        ? Math.max(1, Math.ceil((ocRt.cooldownUntilMs - Date.now()) / 60_000))
        : null;
      ocStatus = "cooldown";
      ocReason = `Rate/usage limit cooldown${waitMin ? ` (~${waitMin} min left)` : ""}: ${ocRt.lastError ?? "free-limit"}.`;
    } else if (ocRt?.state === "blocked") {
      ocStatus = "blocked";
      ocReason = `Blocked: ${ocRt.lastError ?? "auth or policy error"}.`;
    } else {
      ocStatus = "unverified";
      ocReason = `Installed (${options.opencodeFreeCount ?? ocRt?.freeModelCount ?? 0} listed -free model IDs). Not yet live-verified in this Relay session; pricing metadata is ${ocRt?.pricingVerified ? "verified" : "unverified (v2 omits cost JSON)"}. Strict deny-all permissions remain active.`;
    }
  }

  const reports: TerminalAdapterReport[] = [
    {
      id: "ollama",
      label: "Ollama (qwen3.5:4b)",
      status: options.ollamaReady ? "ready" : byAgent.get("ollama")?.cliStatus === "detected" ? "installed" : "missing",
      installed: byAgent.get("ollama")?.cliStatus === "detected",
      configured: true,
      reachable: options.ollamaReady,
      generationVerified: options.ollamaReady,
      zeroCostVerified: true,
      executablePath: byAgent.get("ollama")?.executablePath ?? null,
      protocol: "Loopback HTTP (127.0.0.1:11434)",
      autonomousDispatch: options.ollamaReady,
      reason: options.ollamaReady
        ? "Verified live on loopback with zero external spend."
        : "Ollama installed or missing; loopback server not reachable at 127.0.0.1:11434.",
      setupGuidance: "Run `ollama serve` bound to 127.0.0.1:11434 with `qwen3.5:4b` installed.",
    },
    {
      id: "opencode",
      label: `OpenCode CLI${options.opencodeVersion ? ` (${options.opencodeVersion})` : ""}`,
      status: ocStatus,
      installed: oc?.cliStatus === "detected",
      configured: oc?.cliStatus === "detected",
      reachable: (options.opencodeFreeCount ?? ocRt?.freeModelCount ?? 0) > 0,
      generationVerified: ocRt?.state === "ready",
      zeroCostVerified: Boolean(ocRt?.pricingVerified),
      executablePath: oc?.executablePath ?? null,
      protocol: "Direct CLI binary (fixed argv, isolated dir, strict deny-all)",
      autonomousDispatch: ocAuto,
      lastCheckedAt: ocRt?.lastCheckedAt ?? null,
      lastLiveSuccessAt: ocRt?.lastLiveSuccessAt ?? null,
      cooldownUntilMs: ocRt?.cooldownUntilMs ?? null,
      cooldownScope: ocRt?.cooldownScope ?? null,
      reason: ocReason,
      setupGuidance: "Use Check availability after cooldown expires (no early inference, single nonce probe, no retries).",
    },
    {
      id: "groq",
      label: "Groq API (openai/gpt-oss-120b)",
      status: (() => {
        const gKey = getScopedKeyStatus("GROQ_API_KEY").configured;
        if (!gKey) return "missing";
        if (options.groqListCheck && !options.groqListCheck.ok) {
          return options.groqListCheck.status === 429 ? "cooldown" : "blocked";
        }
        return "unverified";
      })(),
      installed: true,
      configured: getScopedKeyStatus("GROQ_API_KEY").configured,
      reachable: options.groqListCheck ? options.groqListCheck.ok : undefined,
      listAccessOk: options.groqListCheck ? options.groqListCheck.ok : null,
      generationVerified: false,
      zeroCostVerified: false,
      executablePath: null,
      protocol: "HTTPS OpenAI-compatible (api.groq.com)",
      autonomousDispatch: getScopedKeyStatus("GROQ_API_KEY").configured,
      lastCheckedAt: options.groqListCheck?.checkedAt ?? null,
      reason: (() => {
        const gKey = getScopedKeyStatus("GROQ_API_KEY").configured;
        if (!gKey) return "GROQ_API_KEY not configured in backend environment / project .env.";
        if (!options.groqListCheck) return "API key configured (free-tier generation unverified; list check not run yet).";
        if (options.groqListCheck.ok) {
          return `Authenticated GET /models returned 200 (${options.groqListCheck.modelCount} model(s), gpt-oss-120b=${options.groqListCheck.hasTargetModel}). List access does NOT prove generation succeeds.`;
        }
        if (options.groqListCheck.status === 401) return "Groq HTTP 401: invalid or rejected API key.";
        if (options.groqListCheck.status === 403) return "Groq HTTP 403: access/network forbidden (check VPN/firewall/policy; distinct from 401 key error).";
        if (options.groqListCheck.status === 429) return "Groq HTTP 429: rate/quota limit reached.";
        return `Groq models check failed (HTTP ${options.groqListCheck.status}): ${options.groqListCheck.error ?? "error"}.`;
      })(),
      setupGuidance: "Use Check models to verify list access separately from generation; never silently switch to paid tiers.",
    },
    {
      id: "gemini",
      label: "Gemini API (gemini-3.5-flash-lite)",
      status: getScopedKeyStatus("GEMINI_API_KEY").configured ? "unverified" : "missing",
      installed: true,
      configured: getScopedKeyStatus("GEMINI_API_KEY").configured,
      generationVerified: false,
      zeroCostVerified: false,
      executablePath: null,
      protocol: "HTTPS Generative Language API",
      autonomousDispatch: getScopedKeyStatus("GEMINI_API_KEY").configured,
      reason: getScopedKeyStatus("GEMINI_API_KEY").configured
        ? "API key configured in backend (generation verified separately per run; free-tier quota applies)."
        : "GEMINI_API_KEY not configured in backend environment / project .env.",
      setupGuidance: "Backend loads GEMINI_API_KEY securely without exposing secrets to the UI.",
    },
    {
      id: "codex-cli",
      label: "Codex CLI (codex exec)",
      status: codex?.cliStatus === "detected" ? "blocked" : "missing",
      zeroCostVerified: false,
      executablePath: codex?.executablePath ?? null,
      protocol: "Structured CLI (`codex exec` non-interactive)",
      autonomousDispatch: false,
      reason:
        codex?.cliStatus === "detected"
          ? "CLI binary detected (`codex exec` supported), but auto-run is gated until explicit zero-cost / non-subscription authorization is confirmed."
          : "Codex CLI not found on PATH.",
      setupGuidance: "Relay never reads Codex credentials or consumes paid/subscription quota silently.",
    },
    {
      id: "claude-code-cli",
      label: "Claude Code CLI (optional)",
      status: claudeCli?.cliStatus === "detected" ? "unverified" : "missing",
      zeroCostVerified: false,
      executablePath: claudeCli?.executablePath ?? null,
      protocol: "CLI subprocess (not auto-invoked)",
      autonomousDispatch: false,
      reason:
        claudeCli?.cliStatus === "detected"
          ? "Installed, but billing/free-tier eligibility unverified."
          : "Not installed on PATH (not required for Claude Desktop MCP).",
      setupGuidance: "Optional. Relay works without Claude Code — use Claude Desktop client-initiated MCP instead.",
    },
    {
      id: "antigravity-acp",
      label: "Antigravity IDE (ACP)",
      status: acp.supportsAcp ? "ready" : acp.ideFound ? "detected" : "missing",
      zeroCostVerified: false,
      executablePath: acp.cliPath ?? acp.idePath,
      protocol: acp.supportsAcp ? "Official ACP server" : "Client-initiated local stdio MCP",
      autonomousDispatch: acp.supportsAcp,
      reason: acp.reason,
      setupGuidance: "Point Antigravity IDE's MCP client config to Relay's `apps/orchestrator/dist/mcpServer.js` (manual, no global edit).",
    },
    {
      id: "claude-desktop-mcp",
      label: "Claude Desktop (MCP Reviewer)",
      status: mcpStatus?.connectedRecently
        ? "running"
        : claudeDesktop?.installed
          ? "detected"
          : "missing",
      zeroCostVerified: true,
      executablePath: claudeDesktop?.path ?? null,
      protocol: "Client-initiated stdio MCP (2024-11-05)",
      autonomousDispatch: false,
      reason: mcpStatus?.connectedRecently
        ? `Client-reported MCP connected (unverified: ${mcpStatus.lastClientName ?? "unknown"}).`
        : claudeDesktop?.installed
          ? "Claude Desktop installed; waiting for manual MCP config pairing (never auto-edited)."
          : "Claude Desktop not detected.",
      setupGuidance: "Copy the MCP snippet from Team → Claude Desktop into Claude Desktop Developer Config and restart Claude Desktop.",
    },
  ];

  return reports;
}
