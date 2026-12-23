import { useEffect, useRef, useState } from "react";
import { recommend, worthTrying, type Suggestion, type Tried } from "../../orchestrator/recommend";
import { errorText, modelTitle, type Employee, type WorkerCall } from "./projectTypes";

type Row = { e: Employee; state: "waiting" | "testing" | "done" | "skipped"; text: string };
/** Slower than this is too slow to build with, and nobody should wait longer for a suggestion. */
const PATIENCE_MS = 60_000;
const JOBS: [keyof Suggestion, string][] = [["planner", "Plans"], ["builder", "Builds"], ["reviewer", "Reviews"], ["backup", "Takes over"]];

/** Tries the free models on two small exercises and suggests who does what. Nothing changes until the user accepts. */
export function SetupAdvice({ models, names, call, onAccept, onClose }: {
  /** Free models that can be used now. */ models: Employee[]; names: Record<string, string>; call: WorkerCall; onAccept: (s: Suggestion) => Promise<boolean>; onClose: () => void;
}) {
  const [picked] = useState(() => worthTrying(models));
  const [rows, setRows] = useState<Row[] | null>(null);
  const [advice, setAdvice] = useState<Suggestion | null>(null);
  const [tried, setTried] = useState<Tried[]>([]);
  const [saving, setSaving] = useState(false);
  const stop = useRef(false);
  const stopNow = useRef<() => void>(() => { });
  // React runs effects twice while developing, so leaving is recorded only on the way out.
  useEffect(() => { stop.current = false; return () => { stop.current = true; }; }, []);
  const providers = [...new Set(picked.map((e) => e.provider))];
  const service = (p: string) => names[p] ?? p;

  const run = async () => {
    setRows(picked.map((e) => ({ e, state: "waiting", text: "Waiting" })));
    const set = (e: Employee, state: Row["state"], text: string) => setRows((all) => all!.map((r) => (r.e.id === e.id ? { e, state, text } : r)));
    const seen: Tried[] = [];
    const stopped = new Promise<"stopped">((resolve) => { stopNow.current = () => { stop.current = true; resolve("stopped"); }; });
    /** Stops waiting. The model may still finish its exercise, and Relay then records that result as usual. */
    const within = async <T,>(work: Promise<T>): Promise<T | "stopped" | "slow"> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([work, stopped, new Promise<"slow">((resolve) => { timer = setTimeout(() => resolve("slow"), PATIENCE_MS); })]);
      } finally {
        clearTimeout(timer);
      }
    };
    // Providers work side by side. Models of one provider share its limit, so they take turns.
    await Promise.all(providers.map(async (provider) => {
      let limit = "";
      for (const e of picked.filter((x) => x.provider === provider)) {
        if (stop.current || limit) { set(e, "skipped", limit || "Not tried"); continue; }
        set(e, "testing", "Working on the exercises…");
        try {
          const r = await within(call<{ results: { passed: boolean; latencyMs: number }[]; problem: string | null }>("employees.benchmark", { id: e.id, authorized: true }));
          if (r === "stopped" || r === "slow") { set(e, "skipped", r === "slow" ? "Too slow: not finished after a minute" : "Stopped before it finished"); continue; }
          if (r.problem) {
            if (/limit|key/.test(r.problem)) limit = `Not tried, because ${service(provider)} ${r.problem}`;
            set(e, "skipped", `It ${r.problem}`);
            continue;
          }
          const passed = r.results.filter((x) => x.passed).length;
          // Only a model that can code is asked whether it can also plan.
          const plan = passed > 0 ? await within(call<{ structuredOutput: boolean }>("brain.test", { provider: e.provider, modelId: e.modelId, timeoutSeconds: 30 }).catch(() => null)) : null;
          seen.push({ id: e.id, provider, modelId: e.modelId, passed, of: r.results.length, structured: typeof plan === "object" && plan !== null && plan.structuredOutput, latencyMs: r.results.reduce((s, x) => s + x.latencyMs, 0), local: e.cost === "local" });
          set(e, "done", `Solved ${passed} of ${r.results.length} in ${(seen.at(-1)!.latencyMs / 1000).toFixed(0)} s`);
        } catch (err) {
          set(e, "skipped", errorText(err));
        }
      }
    }));
    setTried(seen);
    setAdvice(recommend(seen));
  };

  const why = (job: keyof Suggestion, m: Tried) => {
    const solved = `Solved ${m.passed} of ${m.of}`;
    if (job === "backup") return `${solved}. Used when the builder cannot work`;
    if (job === "reviewer") return m.provider === advice!.builder!.provider ? `${solved}. A second pair of eyes` : `${solved}. From another provider than the builder`;
    return `${solved} in ${(m.latencyMs / 1000).toFixed(0)} s`;
  };
  const online = advice ? [...new Set(JOBS.flatMap(([job]) => (advice[job] && !advice[job]!.local ? [service(advice[job]!.provider)] : [])))] : [];

  return (
    <div className="advice">
      <div className="section-head"><h2 className="section-title">Suggest a setup</h2><button type="button" className="btn btn-ghost" onClick={onClose}>Close</button></div>
      {!rows && (picked.length === 0 ? <p>No free model can be used yet. Add a free Gemini or Groq key below, then come back.</p> : <>
        <p>Relay gives {picked.length === 1 ? "your free model" : `${picked.length} of your free models`} two small coding exercises and suggests who should do what. Your project is not sent. It uses a little of your free limit at {providers.filter((p) => p !== "ollama").map(service).join(", ") || "nobody, because all run on this computer"}. Paid plans and Antigravity are left out.</p>
        <button type="button" className="btn btn-primary" onClick={() => void run()}>Start the exercises</button>
      </>)}
      {rows && !advice && <>
        <ul className="advice-rows" aria-live="polite">{rows.map((r) => <li key={r.e.id} className={`is-${r.state}`}><strong>{modelTitle(r.e.modelId)}</strong><span>{r.text}</span></li>)}</ul>
        <button type="button" className="btn" onClick={() => stopNow.current()}>Stop and use these results</button>
      </>}
      {advice && (advice.builder ? <>
        <dl className="advice-jobs">{JOBS.map(([job, label]) => { const m = advice[job]; return <div key={job}><dt>{label}</dt><dd><strong>{m ? modelTitle(m.modelId) : job === "planner" ? "Stays as it is" : job === "backup" ? "Nobody" : "Relay chooses"}</strong><span>{m ? why(job, m) : job === "backup" ? "No other model that solved an exercise may replace the builder" : "No other model did well enough"}</span></dd></div>; })}</dl>
        {online.length > 0 && <p>When these models work, your goal and project code go to {online.join(" and ")}.</p>}
        <div className="run-row">
          <button type="button" className="btn btn-primary" disabled={saving} onClick={() => { setSaving(true); void onAccept(advice).then((ok) => (ok ? onClose() : setSaving(false))); }}>{saving ? "Saving…" : "Use this setup"}</button>
          <button type="button" className="btn" disabled={saving} onClick={onClose}>Keep my own</button>
        </div>
      </> : <p>{tried.length ? "None of these models solved an exercise, so Relay has nothing better to suggest." : "No model could be tried."} Nothing was changed.</p>)}
      {advice && <details><summary>All results</summary><ul className="advice-rows">{rows!.map((r) => <li key={r.e.id}><strong>{modelTitle(r.e.modelId)}</strong><span>{r.text}</span></li>)}</ul></details>}
    </div>
  );
}
