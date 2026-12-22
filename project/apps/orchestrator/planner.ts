import { z } from "zod";
import { checkActionApproval } from "./verifier.js";

export type SubtaskRole = "manager" | "builder" | "reviewer";

export interface EmployeeCandidate {
  id: string; // e.g. "ollama/qwen3.5:4b"
  provider: "ollama" | "groq" | "gemini" | "opencode" | "codex" | "claude-code" | "custom-openai";
  modelId: string;
  roleFit: SubtaskRole[];
  capabilityScore: number; // 1..100
  health: "ready" | "degraded" | "quota_exhausted" | "blocked" | "offline" | "unverified";
  costTier: "zero_cost" | "free_tier_unverified" | "paid";
  userPriority: number; // 1 = top user preference
  cooldownUntilMs?: number | null;
  activeWorkload: number; // number of active running tasks on this provider/model
  autonomous: boolean;
  reason?: string;
}

export const PlanSubtaskSchema = z.strictObject({
  id: z.string().min(1).max(32).regex(/^[a-zA-Z0-9_-]+$/),
  title: z.string().min(2).max(160),
  role: z.enum(["manager", "builder", "reviewer"]),
  dependsOn: z.array(z.string().min(1).max(32)).max(4).default([]),
  allowedCandidateIds: z.array(z.string().min(1).max(180)).min(1).max(6),
  acceptanceCheck: z.string().min(2).max(200),
  requiresWriter: z.boolean().optional(),
});

export const BrainPlanSchema = z.strictObject({
  goalSummary: z.string().min(2).max(240),
  subtasks: z.array(PlanSubtaskSchema).min(1).max(4),
});

export interface PlanSubtask {
  id: string;
  title: string;
  role: SubtaskRole;
  dependsOn: string[];
  allowedCandidateIds: string[];
  acceptanceCheck: string;
  requiresWriter: boolean;
}

export interface ValidatedPlan {
  goalSummary: string;
  subtasks: PlanSubtask[];
  topoOrder: string[];
}

export interface EmployeeAssignmentDecision {
  subtaskId: string;
  role: SubtaskRole;
  selected: EmployeeCandidate | null;
  pinned: boolean;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  reason: string;
  ranked: Array<{
    candidateId: string;
    eligible: boolean;
    score: number;
    explanation: string;
  }>;
}

/** Extracts the first JSON object from a model reply (supports ```json fences or raw JSON). */
function extractJsonObject(raw: string): unknown | null {
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/i.exec(raw);
  const candidate = fenced?.[1]?.trim() ?? raw.trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** Kahn's topological sort; returns null if any cycle exists. */
export function topoSortSubtasks(subtasks: readonly PlanSubtask[]): string[] | null {
  const byId = new Map(subtasks.map((s) => [s.id, s]));
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const s of subtasks) {
    inDegree.set(s.id, 0);
    dependents.set(s.id, []);
  }
  for (const s of subtasks) {
    const uniqueDeps = new Set(s.dependsOn);
    for (const dep of uniqueDeps) {
      if (!byId.has(dep)) return null;
      inDegree.set(s.id, (inDegree.get(s.id) ?? 0) + 1);
      dependents.get(dep)!.push(s.id);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  const order: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    order.push(cur);
    for (const next of dependents.get(cur) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }
  return order.length === subtasks.length ? order : null;
}

/**
 * Host validator for Brain-generated plans:
 *  - Bounds subtasks to 1..4
 *  - Rejects duplicate IDs, missing dependencies, and dependency cycles
 *  - Rejects invented candidate IDs not in `knownCandidateIds`
 *  - Rejects disallowed/destructive actions via approval gate
 */
export function validateBrainPlan(
  rawInput: string | unknown,
  options: { knownCandidateIds: readonly string[] },
): { valid: true; plan: ValidatedPlan } | { valid: false; error: string } {
  const parsedObj = typeof rawInput === "string" ? extractJsonObject(rawInput) : rawInput;
  if (!parsedObj || typeof parsedObj !== "object") {
    return { valid: false, error: "Brain did not return a valid JSON plan object." };
  }

  const zRes = BrainPlanSchema.safeParse(parsedObj);
  if (!zRes.success) {
    const issue = zRes.error.issues[0];
    return {
      valid: false,
      error: `Invalid plan schema at ${issue?.path.join(".") || "root"}: ${issue?.message ?? "validation failed"}.`,
    };
  }

  const known = new Set(options.knownCandidateIds);
  const seenIds = new Set<string>();
  const subtasks: PlanSubtask[] = [];

  for (const st of zRes.data.subtasks) {
    if (seenIds.has(st.id)) {
      return { valid: false, error: `Duplicate subtask ID "${st.id}".` };
    }
    seenIds.add(st.id);

    const invented = st.allowedCandidateIds.filter((id) => !known.has(id));
    if (invented.length > 0) {
      return {
        valid: false,
        error: `Subtask "${st.id}" referenced invented/unknown candidate ID(s): ${invented.join(", ")}.`,
      };
    }

    const titleGate = checkActionApproval(`${st.title} — ${st.acceptanceCheck}`, false);
    if (!titleGate.allowed) {
      return {
        valid: false,
        error: `Subtask "${st.id}" blocked by approval gate: ${titleGate.reason}`,
      };
    }

    subtasks.push({
      id: st.id,
      title: st.title,
      role: st.role,
      dependsOn: Array.from(new Set(st.dependsOn)),
      allowedCandidateIds: Array.from(new Set(st.allowedCandidateIds)),
      acceptanceCheck: st.acceptanceCheck,
      requiresWriter: st.requiresWriter ?? st.role === "builder",
    });
  }

  // Validate all dependencies exist before cycle check for clearer error messages.
  for (const st of subtasks) {
    for (const dep of st.dependsOn) {
      if (dep === st.id) {
        return { valid: false, error: `Subtask "${st.id}" depends on itself (cycle).` };
      }
      if (!seenIds.has(dep)) {
        return { valid: false, error: `Subtask "${st.id}" depends on unknown subtask "${dep}".` };
      }
    }
  }

  const topoOrder = topoSortSubtasks(subtasks);
  if (!topoOrder) {
    return { valid: false, error: "Plan contains a dependency cycle." };
  }

  return {
    valid: true,
    plan: {
      goalSummary: zRes.data.goalSummary,
      subtasks,
      topoOrder,
    },
  };
}

/** Safe deterministic host fallback plan when Brain is unavailable or emits an invalid plan. */
export function buildHostFallbackPlan(
  goal: string,
  candidates: readonly EmployeeCandidate[],
  options: { workspaceMode: boolean },
): ValidatedPlan {
  const idsFor = (role: SubtaskRole) => {
    const matched = candidates.filter((c) => c.roleFit.includes(role)).map((c) => c.id);
    return matched.length > 0 ? matched.slice(0, 6) : candidates.slice(0, 6).map((c) => c.id);
  };
  const subtasks: PlanSubtask[] = [
    {
      id: "plan",
      title: `Confirm minimal plan for: ${goal.slice(0, 90)}`,
      role: "manager",
      dependsOn: [],
      allowedCandidateIds: idsFor("manager"),
      acceptanceCheck: "Concise plan with clear constraints and files/checks named",
      requiresWriter: false,
    },
    {
      id: "build",
      title: options.workspaceMode
        ? "Produce minimal path-labeled file edit(s) matching goal and memory"
        : "Implement minimal solution matching goal and memory",
      role: "builder",
      dependsOn: ["plan"],
      allowedCandidateIds: idsFor("builder"),
      acceptanceCheck: options.workspaceMode
        ? "Valid relative path-labeled edits inside workspace, diff previewed"
        : "Valid solution passing deterministic verification",
      requiresWriter: true,
    },
    {
      id: "review",
      title: "Independently review candidate against goal, conventions, and edge cases",
      role: "reviewer",
      dependsOn: ["build"],
      allowedCandidateIds: idsFor("reviewer"),
      acceptanceCheck: "Starts with VERDICT: APPROVED or VERDICT: CHANGES_REQUESTED",
      requiresWriter: false,
    },
  ];
  return {
    goalSummary: goal.slice(0, 180),
    subtasks,
    topoOrder: ["plan", "build", "review"],
  };
}

/**
 * Deterministic eligible employee selector honoring:
 *  - User-pinned role (NEVER silently substitutes a different model when pinned!)
 *  - Allowed candidate IDs from validated plan
 *  - Real health (never assumes installed/unverified == usable)
 *  - Active cooldowns
 *  - Zero-cost policy (no silent spending)
 *  - User priority, capability score, and current active workload
 */
export function assignEmployeeForSubtask(
  subtask: PlanSubtask,
  candidates: readonly EmployeeCandidate[],
  options: {
    nowMs?: number;
    requireZeroCost?: boolean;
    pinnedCandidateId?: string | null;
    excludeProviders?: readonly string[];
    preferredCandidateId?: string | null;
  } = {},
): EmployeeAssignmentDecision {
  const nowMs = options.nowMs ?? Date.now();
  const requireZeroCost = options.requireZeroCost ?? true;
  const allowed = new Set(subtask.allowedCandidateIds);
  const excluded = new Set(options.excludeProviders ?? []);
  const pinnedId = options.pinnedCandidateId ?? null;

  const evalCandidate = (c: EmployeeCandidate) => {
    const reasons: string[] = [];
    let eligible = true;

    if (!allowed.has(c.id) && c.id !== pinnedId) {
      eligible = false;
      reasons.push("not in subtask allowedCandidateIds");
    }
    if (!c.roleFit.includes(subtask.role)) {
      eligible = false;
      reasons.push(`not suited for ${subtask.role}`);
    }
    if (excluded.has(c.provider)) {
      eligible = false;
      reasons.push("excluded after failure in this run");
    }
    if (requireZeroCost && c.costTier === "paid") {
      eligible = false;
      reasons.push("paid route disallowed (no silent spending)");
    }
    if (c.cooldownUntilMs && c.cooldownUntilMs > nowMs) {
      const waitMin = Math.max(1, Math.ceil((c.cooldownUntilMs - nowMs) / 60_000));
      eligible = false;
      reasons.push(`cooldown (~${waitMin}m left)`);
    }
    if (
      c.health === "offline" ||
      c.health === "blocked" ||
      c.health === "quota_exhausted" ||
      c.health === "unverified"
    ) {
      eligible = false;
      reasons.push(`health=${c.health}`);
    }
    if (!c.autonomous) {
      eligible = false;
      reasons.push("client-initiated/assisted only (no autonomous dispatch)");
    }

    const healthBonus = c.health === "ready" ? 45 : c.health === "degraded" ? 12 : -100;
    const costBonus = c.costTier === "zero_cost" ? 25 : c.costTier === "free_tier_unverified" ? 5 : -100;
    const priorityBonus = Math.max(0, 35 - c.userPriority * 8);
    const workloadPenalty = Math.min(40, Math.max(0, c.activeWorkload) * 8);
    const score = eligible
      ? c.capabilityScore + healthBonus + costBonus + priorityBonus - workloadPenalty
      : -1;

    return {
      candidate: c,
      eligible,
      score,
      explanation: eligible
        ? `eligible (score=${score}: cap=${c.capabilityScore}, health=${c.health}, cost=${c.costTier}, prio=${c.userPriority}, load=${c.activeWorkload})`
        : `ineligible (${reasons.join("; ")})`,
    };
  };

  const evaluated = candidates.map(evalCandidate);
  evaluated.sort((a, b) => b.score - a.score);
  const ranked = evaluated.map((e) => ({
    candidateId: e.candidate.id,
    eligible: e.eligible,
    score: e.score,
    explanation: e.explanation,
  }));

  // Strict user-pinning: honor pinned route or pause honestly — never silently substitute.
  if (pinnedId) {
    const pinEval = evaluated.find((e) => e.candidate.id === pinnedId);
    if (pinEval && pinEval.eligible) {
      return {
        subtaskId: subtask.id,
        role: subtask.role,
        selected: pinEval.candidate,
        pinned: true,
        fallbackUsed: false,
        fallbackReason: null,
        reason: `Pinned role honored: ${pinEval.candidate.id} (${pinEval.explanation}).`,
        ranked,
      };
    }
    return {
      subtaskId: subtask.id,
      role: subtask.role,
      selected: null,
      pinned: true,
      fallbackUsed: false,
      fallbackReason: null,
      reason: `Pinned route "${pinnedId}" for ${subtask.role} is unavailable (${pinEval?.explanation ?? "not in candidate pool"}). Refusing silent substitution.`,
      ranked,
    };
  }

  const best = evaluated.find((e) => e.eligible) ?? null;
  if (!best) {
    return {
      subtaskId: subtask.id,
      role: subtask.role,
      selected: null,
      pinned: false,
      fallbackUsed: false,
      fallbackReason: null,
      reason: `No eligible autonomous zero-cost employee available for subtask "${subtask.id}" (${subtask.role}).`,
      ranked,
    };
  }

  const preferredId = options.preferredCandidateId ?? null;
  const preferredEval = preferredId ? evaluated.find((e) => e.candidate.id === preferredId) : null;
  // Honor the user's explicit primary choice whenever it is eligible (zero silent swapping!).
  const chosen = preferredEval && preferredEval.eligible ? preferredEval : best;
  const fallbackUsed = Boolean(preferredId && chosen.candidate.id !== preferredId);
  const fallbackReason = fallbackUsed
    ? preferredEval && !preferredEval.eligible
      ? `First choice ${preferredId} skipped: ${preferredEval.explanation}`
      : `First choice ${preferredId} outranked by ${chosen.candidate.id}`
    : null;

  return {
    subtaskId: subtask.id,
    role: subtask.role,
    selected: chosen.candidate,
    pinned: false,
    fallbackUsed,
    fallbackReason,
    reason: fallbackUsed
      ? `Assigned ${chosen.candidate.id} (${chosen.explanation}). ${fallbackReason}.`
      : `Assigned ${chosen.candidate.id} (${chosen.explanation}).`,
    ranked,
  };
}
