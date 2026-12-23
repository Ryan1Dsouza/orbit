import { useEffect, useRef } from "react";
import type { ProjectPlan } from "./projectTypes";

/** Shown at the top of a run as soon as its plan needs a decision. It scrolls into view once, when it appears. */
export function PlanReady({ plan, edited, degraded, busy, modelName, chosen, services, onApprove, onDetails }: {
  /** Online services that would receive the project to build it. */ services: readonly string[];
  /** Who would really do a task now, and why. Null when nobody can. */
  chosen: (taskId: string) => { employeeId: string | null; reason: string; standIn: string | null } | null;
  plan: ProjectPlan; edited: boolean; degraded: boolean; busy: boolean; modelName: (id: string | null | undefined) => string; onApprove: () => void; onDetails: () => void;
}) {
  const card = useRef<HTMLDivElement>(null);
  // In braces: newer browsers return a promise here, which React would try to call as cleanup and crash the page.
  useEffect(() => { card.current?.scrollIntoView({ block: "start" }); }, []);
  const title = (id: string) => plan.tasks.find((t) => t.id === id)?.title ?? id;
  return (
    <div ref={card} className="plan-ready" role="status">
      <h3>{degraded ? "Relay needs you: check this plan" : "Your plan is ready"}</h3>
      {!degraded && <p className="plan-goal">{plan.objective}</p>}
      <p>Nothing has been built yet. Read the {plan.tasks.length === 1 ? "step" : `${plan.tasks.length} steps`} below, then approve to start.</p>
      {(plan.stack?.length ?? 0) > 0 && (
        <section>
          <h4>How it will be built</h4>
          <dl className="plan-stack">{plan.stack!.map((x) => <div key={x.part + x.choice}><dt>{x.part}</dt><dd><strong>{x.choice}</strong> {x.reason}</dd></div>)}</dl>
        </section>
      )}
      {plan.decisions.length > 0 && <section><h4>What was decided</h4><ul>{plan.decisions.map((d) => <li key={d}>{d}</li>)}</ul></section>}
      <h4>Steps</h4>
      <ol>
        {plan.tasks.map((t) => (
          <li key={t.id}>
            <strong>{t.title}</strong>
            <p>{t.description}</p>
            {t.acceptance.length > 0 && <ul>{t.acceptance.map((a) => <li key={a}>{a}</li>)}</ul>}
            {!edited && chosen(t.id)?.employeeId === null && <div className="notice notice-warn">Nobody on your team can do this step right now. {chosen(t.id)!.reason} Choose another model for it with "Change the plan", or change who builds on the Team page.</div>}
            {!edited && chosen(t.id)?.standIn && <p className="hint">{chosen(t.id)!.standIn}</p>}
            <small>
              <span>Built by: {!edited && chosen(t.id) ? (chosen(t.id)!.employeeId ? modelName(chosen(t.id)!.employeeId) : "nobody yet") : modelName(t.employeeId)}</span>
              <span>Files: {t.files.join(", ") || "not listed"}</span>
              {t.dependsOn.length > 0 && <span>Starts after: {t.dependsOn.map(title).join(", ")}</span>}
            </small>
          </li>
        ))}
      </ol>
      {!edited && services.length > 0 && <p className="hint">To build this, Relay sends your goal and the project files it needs to {services.join(" and ")}.</p>}
      <div className="plan-ready-actions">
        <button type="button" className="btn btn-primary" disabled={busy} onClick={onApprove}>{edited ? "Approve edited plan" : "Approve plan and start"}</button>
        <button type="button" className="btn" onClick={onDetails}>Change the plan</button>
      </div>
    </div>
  );
}
