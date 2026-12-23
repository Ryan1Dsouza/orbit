import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { AgentPanels, roleName } from "./AgentPanels";
import { Workbench } from "./Workbench";
import { ClaudeReview, TeamReview } from "./OutsideHelp";
import { LiveTerminal } from "./LiveTerminal";
import { OfflinePlan } from "./OfflinePlan";
import { PlanReady } from "./PlanReady";
import {
  errorText, words,
  isWorking, type AgentLive, type Employee, type PlanTask, type ProjectMessage, type ProjectPlan, type ProjectRun, type RunStatus, type TaskState, type WorkerCall,
} from "./projectTypes";

const TASK_BADGE: Record<TaskState["status"], [string, string]> = {
  pending: ["Waiting", ""],
  running: ["Working", "badge-warn"],
  waiting_answer: ["Needs your answer", "badge-warn"],
  done: ["Done", "badge-ok"],
  failed: ["Stuck", "badge-err"],
};
const RUN_NOTICE: Partial<Record<RunStatus, string>> = {
  awaiting_merge_approval: "notice-ok", completed: "notice-ok", needs_attention: "notice-warn",
  paused: "notice-warn", interrupted: "notice-warn", failed: "notice-err", cancelled: "notice-warn",
};

const STAGES = ["Plan", "Build", "Test and review", "Merge"];
/** How far the recorded run has come. Index of the stage it is in; 4 means everything is finished. */
function stageOf(run: ProjectRun, messages: readonly ProjectMessage[]): number {
  if (run.status === "completed") return 4;
  if (run.status === "awaiting_merge_approval") return 3;
  if (!run.plan || ["planning", "awaiting_offline_plan", "awaiting_plan_approval"].includes(run.status)) return 0;
  const tasks = Object.values(run.tasks);
  return tasks.length > 0 && tasks.every((t) => t.status === "done") && messages.length > 0 ? 2 : 1;
}
/** "ollama/qwen3.5:4b" becomes the model and where it runs. */
function modelOf(id: string | null | undefined): { name: string; place: string } | null {
  if (!id) return null;
  const cut = id.indexOf("/");
  const provider = id.slice(0, cut);
  return { name: id.slice(cut + 1), place: provider === "ollama" ? "on this computer" : provider === "custom-openai" ? "your endpoint" : provider };
}

const SERVICE: Record<string, string> = { gemini: "Google (Gemini)", antigravity: "Google (Antigravity)", groq: "Groq", opencode: "OpenCode", codex: "OpenAI (Codex)", "claude-code": "Anthropic (Claude Code)", "custom-openai": "the server you added in Settings" };
/** Who receives the project when these employees build it. */
const servicesOf = (ids: readonly (string | null)[]): string[] => [...new Set(ids.flatMap((id) => SERVICE[id?.slice(0, id.indexOf("/")) ?? ""] ?? []))];

/** Turns the long list of who was passed over into the one thing the reader can act on. */
function nobody(reason: string): string {
  const pinned = /is pinned to ([^\s]+)/.exec(reason)?.[1];
  return pinned ? `You chose ${modelOf(pinned)?.name ?? pinned} for this kind of work, and it is not available.` : "";
}

/** One project run, from the proposed plan to the merged result. Everything shown is read from the worker. */
export function ProjectRunPanel(props: { call: WorkerCall; projectRoot: string; runId: string | null; onSelect: (runId: string | null) => void; onMerged: () => void; onSetUpClaude: () => void }) {
  const { call, projectRoot, runId, onSelect, onMerged, onSetUpClaude } = props;
  const [run, setRun] = useState<ProjectRun | null>(null);
  const [messages, setMessages] = useState<ProjectMessage[]>([]);
  const [runs, setRuns] = useState<{ runId: string; goal: string; status: RunStatus }[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [draft, setDraft] = useState<ProjectPlan | null>(null);
  const [requirement, setRequirement] = useState("");
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [diff, setDiff] = useState("");
  const [agents, setAgents] = useState<Record<string, AgentLive>>({});
  const [seen, setSeen] = useState<Record<string, string>>({});
  const [opened, setOpened] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const board = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const current = useRef(runId);

  const refresh = useCallback(async () => {
    if (!runId) return;
    try {
      const res = await call<{ run: ProjectRun; messages: ProjectMessage[] }>("project.get", { runId, afterSeq: seq.current });
      if (current.current !== runId) return;
      setRun(res.run);
      setMessages((prev) => [...prev, ...res.messages.filter((m) => m.seq > (prev.at(-1)?.seq ?? 0))]);
      seq.current = Math.max(seq.current, ...res.messages.map((m) => m.seq));
    } catch (err) {
      if (current.current === runId) setError(errorText(err));
    }
  }, [call, runId]);

  useEffect(() => {
    current.current = runId;
    seq.current = 0;
    setRun(null);
    setMessages([]);
    setDraft(null);
    setDiff("");
    setAgents({});
    setSeen({});
    if (runId) call<{ agents: AgentLive[] }>("project.live", { runId }).then((r) => {
      if (current.current === runId) setAgents((now) => ({ ...Object.fromEntries(r.agents.map((a) => [a.key, a])), ...now }));
      if (current.current === runId) setSeen((now) => ({ ...Object.fromEntries(r.agents.flatMap((a) => (a.file ? [[a.file.path, a.file.content]] : []))), ...now }));
    }).catch(() => { });
    setOpened(null);
    setPicked(null);
    setError(null);
    void refresh();
  }, [runId, refresh, call]);
  useEffect(() => {
    call<{ runs: { runId: string; goal: string; status: RunStatus }[] }>("project.list", { projectRoot }).then((r) => setRuns(r.runs)).catch(() => setRuns([]));
  }, [runId, run?.status, projectRoot, call]);

  // Events say that something happened; the record itself is always re-read.
  useEffect(() => {
    let off: (() => void) | null = null;
    let gone = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    listen<{ type: string; runId: string }>("relay://team-event", (ev) => {
      if (ev.payload?.type === "agent_live" && ev.payload.runId === runId) {
        const a = ev.payload as AgentLive;
        setAgents((now) => ({ ...now, [a.key]: a }));
        if (a.file) setSeen((now) => (now[a.file!.path] === a.file!.content ? now : { ...now, [a.file!.path]: a.file!.content }));
        return;
      }
      if (ev.payload?.type !== "project_message" || ev.payload.runId !== runId || timer) return;
      timer = setTimeout(() => {
        timer = null;
        void refresh();
      }, 250);
    }).then((fn) => (gone ? fn() : (off = fn))).catch(() => { });
    return () => {
      gone = true;
      if (timer) clearTimeout(timer);
      off?.();
    };
  }, [runId, refresh]);
  useEffect(() => {
    if (!isWorking(run?.status)) return;
    const t = setInterval(() => void refresh(), 3_000);
    return () => clearInterval(t);
  }, [run?.status, refresh]);

  // A run that has just started is what the user wants to watch.
  const planning = run?.status === "planning";
  useEffect(() => {
    if (planning) panel.current?.scrollIntoView({ block: "start" });
  }, [planning]);

  // The code view follows the accepted work: it is read again whenever a task is finished or reopened.
  const finished = run ? Object.values(run.tasks).map((t) => `${t.status}${t.attempts.length}`).join() : "";
  useEffect(() => {
    if (!runId || !finished) return;
    let gone = false;
    call<{ diff: string }>("project.diff", { runId }).then((r) => { if (!gone) setDiff(r.diff); }).catch(() => { });
    return () => { gone = true; };
  }, [call, runId, finished, run?.status]);

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const picker = runs.length > 0 && (
    <select className="select" aria-label="Team runs in this project" value={runId ?? ""} onChange={(e) => onSelect(e.target.value || null)} style={{ maxWidth: 420 }}>
      <option value="">Earlier team runs…</option>
      {runs.map((r) => <option key={r.runId} value={r.runId}>{`${words(r.status)}: ${r.goal.slice(0, 70)}`}</option>)}
    </select>
  );
  if (!runId) return picker ? <div className="section">{picker}</div> : null;
  if (!run) return <div className="section">{error ? <div className="notice notice-err">{error}</div> : <p className="hint">Loading the team run…</p>}</div>;

  const plan = draft ?? run.plan;
  const proposing = run.status === "awaiting_plan_approval";
  const open = run.questions.filter((q) => q.answer === null);
  const stage = stageOf(run, messages);
  const stillOpen = run.openFindings ?? [];
  const lastReview = [...messages].reverse().find((m) => m.type.startsWith("REVIEW_"));
  const reviewing = run.status === "running" && lastReview?.type === "REVIEW_REQUESTED" && lastReview.recipient !== "user";
  const imported = run.planSource === "offline" ? /The file says (\S+) made/.exec(run.planNotes[0] ?? "")?.[1] : undefined;
  const builders = [...new Set(Object.values(run.tasks).flatMap((t) => (t.employeeId ? [t.employeeId] : [])))];
  const building = Object.values(run.tasks).filter((t) => t.status === "running").length;
  const crew: { job: string; models: { name: string; place: string }[]; none: string; active: boolean; doing: string }[] = [
    { job: "Plans", models: imported ? [{ name: imported, place: "offline plan, imported from a file" }] : run.planSource === "user" ? [] : [modelOf(run.brain.route)].flatMap((m) => m ?? []), none: run.planSource === "user" ? "A plan you edited" : "Not chosen yet", active: run.status === "planning", doing: "Writing the plan" },
    { job: "Builds", models: builders.flatMap((b) => modelOf(b) ?? []), none: "Chosen when work starts", active: building > 0, doing: building > 1 ? `Working on ${building} tasks` : "Working on 1 task" },
    { job: "Reviews", models: [modelOf(run.review?.employeeId ?? (lastReview?.type === "REVIEW_REQUESTED" && lastReview.recipient !== "user" ? lastReview.recipient : null))].flatMap((m) => m ?? []), none: "After the tests pass", active: reviewing, doing: "Reading the changes" },
  ];
  const shownTask = plan?.tasks.find((t) => t.id === picked) ?? plan?.tasks.find((t) => run.tasks[t.id]?.status === "running") ?? plan?.tasks[0];
  const editTask = (id: string, patch: Partial<PlanTask>) =>
    setDraft((d) => {
      const base = d ?? structuredClone(run.plan!);
      return { ...base, tasks: base.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t)) };
    });
  const approve = () => void act(async () => {
    await call("project.approve", draft ? { runId, plan: draft } : { runId });
    setDraft(null);
  });
  /** What the run cannot continue without. */
  const waiting = open.length > 0 ? "answer the question below"
    : proposing ? "your plan is ready, approve it to start building"
    : run.status === "awaiting_merge_approval" ? "the work is ready, check it and approve the merge"
    : run.status === "awaiting_offline_plan" ? "add an offline plan"
    : run.status === "needs_attention" ? "the team is stuck, see the message above"
    : null;
  const removeTask = (id: string) =>
    setDraft((d) => {
      const base = d ?? structuredClone(run.plan!);
      return { ...base, tasks: base.tasks.filter((t) => t.id !== id).map((t) => ({ ...t, dependsOn: t.dependsOn.filter((x) => x !== id) })) };
    });

  return (
    <section className="section run-panel" aria-label="Team run" ref={panel}>
      <div className="section-head">
        <h2 className="section-title"><span className="run-goal" title={run.goal}>{run.goal}</span></h2>
        <div className="run-actions">
          {picker}
          {isWorking(run.status) && <button type="button" className="btn" disabled={busy} onClick={() => void act(() => call("project.pause", { runId }))}>Pause</button>}
          {!["completed", "cancelled"].includes(run.status) && (
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void act(() => call("project.cancel", { runId }))}>Cancel run</button>
          )}
        </div>
      </div>

      <ol className="run-stages" aria-label="Progress">
        {STAGES.map((name, i) => <li key={name} className={i < stage ? "is-done" : i === stage ? "is-now" : ""} aria-current={i === stage ? "step" : undefined}>{name}</li>)}
      </ol>
      {Object.keys(agents).length > 0
        ? <AgentPanels agents={Object.values(agents)} order={run.plan?.tasks.map((t) => t.id) ?? []} modelName={(id) => modelOf(id)?.name ?? ""} />
        : <div className="run-crew">
        {crew.map((c) => (
          <div key={c.job} className={c.active ? "is-active" : ""}>
            <span className="crew-job">{c.job}</span>
            {c.models.length ? c.models.map((m) => <span key={m.name} className="crew-model"><strong>{m.name}</strong> <small>{m.place}</small></span>) : <span className="crew-none">{c.none}</span>}
            {c.active && <span className="crew-doing">{c.doing}</span>}
          </div>
        ))}
      </div>}

      {proposing && plan && <PlanReady plan={plan} edited={draft !== null} degraded={run.planSource === "degraded"} busy={busy} modelName={(id) => modelOf(id)?.name ?? "Relay picks the model"} chosen={(id) => (run.tasks[id] ? { employeeId: run.tasks[id]!.employeeId, reason: nobody(run.tasks[id]!.selectionReason), standIn: run.tasks[id]!.standIn ?? null } : null)} services={servicesOf(Object.values(run.tasks).map((t) => t.employeeId))} onApprove={approve} onDetails={() => board.current?.scrollIntoView({ block: "start" })} />}
      {run.status === "awaiting_merge_approval" && <div className="notice notice-ok" role="status">{run.summary}</div>}
      {run.review && !isWorking(run.status) && (
        <TeamReview review={run.review} name={modelOf(run.review.employeeId)?.name ?? run.review.employeeId} builtPart={builders.includes(run.review.employeeId)}
          open={run.status === "awaiting_merge_approval" ? stillOpen.length : 0} busy={busy}
          onFix={() => void act(() => call("project.resume", { runId, requirement: `Fix these problems found in review: ${stillOpen.map((f) => `${f.file}: ${f.problem}`).join(" ")}`.slice(0, 2_000) }))} />
      )}
      {run.status === "awaiting_merge_approval" && diff && (
        <ClaudeReview call={call} projectRoot={run.projectRoot} workflowId={runId} goal={run.goal} diff={diff} busy={busy} onSetUp={onSetUpClaude}
          onFix={(problems) => void act(() => call("project.resume", { runId, requirement: `Fix these problems found in review: ${problems}`.slice(0, 2_000) }))} />
      )}
      {run.status === "awaiting_merge_approval" && (
        <button type="button" className={stillOpen.length ? "btn" : "btn btn-primary"} disabled={busy} onClick={() => void act(async () => {
          const res = await call<{ status: string; message: string }>("project.merge", { runId, humanApproved: true, acceptFindings: stillOpen.length > 0 });
          if (res.status !== "applied" && res.status !== "already_merged") throw new Error(res.message);
          void call("review.share.revoke", { stopWaitingFor: runId }).catch(() => { });
          onMerged();
        })}>{stillOpen.length ? "Merge anyway" : "Approve and merge into my project"}</button>
      )}
      {plan && <Workbench key={run.runId} call={call} run={run} tasks={plan.tasks} launch={plan.launch} agents={agents} seen={seen} diff={diff} />}
      {((!proposing && run.status !== "awaiting_merge_approval") || run.planSource === "degraded") && <div className={`notice ${RUN_NOTICE[run.status] ?? ""}`} role="status">
        <strong className="sentence">{words(run.status)}.</strong> {run.summary}
        {run.planSource === "degraded" && <div><strong>This is not a real plan.</strong> {run.planNotes[0]}</div>}
      </div>}
      {error && <div className="notice notice-err" role="alert">{error}</div>}
      <LiveTerminal agents={Object.values(agents).filter((a) => a.working && isWorking(run.status))} nameOf={(who) => {
        if (who === "brain") return "Planner";
        if (who === "relay") return "Relay";
        if (who === "user") return "You";
        if (who === "team") return "everyone";
        const theirs = plan?.tasks.filter((t) => run.tasks[t.id]?.employeeId === who) ?? [];
        return run.review?.employeeId === who || !theirs.length ? modelOf(who)?.name ?? who : `${[...new Set(theirs.map((t) => roleName(t.role)))].join(" and ")}`;
      }} roleOf={(taskId) => { const t = plan?.tasks.find((x) => x.id === taskId); return t ? roleName(t.role) : null; }} messages={messages} activity={isWorking(run.status) ? crew.filter((c) => c.active).map((c) => `${c.models.map((m) => m.name).join(", ") || "Relay"}: ${c.doing.toLowerCase()}`).join("; ") || "Relay: checking the work" : null} waiting={waiting} />

      {open.map((q) => (
        <form key={q.id} className="notice notice-warn" onSubmit={(e) => {
          e.preventDefault();
          void act(() => call("project.answer", { runId, questionId: q.id, answer: answers[q.id] ?? "" }));
        }}>
          <label htmlFor={q.id}><strong>{q.taskId ?? "The team"} asks:</strong> {q.question}</label>
          <div className="run-row">
            <input id={q.id} className="input" value={answers[q.id] ?? ""} onChange={(e) => setAnswers((a) => ({ ...a, [q.id]: e.target.value }))} />
            <button type="submit" className="btn btn-primary" disabled={busy || !answers[q.id]?.trim()}>Answer</button>
          </div>
        </form>
      ))}

      {plan && (
        <details className="run-more" open={!isWorking(run.status)}>
          <summary>Tasks</summary>
          <div className="run-board" ref={board}>
            <ul className="run-lanes" aria-label="Tasks">
              {plan.tasks.map((t) => {
                const st = run.tasks[t.id];
                const [label, tone] = TASK_BADGE[st?.status ?? "pending"];
                const model = modelOf(st?.employeeId ?? t.employeeId);
                return (
                  <li key={t.id} className={`${shownTask?.id === t.id ? "is-picked" : ""} ${st?.status === "running" ? "is-active" : ""}`}>
                    <button type="button" aria-pressed={shownTask?.id === t.id} onClick={() => setPicked(t.id)}>
                      <span className="lane-top"><strong>{t.title}</strong>{!proposing && <span className={`badge ${tone}`}>{label}</span>}</span>
                      <span className="lane-model">{model ? `${model.name}, ${model.place}` : "Relay picks the model"}</span>
                      <span className="lane-note">{t.dependsOn.length > 0 && st?.status !== "done" ? `Starts after ${t.dependsOn.map((d) => plan.tasks.find((x) => x.id === d)?.title ?? d).join(" and ")}` : t.files.join(", ")}</span>
                    </button>
                    {!proposing && st?.standIn && <p className="hint">{st.standIn}</p>}
                    {st?.error && <div className="notice notice-err">{st.error}</div>}
                    {shownTask?.id === t.id && (
                  <details>
                    <summary>{proposing ? "Details and changes" : `Details (${st?.attempts.length ?? 0} finished attempts${st?.replacements ? `, ${st.replacements} replaced` : ""})`}</summary>
                    <p className="hint">{t.description}</p>
                    {st?.selectionReason && <p className="hint">{st.selectionReason}</p>}
                    <ul>{t.acceptance.map((a) => <li key={a}>{a}</li>)}</ul>
                    {st?.attempts.map((a, i) => <div key={i} className="hint">{a.employeeId}: {words(a.kind ?? a.outcome)}. {a.detail.slice(0, 300)}</div>)}
                    {proposing && (
                      <div className="run-edit">
                        <label>What to do<textarea className="input" rows={3} value={t.description} onChange={(e) => editTask(t.id, { description: e.target.value })} /></label>
                        <label>Files, separated by commas<input className="input" value={t.files.join(", ")} onChange={(e) => editTask(t.id, { files: e.target.value.split(",").map((f) => f.trimStart()) })} /></label>
                        <label>Employee
                          <select className="select" value={t.employeeId ?? ""} onFocus={() => { if (!employees.length) call<{ employees: Employee[] }>("employees.list").then((r) => setEmployees(r.employees)).catch(() => { }); }} onChange={(e) => editTask(t.id, { employeeId: e.target.value || null })}>
                            <option value="">Relay chooses</option>
                            {t.employeeId && !employees.some((x) => x.id === t.employeeId) && <option value={t.employeeId}>{t.employeeId}</option>}
                            {employees.filter((x) => x.enabled && x.connection === "autonomous").map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
                          </select>
                        </label>
                        {plan.tasks.length > 1 && <button type="button" className="btn btn-ghost" onClick={() => removeTask(t.id)}>Remove task</button>}
                      </div>
                    )}
                  </details>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
          <details>
            <summary>About this plan</summary>
            <p className="hint">
              {run.planSource === "brain" ? `Planned by ${run.brain.route}${run.brain.usedBackup ? " (backup Brain)" : ""}.` : run.planSource === "offline" ? "Offline plan, imported from a file." : run.planSource === "user" ? "You edited this plan." : ""}{" "}
              {plan.waves.some((w) => w.length > 1) ? `Up to ${Math.max(...plan.waves.map((w) => w.length))} tasks can run at once.` : "Tasks run one after another."}
              {run.maxObservedWorkers > 1 && ` Observed ${run.maxObservedWorkers} at once, overlapping for ${(run.overlapMs / 1000).toFixed(1)} s.`}
            </p>
            {run.planSource !== "degraded" && run.planNotes.map((n) => <p key={n} className="hint">{n}</p>)}
          </details>
          {plan.contracts.length > 0 && (
            <details>
              <summary>How the parts connect ({plan.contracts.length})</summary>
              {plan.contracts.map((c) => (
                <table key={c.id} className="run-contract">
                  <caption>{c.title}, version {c.version}</caption>
                  <thead><tr><th>Name</th><th>Input</th><th>Output</th><th>Errors</th></tr></thead>
                  <tbody>{c.items.map((i) => <tr key={i.name}><td><code>{i.name}</code></td><td>{i.input || "none"}</td><td>{i.output || "none"}</td><td>{i.errors || "none"}</td></tr>)}</tbody>
                </table>
              ))}
            </details>
          )}
        </details>
      )}

      {proposing && (
        <div className="run-row">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={approve}>{draft ? "Approve edited plan" : "Approve plan and start"}</button>
          {draft && <button type="button" className="btn" onClick={() => setDraft(null)}>Undo edits</button>}
        </div>
      )}

      {run.status === "awaiting_offline_plan" && (
        <>
          <OfflinePlan call={call} runId={runId} busy={busy} act={act} />
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void act(() => call("project.resume", { runId }))}>Plan with the connected Brain instead</button>
        </>
      )}
      {proposing && !draft && (
        <details>
          <summary>Use a plan from a model Relay cannot reach (offline)</summary>
          <OfflinePlan call={call} runId={runId} busy={busy} act={act} />
        </details>
      )}

      {["paused", "interrupted", "needs_attention", "awaiting_merge_approval"].includes(run.status) && (
        <form className="run-row" onSubmit={(e) => {
          e.preventDefault();
          void act(async () => {
            await call("project.resume", requirement.trim() ? { runId, requirement } : { runId });
            setRequirement("");
          });
        }}>
          <input className="input" aria-label="Change or add a requirement" placeholder={run.status === "awaiting_merge_approval" ? "Ask the team for a change before merging" : "Change or add a requirement (optional)"} value={requirement} onChange={(e) => setRequirement(e.target.value)} />
          <button type="submit" className="btn" disabled={busy || (run.status === "awaiting_merge_approval" && !requirement.trim())}>
            {run.status === "awaiting_merge_approval" ? "Request change" : "Resume"}
          </button>
        </form>
      )}

      {run.tests && !isWorking(run.status) && (
        <div className="run-evidence">
          <div className="hint">{run.tests.commandLabel}: {run.tests.passed ? "passed" : "failed"} on the combined work (exit {run.tests.exitCode ?? "none"}).</div>
          {run.launch && <div className="hint">{run.launch.command}: {run.launch.detail}</div>}
          {run.testsRevised.length > 0 && <div className="notice notice-warn">These tests were edited after they first failed. Check that they still test the right thing: {run.testsRevised.join(", ")}</div>}
          {!run.review && <div className="hint">No review was completed.</div>}
          {run.includedFiles.length > 0 && <div className="hint">Files: <code>{run.includedFiles.join(", ")}</code></div>}
        </div>
      )}
      {run.status === "completed" && (
        <div className="notice notice-ok">
          <div className="run-row">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void act(async () => setOpened((await call<{ url: string }>("project.open", { runId })).url))}>Open project</button>
            <span>Your files are in <code>{run.projectRoot}</code></span>
          </div>
          {opened && <div>Opened in your browser: <code>{opened}</code> <button type="button" className="btn btn-ghost" onClick={() => void navigator.clipboard.writeText(opened)}>Copy link</button> It works while Relay is open.</div>}
        </div>
      )}
      {run.status === "completed" && run.plan?.launch && (
        <div className="notice notice-ok">To start it, open a terminal in <code>{run.projectRoot}</code> and run <code>{run.plan.launch}</code>. The port is 3000 unless the program says otherwise; set <code>PORT</code> to change it.</div>
      )}

      <details>
        <summary>Activity log ({messages.length})</summary>
        <ol className="run-log">
          {messages.slice(-80).map((m) => (
            <li key={m.seq}><time>{new Date(m.createdAt).toLocaleTimeString()}</time> <span className="badge">{words(m.type)}</span> <strong>{m.sender}</strong> → {m.recipient}{m.taskId ? ` (${m.taskId})` : ""}<div>{m.body.slice(0, 700)}</div></li>
          ))}
        </ol>
      </details>
    </section>
  );
}
