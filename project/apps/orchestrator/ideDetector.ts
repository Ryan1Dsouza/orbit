import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";

export type IdeId =
  | "antigravity-ide"
  | "vscode"
  | "cursor"
  | "windsurf"
  | "zed"
  | "jetbrains";

export interface DetectedIde {
  id: IdeId;
  label: string;
  running: boolean;
  installed: boolean;
  installPath: string | null;
  matchedProcess: string | null;
  connectionMode: "assisted_handoff" | "mcp_ready_experiment" | "manual_workspace";
  note: string;
}

export interface IdeScanResult {
  scannedAt: string;
  platform: NodeJS.Platform;
  runningCount: number;
  installedCount: number;
  ides: DetectedIde[];
}

export interface IdeScanOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  listProcesses?: () => string[];
  pathExists?: (p: string) => boolean;
  now?: () => Date;
}

interface IdeSpec {
  id: IdeId;
  label: string;
  processPatterns: RegExp[];
  winPaths: (env: NodeJS.ProcessEnv) => string[];
  darwinPaths: string[];
  connectionMode: DetectedIde["connectionMode"];
  note: string;
}

const IDE_SPECS: readonly IdeSpec[] = [
  {
    id: "antigravity-ide",
    label: "Antigravity IDE",
    processPatterns: [/^antigravity(\s+ide)?(\.exe)?$/i],
    winPaths: (env) => {
      const la = env.LOCALAPPDATA ?? "";
      const pf = env.PROGRAMFILES ?? "";
      return [
        la ? path.win32.join(la, "Programs", "Antigravity IDE") : "",
        la ? path.win32.join(la, "Programs", "Antigravity") : "",
        pf ? path.win32.join(pf, "Antigravity IDE") : "",
      ].filter(Boolean);
    },
    darwinPaths: ["/Applications/Antigravity IDE.app", "/Applications/Antigravity.app"],
    connectionMode: "assisted_handoff",
    note: "Detected dynamically via running process / install path. Shares redacted briefs via Relay (no UI scraping).",
  },
  {
    id: "vscode",
    label: "VS Code",
    processPatterns: [/^code(\s*-\s*insiders)?(\.exe)?$/i],
    winPaths: (env) => {
      const la = env.LOCALAPPDATA ?? "";
      const pf = env.PROGRAMFILES ?? "";
      return [
        la ? path.win32.join(la, "Programs", "Microsoft VS Code", "Code.exe") : "",
        pf ? path.win32.join(pf, "Microsoft VS Code", "Code.exe") : "",
      ].filter(Boolean);
    },
    darwinPaths: ["/Applications/Visual Studio Code.app"],
    connectionMode: "manual_workspace",
    note: "Pick your project folder to attach context safely; no background extension injection.",
  },
  {
    id: "cursor",
    label: "Cursor",
    processPatterns: [/^cursor(\.exe)?$/i],
    winPaths: (env) => {
      const la = env.LOCALAPPDATA ?? "";
      return [
        la ? path.win32.join(la, "Programs", "cursor", "Cursor.exe") : "",
        la ? path.win32.join(la, "Programs", "Cursor", "Cursor.exe") : "",
      ].filter(Boolean);
    },
    darwinPaths: ["/Applications/Cursor.app"],
    connectionMode: "manual_workspace",
    note: "Detected read-only; no credential reads or UI automation.",
  },
  {
    id: "windsurf",
    label: "Windsurf",
    processPatterns: [/^windsurf(\.exe)?$/i],
    winPaths: (env) => {
      const la = env.LOCALAPPDATA ?? "";
      return [la ? path.win32.join(la, "Programs", "Windsurf", "Windsurf.exe") : ""].filter(
        Boolean,
      );
    },
    darwinPaths: ["/Applications/Windsurf.app"],
    connectionMode: "manual_workspace",
    note: "Detected read-only; no credential reads or UI automation.",
  },
  {
    id: "zed",
    label: "Zed",
    processPatterns: [/^zed(\.exe)?$/i],
    winPaths: (env) => {
      const la = env.LOCALAPPDATA ?? "";
      return [la ? path.win32.join(la, "Programs", "Zed", "Zed.exe") : ""].filter(Boolean);
    },
    darwinPaths: ["/Applications/Zed.app"],
    connectionMode: "manual_workspace",
    note: "Detected read-only; no credential reads or UI automation.",
  },
  {
    id: "jetbrains",
    label: "JetBrains IDE",
    processPatterns: [
      /^(idea|pycharm|webstorm|goland|clion|rider|phpstorm|rustrover)(64)?(\.exe)?$/i,
    ],
    winPaths: (env) => {
      const pf = env.PROGRAMFILES ?? "";
      return [pf ? path.win32.join(pf, "JetBrains") : ""].filter(Boolean);
    },
    darwinPaths: ["/Applications/IntelliJ IDEA.app", "/Applications/WebStorm.app"],
    connectionMode: "manual_workspace",
    note: "Detected read-only; no credential reads or UI automation.",
  },
];

function defaultListProcesses(platform: NodeJS.Platform): string[] {
  try {
    if (platform === "win32") {
      const out = execFileSync("tasklist", ["/FO", "CSV", "/NH"], {
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const names: string[] = [];
      for (const line of out.split(/\r?\n/)) {
        const match = line.match(/^"([^"]+)"/);
        if (match?.[1]) names.push(match[1].trim());
      }
      return names;
    }
    const out = execFileSync("ps", ["-eo", "comm="], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split(/\r?\n/)
      .map((s) => path.basename(s.trim()))
      .filter(Boolean);
  } catch {
    return [];
  }
}

function defaultPathExists(p: string): boolean {
  try {
    const st = statSync(p);
    return st.isFile() || st.isDirectory();
  } catch {
    return false;
  }
}

export function detectIdes(options: IdeScanOptions = {}): IdeScanResult {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const now = (options.now ?? (() => new Date()))();
  const listProcesses = options.listProcesses ?? (() => defaultListProcesses(platform));
  const pathExists = options.pathExists ?? defaultPathExists;

  const processes = listProcesses();

  const ides: DetectedIde[] = IDE_SPECS.map((spec) => {
    const matchedProcess =
      processes.find((proc) => spec.processPatterns.some((re) => re.test(proc))) ??
      null;
    const candidates =
      platform === "win32"
        ? spec.winPaths(env)
        : platform === "darwin"
          ? spec.darwinPaths
          : [];
    const installPath = candidates.find((p) => pathExists(p)) ?? null;
    return {
      id: spec.id,
      label: spec.label,
      running: Boolean(matchedProcess),
      installed: Boolean(installPath) || Boolean(matchedProcess),
      installPath,
      matchedProcess,
      connectionMode: spec.connectionMode,
      note: spec.note,
    };
  });

  // Sort running IDEs first, then installed, then not detected.
  ides.sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1;
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    return a.label.localeCompare(b.label);
  });

  return {
    scannedAt: now.toISOString(),
    platform,
    runningCount: ides.filter((i) => i.running).length,
    installedCount: ides.filter((i) => i.installed).length,
    ides,
  };
}
