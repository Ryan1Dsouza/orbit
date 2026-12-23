import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RelayStore } from "./store.js";
import { createWorkerHandler } from "./worker.js";

// Drives the same JSON-RPC lines the desktop sends. Only the model servers are scripted.

const temps: string[] = [];
const stores: RelayStore[] = [];
afterEach(() => {
  stores.splice(0).forEach((s) => s.close());
  temps.splice(0).forEach((t) => fs.rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
});
const temp = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relay-rpc-")));
  temps.push(dir);
  return dir;
};
const PLAN = JSON.stringify({
  objective: "Add sum", decisions: [], contracts: [], launch: null,
  tasks: [{ id: "sum", title: "Sum", description: "Write sum", role: "general", files: ["sum.mjs", "sum.test.mjs"], dependsOn: [], contracts: [], acceptance: ["adds"], complexity: "small" }],
});
const FILES = "```js path=sum.mjs\nexport const sum = (a, b) => a + b;\n```\n```js path=sum.test.mjs\nimport test from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { sum } from \"./sum.mjs\";\ntest(\"sum\", () => { assert.equal(sum(2, 3), 5); });\n```";
const reply = (system: string) =>
  system.startsWith("Classify") ? '{"userInterface":false,"server":false,"storage":false,"otherParts":[]}'
    : system.includes("project manager") ? PLAN
      : system.startsWith("You review") ? '{"findings":[]}' : FILES;

function worker(cloudUp = true, listStatus = 200) {
  const calls: { url: string; auth: string | null; model: string; chat_template_kwargs?: unknown }[] = [];
  const events: { params: { projectMessage?: { type: string } } }[] = [];
  const store = new RelayStore(":memory:");
  stores.push(store);
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "qwen3.5:4b", size: 1 }] });
    if (url.endsWith("/models")) {
      if (!cloudUp) throw new TypeError("fetch failed");
      return Response.json({ data: [{ id: "qwen3-32b" }] }, { status: listStatus });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as { model: string; messages: { content: string }[] };
    calls.push({ url, auth: new Headers(init?.headers).get("authorization"), model: body.model, chat_template_kwargs: (body as { chat_template_kwargs?: unknown }).chat_template_kwargs });
    const text = reply(body.messages[0]!.content);
    if (url.startsWith("https://brain.example")) {
      if (!cloudUp) throw new TypeError("fetch failed");
      // Qwen3 and similar models put their reasoning, braces included, before the answer.
      return Response.json({ choices: [{ message: { content: `<think>Maybe {"objective": 1}?</think>\n${text}` } }] });
    }
    return Response.json({ message: { content: text }, done_reason: "stop" });
  };
  const handler = createWorkerHandler({
    store,
    teamOptions: { fetchFn, loaderOptions: { env: {}, envFilePath: path.join(temp(), "none.env") } } as never,
    onNotification: (n: unknown) => events.push(n as never),
  } as never);
  let id = 0;
  const rpc = async <T,>(method: string, params: unknown = {}): Promise<T> => {
    const out = await handler.handleLineAsync(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }));
    const res = (typeof out === "string" ? JSON.parse(out) : out) as { result?: T; error?: { message: string } };
    if (res.error) throw new Error(res.error.message);
    return res.result as T;
  };
  const wait = async (runId: string, status: string) => {
    for (let i = 0; i < 200; i++) {
      const { run } = await rpc<{ run: { status: string; summary: string; brain: unknown } }>("project.get", { runId });
      if (run.status === status) return run;
      if (["failed", "needs_attention"].includes(run.status)) throw new Error(run.summary);
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`never reached ${status}`);
  };
  const project = () => {
    const root = path.join(temp(), "app");
    fs.mkdirSync(root);
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...a], { cwd: root, stdio: "ignore", windowsHide: true });
    git("init", "-b", "main");
    git("commit", "--allow-empty", "-m", "base");
    return root;
  };
  return { rpc, wait, project, calls, events };
}

describe("project RPC", { timeout: 60_000 }, () => {
  it("runs start, plan, approve and merge through the worker, and streams the messages", async () => {
    const w = worker();
    const root = w.project();
    const { runId } = await w.rpc<{ runId: string }>("project.start", { goal: "Add a sum helper", projectRoot: root });
    await w.wait(runId, "awaiting_plan_approval");
    await expect(w.rpc("project.look", { runId, start: true })).rejects.toThrow(/once its tests have passed/);
    await w.rpc("project.approve", { runId });
    await w.wait(runId, "awaiting_merge_approval");
    expect(await w.rpc("project.look", { runId })).toMatchObject({ url: null, canStart: false });
    await expect(w.rpc("project.merge", { runId })).rejects.toThrow(/humanApproved/);
    expect(await w.rpc("project.merge", { runId, humanApproved: true })).toMatchObject({ status: "applied" });
    expect(fs.existsSync(path.join(root, "sum.mjs"))).toBe(true);
    const streamed = w.events.map((e) => e.params.projectMessage?.type);
    expect(streamed).toEqual(expect.arrayContaining(["PLAN_PROPOSED", "TASK_COMPLETED", "RUN_MERGED"]));
    const { employees } = await w.rpc<{ employees: { provider: string; record: { passed: number } }[] }>("employees.list");
    expect(employees.find((e) => e.provider === "ollama")!.record.passed).toBe(1);
  });

  it("plans with a configured endpoint and falls back to the local model when it is down", async () => {
    const endpoint = { routes: [{ provider: "custom-openai", modelId: "qwen3-32b" }], customEndpoint: { baseUrl: "https://brain.example/v1", modelId: "qwen3-32b" } };
    for (const [up, route] of [[true, "custom-openai/qwen3-32b"], [false, "ollama/qwen3.5:4b"]] as const) {
      const w = worker(up);
      await w.rpc("brain.save", endpoint);
      expect(await w.rpc("brain.get")).toMatchObject({ routes: ["custom-openai/qwen3-32b", "ollama/qwen3.5:4b"] });
      const { runId } = await w.rpc<{ runId: string }>("project.start", { goal: "Add a sum helper", projectRoot: w.project() });
      expect((await w.wait(runId, "awaiting_plan_approval")).brain).toMatchObject({ route, usedBackup: !up });
      expect(w.calls[0]!.url).toMatch(/^https:\/\/brain\.example\/v1\/chat\/completions/);
      // Only planning goes to the Brain; the builder stays on the employee that was enabled.
      await w.rpc("project.approve", { runId });
      await w.wait(runId, "awaiting_merge_approval");
      expect(w.calls.at(-1)!.model).toBe("qwen3.5:4b");
    }
  });

  it("checks the Brain's health without spending a request on the model", async () => {
    const save = (w: ReturnType<typeof worker>, modelId = "qwen3-32b") => w.rpc("brain.save", { routes: [{ provider: "custom-openai", modelId, timeoutSeconds: 150 }], customEndpoint: { baseUrl: "https://brain.example/v1", modelId, disableThinking: true } });
    const health = async (w: ReturnType<typeof worker>) => (await w.rpc<{ routes: { id: string; state: string }[] }>("brain.health")).routes;
    const up = worker();
    await save(up);
    expect(await health(up)).toMatchObject([{ id: "custom-openai/qwen3-32b", role: "primary", state: "ready", models: ["qwen3-32b"] }, { id: "ollama/qwen3.5:4b", role: "backup", state: "ready" }]);
    expect(up.calls).toHaveLength(0);
    await save(up, "another");
    expect((await health(up))[0]).toMatchObject({ state: "model_missing" });
    const locked = worker(true, 401);
    await save(locked);
    expect((await health(locked))[0]).toMatchObject({ state: "not_authorized" });
    const down = worker(false);
    await save(down);
    expect((await health(down))[0]).toMatchObject({ state: "unreachable" });
    await expect(up.rpc("brain.save", { routes: [{ provider: "ollama", modelId: "x", timeoutSeconds: 181 }], customEndpoint: null })).rejects.toThrow(/timeoutSeconds/);
    await up.rpc("brain.test", { provider: "custom-openai", modelId: "qwen3-32b", timeoutSeconds: 150 });
    expect(up.calls.at(-1)!.chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  it("plans offline: exports a request, refuses a bad reply with a corrected request, and imports a good one as offline", async () => {
    const w = worker();
    const root = w.project();
    const started = await w.rpc<{ runId: string; status: string }>("project.start", { goal: "Add a sum helper", projectRoot: root, planning: "offline" });
    expect(started.status).toBe("awaiting_offline_plan");
    const { runId } = started;
    const { request } = await w.rpc<{ fileName: string; request: any }>("project.planRequest", { runId });
    expect(request).toMatchObject({ format: "relay-brain-request/1", cases: [{ id: runId, kind: "plan" }] });
    expect(request.cases[0].user).toContain("Add a sum helper");
    expect(JSON.stringify(request)).not.toContain(root.replace(/\\/g, "\\\\"));

    const attempt = (raw: string) => ({ raw, latencySeconds: 40, promptTokens: 1, completionTokens: 1, finishReason: "stop", error: null, problems: [] });
    const report = (raw: string, id = runId) => ({
      format: "relay-brain-report/1", formatId: request.formatId, model: { id: "qwen3-32b" }, startedAt: "2026-12-22T00:00:00Z",
      cases: [{ id, kind: "plan", taskLimit: 1, size: attempt(reply("Classify")), attempts: [attempt(raw)] }],
    });
    await expect(w.rpc("project.importPlan", { runId, report: report(PLAN, "run-other") })).rejects.toThrow(/another run/);
    const bad = await w.rpc<{ accepted: boolean; problems: string[]; request: any }>("project.importPlan", { runId, report: report(PLAN.replace('"sum.mjs"', '"../outside.mjs"')) });
    expect(bad.accepted).toBe(false);
    expect(bad.request.cases[0].user).toContain("YOUR PREVIOUS ANSWER WAS REJECTED");
    await expect(w.rpc("project.approve", { runId })).rejects.toThrow(/not possible/);

    expect(await w.rpc("project.importPlan", { runId, report: report(PLAN) })).toMatchObject({ accepted: true });
    const { run } = await w.rpc<{ run: any }>("project.get", { runId });
    expect(run).toMatchObject({ status: "awaiting_plan_approval", planSource: "offline", brain: { route: null } });
    expect(run.planNotes[0]).toMatch(/imported from a file[\s\S]*not a live connection/i);
    expect(w.calls).toHaveLength(0);
    await w.rpc("project.approve", { runId });
    await w.wait(runId, "awaiting_merge_approval");
  });

  it("refuses an unencrypted remote Brain and unapproved cloud benchmarks", async () => {
    const w = worker();
    await expect(w.rpc("brain.save", { routes: [], customEndpoint: { baseUrl: "http://brain.example/v1", modelId: "x" } })).rejects.toThrow(/HTTPS/);
    const { employees } = await w.rpc<{ employees: { id: string; provider: string }[] }>("employees.list");
    await expect(w.rpc("employees.benchmark", { id: employees.find((e) => e.provider === "groq")!.id })).rejects.toThrow(/Confirm/);
    expect(w.calls).toHaveLength(0);
  });

  it("tries a model that is turned off without putting it on the team, but never a paid one", async () => {
    const w = worker();
    const all = async () => (await w.rpc<{ employees: { id: string; provider: string; enabled: boolean }[] }>("employees.list")).employees;
    const id = async (p: string) => (await all()).find((e) => e.provider === p)!.id;
    const local = (await all()).find((e) => e.provider === "ollama")!;
    const { state, detail, tested, currentTask, health, record, ...saved } = local as Record<string, unknown>;
    await w.rpc("employees.save", { employee: { ...saved, enabled: false } });
    expect(await w.rpc("employees.benchmark", { id: local.id })).toMatchObject({ results: [{ passed: false }, { passed: false }], problem: null });
    expect((await all()).find((e) => e.id === local.id)!.enabled).toBe(false);
    await expect(w.rpc("employees.benchmark", { id: await id("codex"), authorized: true })).rejects.toThrow(/cannot be benchmarked/);
  });

  it("adds discovered models turned off", async () => {
    const w = worker();
    await w.rpc("brain.save", { routes: [], customEndpoint: { baseUrl: "https://brain.example/v1", modelId: "qwen3-32b" } });
    const { added } = await w.rpc<{ added: { modelId: string; enabled: boolean }[] }>("employees.discover");
    expect(added).toContainEqual(expect.objectContaining({ modelId: "qwen3-32b", enabled: false }));
  });
});

it("connects a provider over RPC and shows it as available", async () => {
  const { rpc } = worker();
  const groq = async () => (await rpc<{ employees: { provider: string; state: string }[] }>("employees.list")).employees.find((e) => e.provider === "groq")?.state;
  const { employees } = await rpc<{ employees: Record<string, unknown>[] }>("employees.list");
  const { id, label, provider, modelId, connection, roles, pinnedRoles, priority, cost, contextTokens, tools } = employees.find((e) => e.provider === "groq")!;
  await rpc("employees.save", { employee: { id, label, provider, modelId, connection, enabled: true, roles, pinnedRoles, priority, cost, contextTokens, tools } });
  try {
    await rpc("keys.set", { provider: "groq", key: "test-key-0123456789" });
    expect(await groq()).toBe("unverified");
    expect(await rpc("keys.verify", { provider: "groq" })).toMatchObject({ ok: true });
    expect(await groq()).toBe("available");
    expect(await rpc("keys.status")).toMatchObject({ groq: { source: "stored", verified: true } });
  } finally {
    await rpc("keys.set", { provider: "groq", key: null });
  }
});
