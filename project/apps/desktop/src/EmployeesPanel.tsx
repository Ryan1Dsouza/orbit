import { useCallback, useEffect, useState } from "react";
import { KEY_PAGES, ProviderKey } from "./ProviderKey";
import { hasSetup, ToolSetup } from "./ToolSetup";
import { errorText, words, type BrainHealth, type BrainSettings, type BrainStatus, type Employee, type KeyStatus, type TeamSettings, type WorkerCall } from "./projectTypes";

const TONE: Record<string, string> = { available: "badge-ok", working: "badge-ok", unverified: "badge-warn", rate_limited: "badge-warn", cooling_down: "badge-warn", needs_paid_approval: "badge-warn", unavailable: "badge-err" };
const STATE_LABEL: Record<string, string> = { disabled: "Off", human_assisted: "You run this" };
const COST = { local: "on this computer", free_tier: "cloud, may have limits", paid: "may cost money" };

/** Menu choice that opens Settings instead of choosing a model. */
const ADD_ENDPOINT = "add-endpoint";
/** Relay ships with these. Roles the user added can be removed again. */
const BUILT_IN = new Set(["architect", "frontend", "backend", "database", "general", "tester", "debugger", "docs", "reviewer"]);

/** Roles that write files. The reviewer is chosen separately and never writes. */
const buildRoles = (s: TeamSettings) => s.roles.map((r) => r.id).filter((r) => r !== "reviewer");

/** Who works for Relay, what has been observed about them, and which model plans. */
export function EmployeesPanel({ call, inTauri, onAddEndpoint, setUp = null }: { /** A tool to connect right away. */ setUp?: string | null; call: WorkerCall; inTauri: boolean; onAddEndpoint: () => void }) {
  const [employees, setEmployees] = useState<Employee[] | null>(null);
  const [settings, setSettings] = useState<TeamSettings | null>(null);
  const [brain, setBrain] = useState<BrainSettings | null>(null);
  const [routes, setRoutes] = useState<{ order: string[]; status: BrainStatus | null }>({ order: [], status: null });
  const [keys, setKeys] = useState<Record<string, KeyStatus>>({});
  const [newRole, setNewRole] = useState({ label: "", brief: "" });
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [team, b, k] = await Promise.all([
      call<{ employees: Employee[]; settings: TeamSettings }>("employees.list"),
      call<{ settings: BrainSettings; routes: string[]; status: BrainStatus }>("brain.get"),
      call<Record<string, KeyStatus>>("keys.status"),
    ]);
    const rank = (e: Employee) => (e.connection === "human_assisted" ? 2 : e.enabled ? 0 : 1);
    setEmployees([...team.employees].sort((a, b) => rank(a) - rank(b) || a.priority - b.priority || a.label.localeCompare(b.label)));
    setSettings(team.settings);
    setKeys(k);
    setBrain(b.settings);
    setRoutes({ order: b.routes, status: b.status });
  }, [call]);

  const act = useCallback(async (name: string, work: () => Promise<string | void>) => {
    setBusy(name);
    setError(null);
    setNote(null);
    try {
      const msg = await work();
      if (msg) setNote(msg);
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }, [load]);
  useEffect(() => void act("load", async () => { }), [act]);

  const save = (e: Employee, patch: Partial<Employee>) =>
    act(e.id, async () => {
      const { id, label, provider, modelId, connection, enabled, roles, pinnedRoles, priority, cost, contextTokens, tools } = { ...e, ...patch };
      await call("employees.save", { employee: { id, label, provider, modelId, connection, enabled, roles, pinnedRoles, priority, cost, contextTokens, tools } });
    });
  const saveSettings = (patch: Partial<TeamSettings>) => act("settings", async () => void (await call("employees.settings", patch)));
  const saveBrain = (next: BrainSettings) => act("brain", async () => void (await call("brain.save", { ...next })));

  if (!employees || !settings || !brain) return <div className="section">{error ? <div className="notice notice-err">{error}</div> : <p className="hint">Checking who is available…</p>}</div>;
  const callable = employees.filter((e) => e.connection === "autonomous" && e.provider !== "codex" && e.provider !== "claude-code");

  const ready = employees.filter((e) => e.connection === "autonomous" && e.enabled);
  const pinnedTo = (roles: string[]) => ready.find((e) => roles.length > 0 && roles.every((r) => e.pinnedRoles.includes(r)));
  /** Gives these roles to one employee, or back to Relay when id is empty. */
  const assign = (roles: string[], id: string) => act("crew", async () => {
    for (const e of employees.filter((x) => x.connection === "autonomous")) {
      const others = e.pinnedRoles.filter((r) => !roles.includes(r));
      const next = e.id === id ? [...others, ...roles] : others;
      if (next.length === e.pinnedRoles.length && next.every((r) => e.pinnedRoles.includes(r))) continue;
      const { label, provider, modelId, connection, enabled, priority, cost, contextTokens, tools } = e;
      await call("employees.save", { employee: { id: e.id, label, provider, modelId, connection, enabled, roles: e.id === id && e.roles.length ? [...new Set([...e.roles, ...roles])] : e.roles, pinnedRoles: next, priority, cost, contextTokens, tools } });
    }
  });
  const addRole = () => act("roles", async () => {
    const id = newRole.label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "").slice(0, 28);
    if (id.length < 2) throw new Error("Give the role a name with at least two letters.");
    if (settings.roles.some((r) => r.id === id)) throw new Error("A role with that name already exists.");
    await call("employees.settings", { roles: [...settings.roles, { id, label: newRole.label.trim(), brief: newRole.brief.trim() }] });
    setNewRole({ label: "", brief: "" });
  });
  /** Unpins the role first, so no model stays reserved for a role that is gone. */
  const removeRole = async (id: string) => {
    await assign([id], "");
    await act("roles", async () => void (await call("employees.settings", { roles: settings.roles.filter((r) => r.id !== id) })));
  };
  const statusLine = (e?: Employee) => e
    ? <span className={`crew-state ${e.state === "available" || e.state === "working" ? "is-ok" : ""}`}><span className="sentence">{words(e.state)}</span>, {COST[e.cost]}</span>
    : <span className="crew-state is-ok">{ready.length === 1 ? `${ready[0]!.label} is the only model turned on` : `Picks from ${ready.length} models by past results`}</span>;
  const brainId = brain.routes[0] ? `${brain.routes[0].provider}/${brain.routes[0].modelId}` : "";
  const own = brain.customEndpoint;
  const builder = pinnedTo(buildRoles(settings));
  const mixed = !builder && buildRoles(settings).some((r) => pinnedTo([r]));
  const reviewer = pinnedTo(["reviewer"]);

  return (
    <section className="section" aria-label="AI team">
      {error && <div className="notice notice-err" role="alert">{error}</div>}
      {note && <div className="notice" role="status">{note}</div>}
      <div className="crew-pick">
        <div>
          <label htmlFor="crew-plans">Plans</label>
          <p>Splits your goal into tasks</p>
          <select id="crew-plans" className="select" disabled={busy !== null} value={brainId} onChange={(ev) => {
            if (ev.target.value === ADD_ENDPOINT) return onAddEndpoint();
            if (own && ev.target.value === `custom-openai/${own.modelId}`) return void saveBrain({ ...brain, routes: [{ provider: "custom-openai", modelId: own.modelId }] });
            const e = callable.find((x) => x.id === ev.target.value);
            if (e) void saveBrain({ ...brain, routes: [{ provider: e.provider, modelId: e.modelId }] });
          }}>
            {own && <option value={`custom-openai/${own.modelId}`}>{`${own.modelId} (your server)`}</option>}
            {callable.filter((e) => e.provider !== "custom-openai" && (e.enabled || e.id === brainId)).map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
            {!own && <option value={ADD_ENDPOINT}>Qwen3 32B (add its address first)</option>}
          </select>
          {brain.routes[0]?.provider === "custom-openai" ? <span className="crew-state">Your endpoint, local Qwen is the backup</span> : statusLine(employees.find((e) => e.id === brainId))}
        </div>
        <div>
          <label htmlFor="crew-builds">Builds</label>
          <p>Writes the code and tests</p>
          <select id="crew-builds" className="select" disabled={busy !== null} value={builder?.id ?? ""} onChange={(ev) => void assign(buildRoles(settings), ev.target.value)}>
            <option value="">{mixed ? "Different per role" : "Best available"}</option>{ready.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
          </select>
          {statusLine(builder)}
        </div>
        <div>
          <label htmlFor="crew-reviews">Reviews</label>
          <p>Reads the finished work, never edits it</p>
          <select id="crew-reviews" className="select" disabled={busy !== null} value={reviewer?.id ?? ""} onChange={(ev) => void assign(["reviewer"], ev.target.value)}>
            <option value="">Best available</option>{ready.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
          </select>
          {statusLine(reviewer)}
        </div>
      </div>
      <div className="crew-foot">
        <button type="button" className="btn" disabled={busy !== null || !brain.routes[0]} onClick={() => void act("test", async () => {
          const r = await call<{ reachable: boolean; answers: boolean; structuredOutput: boolean; latencyMs: number; detail: string }>("brain.test", { ...brain.routes[0]! });
          return r.structuredOutput ? `It answered correctly in ${(r.latencyMs / 1000).toFixed(1)} s.` : `${r.answers ? "It answers, but not in the required format." : r.reachable ? "It is reachable but did not answer." : "It could not be reached."} ${r.detail}`;
        })}>{busy === "test" ? "Testing…" : "Test the planner"}</button>
        <button type="button" className="btn btn-ghost" disabled={busy !== null} onClick={() => void act("health", async () => {
          const { routes: seen } = await call<{ routes: BrainHealth[] }>("brain.health");
          return seen.map((r) => `${r.id}: ${words(r.state)}. ${r.detail}`).join(" ");
        })}>{busy === "health" ? "Checking…" : "Check servers"}</button>
        <span className="hint">Relay runs the tests itself, and nothing is merged until you approve it.</span>
      </div>

      <details className="fold" open>
        <summary>Roles <span>{settings.roles.length} roles. The planner uses the ones a goal needs.</span></summary>
        <ul className="role-grid">
          {settings.roles.map((r) => (
            <li key={r.id}>
              <label htmlFor={`role-${r.id}`}>{r.label}</label>
              <p><span className="sentence">{r.brief}</span></p>
              <div className="role-pick">
                <select id={`role-${r.id}`} className="select" disabled={busy !== null} value={pinnedTo([r.id])?.id ?? ""} onChange={(ev) => void assign([r.id], ev.target.value)}>
                  <option value="">Best available</option>{ready.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
                </select>
                {!BUILT_IN.has(r.id) && <button type="button" className="btn btn-ghost" disabled={busy !== null} onClick={() => void removeRole(r.id)}>Remove</button>}
              </div>
            </li>
          ))}
        </ul>
        <form className="run-row" onSubmit={(ev) => { ev.preventDefault(); void addRole(); }}>
          <label>New role<input className="input" maxLength={60} placeholder="Accessibility Specialist" value={newRole.label} onChange={(e) => setNewRole({ ...newRole, label: e.target.value })} /></label>
          <label className="grow">What it does<input className="input" maxLength={200} placeholder="keyboard support, contrast and screen readers" value={newRole.brief} onChange={(e) => setNewRole({ ...newRole, brief: e.target.value })} /></label>
          <button type="submit" className="btn" disabled={busy !== null || !newRole.label.trim() || !newRole.brief.trim() || settings.roles.length >= 20}>Add role</button>
        </form>
      </details>

      <details className="fold" open={Boolean(setUp) || undefined}>
        <summary>Models <span>{ready.length} on, {employees.length - ready.length} off</span></summary>
      <div className="section-head">
        <p className="hint">Connect a cloud model with your own API key, then turn it on to let it join the team. Cloud models may have limits or cost money.</p>
        <button type="button" className="btn" disabled={busy !== null} onClick={() => void act("discover", async () => {
          const r = await call<{ added: Employee[]; notes: string[] }>("employees.discover");
          return `${r.added.length ? `Added ${r.added.map((a) => a.modelId).join(", ")}, turned off and unproven.` : "No new models found."} ${r.notes.join(" ")}`;
        })}>{busy === "discover" ? "Looking…" : "Find models"}</button>
      </div>

      <div className="run-row">
        <label>Employees working at once <input className="input run-num" type="number" min={1} max={4} value={settings.maxWorkers} onChange={(e) => void saveSettings({ maxWorkers: Number(e.target.value) })} /></label>
        <label>Replacements per task <input className="input run-num" type="number" min={0} max={4} value={settings.maxReplacements} onChange={(e) => void saveSettings({ maxReplacements: Number(e.target.value) })} /></label>
        <label><input type="checkbox" checked={settings.allowPaid} onChange={(e) => void saveSettings({ allowPaid: e.target.checked })} /> Allow employees that may cost money</label>
      </div>

      <ul className="run-tasks">
        {employees.map((e) => (
          <li key={e.id}>
            <div className="run-row">
              <label><input type="checkbox" checked={e.enabled} disabled={busy !== null || e.connection === "human_assisted"} onChange={(ev) => void save(e, { enabled: ev.target.checked })} /> <strong>{e.label}</strong></label>
              <span className={`badge ${TONE[e.state] ?? ""}`}>{e.state === "available" && keys[e.provider]?.verified ? "Connected" : e.state === "unavailable" && KEY_PAGES[e.provider] && !keys[e.provider]?.configured ? "Not connected" : STATE_LABEL[e.state] ?? words(e.state)}</span>
              <span className="hint">{e.modelId}, {COST[e.cost]}</span>
            </div>
            <div className="hint">
              {e.record.passed + e.record.failed === 0 ? "No results yet, so its ability is unknown." : `${e.record.passed} passed, ${e.record.failed} failed Relay's checks.`}
              {e.record.averageLatencyMs !== null && ` About ${Math.round(e.record.averageLatencyMs / 1000)} s per accepted task.`}
              {e.record.recentFailures[0] && ` Last failure: ${words(e.record.recentFailures[0].kind)}.`}
              {e.currentTask && ` Working on ${e.currentTask}.`} {e.state !== "disabled" && e.detail}
            </div>
            {KEY_PAGES[e.provider] && keys[e.provider] && (
              <ProviderKey provider={e.provider} status={keys[e.provider]!} inTauri={inTauri} call={call} onChanged={async (connected) => {
                if (connected && !e.enabled) await save(e, { enabled: true });
                else await load();
              }} />
            )}
            {hasSetup(e) && <ToolSetup employee={e} startOpen={setUp === e.provider} allowPaid={settings.allowPaid} inTauri={inTauri} call={call} onTurnOn={() => save(e, { enabled: true })} joined={employees.some((x) => x.provider === "antigravity" && x.connection === "autonomous" && x.enabled)} onJoined={async () => { await load(); }} />}
            {e.connection === "autonomous" && (
              <details>
                <summary>Roles and options</summary>
                <div className="run-row">
                  <label>Only this role
                    <select className="select" value={e.roles[0] ?? ""} onChange={(ev) => void save(e, { roles: ev.target.value ? [ev.target.value] : [] })}>
                      <option value="">Any role</option>{settings.roles.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
                    </select></label>
                  <label>Pinned to
                    <select className="select" value={e.pinnedRoles[0] ?? ""} onChange={(ev) => void save(e, { pinnedRoles: ev.target.value ? [ev.target.value] : [] })}>
                      <option value="">Nothing</option>{settings.roles.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
                    </select></label>
                  <label>Priority <input className="input run-num" type="number" min={1} max={99} value={e.priority} onChange={(ev) => void save(e, { priority: Number(ev.target.value) || 1 })} /></label>
                  <button type="button" className="btn" disabled={busy !== null || !e.enabled} onClick={() => {
                    if (e.cost !== "local" && !window.confirm(`${e.label} runs outside this computer. This sends two small coding exercises to it and may use quota or money. Continue?`)) return;
                    void act(e.id, async () => {
                      const r = await call<{ results: { passed: boolean }[] }>("employees.benchmark", { id: e.id, authorized: e.cost !== "local" });
                      return `${e.label} passed ${r.results.filter((x) => x.passed).length} of ${r.results.length} exercises.`;
                    });
                  }}>{busy === e.id ? "Working…" : "Test with two small exercises"}</button>
                  <button type="button" className="btn btn-ghost" disabled={busy !== null} onClick={() => void act(e.id, async () => void (await call("employees.remove", { id: e.id })))}>Remove</button>
                </div>
              </details>
            )}
          </li>
        ))}
      </ul>
      </details>

      <details className="fold">
        <summary>Planner history <span>which model answered, and how fast</span></summary>
      <p className="hint">Tried in this order: {routes.order.join(", then ")}. {routes.status?.active ? `Last answer came from ${routes.status.active}${routes.status.activeModel ? ` (the server calls it ${routes.status.activeModel})` : ""}.` : "None has answered since Relay started."}</p>
      {routes.status?.routes.filter((r) => r.answers || r.failures).map((r) => (
        <p key={r.id} className="hint">{r.id}: {r.answers} answers{r.averageLatencyMs !== null && `, ${(r.averageLatencyMs / 1000).toFixed(1)} s on average`}, {r.failures} failures{r.coolingDown && ", resting before the next try"}.{r.lastError && ` Last problem: ${r.lastError}`}</p>
      ))}
      <button type="button" className="btn" onClick={onAddEndpoint}>{own ? "Change the 32B server" : "Connect a bigger planner"}</button>
      </details>
    </section>
  );
}
