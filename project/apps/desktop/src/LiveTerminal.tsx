import { useEffect, useRef, useState } from "react";
import { words, type AgentLive, type ProjectMessage } from "./projectTypes";

type Stage = "plan" | "build" | "test" | "review" | "you" | "problem" | "merge";
const LABEL: Record<Stage, string> = { plan: "PLAN", build: "BUILD", test: "TEST", review: "REVIEW", you: "YOU", problem: "ISSUE", merge: "MERGE" };

function stageOf(m: ProjectMessage): Stage {
  const t = m.type;
  if (t === "RUN_MERGED") return "merge";
  if (/^(BLOCKER_|HUMAN_|UNAUTHORIZED_|WORKER_FAILED|RUN_FAILED|BRAIN_UNAVAILABLE)/.test(t)) return "problem";
  if (t === "TESTS_RUN" || t === "LAUNCH_CHECKED" || t === "REPAIR_REQUESTED") return "test";
  if (t.startsWith("REVIEW_")) return "review";
  if (m.sender === "user") return "you";
  if (/^(PLAN|CONTRACT|DECISION_|REQUIREMENT_)/.test(t)) return "plan";
  return "build";
}

/** What an agent is writing at this moment, newest last. */
function writing(a: AgentLive): string[] {
  if (a.key === "plan") return a.lines ?? [];
  if (a.file) return [`${a.file.path}, line ${a.file.content.split("\n").length}`, ...a.file.content.split("\n").slice(-12)];
  return a.says ? a.says.split("\n").slice(-8) : a.actions.slice(-4);
}

/** Read-only live view of the recorded run messages. It follows new lines until the reader scrolls up. */
export function LiveTerminal({ messages, activity, waiting, nameOf, roleOf, agents }: {
  /** Agents at work, whose words are shown as they write them. */ agents: readonly AgentLive[];
  /** Names people know, such as "Planner", for the ids in the record. */
  nameOf: (id: string) => string; roleOf: (taskId: string | null) => string | null; messages: readonly ProjectMessage[]; activity: string | null; waiting: string | null }) {
  const box = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [messages, activity, waiting, follow, agents]);

  return (
    <div className="live-term">
      <div className="live-term-head">
        <span className={`dot ${waiting ? "dot-amber" : activity ? "dot-green" : ""}`} />
        <strong>Team messages</strong>
        <span>{waiting ? "waiting for you" : activity ? "working" : "idle"}</span>
        {!follow && <button type="button" onClick={() => setFollow(true)}>Jump to latest</button>}
      </div>
      <div ref={box} className="live-term-body" role="log" aria-label="Live team activity" tabIndex={0} onScroll={(e) => {
        const el = e.currentTarget;
        setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
      }}>
        {messages.slice(-200).map((m) => {
          const stage = stageOf(m);
          const agent = (id: string) => (["brain", "relay", "user", "team"].includes(id) ? nameOf(id) : roleOf(m.taskId) ?? (stage === "review" ? "Reviewer" : nameOf(id)));
          return (
            <div key={m.seq} className="live-term-line">
              <time>{new Date(m.createdAt).toLocaleTimeString([], { hour12: false })}</time>
              <b className={`lt-${stage}`}>{LABEL[stage]}</b>
              <span><em>{agent(m.sender)} to {agent(m.recipient)}</em> <span className="sr-only">{words(m.type)}:</span> {m.body.replace(/\s+/g, " ").slice(0, 260)}</span>
            </div>
          );
        })}
        {agents.map((a) => {
          const lines = writing(a);
          return lines.length > 0 && (
            <div key={a.key} className="live-term-out" aria-hidden="true">
              <div>{nameOf(a.key === "plan" ? "brain" : a.employeeId ?? "relay")} writes{a.employeeId ? ` with ${a.employeeId.slice(a.employeeId.indexOf("/") + 1)}` : ""}</div>
              <pre>{lines.join("\n")}</pre>
            </div>
          );
        })}
        {activity && <div className="live-term-now">{activity}<i aria-hidden="true" /></div>}
        {waiting && <div className="live-term-now lt-test">Waiting for you: {waiting}<i aria-hidden="true" /></div>}
      </div>
    </div>
  );
}
