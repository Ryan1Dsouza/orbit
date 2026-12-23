import type { AgyStatus } from "./agySetup.js";
import { discoverAgents } from "./discovery.js";
import type { CliStatus } from "./externalCliRunner.js";
import type { FetchLike, OllamaProbeResult } from "./ollama.js";

/** What the user has, and the one thing that is still missing when it cannot be used yet. */
export interface ProviderFound {
  id: string;
  name: string;
  state: "ready" | "needs_key" | "needs_sign_in" | "not_running" | "not_found" | "problem";
  detail: string;
  /** Models it offers now. Null when it was not asked or did not say. */
  models: string[] | null;
}

export const LM_STUDIO_URL = "http://localhost:1234/v1";

async function modelList(fetchFn: FetchLike, url: string, headers: Record<string, string> = {}, timeoutMs = 6_000): Promise<string[]> {
  const res = await fetchFn(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { data?: { id?: unknown }[] };
  return (data.data ?? []).flatMap((m) => (typeof m.id === "string" ? [m.id] : []));
}

/** Groq also serves speech and safety models, which cannot write code. */
export const groqCoders = (ids: readonly string[]): string[] =>
  ids.filter((id) => /gpt-oss|qwen|kimi|deepseek|llama-(?:3\.3-70b|[4-9])/i.test(id) && !/guard|whisper|tts|speech/i.test(id)).slice(0, 8);

export interface DetectOptions {
  fetchFn: FetchLike;
  ollama: () => Promise<OllamaProbeResult>;
  opencodeModels: () => Promise<string[]>;
  cli: (provider: "codex" | "claude-code") => Promise<CliStatus>;
  agy: () => Promise<AgyStatus>;
  key: (provider: "groq" | "gemini") => string | null;
  checkKey: (provider: "groq" | "gemini") => Promise<{ ok: boolean; detail: string }>;
  geminiModels: () => Promise<readonly string[]>;
  installed?: () => { opencode: boolean; claudeDesktop: boolean };
}

const onThisComputer = () => {
  const seen = discoverAgents();
  return {
    opencode: seen.agents.some((a) => a.id === "opencode" && a.cliStatus === "detected"),
    claudeDesktop: seen.companionApps.some((a) => a.id === "claude-desktop" && a.installed),
  };
};

/** Looks at everything Relay can work with. It reads lists and sign-in states only: no prompt is sent, so nothing is used up. */
export async function detectProviders(o: DetectOptions): Promise<ProviderFound[]> {
  const here = (o.installed ?? onThisComputer)();
  const online = async (id: "groq" | "gemini", name: string, models: () => Promise<readonly string[]>): Promise<ProviderFound> => {
    if (!o.key(id)) return { id, name, state: "needs_key", detail: "Free with your own key.", models: null };
    const checked = await o.checkKey(id);
    if (!checked.ok) return { id, name, state: /refused/.test(checked.detail) ? "needs_key" : "problem", detail: checked.detail, models: null };
    return { id, name, state: "ready", detail: "Your key works.", models: [...await models().catch(() => [])] };
  };
  const cli = async (id: "codex" | "claude-code", name: string): Promise<ProviderFound> => {
    const s = await o.cli(id);
    return { id, name, models: null, ...(!s.installed ? { state: "not_found", detail: "Not installed." } : s.signedIn ? { state: "ready", detail: "Installed and signed in." } : { state: "needs_sign_in", detail: "Installed, but not signed in." }) };
  };
  const looks: [string, string, () => Promise<ProviderFound | null>][] = [
    ["ollama", "Ollama", async () => {
      const s = await o.ollama();
      const models = s.models.map((m) => m.name);
      return { id: "ollama", name: "Ollama", models: s.reachable ? models : null, ...(!s.reachable ? { state: "not_running", detail: "Not running. Start Ollama, then look again." } : models.length ? { state: "ready", detail: "Running." } : { state: "problem", detail: "Running, but it has no models yet." }) };
    }],
    ["lm-studio", "LM Studio", async () => {
      const models = (await modelList(o.fetchFn, `${LM_STUDIO_URL}/models`, {}, 1_500)).filter((m) => !/embed/i.test(m));
      return models.length ? { id: "lm-studio", name: "LM Studio", state: "ready", detail: "Its server is running.", models } : null;
    }],
    ["gemini", "Gemini", () => online("gemini", "Gemini", o.geminiModels)],
    ["groq", "Groq", () => online("groq", "Groq", async () => groqCoders(await modelList(o.fetchFn, "https://api.groq.com/openai/v1/models", { authorization: `Bearer ${o.key("groq")}` })))],
    ["opencode", "OpenCode", async () => {
      if (!here.opencode) return { id: "opencode", name: "OpenCode", state: "not_found", detail: "Not installed.", models: null };
      const models = await o.opencodeModels();
      return { id: "opencode", name: "OpenCode", models, ...(models.length ? { state: "ready", detail: "Installed. Its free models have a daily limit." } : { state: "problem", detail: "Installed, but it reported no free models." }) };
    }],
    ["antigravity", "Antigravity", async () => {
      const s = await o.agy();
      return { id: "antigravity", name: "Antigravity", models: s.signedIn ? s.models.map((m) => m.id) : null, ...(!s.installed ? { state: "not_found", detail: "Its command-line tool is not installed." } : !s.signedIn ? { state: "needs_sign_in", detail: "Installed, but not signed in." } : { state: "ready", detail: "Installed and signed in." }) };
    }],
    ["claude-code", "Claude Code", () => cli("claude-code", "Claude Code")],
    ["codex", "Codex", () => cli("codex", "Codex")],
    ["claude-desktop", "Claude Desktop", async () => ({ id: "claude-desktop", name: "Claude Desktop", models: null, ...(here.claudeDesktop ? { state: "ready", detail: "Installed. It gives second opinions on finished work." } : { state: "not_found", detail: "Not installed." }) })],
  ];
  const found = await Promise.all(looks.map(([id, name, look]) =>
    look().catch((err: unknown): ProviderFound | null =>
      // Most people do not have LM Studio, so silence there is not worth a line.
      id === "lm-studio" ? null : { id, name, state: "problem", detail: `Could not be checked. ${err instanceof Error ? err.message : String(err)}`.slice(0, 200), models: null })));
  return found.filter((f) => f !== null);
}
