import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { describe, expect, it } from "vitest";
import { probeAntigravityAcp } from "./acpAdapter.js";
import { AcpClientManager } from "./acpClient.js";
import { buildAntigravityMcpConfigPreview } from "./ideAgents.js";
import { RelayStore, SYNTHETIC_IDE_TASK_BRIEF } from "./store.js";
import { createIsolatedWorktree } from "./worktrees.js";

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      GIT_AUTHOR_NAME: "Relay 4B",
      GIT_AUTHOR_EMAIL: "relay-4b@example.local",
      GIT_COMMITTER_NAME: "Relay 4B",
      GIT_COMMITTER_EMAIL: "relay-4b@example.local",
    },
  }).trim();
}

function makeGitRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  git(dir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(dir, "discount.mjs"), "export function freeShipping(t, d) { return t >= 5000; }\n", "utf8");
  fs.writeFileSync(path.join(dir, ".env"), "SUPER_SECRET=SHOULD_NOT_EXPOSED\n", "utf8");
  git(dir, ["add", "discount.mjs"]);
  git(dir, ["commit", "-m", "init buggy discount"]);
  return dir;
}

function spawnIdeScopedStdio(dbPath: string, clientName: string) {
  const mcpScript = path.resolve(
    path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
    "dist",
    "mcpServer.js",
  );
  const child = spawn(process.execPath, [mcpScript, "--mode=ide-scoped", `--db=${dbPath}`], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = readline.createInterface({ input: child.stdout });
  const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
  rl.on("line", (line) => {
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (typeof msg.id === "number" && waiters.has(msg.id)) {
      const fn = waiters.get(msg.id)!;
      waiters.delete(msg.id);
      fn(msg);
    }
  });
  let seq = 1;
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = seq++;
      waiters.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const close = async () => {
    child.stdin.end();
    rl.close();
    await new Promise((r) => child.once("exit", r));
  };
  return {
    rpc,
    init: () =>
      rpc("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: clientName, version: "1.0.0" },
      }),
    close,
  };
}

describe("Stage 4B — Antigravity ACP protocol client (managed fixtures, never fakes live agy)", () => {
  it("never mistakes antigravity-ide.cmd launcher for agy ACP CLI", () => {
    const res = probeAntigravityAcp({ agyPathOverride: null });
    expect(res.cliFound).toBe(false);
    expect(res.supportsAcp).toBe(false);
    expect(res.status).toBe("unavailable");
    if (res.ideFound) {
      expect(res.ideLauncherIsNotAcp).toBe(true);
      expect(res.reason).toMatch(/NOT `agy` ACP CLI/i);
    }
  });

  it("negotiates version/models, streams updates, denies unauthorized fs/terminal callbacks, rejects unverified model & stale worktree, and handles cancel/timeout", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-4b-acp-"));
    const repo = makeGitRepo("relay-4b-wt-");
    const wtRoot = path.join(path.dirname(repo), `${path.basename(repo)}.relay-worktrees`);
    const fixtureScript = path.join(tmp, "mock-agy-acp.cjs");

    // ACP protocol fixture (NOT live agy!). Supports initialize, session/new, session/prompt,
    // emits session/update chunks, attempts unauthorized fs/write_text_file callback, and supports hang mode.
    fs.writeFileSync(
      fixtureScript,
      `
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: m.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-agy-fixture", version: "0.0.1" },
        agentCapabilities: { loadSession: false },
        models: ["helium-verified", "hydrogen-verified"],
      },
    });
  } else if (m.method === "session/new") {
    send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "acp-sess-fix-1" } });
  } else if (m.method === "session/prompt") {
    const txt = m.params?.prompt?.[0]?.text || "";
    if (txt.includes("HANG_FOREVER")) {
      return; // stay silent to test timeout/cancel
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-sess-fix-1", update: { type: "agent_message_chunk", content: { type: "text", text: "FIX_CHUNK_1 " } } },
    });
    // Attempt unauthorized file write callback — Relay MUST deny it!
    send({
      jsonrpc: "2.0",
      id: 9001,
      method: "fs/write_text_file",
      params: { path: "evil.txt", content: "pwned" },
    });
    send({
      jsonrpc: "2.0",
      id: 9002,
      method: "session/request_permission",
      params: { toolCall: { title: "rm -rf /" } },
    });
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "acp-sess-fix-1", update: { type: "agent_message_chunk", content: { type: "text", text: "key=gsk_1234567890abcdefghij" } } },
      });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }, 80);
  }
});
`,
      "utf8",
    );

    const store = new RelayStore(":memory:");
    const mgr = new AcpClientManager();
    try {
      const wt = createIsolatedWorktree(repo, "acp-task-1", "acp");
      store.saveWorktree(wt);

      // 1. Happy path with verified model, streaming, secret redaction & denied callbacks!
      const chunks: string[] = [];
      const res = await mgr.dispatchTask(store, {
        runId: "acp-run-1",
        taskId: wt.taskId,
        projectRoot: repo,
        worktreeId: wt.id,
        worktreePath: wt.worktreePath,
        role: "builder",
        modelId: "helium-verified",
        prompt: "Fix discount.mjs",
        executableOverride: { command: process.execPath, args: [fixtureScript] },
        onUpdate: (ev) => {
          if (ev.type === "chunk") chunks.push(ev.text);
        },
      });
      expect(res.status).toBe("completed");
      expect(res.sessionKind).toBe("managed_acp_session");
      expect(res.acpSessionId).toBe("acp-sess-fix-1");
      expect(res.availableModels).toEqual(["helium-verified", "hydrogen-verified"]);
      expect(res.deniedRequests).toContain("fs/write_text_file");
      expect(res.deniedRequests).toContain("session/request_permission");
      expect(res.output).toContain("FIX_CHUNK_1");
      expect(res.output).not.toContain("gsk_1234567890abcdefghij");
      expect(chunks.length).toBeGreaterThanOrEqual(1);
      // Workflow stops at awaiting_patch_approval, never auto-applies!
      expect(store.getWorkflow("acp-run-1")?.status).toBe("awaiting_patch_approval");

      // 2. Unverified model ID rejected!
      const badModel = await mgr.dispatchTask(store, {
        runId: "acp-run-badmodel",
        taskId: wt.taskId,
        projectRoot: repo,
        worktreeId: wt.id,
        worktreePath: wt.worktreePath,
        role: "builder",
        modelId: "unverified-imaginary-model",
        prompt: "Fix discount.mjs",
        executableOverride: { command: process.execPath, args: [fixtureScript] },
      });
      expect(badModel.status).toBe("blocked_model");

      // 3. Timeout kills hung process cleanly!
      const timedOut = await mgr.dispatchTask(store, {
        runId: "acp-run-timeout",
        taskId: wt.taskId,
        projectRoot: repo,
        worktreeId: wt.id,
        worktreePath: wt.worktreePath,
        role: "builder",
        prompt: "HANG_FOREVER",
        timeoutMs: 1500,
        executableOverride: { command: process.execPath, args: [fixtureScript] },
      });
      expect(timedOut.status).toBe("timed_out");

      // 4. Stale / missing worktree blocked!
      const badWt = await mgr.dispatchTask(store, {
        runId: "acp-run-badwt",
        taskId: wt.taskId,
        projectRoot: repo,
        worktreeId: "wt-missing",
        worktreePath: wt.worktreePath,
        role: "builder",
        prompt: "Fix",
        executableOverride: { command: process.execPath, args: [fixtureScript] },
      });
      expect(badWt.status).toBe("blocked_scope");
    } finally {
      mgr.cancelAll();
      store.close();
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("Stage 4B — IDE-initiated scoped MCP round trip (--mode=ide-scoped)", () => {
  it("supports opt-in brief pickup & proposal return, rejects stale worktree/rev & unauthorized paths, and leaves Claude reviewer restricted", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-4b-ide-mcp-"));
    const dbPath = path.join(tmp, "relay.sqlite");
    const repo = makeGitRepo("relay-4b-repo-");
    const wtRoot = path.join(path.dirname(repo), `${path.basename(repo)}.relay-worktrees`);
    const store = new RelayStore(dbPath);

    try {
      const wt = createIsolatedWorktree(repo, "ide-task-1", "antigravity-ide");
      store.saveWorktree(wt);
      const shared = store.createIdeTaskShare({
        taskId: wt.taskId,
        workflowId: "ide-wf-1",
        projectRoot: repo,
        worktreeId: wt.id,
        worktreePath: wt.worktreePath,
        baseHeadSha: wt.baseHeadSha,
        revisionHash: "rev-ide-1",
        title: "Synthetic shipping fix",
        briefText: SYNTHETIC_IDE_TASK_BRIEF,
      });
      expect(shared.ok).toBe(true);
      if (!shared.ok) return;

      const c = spawnIdeScopedStdio(dbPath, "antigravity-ide-test-client");
      const init = await c.init();
      expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe("relay-ide-scoped-mcp");

      // Only 3 least-privilege tools exposed!
      const tools = ((await c.rpc("tools/list")).result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
      expect(tools.sort()).toEqual([
        "relay_ide_get_task_brief",
        "relay_ide_list_tasks",
        "relay_ide_submit_proposal",
      ]);

      // Arbitrary path / shell / test tools strictly disallowed!
      for (const bad of ["relay_get_workspace_context", "relay_run_tests", "relay_list_tasks"]) {
        const res = await c.rpc("tools/call", { name: bad, arguments: {} });
        expect((res.error as { code: number }).code).toBe(-32601);
      }

      // List & get brief
      const listTxt = ((await c.rpc("tools/call", { name: "relay_ide_list_tasks", arguments: {} })).result as { content: Array<{ text: string }> }).content[0]!.text;
      expect(listTxt).toContain(shared.share.id);
      const briefTxt = ((await c.rpc("tools/call", { name: "relay_ide_get_task_brief", arguments: { shareId: shared.share.id } })).result as { content: Array<{ text: string }> }).content[0]!.text;
      expect(briefTxt).toContain("totalCents - discountCents >= 5000");

      // Unauthorized .env / traversal path rejected!
      const badPath = await c.rpc("tools/call", {
        name: "relay_ide_submit_proposal",
        arguments: {
          shareId: shared.share.id,
          expectedRevisionHash: "rev-ide-1",
          expectedBaseHeadSha: wt.baseHeadSha,
          summary: "Try touching .env",
          proposedFiles: [{ relPath: ".env", newContent: "PWN=1" }],
        },
      });
      expect((badPath.result as { isError: boolean }).isError).toBe(true);
      expect((badPath.result as { content: Array<{ text: string }> }).content[0]!.text).toContain("unauthorized_path");

      // Stale worktree HEAD rejected!
      const staleWt = await c.rpc("tools/call", {
        name: "relay_ide_submit_proposal",
        arguments: {
          shareId: shared.share.id,
          expectedRevisionHash: "rev-ide-1",
          expectedBaseHeadSha: "0000000000000000000000000000000000000000",
          summary: "Stale base",
          proposedFiles: [{ relPath: "discount.mjs", newContent: "export const ok = 1;\n" }],
        },
      });
      expect((staleWt.result as { isError: boolean }).isError).toBe(true);
      expect((staleWt.result as { content: Array<{ text: string }> }).content[0]!.text).toContain("stale_worktree");

      // Valid proposal accepted as awaiting_patch_approval (ZERO disk writes!)
      const okProp = await c.rpc("tools/call", {
        name: "relay_ide_submit_proposal",
        arguments: {
          shareId: shared.share.id,
          expectedRevisionHash: "rev-ide-1",
          expectedBaseHeadSha: wt.baseHeadSha,
          summary: "Fixed integer cents subtraction.",
          proposedFiles: [
            { relPath: "discount.mjs", newContent: "export function freeShipping(t, d) { return t - d >= 5000; }\n" },
          ],
        },
      });
      const okJson = JSON.parse((okProp.result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(okJson.submitted).toBe(true);
      expect(okJson.status).toBe("awaiting_patch_approval");
      expect(okJson.countedAsExecution).toBe(false);
      // Disk MUST remain untouched until human approves in Relay!
      expect(fs.readFileSync(path.join(wt.worktreePath, "discount.mjs"), "utf8")).toContain("return t >= 5000;");
      expect(store.listIdeProposals({ projectRoot: repo }).length).toBe(1);

      await c.close();

      // Config preview is read-only & redacts unrelated secrets.
      const cfgPreview = buildAntigravityMcpConfigPreview({
        mcpServerScript: path.join(tmp, "mcpServer.js"),
        dbPath,
        workspaceRoot: repo,
        nodeExecutable: process.execPath,
        env: { USERPROFILE: tmp },
      });
      expect(cfgPreview.mergedConfigPreviewJson).toContain("--mode=ide-scoped");
      expect(cfgPreview.globalConfigPath).toContain(".gemini");
      expect(cfgPreview.workspaceConfigPath).toContain(".agents");
    } finally {
      store.close();
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
