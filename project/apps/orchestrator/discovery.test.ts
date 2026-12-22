import { describe, expect, it } from "vitest";
import {
  discoverAgents,
  findExecutableOnPath,
  type DiscoveryFsAdapter,
} from "./discovery.js";
import { DiscoverySnapshotSchema } from "./protocol.js";

function makeMemoryFs(config: {
  files?: string[];
  dirs?: string[];
  executables?: string[];
  dirListings?: Record<string, string[]>;
}): DiscoveryFsAdapter {
  const norm = (p: string) => p.toLowerCase().replaceAll("\\", "/");
  const files = new Set((config.files ?? []).map(norm));
  const dirs = new Set((config.dirs ?? []).map(norm));
  const executables = new Set((config.executables ?? []).map(norm));
  const listings = new Map<string, string[]>(
    Object.entries(config.dirListings ?? {}).map(([k, v]) => [norm(k), v]),
  );

  return {
    isFile: (p) => files.has(norm(p)),
    isDirectory: (p) => dirs.has(norm(p)),
    isExecutable: (p) => executables.has(norm(p)),
    listDir: (p) => listings.get(norm(p)) ?? [],
  };
}

describe("discoverAgents (Windows PATH & companion separation)", () => {
  it("detects .cmd shims and .exe binaries while keeping auth and availability unverified", () => {
    const fs = makeMemoryFs({
      files: [
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\opencode.cmd",
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd",
        "C:\\Users\\dev\\AppData\\Local\\Programs\\Ollama\\ollama.exe",
      ],
      dirs: ["C:\\Users\\dev\\AppData\\Local\\Programs\\Antigravity IDE"],
      dirListings: {
        "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps": [
          "Claude_pzs8sxrjxfjjc",
        ],
      },
    });

    const snapshot = discoverAgents({
      platform: "win32",
      env: {
        Path: '.;"C:\\Users\\dev\\AppData\\Roaming\\npm";C:\\Users\\dev\\AppData\\Local\\Programs\\Ollama',
        PATHEXT: ".COM;.EXE;.BAT;.CMD;.JS;.VBS",
        LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
        OPENAI_API_KEY: "sk-must-never-appear-in-output",
      },
      fs,
      now: () => new Date("2026-12-21T04:30:00.000Z"),
      pid: 4242,
      nodeVersion: "v26.13.1",
    });

    // Validates full schema contract.
    expect(() => DiscoverySnapshotSchema.parse(snapshot)).not.toThrow();

    const byId = new Map(snapshot.agents.map((a) => [a.id, a]));
    expect(byId.get("opencode")).toMatchObject({
      cliStatus: "detected",
      resolvedVia: "cmd",
      executablePath: "C:\\Users\\dev\\AppData\\Roaming\\npm\\opencode.cmd",
      authStatus: "unverified",
      availabilityStatus: "unverified",
      versionCheck: { status: "not_run" },
    });
    expect(byId.get("codex")).toMatchObject({
      cliStatus: "detected",
      resolvedVia: "cmd",
      authStatus: "unverified",
      availabilityStatus: "unverified",
    });
    expect(byId.get("ollama")).toMatchObject({
      cliStatus: "detected",
      resolvedVia: "exe",
      authStatus: "unverified",
      availabilityStatus: "unverified",
    });

    // Companion desktop/IDE apps MUST NOT mark CLI tools as detected.
    expect(byId.get("claude-cli")).toMatchObject({
      cliStatus: "missing",
      executablePath: null,
      authStatus: "unverified",
      availabilityStatus: "unverified",
      companionAppId: "claude-desktop",
    });
    expect(byId.get("agy")).toMatchObject({
      cliStatus: "missing",
      executablePath: null,
      authStatus: "unverified",
      availabilityStatus: "unverified",
      companionAppId: "antigravity-ide",
    });

    const companions = new Map(snapshot.companionApps.map((c) => [c.id, c]));
    expect(companions.get("claude-desktop")?.installed).toBe(true);
    expect(companions.get("antigravity-ide")?.installed).toBe(true);

    // Emit explicit companion-only warnings when desktop/IDE exists without CLI.
    const warnTargets = snapshot.diagnostics
      .filter((d) => d.code === "companion_only_cli_missing")
      .map((d) => d.target);
    expect(warnTargets).toContain("claude-cli");
    expect(warnTargets).toContain("agy");

    // Secrets must never appear anywhere in serialized snapshot.
    expect(JSON.stringify(snapshot)).not.toContain(
      "sk-must-never-appear-in-output",
    );
  });

  it("ignores unsafe Windows PATHEXT entries such as .js and ignores directories named like CLIs", () => {
    const fs = makeMemoryFs({
      files: ["C:\\tools\\opencode.js"],
      dirs: ["C:\\tools\\opencode.cmd"],
    });

    const match = findExecutableOnPath(
      "opencode",
      {
        PATH: "C:\\tools",
        PATHEXT: ".JS;.CMD;.EXE",
      },
      "win32",
      fs,
    );
    expect(match).toBeNull();
  });

  it("rejects arbitrary or user-supplied executable names", () => {
    const fs = makeMemoryFs({});
    for (const bad of ["cmd.exe", "powershell", "../opencode", "codex && calc"]) {
      expect(() =>
        findExecutableOnPath(bad, { PATH: "C:\\tools" }, "win32", fs),
      ).toThrow(/non-allowlisted/i);
    }
  });

  it("reports empty PATH cleanly with a diagnostic warning", () => {
    const fs = makeMemoryFs({});
    const snapshot = discoverAgents({
      platform: "win32",
      env: { PATH: "  ; . ; relative/dir " },
      fs,
      now: () => new Date("2026-12-21T04:30:00.000Z"),
      pid: 100,
      nodeVersion: "v26.13.1",
    });

    expect(snapshot.agents.every((a) => a.cliStatus === "missing")).toBe(true);
    expect(snapshot.diagnostics.some((d) => d.code === "path_empty")).toBe(true);
  });

  it("detects executable POSIX CLIs and skips non-executable files", () => {
    const fs = makeMemoryFs({
      files: ["/usr/local/bin/ollama", "/usr/local/bin/codex"],
      executables: ["/usr/local/bin/ollama"],
    });

    const snapshot = discoverAgents({
      platform: "linux",
      env: { PATH: "/usr/local/bin" },
      fs,
      now: () => new Date("2026-12-21T04:30:00.000Z"),
      pid: 101,
      nodeVersion: "v26.13.1",
    });

    const byId = new Map(snapshot.agents.map((a) => [a.id, a]));
    expect(byId.get("ollama")).toMatchObject({
      cliStatus: "detected",
      resolvedVia: "posix",
      executablePath: "/usr/local/bin/ollama",
    });
    expect(byId.get("codex")).toMatchObject({
      cliStatus: "missing",
    });
  });

  it("prefers WindowsApps claude-desktop.exe when present", () => {
    const fs = makeMemoryFs({
      files: [
        "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\claude-desktop.exe",
      ],
    });
    const snapshot = discoverAgents({
      platform: "win32",
      env: {
        PATH: "C:\\Windows\\System32",
        LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
      },
      fs,
      now: () => new Date("2026-12-21T04:30:00.000Z"),
      pid: 102,
      nodeVersion: "v26.13.1",
    });
    const desktop = snapshot.companionApps.find((c) => c.id === "claude-desktop");
    expect(desktop?.installed).toBe(true);
    expect(desktop?.detectionMethod).toBe("windows_apps");
    expect(desktop?.path).toContain("claude-desktop.exe");
    expect(
      snapshot.agents.find((a) => a.id === "claude-cli")?.cliStatus,
    ).toBe("missing");
  });
});
