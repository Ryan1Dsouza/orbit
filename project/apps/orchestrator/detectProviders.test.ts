import { expect, it } from "vitest";
import { detectProviders, groqCoders, type DetectOptions } from "./detectProviders.js";

const list = (...ids: string[]) => Response.json({ data: ids.map((id) => ({ id })) });
const NOTHING: DetectOptions = {
  fetchFn: async () => { throw new TypeError("fetch failed"); },
  ollama: async () => ({ reachable: false, baseUrl: "", models: [], hasPreferredModel: false, preferredModel: "", status: "server_unreachable", reason: "" }) as never,
  opencodeModels: async () => { throw new Error("must not be asked"); },
  cli: async () => ({ installed: false, signedIn: null }),
  agy: async () => ({ installed: false, signedIn: null, account: null, models: [], canInstall: true, step: { name: null, state: "idle", detail: "" } }),
  key: () => null,
  checkKey: async () => { throw new Error("must not be asked"); },
  geminiModels: async () => [],
  installed: () => ({ opencode: false, claudeDesktop: false }),
};
const look = async (o: Partial<DetectOptions>) => Object.fromEntries((await detectProviders({ ...NOTHING, ...o })).map((p) => [p.id, p]));

it("says what is missing on a computer with nothing set up", async () => {
  const seen = await look({});
  expect(Object.fromEntries(Object.entries(seen).map(([id, p]) => [id, p.state]))).toEqual({
    ollama: "not_running", gemini: "needs_key", groq: "needs_key", opencode: "not_found", antigravity: "not_found", "claude-code": "not_found", codex: "not_found", "claude-desktop": "not_found",
  });
});

it("finds what is installed, signed in and running, with its models", async () => {
  const asked: string[] = [];
  const seen = await look({
    fetchFn: async (url) => {
      asked.push(String(url));
      return String(url).includes("1234") ? list("my-coder-14b", "text-embedding-small") : list("openai/gpt-oss-120b", "whisper-large", "meta-llama/llama-guard-4");
    },
    ollama: async () => ({ reachable: true, models: [{ name: "qwen3.5:4b" }] }) as never,
    opencodeModels: async () => ["opencode/a-free"],
    cli: async (p) => ({ installed: true, signedIn: p === "codex" }),
    key: () => "k",
    checkKey: async (p) => (p === "groq" ? { ok: true, detail: "" } : { ok: false, detail: "Gemini refused the key. Check that you copied all of it." }),
    installed: () => ({ opencode: true, claudeDesktop: true }),
  });
  expect(seen).toMatchObject({
    ollama: { state: "ready", models: ["qwen3.5:4b"] }, "lm-studio": { state: "ready", models: ["my-coder-14b"] },
    groq: { state: "ready", models: ["openai/gpt-oss-120b"] }, gemini: { state: "needs_key", detail: expect.stringContaining("refused") },
    opencode: { state: "ready", models: ["opencode/a-free"] }, codex: { state: "ready" }, "claude-code": { state: "needs_sign_in" }, "claude-desktop": { state: "ready" },
  });
  expect(asked.every((u) => u.endsWith("/models"))).toBe(true);
});

it("keeps looking when one check breaks", async () => {
  const seen = await look({ agy: async () => { throw new Error("timed out"); } });
  expect(seen.antigravity).toMatchObject({ state: "problem", detail: expect.stringContaining("timed out") });
  expect(seen.codex).toBeDefined();
  expect(groqCoders(["qwen/qwen3-32b", "openai/gpt-oss-safeguard-20b", "llama-3.1-8b-instant"])).toEqual(["qwen/qwen3-32b"]);
});
