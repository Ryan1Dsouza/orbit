import { expect, it } from "vitest";
import { recommend, worthTrying, type Tried } from "./recommend.js";

const tried = (id: string, passed: number, latencyMs = 1_000, structured = true): Tried => {
  const provider = id.slice(0, id.indexOf("/"));
  return { id, provider, modelId: id.slice(provider.length + 1), passed, of: 2, structured, latencyMs, local: provider === "ollama" };
};
const ids = (list: Tried[]) => Object.fromEntries(Object.entries(recommend(list)).map(([job, m]) => [job, m?.id ?? null]));

it("gives the work to what did best, with another provider to review and take over", () => {
  expect(ids([tried("ollama/qwen3.5:4b", 0), tried("groq/a", 1, 300), tried("gemini/fast", 2, 900), tried("gemini/slow", 2, 4_000)]))
    .toEqual({ planner: "gemini/fast", builder: "gemini/fast", reviewer: "groq/a", backup: "groq/a" });
});

it("suggests nobody rather than a model that solved nothing", () => {
  expect(ids([tried("ollama/qwen3.5:4b", 0), tried("groq/a", 0)])).toEqual({ planner: null, builder: null, reviewer: null, backup: null });
  expect(ids([])).toEqual({ planner: null, builder: null, reviewer: null, backup: null });
});

it("prefers a larger model over a small local one, and never plans with one that cannot fill in a form", () => {
  expect(ids([tried("ollama/qwen3.5:4b", 2, 100), tried("groq/a", 2, 900, false)]))
    .toEqual({ planner: "ollama/qwen3.5:4b", builder: "groq/a", reviewer: "ollama/qwen3.5:4b", backup: "ollama/qwen3.5:4b" });
  // An online model may not stand in for a local builder.
  expect(ids([tried("ollama/coder:32b", 2), tried("groq/a", 1)])).toMatchObject({ builder: "ollama/coder:32b", reviewer: "groq/a", backup: null });
});

it("tries at most four models of a provider, those already on first", () => {
  const list = [1, 2, 3, 4, 5, 6].map((n) => ({ provider: "opencode", modelId: `m${n}`, enabled: n === 6 }));
  expect(worthTrying([...list, { provider: "ollama", modelId: "nomic-embed-text", enabled: true }]).map((m) => m.modelId)).toEqual(["m6", "m1", "m2", "m3"]);
});
