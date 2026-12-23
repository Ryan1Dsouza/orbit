import { useEffect, useRef } from "react";
import type { ProjectPlan } from "./projectTypes";

/** Shown at the top of a run as soon as its plan needs a decision. It scrolls into view once, when it appears. */
export function PlanReady({ plan, edited, degraded, busy, modelName, onApprove, onDetails }: {
  plan: ProjectPlan; edited: boolean; degraded: boolean; busy: boolean; modelName: (id: string | null | undefined) => string; onApprove: () => void; onDetails: () => void;
}) {
  const card = useRef<HTMLDivElement>(null);
  // In braces: newer browsers return a promise here, which React would try to call as cleanup and crash the page.
  useEffect(() => { card.current?.scrollIntoView({ block: "start" }); }, []);
  const title = (id: string) => plan.tasks.find((t) => t.id === id)?.title ?? id;
  return (
    <div ref={card} className="plan-ready" role="status">
      <h3>{degraded ? "Relay needs you: check this plan" : "Your plan is ready"}</h3>
      <p>Nothing has been built yet. Read the {plan.tasks.length === 1 ? "step" : `${plan.tasks.length} steps`} below, then approve to start.</p>
      <ol>
        {plan.tasks.map((t) => (
          <li key={t.id}>
            <strong>{t.title}</strong>
            <p>{t.description}</p>
            <small>
              <span>Built by: {modelName(t.employeeId)}</span>
              <span>Files: {t.files.join(", ") || "not listed"}</span>
              {t.dependsOn.length > 0 && <span>Starts after: {t.dependsOn.map(title).join(", ")}</span>}
            </small>
          </li>
        ))}
      </ol>
      <div className="plan-ready-actions">
        <button type="button" className="btn btn-primary" disabled={busy} onClick={onApprove}>{edited ? "Approve edited plan" : "Approve plan and start"}</button>
        <button type="button" className="btn" onClick={onDetails}>Change the plan</button>
      </div>
    </div>
  );
}
