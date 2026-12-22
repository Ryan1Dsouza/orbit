import { afterEach, describe, expect, it } from "vitest";
import { setStoredKey } from "./envLoader.js";
import { createProviderKeys } from "./providerKeys.js";
import { redactSecrets } from "./redact.js";
import { RelayStore } from "./store.js";

const KEY = "test-key-0123456789";
afterEach(() => { setStoredKey("GROQ_API_KEY", null); setStoredKey("GEMINI_API_KEY", null); setStoredKey("CUSTOM_OPENAI_API_KEY", null); });

function setup(status: number | "down" = 200) {
  const seen: { url: string; headers: Headers }[] = [];
  let base: string | null = "https://one.example/v1";
  const store = new RelayStore(":memory:");
  const keys = createProviderKeys({
    store, loaderOptions: { env: {}, allowDotEnv: false }, customBaseUrl: () => base,
    fetchFn: async (input, init) => {
      seen.push({ url: String(input), headers: new Headers(init?.headers) });
      if (status === "down") throw new TypeError(`failed with ${KEY}`);
      return new Response("{}", { status });
    },
  });
  return { keys, seen, store, move: (url: string) => { base = url; } };
}

describe("provider keys", () => {
  it("accepts a working key, then forgets it on disconnect", async () => {
    const { keys, seen, store } = setup();
    expect(await keys.check("groq", KEY)).toMatchObject({ ok: true });
    expect(keys.status().groq).toEqual({ configured: false, source: "missing", verified: false });
    keys.set("groq", KEY);
    expect(keys.status().groq).toEqual({ configured: true, source: "stored", verified: true });
    expect(seen[0]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(String(store.getSetting("keyCheck:groq"))).not.toContain(KEY);
    keys.set("groq", null);
    expect(keys.status().groq).toMatchObject({ configured: false, verified: false });
    store.close();
  });

  it("does not carry a check over to another key or another server", async () => {
    const { keys, move, store } = setup();
    await keys.check("custom-openai", KEY);
    keys.set("custom-openai", KEY);
    expect(keys.verified("custom-openai")).toBe(true);
    move("https://two.example/v1");
    expect(keys.verified("custom-openai")).toBe(false);
    move("https://one.example/v1");
    keys.set("custom-openai", "another-key-0123456789");
    expect(keys.verified("custom-openai")).toBe(false);
    store.close();
  });

  it.each([[401, /refused/], [403, /403/], [429, /limit/], [500, /500/], ["down", /could not be reached/]] as const)("explains %s without showing the key", async (status, text) => {
    const { keys, store } = setup(status);
    const r = await keys.check("groq", KEY);
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(text);
    expect(r.detail).not.toContain(KEY);
    store.close();
  });

  it("sends the Gemini key in a header and refuses malformed keys before any request", async () => {
    const { keys, seen, store } = setup(400);
    expect((await keys.check("gemini", KEY)).detail).toMatch(/refused/);
    expect(seen[0]!.url).not.toContain(KEY);
    expect(seen[0]!.headers.get("x-goog-api-key")).toBe(KEY);
    expect((await keys.check("groq", "two\nlines of text")).ok).toBe(false);
    expect(seen).toHaveLength(1);
    store.close();
  });

  it("redacts connected keys of any shape", () => {
    setStoredKey("CUSTOM_OPENAI_API_KEY", KEY);
    expect(redactSecrets(`server said ${KEY}`)).not.toContain(KEY);
  });
});
