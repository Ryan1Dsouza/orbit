import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { describe, expect, it } from "vitest";
import {
  buildAntigravityMcpConfigPreview,
  buildClaudeDesktopConfigPreview,
} from "./ideAgents.js";

function spawnJsonRpcStdio(command: string, args: string[], envExtra: NodeJS.ProcessEnv = {}) {
  const child = spawn(command, args, {
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
    env: { ...process.env, ...envExtra },
  });
  const rl = readline.createInterface({ input: child.stdout });
  const waiters = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  let seq = 1;

  rl.on("line", (line) => {
    try {
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (typeof msg.id === "number" && waiters.has(msg.id)) {
        const w = waiters.get(msg.id)!;
        waiters.delete(msg.id);
        w.resolve(msg);
      }
    } catch {
      // Ignore non-JSON stderr/banner lines.
    }
  });

  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = seq++;
      waiters.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const close = async () => {
    try {
      child.stdin.end();
    } catch {
      // Ignore.
    }
    rl.close();
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        child.kill();
        resolve();
      }, 1_500);
      child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  };

  return { rpc, close };
}

describe("RELAY-MCP-0908 — Concurrent built worker + dual restricted MCP child processes (paths with spaces)", () => {
  it("executes preview-generated space-path commands concurrently, links findings to original task across worker restart, enforces revocation, isolation, duplicates & unverified identity", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "Relay MCP Spaces "));
    const dbDir = path.join(baseDir, "Temp DB Dir");
    const dbPath = path.join(dbDir, "relay test.sqlite");
    const projA = path.join(baseDir, "Project Alpha With Spaces");
    const projB = path.join(baseDir, "Project Beta With Spaces");
    fs.mkdirSync(dbDir, { recursive: true });
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });
    fs.writeFileSync(path.join(projA, "discount.mjs"), "export function f(t,d){return t>=5000;}\n", "utf8");
    fs.writeFileSync(path.join(projB, "other.mjs"), "export const secret = 1;\n", "utf8");

    const distDir = path.resolve(
      path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
      "dist",
    );
    const workerScript = path.join(distDir, "worker.js");
    const mcpScript = path.join(distDir, "mcpServer.js");

    // Generate REAL config previews using space-containing DB and project paths!
    const claudePreview = buildClaudeDesktopConfigPreview({ mcpServerScript: mcpScript, dbPath });
    const agyPreview = buildAntigravityMcpConfigPreview({
      mcpServerScript: mcpScript,
      dbPath,
      workspaceRoot: projA,
    });
    const claudeCfg = JSON.parse(claudePreview.mergedConfigPreviewJson) as {
      mcpServers: { "relay-reviewer": { command: string; args: string[] } };
    };
    const agyCfg = JSON.parse(agyPreview.mergedConfigPreviewJson) as {
      mcpServers: { "relay-ide": { command: string; args: string[] } };
    };
    const revEntry = claudeCfg.mcpServers["relay-reviewer"];
    const ideEntry = agyCfg.mcpServers["relay-ide"];
    expect(revEntry.args.some((a) => a.includes("relay test.sqlite"))).toBe(true);
    expect(ideEntry.args.some((a) => a.includes("relay test.sqlite"))).toBe(true);

    // Spawn worker + BOTH restricted MCP stdio child processes CONCURRENTLY!
    const worker1 = spawnJsonRpcStdio(process.execPath, [workerScript], { RELAY_DB_PATH: dbPath });
    const revMcp = spawnJsonRpcStdio(revEntry.command, revEntry.args);
    const ideMcp = spawnJsonRpcStdio(ideEntry.command, ideEntry.args);

    try {
      await Promise.all([
        revMcp.rpc("initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "generic-reviewer-test", version: "1.0.0" },
        }),
        ideMcp.rpc("initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "generic-ide-test", version: "1.0.0" },
        }),
      ]);

      // Share IDE task + reviewer diff on Project A, plus a revoked share on Project A and an unrelated share on Project B.
      const ideShareRes = await worker1.rpc("ide.share.create", {
        taskId: "task-orig-a",
        workflowId: "wf-orig-a",
        projectRoot: projA,
        title: "Fix integer discount in Project Alpha",
        briefText: "Subtract discountCents before comparing to 5000.",
        revisionHash: "rev-ide-a1",
      });
      const ideShareA = ((ideShareRes.result as { share: { id: string } }).share).id;

      const revShareRes = await worker1.rpc("review.share.create", {
        taskId: "task-orig-a",
        workflowId: "wf-orig-a",
        projectRoot: projA,
        title: "Review discount fix in Project Alpha",
        revisionHash: "rev-diff-a1",
        diffText: "--- a/discount.mjs\n+++ b/discount.mjs\n-export function f(t,d){return t>=5000;}\n+export function f(t,d){return t-d>=5000;}\n",
        contextSummary: "Synthetic test diff",
      });
      const revShareA = ((revShareRes.result as { share: { id: string } }).share).id;

      const revShareBRes = await worker1.rpc("review.share.create", {
        taskId: "task-b",
        workflowId: "wf-b",
        projectRoot: projB,
        title: "Project Beta private review",
        revisionHash: "rev-diff-b1",
        diffText: "--- a/other.mjs\n+++ b/other.mjs\n+export const x = 2;\n",
      });
      const revShareB = ((revShareBRes.result as { share: { id: string } }).share).id;

      const revRevokedRes = await worker1.rpc("review.share.create", {
        taskId: "task-revoked",
        workflowId: "wf-revoked",
        projectRoot: projA,
        title: "Revoked review",
        revisionHash: "rev-diff-rev",
        diffText: "--- a/x.mjs\n+++ b/x.mjs\n+1\n",
      });
      const revShareRevoked = ((revRevokedRes.result as { share: { id: string } }).share).id;
      await worker1.rpc("review.share.revoke", { shareId: revShareRevoked, projectRoot: projA });

      // Run IDE proposal + reviewer finding CONCURRENTLY over separate stdio children!
      const [ideSub, revSub, revokedFetch] = await Promise.all([
        ideMcp.rpc("tools/call", {
          name: "relay_ide_submit_proposal",
          arguments: {
            shareId: ideShareA,
            expectedRevisionHash: "rev-ide-a1",
            summary: "Proposed integer-cents subtraction fix",
            proposedFiles: [{ relPath: "discount.mjs", newContent: "export function f(t,d){return t-d>=5000;}\n" }],
          },
        }),
        revMcp.rpc("tools/call", {
          name: "relay_submit_review_findings",
          arguments: {
            shareId: revShareA,
            expectedRevisionHash: "rev-diff-a1",
            verdict: "approved",
            summary: "Looks accurate (generic test client).",
          },
        }),
        revMcp.rpc("tools/call", {
          name: "relay_get_shared_diff",
          arguments: { shareId: revShareRevoked },
        }),
      ]);

      const idePayload = JSON.parse(((ideSub.result as { content: Array<{ text: string }> }).content[0]!).text);
      const revPayload = JSON.parse(((revSub.result as { content: Array<{ text: string }> }).content[0]!).text);
      expect(idePayload.submitted).toBe(true);
      expect(revPayload.submitted).toBe(true);
      expect(revPayload.isClaudeClient).toBe(false);
      expect(revPayload.clientVerification).toBe("self_reported_unverified");
      expect(revPayload.countedAsExecution).toBe(false);
      expect((revokedFetch.result as { isError: boolean }).isError).toBe(true);

      // Duplicate submissions MUST be rejected for BOTH IDE proposal and reviewer finding!
      const [dupIde, dupRev] = await Promise.all([
        ideMcp.rpc("tools/call", {
          name: "relay_ide_submit_proposal",
          arguments: {
            shareId: ideShareA,
            expectedRevisionHash: "rev-ide-a1",
            summary: "Duplicate IDE proposal",
            proposedFiles: [{ relPath: "discount.mjs", newContent: "export function f(t,d){return t-d>=5000;}\n" }],
          },
        }),
        revMcp.rpc("tools/call", {
          name: "relay_submit_review_findings",
          arguments: {
            shareId: revShareA,
            expectedRevisionHash: "rev-diff-a1",
            verdict: "approved",
            summary: "Duplicate review finding",
          },
        }),
      ]);
      expect((dupIde.result as { isError: boolean }).isError).toBe(true);
      expect(((dupIde.result as { content: Array<{ text: string }> }).content[0]!).text).toContain("duplicate");
      expect((dupRev.result as { isError: boolean }).isError).toBe(true);
      expect(((dupRev.result as { content: Array<{ text: string }> }).content[0]!).text).toContain("duplicate");

      // Cross-project isolation check through worker1: Project A NEVER sees Project B's share!
      const [sharesA, findingsA, propsA, findingsB, mcpStatus] = await Promise.all([
        worker1.rpc("review.share.list", { projectRoot: projA }),
        worker1.rpc("review.findings.list", { projectRoot: projA, workflowId: "wf-orig-a" }),
        worker1.rpc("ide.proposals.list", { projectRoot: projA }),
        worker1.rpc("review.findings.list", { projectRoot: projB }),
        worker1.rpc("mcp.status", {}),
      ]);
      const shareIdsA = ((sharesA.result as { shares: Array<{ id: string }> }).shares).map((s) => s.id);
      expect(shareIdsA).toContain(revShareA);
      expect(shareIdsA).not.toContain(revShareB);
      expect(((findingsA.result as { findings: unknown[] }).findings).length).toBe(1);
      expect(((propsA.result as { proposals: unknown[] }).proposals).length).toBe(1);
      expect(((findingsB.result as { findings: unknown[] }).findings).length).toBe(0);
      // Generic clients MUST NEVER count as live Claude Desktop pairing!
      const st = mcpStatus.result as { claudeConnectedRecently: boolean; claudeReviewCompletedCount: number; genericReviewCompletedCount: number };
      expect(st.claudeConnectedRecently).toBe(false);
      expect(st.claudeReviewCompletedCount).toBe(0);
      expect(st.genericReviewCompletedCount).toBe(1);

      // Restart the built worker against the SAME space-path SQLite DB and verify persistence!
      await worker1.rpc("worker.shutdown");
      await worker1.close();
      const worker2 = spawnJsonRpcStdio(process.execPath, [workerScript], { RELAY_DB_PATH: dbPath });
      try {
        const afterFindings = await worker2.rpc("review.findings.list", { workflowId: "wf-orig-a" });
        const afterProps = await worker2.rpc("ide.proposals.list", { projectRoot: projA });
        expect(((afterFindings.result as { findings: unknown[] }).findings).length).toBe(1);
        expect(((afterProps.result as { proposals: unknown[] }).proposals).length).toBe(1);
        await worker2.rpc("worker.shutdown");
      } finally {
        await worker2.close();
      }
    } finally {
      await Promise.all([worker1.close(), revMcp.close(), ideMcp.close()]);
      try {
        fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Best-effort Windows temp cleanup.
      }
    }
  }, 20_000);
});
