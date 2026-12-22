import { createHash } from "node:crypto";
import { z } from "zod";
import { getScopedKeyStatus, loadScopedApiKey, setStoredKey, type AllowedAdapterKey, type ScopedKeyLoaderOptions } from "./envLoader.js";
import type { FetchLike } from "./ollama.js";
import type { RelayStore } from "./store.js";
import { validateCustomEndpointUrl } from "./teamEngine.js";

export const KeyProviderSchema = z.enum(["groq", "gemini", "custom-openai"]);
export type KeyProvider = z.infer<typeof KeyProviderSchema>;

const KEY_NAMES: Record<KeyProvider, AllowedAdapterKey> = { groq: "GROQ_API_KEY", gemini: "GEMINI_API_KEY", "custom-openai": "CUSTOM_OPENAI_API_KEY" };
const LABELS: Record<KeyProvider, string> = { groq: "Groq", gemini: "Gemini", "custom-openai": "The server" };
/** Printable characters only. Checked first, because fetch repeats an invalid header, key included, in its error. */
const KEY = /^[\x21-\x7e]{8,512}$/;

export const customModelsUrl = (baseUrl: string): string => {
  const base = validateCustomEndpointUrl(baseUrl);
  return `${base.origin}${base.pathname.replace(/\/chat\/completions$|\/+$/, "")}/models`;
};

/** Checks keys by listing models: it sends no prompt, so it uses no tokens. */
export function createProviderKeys(o: { store: RelayStore; fetchFn: FetchLike; loaderOptions?: ScopedKeyLoaderOptions; customBaseUrl: () => string | null }) {
  /** Remembers which key was accepted, and for a custom server where, without keeping the key. */
  const fingerprint = (provider: KeyProvider, key: string, baseUrl: string | null) =>
    createHash("sha256").update(`${provider}\n${provider === "custom-openai" ? baseUrl : ""}\n${key}`).digest("hex").slice(0, 16);
  const setting = (provider: KeyProvider) => `keyCheck:${provider}`;
  const current = (provider: KeyProvider) => loadScopedApiKey(KEY_NAMES[provider], o.loaderOptions);

  const verified = (provider: KeyProvider): boolean => {
    const key = current(provider);
    return key !== null && o.store.getSetting(setting(provider)) === fingerprint(provider, key, o.customBaseUrl());
  };

  const check = async (provider: KeyProvider, key: string, baseUrl = o.customBaseUrl()): Promise<{ ok: boolean; detail: string }> => {
    if (!KEY.test(key)) return { ok: false, detail: "That does not look like an API key. Copy it again, without spaces." };
    if (provider === "custom-openai" && !baseUrl) return { ok: false, detail: "Enter the server address first." };
    const url = provider === "groq" ? "https://api.groq.com/openai/v1/models"
      : provider === "gemini" ? "https://generativelanguage.googleapis.com/v1beta/models"
        : customModelsUrl(baseUrl!);
    const headers: Record<string, string> = provider === "gemini" ? { "x-goog-api-key": key } : { authorization: `Bearer ${key}` };
    const who = LABELS[provider];
    let status: number;
    try {
      const res = await o.fetchFn(url, { headers, redirect: "error", signal: AbortSignal.timeout(10_000) });
      status = res.status;
      await res.body?.cancel();
    } catch {
      return { ok: false, detail: `${who} could not be reached. Check the internet connection and try again.` };
    }
    if (status >= 200 && status < 300) {
      o.store.setSetting(setting(provider), fingerprint(provider, key, baseUrl));
      return { ok: true, detail: `${who} accepted the key.` };
    }
    if (current(provider) === key) o.store.setSetting(setting(provider), null);
    // Gemini answers 400 for a key it does not know.
    if (status === 401 || (provider === "gemini" && status === 400)) return { ok: false, detail: `${who} refused the key. Check that you copied all of it.` };
    if (status === 403) return { ok: false, detail: `${who} blocked the request (HTTP 403). The key may lack permission, or a VPN or network rule may be in the way.` };
    if (status === 429) return { ok: false, detail: `${who} says the limit is reached. Try again later.` };
    return { ok: false, detail: `${who} answered HTTP ${status}. Try again later.` };
  };

  return {
    verified,
    check,
    checkCurrent: (provider: KeyProvider) => {
      const key = current(provider);
      return key ? check(provider, key) : Promise.resolve({ ok: false, detail: "No key is saved yet." });
    },
    set: (provider: KeyProvider, key: string | null) => setStoredKey(KEY_NAMES[provider], key),
    status: () => Object.fromEntries(KeyProviderSchema.options.map((p) => {
      const { configured, source } = getScopedKeyStatus(KEY_NAMES[p], o.loaderOptions);
      return [p, { configured, source, verified: verified(p) }];
    })),
  };
}
