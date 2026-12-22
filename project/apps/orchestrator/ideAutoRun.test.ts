import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AcpRunRequest, AcpRunResult } from "./acpClient.js";
import { discoverAgents } from "./discovery.js";
import { IdeAutoRunner } from "./ideAutoRun.js";
import { RelayStore } from "./store.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function setup(reply: Partial<AcpRunResult> | ((req: AcpRunRequest) => Partial<AcpRunResult>)) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-autorun-"));
  dirs.push(root);
  fs.writeFileSync(path.join(root, "game.mjs"), "export const a = 1;\n");
  fs.writeFileSync(path.join(root, ".env"), "SECRET_THING=do-not-send\n");
  const store = new RelayStore(":memory:");
  const made = store.createIdeTaskShare({ taskId: "t", workflowId: "w", projectRoot: root, revisionHash: "r", title: "Scoreboard", briefText: "Add a scoreboard" });
  if (!made.ok) throw new Error(made.error);
  const seen: AcpRunRequest[] = [];
  const runner = new IdeAutoRunner(async (_s, req) => {
    seen.push(req);
    return { status: "completed", output: "", error: null, ...(typeof reply === "function" ? reply(req) : reply) } as AcpRunResult;
  });
  return { root, store, share: made.share, seen, runner };
}
const files = (...f: object[]) => ({ output: JSON.stringify({ summary: "Added it", files: f }) });

describe("background Antigravity runs", () => {
  it("stores the answer as a proposal and leaves the project untouched", async () => {
    const t = setup(files({ relPath: "game.mjs", newContent: "// ```js\nexport const a = 2;\n" }));
    await t.runner.start(t.store, t.share.id).done;
    expect(t.runner.status()[t.share.id]).toMatchObject({ state: "received" });
    expect(t.store.listIdeProposals({ projectRoot: t.root })[0]).toMatchObject({ status: "awaiting_patch_approval", proposedFiles: [{ relPath: "game.mjs", newContent: "// ```js\nexport const a = 2;\n" }] });
    expect(fs.readFileSync(path.join(t.root, "game.mjs"), "utf8")).toBe("export const a = 1;\n");
    expect(t.seen[0]!.prompt).toContain("export const a = 1;");
    expect(t.seen[0]!.prompt).not.toContain("do-not-send");
    expect(t.seen[0]!.worktreePath).not.toBe(t.root);
    expect(fs.existsSync(t.seen[0]!.worktreePath)).toBe(false);
  });

  it.each([
    ["a path outside the project", files({ relPath: "../evil.mjs", newContent: "x" })],
    ["no files", files()],
    ["an answer that is not code", { output: "Sorry, I cannot." }],
    ["a failed session", { status: "failed" as const, error: "Not signed in." }],
  ])("stores nothing for %s", async (_name, reply) => {
    const t = setup(reply);
    await t.runner.start(t.store, t.share.id).done;
    expect(t.runner.status()[t.share.id]!.state).toBe("failed");
    expect(t.store.listIdeProposals({ projectRoot: t.root })).toEqual([]);
  });

  it("drops the code when the task was revoked meanwhile, and refuses to run it again", async () => {
    const t = setup(() => (t.store.revokeIdeTaskShare(t.share.id, t.root), files({ relPath: "a.mjs", newContent: "x" })));
    await t.runner.start(t.store, t.share.id).done;
    expect(t.store.listIdeProposals({ projectRoot: t.root })).toEqual([]);
    expect(t.runner.start(t.store, t.share.id).ok).toBe(false);
  });

  it("finds agy in its own install folder when PATH does not list it", () => {
    const exe = "C:\\Users\\x\\.gemini\\bin\\agy.exe";
    const found = discoverAgents({ platform: "win32", env: { USERPROFILE: "C:\\Users\\x", PATH: "C:\\none" }, fs: { isFile: (p: string) => p === exe, isExecutable: () => false } as never });
    expect(found.agents.find((a) => a.id === "agy")).toMatchObject({ cliStatus: "detected", executablePath: exe });
  });
});
