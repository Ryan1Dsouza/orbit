import { storedKeyValues } from "./envLoader.js";

const REDACTED = "[REDACTED]";

const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  {
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: `$1 ${REDACTED}`,
  },
  {
    pattern:
      /\b(sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g,
    replacement: REDACTED,
  },
  {
    pattern:
      /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|authorization|cookie|x-api-key)\s*[:=]\s*["']?)([^\s"',;}\]]{6,})/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern: /([?&](?:key|token|api_key|access_token|secret)=)([^&#\s]+)/gi,
    replacement: `$1${REDACTED}`,
  },
];

export function redactSecrets(
  input: string,
  extraSecrets: readonly string[] = [],
): string {
  if (!input) {
    return input;
  }
  let output = input;
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  for (const secret of [...extraSecrets, ...storedKeyValues()]) {
    if (secret && secret.length >= 12 && output.includes(secret)) {
      output = output.split(secret).join(REDACTED);
    }
  }
  return output;
}

export function collectSensitiveEnvValues(
  env: NodeJS.ProcessEnv,
): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!value || value.length < 12) {
      continue;
    }
    if (/(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|COOKIE)/i.test(key)) {
      values.push(value);
    }
  }
  return values;
}
