import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { describe, expect, it } from "vitest";
import { probeAntigravityAcp } from "./acpAdapter.js";
import { RelayStore } from "./store.js";
import {
  applyApprovedPatch,
  previewPatch,
  rollbackPatch,
  runApprovedProjectTest,
  scanWorkspaceContext,
  validateRelPath,
} from "./workspace.js";

function makeTempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-ws-test-"));
  fs.writeFileSync(
    path.join(dir, "math.mjs"),
    "export function applyDiscount(totalCents, discountCents) {\n  return totalCents;\n}\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "math.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { applyDiscount } from "./math.mjs";

test("applies integer cents discount", () => {
  assert.equal(applyDiscount(6000, 1500), 4500);
  assert.equal(applyDiscount(5000, 5000), 0);
});
`,
    "utf8",
  );
  fs.writeFileSync(path.join(dir, ".env"), "SECRET_KEY=super-secret-value-123456\n", "utf8");
  fs.writeFileSync(path.join(dir, ".env.example"), "SECRET_KEY=\n", "utf8");
  fs.writeFileSync(path.join(dir, "private.key"), "FAKE-PRIVATE-KEY\n", "utf8");
  fs.mkdirSync(path.join(dir, "node_modules", "ignored"), { recursive: true });
  fs.writeFileSync(path.join(dir, "node_modules", "ignored", "x.js"), "ignored", "utf8");
  return dir;
}

describe("Stage 3 workspace context, patch safety, rollback & real test execution", () => {
  it("excludes secrets and node_modules and blocks path traversal", () => {
    const dir = makeTempProject();
    try {
      const ctx = scanWorkspaceContext(dir);
      const names = ctx.files.map((f) => f.relPath);
      expect(names).toContain("math.mjs");
      expect(names).toContain("math.test.mjs");
      expect(names).toContain(".env.example");
      expect(names).not.toContain(".env");
      expect(names).not.toContain("private.key");
      expect(names.some((n) => n.startsWith("node_modules"))).toBe(false);
      expect(ctx.excludedSecretsCount).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(ctx)).not.toContain("super-secret-value-123456");

      expect(() => validateRelPath(dir, "../escape.txt")).toThrow(/traversal/i);
      expect(() => validateRelPath(dir, ".env")).toThrow(/secret/i);
      expect(() => validateRelPath(dir, path.join(dir, "math.mjs"))).toThrow(/absolute/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs failing test -> preview diff -> approval gate -> stale check -> apply -> green test -> rollback", async () => {
    const dir = makeTempProject();
    const store = new RelayStore(":memory:");
    store.saveWorkflow({
      id: "ws-demo",
      title: "Disposable broken project",
      inputJson: "{}",
      graphJson: "{}",
      status: "running",
      activeNodeId: "tester",
      approvedFailover: false,
      pendingSideEffect: false,
    });

    try {
      // 1. Failing baseline test (real node --test execution!)
      const red = await runApprovedProjectTest(dir, {
        commandId: "node-test",
        store,
        workflowId: "ws-demo",
      });
      expect(red.executed).toBe(true);
      expect(red.passed).toBe(false);
      expect(red.exitCode).toBe(1);

      // 2. Scan hash & diff preview (no mutation)
      const ctx = scanWorkspaceContext(dir);
      const mathFile = ctx.files.find((f) => f.relPath === "math.mjs")!;
      const fixedContent =
        "export function applyDiscount(totalCents, discountCents) {\n  return totalCents - discountCents;\n}\n";
      const preview = previewPatch(dir, [
        { relPath: "math.mjs", expectedSha256: mathFile.sha256, newContent: fixedContent },
      ]);
      expect(preview.staleCount).toBe(0);
      expect(preview.totalAdded).toBe(1);
      expect(preview.totalRemoved).toBe(1);
      expect(preview.files[0]?.diffText).toContain("-  return totalCents;");
      expect(preview.files[0]?.diffText).toContain("+  return totalCents - discountCents;");

      // 3. Approval gate blocks unapproved apply
      const blocked = applyApprovedPatch(
        dir,
        [{ relPath: "math.mjs", expectedSha256: mathFile.sha256, newContent: fixedContent }],
        { humanApproved: false },
      );
      expect(blocked.status).toBe("paused_approval_required");
      expect(fs.readFileSync(path.join(dir, "math.mjs"), "utf8")).not.toContain("discountCents;\n}");

      // 4. Stale hash blocks apply cleanly
      const stale = applyApprovedPatch(
        dir,
        [{ relPath: "math.mjs", expectedSha256: "deadbeef", newContent: fixedContent }],
        { humanApproved: true },
      );
      expect(stale.status).toBe("paused_stale");
      expect(stale.staleFiles).toEqual(["math.mjs"]);

      // 5. Approved apply succeeds with rollback snapshot
      const applied = applyApprovedPatch(
        dir,
        [{ relPath: "math.mjs", expectedSha256: mathFile.sha256, newContent: fixedContent }],
        { humanApproved: true },
      );
      expect(applied.status).toBe("applied");
      expect(applied.filesWritten).toEqual(["math.mjs"]);
      expect(applied.rollbackSnapshot).not.toBeNull();

      // 6. Green rerun (real node --test!)
      const green = await runApprovedProjectTest(dir, {
        commandId: "node-test",
        store,
        workflowId: "ws-demo",
      });
      expect(green.passed).toBe(true);
      expect(green.exitCode).toBe(0);
      expect(store.listEvidence("ws-demo").length).toBe(2);

      // 7. Rollback restores exact original broken file
      const rb = rollbackPatch(applied.rollbackSnapshot!);
      expect(rb.restored).toEqual(["math.mjs"]);
      const redAgain = await runApprovedProjectTest(dir, { commandId: "node-test" });
      expect(redAgain.passed).toBe(false);
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces timeout on hung node-script tests", async () => {
    const dir = makeTempProject();
    fs.writeFileSync(path.join(dir, "hang.mjs"), "setTimeout(() => {}, 10000);\n", "utf8");
    try {
      const res = await runApprovedProjectTest(dir, {
        commandId: "node-script",
        scriptRelPath: "hang.mjs",
        timeoutMs: 1000,
      });
      expect(res.timedOut).toBe(true);
      expect(res.passed).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to mark node-test exit 0 with zero executed tests as passed", async () => {
    const dir = makeTempProject();
    fs.rmSync(path.join(dir, "math.test.mjs"), { force: true });
    try {
      const res = await runApprovedProjectTest(dir, { commandId: "node-test" });
      expect(res.exitCode).toBe(0);
      expect(res.passed).toBe(false);
      expect(res.stderr).toMatch(/No tests were executed/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Stage 4 real local MCP stdio server & Antigravity ACP probe", () => {
  it("completes real JSON-RPC MCP handshake and tool calls over stdio", async () => {
    const dir = makeTempProject();
    const dbPath = path.join(dir, "mcp-test.sqlite");
    const mcpScript = path.resolve(
      path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
      "dist",
      "mcpServer.js",
    );
    const useScript = fs.existsSync(mcpScript)
      ? mcpScript
      : path.resolve(process.cwd(), "dist", "mcpServer.js");

    const child = spawn(process.execPath, [useScript], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, RELAY_DB_PATH: dbPath },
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

    try {
      const init = await rpc("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "vitest-mcp-client", version: "1.0.0" },
      });
      expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe(
        "relay-local-mcp",
      );

      const list = await rpc("tools/list");
      const toolNames = ((list.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
      expect(toolNames).toContain("relay_list_tasks");
      expect(toolNames).toContain("relay_get_workspace_context");
      expect(toolNames).toContain("relay_review_diff");
      expect(toolNames).toContain("relay_run_tests");
      expect(toolNames).toContain("relay_record_review_note");

      const ctxRes = await rpc("tools/call", {
        name: "relay_get_workspace_context",
        arguments: { rootDir: dir },
      });
      const ctxText = ((ctxRes.result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(ctxText).toContain("math.mjs");
      expect(ctxText).not.toContain("super-secret-value-123456");

      const noteRes = await rpc("tools/call", {
        name: "relay_record_review_note",
        arguments: {
          workflowId: "mcp-demo",
          source: "antigravity-ide",
          summary: "Reviewed diff — looks clean.",
        },
      });
      const noteJson = JSON.parse(
        (noteRes.result as { content: Array<{ text: string }> }).content[0]!.text,
      );
      expect(noteJson.countedAsExecution).toBe(false);

      const testRes = await rpc("tools/call", {
        name: "relay_run_tests",
        arguments: { rootDir: dir, commandId: "node-test", workflowId: "mcp-demo" },
      });
      expect((testRes.result as { isError: boolean }).isError).toBe(true);
    } finally {
      child.stdin.end();
      rl.close();
      await new Promise((resolve) => child.once("exit", resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports Antigravity ACP honestly and distinguishes managed sessions from existing chat", () => {
    const res = probeAntigravityAcp();
    expect(res.existingChatDistinction).toMatch(/never automated or scraped/i);
    expect(["unavailable", "available"]).toContain(res.status);
  });
});
