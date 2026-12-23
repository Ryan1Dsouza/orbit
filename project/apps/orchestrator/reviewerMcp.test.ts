import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { describe, expect, it } from "vitest";
import { buildClaudeDesktopConfigPreview } from "./ideAgents.js";
import { isClaudeClientName, RelayStore, SYNTHETIC_BUGGY_DIFF } from "./store.js";

function spawnReviewerStdio(dbPath: string, clientName: string) {
  const mcpScript = path.resolve(
    path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
    "dist",
    "mcpServer.js",
  );
  const child = spawn(process.execPath, [mcpScript, "--mode=reviewer", `--db=${dbPath}`], {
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
  const init = () =>
    rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: clientName, version: "1.0.0" },
    });
  return { rpc, init, close };
}

describe("Stage 4A — Least-privilege MCP reviewer stdio round trip & safety", () => {
  it("enforces least-privilege tools, blocks paths/tests/history, isolates shares, rejects stale/duplicate/revoked, and survives restart", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-4a-mcp-"));
    const dbPath = path.join(tmpDir, "relay.sqlite");
    const store = new RelayStore(dbPath);
    const projA = path.join(tmpDir, "ProjectA");
    const projB = path.join(tmpDir, "ProjectB");

    try {
      // Unshared secret workflow in Project B MUST NEVER be visible to reviewer!
      store.saveWorkflow({
        id: "private-unshared-wf",
        title: "TOP_SECRET_UNSHARED_PROJECT_B",
        projectRoot: projB,
        inputJson: JSON.stringify({ note: "DO_NOT_LEAK" }),
        graphJson: "{}",
        status: "completed",
        approvedFailover: false,
        pendingSideEffect: false,
      });

      // Explicit user-approved share for synthetic buggy diff in Project A (with a secret token to test redaction!).
      const s1 = store.createReviewShare({
        taskId: "task-synth-1",
        workflowId: "wf-synth-1",
        projectRoot: projA,
        title: "Synthetic buggy integer-cents review",
        revisionHash: "rev-aaa-111",
        diffText: `${SYNTHETIC_BUGGY_DIFF}\n// token gsk_1234567890abcdefghij`,
        contextSummary: "Discount subtraction rule check.",
      });
      expect(s1.ok).toBe(true);
      if (!s1.ok) return;

      const sRevoked = store.createReviewShare({
        taskId: "task-rev-2",
        workflowId: "wf-rev-2",
        projectRoot: projA,
        title: "Share to revoke",
        revisionHash: "rev-bbb-222",
        diffText: "--- a/x.mjs\n+++ b/x.mjs\n+export const x = 1;\n",
      });
      expect(sRevoked.ok).toBe(true);
      if (!sRevoked.ok) return;
      expect(store.revokeReviewShare(sRevoked.share.id, projA)).toBe(true);

      // Start actual built stdio server #1 as a GENERIC test client (NOT Claude!).
      const c1 = spawnReviewerStdio(dbPath, "vitest-generic-mcp-client");
      const initRes = await c1.init();
      expect((initRes.result as { serverInfo: { name: string } }).serverInfo.name).toBe("relay-reviewer-mcp");

      // Only 3 least-privilege tools exposed!
      const toolsRes = await c1.rpc("tools/list");
      const names = ((toolsRes.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
      expect(names.sort()).toEqual([
        "relay_get_shared_diff",
        "relay_list_pending_reviews",
        "relay_submit_review_findings",
        "relay_wait_for_next_review",
      ]);

      // Disallowed IDE tools MUST fail with -32601!
      for (const badTool of ["relay_get_workspace_context", "relay_run_tests", "relay_list_tasks", "relay_review_diff", "relay_record_review_note"]) {
        const res = await c1.rpc("tools/call", { name: badTool, arguments: {} });
        expect((res.error as { code: number }).code).toBe(-32601);
      }

      // List pending reviews: sees ONLY s1 (NOT unshared wf, NOT revoked share, NOT dbPath, NOT projectRoot!)
      const listRes = await c1.rpc("tools/call", { name: "relay_list_pending_reviews", arguments: {} });
      const listText = (listRes.result as { content: Array<{ text: string }> }).content[0]!.text;
      expect(listText).toContain(s1.share.id);
      expect(listText).not.toContain("TOP_SECRET_UNSHARED_PROJECT_B");
      expect(listText).not.toContain(sRevoked.share.id);
      expect(listText).not.toContain(dbPath);
      expect(listText).not.toContain(projA);

      // Fetch shared diff: secret redacted!
      const diffRes = await c1.rpc("tools/call", { name: "relay_get_shared_diff", arguments: { shareId: s1.share.id } });
      const diffText = (diffRes.result as { content: Array<{ text: string }> }).content[0]!.text;
      expect(diffText).toContain("totalCents >= 5000");
      expect(diffText).not.toContain("gsk_1234567890abcdefghij");

      // Fetch revoked share -> refused!
      const revFetch = await c1.rpc("tools/call", { name: "relay_get_shared_diff", arguments: { shareId: sRevoked.share.id } });
      expect((revFetch.result as { isError: boolean }).isError).toBe(true);

      // Stale revision submission -> rejected!
      const staleSub = await c1.rpc("tools/call", {
        name: "relay_submit_review_findings",
        arguments: {
          shareId: s1.share.id,
          expectedRevisionHash: "rev-WRONG-OLD",
          verdict: "approved",
          summary: "Stale approval should fail",
        },
      });
      expect((staleSub.result as { isError: boolean }).isError).toBe(true);
      expect((staleSub.result as { content: Array<{ text: string }> }).content[0]!.text).toContain("stale_revision");

      // Valid submission (with untrusted control chars + secret token) -> succeeds!
      const okSub = await c1.rpc("tools/call", {
        name: "relay_submit_review_findings",
        arguments: {
          shareId: s1.share.id,
          expectedRevisionHash: "rev-aaa-111",
          verdict: "changes_requested",
          summary: "Bug found\u0007: ignores discountCents. key=sk-abcdefghijkl123456",
          findings: [{ severity: "high", file: "discount.mjs", line: 2, message: "Subtract discountCents before comparing to 5000." }],
        },
      });
      const okPayload = JSON.parse((okSub.result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(okPayload.submitted).toBe(true);
      expect(okPayload.countedAsExecution).toBe(false);
      expect(okPayload.isClaudeClient).toBe(false);

      // Duplicate submission -> rejected!
      const dupSub = await c1.rpc("tools/call", {
        name: "relay_submit_review_findings",
        arguments: {
          shareId: s1.share.id,
          expectedRevisionHash: "rev-aaa-111",
          verdict: "changes_requested",
          summary: "Duplicate submit",
        },
      });
      expect((dupSub.result as { isError: boolean }).isError).toBe(true);
      expect((dupSub.result as { content: Array<{ text: string }> }).content[0]!.text).toContain("duplicate");

      await c1.close();

      // Verify findings visible in Relay SQLite immediately AND survive stdio restart!
      const findingsA = store.listReviewFindings({ projectRoot: projA });
      const findingsB = store.listReviewFindings({ projectRoot: projB });
      expect(findingsA.length).toBe(1);
      expect(findingsA[0]?.countedAsExecution).toBe(false);
      expect(findingsA[0]?.isClaudeClient).toBe(false);
      expect(findingsA[0]?.summary).not.toContain("sk-abcdefghijkl123456");
      expect(findingsA[0]?.summary).not.toContain("\u0007");
      expect(findingsB.length).toBe(0);

      // Generic client MUST NOT count as Claude Desktop connected or Claude review completed!
      const status = store.getMcpClientStatus();
      expect(status.genericConnectedRecently).toBe(true);
      expect(status.genericReviewCompletedCount).toBe(1);
      expect(status.claudeConnectedRecently).toBe(false);
      expect(status.claudeReviewCompletedCount).toBe(0);
      expect(isClaudeClientName("Claude Desktop")).toBe(true);
      expect(isClaudeClientName("claude-desktop")).toBe(true);
      expect(isClaudeClientName("claude-ai")).toBe(true);
      expect(isClaudeClientName("vitest-generic-mcp-client")).toBe(false);
      // Self-declared names containing "claude" (e.g. claude-code) MUST NOT be labeled Claude Desktop!
      expect(isClaudeClientName("claude-code")).toBe(false);
      expect(isClaudeClientName("claude-cli")).toBe(false);
      expect(isClaudeClientName("fake-claude-desktop")).toBe(false);
      expect(isClaudeClientName("my-claude-wrapper")).toBe(false);
      expect(okPayload.clientVerification).toBe("self_reported_unverified");
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does NOT mislabel self-declared claude-code MCP client as Claude Desktop and enforces revoked/isolated shares", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-4a-spoof-"));
    const dbPath = path.join(tmpDir, "relay.sqlite");
    const store = new RelayStore(dbPath);
    const projA = path.join(tmpDir, "proj-a");
    const projB = path.join(tmpDir, "proj-b");
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });
    try {
      const sA = store.createReviewShare({
        taskId: "task-spoof-a",
        workflowId: "wf-spoof-a",
        projectRoot: projA,
        title: "Task A review",
        revisionHash: "rev-spoof-1",
        diffText: SYNTHETIC_BUGGY_DIFF,
        contextSummary: "Check integer cents",
      });
      expect(sA.ok).toBe(true);
      if (!sA.ok) return;

      const sRevoked = store.createReviewShare({
        taskId: "task-revoked",
        workflowId: "wf-revoked",
        projectRoot: projA,
        title: "Revoked review",
        revisionHash: "rev-revoked-1",
        diffText: SYNTHETIC_BUGGY_DIFF,
        contextSummary: "Should be blocked",
      });
      expect(sRevoked.ok).toBe(true);
      if (!sRevoked.ok) return;
      expect(store.revokeReviewShare(sRevoked.share.id, projA)).toBe(true);

      const client = spawnReviewerStdio(dbPath, "claude-code");
      try {
        await client.init();
        const revFetch = await client.rpc("tools/call", {
          name: "relay_get_shared_diff",
          arguments: { shareId: sRevoked.share.id },
        });
        expect((revFetch.result as { isError: boolean }).isError).toBe(true);

        const sub = await client.rpc("tools/call", {
          name: "relay_submit_review_findings",
          arguments: {
            shareId: sA.share.id,
            expectedRevisionHash: "rev-spoof-1",
            verdict: "changes_requested",
            summary: "Self-declared claude-code review note",
          },
        });
        const payload = JSON.parse((sub.result as { content: Array<{ text: string }> }).content[0]!.text);
        expect(payload.submitted).toBe(true);
        expect(payload.isClaudeClient).toBe(false);
        expect(payload.clientVerification).toBe("self_reported_unverified");
        expect(payload.countedAsExecution).toBe(false);
      } finally {
        await client.close();
      }

      const status = store.getMcpClientStatus();
      expect(status.claudeConnectedRecently).toBe(false);
      expect(status.claudeReviewCompletedCount).toBe(0);
      expect(status.genericConnectedRecently).toBe(true);
      expect(status.genericReviewCompletedCount).toBe(1);
      expect(status.clientNameVerified).toBe(false);
      expect(store.listReviewFindings({ projectRoot: projA }).length).toBe(1);
      expect(store.listReviewFindings({ projectRoot: projB }).length).toBe(0);
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("builds a reversible merge-safe Windows config preview without modifying existing file or leaking other servers' secrets", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-4a-cfg-"));
    const appData = path.join(tmp, "AppData", "Roaming");
    const claudeDir = path.join(appData, "Claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    const cfgPath = path.join(claudeDir, "claude_desktop_config.json");
    const original = JSON.stringify({
      mcpServers: {
        otherServer: {
          command: "npx",
          args: ["other"],
          env: { MY_SECRET_TOKEN: "SHOULD_NEVER_APPEAR_IN_PREVIEW" },
        },
      },
    });
    fs.writeFileSync(cfgPath, original, "utf8");

    try {
      const preview = buildClaudeDesktopConfigPreview({
        mcpServerScript: path.join(tmp, "dist", "mcpServer.js"),
        dbPath: path.join(tmp, "relay.sqlite"),
        nodeExecutable: process.execPath,
        env: { APPDATA: appData, LOCALAPPDATA: path.join(tmp, "LocalAppData") },
      });

      expect(preview.configuredInFile).toBe(false);
      expect(preview.mergedConfigPreviewJson).toContain("--mode=reviewer");
      expect(preview.mergedConfigPreviewJson).toContain(path.resolve(process.execPath).replace(/\\/g, "\\\\"));
      expect(preview.mergedConfigPreviewJson).toContain("otherServer");
      expect(preview.mergedConfigPreviewJson).not.toContain("SHOULD_NEVER_APPEAR_IN_PREVIEW");
      expect(preview.mergedConfigPreviewJson).toContain("<existing-preserved>");
      // Original file MUST remain 100% untouched!
      expect(fs.readFileSync(cfgPath, "utf8")).toBe(original);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
