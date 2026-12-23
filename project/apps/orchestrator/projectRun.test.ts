import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelRequest } from "./brain.js";
import { CutOffError } from "./failures.js";
import { EmployeeRegistry } from "./employees.js";
import type { PlanDraft } from "./projectPlan.js";
import { measureOverlap, ProjectRunner, serverTestHelper } from "./projectRun.js";
import { SessionSupervisor } from "./sessions.js";
import { RelayStore } from "./store.js";

// The model is scripted. Git, worktrees, SQLite, node --test, the launch check and the merge are real.

const temps: string[] = [];
const stores = new Set<RelayStore>();
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Relay Test", "-c", "user.email=relay-test@example.invalid", ...args], {
    cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
function repo(files: Record<string, string> = { "NOTES.md": "keep me\n" }): string {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relay-run-")));
  temps.push(parent);
  const dir = path.join(parent, "app");
  fs.mkdirSync(dir);
  git(dir, "init", "-b", "main");
  git(dir, "config", "core.autocrlf", "false");
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  git(dir, "add", ".");
  git(dir, "commit", "-m", "base");
  return dir;
}
afterEach(() => {
  for (const s of stores) s.close();
  stores.clear();
  for (const t of temps.splice(0)) fs.rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const file = (p: string, body: string) => `\`\`\`js path=${p}\n${body}\n\`\`\``;
const SUM = file("sum.mjs", "export const sum = (a, b) => a + b;");
const SUM_TEST = file("sum.test.mjs", `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "./sum.mjs";\ntest("sum", () => { assert.equal(sum(2, 3), 5); });`);
const onePlan: PlanDraft = {
  objective: "Add sum", decisions: ["Use ES modules"], contracts: [], launch: null,
  tasks: [{ id: "sum", title: "Sum", description: "Write sum", role: "general", files: ["sum.mjs", "sum.test.mjs"], dependsOn: [], contracts: [], acceptance: ["adds"], complexity: "small" }],
};

const SERVER = (field: string) => file("server.mjs", `import http from "node:http";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
export const app = () => http.createServer((q, r) => {
  if (q.url === "/api/items") { r.setHeader("content-type", "application/json"); return r.end(JSON.stringify([{ ${field}: "one" }])); }
  r.setHeader("content-type", "text/html"); r.end(fs.readFileSync(new URL("./public/index.html", import.meta.url)));
});
if (process.argv[1] === fileURLToPath(import.meta.url)) app().listen(process.env.PORT ?? 3000);`);
const PAGE = (field: string) => `\`\`\`html path=public/index.html\n<script>fetch("/api/items").then(r=>r.json()).then(x=>document.title=x[0].${field})</script>\n\`\`\``;
const APP_TEST = (field: string) => file("test/app.test.mjs", `import test from "node:test";
import assert from "node:assert/strict";
import { app } from "../server.mjs";
test("items", async (t) => {
  const s = app(); await new Promise((r) => s.listen(0, r));
  t.after(() => new Promise((r) => { s.closeAllConnections(); s.close(r); }));
  const res = await fetch("http://127.0.0.1:" + s.address().port + "/api/items");
  assert.deepEqual(await res.json(), [{ ${field}: "one" }]);
});`);
const appPlan: PlanDraft = {
  objective: "Item list app", decisions: ["Node http server"],
  contracts: [{ id: "items-api", title: "Items API", kind: "api", items: [{ name: "GET /api/items", input: "", output: "[{ name: string }]", errors: "none" }] }],
  launch: "node server.mjs",
  tasks: [
    { id: "backend", title: "API", description: "Serve items", role: "backend", files: ["server.mjs"], dependsOn: [], contracts: ["items-api"], acceptance: ["GET /api/items works"], complexity: "medium" },
    { id: "frontend", title: "Page", description: "Show items", role: "frontend", files: ["public/**"], dependsOn: [], contracts: ["items-api"], acceptance: ["shows items"], complexity: "medium" },
    { id: "tests", title: "Tests", description: "Test the API", role: "tester", files: ["test/app.test.mjs"], dependsOn: ["backend", "frontend"], contracts: ["items-api"], acceptance: ["tests pass"], complexity: "small" },
  ],
};
const fieldIn = (prompt: string) => (prompt.includes("{ title: string }") ? "title" : "name");
const buildApp = async (r: ModelRequest, id: string) => {
  await new Promise((res) => setTimeout(res, id === "tests" ? 0 : 150));
  const f = fieldIn(r.user);
  return id === "backend" ? SERVER(f) : id === "frontend" ? PAGE(f) : APP_TEST(f);
};

interface Script {
  plan?: unknown;
  worker: (r: ModelRequest, taskId: string, attempt: number) => string | Promise<string>;
  brain?: (r: ModelRequest) => string;
  providers?: string[];
  brainRoutes?: { provider: string; modelId: string }[];
  store?: RelayStore;
  setup?: (reg: EmployeeRegistry) => void;
  testCheck?: "matches" | "contradicts";
  review?: (r: ModelRequest) => { severity: string; file: string; problem: string; evidence: string }[];
}
function team(script: Script) {
  const store = script.store ?? new RelayStore(":memory:");
  stores.add(store);
  const registry = new EmployeeRegistry(store, async (es) =>
    new Map(es.map((e) => [e.id, { installed: true, authenticated: true, reachable: true, cooldownUntilMs: null, detail: "" }])));
  for (const p of registry.profiles()) registry.save({ ...p, enabled: (script.providers ?? ["ollama"]).includes(p.provider) });
  script.setup?.(registry);
  const requests: { taskId: string; request: ModelRequest }[] = [];
  const attempts = new Map<string, number>();
  const runner = new ProjectRunner({
    store, registry, supervisor: new SessionSupervisor(),
    brainRoutes: () => script.brainRoutes ?? [{ provider: "ollama", modelId: "qwen3.5:4b" }],
    call: async (r) => {
      if (r.system.startsWith("You review")) return { text: JSON.stringify({ findings: script.review?.(r) ?? [] }) };
      const taskId = /YOUR TASK \(([\w-]+)\)/.exec(r.user)?.[1];
      if (!taskId) {
        if (r.system.startsWith("Classify")) return { text: '{"userInterface":true,"server":true,"storage":true,"otherParts":[]}' };
        if (r.system.startsWith("You check one line")) return { text: JSON.stringify({ agreed: "[{ name: string }]", checked: "x", verdict: script.testCheck ?? "not_agreed" }) };
        const custom = script.brain?.(r);
        if (custom !== undefined) return { text: custom };
        if (r.system.includes("project manager of a software team")) return { text: JSON.stringify(script.plan) };
        throw new Error(`Unscripted Brain request: ${r.system.slice(0, 80)}`);
      }
      requests.push({ taskId, request: r });
      const n = (attempts.get(taskId) ?? 0) + 1;
      attempts.set(taskId, n);
      return { text: await script.worker(r, taskId, n) };
    },
  });
  const types = (runId: string) => runner.messages(runId).map((m) => m.type);
  const planned = async (projectRoot: string, goal = "Build it") => {
    const { runId } = runner.start({ goal, projectRoot });
    return runner.settled(runId);
  };
  const built = async (projectRoot: string) => {
    const { runId } = await planned(projectRoot);
    await runner.approve(runId);
    return runner.settled(runId);
  };
  return { runner, registry, store, requests, types, planned, built };
}

describe("project run", { timeout: 90_000 }, () => {
  it("A: takes one sentence to a merged, tested change with one worker", async () => {
    const root = repo();
    const t = team({ plan: onePlan, worker: () => `${SUM}\n${SUM_TEST}` });
    const plan = await t.planned(root, "Add a sum helper");
    expect(plan).toMatchObject({ status: "awaiting_plan_approval", planSource: "brain" });
    expect(t.requests).toHaveLength(0);
    await t.runner.approve(plan.runId);
    const done = await t.runner.settled(plan.runId);
    expect(done).toMatchObject({ status: "awaiting_merge_approval", includedFiles: ["sum.mjs", "sum.test.mjs"], tests: { passed: true }, review: { verdict: "approved" } });
    expect(fs.existsSync(path.join(root, "sum.mjs"))).toBe(false);
    expect(t.runner.merge(plan.runId).status).toBe("applied");
    expect(fs.readFileSync(path.join(root, "sum.mjs"), "utf8")).toContain("a + b");
    expect(fs.readFileSync(path.join(root, "NOTES.md"), "utf8")).toBe("keep me\n");
    expect(t.runner.get(plan.runId).status).toBe("completed");
    expect(t.runner.merge(plan.runId).status).toBe("already_merged");
    expect(t.store.listProjectMemory(root).map((m) => m.content).join("\n")).toContain("Use ES modules");
  });

  it("B: divides a goal, runs both sides at once under one contract, and gives the tester their real files", async () => {
    const t = team({ plan: appPlan, worker: buildApp });
    const done = await t.built(repo());
    expect(done.summary).toMatch(/Ready/);
    expect(done).toMatchObject({ status: "awaiting_merge_approval", maxObservedWorkers: 2, launch: { ok: true, serves: true } });
    expect(done.overlapMs).toBeGreaterThan(0);
    const promptOf = (id: string) => t.requests.find((r) => r.taskId === id)!.request.user;
    for (const id of ["backend", "frontend"]) expect(promptOf(id)).toContain("CONTRACT items-api (version 1");
    expect(promptOf("tests")).toContain("--- server.mjs ---");
    expect(t.types(done.runId)).toEqual(expect.arrayContaining(["PLAN_PROPOSED", "CONTRACT_APPROVED", "TASK_ASSIGNED", "TASK_STARTED", "TASK_COMPLETED", "REVIEW_COMPLETED"]));
  });

  it("uses the same plan one task at a time when only one worker is allowed", async () => {
    const t = team({ plan: appPlan, worker: buildApp, setup: (r) => r.saveSettings({ maxWorkers: 1 }) });
    const done = await t.built(repo());
    expect(done).toMatchObject({ status: "awaiting_merge_approval", maxObservedWorkers: 1, overlapMs: 0 });
  });

  it("does not write or merge a file the task does not own", async () => {
    const t = team({ plan: onePlan, worker: () => [SUM, SUM_TEST, "```md path=NOTES.md\nhijacked\n```"].join("\n") });
    const done = await t.built(repo());
    expect(done.includedFiles).toEqual(["sum.mjs", "sum.test.mjs"]);
    expect(t.types(done.runId)).toContain("UNAUTHORIZED_EDIT");
  });

  it("runs the tests itself and sends the real failure back for repair", async () => {
    const t = team({ plan: onePlan, worker: (_r, _id, n) => `${n === 1 ? SUM.replace("a + b", "a - b") : SUM}\n${SUM_TEST}` });
    const done = await t.built(repo());
    expect(done.status).toBe("awaiting_merge_approval");
    expect(t.requests[1]!.request.user).toMatch(/FIX THIS NOW[\s\S]*node --test[\s\S]*-1/);
  });

  it("keeps the complete files of a reply that was cut off", async () => {
    const t = team({
      plan: onePlan,
      worker: (_r, _id, n) => {
        if (n === 1) throw new CutOffError(100, `${SUM}\n\`\`\`js path=sum.test.mjs\nimport test`);
        return SUM_TEST;
      },
    });
    const done = await t.built(repo());
    expect(done.status).toBe("awaiting_merge_approval");
    expect(t.requests).toHaveLength(2);
    expect(t.requests[1]!.request.user).toMatch(/cut off[\s\S]*sum\.test\.mjs is missing/);
  });

  it("explains a misplaced await, notices an identical retry and varies the next one", async () => {
    const bad = file("sum.mjs", "export function sum(a, b) {\n  await 1;\n  return a + b;\n}");
    const t = team({ plan: onePlan, worker: (_r, _id, n) => `${n < 3 ? bad : SUM}\n${SUM_TEST}` });
    const done = await t.built(repo());
    expect(done.status).toBe("awaiting_merge_approval");
    expect(t.requests[1]!.request.user).toMatch(/mark the function that contains it as async/);
    expect(t.requests[2]!.request.user).toMatch(/exactly the same files/);
    expect(t.requests.map((r) => r.request.temperature)).toEqual([0.2, 0.4, 0.6]);
    // Shown its own broken file, a small model copies it. After an identical answer it starts afresh.
    expect(t.requests[1]!.request.user).toContain("await 1;\n  return a + b");
    expect(t.requests[2]!.request.user).not.toContain("await 1;\n  return a + b");
    expect(t.requests[2]!.request.user).toMatch(/write .*again from the start/i);
  });

  it("refuses a repair that weakens an existing assertion", async () => {
    const existing = { "sum.mjs": "export const sum = (a, b) => a + b;\n", "sum.test.mjs": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "./sum.mjs";\ntest("sum", () => {\n  assert.equal(sum(2, 3), 5);\n});\n` };
    const t = team({ plan: onePlan, worker: () => `${SUM.replace("a + b", "a - b")}\n${SUM_TEST.replace("sum(2, 3), 5", "sum(2, 3), -1")}` });
    const done = await t.built(repo(existing));
    expect(done.status).toBe("needs_attention");
    expect(done.tasks.sum!.error).toMatch(/assertion the project already had/);
  });

  it("D: replaces a rate-limited employee and hands over the context", async () => {
    const t = team({
      plan: onePlan, providers: ["ollama", "groq"],
      setup: (r) => r.save({ ...r.profiles().find((p) => p.provider === "groq")!, priority: 1 }),
      worker: (r) => {
        if (r.route.provider === "groq") throw new Error("HTTP 429 rate limit reached");
        return `${SUM}\n${SUM_TEST}`;
      },
    });
    const done = await t.built(repo());
    expect(done.status).toBe("awaiting_merge_approval");
    expect(done.tasks.sum).toMatchObject({ employeeId: "ollama/qwen3.5:4b", replacements: 1 });
    expect(t.requests[1]!.request.user).toMatch(/HANDOFF[\s\S]*rate_limit/);
    expect(t.types(done.runId)).toContain("WORKER_REPLACED");
  });

  it("replaces an employee whose work keeps failing, and the next one sees that work", async () => {
    const t = team({
      plan: onePlan, providers: ["ollama", "groq"],
      setup: (r) => r.save({ ...r.profiles().find((p) => p.provider === "groq")!, priority: 1 }),
      worker: (r) => `${r.route.provider === "groq" ? SUM.replace("a + b", "a * b") : SUM}\n${SUM_TEST}`,
    });
    const done = await t.built(repo());
    expect(done.status).toBe("awaiting_merge_approval");
    const ids = t.requests.map((r) => r.request.route.provider);
    expect(ids).toEqual(["groq", "groq", "groq", "ollama"]);
    expect(t.requests[3]!.request.user).toContain("a * b");
    const groq = (await t.registry.list()).find((e) => e.provider === "groq")!;
    expect(groq.record).toMatchObject({ passed: 0, failed: 1 });
  });

  it("replaces a chosen model only when it cannot work, and nobody for a broken computer", async () => {
    const run = async (o: { fail: string | null; chosen?: string; backup?: boolean }) => {
      const chosen = o.chosen ?? "groq";
      const t = team({
        plan: onePlan, providers: ["ollama", "groq"],
        setup: (r) => { r.save({ ...r.profiles().find((p) => p.provider === chosen)!, priority: 1, pinnedRoles: ["general"] }); r.saveSettings({ backup: o.backup ?? true }); },
        worker: (r) => {
          if (r.route.provider !== chosen) return `${SUM}\n${SUM_TEST}`;
          if (o.fail) throw new Error(o.fail);
          return `${SUM.replace("a + b", "a * b")}\n${SUM_TEST}`;
        },
      });
      const done = await t.built(repo());
      return { status: done.status, sum: done.tasks.sum!, used: [...new Set(t.requests.map((r) => r.request.route.provider))] };
    };
    const limited = await run({ fail: "HTTP 429" });
    expect(limited).toMatchObject({ status: "awaiting_merge_approval", used: ["groq", "ollama"], sum: { standIn: expect.stringMatching(/usage limit.*stands in/) } });
    expect(await run({ fail: "HTTP 429", backup: false })).toMatchObject({ status: "needs_attention", used: ["groq"], sum: { error: expect.stringMatching(/pinned/) } });
    // Its work was bad, which is the user's to judge.
    expect(await run({ fail: null })).toMatchObject({ status: "needs_attention", used: ["groq"] });
    // Work meant for this computer is not sent online, also not through the debugger role.
    expect(await run({ fail: "ECONNREFUSED", chosen: "ollama" })).toMatchObject({ status: "needs_attention", used: ["ollama"] });
    expect(await run({ fail: "ENOSPC: no space left on device" })).toMatchObject({ used: ["groq"], sum: { error: expect.stringMatching(/another employee would not help/) } });
  });

  it("E: a changed contract reopens finished work that used the old version", async () => {
    const items = [{ name: "GET /api/items", input: "", output: "[{ title: string }]", errors: "none" }];
    const t = team({
      plan: appPlan,
      brain: (r) => (r.system.includes("asks to change a shared contract") ? JSON.stringify({ approve: true, reason: "Clearer", items }) : undefined) as string,
      worker: (r, id, n) => (id === "tests" && n === 1 ? "CONTRACT_CHANGE items-api: rename name to title" : buildApp(r, id)),
    });
    const done = await t.built(repo());
    expect(done.status).toBe("awaiting_merge_approval");
    expect(done.plan!.contracts[0]!.version).toBe(2);
    for (const id of ["backend", "frontend", "tests"]) expect(done.tasks[id]!.builtAgainst).toEqual({ "items-api": 2 });
    const server = fs.readFileSync(path.join(done.candidatePath!, "server.mjs"), "utf8");
    expect(server).toContain('title: "one"');
    expect(fs.readFileSync(path.join(done.candidatePath!, "public/index.html"), "utf8")).toContain("x[0].title");
    const changed = t.runner.messages(done.runId).find((m) => m.type === "CONTRACT_CHANGED")!;
    expect(changed.data).toMatchObject({ version: 2, affected: ["backend", "frontend", "tests"] });
  });

  it("the Brain answers a routine question and the worker receives the answer", async () => {
    const t = team({
      plan: onePlan,
      brain: (r) => (r.system.includes("answering an employee") ? '{"answer":"Return a number.","needsHuman":false}' : undefined) as string,
      worker: (_r, _id, n) => (n === 1 ? "QUESTION: Should sum return a number or a string?" : `${SUM}\n${SUM_TEST}`),
    });
    const done = await t.built(repo());
    expect(done.status).toBe("awaiting_merge_approval");
    expect(t.requests[1]!.request.user).toContain("A (brain): Return a number.");
  });

  it("asks the user when the Brain cannot decide, and continues with the answer", async () => {
    const t = team({
      plan: onePlan,
      brain: (r) => (r.system.includes("answering an employee") ? '{"answer":"","needsHuman":true}' : undefined) as string,
      worker: (_r, _id, n) => (n === 1 ? "QUESTION: Which currency?" : `${SUM}\n${SUM_TEST}`),
    });
    const waiting = await t.built(repo());
    expect(waiting).toMatchObject({ status: "needs_attention", tasks: { sum: { status: "waiting_answer" } } });
    t.runner.answer(waiting.runId, waiting.questions[0]!.id, "Euro");
    const done = await t.runner.settled(waiting.runId);
    expect(done.status).toBe("awaiting_merge_approval");
    expect(t.requests[1]!.request.user).toContain("A (user): Euro");
  });

  it("sends a combined failure to the task the Brain blames", async () => {
    const wrong = SERVER("name").replace('"one"', '"two"');
    const t = team({
      plan: appPlan, setup: (r) => r.saveSettings({ maxReplacements: 0 }),
      brain: (r) => (r.system.includes("combined project failed") ? '{"taskId":"backend","instruction":"Return one"}' : undefined) as string,
      // The tester's own check fails too, so make the test valid alone and break the page the launch check opens.
      worker: async (r, id, n) => (id === "backend" ? (n === 1 ? SERVER("name").replace("./public/index.html", "./public/missing.html") : SERVER("name")) : buildApp(r, id)),
    });
    expect(wrong).toContain("two");
    const done = await t.built(repo());
    expect(done.status).toBe("awaiting_merge_approval");
    expect(done.repairRounds).toBe(1);
    expect(t.requests.filter((r) => r.taskId === "backend")[1]!.request.user).toMatch(/Return one[\s\S]*did not work/);
  });

  it("hands a failing test to the employee whose code is wrong, keeping the test", async () => {
    const t = team({
      plan: appPlan,
      brain: (r) => (r.system.includes("combined project failed") ? '{"taskId":"backend","instruction":"Return one"}' : undefined) as string,
      worker: (r, id, n) => (id === "backend" && n === 1 ? SERVER("name").replace('"one"', '"two"') : buildApp(r, id)),
    });
    const done = await t.built(repo());
    expect(done.status).toBe("awaiting_merge_approval");
    expect(t.requests.map((r) => r.taskId).slice(2)).toEqual(["tests", "backend"]);
    expect(t.requests[3]!.request.user).toMatch(/--- test\/app\.test\.mjs ---/);
    expect(done.repairRounds).toBe(1);
  });

  it("corrects a test that contradicts the plan without touching the right code", async () => {
    const wrong = APP_TEST("name").replace(/"one"/g, '"three"');
    const t = team({ plan: appPlan, testCheck: "contradicts", worker: (r, id, n) => (id === "tests" && n === 1 ? wrong : buildApp(r, id)) });
    const done = await t.built(repo());
    expect(done.status).toBe("awaiting_merge_approval");
    expect(t.requests.map((r) => r.taskId).slice(2)).toEqual(["tests", "tests"]);
    expect(t.requests[3]!.request.user).toMatch(/The test is wrong, not the program[\s\S]*three[\s\S]*contradicts the contract/);
    expect(t.types(done.runId)).toContain("TEST_QUESTIONED");
  });

  it("never changes tests that match the plan, and lets the debugger take over the wrong code", async () => {
    const t = team({
      plan: appPlan, testCheck: "matches", providers: ["ollama", "groq"],
      setup: (reg) => reg.save({ ...reg.profiles().find((p) => p.provider === "groq")!, roles: ["debugger"] }),
      brain: (r) => (r.system.includes("combined project failed") ? '{"taskId":"tests","instruction":"Expect two"}' : undefined) as string,
      worker: (r, id) => (id === "backend" && r.route.provider === "ollama" ? SERVER("name").replace('"one"', '"two"') : buildApp(r, id)),
    });
    const done = await t.built(repo());
    expect(done.status).toBe("awaiting_merge_approval");
    expect(t.requests.filter((r) => r.taskId === "tests")).toHaveLength(1);
    expect(t.requests.at(-1)).toMatchObject({ taskId: "backend", request: { route: { provider: "groq" } } });
  });

  const flaw = { severity: "blocking", file: "server.mjs", problem: "Items come back unsorted", evidence: "GET /api/items" };
  const withReviewer = (reg: EmployeeRegistry) => void reg.save({ ...reg.profiles().find((p) => p.provider === "groq")!, roles: ["reviewer"] });

  it("sends a chosen reviewer's findings to the owner of the file and looks again", async () => {
    let looks = 0;
    const t = team({ plan: appPlan, providers: ["ollama", "groq"], setup: withReviewer, worker: buildApp, review: () => (looks++ === 0 ? [flaw, { ...flaw, severity: "minor", problem: "Long line" }] : []) });
    const done = await t.built(repo());
    expect([done.status, looks, done.openFindings, done.review!.verdict]).toEqual(["awaiting_merge_approval", 2, [], "approved"]);
    const again = t.requests.filter((r) => r.taskId === "backend")[1]!.request.user;
    expect(again).toMatch(/reviewer found problems[\s\S]*unsorted/);
    expect(again).not.toContain("Long line");
  });

  it("gives work that comes back to whoever solved it, not to someone who could not", async () => {
    let looks = 0;
    const t = team({
      plan: appPlan, providers: ["ollama", "groq"], review: () => (looks++ === 0 ? [flaw] : []),
      setup: (reg) => void reg.save({ ...reg.profiles().find((p) => p.provider === "groq")!, roles: ["reviewer", "debugger"] }),
      worker: (r, id, n) => (id === "backend" && n <= 3 ? file("server.mjs", `const broken${n} = ;`) : buildApp(r, id)),
    });
    const done = await t.built(repo());
    const who = done.tasks.backend!.attempts.map((a) => [a.employeeId, a.outcome]);
    expect(done.status).toBe("awaiting_merge_approval");
    expect(who.at(-1)).toEqual(who.at(-2));
    expect(who.at(-1)![1]).toBe("accepted");
    expect(who.at(-1)![0]).not.toBe(who[0]![0]);
  });

  it("holds the merge while findings are open, and only shows what a stand-in thinks", async () => {
    const t = team({ plan: appPlan, providers: ["ollama", "groq"], setup: withReviewer, worker: buildApp, review: () => [flaw] });
    const done = await t.built(repo());
    expect([done.status, done.reviewRounds]).toEqual(["awaiting_merge_approval", 2]);
    expect(done.summary).toMatch(/still sees 1 problem/);
    expect(() => t.runner.merge(done.runId)).toThrow(/still sees 1 problem/);
    expect(t.runner.merge(done.runId, true).status).toBe("applied");
    const alone = await team({ plan: appPlan, worker: buildApp, review: () => [flaw] }).built(repo());
    expect(alone).toMatchObject({ status: "awaiting_merge_approval", openFindings: [], review: { advisory: true, verdict: "changes_requested", findings: [flaw] } });
  });

  it("stops blaming code that did not fix the failure, and turns to the wrong test", async () => {
    const wrong = APP_TEST("name").replace(/"one"/g, '"three"');
    const t = team({
      plan: appPlan,
      brain: (r) => (r.system.includes("combined project failed") ? '{"taskId":"backend","instruction":"Return three"}' : undefined) as string,
      worker: (r, id, n) => (id === "tests" && n === 1 ? wrong : buildApp(r, id)),
    });
    const done = await t.built(repo());
    expect(done.status).toBe("awaiting_merge_approval");
    expect(t.requests.map((r) => r.taskId).slice(2)).toEqual(["tests", "backend", "backend", "tests"]);
    expect(t.requests[5]!.request.user).toMatch(/Failing line[\s\S]*three/);
  });

  it("gives testers a start that isolates every test, also after a crash", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-helper-"));
    temps.push(root);
    fs.writeFileSync(path.join(root, "server.mjs"), 'import http from "node:http";\nimport fs from "node:fs";\nconst f = process.env.DATA_DIR + "/n";\nhttp.createServer((q, r) => { if (q.url === "/die") process.exit(1); if (q.url === "/add") fs.appendFileSync(f, "x"); r.end(fs.existsSync(f) ? fs.readFileSync(f) : "none"); }).listen(process.env.PORT);');
    const get = 'await (await fetch(base + "/add")).text()';
    fs.writeFileSync(path.join(root, "a.test.mjs"), `${serverTestHelper("server.mjs")}
test("one", async () => { assert.equal(${get}, "x"); await stop(); await start(); assert.equal(${get}, "xx"); });
test("two", async () => { assert.equal(${get}, "x"); });
test("dies", async () => { await assert.rejects(fetch(base + "/die")); });
test("still isolated", async () => { assert.equal(${get}, "x"); });`);
    const res = spawnSync(process.execPath, ["--test"], { cwd: root, encoding: "utf8", timeout: 25_000 });
    expect(res.stdout).toMatch(/pass 4/);
  });

  it("does not blame a server for a page that another task still has to write", async () => {
    const withPage = structuredClone(appPlan) as typeof appPlan;
    withPage.contracts[0]!.items.unshift({ name: "GET /", input: "none", output: "200 the page", errors: "" });
    withPage.tasks.find((t) => t.id === "frontend")!.dependsOn = ["backend"];
    const server = SERVER("name").replace('  r.setHeader("content-type", "text/html");', '  if (!fs.existsSync(new URL("./public/index.html", import.meta.url))) { r.writeHead(404); return r.end(); }\n$&');
    expect(server).toContain("writeHead(404)");
    const t = team({ plan: withPage, worker: (r, id) => (id === "backend" ? server : buildApp(r, id)) });
    const done = await t.built(repo());
    expect(done.status).toBe("awaiting_merge_approval");
    expect(t.requests.filter((r) => r.taskId === "backend")).toHaveLength(1);
  });

  it("does not accept a server that crashes when started", async () => {
    const t = team({ plan: appPlan, worker: (r, id, n) => (id === "backend" && n === 1 ? `${SERVER("name").replace(/\n```$/, "")}\nthrow new Error("boom");\n\`\`\`` : buildApp(r, id)) });
    const done = await t.built(repo());
    expect(done.status).toBe("awaiting_merge_approval");
    expect(t.requests.filter((r) => r.taskId === "backend")[1]!.request.user).toContain("boom");
  });

  it("F: falls back to the backup Brain, and labels a plan nobody could make", async () => {
    const routes = [{ provider: "custom-openai", modelId: "qwen3-32b" }, { provider: "ollama", modelId: "qwen3.5:4b" }];
    const down = (r: ModelRequest) => { if (r.route.provider === "custom-openai") throw new Error("fetch failed"); return undefined as unknown as string; };
    const viaBackup = await team({ plan: onePlan, brainRoutes: routes, brain: down, worker: () => "" }).planned(repo());
    expect(viaBackup).toMatchObject({ planSource: "brain", brain: { usedBackup: true, route: "ollama/qwen3.5:4b" } });
    const t = team({ plan: { nonsense: true }, brainRoutes: routes, brain: down, worker: () => "" });
    const none = await t.planned(repo());
    expect(none).toMatchObject({ status: "awaiting_plan_approval", planSource: "degraded" });
    expect(none.plan!.tasks).toHaveLength(1);
    expect(none.planNotes[0]).toMatch(/not a real plan/);
  });

  it("G: pauses, takes a new requirement, and redoes only what it affects", async () => {
    let pauseNow = () => {};
    const t = team({
      plan: appPlan,
      brain: (r) => (r.system.includes("satisfy a new requirement") ? '{"taskIds":["frontend"]}' : undefined) as string,
      worker: (r, id) => {
        if (id === "tests" && !r.user.includes("REQUIREMENTS ADDED")) {
          pauseNow();
          throw new Error("Cancelled"); // pausing aborts the call, so a real provider rejects here
        }
        return buildApp(r, id);
      },
    });
    const { runId } = await t.planned(repo());
    pauseNow = () => t.runner.pause(runId);
    await t.runner.approve(runId);
    const paused = await t.runner.settled(runId);
    expect(paused).toMatchObject({ status: "paused", tasks: { backend: { status: "done" }, frontend: { status: "done" }, tests: { status: "pending" } } });
    await t.runner.resume(runId, "Use a dark theme");
    const done = await t.runner.settled(runId);
    expect(done.status).toBe("awaiting_merge_approval");
    const count = (id: string) => t.requests.filter((r) => r.taskId === id).length;
    expect([count("backend"), count("frontend"), count("tests")]).toEqual([1, 2, 2]);
    expect(t.requests.filter((r) => r.taskId === "frontend")[1]!.request.user).toContain("Use a dark theme");
  });

  it("H: survives a restart in the middle and finishes from saved work", async () => {
    const root = repo();
    const dbPath = path.join(path.dirname(root), "relay.db");
    let stopNow = () => {};
    const first = team({
      plan: appPlan, store: new RelayStore(dbPath),
      worker: (r, id) => {
        if (id !== "tests") return buildApp(r, id);
        stopNow();
        return new Promise(() => {});
      },
    });
    const { runId } = await first.planned(root);
    const reachedTests = new Promise<void>((r) => (stopNow = r));
    await first.runner.approve(runId);
    await reachedTests;
    // The process "dies": nothing is told to stop and its last save is all that remains.
    const second = team({ plan: appPlan, store: new RelayStore(dbPath), worker: buildApp });
    expect(second.runner.get(runId)).toMatchObject({ status: "interrupted", tasks: { backend: { status: "done" }, tests: { status: "pending" } } });
    await second.runner.resume(runId);
    const done = await second.runner.settled(runId);
    expect(done.status).toBe("awaiting_merge_approval");
    expect(second.requests.map((r) => r.taskId)).toEqual(["tests"]);
    expect(second.types(runId)).toContain("PLAN_PROPOSED");
    expect(second.runner.merge(runId).status).toBe("applied");
  });

  it("refuses an edited plan that breaks the rules and keeps waiting", async () => {
    const t = team({ plan: appPlan, worker: buildApp });
    const { runId } = await t.planned(repo());
    const bad = structuredClone(appPlan);
    bad.tasks[1]!.files = ["server.mjs"];
    await expect(t.runner.approve(runId, bad)).rejects.toThrow(/both own server.mjs/);
    expect(t.runner.get(runId).status).toBe("awaiting_plan_approval");
  });
});

it("measures overlap from real intervals", () => {
  expect(measureOverlap([{ start: 0, end: 10 }, { start: 6, end: 20 }, { start: 30, end: 40 }])).toBe(4);
});
