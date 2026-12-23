/**
 * Suggests who should plan, build and review, from exercises the models have just done.
 * The Team page uses this too, so it imports nothing.
 */
export interface Tried {
  id: string;
  provider: string;
  modelId: string;
  /** Coding exercises solved. */
  passed: number;
  of: number;
  /** It answers in the form Relay needs for a plan. */
  structured: boolean;
  latencyMs: number;
  local: boolean;
}
export interface Suggestion { planner: Tried | null; builder: Tried | null; reviewer: Tried | null; /** Turned on, so that it can take over from the builder. */ backup: Tried | null }

/** Too small to build a whole app well, however it does on short exercises. */
const isSmall = (m: Tried) => m.local && Number(/(\d+(?:\.\d+)?)b\b/i.exec(m.modelId)?.[1] ?? NaN) <= 14;

export function recommend(tried: readonly Tried[]): Suggestion {
  const order = [...tried].sort((a, b) => b.passed - a.passed || Number(isSmall(a)) - Number(isSmall(b)) || a.latencyMs - b.latencyMs || a.id.localeCompare(b.id));
  const able = order.filter((m) => m.passed > 0);
  const builder = able[0] ?? null;
  const others = able.filter((m) => m !== builder);
  // Another provider has its own limit and its own blind spots.
  const second = others.find((m) => m.provider !== builder!.provider) ?? others[0] ?? null;
  // The rule for stand-ins: work meant for a local model stays on this computer.
  const backups = others.filter((m) => !builder!.local || m.local);
  return {
    planner: able.find((m) => m.structured) ?? null,
    builder,
    reviewer: second,
    backup: backups.find((m) => m.provider !== builder!.provider) ?? backups[0] ?? null,
  };
}

const MOST_PER_PROVIDER = 4;
/** Which free models to try. Those already on go first, and a long list is cut because every try uses some of the daily limit. */
export function worthTrying<T extends { provider: string; modelId: string; enabled: boolean }>(models: readonly T[]): T[] {
  const count = new Map<string, number>();
  return models.filter((m) => !/embed/i.test(m.modelId)).sort((a, b) => Number(b.enabled) - Number(a.enabled)).filter((m) => {
    const n = (count.get(m.provider) ?? 0) + 1;
    count.set(m.provider, n);
    return n <= MOST_PER_PROVIDER;
  });
}
