import { useState } from "react";
import { KEY_PAGES, ProviderKey } from "./ProviderKey";
import { ToolSetup } from "./ToolSetup";
import { isStuck, modelTitle, stuckReason, words, type Employee, type KeyStatus, type ProviderFound, type TeamSettings, type WorkerCall } from "./projectTypes";

const INSTALL: Record<string, { text: string; command?: string }> = {
  opencode: { text: "Gives you free online models without a key. Run this in a terminal, then look again.", command: "npm install -g opencode-ai" },
  "claude-desktop": { text: "Gives second opinions on finished work, also with a free Claude account. Get it from claude.ai/download." },
};
const ACTION: Partial<Record<ProviderFound["state"], string>> = { needs_key: "Add key", needs_sign_in: "Sign in", problem: "Details", not_found: "Set up", not_running: "Details" };
const failureWords: Record<string, string> = { verification: "its code failed the tests", quota: "its usage limit was reached", rate_limit: "its usage limit was reached", timeout: "it took too long" };

export interface ProviderListProps {
  found: ProviderFound[]; employees: Employee[]; keys: Record<string, KeyStatus>; settings: TeamSettings;
  inTauri: boolean; call: WorkerCall; busy: boolean; /** A provider to open right away. */ openFirst: string | null; ownServer: string | null; /** The model that plans. It can plan without being on for building. */ plannerId: string;
  onSave: (e: Employee, patch: Partial<Employee>) => Promise<void>; onRemove: (e: Employee) => Promise<void>; onChanged: () => Promise<void>; onLook: () => Promise<void>;
  onUseServer: (baseUrl: string, modelId: string) => Promise<void>;
}

/** Where the team's models come from. What works comes first, what is missing comes last. */
export function ProviderList(props: ProviderListProps) {
  const [open, setOpen] = useState<string | null>(props.openFirst);
  const here = props.found.filter((p) => p.state !== "not_found");
  const missing = props.found.filter((p) => p.state === "not_found");
  const row = (p: ProviderFound) => <Provider key={p.id} p={p} open={open === p.id} onToggle={() => setOpen(open === p.id ? null : p.id)} {...props} />;
  return (
    <>
      <ul className="sources">{here.map(row)}</ul>
      {missing.length > 0 && <><h3 className="sources-more">Not on this computer</h3><ul className="sources">{missing.map(row)}</ul></>}
    </>
  );
}

function Provider({ p, open, onToggle, ...x }: ProviderListProps & { p: ProviderFound; open: boolean; onToggle: () => void }) {
  const mine = x.employees.filter((e) => e.provider === p.id);
  const models = mine.filter((e) => e.connection === "autonomous" && (e.cost !== "paid" || e.enabled));
  const on = models.filter((e) => e.enabled && (e.cost !== "paid" || x.settings.allowPaid)).length;
  const seed = mine.find((e) => e.connection === "human_assisted") ?? mine[0];
  const ready = p.state === "ready";
  const summary = !ready ? p.detail : models.length ? (models.length === 1 ? (on ? "1 model, on" : "1 model, off") : `${on === 0 ? "None" : on} of ${models.length} models on`) + (models.some((e) => e.id === x.plannerId && !e.enabled) ? ", 1 used for planning" : "") : `${p.detail}${p.id === "codex" || p.id === "claude-code" ? " Off, because it uses your paid plan." : ""}`;
  const tool = ["codex", "claude-code", "antigravity", "claude-desktop"].includes(p.id);
  return (
    <li className={open ? "is-open" : ""}>
      <button type="button" className="source-head" aria-expanded={open} onClick={onToggle}>
        <span className={`source-dot ${ready ? "is-ready" : p.state === "not_found" ? "" : "is-waiting"}`} />
        <strong>{p.name}</strong>
        <span className="source-state">{summary}</span>
        <span className="source-action">{open ? "Close" : ACTION[p.state] ?? (models.length ? "Models" : "Details")}</span>
      </button>
      {open && (
        <div className="source-body">
          {KEY_PAGES[p.id] && x.keys[p.id] && <ProviderKey provider={p.id} status={x.keys[p.id]!} inTauri={x.inTauri} call={x.call} onChanged={() => x.onLook()} />}
          {INSTALL[p.id] && p.state === "not_found" && <p>{INSTALL[p.id]!.text} {INSTALL[p.id]!.command && <code>{INSTALL[p.id]!.command}</code>}</p>}
          {p.id === "ollama" && !ready && <p>{p.detail} The Tasks page can install it and its model for you.</p>}
          {p.id === "lm-studio" && (x.ownServer
            ? <p>Relay already uses the server at <code>{x.ownServer}</code>. You can change it in Settings.</p>
            : p.models?.map((m) => <div key={m} className="run-row"><span>{modelTitle(m)}</span><button type="button" className="btn" disabled={x.busy} onClick={() => void x.onUseServer("http://localhost:1234/v1", m)}>Use this model</button></div>))}
          {tool && seed && (p.state !== "not_found" || p.id !== "claude-desktop") && <ToolSetup employee={seed} startOpen={x.openFirst === p.id} allowPaid={x.settings.allowPaid} inTauri={x.inTauri} call={x.call} onTurnOn={() => x.onSave(seed, { enabled: true })}
            joined={models.some((e) => e.enabled)} onJoined={x.onLook} waiting={!ready} />}
          {models.length > 0 && <ul className="source-models">{models.map((e) => <Model key={e.id} e={e} gone={ready && p.models !== null && !p.models.includes(e.modelId)} {...x} />)}</ul>}
        </div>
      )}
    </li>
  );
}

function Model({ e, gone, plannerId, busy, call, settings, onSave, onRemove, onChanged }: Pick<ProviderListProps, "plannerId" | "busy" | "call" | "settings" | "onSave" | "onRemove" | "onChanged"> & { e: Employee; gone: boolean }) {
  const [asking, setAsking] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [checking, setChecking] = useState(false);
  const judged = e.record.passed + e.record.failed;
  const last = e.record.recentFailures[0];
  const check = async () => {
    setAsking(false);
    setChecking(true);
    setResult(null);
    try {
      const r = await call<{ results: { passed: boolean }[]; problem?: string | null }>("employees.benchmark", { id: e.id, authorized: e.cost !== "local" });
      const passed = r.results.filter((x) => x.passed).length;
      setResult(r.problem ? { ok: false, text: `Could not be checked: it ${r.problem}.` }
        : { ok: passed === r.results.length, text: passed === r.results.length ? "Solved both exercises." : `Solved ${passed} of ${r.results.length} exercises.${passed === 0 ? " Better as a backup than as your builder." : ""}` });
      await onChanged();
    } catch (err) {
      setResult({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setChecking(false);
    }
  };
  return (
    <li>
      <label className="switch">
        <input type="checkbox" role="switch" checked={e.enabled} disabled={busy || (gone && !e.enabled)} onChange={(ev) => void onSave(e, { enabled: ev.target.checked })} />
        <span>{modelTitle(e.modelId)}</span>
      </label>
      <span className="source-model-note">
        {gone ? "No longer offered." : isStuck(e) ? stuckReason(e) : judged > 0 ? `${e.record.passed} of ${judged} pieces of work passed.${last ? ` Last problem: ${failureWords[last.kind] ?? words(last.kind)}.` : ""}` : "Not tried yet."}
        {e.id === plannerId && (e.enabled ? " Also plans." : " Plans only. Turn it on to let it build too.")}
        {e.currentTask && ` Working on ${e.currentTask}.`}
        {e.roles.length > 0 && <> Only used as {e.roles.map((r) => settings.roles.find((s) => s.id === r)?.label ?? r).join(", ")}. <button type="button" className="link-btn" disabled={busy} onClick={() => void onSave(e, { roles: [] })}>Allow any work</button></>}
      </span>
      {gone ? <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void onRemove(e)}>Remove</button>
        : asking ? <span className="run-row"><span className="hint">Sends two small tasks and uses a little of your limit.</span><button type="button" className="btn btn-primary" onClick={() => void check()}>Send</button><button type="button" className="btn btn-ghost" onClick={() => setAsking(false)}>Cancel</button></span>
        : e.enabled && <button type="button" className="btn btn-ghost" disabled={busy || checking} onClick={() => (e.cost === "local" ? void check() : setAsking(true))}>{checking ? "Checking…" : "Check its coding"}</button>}
      {result && <p className={`source-result ${result.ok ? "is-ok" : "is-bad"}`} role="status">{result.text}</p>}
    </li>
  );
}
