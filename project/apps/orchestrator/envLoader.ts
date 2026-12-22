import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ALLOWED_ADAPTER_KEYS = [
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "CUSTOM_OPENAI_API_KEY",
] as const;
export type AllowedAdapterKey = (typeof ALLOWED_ADAPTER_KEYS)[number];

const ALLOWED_KEY_SET = new Set<string>(ALLOWED_ADAPTER_KEYS);

/** Keys the user connected in the desktop app. The host keeps them in the system credential store. */
const stored = new Map<AllowedAdapterKey, string>();
for (const name of ALLOWED_ADAPTER_KEYS) {
  // Moved out of the environment at once, so no child process inherits them.
  const value = process.env[`RELAY_STORED_${name}`]?.trim();
  delete process.env[`RELAY_STORED_${name}`];
  if (value) stored.set(name, value);
}

export function setStoredKey(name: AllowedAdapterKey, value: string | null): void {
  if (value) stored.set(name, value);
  else stored.delete(name);
}

/** For redaction only. */
export const storedKeyValues = (): string[] => [...stored.values()];

function resolveProjectDotEnvPath(): string {
  // apps/orchestrator/[dist/]envLoader.js -> project/.env
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const orchestratorDir =
    path.basename(currentDir) === "dist"
      ? path.dirname(currentDir)
      : currentDir;
  return path.resolve(orchestratorDir, "..", "..", ".env");
}

function parseSingleEnvKey(rawContent: string, targetKey: AllowedAdapterKey): string | null {
  for (const rawLine of rawContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const normalized = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIdx = normalized.indexOf("=");
    if (eqIdx === -1) {
      continue;
    }
    const key = normalized.slice(0, eqIdx).trim();
    if (key !== targetKey) {
      continue;
    }
    let val = normalized.slice(eqIdx + 1).trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1);
    }
    return val.length > 0 ? val : null;
  }
  return null;
}

export interface ScopedKeyStatus {
  keyName: AllowedAdapterKey;
  configured: boolean;
  source: "stored" | "process_env" | "project_dotenv" | "missing";
}

export interface ScopedKeyLoaderOptions {
  env?: NodeJS.ProcessEnv;
  dotEnvPath?: string;
  allowDotEnv?: boolean;
}

/**
 * Loads ONLY a single explicitly allowlisted adapter API key for backend HTTP requests.
 * Never returns or logs unrelated keys, never exposes key contents to frontend or child processes.
 */
export function loadScopedApiKey(
  keyName: AllowedAdapterKey,
  options: ScopedKeyLoaderOptions = {},
): string | null {
  if (!ALLOWED_KEY_SET.has(keyName)) {
    throw new Error(`Disallowed scoped API key request: ${String(keyName)}`);
  }
  const connected = stored.get(keyName);
  if (connected) return connected;

  const env = options.env ?? process.env;
  const fromProcess = env[keyName];
  if (typeof fromProcess === "string" && fromProcess.trim().length > 0) {
    return fromProcess.trim();
  }

  if (options.allowDotEnv === false) {
    return null;
  }

  const dotEnvPath = options.dotEnvPath ?? resolveProjectDotEnvPath();
  if (!existsSync(dotEnvPath)) {
    return null;
  }
  try {
    const content = readFileSync(dotEnvPath, "utf8");
    return parseSingleEnvKey(content, keyName);
  } catch {
    return null;
  }
}

/**
 * Checks presence of an allowlisted adapter key WITHOUT returning its value, length, or prefix.
 */
export function getScopedKeyStatus(
  keyName: AllowedAdapterKey,
  options: ScopedKeyLoaderOptions = {},
): ScopedKeyStatus {
  if (!ALLOWED_KEY_SET.has(keyName)) {
    throw new Error(`Disallowed scoped API key request: ${String(keyName)}`);
  }
  if (stored.has(keyName)) return { keyName, configured: true, source: "stored" };
  const env = options.env ?? process.env;
  const fromProcess = env[keyName];
  if (typeof fromProcess === "string" && fromProcess.trim().length > 0) {
    return { keyName, configured: true, source: "process_env" };
  }
  if (options.allowDotEnv === false) {
    return { keyName, configured: false, source: "missing" };
  }
  const dotEnvPath = options.dotEnvPath ?? resolveProjectDotEnvPath();
  if (!existsSync(dotEnvPath)) {
    return { keyName, configured: false, source: "missing" };
  }
  try {
    const found = parseSingleEnvKey(readFileSync(dotEnvPath, "utf8"), keyName);
    return found
      ? { keyName, configured: true, source: "project_dotenv" }
      : { keyName, configured: false, source: "missing" };
  } catch {
    return { keyName, configured: false, source: "missing" };
  }
}
