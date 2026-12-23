import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AcpRunRequest, AcpRunResult } from "./acpClient.js";
import { AgySetup } from "./agySetup.js";
import { antigravityEmployees } from "./antigravityWorker.js";
import { RelayStore } from "./store.js";
import { createWorkerHandler } from "./worker.js";

const temps: string[] = [];
const stores: RelayStore[] = [];
afterEach(() => {
  stores.splice(0).forEach((s) => s.close());
  temps.splice(0).forEach((t) => fs.rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
});

const PLAN = JSON.stringify({
  objective: "Add sum", decisions: [], contracts: [], launch: null,
  tasks: [{ id: "page", title: "Sum", description: "Write sum", role: "frontend", files: ["sum.mjs", "sum.test.mjs"], dependsOn: [], contracts: [], acceptance: ["adds"], complexity: "small" }],
});
const FILES = {
  "sum.mjs": "export const sum = (a, b) => a + b;\n",
  "sum.test.mjs": "import test from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { sum } from \"./sum.mjs\";\ntest(\"adds\", () => assert.equal(sum(2, 3), 5));\n",
};
const REPLY = Object.entries(FILES).map(([f, text]) => `\`\`\`js path=${f}\n${text}\`\`\``).join("\n");
const HELIUM = "antigravity/gemini-helium-high";
const HYDROGEN = "antigravity/gemini-4-hydrogen-high";

function setup(agent: (req: AcpRunRequest) => Partial<AcpRunResult>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relay-agy-run-")));
  temps.push(root);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.local", ...a], { cwd: root, windowsHide: true, stdio: "pipe" });
  git("init", "-q");
  fs.writeFileSync(path.join(root, "notes.txt"), "keep\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const store = new RelayStore(":memory:");
  stores.push(store);
  const seen: AcpRunRequest[] = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/api/tags")) return Response.json({ models: [{ name: "qwen3.5:4b", size: 1 }] });
    const system = (JSON.parse(String(init?.body)) as { messages: { content: string }[] }).messages[0]!.content;
    const content = system.startsWith("Classify") ? '{"userInterface":false,"server":false,"storage":false,"otherParts":[]}'
      : system.includes("project manager") ? PLAN : system.startsWith("You review") ? "VERDICT: APPROVED" : REPLY;
    return Response.json({ message: { content }, done_reason: "stop" });
  };
  const handler = createWorkerHandler({
    store,
    teamOptions: { fetchFn, loaderOptions: { env: {}, envFilePath: path.join(root, "..", "none.env") } },
    acp: { cancel: () => true, dispatchTask: async (_s: RelayStore, req: AcpRunRequest) => (seen.push(req), { status: "completed", output: "Built the page.", error: null, ...agent(req) } as AcpRunResult) },
    agySetup: new AgySetup({ findAgy: () => "agy.exe", run: async (_c, args) => ({
      code: 0, output: args[0] === "models" ? "gemini-helium-xhigh\tGemini Helium (XHigh)\ngemini-helium-high\tGemini Helium (High)\ngemini-4-hydrogen-low\tGemini Hydrogen (Low)\ngemini-4-hydrogen-high\tGemini Hydrogen (High)" : "Signed in as a@example.com",
    }) }),
  } as never);
  let id = 0;
  const rpc = async <T,>(method: string, params: unknown = {}): Promise<T> => {
    const out = await handler.handleLineAsync(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }));
    const res = (typeof out === "string" ? JSON.parse(out) : out) as { result?: T; error?: { message: string } };
    if (res.error) throw new Error(res.error.message);
    return res.result as T;
  };
  type Run = { status: string; summary: string; tasks: Record<string, { employeeId: string; attempts: { employeeId: string; kind: string | null }[] }> };
  const until = async (runId: string, status: string) => {
    for (let i = 0; i < 200; i++) {
      const { run } = await rpc<{ run: Run }>("project.get", { runId });
      if (run.status === status) return run;
      if (["failed", "needs_attention"].includes(run.status)) throw new Error(run.summary);
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`never reached ${status}`);
  };
  const build = async () => {
    const { runId } = await rpc<{ runId: string }>("project.start", { projectRoot: root, goal: "Add a sum function with a test" });
    await until(runId, "awaiting_plan_approval");
    await rpc("project.approve", { runId });
    return { runId, run: await until(runId, "awaiting_merge_approval") };
  };
  return { root, rpc, seen, build };
}

describe("Antigravity as an employee", { timeout: 30_000 }, () => {
  it("adds one employee for each model family at the high level", () => {
    const added = antigravityEmployees([{ id: "b-low", label: "B (Low)" }, { id: "b-high", label: "B (High)" }, { id: "c-low", label: "C (Low)" }]);
    expect(added.map((e) => [e.modelId, e.label, e.priority])).toEqual([["b-high", "B (Antigravity)", 1], ["c-low", "C (Antigravity)", 2]]);
  });

  it("gives Helium the frontend task, lets it edit only its own copy, and waits for the merge", async () => {
    const t = setup((req) => (Object.entries(FILES).forEach(([f, text]) => fs.writeFileSync(path.join(req.worktreePath, f), text)), {}));
    await t.rpc("agy.join");
    const { run } = await t.build();
    expect(run.tasks.page!.employeeId).toBe(HELIUM);
    expect(t.seen[0]).toMatchObject({ modelId: "gemini-helium-high", editFiles: true, role: "builder" });
    expect(t.seen[0]!.worktreePath).not.toBe(t.root);
    expect(t.seen[0]!.prompt).toContain("directly with your file tools");
    expect(t.seen[0]!.prompt).not.toContain("fenced block");
    expect(fs.existsSync(path.join(t.root, "sum.mjs"))).toBe(false);
  });

  it("hands over to Hydrogen and then the local model when the plan's limit is reached", async () => {
    const t = setup(() => ({ status: "failed", output: "", error: "Weekly quota reached." }));
    await t.rpc("agy.join");
    const { run } = await t.build();
    expect(run.tasks.page!.attempts.map((a) => [a.employeeId, a.kind])).toEqual([[HELIUM, "quota"], [HYDROGEN, "quota"], ["ollama/qwen3.5:4b", null]]);
  });

  it("cannot be the Brain", async () => {
    const t = setup(() => ({}));
    await expect(t.rpc("brain.save", { routes: [{ provider: "antigravity", modelId: "gemini-helium-high" }], customEndpoint: null })).rejects.toThrow();
  });
});
