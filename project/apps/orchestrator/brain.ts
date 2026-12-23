import type { OnLive } from "./liveFeed.js";
import { z } from "zod";
import { classifyFailure, isProviderFailure, type FailureKind } from "./failures.js";
import { correction } from "./planPrompt.js";
import { redactSecrets } from "./redact.js";

export interface ModelRoute {
  provider: string;
  modelId: string;
  /** How long one answer may take. A large remote model needs far longer than a small local one. */
  timeoutSeconds?: number;
}

export const MAX_ANSWER_SECONDS = 180;

export interface ModelRequest {
  route: ModelRoute;
  system: string;
  user: string;
  signal: AbortSignal;
  timeoutMs: number;
  maxOutputTokens?: number;
  temperature?: number;
  /** Asks providers that support it to constrain the reply to this JSON schema. */
  jsonSchema?: unknown;
  /** Hears what the model writes while it writes it, where the provider can stream. */
  onLive?: OnLive;
  /** Set for workers only: where a CLI employee may run. */
  workspace?: { runId: string; taskId: string; projectRoot: string; worktreeId: string; worktreePath: string };
}

/** The one seam to every model provider. Provider-specific behavior stays behind it. */
export type ModelCall = (req: ModelRequest) => Promise<{ text: string; /** The model the server says answered. */ model?: string }>;

export const routeId = (r: ModelRoute) => `${r.provider}/${r.modelId}`;

export interface BrainAsk<T> {
  system: string;
  user: string;
  schema: z.ZodType;
  signal: AbortSignal;
  maxOutputTokens?: number;
  /** Chances per route, including the first. */
  tries?: number;
  /** Returns the accepted value, or the problems to send back. `last` is true on the final chance. */
  check: (value: unknown, last: boolean) => { value: T } | { problems: string[] };
  onLive?: OnLive;
  /** Hears about every try that did not work, as it happens. `next` is the model asked after it. */
  onSetback?: (attempt: BrainAttempt, next: string | null) => void;
}

export interface BrainAttempt {
  route: string;
  outcome: "ok" | "rejected" | "failed";
  kind: FailureKind | null;
  detail: string;
  latencyMs?: number;
}

/** Measured since Relay started. */
export interface RouteStatus {
  id: string;
  coolingDown: boolean;
  answers: number;
  failures: number;
  lastLatencyMs: number | null;
  averageLatencyMs: number | null;
  lastError: string | null;
}

export type BrainReply<T> =
  | { ok: true; value: T; route: string; usedBackup: boolean; attempts: BrainAttempt[] }
  | { ok: false; attempts: BrainAttempt[]; reason: string };

export function parseJsonReply(text: string): unknown {
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/i.exec(text)?.[1] ?? text;
  const start = fenced.indexOf("{");
  const end = fenced.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("The reply contained no JSON object.");
  return JSON.parse(fenced.slice(start, end + 1));
}

const ROUTE_COOLDOWN_MS = 60_000;

/**
 * The project manager's model, independent of who builds or reviews. Tries its routes in order,
 * gives each a bounded number of chances to correct a rejected answer, and reports which one replied.
 */
export class Brain {
  private readonly coolingUntil = new Map<string, number>();
  private readonly measured = new Map<string, { answers: number; failures: number; totalMs: number; lastMs: number | null; lastError: string | null }>();
  private active: string | null = null;
  private activeModel: string | null = null;

  constructor(
    private readonly routes: readonly ModelRoute[],
    private readonly call: ModelCall,
    private readonly options: { timeoutMs?: number; now?: () => number } = {},
  ) {}

  status(): { active: string | null; activeModel: string | null; routes: RouteStatus[] } {
    const now = (this.options.now ?? Date.now)();
    return {
      active: this.active,
      activeModel: this.activeModel,
      routes: this.routes.map((r) => {
        const m = this.measure(routeId(r));
        return {
          id: routeId(r), coolingDown: (this.coolingUntil.get(routeId(r)) ?? 0) > now, answers: m.answers, failures: m.failures,
          lastLatencyMs: m.lastMs, averageLatencyMs: m.answers ? Math.round(m.totalMs / m.answers) : null, lastError: m.lastError,
        };
      }),
    };
  }

  private measure(id: string) {
    let m = this.measured.get(id);
    if (!m) this.measured.set(id, (m = { answers: 0, failures: 0, totalMs: 0, lastMs: null, lastError: null }));
    return m;
  }

  async ask<T>(input: BrainAsk<T>): Promise<BrainReply<T>> {
    const attempts: BrainAttempt[] = [];
    const now = this.options.now ?? Date.now;
    const tries = input.tries ?? 2;
    const jsonSchema = z.toJSONSchema(input.schema);
    // A cooling route is skipped unless nothing else is left.
    const warm = this.routes.filter((r) => (this.coolingUntil.get(routeId(r)) ?? 0) <= now());
    const order = warm.length > 0 ? warm : this.routes;

    const setback = (at: number, again: boolean) => {
      const following = again ? order[at] : order[at + 1];
      input.onSetback?.(attempts.at(-1)!, following ? routeId(following) : null);
    };
    for (const [at, route] of order.entries()) {
      const id = routeId(route);
      let problems: string[] = [];
      for (let attempt = 1; attempt <= tries; attempt++) {
        if (input.signal.aborted) return { ok: false, attempts, reason: "Cancelled." };
        const asked = now();
        try {
          input.onLive?.({ kind: "start", employeeId: id });
          const { text, model } = await this.call({
            route,
            system: input.system,
            user: problems.length
              ? input.user + correction(problems)
              : input.user,
            signal: input.signal,
            timeoutMs: route.timeoutSeconds ? Math.min(route.timeoutSeconds, MAX_ANSWER_SECONDS) * 1000 : (this.options.timeoutMs ?? MAX_ANSWER_SECONDS * 1000),
            maxOutputTokens: input.maxOutputTokens ?? 1_200,
            jsonSchema,
            onLive: input.onLive,
          });
          const latencyMs = now() - asked;
          const m = this.measure(id);
          m.answers += 1;
          m.totalMs += latencyMs;
          m.lastMs = latencyMs;
          let checked: { value: T } | { problems: string[] };
          try {
            checked = input.check(parseJsonReply(text), attempt === tries);
          } catch (err) {
            checked = { problems: [`The answer was not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
          }
          if ("value" in checked) {
            attempts.push({ route: id, outcome: "ok", kind: null, detail: "", latencyMs });
            this.coolingUntil.delete(id);
            this.active = id;
            this.activeModel = model ?? null;
            m.lastError = null;
            return { ok: true, value: checked.value, route: id, usedBackup: id !== routeId(this.routes[0]!), attempts };
          }
          problems = checked.problems.slice(0, 8);
          attempts.push({ route: id, outcome: "rejected", kind: "invalid_output", detail: problems.join(" "), latencyMs });
          setback(at, attempt < tries);
        } catch (err) {
          if (input.signal.aborted) return { ok: false, attempts, reason: "Cancelled." };
          const detail = redactSecrets(err instanceof Error ? err.message : String(err));
          const kind = classifyFailure(detail);
          attempts.push({ route: id, outcome: "failed", kind, detail, latencyMs: now() - asked });
          const m = this.measure(id);
          m.failures += 1;
          m.lastError = detail.slice(0, 300);
          if (isProviderFailure(kind)) this.coolingUntil.set(id, now() + ROUTE_COOLDOWN_MS);
          setback(at, false);
          break;
        }
      }
    }
    const last = attempts[attempts.length - 1];
    return { ok: false, attempts, reason: last ? `${last.route}: ${last.detail}` : "No Brain is configured." };
  }
}
