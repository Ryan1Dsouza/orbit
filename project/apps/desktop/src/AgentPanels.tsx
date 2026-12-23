import { useEffect, useRef } from "react";
import { paint } from "./CodeView";
import type { AgentLive } from "./projectTypes";

const ROLE: Record<string, string> = { general: "Developer", docs: "Writer" };
export const roleName = (id: string) => ROLE[id] ?? id.charAt(0).toUpperCase() + id.slice(1).replace(/-/g, " ");

/** Turns a tool's own name into words. */
function doing(action: string | undefined): string | null {
  if (!action) return null;
  const [tool = "", ...rest] = action.split(" ");
  const file = rest.join(" ");
  const verb = /write|create/i.test(tool) ? "Writing" : /edit|replace|patch/i.test(tool) ? "Editing" : /read|view|open/i.test(tool) ? "Reading" : /list|search|grep|find/i.test(tool) ? "Looking through the files" : null;
  if (verb === "Looking through the files") return verb;
  return verb && file ? `${verb} ${file}` : null;
}

function Panel({ a, modelName }: { a: AgentLive; modelName: (id: string | null) => string }) {
  const body = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const size = (a.file?.content.length ?? 0) + a.says.length + a.steps.length;
  // Follows the newest line until the reader scrolls up.
  useEffect(() => {
    if (follow.current && body.current) body.current.scrollTop = body.current.scrollHeight;
  }, [size]);
  const lines = a.key !== "plan" && a.key !== "review" && a.file ? a.file.content.split("\n") : null;
  const status = !a.working ? "Finished this step" : a.key === "plan" ? a.title : doing(a.actions.at(-1)) ?? (lines ? `Writing ${a.file!.path}` : a.key === "review" ? "Reading the change" : "Thinking");
  return (
    <article className={`agent ${a.working ? "is-working" : ""}`} aria-label={`${roleName(a.role)}: ${status}`}>
      <header>
        <strong>{roleName(a.role)}</strong>
        <span className="agent-model">{modelName(a.employeeId)}</span>
        <span className="agent-status">{status}</span>
      </header>
      <div className={`agent-body ${lines ? "is-code" : ""}`} ref={body} tabIndex={0} onScroll={(e) => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
      }}>
        {lines ? lines.map((l, i) => <div key={i} className="code-line"><i>{i + 1}</i><span>{paint(l)}</span></div>)
          : a.steps.length ? <ol>{a.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
          : a.says ? <p>{a.says}</p>
          : <p className="agent-idle">{a.working ? (a.key === "plan" ? "Reading your goal…" : "Reading the task…") : "Nothing to show for this step."}</p>}
      </div>
      {lines && a.says && <p className="agent-says">{a.says.length > 220 ? `…${a.says.slice(-220).replace(/^\S*\s+/, "")}` : a.says}</p>}
    </article>
  );
}

/** One panel for each agent, filled while it works. */
export function AgentPanels({ agents, order, modelName }: { agents: readonly AgentLive[]; order: readonly string[]; modelName: (id: string | null) => string }) {
  const place = (a: AgentLive) => (a.key === "plan" ? -1 : a.key === "review" ? 999 : order.indexOf(a.key));
  // A plan that changed may have dropped a task whose panel is still around.
  const shown = agents.filter((a) => a.key === "plan" || a.key === "review" || order.includes(a.key)).sort((a, b) => place(a) - place(b));
  if (!shown.length) return null;
  return <div className="agents" aria-label="The team at work">{shown.map((a) => <Panel key={a.key} a={a} modelName={modelName} />)}</div>;
}
