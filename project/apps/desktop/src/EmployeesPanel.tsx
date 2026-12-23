import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ProviderList } from "./ProviderList";
import { SetupAdvice } from "./SetupAdvice";
import type { Suggestion } from "../../orchestrator/recommend";
import { errorText, isStuck, modelTitle, standInsFor, stuckReason, type BrainSettings, type BrainStatus, type Employee, type KeyStatus, type ProviderFound, type TeamSettings, type WorkerCall } from "./projectTypes";

const WHERE = { local: "Runs on this computer", free_tier: "Online, free within limits", paid: "Uses your paid plan" };
const NAMES: Record<string, string> = { ollama: "On this computer", gemini: "Gemini", groq: "Groq", opencode: "OpenCode", antigravity: "Antigravity", "claude-code": "Claude Code", codex: "Codex", "custom-openai": "Your server" };
/** Menu choice that opens Settings instead of choosing a model. */
const ADD_ENDPOINT = "add-endpoint";
/** Relay ships with these. Roles the user added can be removed again. */
const BUILT_IN = new Set(["architect", "frontend", "backend", "database", "general", "tester", "debugger", "docs", "reviewer"]);
/** Testing these would use a paid plan or a small quota, so that only happens when asked for one model. */
const PLAN_BASED = new Set(["codex", "claude-code", "antigravity"]);
const buildRoles = (s: TeamSettings) => s.roles.map((r) => r.id).filter((r) => r !== "reviewer");
const profile = ({ id, label, provider, modelId, connection, enabled, roles, pinnedRoles, priority, cost, contextTokens, tools }: Employee) =>
  ({ id, label, provider, modelId, connection, enabled, roles, pinnedRoles, priority, cost, contextTokens, tools });

/** What the last look found. Kept while Relay is open, so coming back to this page is instant. */
let lastLook: { at: number; providers: ProviderFound[] } | null = null;
const LOOK_AGAIN_MS = 10 * 60_000;

type Tested = { state: "testing" | "ok" | "bad"; text: string };
interface Status { tone: "ok" | "bad" | "off"; text: string; canLetGo?: boolean; /** Who takes over when the chosen model cannot work. */ backup?: string }

/** Who plans, builds and reviews, and where their models come from. */
export function EmployeesPanel({ call, inTauri, onAddEndpoint, setUp = null, children }: {
  /** A tool to connect right away. */ setUp?: string | null; call: WorkerCall; inTauri: boolean; onAddEndpoint: () => void; /** Shown under "More options". */ children?: ReactNode;
}) {
  const [employees, setEmployees] = useState<Employee[] | null>(null);
  const [settings, setSettings] = useState<TeamSettings | null>(null);
  const [brain, setBrain] = useState<BrainSettings | null>(null);
  const [routes, setRoutes] = useState<{ order: string[]; status: BrainStatus | null }>({ order: [], status: null });
  const [keys, setKeys] = useState<Record<string, KeyStatus>>({});
  const [found, setFound] = useState<ProviderFound[] | null>(lastLook?.providers ?? null);
  const [looking, setLooking] = useState(false);
  const [newRole, setNewRole] = useState({ label: "", brief: "" });
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [advising, setAdvising] = useState(false);
  const [tested, setTested] = useState<Record<string, Tested>>({});

  const load = useCallback(async () => {
    const [team, b, k] = await Promise.all([
      call<{ employees: Employee[]; settings: TeamSettings }>("employees.list"),
      call<{ settings: BrainSettings; routes: string[]; status: BrainStatus }>("brain.get"),
      call<Record<string, KeyStatus>>("keys.status"),
    ]);
    setEmployees(team.employees);
    setSettings(team.settings);
    setKeys(k);
    setBrain(b.settings);
    setRoutes({ order: b.routes, status: b.status });
  }, [call]);

  const act = useCallback(async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await work();
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }, [load]);

  const look = useCallback(async () => {
    setLooking(true);
    try {
      const r = await call<{ added: Employee[]; notes: string[]; providers: ProviderFound[] }>("employees.discover");
      lastLook = { at: Date.now(), providers: r.providers };
      setFound(r.providers);
      const news = [r.added.length ? `Found ${r.added.length === 1 ? "1 new model" : `${r.added.length} new models`}. A model joins the team when you choose it.` : "", ...r.notes].filter(Boolean).join(" ");
      if (news) setNote(news);
      await load();
    } catch (err) {
      setError(`Relay could not look for models. ${errorText(err)}`);
    } finally {
      setLooking(false);
    }
  }, [call, load]);

  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void act(async () => { });
    if (!lastLook || Date.now() - lastLook.at > LOOK_AGAIN_MS) void look();
  }, [act, look]);

  if (!employees || !settings || !brain) return <div className="section">{error ? <div className="notice notice-err" role="alert">{error}</div> : <p className="hint">Checking your team…</p>}</div>;

  const provider = (id: string) => found?.find((p) => p.id === id);
  const gone = (e: Employee) => { const p = provider(e.provider); return p?.state === "ready" && p.models !== null && !p.models.includes(e.modelId); };
  /** Models that can be chosen now. A free one that is off turns on when it is chosen. */
  const choices = employees.filter((e) => e.connection === "autonomous" && !gone(e) && (e.cost === "paid" ? e.enabled && settings.allowPaid : e.enabled || provider(e.provider)?.state === "ready"));
  const on = employees.filter((e) => e.connection === "autonomous" && e.enabled && (e.cost !== "paid" || settings.allowPaid));
  const pinnedTo = (roles: string[]) => employees.find((e) => e.enabled && roles.length > 0 && roles.every((r) => e.pinnedRoles.includes(r)));

  const save = (e: Employee, patch: Partial<Employee>) => act(() => call("employees.save", { employee: profile({ ...e, ...patch }) }));
  const saveSettings = (patch: Partial<TeamSettings>) => act(() => call("employees.settings", patch));
  /** Gives these roles to one model, or back to Relay when id is empty. */
  const assign = (roles: string[], id: string) => act(async () => {
    setTested({});
    for (const e of employees.filter((x) => x.connection === "autonomous")) {
      const others = e.pinnedRoles.filter((r) => !roles.includes(r));
      const pinnedRoles = e.id === id ? [...others, ...roles] : others;
      const enabled = e.enabled || e.id === id;
      if (enabled === e.enabled && pinnedRoles.length === e.pinnedRoles.length && pinnedRoles.every((r) => e.pinnedRoles.includes(r))) continue;
      await call("employees.save", { employee: profile({ ...e, enabled, pinnedRoles, roles: e.id === id && e.roles.length ? [...new Set([...e.roles, ...roles])] : e.roles }) });
    }
  });
  /** Saves a suggested setup in one go. Models that got no job stay on or off as they were. */
  const useSetup = async (s: Suggestion): Promise<boolean> => {
    let saved = false;
    await act(async () => {
      setTested({});
      const jobs = (id: string) => [...(s.builder?.id === id ? buildRoles(settings) : []), ...(s.reviewer?.id === id ? ["reviewer"] : [])];
      const freed = [...(s.builder ? buildRoles(settings) : []), "reviewer"];
      // The chosen models first, so that no job is without one if saving stops halfway.
      const chosen = (e: Employee) => [s.builder, s.reviewer, s.backup].some((m) => m?.id === e.id);
      for (const e of employees.filter((x) => x.connection === "autonomous").sort((a, b) => Number(chosen(b)) - Number(chosen(a)))) {
        const pinnedRoles = [...e.pinnedRoles.filter((r) => !freed.includes(r)), ...jobs(e.id)];
        const enabled = e.enabled || chosen(e);
        if (enabled === e.enabled && [...pinnedRoles].sort().join() === [...e.pinnedRoles].sort().join()) continue;
        // A model kept for certain work could not take over any other.
        await call("employees.save", { employee: profile({ ...e, enabled, pinnedRoles, roles: chosen(e) ? [] : e.roles }) });
      }
      if (s.planner) await call("brain.save", { ...brain, routes: [{ provider: s.planner.provider, modelId: s.planner.modelId }] });
      saved = true;
    });
    if (saved) setNote("The suggested setup is in use. You can still change each model above.");
    return saved;
  };
  const choosePlanner = (value: string) => {
    if (value === ADD_ENDPOINT) return onAddEndpoint();
    const cut = value.indexOf("/");
    setTested({});
    void act(() => call("brain.save", { ...brain, routes: [{ provider: value.slice(0, cut), modelId: value.slice(cut + 1) }] }));
  };

  const own = brain.customEndpoint;
  const plannerRoute = brain.routes[0] ?? { provider: "ollama", modelId: "qwen3.5:4b" };
  const plannerId = `${plannerRoute.provider}/${plannerRoute.modelId}`;
  const planner = employees.find((e) => e.id === plannerId);
  const builder = pinnedTo(buildRoles(settings));
  const reviewer = pinnedTo(["reviewer"]);
  const mixed = !builder && buildRoles(settings).some((r) => pinnedTo([r]));

  const statusOf = (e: Employee | undefined, roles: string[]): Status => {
    if (!e) {
      const able = on.filter((m) => !isStuck(m) && !gone(m));
      if (on.length === 0) return { tone: "bad", text: "No model is on. Choose one here." };
      if (able.length === 0) return { tone: "bad", text: "None of the models that are on can work now. Choose another one." };
      return { tone: "ok", text: able.length === 1 ? `${modelTitle(able[0]!.modelId)}, the only one ${on.length > 1 ? "that can work now" : "that is on"}` : `The best of ${able.length} models that can work now` };
    }
    if (gone(e)) return { tone: "bad", text: `${NAMES[e.provider] ?? e.provider} no longer offers this model.`, canLetGo: true };
    const backups = settings.backup ? standInsFor(e, on.filter((m) => !gone(m)), roles) : [];
    const backup = backups.length ? `Until then ${backups.length === 1 ? modelTitle(backups[0]!.modelId) : "another model"} takes over.` : undefined;
    if (isStuck(e) && backup) return { tone: "ok", text: `${stuckReason(e)} ${backup}`, backup };
    if (isStuck(e) || e.state === "needs_paid_approval") return { tone: "bad", text: `This step would stop. ${stuckReason(e)}`, canLetGo: true };
    return { tone: "ok", text: WHERE[e.cost], backup };
  };
  /** One specialist whose model cannot work stops the project just like a missing builder. */
  const mixedStatus = (): Status => {
    const stuck = settings.roles.filter((r) => { const m = r.id === "reviewer" ? undefined : pinnedTo([r.id]); return m && statusOf(m, [r.id]).tone === "bad"; });
    if (stuck.length) return { tone: "bad", text: `${stuck.map((r) => r.label).join(", ")} would stop: ${stuckReason(pinnedTo([stuck[0]!.id])!)}`, canLetGo: true };
    return { tone: "ok", text: `${special} of ${buildRoles(settings).length} specialists have their own model` };
  };
  const plannerStatus = (): Status => {
    if (plannerRoute.provider === "custom-openai") return { tone: "ok", text: "Your server. The local model is the backup." };
    const p = provider(plannerRoute.provider);
    if (p && p.state !== "ready") return { tone: "bad", text: `${p.name}: ${p.detail} Until then a backup plans.` };
    return { tone: "ok", text: planner ? WHERE[planner.cost] : "" };
  };

  /** One tiny question to every model the team would use now. */
  const testTeam = async () => {
    const legs: Record<string, { provider: string; modelId: string }[]> = { plans: [plannerRoute], builds: builder ? [builder] : on, reviews: reviewer ? [reviewer] : on };
    setTested({ plans: { state: "testing", text: "" }, builds: { state: "testing", text: "" }, reviews: { state: "testing", text: "" } });
    const answers = new Map<string, Promise<string | null>>();
    const ask = (m: { provider: string; modelId: string }) => {
      const id = `${m.provider}/${m.modelId}`;
      if (!answers.has(id)) answers.set(id, call<{ structuredOutput: boolean; problem: string | null }>("brain.test", { provider: m.provider, modelId: m.modelId, timeoutSeconds: 30 })
        .then((r) => (r.structuredOutput ? null : `${modelTitle(m.modelId)} ${r.problem ?? "did not answer"}`), (err: unknown) => `${modelTitle(m.modelId)}: ${errorText(err)}`));
      return answers.get(id)!;
    };
    await Promise.all(Object.entries(legs).map(async ([leg, models]) => {
      const free = models.filter((m) => !PLAN_BASED.has(m.provider));
      const problems = (await Promise.all(free.map(ask))).filter((x) => x !== null);
      const skipped = models.length - free.length;
      const text = free.length === 0 ? "Not tested, because a test would use your plan."
        : problems.length === 0 ? `${free.length === 1 ? "It answered." : `All ${free.length} answered.`}${skipped ? ` ${skipped} not tested, because a test would use your plan.` : ""}`
        : `${free.length > 1 ? `${free.length - problems.length} of ${free.length} answered. ` : ""}${problems.join(". ")}.`;
      // Several models share this step, so it works while one of them does.
      setTested((t) => ({ ...t, [leg]: { state: problems.length === free.length && free.length > 0 ? "bad" : "ok", text } }));
    }));
    await load();
  };

  const addRole = () => act(async () => {
    const id = newRole.label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "").slice(0, 28);
    if (id.length < 2) throw new Error("Give the specialist a name with at least two letters.");
    if (settings.roles.some((r) => r.id === id)) throw new Error("A specialist with that name already exists.");
    await call("employees.settings", { roles: [...settings.roles, { id, label: newRole.label.trim(), brief: newRole.brief.trim() }] });
    setNewRole({ label: "", brief: "" });
  });
  /** Frees the model first, so none stays reserved for a specialist that is gone. */
  const removeRole = async (id: string) => {
    await assign([id], "");
    await act(() => call("employees.settings", { roles: settings.roles.filter((r) => r.id !== id) }));
  };

  const options = (list: Employee[], keep?: Employee) => {
    const all = keep && !list.includes(keep) ? [keep, ...list] : list;
    return [...new Set(all.map((e) => e.provider))].sort((a, b) => Object.keys(NAMES).indexOf(a) - Object.keys(NAMES).indexOf(b)).map((p) => (
      <optgroup key={p} label={NAMES[p] ?? p}>{all.filter((e) => e.provider === p).map((e) => <option key={e.id} value={e.id}>{modelTitle(e.modelId)}</option>)}</optgroup>
    ));
  };
  const leg = (id: string, name: string, does: string, status: Status, select: ReactNode, letGo?: () => void) => {
    const t = tested[id];
    const tone = t?.state === "testing" ? "testing" : t?.state === "bad" && !status.backup ? "bad" : status.tone;
    return (
      <li className={`is-${tone}`}>
        <label htmlFor={`leg-${id}`}>{name}</label>
        <p>{does}</p>
        {select}
        <div className="lineup-status" role="status">
          <span>{t?.state === "testing" ? "Asking…" : t?.text ? `${t.text}${t.state === "bad" && status.backup ? ` ${status.backup}` : ""}` : status.text}</span>
          {status.canLetGo && letGo && <button type="button" className="link-btn" disabled={busy} onClick={letGo}>Let Relay choose</button>}
        </div>
      </li>
    );
  };
  const testing = Object.values(tested).some((t) => t.state === "testing");
  const special = settings.roles.filter((r) => r.id !== "reviewer" && pinnedTo([r.id]) && !builder).length;
  const builders = choices.filter((e) => e.provider !== "custom-openai" || own);

  return (
    <section aria-label="Your team" className="team">
      {error && <div className="notice notice-err" role="alert">{error}</div>}
      <ol className="lineup">
        {leg("plans", "Plans", "The brain. Turns your goal into steps", plannerStatus(),
          <select id="leg-plans" className="select" disabled={busy} value={plannerId} onChange={(ev) => choosePlanner(ev.target.value)}>
            {own && <option value={`custom-openai/${own.modelId}`}>{modelTitle(own.modelId)} (your server)</option>}
            {!planner && plannerRoute.provider !== "custom-openai" && <option value={plannerId}>{modelTitle(plannerRoute.modelId)}</option>}
            {options(choices.filter((e) => e.provider !== "custom-openai" && e.provider !== "codex" && e.provider !== "claude-code"), planner?.provider === "custom-openai" ? undefined : planner)}
            {own && <option value={ADD_ENDPOINT}>Change your server…</option>}
          </select>)}
        {leg("builds", "Builds", "Writes the code and its tests", mixed ? mixedStatus() : statusOf(builder, buildRoles(settings)),
          <select id="leg-builds" className="select" disabled={busy} value={builder?.id ?? ""} onChange={(ev) => void assign(buildRoles(settings), ev.target.value)}>
            <option value="">{mixed ? "Different per specialist" : "Relay chooses"}</option>{options(builders, builder)}
          </select>, () => void assign(buildRoles(settings), ""))}
        {leg("reviews", "Reviews", "Reads the result, never edits it", statusOf(reviewer, ["reviewer"]),
          <select id="leg-reviews" className="select" disabled={busy} value={reviewer?.id ?? ""} onChange={(ev) => void assign(["reviewer"], ev.target.value)}>
            <option value="">Relay chooses</option>{options(builders, reviewer)}
          </select>, () => void assign(["reviewer"], ""))}
      </ol>
      <div className="lineup-foot">
        <button type="button" className="btn" disabled={busy || testing} onClick={() => void testTeam()}>{testing ? "Testing…" : "Test my team"}</button>
        {!advising && <button type="button" className="btn" disabled={busy || testing || looking || !found} onClick={() => setAdvising(true)}>Suggest a setup</button>}
        <span className="hint">A test asks each model one short question.</span>
      </div>
      {advising && <SetupAdvice names={{ ...NAMES, gemini: "Google (Gemini)" }} call={call} onAccept={useSetup} onClose={() => { setAdvising(false); void load(); }}
        models={choices.filter((e) => e.cost !== "paid" && !PLAN_BASED.has(e.provider) && e.provider !== "custom-openai" && provider(e.provider)?.state === "ready")} />}

      <div className="team-part">
        <div className="section-head">
          <h2 className="section-title">Where your models come from</h2>
          <button type="button" className="btn btn-ghost" disabled={looking} onClick={() => void look()}>{looking ? "Looking…" : "Look again"}</button>
        </div>
        {note && <p className="hint" role="status">{note}</p>}
        {found
          ? <ProviderList key={setUp ?? ""} found={found} employees={employees} keys={keys} settings={settings} inTauri={inTauri} call={call} busy={busy} openFirst={setUp} ownServer={own?.baseUrl ?? null} plannerId={plannerId}
            onSave={save} onRemove={(e) => act(() => call("employees.remove", { id: e.id }))} onChanged={load} onLook={look}
            onUseServer={(baseUrl, modelId) => act(async () => { await call("brain.save", { ...brain, customEndpoint: { baseUrl, modelId } }); await look(); })} />
          : <p className="hint" role="status">{looking ? "Looking for models on this computer and for your keys. No prompt is sent." : "Press Look again to find your models."}</p>}
      </div>

      <details className="fold">
        <summary>Specialists <span>{special ? `${special} with their own model` : "all follow Builds"}</span></summary>
        <p className="hint">The planner gives each step to a specialist. Choose a model here only when one kind of work should differ from Builds.</p>
        <ul className="specialists">
          {settings.roles.filter((r) => r.id !== "reviewer").map((r) => (
            <li key={r.id}>
              <label htmlFor={`role-${r.id}`}>{r.label}<small>{r.brief}</small></label>
              <select id={`role-${r.id}`} className="select" disabled={busy} value={pinnedTo([r.id])?.id ?? ""} onChange={(ev) => void assign([r.id], ev.target.value)}>
                <option value="">Relay chooses</option>{options(builders, pinnedTo([r.id]))}
              </select>
              {!BUILT_IN.has(r.id) && <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void removeRole(r.id)}>Remove</button>}
            </li>
          ))}
        </ul>
        <form className="run-row" onSubmit={(ev) => { ev.preventDefault(); void addRole(); }}>
          <label>New specialist<input className="input" maxLength={60} placeholder="Accessibility Specialist" value={newRole.label} onChange={(e) => setNewRole({ ...newRole, label: e.target.value })} /></label>
          <label className="grow">What it does<input className="input" maxLength={200} placeholder="Keyboard support, contrast and screen readers" value={newRole.brief} onChange={(e) => setNewRole({ ...newRole, brief: e.target.value })} /></label>
          <button type="submit" className="btn" disabled={busy || !newRole.label.trim() || !newRole.brief.trim() || settings.roles.length >= 20}>Add</button>
        </form>
      </details>

      <details className="fold">
        <summary>More options <span>limits, quick changes and planner history</span></summary>
        <div className="team-options">
          <label>How many steps to build at once<small>With 2, two models work side by side on parts that do not depend on each other. Higher is faster, but reaches free limits sooner</small><select className="select" disabled={busy} value={settings.maxWorkers} onChange={(e) => void saveSettings({ maxWorkers: Number(e.target.value) })}>{[1, 2, 3, 4].map((n) => <option key={n}>{n}</option>)}</select></label>
          <label>Other models to try when one fails<select className="select" disabled={busy} value={settings.maxReplacements} onChange={(e) => void saveSettings({ maxReplacements: Number(e.target.value) })}>{[0, 1, 2, 3, 4].map((n) => <option key={n}>{n}</option>)}</select></label>
          <label>Let another model take over when yours cannot work<small>For example at its usage limit. It never costs more than your choice, and a local model is only replaced by a local one</small><input type="checkbox" role="switch" disabled={busy} checked={settings.backup} onChange={(e) => void saveSettings({ backup: e.target.checked })} /></label>
          <label>Allow models that use a paid plan<input type="checkbox" role="switch" disabled={busy} checked={settings.allowPaid} onChange={(e) => void saveSettings({ allowPaid: e.target.checked })} /></label>
        </div>
        {children}
        <h3>Planner history</h3>
        <p className="hint">When the planner is busy, Relay tries {routes.order.map((id) => modelTitle(id)).join(", then ")}.</p>
        {routes.status?.routes.filter((r) => r.answers || r.failures).map((r) => (
          <p key={r.id} className="hint">{modelTitle(r.id)}: {r.answers} answers{r.averageLatencyMs !== null && `, ${(r.averageLatencyMs / 1000).toFixed(1)} s on average`}, {r.failures} failures{r.coolingDown && ", resting before the next try"}.{r.lastError && ` Last problem: ${r.lastError}`}</p>
        ))}
      </details>
    </section>
  );
}
