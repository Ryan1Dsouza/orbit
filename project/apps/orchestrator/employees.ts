import { z } from "zod";
import { routeId, type ModelRoute } from "./brain.js";
import { cooldownFor, isProviderFailure, type FailureKind } from "./failures.js";
import { PREFERRED_OLLAMA_MODEL } from "./ollama.js";
import { DEFAULT_ROLES, type PlanTask, type RoleDefinition } from "./projectPlan.js";
import type { EmployeeOutcome, RelayStore } from "./store.js";
import { GEMINI_FLASH_MODEL, GROQ_MODEL } from "./workflowDraft.js";

/**
 * Who can work for Relay, what is known about them, and which one gets a task.
 * Selection uses recorded results. A model nobody has tried is "unproven", never assumed good.
 */

export const EmployeeProfileSchema = z.strictObject({
  id: z.string().min(1).max(200),
  label: z.string().min(1).max(120),
  provider: z.string().min(1).max(40),
  modelId: z.string().min(1).max(160),
  /** autonomous: Relay can call it. human_assisted: a person drives it through MCP. */
  connection: z.enum(["autonomous", "human_assisted"]),
  enabled: z.boolean(),
  /** Roles this employee may take. Empty means any. */
  roles: z.array(z.string().max(40)).max(20),
  /** Roles this employee takes alone while it can work. See TeamSettings.backup for when it cannot. */
  pinnedRoles: z.array(z.string().max(40)).max(20),
  /** 1 is tried first when evidence is equal. */
  priority: z.number().int().min(1).max(99),
  cost: z.enum(["local", "free_tier", "paid"]),
  /** Prompt plus reply, in tokens, when known. */
  contextTokens: z.number().int().positive().nullable(),
  tools: z.array(z.string().max(40)).max(20),
});
export type EmployeeProfile = z.infer<typeof EmployeeProfileSchema>;

export interface TeamSettings {
  /** Employees marked paid stay unavailable until this is on. */
  allowPaid: boolean;
  maxWorkers: number;
  maxReplacements: number;
  /** Another employee stands in when the chosen one cannot work, for example at its usage limit. */
  backup: boolean;
  roles: RoleDefinition[];
}

const DEFAULT_SETTINGS: TeamSettings = { allowPaid: false, maxWorkers: 2, maxReplacements: 2, backup: true, roles: [...DEFAULT_ROLES] };
export const MAX_WORKERS = 4;
/** A stand-in never costs more than the choice it replaces, and work meant for a local model stays on this computer. */
const COST_RANK = { local: 0, free_tier: 1, paid: 2 } as const;

/** What the provider reports right now. `reachable` null means nothing has checked. */
export interface ProviderHealth {
  installed: boolean;
  authenticated: boolean | null;
  reachable: boolean | null;
  cooldownUntilMs: number | null;
  detail: string;
}
export type HealthProbe = (employees: readonly EmployeeProfile[]) => Promise<Map<string, ProviderHealth>>;

export type EmployeeState =
  | "available" | "working" | "unverified" | "rate_limited" | "cooling_down"
  | "unavailable" | "disabled" | "human_assisted" | "needs_paid_approval";

export interface EmployeeView extends EmployeeProfile {
  state: EmployeeState;
  detail: string;
  /** True once this employee has produced work that passed Relay's checks. */
  tested: boolean;
  currentTask: string | null;
  health: ProviderHealth | null;
  record: {
    passed: number;
    failed: number;
    averageLatencyMs: number | null;
    averageRepairs: number | null;
    recentFailures: { kind: string; at: string }[];
  };
}

export interface Selection {
  employee: EmployeeView | null;
  reason: string;
  /** Why this is not the model the user chose. Null when it is, or when nobody was chosen. */
  standIn: string | null;
  ranked: { id: string; score: number; why: string }[];
}

export function profile(p: Partial<EmployeeProfile> & Pick<EmployeeProfile, "provider" | "modelId" | "label">): EmployeeProfile {
  return {
    id: routeId(p),
    connection: "autonomous",
    enabled: false,
    roles: [],
    pinnedRoles: [],
    priority: 5,
    cost: "free_tier",
    contextTokens: null,
    tools: [],
    ...p,
  };
}

/** Only the local model starts enabled. Everything that leaves this machine or may cost money is opt-in. */
const SEED: readonly EmployeeProfile[] = [
  profile({ provider: "ollama", modelId: PREFERRED_OLLAMA_MODEL, label: "Local Qwen (Ollama)", enabled: true, cost: "local", contextTokens: 12_288 }),
  profile({ provider: "groq", modelId: GROQ_MODEL, label: "Groq" }),
  profile({ provider: "gemini", modelId: GEMINI_FLASH_MODEL, label: "Gemini" }),
  profile({ provider: "codex", modelId: "codex-exec", label: "Codex CLI", cost: "paid", tools: ["edit_files"] }),
  profile({ provider: "claude-code", modelId: "sonnet", label: "Claude Code CLI", cost: "paid", tools: ["edit_files"] }),
  profile({ provider: "claude-desktop", modelId: "mcp", label: "Claude Desktop (you review through MCP)", connection: "human_assisted" }),
  profile({ provider: "antigravity", modelId: "mcp", label: "Antigravity (you build through MCP)", connection: "human_assisted" }),
];

const LANGUAGE_BY_EXT: Record<string, string> = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  ts: "typescript", tsx: "typescript", html: "html", css: "css", md: "markdown", sql: "sql", json: "json", py: "python",
};

export function taskLanguage(files: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const f of files) {
    const lang = LANGUAGE_BY_EXT[/\.([a-z]+)$/i.exec(f)?.[1]?.toLowerCase() ?? ""];
    if (lang) counts.set(lang, (counts.get(lang) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "other";
}

/** A model that is small enough to run on most computers, and too small to build a whole app well. */
const SMALL_MODEL_B = 14;
/** More than an unchecked connection costs, less than three good results earn. */
const HANDICAP = 20;
function isSmallLocal(e: Pick<EmployeeProfile, "cost" | "modelId">): boolean {
  const size = Number(/(\d+(?:\.\d+)?)b\b/i.exec(e.modelId)?.[1] ?? NaN);
  return e.cost === "local" && size <= SMALL_MODEL_B;
}

/** Results about the employee's work. A provider outage says nothing about ability. */
const aboutAbility = (o: EmployeeOutcome) => o.passed || !isProviderFailure((o.failureKind ?? "verification") as FailureKind);

export class EmployeeRegistry {
  private readonly cooling = new Map<string, { until: number; failures: number; kind: FailureKind; detail: string }>();
  private readonly working = new Map<string, Set<string>>();

  constructor(
    private readonly store: RelayStore,
    private readonly probe: HealthProbe,
    private readonly now: () => number = Date.now,
  ) {
    if (!store.getSetting<boolean>("employees_seeded")) {
      for (const p of SEED) store.saveEmployeeProfile(p.id, p);
      store.setSetting("employees_seeded", true);
    }
  }

  settings(): TeamSettings {
    return { ...DEFAULT_SETTINGS, ...(this.store.getSetting<Partial<TeamSettings>>("team") ?? {}) };
  }

  saveSettings(patch: Partial<TeamSettings>): TeamSettings {
    const next = { ...this.settings(), ...patch };
    next.maxWorkers = Math.min(Math.max(Math.round(next.maxWorkers), 1), MAX_WORKERS);
    next.maxReplacements = Math.min(Math.max(Math.round(next.maxReplacements), 0), 4);
    this.store.setSetting("team", next);
    return next;
  }

  profiles(): EmployeeProfile[] {
    return this.store.listEmployeeProfiles().flatMap((raw) => {
      const p = EmployeeProfileSchema.safeParse(raw);
      return p.success ? [p.data] : [];
    });
  }

  save(input: unknown): EmployeeProfile {
    const p = EmployeeProfileSchema.parse(input);
    if (p.id !== routeId(p)) throw new Error(`Employee id must be "${routeId(p)}".`);
    if ((p.provider === "codex" || p.provider === "claude-code") && p.cost !== "paid") {
      throw new Error(`${p.label} may use a paid plan and must stay marked paid.`);
    }
    this.store.saveEmployeeProfile(p.id, p);
    return p;
  }

  remove(id: string): boolean {
    return this.store.deleteEmployeeProfile(id);
  }

  /** Adds models a provider reports. They start disabled and unproven. */
  addDiscovered(routes: readonly (ModelRoute & { local: boolean })[]): EmployeeProfile[] {
    const known = new Set(this.profiles().map((p) => p.id));
    return routes
      .filter((r) => !known.has(routeId(r)))
      .map((r) =>
        this.save(
          profile({
            provider: r.provider,
            modelId: r.modelId,
            label: `${r.modelId} (discovered)`,
            cost: r.local ? "local" : "free_tier",
            contextTokens: r.provider === "ollama" ? 12_288 : null,
          }),
        ),
      );
  }

  async list(): Promise<EmployeeView[]> {
    const profiles = this.profiles();
    const callable = profiles.filter((p) => p.enabled && p.connection === "autonomous");
    const health = callable.length > 0 ? await this.probe(callable) : new Map<string, ProviderHealth>();
    return profiles.map((p) => this.view(p, health.get(p.id) ?? null));
  }

  private view(p: EmployeeProfile, health: ProviderHealth | null): EmployeeView {
    const outcomes = this.store.listEmployeeOutcomes(p.id);
    const judged = outcomes.filter(aboutAbility);
    const passed = judged.filter((o) => o.passed);
    const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);
    const cool = this.cooling.get(p.id);
    const until = Math.max(cool?.until ?? 0, health?.cooldownUntilMs ?? 0);
    const busy = this.working.get(p.id);

    let state: EmployeeState = "available";
    let detail = health?.detail ?? "";
    if (p.connection === "human_assisted") {
      state = "human_assisted";
      detail = "A person runs this through MCP. Relay cannot start it.";
    } else if (!p.enabled) {
      state = "disabled";
      detail = "Turned off.";
    } else if (p.cost === "paid" && !this.settings().allowPaid) {
      state = "needs_paid_approval";
      detail = "May spend money or subscription quota. Allow paid employees to use it.";
    } else if (until > this.now()) {
      state = cool && (cool.kind === "rate_limit" || cool.kind === "quota") ? "rate_limited" : "cooling_down";
      detail = `${cool?.detail ?? health?.detail ?? "Recent failure."} Next try in ${Math.ceil((until - this.now()) / 60_000)} min.`;
    } else if (!health || health.reachable === false) {
      state = "unavailable";
      detail = health?.detail ?? "Not checked.";
    } else if (busy?.size) {
      state = "working";
    } else if (health.reachable === null) {
      state = "unverified";
    }
    return {
      ...p,
      state,
      detail,
      tested: passed.length > 0,
      currentTask: busy?.size ? [...busy].join(", ") : null,
      health,
      record: {
        passed: passed.length,
        failed: judged.length - passed.length,
        averageLatencyMs: avg(passed.map((o) => o.latencyMs)),
        averageRepairs: avg(passed.map((o) => o.repairs)),
        recentFailures: outcomes.filter((o) => !o.passed).slice(0, 5).map((o) => ({ kind: o.failureKind ?? "unknown", at: o.createdAt })),
      },
    };
  }

  /** Deterministic choice for one task, with the reasons a person can check. */
  async select(
    task: Pick<PlanTask, "role" | "files" | "employeeId">,
    options: { exclude?: ReadonlySet<string>; avoid?: ReadonlySet<string>; /** Failed because their provider could not do the work, not because the work was bad. */ down?: ReadonlySet<string>; /** The user chose task.employeeId by hand. */ byHand?: boolean } = {},
  ): Promise<Selection> {
    const everyone = await this.list();
    const usable = (e: EmployeeView) => ["available", "working", "unverified"].includes(e.state);
    const pinned = everyone.filter((e) => e.enabled && e.pinnedRoles.includes(task.role));
    const cannot = pinned.filter((e) => !usable(e) || options.down?.has(e.id));
    const standingIn = pinned.length > 0 && cannot.length === pinned.length && this.settings().backup;
    const allowance = Math.max(...pinned.map((e) => COST_RANK[e.cost]));
    const language = taskLanguage(task.files);
    const ranked: { e: EmployeeView; score: number; why: string }[] = [];
    const rejected: { id: string; score: number; why: string }[] = [];

    for (const e of everyone) {
      const no = (why: string) => rejected.push({ id: e.id, score: -1, why });
      const choice = `role "${task.role}" is pinned to ${pinned.map((p) => p.id).join(", ")}`;
      if (pinned.length > 0 && !pinned.includes(e) && !standingIn) no(choice);
      else if (standingIn && !pinned.includes(e) && COST_RANK[e.cost] > allowance) no(`${choice}, and this one ${allowance === 0 ? "would send the work online" : "uses a paid plan"}`);
      else if (options.down?.has(e.id)) no("could not work on this task");
      else if (options.exclude?.has(e.id)) no("already failed this task");
      else if (!usable(e)) no(e.detail || e.state);
      else if (e.roles.length > 0 && !e.roles.includes(task.role)) no(`not assigned the ${task.role} role`);
      else {
        const judged = this.store.listEmployeeOutcomes(e.id).filter(aboutAbility);
        const similar = judged.filter((o) => o.role === task.role || o.language === language);
        const basis = similar.length > 0 ? similar : judged;
        const wins = basis.filter((o) => o.passed).length;
        // Laplace smoothing: no evidence is 50%, and one lucky pass is not treated as certainty.
        const rate = (wins + 1) / (basis.length + 2);
        const repairs = basis.length ? basis.reduce((s, o) => s + o.repairs, 0) / basis.length : 0;
        const slow = Math.min(10, (e.record.averageLatencyMs ?? 0) / 30_000);
        const load = this.working.get(e.id)?.size ?? 0;
        // The user's own pick wins. The planner's is a hint: it must not reorder a team the user has given this role.
        const suggestion = task.employeeId !== e.id ? 0 : options.byHand ? 1_000 : e.roles.includes(task.role) ? 0 : 15;
        // Turning on a bigger model is the user's choice; without one, the small model still gets the work.
        const small = task.role !== "reviewer" && isSmallLocal(e);
        const score =
          (small ? -HANDICAP : 0) + rate * 100 - repairs * 5 - slow - load * 4 - (e.priority - 1) * 2 -
          (e.state === "unverified" ? 10 : 0) + suggestion + (e.roles.includes(task.role) ? 40 : 0) - (options.avoid?.has(e.id) ? 12 : 0);
        const why = [
          basis.length > 0
            ? `passed ${wins} of ${basis.length} ${similar.length > 0 ? `similar (${task.role} or ${language})` : "earlier"} tasks`
            : "no recorded results yet, so its ability is unknown",
          e.state === "unverified" ? "connection not verified" : "available",
          ...(small ? ["a small model, so a bigger one goes first"] : []),
          ...(suggestion ? [options.byHand ? "picked by you" : "recommended in the plan"] : []),
          ...(e.roles.includes(task.role) ? [`chosen for ${task.role} work in your team`] : []),
          ...(pinned.includes(e) ? [`pinned to ${task.role}`] : []),
          `priority ${e.priority}`,
        ].join("; ");
        ranked.push({ e, score: Math.round(score * 10) / 10, why });
      }
    }
    ranked.sort((a, b) => b.score - a.score || a.e.priority - b.e.priority || a.e.id.localeCompare(b.e.id));
    const best = ranked[0];
    const chosen = cannot[0];
    const standIn = best && standingIn && chosen
      ? `${chosen.modelId} ${chosen.state === "rate_limited" ? "has reached its usage limit" : "cannot work right now"}, so ${best.e.modelId} stands in.`
      : null;
    return {
      employee: best?.e ?? null,
      reason: best
        ? `${standIn ? `${standIn} ` : ""}${best.e.label} selected for ${task.role} work: ${best.why}.`
        : `Nobody can take this ${task.role} task. ${rejected.filter((r) => !/Turned off|MCP/.test(r.why)).map((r) => `${r.id}: ${r.why}`).join(" ")}`,
      standIn,
      ranked: [...ranked.map((r) => ({ id: r.e.id, score: r.score, why: r.why })), ...rejected],
    };
  }

  begin(id: string, task: string): void {
    const set = this.working.get(id) ?? new Set();
    set.add(task);
    this.working.set(id, set);
  }

  /** Records the result and, for provider failures, opens a cooldown that grows on repetition. */
  finish(o: Omit<EmployeeOutcome, "createdAt"> & { detail?: string }): void {
    this.working.get(o.employeeId)?.delete(o.taskId);
    const kind = o.failureKind as FailureKind | null;
    if (kind === "cancelled") return;
    const { detail, ...outcome } = o;
    this.store.recordEmployeeOutcome(outcome);
    if (o.passed) this.cooling.delete(o.employeeId);
    else if (kind && isProviderFailure(kind)) {
      const failures = (this.cooling.get(o.employeeId)?.failures ?? 0) + 1;
      this.cooling.set(o.employeeId, {
        failures,
        kind,
        detail: (detail ?? kind).slice(0, 200),
        until: this.now() + cooldownFor(kind, failures),
      });
    }
  }
}
