import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectScopeGuard, validateApprovalTarget } from "./projectGuard.js";
import { RelayStore } from "./store.js";
import { createWorkerHandler } from "./worker.js";
import { detectApprovedTestRunners } from "./workspace.js";
import { initEmptyGitRepoWithBaselineCommit, inspectGitRepo } from "./worktrees.js";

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

describe("RELAY-CRITICAL-1000 — New project Git init, project isolation guard & approved runners", () => {
  it("supports plain folder mode and explicit opt-in Git init with spaces, rejects collisions & invalid names, and refuses existing/parent/non-empty/unborn folders", async () => {
    const parent = makeTempDir("relay-c1000-parent-");
    const store = new RelayStore(":memory:");
    const handler = createWorkerHandler({ store });

    try {
      // 1. Plain folder mode (initGit omitted / false)
      const plain = await handler.handleLineAsync(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "projects.create",
          params: { parentDir: parent, name: "Plain Folder", initGit: false },
        }),
      );
      const plainRes = (plain as { result: { gitInfo: { isGitRepo: boolean; headSha: null } } }).result;
      expect(plainRes.gitInfo.isGitRepo).toBe(false);
      expect(plainRes.gitInfo.headSha).toBeNull();

      // 2. Existing target collision MUST be rejected (never silently reuse!)
      const collision = await handler.handleLineAsync(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "projects.create",
          params: { parentDir: parent, name: "Plain Folder", initGit: true },
        }),
      );
      expect((collision as { error?: { message: string } }).error?.message).toMatch(/already exists/i);

      // 3. Path traversal / reserved Windows characters rejected
      const badName = await handler.handleLineAsync(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "projects.create",
          params: { parentDir: parent, name: "../escape", initGit: true },
        }),
      );
      expect((badName as { error?: { message: string } }).error?.message).toMatch(/invalid project folder name/i);

      // 4. Explicit opt-in Git init on fresh project WITH SPACES -> ready for worktrees immediately!
      const created = await handler.handleLineAsync(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "projects.create",
          params: { parentDir: parent, name: "My Relay App", initGit: true },
        }),
      );
      const cRes = (created as {
        result: {
          project: { rootPath: string };
          gitInfo: { isGitRepo: boolean; isUnbornHead: boolean; headSha: string | null };
          gitInit: { ok: boolean; status: string };
        };
      }).result;
      expect(cRes.gitInit.ok).toBe(true);
      expect(cRes.gitInit.status).toBe("initialized");
      expect(cRes.gitInfo.isGitRepo).toBe(true);
      expect(cRes.gitInfo.isUnbornHead).toBe(false);
      expect(cRes.gitInfo.headSha).toMatch(/^[0-9a-f]{40}$/);

      // Re-initializing an existing Git repo MUST refuse.
      const reinit = initEmptyGitRepoWithBaselineCommit(cRes.project.rootPath);
      expect(reinit.ok).toBe(false);
      expect(reinit.status).toBe("already_git_repo");

      // Nesting inside a parent Git repo MUST refuse.
      const nestedDir = path.join(cRes.project.rootPath, "sub-empty");
      fs.mkdirSync(nestedDir);
      const nested = initEmptyGitRepoWithBaselineCommit(nestedDir);
      expect(nested.ok).toBe(false);
      expect(nested.status).toBe("parent_git_repo");

      // Non-empty plain folder MUST refuse (never stages user files).
      const nonEmpty = path.join(parent, "Non Empty");
      fs.mkdirSync(nonEmpty);
      fs.writeFileSync(path.join(nonEmpty, "USER_FILE.txt"), "keep\n", "utf8");
      const neRes = initEmptyGitRepoWithBaselineCommit(nonEmpty);
      expect(neRes.ok).toBe(false);
      expect(neRes.status).toBe("not_empty");

      // Unborn HEAD (git init without commit) detected explicitly and never auto-committed!
      const unborn = path.join(parent, "Unborn Repo");
      fs.mkdirSync(unborn);
      execFileSync("git", ["init", "-b", "main"], { cwd: unborn, windowsHide: true });
      const unbornInfo = inspectGitRepo(unborn);
      expect(unbornInfo.isGitRepo).toBe(true);
      expect(unbornInfo.isUnbornHead).toBe(true);
      expect(unbornInfo.headSha).toBeNull();
      const unbornInit = initEmptyGitRepoWithBaselineCommit(unborn);
      expect(unbornInit.ok).toBe(false);
      expect(unbornInit.status).toBe("already_git_repo");
      expect(unbornInit.message).toMatch(/unborn HEAD/i);
    } finally {
      store.close();
    }
  }, 15_000);

  it("gates stale project async updates across rapid A-B-A switches and rejects cross-root/stale approvals", () => {
    const guard = new ProjectScopeGuard();
    const tokA1 = guard.beginProject("C:/work/Project A");
    expect(guard.isCurrent(tokA1)).toBe(true);

    // User switches to Project B -> late A1 response MUST be rejected!
    const tokB = guard.beginProject("C:/work/Project B");
    expect(guard.isCurrent(tokA1)).toBe(false);
    expect(guard.isCurrent(tokB)).toBe(true);

    // User rapidly switches back to A -> BOTH A1 and B tokens MUST be rejected! Only A2 is current!
    const tokA2 = guard.beginProject("C:/work/Project A");
    expect(guard.isCurrent(tokA1)).toBe(false);
    expect(guard.isCurrent(tokB)).toBe(false);
    expect(guard.isCurrent(tokA2)).toBe(true);

    // Cross-root and revision-mismatch approvals MUST fail closed.
    expect(
      validateApprovalTarget({
        activeProjectRoot: "C:/work/Project B",
        targetProjectRoot: "C:/work/Project A",
      }).ok,
    ).toBe(false);
    expect(
      validateApprovalTarget({
        activeProjectRoot: "C:/work/Project A",
        targetProjectRoot: "C:/work/Project A",
        expectedRevision: "rev-old",
        currentRevision: "rev-new",
      }).ok,
    ).toBe(false);
    expect(
      validateApprovalTarget({
        activeProjectRoot: "C:/work/Project A",
        targetProjectRoot: "c:\\work\\project a\\",
        expectedRevision: "rev-same",
        currentRevision: "rev-same",
      }).ok,
    ).toBe(true);
  });

  it("detects approved fixed-argv test runners honestly without allowing arbitrary commands", () => {
    const dir = makeTempDir("relay-c1000-runners-");
    const emptyRunners = detectApprovedTestRunners(dir);
    expect(emptyRunners.find((r) => r.id === "node-test")?.available).toBe(true);
    expect(emptyRunners.find((r) => r.id === "node-test")?.detectedTestFiles).toEqual([]);
    expect(emptyRunners.find((r) => r.id === "vitest")?.available).toBe(false);
    expect(emptyRunners.find((r) => r.id === "node-script")?.available).toBe(false);

    fs.writeFileSync(path.join(dir, "math.test.mjs"), "import test from 'node:test'; test('ok', () => {});\n");
    const withTest = detectApprovedTestRunners(dir);
    expect(withTest.find((r) => r.id === "node-script")?.available).toBe(true);
    expect(withTest.find((r) => r.id === "node-script")?.detectedTestFiles).toEqual(["math.test.mjs"]);
  });
});
