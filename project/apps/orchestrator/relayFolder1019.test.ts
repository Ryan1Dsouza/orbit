import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildApprovedTestPayload,
  FolderPickerGuard,
  reconcileRunnerSelection,
  validateAbsoluteFolderPath,
  validateProjectFolderName,
} from "./projectGuard.js";
import { RelayStore } from "./store.js";
import { createWorkerHandler } from "./worker.js";
import {
  applyApprovedPatch,
  detectApprovedTestRunners,
  runApprovedProjectTest,
} from "./workspace.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Best-effort Windows temp cleanup.
    }
  }
});

describe("RELAY-FOLDER-1019 — direct absolute path inputs, picker guard & fresh empty project test approval", () => {
  it("validates absolute Windows, UNC, extended-length, quoted, and POSIX folder paths and rejects relative/malformed paths", () => {
    expect(validateAbsoluteFolderPath('C:\\Projects\\My App')).toEqual({
      ok: true,
      path: "C:\\Projects\\My App",
    });
    expect(validateAbsoluteFolderPath('"C:\\Projects\\Copied Path"')).toEqual({
      ok: true,
      path: "C:\\Projects\\Copied Path",
    });
    expect(validateAbsoluteFolderPath("D:/work/relay")).toEqual({
      ok: true,
      path: "D:/work/relay",
    });
    expect(validateAbsoluteFolderPath("\\\\server\\share\\proj")).toEqual({
      ok: true,
      path: "\\\\server\\share\\proj",
    });
    expect(validateAbsoluteFolderPath("\\\\?\\C:\\Projects\\long")).toEqual({
      ok: true,
      path: "\\\\?\\C:\\Projects\\long",
    });
    expect(validateAbsoluteFolderPath("/tmp/relay-proj")).toEqual({
      ok: true,
      path: "/tmp/relay-proj",
    });

    expect(validateAbsoluteFolderPath("").ok).toBe(false);
    expect(validateAbsoluteFolderPath("   ").ok).toBe(false);
    expect(validateAbsoluteFolderPath("relative/folder").ok).toBe(false);
    expect(validateAbsoluteFolderPath("./here").ok).toBe(false);
    expect(validateAbsoluteFolderPath("C:relative").ok).toBe(false);
    expect(validateAbsoluteFolderPath("C:\\bad*name").ok).toBe(false);
    expect(validateAbsoluteFolderPath("C:\\bad?name").ok).toBe(false);
    expect(validateAbsoluteFolderPath("C:\\bad\nname").ok).toBe(false);
  });

  it("validates new project folder names cleanly", () => {
    expect(validateProjectFolderName("Relay Demo App")).toEqual({
      ok: true,
      name: "Relay Demo App",
    });
    expect(validateProjectFolderName("").ok).toBe(false);
    expect(validateProjectFolderName(".").ok).toBe(false);
    expect(validateProjectFolderName("..").ok).toBe(false);
    expect(validateProjectFolderName("a/b").ok).toBe(false);
    expect(validateProjectFolderName("a\\b").ok).toBe(false);
    expect(validateProjectFolderName("  Relay Demo App  ")).toEqual({
      ok: true,
      name: "Relay Demo App",
    });
    expect(validateProjectFolderName("bad:name").ok).toBe(false);
    expect(validateProjectFolderName("trailing.").ok).toBe(false);
  });

  it("prevents duplicate in-flight pickers and rejects stale dialog responses after manual open/create", () => {
    const picker = new FolderPickerGuard();

    const t1 = picker.begin("open", 1);
    expect(t1).not.toBeNull();
    expect(picker.isActive()).toBe(true);
    expect(picker.getActiveKind()).toBe("open");

    // Duplicate picker MUST be rejected while t1 is stuck behind the window.
    expect(picker.begin("parent", 1)).toBeNull();
    expect(picker.begin("open", 1)).toBeNull();

    // User manually opens/creates a project while t1 is still stuck -> invalidates t1!
    picker.invalidatePending();
    expect(picker.isCurrent(t1!, 1)).toBe(false);
    expect(picker.isActive()).toBe(true);

    // Late resolution from t1 releases lock cleanly, without being accepted as current.
    picker.finish(t1!);
    expect(picker.isActive()).toBe(false);

    // Stale generation check: project switched (gen 1 -> gen 2) while t2 was open.
    const t2 = picker.begin("parent", 1);
    expect(t2).not.toBeNull();
    expect(picker.isCurrent(t2!, 2)).toBe(false);
    picker.finish(t2!);
    expect(picker.isActive()).toBe(false);
  });

  it("allows a fresh empty project to approve and run generated node tests before runners exist", async () => {
    const parent = makeTempDir("relay-f1019-parent-");
    const store = new RelayStore(":memory:");
    const handler = createWorkerHandler({ store });
    try {
      const createResp = await handler.handleLineAsync(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "projects.create",
          params: { parentDir: parent, name: "Empty Fresh App", initGit: false },
        }),
      );
      const created = (
        createResp as {
          result: {
            project: { rootPath: string };
            runners: ReturnType<typeof detectApprovedTestRunners>;
          };
        }
      ).result;
      const rootDir = created.project.rootPath;

      // Before any files/tests exist:
      // 1. Even with empty runners array [], node-test approval payload succeeds!
      expect(buildApprovedTestPayload([], "node-test", "")).toEqual({
        ok: true,
        commandId: "node-test",
        label: "node --test",
      });
      // 2. With scanned empty-project runners, node-test is available (0 files), node-script is unavailable.
      expect(created.runners.find((r) => r.id === "node-test")?.available).toBe(true);
      expect(created.runners.find((r) => r.id === "node-test")?.detectedTestFiles).toEqual([]);
      expect(created.runners.find((r) => r.id === "node-script")?.available).toBe(false);
      // 3. Stale node-script from a previous project reconciles cleanly to node-test.
      expect(reconcileRunnerSelection(created.runners, "node-script", "old.test.mjs")).toMatchObject({
        runnerId: "node-test",
        scriptPath: "",
        changed: true,
      });
      const payload = buildApprovedTestPayload(created.runners, "node-test", "");
      expect(payload).toEqual({ ok: true, commandId: "node-test", label: "node --test" });

      // 4. Approve generated module + node:test file into the empty folder, then execute node --test.
      const applyRes = applyApprovedPatch(
        rootDir,
        [
          {
            relPath: "calc.mjs",
            expectedSha256: null,
            newContent: "export function add(a, b) { return a + b; }\n",
          },
          {
            relPath: "calc.test.mjs",
            expectedSha256: null,
            newContent:
              "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './calc.mjs';\ntest('adds ints', () => { assert.equal(add(2, 3), 5); });\n",
          },
        ],
        { humanApproved: true },
      );
      expect(applyRes.status).toBe("applied");

      const testRes = await runApprovedProjectTest(rootDir, {
        commandId: payload.ok ? payload.commandId : "node-test",
      });
      expect(testRes.passed).toBe(true);
      expect(testRes.exitCode).toBe(0);

      // 5. After apply, refreshing runners exposes calc.test.mjs under node-script!
      const afterRunners = detectApprovedTestRunners(rootDir);
      expect(afterRunners.find((r) => r.id === "node-script")?.available).toBe(true);
      expect(afterRunners.find((r) => r.id === "node-script")?.detectedTestFiles).toEqual(["calc.test.mjs"]);
    } finally {
      store.close();
    }
  });

  it("wires direct path inputs, distinct Open/Create buttons, non-blocking manual actions and picker invalidation in App.tsx", () => {
    const appPath = path.resolve(process.cwd(), "..", "desktop", "src", "App.tsx");
    const src = fs.readFileSync(appPath, "utf8");

    expect(src).toContain('aria-label="Open project absolute path"');
    expect(src).toContain('aria-label="New project parent absolute path"');
    expect(src).toContain("pickerGuardRef.current.begin(\"open\"");
    expect(src).toContain("pickerGuardRef.current.begin(\"parent\"");
    expect(src).toContain("pickerGuardRef.current.invalidatePending()");
    expect(src).toContain("validateAbsoluteFolderPath");
    expect(src).toContain("validateProjectFolderName");
    expect(src).toContain("disabled={!inTauri || openProjectBusy}");
    expect(src).toContain("disabled={!inTauri || createProjectBusy}");
    expect(src).toContain("disabled={!inTauri || pickerBusy !== null}");
    // Manual path inputs and Open/Create buttons must NEVER be disabled by pickerBusy.
    expect(src).not.toMatch(/openProjectBusy\s*\|\|\s*pickerBusy/);
    expect(src).not.toMatch(/createProjectBusy\s*\|\|\s*pickerBusy/);
  });
});
