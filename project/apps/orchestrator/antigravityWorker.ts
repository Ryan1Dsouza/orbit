import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AcpRunRequest, AcpRunResult } from "./acpClient.js";
import type { AgyStatus } from "./agySetup.js";
import type { ModelRequest } from "./brain.js";
import { profile, type EmployeeProfile, type ProviderHealth } from "./employees.js";
import type { RelayStore } from "./store.js";

export interface AcpDispatcher {
  dispatchTask: (store: RelayStore, req: AcpRunRequest) => Promise<AcpRunResult>;
  cancel: (runId: string) => boolean;
}

/** Marks employees that change files in their project copy themselves instead of sending them in a reply. */
export const EDITS_IN_PLACE = "edits_in_place";

let count = 0;

/**
 * Gives Antigravity one whole task, as a subagent with its own tools. It is never used as a bare model:
 * Google's terms allow the first and not the second, which is also why it cannot be the Brain.
 */
export async function runAntigravity(acp: AcpDispatcher, store: RelayStore, req: ModelRequest): Promise<{ text: string; model?: string }> {
  if (req.signal.aborted) throw new Error("Run cancelled by user.");
  const runId = `${req.workspace?.runId ?? "team"}-antigravity-${Date.now()}-${++count}`;
  // Without a project copy there is nothing to edit, for example in a review. It then gets an empty folder.
  const empty = req.workspace ? null : mkdtempSync(path.join(os.tmpdir(), "relay-agy-"));
  const stop = () => void acp.cancel(runId);
  req.signal.addEventListener("abort", stop, { once: true });
  try {
    const res = await acp.dispatchTask(store, {
      runId, taskId: req.workspace?.taskId ?? runId, projectRoot: req.workspace?.projectRoot ?? empty!,
      worktreeId: req.workspace?.worktreeId, worktreePath: req.workspace?.worktreePath ?? empty!,
      role: req.workspace ? "builder" : "reviewer", modelId: req.route.modelId, prompt: `${req.system}\n\n${req.user}`,
      title: `Antigravity: ${req.workspace?.taskId ?? "review"}`, timeoutMs: req.timeoutMs, editFiles: Boolean(req.workspace),
      onUpdate: (ev) => req.onLive?.(ev.type === "chunk" ? { kind: "text", text: ev.text } : ev.type === "file" ? { kind: "file", path: ev.path!, content: ev.text } : { kind: "action", text: ev.text }),
    });
    if (req.signal.aborted) throw new Error("Run cancelled by user.");
    if (res.status === "timed_out") throw new Error("Antigravity timed out.");
    if (res.status !== "completed") throw new Error(res.error ?? `Antigravity ended with "${res.status}".`);
    if (!res.output.trim() && !req.workspace) throw new Error("Antigravity returned empty output.");
    return { text: res.output.trim(), model: req.route.modelId };
  } finally {
    req.signal.removeEventListener("abort", stop);
    try {
      if (empty) rmSync(empty, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows may still hold the empty folder; it is only temporary.
    }
  }
}

export function antigravityHealth(s: AgyStatus, modelId: string): ProviderHealth {
  const offered = s.models.some((m) => m.id === modelId);
  return {
    installed: s.installed, authenticated: s.signedIn, cooldownUntilMs: null,
    reachable: !s.installed || s.signedIn === false ? false : s.models.length ? offered : null,
    detail: !s.installed ? "Antigravity's tool is not installed." : s.signedIn === false ? "Sign in to Antigravity first."
      : s.models.length && !offered ? "This account does not offer this model." : "Uses your Antigravity plan, which has a weekly limit.",
  };
}

/** One employee for each model family the account offers, at the "high" level where there is one. The first is preferred. */
export function antigravityEmployees(models: AgyStatus["models"]): EmployeeProfile[] {
  const families = new Map<string, AgyStatus["models"][number]>();
  for (const m of models) {
    const name = m.label.replace(/\s*\([^)]*\)$/, "");
    if (!families.has(name) || /-high$/.test(m.id)) families.set(name, m);
  }
  return [...families].map(([name, m], i) => profile({
    provider: "antigravity", modelId: m.id, label: `${name} (Antigravity)`, enabled: true,
    // The second model tests, reviews and takes over failed code, so the one that builds the page does not check its own work.
    roles: i === 0 && families.size > 1 ? ["frontend"] : ["frontend", "tester", "reviewer", "debugger"], priority: Math.min(1 + i, 99),
    contextTokens: 200_000, tools: [EDITS_IN_PLACE],
  }));
}
