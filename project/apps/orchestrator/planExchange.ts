import { z } from "zod";
import { parseJsonReply } from "./brain.js";
import {
  correction, DEFAULT_TASK_LIMIT, NOT_A_PART, PLAN_TOKENS, PLAN_TRIES, planFormatId, planPrompt, PlanSizeSchema, REPAIR_TOKENS, repairPrompt, RepairSchema,
  SIZE_TOKENS, sizePrompt, taskLimit, type Prompt,
} from "./planPrompt.js";
import { DEFAULT_ROLES, MAX_PLAN_TASKS, PlanDraftSchema, validatePlan, type PlanCheck, type ProjectPlan } from "./projectPlan.js";

/**
 * Planning with a model Relay cannot reach. Relay writes a request file, `tools/kaggle/benchmark.py`
 * answers it next to the model, and Relay judges the answers here with the same rules as a live plan.
 * The benchmark is the same thing with seven fixed goals. The Python side never decides what is valid.
 */

export const REQUEST_FORMAT = "relay-brain-request/1";
export const REPORT_FORMAT = "relay-brain-report/1";

export interface BrainCase {
  id: string;
  title: string;
  kind: "plan" | "repair";
  size: Prompt | null;
  user: string;
}

export interface BrainRequest {
  format: typeof REQUEST_FORMAT;
  formatId: string;
  schemas: { plan: unknown; size: unknown; repair: unknown };
  /** The planning instructions for each task limit, and the ones for tracing a failure. */
  systems: { plan: Record<string, string>; repair: string };
  limits: { tries: number; planTokens: number; sizeTokens: number; repairTokens: number; defaultTasks: number; maxTasks: number; notAPart: string };
  correction: string;
  cases: BrainCase[];
}

const EMPTY = { goal: "", requirements: [], facts: "" };

export function buildRequest(cases: BrainCase[]): BrainRequest {
  const limits = Array.from({ length: MAX_PLAN_TASKS }, (_, i) => i + 1);
  return {
    format: REQUEST_FORMAT,
    formatId: planFormatId(),
    schemas: { plan: z.toJSONSchema(PlanDraftSchema), size: z.toJSONSchema(PlanSizeSchema), repair: z.toJSONSchema(RepairSchema) },
    systems: {
      plan: Object.fromEntries(limits.map((limit) => [limit, planPrompt({ ...EMPTY, limit, employees: [], maxWorkers: 1 }).system])),
      repair: repairPrompt({ contracts: [], tasks: [], code: "", failure: "" }).system,
    },
    limits: {
      tries: PLAN_TRIES, planTokens: PLAN_TOKENS, sizeTokens: SIZE_TOKENS, repairTokens: REPAIR_TOKENS, defaultTasks: DEFAULT_TASK_LIMIT, maxTasks: MAX_PLAN_TASKS, notAPart: NOT_A_PART.source,
    },
    correction: correction(["{problems}"]).replace("- {problems}", "{problems}"),
    cases,
  };
}

const AttemptSchema = z.object({
  raw: z.string(),
  latencySeconds: z.number(),
  promptTokens: z.number().nullable(),
  completionTokens: z.number().nullable(),
  finishReason: z.string().nullable(),
  error: z.string().nullable(),
  problems: z.array(z.string()),
});
export const BrainReportSchema = z.object({
  format: z.literal(REPORT_FORMAT),
  formatId: z.string(),
  model: z.object({ id: z.string() }).loose(),
  startedAt: z.string(),
  cases: z.array(
    z.object({ id: z.string(), kind: z.enum(["plan", "repair"]), taskLimit: z.number().nullable(), size: AttemptSchema.nullable(), attempts: z.array(AttemptSchema) }),
  ),
});
export type BrainReport = z.infer<typeof BrainReportSchema>;

export function readReport(raw: unknown): BrainReport {
  if (raw && typeof raw === "object" && ("goalSummary" in raw || "subtasks" in raw || JSON.stringify(raw).includes('"goalSummary"'))) {
    throw new Error("This report uses the old plan format (goalSummary, subtasks). Run the current tools/kaggle/benchmark.py and use its report.");
  }
  const p = BrainReportSchema.safeParse(raw);
  if (!p.success) {
    const issue = p.error.issues[0];
    throw new Error(`This is not a Relay Brain report: ${issue?.path.join(".") || "root"}: ${issue?.message ?? "invalid"}.`);
  }
  if (p.data.formatId !== planFormatId()) {
    throw new Error(`This report was made for plan format ${p.data.formatId}, but Relay now uses ${planFormatId()}. Copy the current tools/kaggle/benchmark.py and run it again.`);
  }
  return p.data;
}

type Case = BrainReport["cases"][number];

/** The host decides the task limit from the model's own answer; the number in the report is only checked. */
function limitFor(c: Case): number {
  try {
    const size = c.size && PlanSizeSchema.safeParse(parseJsonReply(c.size.raw));
    return size?.success ? taskLimit(size.data) : DEFAULT_TASK_LIMIT;
  } catch {
    return DEFAULT_TASK_LIMIT;
  }
}

/** Judges the last answer of a planning case exactly as a live plan would be judged. */
export function checkPlanCase(c: Case, env: Omit<Parameters<typeof validatePlan>[1], "maxTasks">): PlanCheck {
  const fail = (error: string): PlanCheck => ({ plan: null, errors: [error], adjustments: [] });
  const last = c.attempts.at(-1);
  if (!last) return fail("The report contains no answer for this plan.");
  if (last.error) return fail(last.error);
  if (last.finishReason === "length") return fail("The answer was cut off at the reply limit.");
  try {
    return validatePlan(parseJsonReply(last.raw), { settleOverlaps: c.attempts.length >= PLAN_TRIES, ...env, maxTasks: limitFor(c) });
  } catch (err) {
    return fail(`The answer was not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---- Benchmark -----------------------------------------------------------------------------------

interface BenchmarkGoal {
  id: string;
  title: string;
  goal: string;
  facts?: string;
  hasTests?: boolean;
  /** What a useful plan for this goal must also show. Returns what is missing. */
  expect: (plan: ProjectPlan) => string[];
}

const need = (...checks: [boolean, string][]) => checks.filter(([ok]) => !ok).map(([, why]) => why);
const owner = (plan: ProjectPlan, re: RegExp) => plan.tasks.find((t) => t.files.some((f) => re.test(f) && !/\.test\./.test(f)));
const sideBySide = (plan: ProjectPlan) => plan.waves.some((w) => w.length > 1);
const methods = (plan: ProjectPlan) => {
  const names = plan.contracts.flatMap((c) => c.items.map((i) => i.name)).join("\n");
  const has = (re: RegExp) => re.test(names);
  return need([has(/\bGET\b/), "no endpoint to read"], [has(/\bPOST\b/), "no endpoint to create"], [has(/\b(?:PUT|PATCH)\b/), "no endpoint to change"], [has(/\bDELETE\b/), "no endpoint to delete"]);
};

const GOALS: BenchmarkGoal[] = [
  {
    id: "temperature-library", title: "Simple library",
    goal: "Create a module that converts temperatures between Celsius and Fahrenheit, with tests.",
    expect: (p) => need([p.tasks.length === 1, "a small goal was split"], [p.launch === null, "a library has nothing to launch"]),
  },
  {
    id: "existing-project", title: "Change to an existing project",
    goal: "Add a function formatPrice(cents, currency) to the prices module and cover it with tests. Keep the existing functions working.",
    facts: "Existing files:\n- package.json (120 bytes)\n- src/prices.mjs (640 bytes)\n- src/cart.mjs (910 bytes)\n- test/prices.test.mjs (480 bytes)\nInstalled packages: none",
    hasTests: true,
    expect: (p) => need([Boolean(owner(p, /^src\/prices\.mjs$/)), "nobody owns the existing src/prices.mjs"], [!owner(p, /^src\/cart\.mjs$/), "an unrelated file is reassigned"]),
  },
  {
    id: "tax-and-discount", title: "Two independent modules",
    goal: "Create two independent modules: tax.mjs, which computes sales tax in integer cents for a rate in percent, and discount.mjs, which applies a fixed or percentage discount in integer cents. Test both.",
    expect: (p) => need([Boolean(owner(p, /tax\.mjs$/)), "nobody owns the tax module"], [Boolean(owner(p, /discount\.mjs$/)), "nobody owns the discount module"]),
  },
  {
    id: "task-manager", title: "Full-stack task manager",
    goal: "Build a task management web app. People can add tasks, see them, mark them done, edit and delete them. Tasks must still be there after a restart. It should look good on phones and desktops, reject bad input with clear messages, and have automated tests.",
    expect: (p) => [...methods(p), ...need([Boolean(p.launch), "no launch command"], [Boolean(owner(p, /\.html$|^public\//)), "nobody owns the page"], [sideBySide(p), "nothing can run at the same time"])],
  },
  {
    id: "notes-contract", title: "Frontend and backend contract",
    goal: "Build a notes web app with a page and a JSON API. People can list, search, create, edit, pin and delete notes. Notes survive a restart. The page and the API will be built by different people at the same time. Include tests.",
    expect: (p) => {
      const items = p.contracts.flatMap((c) => c.items);
      return [...methods(p), ...need(
        [items.some((i) => /pin/i.test(i.input + i.output)), "the contract cannot pin a note"],
        [items.some((i) => /search|query|\?q/i.test(i.name + i.input)), "the contract cannot search"],
        [items.every((i) => i.errors.trim() || /GET/.test(i.name)), "an endpoint that takes input lists no errors"],
      )];
    },
  },
  {
    id: "booking-order", title: "Dependencies and parallel work",
    goal: "Build an event booking web app: a page that lists events and books seats, an API that refuses to overbook, storage that survives a restart, and tests that run against the finished server.",
    expect: (p) => {
      const tests = p.tasks.find((t) => t.files.some((f) => /\.test\./.test(f)));
      return need([sideBySide(p), "nothing can run at the same time"], [p.waves.length > 1, "everything starts at once"], [Boolean(tests && (tests.dependsOn.length > 0 || owner(p, /server/) === tests)), "the tests do not wait for the server"]);
    },
  },
];

/** A finished team whose server ignores the request body. The page and the test follow the contract. */
const BROKEN_TEAM = {
  tasks: [{ id: "backend", files: ["server.mjs"] }, { id: "frontend", files: ["public/index.html", "public/app.js"] }, { id: "tests", files: ["test/api.test.mjs"] }],
  contracts: [{
    id: "items-api", title: "Items API", kind: "api" as const, version: 1,
    items: [{ name: "POST /api/items", input: "{ name: string }", output: "201 { id: string, name: string }", errors: "400 { error: string } when name is empty" }],
  }],
  code: `--- server.mjs ---
import http from "node:http";
const items = [];
http.createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/api/items") {
    const item = { id: String(items.length + 1), name: req.body?.name };
    items.push(item);
    res.writeHead(201, { "content-type": "application/json" });
    return res.end(JSON.stringify(item));
  }
  res.writeHead(404).end();
}).listen(process.env.PORT ?? 3000);

--- test/api.test.mjs ---
test("creates an item", async () => {
  const res = await fetch(base + "/api/items", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Milk" }) });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).name, "Milk");
});`,
  failure: `Relay ran node --test and it failed:
✖ creates an item (31ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: undefined !== 'Milk'
      at TestContext.<anonymous> (test/api.test.mjs:4:10)`,
};
const BROKEN_CASE = "worker-failure";

export function benchmarkRequest(): BrainRequest {
  const plans = GOALS.map((g): BrainCase => {
    const context = { goal: g.goal, requirements: [], facts: g.facts ?? "The project is empty." };
    return {
      id: g.id, title: g.title, kind: "plan", size: sizePrompt(context),
      user: planPrompt({ ...context, limit: 1, employees: ["ollama/qwen3.5:4b (unproven)", "opencode/free-model (unproven)"], maxWorkers: 2 }).user,
    };
  });
  return buildRequest([...plans, { id: BROKEN_CASE, title: "Recovery after a worker's code fails", kind: "repair", size: null, user: repairPrompt(BROKEN_TEAM).user }]);
}

export interface CaseVerdict {
  id: string;
  title: string;
  /** valid: Relay would run it. weak: valid, but it misses something this goal needs. */
  verdict: "valid" | "weak" | "invalid" | "missing";
  firstTry: boolean;
  latencySeconds: number;
  completionTokens: number;
  problems: string[];
  adjustments: string[];
  tasks: string[];
}

export function judgeBenchmark(report: BrainReport): CaseVerdict[] {
  const judge = (id: string, title: string, decide: (c: Case) => { problems: string[]; missing?: string[]; adjustments?: string[]; tasks?: string[] }): CaseVerdict => {
    const c = report.cases.find((x) => x.id === id);
    const all = c ? [...(c.size ? [c.size] : []), ...c.attempts] : [];
    const sum = (f: (a: (typeof all)[number]) => number) => Math.round(all.reduce((s, a) => s + f(a), 0) * 10) / 10;
    const base = { id, title, firstTry: c?.attempts.length === 1, latencySeconds: sum((a) => a.latencySeconds), completionTokens: sum((a) => a.completionTokens ?? 0) };
    if (!c || c.attempts.length === 0) return { ...base, verdict: "missing", problems: ["Not in the report."], adjustments: [], tasks: [] };
    const r = decide(c);
    const missing = r.missing ?? [];
    return { ...base, verdict: r.problems.length ? "invalid" : missing.length ? "weak" : "valid", problems: [...r.problems, ...missing], adjustments: r.adjustments ?? [], tasks: r.tasks ?? [] };
  };
  return [
    ...GOALS.map((g) =>
      judge(g.id, g.title, (c) => {
        const r = checkPlanCase(c, { roles: DEFAULT_ROLES, employeeIds: ["ollama/qwen3.5:4b", "opencode/free-model"], hasTests: g.hasTests });
        const limit = limitFor(c);
        return {
          problems: [...r.errors, ...(c.taskLimit !== null && c.taskLimit !== limit ? [`The benchmark used a task limit of ${c.taskLimit}, but Relay computes ${limit}.`] : [])],
          missing: r.plan ? g.expect(r.plan) : [], adjustments: r.adjustments,
          tasks: r.plan?.tasks.map((t) => `${t.id} [${t.role}] ${t.files.join(", ")}${t.dependsOn.length ? ` after ${t.dependsOn.join(", ")}` : ""}`) ?? [],
        };
      }),
    ),
    judge(BROKEN_CASE, "Recovery after a worker's code fails", (c) => {
      const last = c.attempts.at(-1)!;
      if (last.error) return { problems: [last.error] };
      try {
        const p = RepairSchema.safeParse(parseJsonReply(last.raw));
        if (!p.success) return { problems: ["The answer has no taskId and instruction."] };
        return {
          problems: BROKEN_TEAM.tasks.some((t) => t.id === p.data.taskId) ? [] : [`"${p.data.taskId}" is not a task.`],
          missing: need([p.data.taskId === "backend", "the wrong task was blamed; the server ignores the request body"], [p.data.instruction.trim().length > 20, "no useful instruction"]),
          tasks: [`${p.data.taskId}: ${p.data.instruction}`],
        };
      } catch (err) {
        return { problems: [err instanceof Error ? err.message : String(err)] };
      }
    }),
  ];
}
