import { accessSync, constants, readdirSync, statSync } from "node:fs";
import path from "node:path";
import {
  PROTOCOL_VERSION,
  type AgentDiscoveryRecord,
  type CompanionAppId,
  type CompanionAppRecord,
  type DiagnosticEvent,
  type DiscoverySnapshot,
  type FixedAgentId,
  type ResolvedVia,
} from "./protocol.js";

export interface AgentTargetDefinition {
  readonly id: FixedAgentId;
  readonly label: string;
  readonly lookupNames: readonly string[];
  readonly companionAppId: CompanionAppId | null;
}

export const FIXED_AGENT_TARGETS: readonly AgentTargetDefinition[] = [
  {
    id: "opencode",
    label: "OpenCode",
    lookupNames: ["opencode"],
    companionAppId: null,
  },
  {
    id: "codex",
    label: "Codex",
    lookupNames: ["codex"],
    companionAppId: null,
  },
  {
    id: "agy",
    label: "Antigravity CLI (agy)",
    lookupNames: ["agy"],
    companionAppId: "antigravity-ide",
  },
  {
    id: "ollama",
    label: "Ollama",
    lookupNames: ["ollama"],
    companionAppId: null,
  },
  {
    id: "claude-cli",
    label: "Claude CLI",
    lookupNames: ["claude"],
    companionAppId: "claude-desktop",
  },
];

const ALLOWED_LOOKUP_NAMES = new Set<string>(
  FIXED_AGENT_TARGETS.flatMap((t) => t.lookupNames),
);

const SAFE_WINDOWS_EXTENSIONS = new Set([".com", ".exe", ".bat", ".cmd", ".ps1"]);
const DEFAULT_WINDOWS_PATHEXT = [".com", ".exe", ".bat", ".cmd", ".ps1"];

export interface DiscoveryFsAdapter {
  isFile(filePath: string): boolean;
  isDirectory(dirPath: string): boolean;
  isExecutable(filePath: string): boolean;
  listDir(dirPath: string): string[];
}

export const nodeDiscoveryFs: DiscoveryFsAdapter = {
  isFile(filePath: string): boolean {
    try {
      return statSync(filePath).isFile();
    } catch {
      return false;
    }
  },
  isDirectory(dirPath: string): boolean {
    try {
      return statSync(dirPath).isDirectory();
    } catch {
      return false;
    }
  },
  isExecutable(filePath: string): boolean {
    try {
      accessSync(filePath, constants.X_OK);
      return statSync(filePath).isFile();
    } catch {
      return false;
    }
  },
  listDir(dirPath: string): string[] {
    try {
      return readdirSync(dirPath);
    } catch {
      return [];
    }
  },
};

export interface DiscoveryOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  fs?: DiscoveryFsAdapter;
  now?: () => Date;
  pid?: number;
  nodeVersion?: string;
}

export interface ExecutableMatch {
  executablePath: string;
  resolvedVia: ResolvedVia;
}

function getEnvInsensitive(
  env: NodeJS.ProcessEnv,
  key: string,
): string | undefined {
  if (key in env) {
    return env[key];
  }
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

function getPathModule(platform: NodeJS.Platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

function splitPathEntries(
  rawPath: string | undefined,
  platform: NodeJS.Platform,
): string[] {
  if (!rawPath) {
    return [];
  }
  const pathMod = getPathModule(platform);
  const delimiter = platform === "win32" ? ";" : ":";
  const entries: string[] = [];
  for (const rawEntry of rawPath.split(delimiter)) {
    let trimmed = rawEntry.trim();
    if (
      platform === "win32" &&
      trimmed.length >= 2 &&
      trimmed.startsWith('"') &&
      trimmed.endsWith('"')
    ) {
      trimmed = trimmed.slice(1, -1).trim();
    }
    if (!trimmed) {
      continue;
    }
    // Only search absolute PATH directories to avoid executing or trusting relative dirs.
    if (!pathMod.isAbsolute(trimmed)) {
      continue;
    }
    entries.push(trimmed);
  }
  return entries;
}

function getWindowsExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = getEnvInsensitive(env, "PATHEXT");
  if (!raw) {
    return [...DEFAULT_WINDOWS_PATHEXT];
  }
  const seen = new Set<string>();
  const exts: string[] = [];
  for (const item of raw.split(";")) {
    const ext = item.trim().toLowerCase();
    if (SAFE_WINDOWS_EXTENSIONS.has(ext) && !seen.has(ext)) {
      seen.add(ext);
      exts.push(ext);
    }
  }
  return exts.length > 0 ? exts : [...DEFAULT_WINDOWS_PATHEXT];
}

function extToResolvedVia(ext: string): ResolvedVia {
  switch (ext) {
    case ".exe":
      return "exe";
    case ".cmd":
      return "cmd";
    case ".bat":
      return "bat";
    case ".com":
      return "com";
    case ".ps1":
      return "ps1";
    default:
      return "posix";
  }
}

export function findExecutableOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  fs: DiscoveryFsAdapter,
): ExecutableMatch | null {
  // Hard allowlist: never look up arbitrary or user-supplied command strings.
  if (!ALLOWED_LOOKUP_NAMES.has(name)) {
    throw new Error(`Refused to probe non-allowlisted executable name: ${name}`);
  }

  const pathMod = getPathModule(platform);
  const dirs = splitPathEntries(getEnvInsensitive(env, "PATH"), platform);
  if (dirs.length === 0) {
    return null;
  }

  if (platform === "win32") {
    const exts = getWindowsExtensions(env);
    // Always include .ps1 as a fallback for npm shims when PATHEXT omits it.
    if (!exts.includes(".ps1")) exts.push(".ps1");
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = pathMod.join(dir, `${name}${ext}`);
        if (fs.isFile(candidate)) {
          return {
            executablePath: candidate,
            resolvedVia: extToResolvedVia(ext),
          };
        }
      }
    }
    return null;
  }

  for (const dir of dirs) {
    const candidate = pathMod.join(dir, name);
    if (fs.isExecutable(candidate)) {
      return {
        executablePath: candidate,
        resolvedVia: "posix",
      };
    }
  }
  return null;
}

export interface OfficialCliLaunch {
  shimPath: string | null;
  command: string | null;
  prefixArgs: string[];
  resolutionKind: "direct_exe" | "node_entrypoint" | "posix_bin" | "shim_unresolved" | "missing";
}

/**
 * Safely resolves an official CLI binary or npm JS entrypoint (NO shell/cmd.exe/PowerShell execution!).
 * Handles Windows `.ps1` / `.cmd` shims for Codex, OpenCode, and Claude Code directly.
 */
export function resolveOfficialCliLaunch(
  agentId: "codex" | "opencode" | "claude-cli",
  discoveredPath: string | null,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; fs?: DiscoveryFsAdapter; nodeExecutable?: string } = {},
): OfficialCliLaunch {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const fs = options.fs ?? nodeDiscoveryFs;
  const nodeExe = options.nodeExecutable ?? process.execPath;

  if (!discoveredPath) {
    return { shimPath: null, command: null, prefixArgs: [], resolutionKind: "missing" };
  }

  const lower = discoveredPath.toLowerCase();
  if (platform !== "win32") {
    return { shimPath: discoveredPath, command: discoveredPath, prefixArgs: [], resolutionKind: "posix_bin" };
  }

  if (lower.endsWith(".exe") || lower.endsWith(".com")) {
    return { shimPath: discoveredPath, command: discoveredPath, prefixArgs: [], resolutionKind: "direct_exe" };
  }

  // On Windows npm shims (.ps1 / .cmd / .bat), resolve straight to official package binary or JS entrypoint!
  const shimDir = path.win32.dirname(discoveredPath);
  const appData = getEnvInsensitive(env, "APPDATA");
  const baseDirs = Array.from(new Set([shimDir, ...(appData ? [path.win32.join(appData, "npm")] : [])]));

  for (const base of baseDirs) {
    if (agentId === "codex") {
      const jsEntry = path.win32.join(base, "node_modules", "@openai", "codex", "bin", "codex.js");
      if (fs.isFile(jsEntry)) {
        return { shimPath: discoveredPath, command: nodeExe, prefixArgs: [jsEntry], resolutionKind: "node_entrypoint" };
      }
    } else if (agentId === "opencode") {
      const exeCandidates = [
        path.win32.join(base, "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
        path.win32.join(base, "node_modules", "opencode-ai", "bin", "opencode.exe"),
      ];
      for (const exe of exeCandidates) {
        if (fs.isFile(exe)) {
          return { shimPath: discoveredPath, command: exe, prefixArgs: [], resolutionKind: "direct_exe" };
        }
      }
    } else if (agentId === "claude-cli") {
      const jsEntry = path.win32.join(base, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
      if (fs.isFile(jsEntry)) {
        return { shimPath: discoveredPath, command: nodeExe, prefixArgs: [jsEntry], resolutionKind: "node_entrypoint" };
      }
    }
  }

  return { shimPath: discoveredPath, command: null, prefixArgs: [], resolutionKind: "shim_unresolved" };
}

function detectClaudeDesktop(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  fs: DiscoveryFsAdapter,
): CompanionAppRecord {
  const note =
    "Claude Desktop is a separate desktop application. Detecting it does not verify Claude CLI (claude) installation or account sign-in.";

  if (platform === "win32") {
    const localAppData = getEnvInsensitive(env, "LOCALAPPDATA");
    const programFiles = getEnvInsensitive(env, "PROGRAMFILES");

    if (localAppData) {
      const windowsAppsDir = path.win32.join(
        localAppData,
        "Microsoft",
        "WindowsApps",
      );
      const desktopExe = path.win32.join(windowsAppsDir, "claude-desktop.exe");
      if (fs.isFile(desktopExe)) {
        return {
          id: "claude-desktop",
          label: "Claude Desktop",
          relatedCliId: "claude-cli",
          installed: true,
          path: desktopExe,
          detectionMethod: "windows_apps",
          note,
        };
      }

      const appxMatch = fs
        .listDir(windowsAppsDir)
        .find((entry) => entry.toLowerCase().startsWith("claude_"));
      if (appxMatch) {
        return {
          id: "claude-desktop",
          label: "Claude Desktop",
          relatedCliId: "claude-cli",
          installed: true,
          path: path.win32.join(windowsAppsDir, appxMatch),
          detectionMethod: "windows_apps",
          note,
        };
      }

      const localCandidates = [
        path.win32.join(localAppData, "Programs", "Claude", "Claude.exe"),
        path.win32.join(localAppData, "Programs", "Claude"),
        path.win32.join(localAppData, "AnthropicClaude"),
      ];
      for (const candidate of localCandidates) {
        if (fs.isFile(candidate) || fs.isDirectory(candidate)) {
          return {
            id: "claude-desktop",
            label: "Claude Desktop",
            relatedCliId: "claude-cli",
            installed: true,
            path: candidate,
            detectionMethod: "known_install_path",
            note,
          };
        }
      }
    }

    if (programFiles) {
      const pfCandidate = path.win32.join(programFiles, "Claude");
      if (fs.isDirectory(pfCandidate)) {
        return {
          id: "claude-desktop",
          label: "Claude Desktop",
          relatedCliId: "claude-cli",
          installed: true,
          path: pfCandidate,
          detectionMethod: "known_install_path",
          note,
        };
      }
    }
  } else if (platform === "darwin") {
    const macCandidate = "/Applications/Claude.app";
    if (fs.isDirectory(macCandidate)) {
      return {
        id: "claude-desktop",
        label: "Claude Desktop",
        relatedCliId: "claude-cli",
        installed: true,
        path: macCandidate,
        detectionMethod: "known_install_path",
        note,
      };
    }
  }

  return {
    id: "claude-desktop",
    label: "Claude Desktop",
    relatedCliId: "claude-cli",
    installed: false,
    path: null,
    detectionMethod: platform === "win32" ? "windows_apps" : "known_install_path",
    note,
  };
}

function detectAntigravityIde(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  fs: DiscoveryFsAdapter,
): CompanionAppRecord {
  const note =
    "Antigravity IDE is a separate editor application. Detecting it does not verify agy CLI installation or account sign-in.";

  if (platform === "win32") {
    const localAppData = getEnvInsensitive(env, "LOCALAPPDATA");
    const programFiles = getEnvInsensitive(env, "PROGRAMFILES");
    const candidates: string[] = [];

    if (localAppData) {
      candidates.push(
        path.win32.join(
          localAppData,
          "Programs",
          "Antigravity IDE",
          "bin",
          "antigravity-ide.cmd",
        ),
        path.win32.join(localAppData, "Programs", "Antigravity IDE"),
        path.win32.join(localAppData, "Programs", "Antigravity"),
      );
    }
    if (programFiles) {
      candidates.push(
        path.win32.join(programFiles, "Antigravity IDE"),
        path.win32.join(programFiles, "Antigravity"),
      );
    }

    for (const candidate of candidates) {
      if (fs.isFile(candidate) || fs.isDirectory(candidate)) {
        return {
          id: "antigravity-ide",
          label: "Antigravity IDE",
          relatedCliId: "agy",
          installed: true,
          path: candidate,
          detectionMethod: "known_install_path",
          note,
        };
      }
    }
  } else if (platform === "darwin") {
    for (const candidate of [
      "/Applications/Antigravity IDE.app",
      "/Applications/Antigravity.app",
    ]) {
      if (fs.isDirectory(candidate)) {
        return {
          id: "antigravity-ide",
          label: "Antigravity IDE",
          relatedCliId: "agy",
          installed: true,
          path: candidate,
          detectionMethod: "known_install_path",
          note,
        };
      }
    }
  }

  return {
    id: "antigravity-ide",
    label: "Antigravity IDE",
    relatedCliId: "agy",
    installed: false,
    path: null,
    detectionMethod: "known_install_path",
    note,
  };
}

let diagnosticSeq = 0;
function makeDiagnostic(
  now: Date,
  level: DiagnosticEvent["level"],
  source: DiagnosticEvent["source"],
  code: string,
  message: string,
  target?: string,
): DiagnosticEvent {
  diagnosticSeq += 1;
  return {
    id: `diag-${now.getTime()}-${diagnosticSeq}`,
    timestamp: now.toISOString(),
    level,
    source,
    code,
    message,
    ...(target ? { target } : {}),
  };
}

export function discoverAgents(options: DiscoveryOptions = {}): DiscoverySnapshot {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const fs = options.fs ?? nodeDiscoveryFs;
  const now = (options.now ?? (() => new Date()))();
  const pid = options.pid ?? process.pid;
  const nodeVersion = options.nodeVersion ?? process.version;

  const diagnostics: DiagnosticEvent[] = [];
  const rawPath = getEnvInsensitive(env, "PATH");
  const pathDirs = splitPathEntries(rawPath, platform);

  if (pathDirs.length === 0) {
    diagnostics.push(
      makeDiagnostic(
        now,
        "warn",
        "discovery",
        "path_empty",
        "PATH contains no searchable absolute directories; CLI detection could not find executables.",
      ),
    );
  } else {
    diagnostics.push(
      makeDiagnostic(
        now,
        "info",
        "discovery",
        "scan_started",
        `Scanning ${pathDirs.length} absolute PATH entries for ${FIXED_AGENT_TARGETS.length} fixed CLI targets (no execution, no secret reads).`,
      ),
    );
  }

  const companionApps: CompanionAppRecord[] = [
    detectClaudeDesktop(env, platform, fs),
    detectAntigravityIde(env, platform, fs),
  ];
  const companionById = new Map<CompanionAppId, CompanionAppRecord>(
    companionApps.map((app) => [app.id, app]),
  );

  const agents: AgentDiscoveryRecord[] = FIXED_AGENT_TARGETS.map((target) => {
    let match: ExecutableMatch | null = null;
    for (const lookupName of target.lookupNames) {
      match = findExecutableOnPath(lookupName, env, platform, fs);
      if (match) {
        break;
      }
    }
    // The installer uses the first folder, older ones the second. PATH may not list it until programs restart.
    if (!match && target.id === "agy" && platform === "win32") {
      const local = getEnvInsensitive(env, "LOCALAPPDATA");
      const home = getEnvInsensitive(env, "USERPROFILE");
      const own = [local && path.win32.join(local, "agy", "bin", "agy.exe"), home && path.win32.join(home, ".gemini", "bin", "agy.exe")].find((p) => p && fs.isFile(p));
      if (own) match = { executablePath: own, resolvedVia: "exe" };
    }

    const companion = target.companionAppId
      ? companionById.get(target.companionAppId) ?? null
      : null;

    if (match) {
      diagnostics.push(
        makeDiagnostic(
          now,
          "info",
          "discovery",
          "cli_detected",
          `${target.label} executable detected via ${match.resolvedVia} shim/binary lookup. Account and live availability remain unverified.`,
          target.id,
        ),
      );
      return {
        id: target.id,
        label: target.label,
        lookupNames: [...target.lookupNames],
        cliStatus: "detected",
        executablePath: match.executablePath,
        resolvedVia: match.resolvedVia,
        authStatus: "unverified",
        availabilityStatus: "unverified",
        versionCheck: {
          status: "not_run",
          note: "Stage 1 uses PATH metadata only and does not execute CLIs. Even a version check would not prove authentication.",
        },
        companionAppId: target.companionAppId,
        summary: `Executable detected (${match.resolvedVia}); account/availability unverified.`,
      };
    }

    if (companion?.installed) {
      diagnostics.push(
        makeDiagnostic(
          now,
          "warn",
          "discovery",
          "companion_only_cli_missing",
          `${target.label} was not found on PATH. ${companion.label} is installed separately, which does not provide or verify CLI availability.`,
          target.id,
        ),
      );
      return {
        id: target.id,
        label: target.label,
        lookupNames: [...target.lookupNames],
        cliStatus: "missing",
        executablePath: null,
        resolvedVia: null,
        authStatus: "unverified",
        availabilityStatus: "unverified",
        versionCheck: {
          status: "not_run",
          note: "CLI executable not found on PATH.",
        },
        companionAppId: target.companionAppId,
        summary: `CLI missing on PATH. ${companion.label} is installed separately.`,
      };
    }

    diagnostics.push(
      makeDiagnostic(
        now,
        "info",
        "discovery",
        "cli_missing",
        `${target.label} (${target.lookupNames.join(", ")}) was not found on PATH.`,
        target.id,
      ),
    );
    return {
      id: target.id,
      label: target.label,
      lookupNames: [...target.lookupNames],
      cliStatus: "missing",
      executablePath: null,
      resolvedVia: null,
      authStatus: "unverified",
      availabilityStatus: "unverified",
      versionCheck: {
        status: "not_run",
        note: "CLI executable not found on PATH.",
      },
      companionAppId: target.companionAppId,
      summary: `Not found on PATH (checked: ${target.lookupNames.join(", ")}).`,
    };
  });

  const detectedCount = agents.filter((a) => a.cliStatus === "detected").length;
  const companionCount = companionApps.filter((c) => c.installed).length;
  diagnostics.push(
    makeDiagnostic(
      now,
      "info",
      "discovery",
      "scan_completed",
      `Discovery finished: ${detectedCount}/${agents.length} CLIs detected on PATH, ${companionCount} separate desktop/IDE apps found. All accounts remain unverified.`,
    ),
  );

  return {
    protocolVersion: PROTOCOL_VERSION,
    scannedAt: now.toISOString(),
    platform,
    workerPid: pid,
    nodeVersion,
    policy: {
      pathLookupOnly: true,
      executesProbedClis: false,
      readsSecrets: false,
      fixedAllowlistOnly: true,
    },
    agents,
    companionApps,
    diagnostics,
  };
}
