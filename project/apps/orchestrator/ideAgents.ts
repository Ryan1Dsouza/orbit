import fs from "node:fs";
import path from "node:path";
import { probeAntigravityAcp } from "./acpAdapter.js";
import { discoverAgents } from "./discovery.js";
import { getScopedKeyStatus } from "./envLoader.js";
import { detectIdes, type IdeId } from "./ideDetector.js";
import { MCP_PROTOCOL_VERSION, MCP_REVIEWER_TOOLS } from "./mcpServer.js";
import { defaultRelayDbPath, type RelayStore } from "./store.js";

export type AgentDispatchMode = "direct_automated" | "client_initiated_mcp" | "assisted_handoff" | "unavailable";

export interface IdeAgentModelOption {
  id: string;
  label: string;
  provider: string;
  modelId: string;
  dispatchMode: AgentDispatchMode;
  accountVerified: boolean;
  selectableForAutoRun: boolean;
  availabilityReason: string;
}

export interface IdeAgentProfile {
  ideId: IdeId;
  ideLabel: string;
  running: boolean;
  installed: boolean;
  detectionDoesNotEqualModelAccess: true;
  agents: IdeAgentModelOption[];
  setupNote: string;
}

export interface ClaudeDesktopConfigPreview {
  installKind: "msix" | "standard" | "not_found";
  configPath: string | null;
  configExists: boolean;
  configuredInFile: boolean;
  nodeExecutable: string;
  serverScript: string;
  dbPath: string;
  mergedConfigPreviewJson: string;
  backupAndRollbackSteps: string[];
}

export interface ClaudeDesktopMcpStatus {
  installed: boolean;
  configured: boolean;
  connected: boolean;
  reviewCompleted: boolean;
  genericMcpConnected: boolean;
  genericReviewCount: number;
  claudeReviewCount: number;
  appPath: string | null;
  requiresClaudeCode: false;
  dispatchKind: "client_initiated_mcp";
  globalConfigModified: false;
  protocolVersion: string;
  serverScript: string;
  connectedRecently: boolean;
  lastSeenAt: string | null;
  lastClientName: string | null;
  lastToolName: string | null;
  recentEventCount: number;
  tools: Array<{ name: string; description: string }>;
  configSnippetJson: string;
  configPreview: ClaudeDesktopConfigPreview;
  setupSteps: string[];
}

/**
 * Read-only detection of Windows Claude Desktop config (MSIX Store or standard AppData).
 * Builds a reversible, merge-safe config preview pointing strictly to least-privilege `--mode=reviewer`.
 * NEVER modifies global configs, never exposes unrelated servers' env secrets, never restarts apps.
 */
export function buildClaudeDesktopConfigPreview(options: {
  mcpServerScript: string;
  dbPath?: string;
  nodeExecutable?: string;
  env?: NodeJS.ProcessEnv;
}): ClaudeDesktopConfigPreview {
  const env = options.env ?? process.env;
  const nodeExe = path.resolve(options.nodeExecutable ?? process.execPath);
  const serverScript = path.resolve(options.mcpServerScript);
  const dbPath = path.resolve(options.dbPath ?? defaultRelayDbPath(env));

  let installKind: ClaudeDesktopConfigPreview["installKind"] = "not_found";
  let configPath: string | null = null;
  let configExists = false;

  if (process.platform === "win32") {
    let msixCandidate: string | null = null;
    const localAppData = env.LOCALAPPDATA;
    if (localAppData) {
      const pkgsDir = path.join(localAppData, "Packages");
      try {
        if (fs.existsSync(pkgsDir)) {
          const claudePkg = fs.readdirSync(pkgsDir).find((n) => /^Claude_/i.test(n));
          if (claudePkg) {
            const msixCfg = path.join(pkgsDir, claudePkg, "LocalCache", "Roaming", "Claude", "claude_desktop_config.json");
            if (fs.existsSync(msixCfg)) {
              installKind = "msix";
              configPath = msixCfg;
              configExists = true;
            } else {
              msixCandidate = msixCfg;
            }
          }
        }
      } catch {
        // Read-only probe failure ignored.
      }
    }
    if (!configPath && env.APPDATA) {
      const stdCfg = path.join(env.APPDATA, "Claude", "claude_desktop_config.json");
      if (fs.existsSync(stdCfg)) {
        installKind = "standard";
        configPath = stdCfg;
        configExists = true;
      } else if (msixCandidate) {
        installKind = "msix";
        configPath = msixCandidate;
        configExists = false;
      } else if (fs.existsSync(path.dirname(stdCfg))) {
        installKind = "standard";
        configPath = stdCfg;
        configExists = false;
      } else {
        configPath = stdCfg;
      }
    }
  } else if (env.HOME) {
    configPath = path.join(env.HOME, "Library", "Application Support", "Claude", "claude_desktop_config.json");
    configExists = fs.existsSync(configPath);
    if (configExists) installKind = "standard";
  }

  let configuredInFile = false;
  const safeExistingServers: Record<string, Record<string, unknown>> = {};
  if (configPath && configExists) {
    try {
      const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
        mcpServers?: Record<string, Record<string, unknown>>;
      };
      if (raw?.mcpServers && typeof raw.mcpServers === "object") {
        for (const [k, v] of Object.entries(raw.mcpServers)) {
          if (k === "relay-reviewer" || k === "relay") {
            const argsArr = Array.isArray(v?.args) ? v.args.map(String) : [];
            if (argsArr.some((a) => a.includes("--mode=reviewer"))) {
              configuredInFile = true;
            }
          }
          // Redact any env values on unrelated MCP servers so secrets never leak into preview UI!
          if (v && typeof v === "object") {
            const copy: Record<string, unknown> = { ...v };
            if (copy.env && typeof copy.env === "object") {
              const redactedEnv: Record<string, string> = {};
              for (const ek of Object.keys(copy.env as Record<string, unknown>)) {
                redactedEnv[ek] = "<existing-preserved>";
              }
              copy.env = redactedEnv;
            }
            safeExistingServers[k] = copy;
          }
        }
      }
    } catch {
      // Unparseable existing config — do not crash, still emit clean preview.
    }
  }

  const relayReviewerEntry = {
    command: nodeExe,
    args: [serverScript, "--mode=reviewer", `--db=${dbPath}`],
  };

  const mergedConfigPreviewJson = JSON.stringify(
    {
      mcpServers: {
        ...safeExistingServers,
        "relay-reviewer": relayReviewerEntry,
      },
    },
    null,
    2,
  );

  const backupTarget = configPath ? `${configPath}.bak` : "claude_desktop_config.json.bak";
  return {
    installKind,
    configPath,
    configExists,
    configuredInFile,
    nodeExecutable: nodeExe,
    serverScript,
    dbPath,
    mergedConfigPreviewJson,
    backupAndRollbackSteps: [
      `Back up existing config first: Copy-Item "${configPath ?? "<config-path>"}" "${backupTarget}"`,
      `Paste only the "relay-reviewer" entry under "mcpServers" (keep all existing entries untouched).`,
      `Quit & reopen Claude Desktop manually (Relay never edits configs or restarts Claude Desktop).`,
      `Rollback anytime: remove "relay-reviewer" from "mcpServers" or restore "${backupTarget}".`,
    ],
  };
}

/**
 * Read-only, reversible config preview for Antigravity IDE local MCP (`--mode=ide-scoped`).
 * Never edits global or workspace configs automatically; redacts unrelated server env values.
 */
export function buildAntigravityMcpConfigPreview(options: {
  mcpServerScript: string;
  dbPath?: string;
  workspaceRoot?: string | null;
  nodeExecutable?: string;
  env?: NodeJS.ProcessEnv;
}) {
  const env = options.env ?? process.env;
  const nodeExe = path.resolve(options.nodeExecutable ?? process.execPath);
  const serverScript = path.resolve(options.mcpServerScript);
  const dbPath = path.resolve(options.dbPath ?? defaultRelayDbPath(env));
  const home = env.USERPROFILE || env.HOME || "";
  const globalConfigPath = home ? path.join(home, ".gemini", "config", "mcp_config.json") : null;
  const workspaceConfigPath = options.workspaceRoot
    ? path.join(options.workspaceRoot, ".agents", "mcp_config.json")
    : null;
  const targetPath =
    workspaceConfigPath && fs.existsSync(workspaceConfigPath)
      ? workspaceConfigPath
      : globalConfigPath;

  const safeExisting: Record<string, Record<string, unknown>> = {};
  let configuredInFile = false;
  if (targetPath && fs.existsSync(targetPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(targetPath, "utf8")) as { mcpServers?: Record<string, Record<string, unknown>> };
      for (const [k, v] of Object.entries(raw?.mcpServers ?? {})) {
        if (k === "relay-ide" && Array.isArray(v?.args) && v.args.map(String).includes("--mode=ide-scoped")) {
          configuredInFile = true;
        }
        const copy: Record<string, unknown> = { ...v };
        if (copy.env && typeof copy.env === "object") {
          const red: Record<string, string> = {};
          for (const ek of Object.keys(copy.env as Record<string, unknown>)) red[ek] = "<existing-preserved>";
          copy.env = red;
        }
        safeExisting[k] = copy;
      }
    } catch {
      // Non-fatal read-only preview.
    }
  }

  const mergedConfigPreviewJson = JSON.stringify(
    {
      mcpServers: {
        ...safeExisting,
        "relay-ide": {
          command: nodeExe,
          args: [serverScript, "--mode=ide-scoped", `--db=${dbPath}`],
        },
      },
    },
    null,
    2,
  );

  return {
    globalConfigPath,
    workspaceConfigPath,
    configuredInFile,
    nodeExecutable: nodeExe,
    serverScript,
    dbPath,
    mergedConfigPreviewJson,
    backupAndRollbackSteps: [
      `Back up first: Copy-Item "${targetPath ?? "<mcp_config.json>"}" "${targetPath ?? "<mcp_config.json>"}.bak"`,
      `Add ONLY "relay-ide" under "mcpServers" (keep existing entries intact).`,
      `In Antigravity IDE: Agent side panel → ... → MCP Servers → Refresh.`,
      `Rollback: remove "relay-ide" or restore the .bak file.`,
    ],
  };
}

export function buildIdeAgentCatalog(options: {
  ollamaReady: boolean;
  ollamaModels: string[];
  mcpServerScript: string;
  store?: RelayStore;
  customEndpointUrl?: string | null;
  customModelId?: string | null;
}): {
  ides: IdeAgentProfile[];
  claudeDesktopMcp: ClaudeDesktopMcpStatus;
} {
  const ideScan = detectIdes();
  const acp = probeAntigravityAcp();
  const discovery = discoverAgents();
  const claudeApp = discovery.companionApps.find((c) => c.id === "claude-desktop");
  const groqKey = getScopedKeyStatus("GROQ_API_KEY").configured;
  const geminiKey = getScopedKeyStatus("GEMINI_API_KEY").configured;

  const sharedDirectOptions: IdeAgentModelOption[] = [
    {
      id: "ollama::qwen3.5:4b",
      label: "Local Ollama · qwen3.5:4b",
      provider: "ollama",
      modelId: options.ollamaModels[0] ?? "qwen3.5:4b",
      dispatchMode: options.ollamaReady ? "direct_automated" : "unavailable",
      accountVerified: true,
      selectableForAutoRun: options.ollamaReady,
      availabilityReason: options.ollamaReady
        ? "Reachable on loopback (127.0.0.1:11434), zero spend."
        : "Ollama is offline on 127.0.0.1:11434.",
    },
    {
      id: "groq::openai/gpt-oss-120b",
      label: "Groq API · openai/gpt-oss-120b",
      provider: "groq",
      modelId: "openai/gpt-oss-120b",
      dispatchMode: groqKey ? "direct_automated" : "unavailable",
      accountVerified: false,
      selectableForAutoRun: groqKey,
      availabilityReason: groqKey
        ? "Backend API key detected (free-tier quota depends on account)."
        : "GROQ_API_KEY not configured.",
    },
    {
      id: "gemini::gemini-3.5-flash-lite",
      label: "Gemini API · gemini-3.5-flash-lite",
      provider: "gemini",
      modelId: "gemini-3.5-flash-lite",
      dispatchMode: geminiKey ? "direct_automated" : "unavailable",
      accountVerified: false,
      selectableForAutoRun: geminiKey,
      availabilityReason: geminiKey
        ? "Backend API key detected (free-tier quota depends on account)."
        : "GEMINI_API_KEY not configured.",
    },
  ];

  if (options.customEndpointUrl?.trim()) {
    sharedDirectOptions.unshift({
      id: `custom-openai::${options.customModelId?.trim() || "qwen3-32b"}`,
      label: `Cloud / Kaggle 32B · ${options.customModelId?.trim() || "qwen3-32b"}`,
      provider: "custom-openai",
      modelId: options.customModelId?.trim() || "qwen3-32b",
      dispatchMode: "direct_automated",
      accountVerified: false,
      selectableForAutoRun: true,
      availabilityReason: "Custom HTTPS/loopback OpenAI-compatible endpoint configured by user.",
    });
  }

  const ides: IdeAgentProfile[] = ideScan.ides.map((ide) => {
    const ideSpecific: IdeAgentModelOption[] = [];

    if (ide.id === "antigravity-ide") {
      ideSpecific.push(
        {
          id: "antigravity-ide::helium",
          label: "Antigravity IDE · Helium",
          provider: "antigravity-ide",
          modelId: "helium",
          dispatchMode: acp.supportsAcp ? "direct_automated" : "client_initiated_mcp",
          accountVerified: false,
          selectableForAutoRun: acp.supportsAcp,
          availabilityReason: acp.supportsAcp
            ? "Official ACP server advertised."
            : "IDE detected, NOT model access. Antigravity chat has no official outbound ACP/API trigger — run Helium inside the IDE calling Relay MCP tools (no silent Qwen fallback).",
        },
        {
          id: "antigravity-ide::hydrogen",
          label: "Antigravity IDE · Hydrogen",
          provider: "antigravity-ide",
          modelId: "hydrogen",
          dispatchMode: acp.supportsAcp ? "direct_automated" : "client_initiated_mcp",
          accountVerified: false,
          selectableForAutoRun: acp.supportsAcp,
          availabilityReason: acp.supportsAcp
            ? "Official ACP server advertised."
            : "IDE detected, NOT model access. Use Hydrogen inside Antigravity IDE connected to Relay MCP tools (no silent Qwen fallback).",
        },
      );
    } else if (ide.id === "cursor") {
      ideSpecific.push({
        id: "cursor::agent",
        label: "Cursor · IDE Agent",
        provider: "cursor",
        modelId: "cursor-agent",
        dispatchMode: "assisted_handoff",
        accountVerified: false,
        selectableForAutoRun: false,
        availabilityReason:
          "Cursor detection does not expose account model access or outbound dispatch. Connect Cursor to Relay's local stdio MCP server or use assisted handoff.",
      });
    } else if (ide.id === "vscode") {
      ideSpecific.push({
        id: "vscode::extension-agent",
        label: "VS Code · Agent Extension (MCP)",
        provider: "vscode",
        modelId: "vscode-mcp-agent",
        dispatchMode: "client_initiated_mcp",
        accountVerified: false,
        selectableForAutoRun: false,
        availabilityReason:
          "VS Code detection does not grant Copilot/extension model access. Register Relay's local stdio MCP server in VS Code to pull tasks and verify tests.",
      });
    }

    return {
      ideId: ide.id,
      ideLabel: ide.label,
      running: ide.running,
      installed: ide.installed,
      detectionDoesNotEqualModelAccess: true,
      agents: [...ideSpecific, ...sharedDirectOptions],
      setupNote:
        ide.id === "antigravity-ide"
          ? "Add Relay's local stdio MCP script in Antigravity MCP settings so Helium/Hydrogen can pull tasks, review diffs, and run tests directly."
          : ide.id === "vscode"
            ? "Use VS Code MCP client config pointing to Relay's stdio mcpServer.js (never auto-edited)."
            : ide.id === "cursor"
              ? "Use Cursor MCP settings pointing to Relay's stdio mcpServer.js (never auto-edited)."
              : "Use direct local/API routes or copy-only assisted handoff.",
    };
  });

  const liveMcp = options.store?.getMcpClientStatus() ?? {
    connectedRecently: false,
    claudeConnectedRecently: false,
    genericConnectedRecently: false,
    claudeReviewCompletedCount: 0,
    genericReviewCompletedCount: 0,
    lastSeenAt: null,
    lastClientName: null,
    lastToolName: null,
    recentEventCount: 0,
  };

  const configPreview = buildClaudeDesktopConfigPreview({
    mcpServerScript: options.mcpServerScript,
    dbPath: options.store?.dbPath && options.store.dbPath !== ":memory:" ? options.store.dbPath : undefined,
  });

  const claudeDesktopMcp: ClaudeDesktopMcpStatus = {
    installed: Boolean(claudeApp?.installed || configPreview.installKind !== "not_found"),
    configured: configPreview.configuredInFile,
    connected: liveMcp.claudeConnectedRecently,
    reviewCompleted: liveMcp.claudeReviewCompletedCount > 0,
    genericMcpConnected: liveMcp.genericConnectedRecently,
    genericReviewCount: liveMcp.genericReviewCompletedCount,
    claudeReviewCount: liveMcp.claudeReviewCompletedCount,
    appPath: claudeApp?.path ?? null,
    requiresClaudeCode: false,
    dispatchKind: "client_initiated_mcp",
    globalConfigModified: false,
    protocolVersion: MCP_PROTOCOL_VERSION,
    serverScript: configPreview.serverScript,
    connectedRecently: liveMcp.claudeConnectedRecently,
    lastSeenAt: liveMcp.lastSeenAt,
    lastClientName: liveMcp.lastClientName,
    lastToolName: liveMcp.lastToolName,
    recentEventCount: liveMcp.recentEventCount,
    tools: MCP_REVIEWER_TOOLS.map((t) => ({ name: t.name, description: t.description })),
    configSnippetJson: configPreview.mergedConfigPreviewJson,
    configPreview,
    setupSteps: [
      `Install type detected: ${configPreview.installKind.toUpperCase()} (${configPreview.configPath ?? "path unknown"}).`,
      ...configPreview.backupAndRollbackSteps,
      "In Relay → Tasks, click 'Create synthetic buggy review example' or 'Share diff with Claude reviewer'.",
      "In Claude Desktop Free, ask: 'Call relay_list_pending_reviews, inspect the shared diff via relay_get_shared_diff, and submit your findings with relay_submit_review_findings.'",
    ],
  };

  return { ides, claudeDesktopMcp };
}
