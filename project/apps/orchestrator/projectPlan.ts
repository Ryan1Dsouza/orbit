import path from "node:path";
import { z } from "zod";
import { isSecretRelativePath } from "./workspace.js";
import { checkActionApproval } from "./verifier.js";

/**
 * The project plan: what the Brain proposes and what Relay is willing to execute.
 * Models only ever produce a draft. `validatePlan` is the single gate between a draft and execution,
 * for sequential (one worker) and parallel runs alike.
 */

export interface RoleDefinition {
  id: string;
  label: string;
  brief: string;
}

export const DEFAULT_ROLES: readonly RoleDefinition[] = [
  { id: "architect", label: "Architect", brief: "shared types, configuration and project structure" },
  { id: "frontend", label: "Frontend Developer", brief: "browser UI: HTML, CSS and client JavaScript" },
  { id: "backend", label: "Backend Developer", brief: "servers, API endpoints and business logic" },
  { id: "database", label: "Database Developer", brief: "schemas, persistence and data access" },
  { id: "general", label: "General Developer", brief: "any code that needs no specialist" },
  { id: "tester", label: "Tester", brief: "automated tests that exercise real behavior" },
  { id: "debugger", label: "Debugger", brief: "diagnosing and fixing failing code" },
  { id: "docs", label: "Documentation Writer", brief: "README and usage documentation" },
  { id: "reviewer", label: "Reviewer", brief: "reviewing the combined change; never writes files" },
];

const ContractItemSchema = z.object({
  name: z.string(),
  input: z.string(),
  output: z.string(),
  errors: z.string(),
});

const ContractDraftSchema = z.object({
  id: z.string(),
  title: z.string(),
  kind: z.enum(["api", "module", "data", "other"]),
  items: z.array(ContractItemSchema),
});

const TaskDraftSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  role: z.string(),
  files: z.array(z.string()),
  dependsOn: z.array(z.string()),
  contracts: z.array(z.string()),
  acceptance: z.array(z.string()),
  complexity: z.enum(["small", "medium", "large"]),
  employeeId: z.string().nullable().optional(),
});

export const PlanDraftSchema = z.object({
  objective: z.string(),
  decisions: z.array(z.string()),
  contracts: z.array(ContractDraftSchema),
  tasks: z.array(TaskDraftSchema),
  /** Required, so a model has to state "nothing to start" rather than forget. */
  launch: z.string().nullable(),
});
export type PlanDraft = z.infer<typeof PlanDraftSchema>;

export interface Contract {
  id: string;
  title: string;
  kind: "api" | "module" | "data" | "other";
  items: z.infer<typeof ContractItemSchema>[];
  version: number;
}

export interface PlanTask {
  id: string;
  title: string;
  description: string;
  role: string;
  /** Exact paths or folder patterns (`public/**`) this task alone may write while it runs. */
  files: string[];
  dependsOn: string[];
  contracts: string[];
  acceptance: string[];
  complexity: "small" | "medium" | "large";
  /** The Brain's (or user's) recommendation. Selection may override it and says why. */
  employeeId: string | null;
}

export interface ProjectPlan {
  objective: string;
  decisions: string[];
  contracts: Contract[];
  tasks: PlanTask[];
  /** Tasks grouped by the earliest point at which each can start. */
  waves: string[][];
  launch: string | null;
}

export interface PlanCheck {
  /** Null when `errors` is not empty. */
  plan: ProjectPlan | null;
  errors: string[];
  /** Changes the host made to the draft. Always shown to the user. */
  adjustments: string[];
}

export const MAX_PLAN_TASKS = 8;

/** Matches one exact path or a pattern using `*` (within a folder) and `**` (any depth). */
export function ownsFile(patterns: readonly string[], relPath: string): boolean {
  const target = relPath.replace(/\\/g, "/").toLowerCase();
  return patterns.some((p) => {
    const re = p
      .toLowerCase()
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*/g, "\u0000")
      .replace(/\*/g, "[^/]*")
      .replace(/\u0000/g, ".*");
    return new RegExp(`^${re}$`).test(target);
  });
}

/** Conservative: true unless the two patterns provably cannot name the same file. */
function patternsOverlap(a: string, b: string): boolean {
  if (!a.includes("*")) return ownsFile([b], a);
  if (!b.includes("*")) return ownsFile([a], b);
  const fixed = (p: string) => p.slice(0, p.indexOf("*")).toLowerCase();
  const fa = fixed(a);
  const fb = fixed(b);
  if (!fa.startsWith(fb) && !fb.startsWith(fa)) return false;
  const ext = (p: string) => /\*(\.[a-z0-9.]+)$/i.exec(p)?.[1]?.toLowerCase();
  const ea = ext(a);
  const eb = ext(b);
  return !(ea && eb && !ea.endsWith(eb) && !eb.endsWith(ea));
}

export function sharedFiles(a: PlanTask, b: PlanTask): string[] {
  return a.files.filter((fa) => b.files.some((fb) => patternsOverlap(fa, fb)));
}

export const isTestPath = (p: string) =>
  /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(p) || /(?:^|\/)(?:tests?|__tests__)\//i.test(p);

/** All tasks that must finish before `id`, transitively. */
export function prerequisites(tasks: readonly PlanTask[], id: string): Set<string> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const seen = new Set<string>();
  const visit = (cur: string) => {
    for (const dep of byId.get(cur)?.dependsOn ?? []) {
      if (!seen.has(dep)) {
        seen.add(dep);
        visit(dep);
      }
    }
  };
  visit(id);
  return seen;
}

/** Groups tasks into dependency levels, or returns null if there is a cycle. */
function levels(tasks: readonly PlanTask[]): string[][] | null {
  const done = new Set<string>();
  const waves: string[][] = [];
  while (done.size < tasks.length) {
    const wave = tasks.filter((t) => !done.has(t.id) && t.dependsOn.every((d) => done.has(d))).map((t) => t.id);
    if (wave.length === 0) return null;
    wave.forEach((id) => done.add(id));
    waves.push(wave);
  }
  return waves;
}

const slug = (raw: string) =>
  raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28);

function cleanPath(raw: string): string | null {
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "/**");
  if (!trimmed || trimmed.startsWith("/") || /^[a-z]:/i.test(trimmed) || /[\0<>"|?]/.test(trimmed)) return null;
  const norm = path.posix.normalize(trimmed);
  if (norm === "." || norm.startsWith("..") || norm === "**" || norm === "*") return null;
  if (/^(?:\.git|node_modules)(?:\/|$)/i.test(norm) || isSecretRelativePath(norm)) return null;
  return norm;
}

/** Accepts only `node <file>` and `npm start`, which is all Relay will ever show or smoke-test. */
export function cleanLaunch(raw: string | null | undefined): string | null {
  const cmd = (raw ?? "").trim().replace(/\\/g, "/");
  if (/^npm (?:run )?start$/.test(cmd)) return "npm start";
  const m = /^node (?:\.\/)?([\w./-]+\.[cm]?js)$/.exec(cmd);
  return m && cleanPath(m[1]!) ? `node ${path.posix.normalize(m[1]!)}` : null;
}

/**
 * Gives every endpoint exactly one kind of success. A contract that lists "204 if empty" as an error,
 * or no status at all, leaves the people on both sides guessing differently.
 */
function settleStatus(item: z.infer<typeof ContractItemSchema>, adjustments: string[]): z.infer<typeof ContractItemSchema> {
  const method = /^\s*(GET|POST|PUT|PATCH|DELETE)\s/i.exec(item.name)?.[1]?.toUpperCase();
  if (!method) return item;
  const success = /\b2\d\d\b/;
  const parts = item.errors.split(/[;,\n](?![^{[(]*[}\])])/).map((p) => p.trim()).filter(Boolean);
  const errors = parts.filter((p) => !success.test(p));
  let output = item.output.trim();
  if (!success.test(output)) {
    const empty = !output || /^(?:none|null|empty|no (?:body|content))$/i.test(output);
    output = method === "DELETE" && empty ? "204 no body" : `${method === "POST" ? 201 : 200} ${empty ? "no body" : output}`;
    adjustments.push(`${item.name}: success is ${output.slice(0, 3)}, which the plan did not state.`);
  }
  if (errors.length < parts.length) adjustments.push(`${item.name}: a success status was listed as an error and was removed.`);
  return { ...item, output, errors: errors.length < parts.length ? errors.join("; ") : item.errors };
}

/** States people can see in an API, such as "completed", that no endpoint lets anyone change. */
function unchangeable(items: readonly z.infer<typeof ContractItemSchema>[]): string[] {
  // Only where saved items are edited. Elsewhere a state such as "draw" is worked out by the program.
  if (!items.some((i) => /^\s*(?:PUT|PATCH)\s|^\s*POST\s\S*[:{]/i.test(i.name))) return [];
  // Written as { "done": boolean }, as "done (boolean)", or as a field that is a state by name.
  const shown = items.flatMap((i) => [/["']?(\w+)["']?\s*(?::|\()\s*(?:boolean|true|false|enum)\b/gi, /\b(status|state|done|completed)["']?\s*[:(]/gi].flatMap((re) => Array.from(i.output.matchAll(re), (m) => m[1]!)));
  const accepted = items.map((i) => `${i.name} ${i.input}`).join("\n").toLowerCase();
  // "completed" may be changed by an endpoint called ".../complete" or ".../toggle".
  return [...new Set(shown)].filter((f) => !/^(?:ok|success|error|deleted)$/i.test(f) && !accepted.includes(f.toLowerCase().replace(/^is/, "").replace(/(?:ed|d)$/, "")) && !accepted.includes("toggle"));
}

/** A state the goal says people can set ("mark them done") that no API endpoint takes. */
function unsettable(goal: string, items: readonly z.infer<typeof ContractItemSchema>[]): string | null {
  const state = /\bmark(?:ing)?\s+(?:[\w-]+\s+){1,4}?(?:as\s+)?(done|completed?|finished|read|paid|sold|favou?rite)\b/i.exec(goal)?.[1];
  if (!state || !items.some((i) => /^\s*(?:POST|PUT|PATCH)\s/i.test(i.name))) return null;
  const words = /^(?:done|complete|finish)/i.test(state) ? "done|complet|finish" : state.replace(/ou?r/i, "ou?r");
  return items.some((i) => new RegExp(`${words}|status|state\\b|toggle`, "i").test(`${i.name} ${i.input}`)) ? null : state;
}

export function validatePlan(
  raw: unknown,
  env: {
    roles: readonly RoleDefinition[];
    /** What the user asked for, to notice when a contract leaves part of it out. */
    goal?: string;
    /** Employees that can work right now. */
    employeeIds: readonly string[];
    /** On the last attempt, settle ownership overlaps by ordering the tasks instead of rejecting. */
    settleOverlaps?: boolean;
    /** Whether the project already has automated tests, so a small change need not add any. */
    hasTests?: boolean;
    /** How many tasks this goal deserves. Stops a model from padding a small request. */
    maxTasks?: number;
    hasTypeScript?: boolean;
  },
): PlanCheck {
  const errors: string[] = [];
  const adjustments: string[] = [];
  const parsed = PlanDraftSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      plan: null,
      errors: [`The plan does not match the schema at "${issue?.path.join(".") || "root"}": ${issue?.message ?? "invalid"}.`],
      adjustments,
    };
  }
  const draft = parsed.data;
  if (!draft.objective.trim()) errors.push("The plan has no objective.");
  const limit = Math.min(env.maxTasks ?? MAX_PLAN_TASKS, MAX_PLAN_TASKS);
  if (draft.tasks.length > limit) {
    errors.push(`The plan has ${draft.tasks.length} tasks; the most this goal needs is ${limit}. Combine related work and remove anything the goal does not ask for.`);
  }

  const contracts: Contract[] = [];
  for (const c of draft.contracts) {
    const id = slug(c.id);
    if (!id || contracts.some((x) => x.id === id)) errors.push(`Contract id "${c.id}" is empty or duplicated.`);
    else if (c.items.length === 0) errors.push(`Contract "${id}" defines nothing.`);
    else contracts.push({ ...c, id, version: 1, items: c.kind === "api" ? c.items.map((i) => settleStatus(i, adjustments)) : c.items });
  }

  for (const c of contracts.filter((x) => x.kind === "api")) {
    for (const field of unchangeable(c.items)) {
      const problem = `Contract "${c.id}" shows "${field}", but no endpoint accepts it as input, so nobody can change it. Add it to the input of the endpoint that updates the item.`;
      if (env.settleOverlaps) adjustments.push(problem);
      else errors.push(problem);
    }
  }

  const missing = env.goal ? unsettable(env.goal, contracts.filter((c) => c.kind === "api").flatMap((c) => c.items)) : null;
  if (missing) {
    const problem = `The goal lets people mark something as "${missing}", but no endpoint accepts that as input. Add a field for it to the input of the endpoint that updates the item, and to its output.`;
    if (env.settleOverlaps) adjustments.push(problem);
    else errors.push(problem);
  }
  const roleIds = new Set(env.roles.map((r) => r.id));
  let tasks: PlanTask[] = [];
  for (const t of draft.tasks) {
    const id = slug(t.id);
    if (!id || tasks.some((x) => x.id === id)) {
      errors.push(`Task id "${t.id}" is empty or duplicated.`);
      continue;
    }
    const files: string[] = [];
    for (const f of t.files) {
      const clean = cleanPath(f);
      if (!clean) errors.push(`Task "${id}" names an invalid or protected path: "${f}".`);
      else if (!env.hasTypeScript && /\.[cm]?tsx?$/i.test(clean)) errors.push(`Task "${id}" uses TypeScript (${clean}), which this project does not have. Use .mjs, or .js for browser code.`);
      else if (!files.includes(clean)) files.push(clean);
    }
    let role = slug(t.role);
    if (!roleIds.has(role)) {
      adjustments.push(`Role "${t.role}" on task "${id}" is not configured; using General Developer.`);
      role = "general";
    }
    const gate = checkActionApproval(`${t.title}\n${t.description}`, false);
    if (!gate.allowed) errors.push(`Task "${id}" asks for something Relay does not do unattended: ${gate.reason}`);
    const acceptance = t.acceptance.map((a) => a.trim()).filter(Boolean);
    let employeeId = t.employeeId?.trim() || null;
    if (employeeId && !env.employeeIds.includes(employeeId)) {
      adjustments.push(`Employee "${employeeId}" recommended for "${id}" is unknown or unavailable; Relay will choose.`);
      employeeId = null;
    }
    tasks.push({
      id,
      title: t.title.trim().slice(0, 160) || id,
      description: t.description.trim(),
      role,
      files,
      dependsOn: Array.from(new Set(t.dependsOn.map(slug))),
      contracts: Array.from(new Set(t.contracts.map(slug))),
      acceptance,
      complexity: t.complexity,
      employeeId,
    });
  }

  // Review and test execution are Relay's own steps, so a task that writes nothing has no work to do.
  for (const idle of tasks.filter((t) => t.files.length === 0)) {
    adjustments.push(`Task "${idle.id}" writes no files and was removed; Relay reviews and tests every run itself.`);
    tasks = tasks
      .filter((t) => t !== idle)
      .map((t) =>
        t.dependsOn.includes(idle.id)
          ? { ...t, dependsOn: Array.from(new Set([...t.dependsOn.filter((d) => d !== idle.id), ...idle.dependsOn])) }
          : t,
      );
  }
  if (tasks.length === 0) errors.push("The plan has no task that writes files.");

  const ids = new Set(tasks.map((t) => t.id));
  const contractIds = new Set(contracts.map((c) => c.id));
  for (const t of tasks) {
    if (t.acceptance.length === 0) errors.push(`Task "${t.id}" has no acceptance criteria.`);
    for (const d of t.dependsOn) {
      if (d === t.id) errors.push(`Task "${t.id}" depends on itself.`);
      else if (!ids.has(d)) errors.push(`Task "${t.id}" depends on "${d}", which is not in the plan.`);
    }
    for (const c of t.contracts) {
      if (!contractIds.has(c)) errors.push(`Task "${t.id}" uses contract "${c}", which is not defined.`);
    }
  }
  if (errors.length === 0 && !levels(tasks)) errors.push("The task dependencies form a cycle.");
  if (tasks.length > 0 && !env.hasTests && !tasks.some((t) => t.files.some((f) => isTestPath(f) || /test/i.test(f)))) {
    errors.push('No task writes automated tests. Give a task a "*.test.mjs" file.');
  }

  if (errors.length === 0) {
    for (let i = 0; i < tasks.length; i++) {
      for (let j = i + 1; j < tasks.length; j++) {
        const a = tasks[i]!;
        const b = tasks[j]!;
        const shared = sharedFiles(a, b);
        if (shared.length === 0) continue;
        if (prerequisites(tasks, a.id).has(b.id) || prerequisites(tasks, b.id).has(a.id)) continue;
        if (!env.settleOverlaps) {
          errors.push(
            `Tasks "${a.id}" and "${b.id}" both own ${shared.join(", ")}. Give each file one owner, or make one task depend on the other.`,
          );
        } else {
          b.dependsOn.push(a.id);
          adjustments.push(`"${b.id}" now waits for "${a.id}" because both write ${shared.join(", ")}.`);
        }
      }
    }
  }
  // Tests that start the whole program also ask for its page, so they come after whoever writes it.
  if (errors.length === 0 && cleanLaunch(draft.launch)) {
    for (const t of tasks.filter((x) => x.files.every(isTestPath))) {
      for (const page of tasks.filter((x) => x.files.some((f) => /\.html$|^public\//i.test(f)))) {
        if (page.id === t.id || prerequisites(tasks, t.id).has(page.id) || prerequisites(tasks, page.id).has(t.id)) continue;
        t.dependsOn.push(page.id);
        adjustments.push(`"${t.id}" now waits for "${page.id}", because it tests the running program with its page.`);
      }
    }
  }
  const waves = errors.length === 0 ? levels(tasks) : null;
  if (waves) {
    const together = waves.find((w) => w.length > 1);
    if (together && contracts.length === 0) {
      errors.push(
        `Tasks ${together.map((t) => `"${t}"`).join(" and ")} can run at the same time but share no contract. Define the interface between them.`,
      );
    }
    for (const c of contracts) {
      if (tasks.some((t) => t.contracts.includes(c.id))) continue;
      tasks.forEach((t) => t.contracts.push(c.id));
      adjustments.push(`Contract "${c.id}" was not linked to a task, so every task now receives it.`);
    }
  }

  const launch = cleanLaunch(draft.launch);
  if (draft.launch?.trim() && !launch) adjustments.push(`Launch command "${draft.launch}" was ignored; only "node <file>" or "npm start" is supported.`);
  if (errors.length > 0 || !waves) return { plan: null, errors, adjustments };
  return {
    plan: {
      objective: draft.objective.trim(),
      decisions: draft.decisions.map((d) => d.trim()).filter(Boolean).slice(0, 12),
      contracts,
      tasks,
      waves,
      launch,
    },
    errors,
    adjustments,
  };
}

export function describeContract(c: Contract): string {
  const items = c.items.map(
    (i) => `- ${i.name}\n  input: ${i.input || "none"}\n  output: ${i.output || "none"}\n  errors: ${i.errors || "none"}`,
  );
  return `CONTRACT ${c.id} (version ${c.version}, ${c.kind}): ${c.title}\n${items.join("\n")}`;
}
