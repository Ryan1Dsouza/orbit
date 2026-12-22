import { useEffect, useRef, useState, type ReactNode } from "react";
import { TeamSimulation } from "./TeamSimulation";

const TOOLS = ["Ollama", "OpenCode", "Claude Desktop", "Antigravity IDE", "Groq", "Gemini", "Codex CLI", "Claude Code"];

/** Relay's built-in roles, as defined in the orchestrator's projectPlan.ts. */
const ROLES = [
  ["Architect", "Decides the shared types, configuration and folder structure."],
  ["Frontend", "Builds what people see: pages, styles and browser code."],
  ["Backend", "Builds servers, API endpoints and business rules."],
  ["Database", "Designs the tables and how data is saved and read."],
  ["General", "Takes any coding task that needs no specialist."],
  ["Tester", "Writes automated tests that exercise real behavior."],
  ["Debugger", "Finds out why code fails, then fixes it."],
  ["Docs", "Writes the README and usage instructions."],
  ["Reviewer", "Reads the finished change. Never edits it."],
] as const;

/** Runs its small animation only while it is on screen. */
function Scene({ className, title, text, children }: { className: string; title: string; text: string; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const [live, setLive] = useState(false);
  useEffect(() => {
    const seen = new IntersectionObserver(([e]) => setLive(Boolean(e?.isIntersecting)), { threshold: 0.35 });
    seen.observe(ref.current!);
    return () => seen.disconnect();
  }, []);
  return (
    <article ref={ref} className={`ld-scene ${className} ${live ? "is-live" : ""}`}>
      <div className="ld-scene-copy">
        <h3>{title}</h3>
        <p>{text}</p>
      </div>
      {children}
    </article>
  );
}

export interface LandingPageProps {
  onOpenWorkspace: (initialView?: "tasks" | "team" | "history") => void;
  onReplayIntro?: () => void;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  inTauri: boolean;
}

export function LandingPage({ onOpenWorkspace, onReplayIntro, theme, onToggleTheme, inTauri }: LandingPageProps) {
  const [role, setRole] = useState(0);
  const otherTheme = theme === "light" ? "dark" : "light";

  return (
    <div className="ld">
      <header className="ld-header">
        <button type="button" className="brand" onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}>
          <span className="brand-mark">O</span>
          <span>Orbit</span>
        </button>
        <nav aria-label="Landing">
          <a href="#team">Your team</a>
          <a href="#tools">Tools</a>
          <button type="button" onClick={() => onOpenWorkspace("team")}>Configure</button>
        </nav>
        <div className="ld-header-end">
          <button type="button" className="theme-toggle" onClick={onToggleTheme} aria-label={`Switch to ${otherTheme} mode`} title={`Switch to ${otherTheme} mode`}>
            {theme === "light" ? "☾" : "☀"}
          </button>
          <button type="button" className="ld-cta" onClick={() => onOpenWorkspace("tasks")}>{inTauri ? "Open app" : "Start a project"}</button>
        </div>
      </header>

      <main>
        <section className="ld-hero">
          <div className="ld-hero-copy">
            <h1>Hire an AI team to build your project.</h1>
            <p>Describe one goal. Your team plans it, writes it, reviews it and tests it. Nothing reaches your project until you approve.</p>
            <div className="ld-actions">
              <button type="button" className="ld-cta ld-cta-lg" onClick={() => onOpenWorkspace("tasks")}>Start a project</button>
              <button type="button" className="ld-quiet" onClick={() => onOpenWorkspace("team")}>Meet the team</button>
            </div>
          </div>
          <TeamSimulation />
        </section>

        <section id="tools" className="ld-tools" aria-label="Supported tools">
          <h2>Works with the agents you already have</h2>
          <ul>{TOOLS.map((t) => <li key={t}>{t}</li>)}</ul>
        </section>

        <section id="team" className="ld-team">
          <h2>A whole team, minus the chaos.</h2>
          <div className="ld-scenes">
            <Scene className="ld-roles" title="Nine roles, one goal" text="Relay picks the roles a goal needs. Choose one to see its job.">
              <div>
                <div className="ld-role-list">
                  {ROLES.map(([name], i) => (
                    <button key={name} type="button" aria-pressed={i === role} onClick={() => setRole(i)}>{name}</button>
                  ))}
                </div>
                <p className="ld-role-job" key={role} aria-live="polite">{ROLES[role]![1]}</p>
              </div>
            </Scene>

            <Scene className="ld-backup" title="Work never stops" text="If one model hits its limit, the next one continues from the saved work.">
              <div className="ld-lanes" aria-hidden="true">
                <div><span>Groq</span><b><i /></b><em>Limit reached</em></div>
                <div><span>Local Qwen</span><b><i /></b><em>Continues here</em></div>
              </div>
            </Scene>

            <Scene className="ld-parallel" title="Built side by side" text="Each agent works in its own copy, then the copies are combined.">
              <svg viewBox="0 0 320 130" aria-hidden="true">
                <path d="M10 65H80C110 65 110 25 140 25H190C220 25 220 65 250 65H310" />
                <path d="M80 65C110 65 110 105 140 105H190C220 105 220 65 250 65" />
                <path className="run" pathLength={100} d="M10 65H80C110 65 110 25 140 25H190C220 25 220 65 250 65H310" />
                <path className="run" pathLength={100} d="M10 65H80C110 65 110 105 140 105H190C220 105 220 65 250 65H310" />
                <circle cx="10" cy="65" r="6" /><circle cx="310" cy="65" r="6" />
                <text x="165" y="15">Frontend</text><text x="165" y="125">Backend</text>
              </svg>
            </Scene>

            <Scene className="ld-boss" title="You stay the boss" text="Read the exact change and the test results. Then approve it, or ask for something else.">
              <div className="ld-diff" aria-hidden="true">
                <code className="del">- return total - discount;</code>
                <code className="add">+ return Math.max(0, total - discount);</code>
                <p><span>3 of 3 tests passed</span><b>Approve</b></p>
              </div>
            </Scene>
          </div>
        </section>

        <section className="ld-final">
          <h2>What should your team build first?</h2>
          <button type="button" className="ld-cta ld-cta-lg" onClick={() => onOpenWorkspace("tasks")}>Start a project</button>
        </section>
      </main>

      <footer className="ld-footer">
        <span>Orbit Relay</span>
        {onReplayIntro && <button type="button" className="link-btn" onClick={onReplayIntro}>Replay intro</button>}
      </footer>
    </div>
  );
}
