import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RelayStore } from "./store.js";
import { buildDefaultTeamConfig, extractProposedFileEdits, TeamOrchestrator } from "./teamEngine.js";
import { applyApprovedPatch, rollbackPatch, runApprovedProjectTest } from "./workspace.js";
import {
  applyApprovedWorktreeToMain,
  buildCombinedCandidate,
  createIsolatedWorktree,
  detectWorktreeConflicts,
  getWorktreeDiff,
  safeRemoveWorktree,
} from "./worktrees.js";

const temps: string[] = [];
const stores: RelayStore[] = [];

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relay-audit-")));
  temps.push(dir);
  return dir;
}
function put(root: string, rel: string, body: string | Buffer): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
}
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Relay Test", "-c", "user.email=relay-test@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
function repo(files: Record<string, string | Buffer>): string {
  const dir = tempDir();
  git(dir, "init", "-b", "main");
  git(dir, "config", "core.autocrlf", "false");
  for (const [rel, body] of Object.entries(files)) put(dir, rel, body);
  git(dir, "add", ".");
  git(dir, "commit", "-m", "base");
  return dir;
}
function memoryStore(): RelayStore {
  const s = new RelayStore(":memory:");
  stores.push(s);
  return s;
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of temps.splice(0)) {
    fs.rmSync(`${d}.relay-worktrees`, { recursive: true, force: true });
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("worktree change set", { timeout: 30_000 }, () => {
  it("lists individual new files inside new folders, and names with spaces or accents", () => {
    const wt = createIsolatedWorktree(repo({ "a.mjs": "1\n" }), "t", "w");
    put(wt.worktreePath, "src/lib/new.mjs", "export {};\n");
    put(wt.worktreePath, "my notes.md", "hi\n");
    put(wt.worktreePath, "café.md", "hi\n");
    expect(getWorktreeDiff(wt).changedFiles).toEqual(["café.md", "my notes.md", "src/lib/new.mjs"].sort());
  });

  it("includes work an agent already committed on its branch, and keeps that worktree", () => {
    const wt = createIsolatedWorktree(repo({ "a.mjs": "1\n" }), "t", "w");
    put(wt.worktreePath, "a.mjs", "2\n");
    git(wt.worktreePath, "commit", "-am", "agent commit");
    expect(getWorktreeDiff(wt).changedFiles).toEqual(["a.mjs"]);
    expect(safeRemoveWorktree(wt).removed).toBe(false);
  });

  it("reports both sides of a rename", () => {
    const wt = createIsolatedWorktree(repo({ "old.mjs": "export const v = 1;\n" }), "t", "w");
    git(wt.worktreePath, "mv", "old.mjs", "new.mjs");
    expect(getWorktreeDiff(wt).changedFiles).toEqual(["new.mjs", "old.mjs"]);
  });

  it("detects two writers creating the same file in a new folder", () => {
    const r = repo({ "a.mjs": "1\n" });
    const a = createIsolatedWorktree(r, "t", "a");
    const b = createIsolatedWorktree(r, "t", "b");
    put(a.worktreePath, "src/x.mjs", "A\n");
    put(b.worktreePath, "src/x.mjs", "B\n");
    expect(detectWorktreeConflicts([a, b]).overlappingFiles).toEqual(["src/x.mjs"]);
  });

  it("combines and merges nested new files, deletions and binary files exactly", () => {
    const r = repo({ "a.mjs": "1\n", "dead.mjs": "x\n" });
    const wt = createIsolatedWorktree(r, "t", "w");
    const bytes = Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x00, 0x80]);
    put(wt.worktreePath, "src/x.mjs", "X\n");
    put(wt.worktreePath, "logo.png", bytes);
    fs.unlinkSync(path.join(wt.worktreePath, "dead.mjs"));
    const c = buildCombinedCandidate(r, [wt]);
    const res = applyApprovedWorktreeToMain(r, c.candidatePath!, c.includedFiles, c.baseHeadSha, { humanApproved: true });
    expect(res.status).toBe("applied");
    expect(res.appliedFiles.sort()).toEqual(["dead.mjs", "logo.png", "src/x.mjs"]);
    expect(read(r, "src/x.mjs")).toBe("X\n");
    expect(fs.existsSync(path.join(r, "dead.mjs"))).toBe(false);
    expect(fs.readFileSync(path.join(r, "logo.png")).equals(bytes)).toBe(true);
  });

  it("never overwrites the user's own untracked file inside an untracked folder", () => {
    const r = repo({ "a.mjs": "1\n" });
    const wt = createIsolatedWorktree(r, "t", "w");
    put(wt.worktreePath, "src/x.mjs", "AGENT\n");
    put(r, "src/x.mjs", "USER\n");
    const res = applyApprovedWorktreeToMain(r, wt.worktreePath, ["src/x.mjs"], wt.baseHeadSha, { humanApproved: true });
    expect(res.status).toBe("paused_dirty_overlap");
    expect(read(r, "src/x.mjs")).toBe("USER\n");
  });
});

describe("patch safety", () => {
  it("rollback keeps edits the user made after the patch was applied", () => {
    const dir = tempDir();
    put(dir, "a.mjs", "old\n");
    const res = applyApprovedPatch(
      dir,
      [
        { relPath: "a.mjs", expectedSha256: extractProposedFileEdits("```js path=a.mjs\nnew\n```", dir).edits[0]!.expectedSha256, newContent: "new\n" },
        { relPath: "b.mjs", expectedSha256: null, newContent: "new\n" },
      ],
      { humanApproved: true },
    );
    put(dir, "a.mjs", "user edit\n");
    const rb = rollbackPatch(res.rollbackSnapshot!);
    expect(read(dir, "a.mjs")).toBe("user edit\n");
    expect(rb.skipped).toEqual(["a.mjs"]);
    expect(rb.removed).toEqual(["b.mjs"]);
  });

  it("can propose an edit to a file beyond the context scan limits of a large checkout", () => {
    const dir = tempDir();
    for (let i = 0; i < 130; i++) put(dir, `a${String(i).padStart(3, "0")}.mjs`, "x\n");
    put(dir, "z/1/2/3/4/5/6/deep.mjs", "old\n");
    const { edits } = extractProposedFileEdits("```js path=z/1/2/3/4/5/6/deep.mjs\nnew\n```", dir);
    expect(applyApprovedPatch(dir, edits, { humanApproved: true }).status).toBe("applied");
  });

  it.each([
    ["is empty", "export {};\n"],
    ["only skips", 'import test from "node:test";\ntest.skip("x", () => {});\n'],
  ])("does not pass node --test when the only test file %s", async (_label, body) => {
    const dir = tempDir();
    put(dir, "a.test.mjs", body);
    const res = await runApprovedProjectTest(dir, { commandId: "node-test" });
    expect(res.exitCode).toBe(0);
    expect(res.passed).toBe(false);
  });

  it("does not pass a node:test script that registers no tests", async () => {
    const dir = tempDir();
    put(dir, "empty.test.mjs", "export {};\n");
    const res = await runApprovedProjectTest(dir, { commandId: "node-script", scriptRelPath: "empty.test.mjs" });
    expect(res.exitCode).toBe(0);
    expect(res.passed).toBe(false);
  });
});

const TEMP_OK = "export const toFahrenheit = (c) => c * 9 / 5 + 32;\n";
const tempTest = (spec: string, body = `for (const [c, f] of [[0, 32], [100, 212], [-40, -40]]) test("c " + c, () => assert.equal(toFahrenheit(c), f));`) =>
  `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { toFahrenheit } from "${spec}";\n${body}\n`;
const fence = (rel: string, body: string) => "```js path=" + rel + "\n" + body + "```\n";

async function repairWith(files: Record<string, string>, ...replies: string[]) {
  const dir = tempDir();
  const orch = new TeamOrchestrator({
    fetchFn: async () => new Response(JSON.stringify({ message: { content: replies.shift() ?? "no edits" } }), { status: 200 }),
    loaderOptions: { env: {}, allowDotEnv: false },
  });
  const cfg = buildDefaultTeamConfig();
  cfg.builder = { ...cfg.builder, primary: { provider: "ollama", modelId: "qwen3.5:4b" }, fallbacks: [] };
  const res = await orch.applyAndRepairWorkspace(memoryStore(), {
    runId: "rep-1",
    rootDir: dir,
    goal: "Create temp.mjs exporting toFahrenheit(c) and temp.test.mjs importing ./temp.mjs",
    edits: Object.entries(files).map(([relPath, newContent]) => ({ relPath, expectedSha256: null, newContent })),
    humanApproved: true,
    teamConfig: cfg,
  });
  return { dir, res };
}

describe("automatic repair stays inside the approved change", () => {
  it("refuses a duplicate sibling module, then accepts the corrected import", async () => {
    const { dir, res } = await repairWith(
      { "temp.mjs": TEMP_OK, "temp.test.mjs": tempTest("./temp.mjs.js") },
      fence("temp.mjs.js", TEMP_OK),
      fence("temp.test.mjs", tempTest("./temp.mjs")),
    );
    expect(fs.readdirSync(dir).sort()).toEqual(["temp.mjs", "temp.test.mjs"]);
    expect(res.status).toBe("passed");
    expect(res.repairNotes.join("\n")).toMatch(/temp\.mjs\.js/);
    // The canonical module is what the repaired test exercises.
    put(dir, "temp.mjs", "export const toFahrenheit = () => 1;\n");
    expect((await runApprovedProjectTest(dir, { commandId: "node-test" })).passed).toBe(false);
  });

  it.each([
    ["drops a case", tempTest("./temp.mjs", `test("c 0", () => assert.equal(toFahrenheit(0), 32));`)],
    ["changes an expected value", tempTest("./temp.mjs").replace("[0, 32]", "[0, 0]")],
    ["skips the tests", tempTest("./temp.mjs").replace("test(\"c \"", "test.skip(\"c \"")],
  ])("refuses a repair that %s", async (_label, weakened) => {
    const broken = "export const toFahrenheit = (c) => c;\n";
    const { dir, res } = await repairWith({ "temp.mjs": broken, "temp.test.mjs": tempTest("./temp.mjs") }, fence("temp.test.mjs", weakened));
    expect(res.status).toBe("failed");
    expect(read(dir, "temp.test.mjs")).toBe(tempTest("./temp.mjs"));
  });

  it("still repairs a genuine implementation bug", async () => {
    const { res } = await repairWith(
      { "temp.mjs": "export const toFahrenheit = (c) => c;\n", "temp.test.mjs": tempTest("./temp.mjs") },
      fence("temp.mjs", TEMP_OK),
    );
    expect(res.status).toBe("passed");
  });
});
