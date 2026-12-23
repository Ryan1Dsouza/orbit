/** Why a piece of work failed, and therefore who (if anyone) should be replaced. */
export type FailureKind =
  | "unavailable"
  | "crash"
  | "timeout"
  | "rate_limit"
  | "quota"
  | "auth"
  | "blocked"
  | "invalid_output"
  | "verification"
  | "environment"
  | "cancelled";

const RULES: ReadonlyArray<[FailureKind, RegExp]> = [
  ["cancelled", /cancelled|canceled by user/i],
  ["environment", /ENOSPC|EACCES|EPERM|EMFILE|git \w+ failed|not a git repository|Cannot find package|package .* is not installed/i],
  ["quota", /quota|free[- ]?(?:usage|limit|tier)|billing|insufficient (?:credit|balance)|usage limit/i],
  ["rate_limit", /\b429\b|rate[ _-]?limit|too many requests|cooldown/i],
  ["auth", /\b401\b|\b403\b|unauthori[sz]ed|forbidden|invalid api key|api_key is not configured|not logged in|\bauth(?:entication)?\b/i],
  ["blocked", /fail-closed|opt-in|not authorized for this run/i],
  ["timeout", /timed?[ -]?out|deadline/i],
  ["crash", /exit(?:ed)? (?:code )?-?\d|crash|killed|SIG[A-Z]+|unexpectedly/i],
  ["unavailable", /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|socket|network|HTTP 5\d\d|HTTP 404|not (?:found|attached|installed|configured)|no .*endpoint|offline|unreachable/i],
  ["invalid_output", /empty (?:text|output)|no file|malformed|not valid/i],
];

/** The model hit its reply limit. What it had written so far may contain complete files. */
export class CutOffError extends Error {
  constructor(limit: number, readonly partial: string) {
    super(`Malformed reply: cut off at the ${limit}-token limit.`);
  }
}

/** The provider works, but is too busy right now. Another model can answer at once. */
export const isOverload = (message: string): boolean => /\b(?:429|500|502|503|504|529)\b|overload|high demand|rate[ _-]?limit|too many requests|unavailable/i.test(message);

/** One short reason a person can read, instead of the provider's raw answer. */
export function plainReason(message: string): string {
  if (/\b503\b|\b529\b|overload|high demand/i.test(message)) return "is overloaded right now";
  const kind = classifyFailure(message);
  if (kind === "rate_limit" || kind === "quota") return "has reached its usage limit";
  if (kind === "auth") return "did not accept the key";
  if (kind === "timeout") return "took too long";
  if (/HTTP 404/.test(message)) return "is not offered to this account";
  if (kind === "unavailable") return "could not be reached";
  return `failed: ${message.replace(/\s+/g, " ").slice(0, 160)}`;
}

export function classifyFailure(message: string): FailureKind {
  return RULES.find(([, re]) => re.test(message))?.[0] ?? "crash";
}

/** The provider could not do the work at all, as opposed to doing it badly. */
export function isProviderFailure(kind: FailureKind): boolean {
  return ["unavailable", "crash", "timeout", "rate_limit", "quota", "auth", "blocked"].includes(kind);
}

/** How long to leave an employee alone. Limits are waited out, never worked around. */
export function cooldownFor(kind: FailureKind, consecutiveFailures: number): number {
  const base: Partial<Record<FailureKind, number>> = {
    unavailable: 30_000,
    crash: 30_000,
    timeout: 30_000,
    rate_limit: 60_000,
    quota: 30 * 60_000,
    auth: 30 * 60_000,
  };
  const ms = base[kind] ?? 0;
  // Circuit breaker: repeated failures back off quickly, up to an hour.
  return Math.min(60 * 60_000, ms * 2 ** Math.max(0, consecutiveFailures - 1));
}
