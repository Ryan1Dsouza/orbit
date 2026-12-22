import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Brain, type ModelRequest, type ModelRoute } from "./brain.js";

const CLOUD: ModelRoute = { provider: "custom-openai", modelId: "qwen3-32b", timeoutSeconds: 170 };
const LOCAL: ModelRoute = { provider: "ollama", modelId: "qwen3.5:4b" };

/** A Brain whose clock moves only when a model answers. */
function brain(answer: (r: ModelRequest) => { text: string; model?: string }, seconds = 3) {
  let now = 1_000_000;
  const calls: ModelRequest[] = [];
  const b = new Brain([CLOUD, LOCAL], async (r) => {
    calls.push(r);
    now += seconds * 1000;
    return answer(r);
  }, { now: () => now });
  const ask = () => b.ask<number>({
    system: "Count.", user: "Everything the plan needs.", schema: z.object({ n: z.number() }), signal: new AbortController().signal,
    check: (v) => ((v as { n: number }).n === 1 ? { value: 1 } : { problems: ["n must be 1"] }),
  });
  return { b, calls, ask, wait: (s: number) => (now += s * 1000) };
}

describe("Brain routes", () => {
  it("gives each model its own time limit", async () => {
    const t = brain((r) => { if (r.route === CLOUD) throw new Error("Timed out after 170s."); return { text: '{"n":1}' }; });
    await t.ask();
    expect(t.calls.map((c) => c.timeoutMs)).toEqual([170_000, 180_000]);
  });

  it("hands the backup the complete request, and returns to the primary once it works again", async () => {
    let up = false;
    const t = brain((r) => { if (r.route === CLOUD && !up) throw new Error("fetch failed"); return { text: '{"n":1}', model: r.route === CLOUD ? "Qwen3-32B-Q4_K_M" : undefined }; });
    expect(await t.ask()).toMatchObject({ ok: true, route: "ollama/qwen3.5:4b", usedBackup: true });
    expect([t.calls[1]!.system, t.calls[1]!.user]).toEqual([t.calls[0]!.system, t.calls[0]!.user]);
    // While it cools down the primary is not asked again.
    await t.ask();
    expect(t.calls.map((c) => c.route.provider)).toEqual(["custom-openai", "ollama", "ollama"]);
    up = true;
    t.wait(61);
    expect(await t.ask()).toMatchObject({ route: "custom-openai/qwen3-32b", usedBackup: false });
    expect(t.b.status()).toMatchObject({ active: "custom-openai/qwen3-32b", activeModel: "Qwen3-32B-Q4_K_M" });
  });

  it("goes to the backup when the primary keeps giving unusable answers", async () => {
    const t = brain((r) => ({ text: r.route === CLOUD ? '{"n":2}' : '{"n":1}' }));
    const r = await t.ask();
    expect(r).toMatchObject({ ok: true, usedBackup: true });
    expect(t.calls[1]!.user).toContain("n must be 1");
    expect(t.calls[2]!.user).toBe("Everything the plan needs.");
  });

  it("measures how long each model takes", async () => {
    const t = brain(() => ({ text: '{"n":1}' }), 20);
    await t.ask();
    await t.ask();
    expect(t.b.status().routes).toMatchObject([{ id: "custom-openai/qwen3-32b", answers: 2, failures: 0, lastLatencyMs: 20_000, averageLatencyMs: 20_000 }, { answers: 0, lastLatencyMs: null }]);
  });
});
