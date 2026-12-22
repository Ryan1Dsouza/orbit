import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildApprovedTestPayload,
  ProjectScopeGuard,
  reconcileRunnerSelection,
  validateApprovalTarget,
  type ApprovedRunnerSpec,
} from "./projectGuard.js";
import { RelayStore } from "./store.js";
import { createWorkerHandler } from "./worker.js";
import { applyApprovedPatch, detectApprovedTestRunners, previewPatch } from "./workspace.js";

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

describe("RELAY-RUNNER-1006 — runner reconciliation, RPC payload wiring & fail-closed stale approval", () => {
  const projectARunners: ApprovedRunnerSpec[] = [
    {
      id: "node-test",
      label: "node --test",
      available: true,
      detectedTestFiles: ["a1.test.mjs", "a2.test.mjs"],
      reason: "Found 2 test files.",
    },
    {
      id: "vitest",
      label: "Local vitest",
      available: true,
      detectedTestFiles: ["a1.test.mjs", "a2.test.mjs"],
      reason: "Found local vitest.",
    },
    {
      id: "node-script",
      label: "Node test script",
      available: true,
      detectedTestFiles: ["a1.test.mjs", "a2.test.mjs"],
      reason: "Select one of 2 approved scripts.",
    },
  ];

  const projectBRunners: ApprovedRunnerSpec[] = [
    {
      id: "node-test",
      label: "node --test",
      available: true,
      detectedTestFiles: ["b.test.mjs"],
      reason: "Found 1 test file.",
    },
    {
      id: "vitest",
      label: "Local vitest",
      available: false,
      detectedTestFiles: [],
      reason: "No local vitest.",
    },
    {
      id: "node-script",
      label: "Node test script",
      available: true,
      detectedTestFiles: ["b.test.mjs"],
      reason: "Select one of 1 approved script.",
    },
  ];

  const emptyRunners: ApprovedRunnerSpec[] = [
    {
      id: "node-test",
      label: "node --test",
      available: true,
      detectedTestFiles: [],
      reason: "0 test files.",
    },
    {
      id: "vitest",
      label: "Local vitest",
      available: false,
      detectedTestFiles: [],
      reason: "No local vitest.",
    },
    {
      id: "node-script",
      label: "Node test script",
      available: false,
      detectedTestFiles: [],
      reason: "No test files.",
    },
  ];

  it("reconciles runner and script selections across project switches and A-B-A transitions", () => {
    const guard = new ProjectScopeGuard();
    const tokA1 = guard.beginProject("C:/work/Project A");
    const recA1 = reconcileRunnerSelection(projectARunners, "node-script", "a2.test.mjs");
    expect(recA1).toMatchObject({ runnerId: "node-script", scriptPath: "a2.test.mjs", changed: false });

    // Switching A -> B MUST drop stale script a2.test.mjs and invalidate tokA1.
    const tokB = guard.beginProject("C:/work/Project B");
    expect(guard.isCurrent(tokA1)).toBe(false);
    expect(guard.isCurrent(tokB)).toBe(true);
    const recBFromScript = reconcileRunnerSelection(projectBRunners, recA1.runnerId, recA1.scriptPath);
    expect(recBFromScript).toMatchObject({ runnerId: "node-script", scriptPath: "b.test.mjs", changed: true });

    // Unavailable vitest in B falls back cleanly to node-test with empty scriptPath.
    const recBFromVitest = reconcileRunnerSelection(projectBRunners, "vitest", "a2.test.mjs");
    expect(recBFromVitest).toMatchObject({ runnerId: "node-test", scriptPath: "", changed: true });

    // Empty project with zero tests disables node-script and falls back to node-test.
    const recEmpty = reconcileRunnerSelection(emptyRunners, "node-script", "b.test.mjs");
    expect(recEmpty).toMatchObject({ runnerId: "node-test", scriptPath: "", changed: true });

    // Rapid A -> B -> A invalidates BOTH tokA1 and tokB; only tokA2 may update UI or approve.
    const tokA2 = guard.beginProject("C:/work/Project A");
    expect(guard.isCurrent(tokA1)).toBe(false);
    expect(guard.isCurrent(tokB)).toBe(false);
    expect(guard.isCurrent(tokA2)).toBe(true);
    expect(
      validateApprovalTarget({
        activeProjectRoot: "C:/work/Project B",
        targetProjectRoot: "C:/work/Project A",
      }).ok,
    ).toBe(false);

    // Switching away from node-script clears scriptPath so old scripts never leak.
    const recCleared = reconcileRunnerSelection(projectARunners, "node-test", "a2.test.mjs");
    expect(recCleared).toMatchObject({ runnerId: "node-test", scriptPath: "", changed: true });
  });

  it("changes RPC payloads based solely on runner/script selection and refuses arbitrary or stale scripts", () => {
    const pNodeTest = buildApprovedTestPayload(projectARunners, "node-test", "a2.test.mjs");
    expect(pNodeTest).toEqual({ ok: true, commandId: "node-test", label: "node --test" });
    expect("scriptRelPath" in pNodeTest && pNodeTest.scriptRelPath).toBeFalsy();

    const pVitest = buildApprovedTestPayload(projectARunners, "vitest", "a2.test.mjs");
    expect(pVitest).toEqual({ ok: true, commandId: "vitest", label: "Local vitest" });

    const pScript1 = buildApprovedTestPayload(projectARunners, "node-script", "a1.test.mjs");
    const pScript2 = buildApprovedTestPayload(projectARunners, "node-script", "a2.test.mjs");
    expect(pScript1).toEqual({ ok: true, commandId: "node-script", scriptRelPath: "a1.test.mjs", label: "node a1.test.mjs" });
    expect(pScript2).toEqual({ ok: true, commandId: "node-script", scriptRelPath: "a2.test.mjs", label: "node a2.test.mjs" });

    // Refuses stale script from another project, traversal, non-test script, empty script, and unavailable runner.
    expect(buildApprovedTestPayload(projectBRunners, "node-script", "a2.test.mjs").ok).toBe(false);
    expect(buildApprovedTestPayload(projectARunners, "node-script", "../evil.test.mjs").ok).toBe(false);
    expect(buildApprovedTestPayload(projectARunners, "node-script", "cli.mjs").ok).toBe(false);
    expect(buildApprovedTestPayload(projectARunners, "node-script", "").ok).toBe(false);
    expect(buildApprovedTestPayload(projectBRunners, "vitest", "").ok).toBe(false);
    expect(buildApprovedTestPayload([], "node-script", "a1.test.mjs").ok).toBe(false);
    expect(buildApprovedTestPayload([], "vitest", "").ok).toBe(false);
  });

  it("fails closed with paused_stale and zero writes when an existing or new file changes on disk after preview", async () => {
    const dir = makeTempDir("relay-r1006-stale-");
    const existingPath = path.join(dir, "math.mjs");
    const newPath = path.join(dir, "extra.mjs");
    fs.writeFileSync(existingPath, "export const v = 1;\n", "utf8");

    // 1. Existing file modified between preview and approval (direct helper).
    const preview1 = previewPatch(dir, [
      { relPath: "math.mjs", expectedSha256: null, newContent: "export const v = 2;\n" },
    ]);
    const baselineSha = preview1.files[0]!.currentSha256;
    expect(baselineSha).toBeTruthy();

    // Simulate external edit after preview.
    fs.writeFileSync(existingPath, "export const v = 99; // user edit\n", "utf8");

    const staleRes = applyApprovedPatch(
      dir,
      [{ relPath: "math.mjs", expectedSha256: baselineSha, newContent: "export const v = 2;\n" }],
      { humanApproved: true },
    );
    expect(staleRes.status).toBe("paused_stale");
    expect(staleRes.filesWritten).toEqual([]);
    expect(staleRes.staleFiles).toEqual(["math.mjs"]);
    expect(fs.readFileSync(existingPath, "utf8")).toBe("export const v = 99; // user edit\n");

    // 2. New file created externally after preview -> worker RPC workspace.applyPatch MUST fail closed.
    const store = new RelayStore(":memory:");
    const handler = createWorkerHandler({ store });
    try {
      const previewRpc = await handler.handleLineAsync(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "workspace.previewPatch",
          params: {
            rootDir: dir,
            edits: [{ relPath: "extra.mjs", expectedSha256: null, newContent: "export const x = 1;\n" }],
          },
        }),
      );
      const previewSha = (
        previewRpc as { result: { files: Array<{ currentSha256: string | null }> } }
      ).result.files[0]!.currentSha256;
      expect(previewSha).toBeNull();

      // External creation before approval.
      fs.writeFileSync(newPath, "export const x = 42; // user created\n", "utf8");

      const applyRpc = await handler.handleLineAsync(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "workspace.applyPatch",
          params: {
            rootDir: dir,
            humanApproved: true,
            edits: [{ relPath: "extra.mjs", expectedSha256: previewSha, newContent: "export const x = 1;\n" }],
          },
        }),
      );
      const applyRes = (
        applyRpc as { result: { status: string; filesWritten: string[]; staleFiles: string[] } }
      ).result;
      expect(applyRes.status).toBe("paused_stale");
      expect(applyRes.filesWritten).toEqual([]);
      expect(applyRes.staleFiles).toEqual(["extra.mjs"]);
      expect(fs.readFileSync(newPath, "utf8")).toBe("export const x = 42; // user created\n");
    } finally {
      store.close();
    }

    // Also verify detectApprovedTestRunners only exposes *.test.{js,mjs,cjs} scripts.
    fs.writeFileSync(path.join(dir, "cli.mjs"), "console.log('not a test');\n", "utf8");
    fs.writeFileSync(path.join(dir, "one.test.mjs"), "import test from 'node:test'; test('1', () => {});\n", "utf8");
    fs.writeFileSync(path.join(dir, "two.test.mjs"), "import test from 'node:test'; test('2', () => {});\n", "utf8");
    const detected = detectApprovedTestRunners(dir).find((r) => r.id === "node-script");
    expect(detected?.available).toBe(true);
    expect(detected?.detectedTestFiles).toEqual(["one.test.mjs", "two.test.mjs"]);
  });

  it("wires buildApprovedTestPayload and runner deps into terminal, apply/repair, and parallel callbacks in App.tsx", () => {
    const appPath = path.resolve(process.cwd(), "..", "desktop", "src", "App.tsx");
    const src = fs.readFileSync(appPath, "utf8");

    const extractCallback = (name: string): string => {
      const start = src.indexOf(`const ${name} = useCallback(`);
      expect(start, `missing ${name}`).toBeGreaterThan(-1);
      const next = src.indexOf("\n  const ", start + 10);
      return src.slice(start, next > start ? next : start + 2500);
    };

    for (const cbName of ["handlePtyRunTests", "handleApproveAndApply", "handleRunParallel"]) {
      const block = extractCallback(cbName);
      expect(block, `${cbName} must call buildApprovedTestPayload`).toContain("buildApprovedTestPayload(");
      expect(block, `${cbName} must send payload.commandId`).toContain("commandId: payload.commandId");
      expect(block, `${cbName} must send payload.scriptRelPath`).toContain("scriptRelPath: payload.scriptRelPath");
      const depsMatch = block.match(/,\s*\[([^\]]+)\]\s*,?\s*\);/);
      expect(depsMatch, `${cbName} missing dependency array`).not.toBeNull();
      const deps = depsMatch![1]!;
      expect(deps, `${cbName} missing availableRunners dep`).toContain("availableRunners");
      expect(deps, `${cbName} missing selectedRunnerId dep`).toContain("selectedRunnerId");
      expect(deps, `${cbName} missing selectedScriptPath dep`).toContain("selectedScriptPath");
    }

    const loadIde = extractCallback("handleLoadIdeProposal");
    expect(loadIde).toContain("projectGuardRef.current.isCurrent(scopeToken)");
    expect(loadIde).toContain("currentByPath.get(f.relPath) ?? null");
  });
});
