import { spawnSync } from "node:child_process";
import { discoverAgents } from "./discovery.js";

export interface AcpProbeResult {
  checkedAt: string;
  agent: "antigravity";
  cliFound: boolean;
  cliPath: string | null;
  ideFound: boolean;
  idePath: string | null;
  ideLauncherIsNotAcp: boolean;
  supportsAcp: boolean;
  supportsAutonomousDispatch: boolean;
  sessionKind: "none" | "managed_acp_session";
  existingChatDistinction: string;
  status: "unavailable" | "available";
  reason: string;
}

/**
 * Probes whether Antigravity exposes an official local `agy acp` stdio server.
 * Read-only `--help` check only. Never mistakes `antigravity-ide.cmd` launcher for `agy acp`,
 * never scrapes IDE UI, steals focus, or alters security settings.
 */
export function probeAntigravityAcp(
  options: {
    checkHelp?: (exePath: string) => { ok: boolean; stdout: string };
    agyPathOverride?: string | null;
  } = {},
): AcpProbeResult {
  const snapshot = discoverAgents();
  const agyCli = snapshot.agents.find((a) => a.id === "agy");
  const ideApp = snapshot.companionApps.find((c) => c.id === "antigravity-ide");

  const resolvedAgy =
    options.agyPathOverride !== undefined
      ? options.agyPathOverride
      : agyCli?.cliStatus === "detected" && agyCli.executablePath
        ? agyCli.executablePath
        : null;
  const cliFound = Boolean(resolvedAgy);
  const ideFound = Boolean(ideApp?.installed);
  // Explicitly guard against treating antigravity-ide.cmd IDE launcher as headless ACP.
  const isLauncherOnly = !cliFound && ideFound;

  const existingChatDistinction =
    "Existing interactive Antigravity IDE chat panels are never automated or scraped. Only an officially documented `agy acp` managed session (when installed) can be dispatched by Relay.";

  if (!cliFound || !resolvedAgy) {
    return {
      checkedAt: new Date().toISOString(),
      agent: "antigravity",
      cliFound: false,
      cliPath: null,
      ideFound,
      idePath: ideApp?.path ?? null,
      ideLauncherIsNotAcp: isLauncherOnly,
      supportsAcp: false,
      supportsAutonomousDispatch: false,
      sessionKind: "none",
      existingChatDistinction,
      status: "unavailable",
      reason: ideFound
        ? "Antigravity IDE launcher detected (`antigravity-ide.cmd`), NOT `agy` ACP CLI. Do not mistake the IDE launcher for ACP. Use Relay's IDE-initiated local MCP (`--mode=ide-scoped`) instead."
        : "Neither `agy` CLI nor Antigravity IDE was detected.",
    };
  }

  let helpOut = "";
  let helpOk = false;
  if (options.checkHelp) {
    const res = options.checkHelp(resolvedAgy);
    helpOk = res.ok;
    helpOut = res.stdout;
  } else {
    try {
      const res = spawnSync(resolvedAgy, ["acp", "--help"], {
        encoding: "utf8",
        timeout: 4_000,
        windowsHide: true,
        shell: false,
      });
      helpOk = res.status === 0;
      helpOut = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    } catch {
      helpOk = false;
    }
  }

  const supportsAcp = helpOk && /\b(acp|agent[- ]client[- ]protocol|stdin|stdio)\b/i.test(helpOut);
  return {
    checkedAt: new Date().toISOString(),
    agent: "antigravity",
    cliFound: true,
    cliPath: resolvedAgy,
    ideFound,
    idePath: ideApp?.path ?? null,
    ideLauncherIsNotAcp: false,
    supportsAcp,
    supportsAutonomousDispatch: supportsAcp,
    sessionKind: supportsAcp ? "managed_acp_session" : "none",
    existingChatDistinction,
    status: supportsAcp ? "available" : "unavailable",
    reason: supportsAcp
      ? "Official `agy acp` stdio server advertised by `agy acp --help`. Managed sessions stay strictly separate from open IDE chat."
      : "Installed `agy` CLI did not advertise `agy acp` support. Use Relay's IDE-initiated local MCP (`--mode=ide-scoped`) instead.",
  };
}
