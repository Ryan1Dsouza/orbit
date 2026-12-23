import type { FetchLike } from "./ollama.js";

const LIST = "https://generativelanguage.googleapis.com/v1beta/models";
const HOUR = 60 * 60_000;

/** "gemini-3.5-flash-lite" becomes [3.5, lite]. Only plain text models of the fast, free-tier family count. */
const fast = (id: string) => /^gemini-(\d+(?:\.\d+)?)-flash(-lite)?$/.exec(id);

/** The models to try when one is overloaded: small ones first, because they answer quickly and are rarely full together. */
export function standIns(offered: readonly string[]): string[] {
  const known = offered.flatMap((id) => {
    const m = fast(id);
    return m && Number(m[1]) >= 3 ? [{ id, version: Number(m[1]), lite: Boolean(m[2]) }] : [];
  }).sort((a, b) => b.version - a.version);
  const lite = known.filter((m) => m.lite);
  const full = known.filter((m) => !m.lite);
  return [...full.slice(0, 2), ...lite.slice(0, 2)].map((m) => m.id);
}

/** Remembers which fast Gemini models this key may use. The list costs nothing: no prompt is sent. */
export class GeminiModels {
  private seen: { at: number; ids: string[] } = { at: 0, ids: [] };
  private asking: Promise<void> | null = null;

  constructor(private readonly key: () => string | null, private readonly fetchFn: FetchLike) { }

  /** What is known now, without waiting. */
  known(): readonly string[] {
    return this.seen.ids;
  }

  refresh(): Promise<void> {
    const key = this.key();
    if (!key || Date.now() - this.seen.at < HOUR) return Promise.resolve();
    return (this.asking ??= (async () => {
      try {
        const res = await this.fetchFn(`${LIST}?pageSize=200`, { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(5_000) });
        if (!res.ok) return;
        const data = (await res.json()) as { models?: { name?: unknown }[] };
        const ids = standIns((data.models ?? []).flatMap((m) => (typeof m.name === "string" ? [m.name.replace(/^models\//, "")] : [])));
        if (ids.length) this.seen = { at: Date.now(), ids };
      } catch {
        // Without the list Relay still has the chosen model and the other providers.
      } finally {
        this.asking = null;
      }
    })());
  }
}
