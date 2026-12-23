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
  /** The technology choices. Older plans and files may lack them. */
  stack: z.array(z.object({ part: z.string(), choice: z.string(), reason: z.string() })).optional(),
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
  stack: { part: string; choice: string; reason: string }[];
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

/**
 * Puts files the goal names where the goal says. Planners like to move a page to public/, where it can no longer load
 * a module next to it. With a program to start, pages stay in public/, because that is the folder it serves.
 */
/** A success status that the goal states for an endpoint, as in "POST /api/x with { a } answers 200", decides over the plan. */
function askedStatus(item: z.infer<typeof ContractItemSchema>, goal: string, adjustments: string[]): z.infer<typeof ContractItemSchema> {
  const shape = (method: string, address: string) => `${method.toUpperCase()} ${address.replace(/[?#].*$/, "").replace(/[.,;:)]+$/, "").replace(/:\w+|\{\w+\}/g, ":x").replace(/\/$/, "")}`;
  const own = /^\s*(GET|POST|PUT|PATCH|DELETE)\s+(\/\S*)/i.exec(item.name);
  if (!own) return item;
  const mentions = Array.from(goal.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[^\s]*)/gi));
  const asked = new Set(mentions.flatMap((m, i) => {
    if (shape(m[1]!, m[2]!) !== shape(own[1]!, own[2]!)) return [];
    // Only what is said before the next endpoint belongs to this one.
    const said = goal.slice(m.index + m[0].length, mentions[i + 1]?.index);
    const status = /\b(?:answers?|returns?|responds?|replies|gives?|status)\b[^.\d]{0,30}\b(20[0-4])\b/i.exec(said)?.[1] ?? /\band (?:answers?|returns?) (20[0-4])\b/i.exec(said)?.[1];
    return status ? [status] : [];
  }));
  const [status] = asked;
  const stated = /^\s*(2\d\d)\b/.exec(item.output)?.[1];
  if (asked.size !== 1 || stated === status) return item;
  adjustments.push(`${item.name}: success is ${status}, as the goal says.`);
  return { ...item, output: `${status} ${item.output.replace(/^\s*2\d\d\b[\s:]*/, "")}`.trim() };
}

/** The user said that the page needs no program behind it. */
const noServer = (goal: string) => /\.html\b/i.test(goal) && /\b(?:no|without an?|without any)\s+(?:web\s+|node\s+)?server\b/i.test(goal);

/** Pages and modules the goal names. Other names, such as people.csv, may only be examples. */
export const namedCode = (goal: string) => [...new Set(Array.from(goal.matchAll(/(?<![\w./\\-])(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.(?:html|mjs)\b/gi), (m) => m[0]))];

/** Who writes a page or module that no task owns yet. */
export const ownerForNew = <T extends { role: string; files: readonly string[] }>(tasks: readonly T[], file: string): T | undefined =>
  (/\.html$/i.test(file) ? tasks.find((t) => t.role === "frontend") : undefined) ?? tasks.find((t) => !t.files.every(isTestPath)) ?? tasks[0];

function keepNamedFiles(raw: PlanDraft, goal: string, exists: (file: string) => boolean, adjustments: string[]): PlanDraft {
  const named = [...new Set(Array.from(goal.matchAll(/(?<![\w./\\-])(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.(?:html|css|[cm]?js|json|md|txt|csv)\b/gi), (m) => m[0]))];
  const files = raw.tasks.flatMap((t) => t.files);
  const moves = new Map<string, string>();
  for (const want of named) {
    if (files.includes(want)) continue;
    const found = files.filter((f) => f.endsWith(`/${want}`));
    if (found.length !== 1 || exists(found[0]!)) continue;
    const folder = found[0]!.slice(0, -want.length);
    if (folder === "public/" && raw.launch?.trim() && !noServer(goal)) continue;
    // The page's own script and style move with it.
    const along = /\.html$/i.test(want) ? files.filter((f) => f.startsWith(folder) && !f.includes("*") && !exists(f)) : [found[0]!];
    if (along.some((f) => files.includes(f.slice(folder.length)))) continue;
    for (const f of along) moves.set(f, f.slice(folder.length));
  }
  if (moves.size === 0) return raw;
  for (const [from, to] of moves) adjustments.push(`${from} is now ${to}, because the goal names the file there.`);
  const swap = (v: unknown): unknown => typeof v === "string" ? [...moves].reduce((text, [from, to]) => text.replaceAll(from, to), v)
    : Array.isArray(v) ? v.map(swap) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)])) : v;
  return swap(raw) as PlanDraft;
}

/** Files that no text model can write. */
const MADE_LATER = /\.(?:db|sqlite3?|png|jpe?g|gif|webp|ico|pdf|zip|woff2?|mp[34])$/i;

/** The goal describes something people look at, not a tool for programs or a terminal. */
export const wantsPage = (goal: string) =>
  /\b(?:web ?(?:site|page|app)|site|landing page|home ?page|portfolio|dashboard|page|app|game)\b/i.test(goal) &&
  !/\b(?:api|cli|command[- ]line|terminal|console|script|library|module|function|bot|backend|server|android|ios)\b/i.test(goal);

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
    /** Whether the project already has this file. Existing files are never moved. */
    hasFile?: (file: string) => boolean;
    /** False when the project has no page yet. */
    hasPage?: boolean;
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
  const draft = env.goal ? keepNamedFiles(parsed.data, env.goal, env.hasFile ?? (() => false), adjustments) : parsed.data;
  if (env.goal && draft.launch?.trim() && noServer(env.goal)) {
    adjustments.push(`Launch command "${draft.launch}" was removed, because the goal asks for a page without a server.`);
    draft.launch = null;
  }
  for (const file of env.goal && draft.tasks.length > 0 ? namedCode(env.goal) : []) {
    if (env.hasFile?.(file) || draft.tasks.some((t) => t.files.some((f) => f === file || f.endsWith(`/${file}`) || patternsOverlap(f, file)))) continue;
    if (!env.settleOverlaps) {
      errors.push(`The goal asks for ${file}, but no task writes it. Add it to the "files" of the task that should write it, and say in the description what it must do.`);
      continue;
    }
    const owner = ownerForNew(draft.tasks, file)!;
    owner.files.push(file);
    owner.description += ` Also write ${file}, as the goal describes.`;
    adjustments.push(`${file} was added to "${owner.id}", because the goal asks for it.`);
  }
  if (env.goal && env.hasPage === false && wantsPage(env.goal) && draft.tasks.length > 0 && !draft.tasks.some((t) => t.files.some((f) => /\.html$/i.test(f) || /^(?:public|src|web|app)\/\*/i.test(f)))) {
    if (!env.settleOverlaps) errors.push("People will open this in a browser, but no task writes a page. Add an .html file with its style and script, and drop server code the goal does not need.");
    else {
      ownerForNew(draft.tasks, "index.html")!.files.push(draft.launch?.trim() ? "public/index.html" : "index.html");
      adjustments.push("A page was added, because the goal is something people open in a browser.");
    }
  }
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
    else contracts.push({ ...c, id, version: 1, items: c.kind === "api" ? c.items.map((i) => settleStatus(askedStatus(i, env.goal ?? "", adjustments), adjustments)) : c.items });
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
      if (clean && MADE_LATER.test(clean)) adjustments.push(`${clean} was taken off the list: a program makes it, nobody writes it by hand.`);
      else if (!clean) errors.push(`Task "${id}" names an invalid or protected path: "${f}".`);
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
    if (!env.settleOverlaps) errors.push('No task writes automated tests. Give a task a "*.test.mjs" file.');
    else {
      const owner = tasks.find((t) => t.role === "tester") ?? tasks.find((t) => t.role !== "frontend" && !t.files.some((f) => /\.html$/i.test(f))) ?? tasks[0]!;
      owner.files.push("test/main.test.mjs");
      owner.acceptance.push("test/main.test.mjs checks the behavior the goal describes with node:test");
      adjustments.push(`"${owner.id}" also writes test/main.test.mjs, because no task wrote tests.`);
    }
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
  let waves = errors.length === 0 ? levels(tasks) : null;
  if (waves && contracts.length === 0 && env.settleOverlaps) {
    // Without an agreement they cannot work side by side, so each sees the finished files of the one before. Pages come last.
    for (let wide = waves.find((w) => w.length > 1); wide; wide = waves.find((w) => w.length > 1)) {
      const page = (t: PlanTask) => Number(t.role === "frontend" || t.files.some((f) => /\.html$/i.test(f)));
      const [first, ...later] = tasks.filter((t) => wide!.includes(t.id)).sort((a, b) => page(a) - page(b));
      for (const t of later) t.dependsOn.push(first!.id);
      adjustments.push(`${later.map((t) => `"${t.id}"`).join(" and ")} now wait for "${first!.id}", because the plan has no contract between them.`);
      waves = levels(tasks)!;
    }
  }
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
      stack: (draft.stack ?? []).filter((x) => x.choice.trim()).slice(0, 6).map((x) => ({ part: x.part.trim(), choice: x.choice.trim(), reason: x.reason.trim() })),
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
