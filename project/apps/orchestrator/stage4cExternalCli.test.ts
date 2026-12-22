import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { describe, expect, it } from "vitest";
import { findExecutableOnPath, resolveOfficialCliLaunch, type DiscoveryFsAdapter } from "./discovery.js";
import { ExternalCliRunner } from "./externalCliRunner.js";
import type { OpenCodeRunner } from "./opencode.js";
import { RelayStore } from "./store.js";
import { buildDefaultTeamConfig, TeamOrchestrator, type TeamEvent } from "./teamEngine.js";
import { runApprovedProjectTest } from "./workspace.js";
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
      GIT_AUTHOR_NAME: "Relay 4C",
      GIT_AUTHOR_EMAIL: "relay-4c@example.local",
      GIT_COMMITTER_NAME: "Relay 4C",
      GIT_COMMITTER_EMAIL: "relay-4c@example.local",
    },
  }).trim();
}

function makeMemFs(files: string[]): DiscoveryFsAdapter {
  const norm = (p: string) => p.toLowerCase().replaceAll("\\", "/");
  const set = new Set(files.map(norm));
  return {
    isFile: (p) => set.has(norm(p)),
    isDirectory: () => false,
    isExecutable: (p) => set.has(norm(p)),
    listDir: () => [],
  };
}

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-4c-repo-"));
  git(dir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(dir, "add.mjs"), "export function add(a, b) { return a; }\n", "utf8");
  fs.writeFileSync(
    path.join(dir, "add.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { add } from "./add.mjs";
test("adds", () => assert.equal(add(2, 3), 5));
`,
    "utf8",
  );
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "init buggy add"]);
  return dir;
}

describe("Stage 4C — Windows .ps1 shim discovery & official binary resolution", () => {
  it("detects codex.ps1 / opencode.ps1 and resolves safely to official binary/JS entrypoints without shell", () => {
    const npmDir = "C:\\Users\\dev\\AppData\\Roaming\\npm";
    const codexPs1 = `${npmDir}\\codex.ps1`;
    const codexJs = `${npmDir}\\node_modules\\@openai\\codex\\bin\\codex.js`;
    const ocPs1 = `${npmDir}\\opencode.ps1`;
    const ocExe = `${npmDir}\\node_modules\\@opencode\\cli\\bin\\opencode.exe`;
    const fsMem = makeMemFs([codexPs1, codexJs, ocPs1, ocExe]);

    const foundCx = findExecutableOnPath("codex", { PATH: npmDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" }, "win32", fsMem);
    expect(foundCx).toEqual({ executablePath: codexPs1, resolvedVia: "ps1" });
    const launchCx = resolveOfficialCliLaunch("codex", codexPs1, { platform: "win32", env: {}, fs: fsMem, nodeExecutable: "C:\\Program Files\\nodejs\\node.exe" });
    expect(launchCx.resolutionKind).toBe("node_entrypoint");
    expect(launchCx.command).toBe("C:\\Program Files\\nodejs\\node.exe");
    expect(launchCx.prefixArgs).toEqual([codexJs]);

    const foundOc = findExecutableOnPath("opencode", { PATH: npmDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" }, "win32", fsMem);
    expect(foundOc).toEqual({ executablePath: ocPs1, resolvedVia: "ps1" });
    const launchOc = resolveOfficialCliLaunch("opencode", ocPs1, { platform: "win32", env: {}, fs: fsMem });
    expect(launchOc.resolutionKind).toBe("direct_exe");
    expect(launchOc.command).toBe(ocExe);

    expect(resolveOfficialCliLaunch("claude-cli", null, { platform: "win32", fs: fsMem }).resolutionKind).toBe("missing");
  });
});

describe("Stage 4C — Permission-gated external CLI runner (fixtures & fail-closed checks)", () => {
  it("fails closed by default, honors OpenCode cooldown, rejects bad worktree, and runs Codex/Claude fixtures cleanly", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-4c-fix-"));
    const repo = makeRepo();
    const wtRoot = path.join(path.dirname(repo), `${path.basename(repo)}.relay-worktrees`);
    const codexFix = path.join(tmp, "mock-codex.cjs");
    const claudeFix = path.join(tmp, "mock-claude.cjs");

    fs.writeFileSync(
      codexFix,
      `
const mode = process.argv[2] || "";
if (mode === "hang") { setTimeout(() => {}, 10000); return; }
process.stdout.write(JSON.stringify({ item: { text: "Fix ready key=gsk_1234567890abcdefghij\\n\`\`\`js path=add.mjs\\nexport function add(a, b) { return a + b; }\\n\`\`\`" } }) + "\\n");
`,
      "utf8",
    );
    fs.writeFileSync(
      claudeFix,
      `
process.stdout.write(JSON.stringify({ result: "CLAUDE_PLAN_OK secret=sk-abcdefghijkl123456" }) + "\\n");
`,
      "utf8",
    );

    const store = new RelayStore(":memory:");
    const cooldownOc = {
      getRuntimeStatus: () => ({
        state: "cooldown" as const,
        version: "opencode v2.6.6",
        lastCheckedAt: new Date().toISOString(),
        cooldownUntilMs: Date.now() + 60_000,
        lastError: "HTTP 429 free-limit",
        freeModelCount: 9,
        pricingVerified: false,
      }),
      runPrompt: async () => {
        throw new Error("MUST NOT RETRY DURING COOLDOWN");
      },
    } as unknown as OpenCodeRunner;

    const runner = new ExternalCliRunner(cooldownOc);
    try {
      const wt = createIsolatedWorktree(repo, "cli-task-1", "codex");
      store.saveWorktree(wt);

      // 1. Fail closed by default — Codex MUST NOT spawn without explicit user opt-in!
      const denied = await runner.run(store, {
        runId: "cx-denied-1",
        taskId: wt.taskId,
        projectRoot: repo,
        worktreeId: wt.id,
        worktreePath: wt.worktreePath,
        role: "builder",
        provider: "codex",
        modelId: "codex-exec",
        prompt: "Fix add.mjs",
        pinned: true,
        fixtureOverride: { command: process.execPath, args: [codexFix], label: "mock-codex" },
      });
      expect(denied.status).toBe("blocked_policy_gate");
      expect(denied.spawned).toBe(false);
      expect(denied.pinned).toBe(true);

      // 2. OpenCode cooldown MUST block retry!
      const cool = await runner.run(store, {
        runId: "oc-cool-1",
        taskId: wt.taskId,
        projectRoot: repo,
        worktreeId: wt.id,
        worktreePath: wt.worktreePath,
        role: "reviewer",
        provider: "opencode",
        modelId: "opencode/deepseek-v4.1-flash-free",
        prompt: "Review add.mjs",
      });
      expect(cool.status).toBe("cooldown");
      expect(cool.spawned).toBe(false);

      // 3. Disposable Codex JSONL fixture with explicit opt-in -> streams, redacts, extracts proposal, NEVER writes disk!
      const chunks: string[] = [];
      const cxOk = await runner.run(store, {
        runId: "cx-fix-1",
        taskId: wt.taskId,
        projectRoot: repo,
        worktreeId: wt.id,
        worktreePath: wt.worktreePath,
        role: "builder",
        provider: "codex",
        modelId: "codex-exec",
        prompt: "Fix add.mjs",
        userOptInPaidOrSubscription: true,
        fixtureOverride: { command: process.execPath, args: [codexFix], label: "mock-codex" },
        onChunk: (c) => chunks.push(c),
      });
      expect(cxOk.status).toBe("awaiting_patch_approval");
      expect(cxOk.executionSource).toBe("fixture");
      expect(cxOk.spawned).toBe(true);
      expect(cxOk.output).not.toContain("gsk_1234567890abcdefghij");
      expect(cxOk.proposedFiles[0]?.relPath).toBe("add.mjs");
      expect(fs.readFileSync(path.join(wt.worktreePath, "add.mjs"), "utf8")).toContain("return a;"); // untouched!
      // Independent test on unedited worktree is RED; applying approved edit makes it GREEN!
      expect((await runApprovedProjectTest(wt.worktreePath, { commandId: "node-test" })).passed).toBe(false);
      fs.writeFileSync(path.join(wt.worktreePath, "add.mjs"), cxOk.proposedFiles[0]!.newContent, "utf8");
      expect((await runApprovedProjectTest(wt.worktreePath, { commandId: "node-test" })).passed).toBe(true);

      // 4. Disposable Claude Code stream-json fixture -> redacted output attributed honestly!
      const ccOk = await runner.run(store, {
        runId: "cc-fix-1",
        taskId: wt.taskId,
        projectRoot: repo,
        worktreeId: wt.id,
        worktreePath: wt.worktreePath,
        role: "reviewer",
        provider: "claude-code",
        modelId: "sonnet",
        prompt: "Review add.mjs",
        userOptInPaidOrSubscription: true,
        fixtureOverride: { command: process.execPath, args: [claudeFix], label: "mock-claude" },
      });
      expect(ccOk.status).toBe("completed");
      expect(ccOk.output).toContain("CLAUDE_PLAN_OK");
      expect(ccOk.output).not.toContain("sk-abcdefghijkl123456");

      // 5. Timeout kills hung fixture cleanly!
      const cxTimeout = await runner.run(store, {
        runId: "cx-timeout-1",
        taskId: wt.taskId,
        projectRoot: repo,
        worktreeId: wt.id,
        worktreePath: wt.worktreePath,
        role: "builder",
        provider: "codex",
        modelId: "codex-exec",
        prompt: "Hang",
        userOptInPaidOrSubscription: true,
        timeoutMs: 1500,
        fixtureOverride: { command: process.execPath, args: [codexFix, "hang"], label: "mock-codex-hang" },
      });
      expect(cxTimeout.status).toBe("timed_out");

      // 6. Stale/missing worktree blocked!
      const badWt = await runner.run(store, {
        runId: "cx-badwt-1",
        taskId: wt.taskId,
        projectRoot: repo,
        worktreeId: "wt-missing",
        worktreePath: wt.worktreePath,
        role: "builder",
        provider: "codex",
        modelId: "codex-exec",
        prompt: "Fix",
        userOptInPaidOrSubscription: true,
      });
      expect(badWt.status).toBe("blocked_scope");
      expect(badWt.spawned).toBe(false);
    } finally {
      runner.cancelAll();
      store.close();
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("exposes live Windows shim resolution and fail-closed gates via built worker.js stdio", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-4c-worker-"));
    const dbPath = path.join(tmp, "relay.sqlite");
    const workerScript = path.resolve(
      path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
      "dist",
      "worker.js",
    );
    // Hide the PATH so an installed Claude Code can never be found, and never spawned, by the
    // opted-in "missing" case below, whatever this machine has installed.
    const env: NodeJS.ProcessEnv = { ...process.env, RELAY_DB_PATH: dbPath };
    for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
    env.PATH = path.join(process.env.SYSTEMROOT ?? "/usr", process.platform === "win32" ? "System32" : "bin");
    const child = spawn(process.execPath, [workerScript], { stdio: ["pipe", "pipe", "pipe"], env });
    const exited = new Promise((r) => child.once("exit", r));
    const rl = readline.createInterface({ input: child.stdout });
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
    rl.on("line", (line) => {
      const m = JSON.parse(line) as Record<string, unknown>;
      if (typeof m.id === "number" && waiters.has(m.id)) {
        const fn = waiters.get(m.id)!;
        waiters.delete(m.id);
        fn(m);
      }
    });
    let seq = 1;
    const call = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = seq++;
        waiters.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });

    try {
      const st = await call("externalCli.status");
      const items = ((st.result as { items: Array<Record<string, unknown>> }).items);
      const cx = items.find((i) => i.id === "codex");
      const oc = items.find((i) => i.id === "opencode");
      const cc = items.find((i) => i.id === "claude-code");
      expect(cx?.failClosedDefault).toBe(true);
      expect(cc?.detected).toBe(false);
      expect(oc?.detected).toBeDefined();

      // Default call to Codex via built worker MUST fail closed (never spawn)!
      const blocked = await call("externalCli.run", {
        runId: "worker-cx-denied",
        projectRoot: tmp,
        worktreePath: tmp,
        role: "builder",
        provider: "codex",
        modelId: "codex-exec",
        prompt: "Must fail closed",
      });
      expect((blocked.result as { status: string; spawned: boolean }).status).toBe("blocked_policy_gate");
      expect((blocked.result as { spawned: boolean }).spawned).toBe(false);

      // Missing Claude Code even with opt-in MUST return missing (never spawn)!
      const missingCc = await call("externalCli.run", {
        runId: "worker-cc-missing",
        projectRoot: tmp,
        worktreePath: tmp,
        role: "reviewer",
        provider: "claude-code",
        modelId: "sonnet",
        prompt: "Missing",
        userOptInPaidOrSubscription: true,
      });
      expect((missingCc.result as { status: string; spawned: boolean }).status).toBe("missing");
      expect((missingCc.result as { spawned: boolean }).spawned).toBe(false);

      await call("worker.shutdown");
    } finally {
      rl.close();
      child.kill(); // Without this a failed assertion waits forever and is reported as a timeout.
      await exited;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("wires normal team.run -> ExternalCliRunner: default denied/no spawn, per-provider opt-in streaming/approval/tests, cancel kills child & rejects post-cancel changes", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-4c-teamrun-"));
    const repo = makeRepo();
    const wtRoot = path.join(path.dirname(repo), `${path.basename(repo)}.relay-worktrees`);
    const markerDenied = path.join(tmp, "should-not-spawn-denied.txt");
    const markerCancel = path.join(tmp, "should-not-write-after-cancel.txt");
    const codexFix = path.join(tmp, "team-codex-fix.cjs");
    const codexSlow = path.join(tmp, "team-codex-slow.cjs");
    const claudeRev = path.join(tmp, "team-claude-rev.cjs");

    fs.writeFileSync(
      codexFix,
      `
const fs = require("fs");
const mode = process.argv[2] || "";
if (mode === "denied") { fs.writeFileSync(${JSON.stringify(markerDenied)}, "SPAWNED"); }
process.stdout.write(JSON.stringify({ item: { text: "STREAM_PART_1 key=gsk_1234567890abcdefghij\\n\`\`\`js path=add.mjs\\nexport function add(a, b) { return a + b; }\\n\`\`\`" } }) + "\\n");
`,
      "utf8",
    );
    fs.writeFileSync(
      codexSlow,
      `
const fs = require("fs");
process.stdout.write(JSON.stringify({ item: { text: "STARTING_SLOW_CODEX" } }) + "\\n");
setTimeout(() => {
  fs.writeFileSync(${JSON.stringify(markerCancel)}, "LATE_WRITE_AFTER_CANCEL");
  process.stdout.write(JSON.stringify({ item: { text: "TOO_LATE" } }) + "\\n");
}, 1400);
`,
      "utf8",
    );
    fs.writeFileSync(
      claudeRev,
      `
process.stdout.write(JSON.stringify({ result: "VERDICT: APPROVED\\n- Claude Code fixture reviewed diff cleanly. sk-abcdefghijkl123456" }) + "\\n");
`,
      "utf8",
    );

    const mockFetch = async (url: string | URL) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "qwen3.5:4b" }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ message: { content: "- Plan: fix add.mjs cleanly." } }),
        { status: 200 },
      );
    };

    const events: TeamEvent[] = [];
    const store = new RelayStore(":memory:");
    const orch = new TeamOrchestrator({
      fetchFn: mockFetch,
      loaderOptions: { env: {}, allowDotEnv: false },
      onTeamEvent: (ev) => events.push(ev),
    });

    try {
      const wt = createIsolatedWorktree(repo, "team-4c-1", "codex");
      store.saveWorktree(wt);

      // 1. Default OFF (authorizedProviders omitted) with pinned Codex builder -> paused, NEVER spawns!
      const deniedCfg = buildDefaultTeamConfig();
      deniedCfg.manager = { primary: { provider: "ollama", modelId: "qwen3.5:4b" }, fallbacks: [] };
      deniedCfg.builder = { primary: { provider: "codex", modelId: "codex-exec" }, fallbacks: [], pinned: true };
      deniedCfg.reviewer = { primary: { provider: "ollama", modelId: "qwen3.5:4b" }, fallbacks: [] };

      const deniedRun = await orch.runTeam(store, {
        runId: "team-4c-denied",
        goal: "Fix add.mjs",
        projectRoot: repo,
        worktreeId: wt.id,
        teamConfig: deniedCfg,
        externalCliFixtures: { codex: { command: process.execPath, args: [codexFix, "denied"], label: "mock-codex" } },
      });
      expect(deniedRun.status).toBe("paused_no_eligible_route");
      expect(fs.existsSync(markerDenied)).toBe(false);

      // 2. Per-provider opt-in: authorizing ONLY claude-code MUST NOT authorize codex!
      const partialAuth = await orch.runTeam(store, {
        runId: "team-4c-partial",
        goal: "Fix add.mjs",
        projectRoot: repo,
        worktreeId: wt.id,
        teamConfig: deniedCfg,
        authorizedProviders: ["claude-code"],
        externalCliFixtures: {
          codex: { command: process.execPath, args: [codexFix, "denied"], label: "mock-codex" },
          "claude-code": { command: process.execPath, args: [claudeRev], label: "mock-claude" },
        },
      });
      expect(partialAuth.status).toBe("paused_no_eligible_route");
      expect(fs.existsSync(markerDenied)).toBe(false);

      // 3. Explicitly authorized Codex builder + Claude Code reviewer through normal team.run!
      const authCfg = buildDefaultTeamConfig();
      authCfg.manager = { primary: { provider: "ollama", modelId: "qwen3.5:4b" }, fallbacks: [] };
      authCfg.builder = { primary: { provider: "codex", modelId: "codex-exec" }, fallbacks: [], pinned: true };
      authCfg.reviewer = { primary: { provider: "claude-code", modelId: "sonnet" }, fallbacks: [], pinned: true };

      const proposed = await orch.runTeam(store, {
        runId: "team-4c-ok",
        goal: "Fix add.mjs",
        projectRoot: repo,
        worktreeId: wt.id,
        teamConfig: authCfg,
        authorizedProviders: ["codex", "claude-code"],
        externalCliFixtures: {
          codex: { command: process.execPath, args: [codexFix], label: "mock-codex" },
          "claude-code": { command: process.execPath, args: [claudeRev], label: "mock-claude" },
        },
      });
      expect(proposed.status).toBe("awaiting_patch_approval");
      expect(proposed.proposedEdits?.map((e) => e.relPath)).toEqual(["add.mjs"]);
      expect(events.some((e) => e.status === "streaming" && e.provider === "codex")).toBe(true);
      expect(events.some((e) => e.role === "reviewer" && e.provider === "claude-code" && e.status === "approved")).toBe(true);
      expect(JSON.stringify(proposed)).not.toContain("gsk_1234567890abcdefghij");
      expect(JSON.stringify(proposed)).not.toContain("sk-abcdefghijkl123456");
      // Worktree & main still untouched before explicit approval!
      expect(fs.readFileSync(path.join(wt.worktreePath, "add.mjs"), "utf8")).toContain("return a;");
      expect(fs.readFileSync(path.join(repo, "add.mjs"), "utf8")).toContain("return a;");

      // Approve & apply inside worktree -> real node --test GREEN!
      const applied = await orch.applyAndRepairWorkspace(store, {
        runId: "team-4c-ok",
        rootDir: repo,
        worktreeId: wt.id,
        goal: proposed.goal,
        edits: proposed.proposedEdits!,
        humanApproved: true,
        commandId: "node-test",
        teamConfig: authCfg,
      });
      expect(applied.status).toBe("passed");
      expect(applied.testResults[0]?.exitCode).toBe(0);
      expect(fs.readFileSync(path.join(repo, "add.mjs"), "utf8")).toContain("return a;"); // main still untouched!

      // 4. Cancel kills correct slow Codex child & prevents post-cancel write!
      const slowPromise = orch.runTeam(store, {
        runId: "team-4c-cancel",
        goal: "Slow codex task",
        projectRoot: repo,
        worktreeId: wt.id,
        teamConfig: { ...authCfg, reviewer: { primary: { provider: "ollama", modelId: "qwen3.5:4b" }, fallbacks: [] } },
        authorizedProviders: ["codex"],
        externalCliFixtures: { codex: { command: process.execPath, args: [codexSlow], label: "mock-codex-slow" } },
      });
      await new Promise((r) => setTimeout(r, 250));
      expect(orch.cancel("team-4c-cancel")).toBe(true);
      const cancelledRes = await slowPromise;
      expect(cancelledRes.status).toBe("cancelled");
      // Wait past slow script's 1400ms timer to prove process actually died and never wrote marker!
      await new Promise((r) => setTimeout(r, 1400));
      expect(fs.existsSync(markerCancel)).toBe(false);
    } finally {
      orch.cancelAll();
      store.close();
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("denies team.run for Codex by default over built worker.js stdio (never spawns)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-4c-wteam-"));
    const dbPath = path.join(tmp, "relay.sqlite");
    const workerScript = path.resolve(
      path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
      "dist",
      "worker.js",
    );
    const child = spawn(process.execPath, [workerScript], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, RELAY_DB_PATH: dbPath, OLLAMA_HOST: "http://127.0.0.1:19999" },
    });
    const rl = readline.createInterface({ input: child.stdout });
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
    rl.on("line", (line) => {
      const m = JSON.parse(line) as Record<string, unknown>;
      if (typeof m.id === "number" && waiters.has(m.id)) {
        const fn = waiters.get(m.id)!;
        waiters.delete(m.id);
        fn(m);
      }
    });
    let seq = 1;
    const call = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = seq++;
        waiters.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });

    try {
      const res = await call("team.run", {
        runId: "wteam-cx-denied",
        goal: "Must refuse codex",
        projectRoot: tmp,
        teamConfig: {
          manager: { primary: { provider: "codex", modelId: "codex-exec" }, fallbacks: [], pinned: true },
          builder: { primary: { provider: "codex", modelId: "codex-exec" }, fallbacks: [], pinned: true },
          reviewer: { primary: { provider: "codex", modelId: "codex-exec" }, fallbacks: [], pinned: true },
          maxRounds: 1,
          customEndpoint: null,
        },
      });
      const out = res.result as { status: string; pausedReason?: string };
      expect(out.status).toBe("paused_no_eligible_route");
      expect(out.pausedReason).toMatch(/Fail-closed|per-run opt-in|Refusing silent substitution/i);
      await call("worker.shutdown");
    } finally {
      rl.close();
      await new Promise((r) => child.once("exit", r));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
