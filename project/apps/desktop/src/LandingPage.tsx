import { useState } from "react";

type StageId = "assign" | "build" | "ship";

interface CrewMember {
  id: string;
  role: string;
  job: string;
  badge: string;
  tone: "idle" | "active" | "done";
}

interface StageView {
  id: StageId;
  tab: string;
  prompt: string;
  caption: string;
  status: string;
  statusTone: "ok" | "warn" | "blue";
  crew: CrewMember[];
}

const STAGES: StageView[] = [
  {
    id: "assign",
    tab: "1. Give a task",
    prompt: "“Build my checkout discount feature and test it.”",
    caption: "One prompt splits into clear roles automatically.",
    status: "Briefing team",
    statusTone: "blue",
    crew: [
      { id: "brain", role: "Brain", job: "Plans steps", badge: "Planning", tone: "active" },
      { id: "builder", role: "Builder", job: "Writes code", badge: "Ready", tone: "idle" },
      { id: "reviewer", role: "Reviewer", job: "Reviews work", badge: "Ready", tone: "idle" },
      { id: "tester", role: "Tester", job: "Runs checks", badge: "Ready", tone: "idle" },
    ],
  },
  {
    id: "build",
    tab: "2. Team builds",
    prompt: "“Build my checkout discount feature and test it.”",
    caption: "Agents work side by side and hand off cleanly.",
    status: "Team working",
    statusTone: "warn",
    crew: [
      { id: "brain", role: "Brain", job: "Plan ready", badge: "Done", tone: "done" },
      { id: "builder", role: "Builder", job: "Coding now", badge: "Building", tone: "active" },
      { id: "reviewer", role: "Reviewer", job: "Checking diff", badge: "Reviewing", tone: "active" },
      { id: "tester", role: "Tester", job: "Standing by", badge: "Next", tone: "idle" },
    ],
  },
  {
    id: "ship",
    tab: "3. Ready to ship",
    prompt: "“Build my checkout discount feature and test it.”",
    caption: "All checks passed. You approve with one click.",
    status: "Ready for you",
    statusTone: "ok",
    crew: [
      { id: "brain", role: "Brain", job: "Plan complete", badge: "Done", tone: "done" },
      { id: "builder", role: "Builder", job: "Code written", badge: "Done", tone: "done" },
      { id: "reviewer", role: "Reviewer", job: "Approved", badge: "Done", tone: "done" },
      { id: "tester", role: "Tester", job: "Tests passed", badge: "Verified", tone: "done" },
    ],
  },
];

const TOOLS = [
  "Ollama",
  "OpenCode",
  "Claude Desktop",
  "Antigravity IDE",
  "Groq",
  "Gemini",
  "Codex CLI",
  "Claude Code",
];

export interface LandingPageProps {
  onOpenWorkspace: (initialView?: "tasks" | "team" | "history") => void;
  onReplayIntro?: () => void;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  inTauri: boolean;
}

export function LandingPage({
  onOpenWorkspace,
  onReplayIntro,
  theme,
  onToggleTheme,
  inTauri,
}: LandingPageProps) {
  const [stageIndex, setStageIndex] = useState(1);
  const stage = STAGES[stageIndex]!;

  return (
    <div className="wf-landing">
      {/* Full-width top navigation bar */}
      <header className="wf-header">
        <div className="wf-header-inner">
          <button
            type="button"
            className="brand"
            onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
          >
            <span className="brand-mark">O</span>
            <span>Orbit</span>
          </button>

          <nav className="wf-nav" aria-label="Landing">
            <a href="#team" className="wf-nav-link">Your team</a>
            <a href="#tools" className="wf-nav-link">Tools</a>
            <button
              type="button"
              className="wf-nav-link"
              onClick={() => onOpenWorkspace("team")}
            >
              Configure
            </button>
          </nav>

          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              className="theme-toggle"
              onClick={onToggleTheme}
              aria-label={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
              title={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
            >
              {theme === "light" ? "☾" : "☀"}
            </button>
            <button
              type="button"
              className="wf-cta-pill"
              onClick={() => onOpenWorkspace("tasks")}
            >
              {inTauri ? "Open app" : "Hire a team"}
            </button>
          </div>
        </div>
      </header>

      <main className="wf-main">
        {/* Full-width asymmetric split hero */}
        <section className="wf-hero">
          <div className="wf-hero-copy">
            <div className="wf-kicker">
              <span className="dot dot-green" />
              <span>Your AI engineering team</span>
            </div>

            <h1 className="wf-h1">
              Hire an <em>AI team</em> to build your project.
            </h1>

            <p className="wf-lead">
              Give one task. A full crew of agents plans, builds, reviews, and tests it for you.
            </p>

            <div className="wf-hero-cta">
              <button
                type="button"
                className="wf-cta-pill wf-cta-lg"
                onClick={() => onOpenWorkspace("tasks")}
              >
                Start a project
                <span aria-hidden="true">→</span>
              </button>
              <button
                type="button"
                className="wf-ghost-link"
                style={{ border: "none", background: "transparent", font: "inherit", cursor: "pointer" }}
                onClick={() => onOpenWorkspace("team")}
              >
                Meet the team
              </button>
            </div>
          </div>

          {/* Interactive Team Stage filling right column */}
          <div className="wf-stage" aria-label="Interactive AI team preview">
            <div className="wf-stage-head">
              <div className="wf-stage-tabs" role="tablist" aria-label="Project stages">
                {STAGES.map((s, idx) => (
                  <button
                    key={s.id}
                    type="button"
                    role="tab"
                    aria-selected={idx === stageIndex}
                    className={`wf-stage-tab ${idx === stageIndex ? "wf-stage-tab-on" : ""}`}
                    onClick={() => setStageIndex(idx)}
                  >
                    {s.tab}
                  </button>
                ))}
              </div>
              <span
                className={`badge ${
                  stage.statusTone === "ok"
                    ? "badge-ok"
                    : stage.statusTone === "warn"
                      ? "badge-warn"
                      : "badge-blue"
                }`}
              >
                {stage.status}
              </span>
            </div>

            <div className="wf-stage-canvas">
              <div className="wf-prompt-bar">
                <span className="wf-prompt-text">{stage.prompt}</span>
              </div>

              <div className="wf-crew-grid">
                {stage.crew.map((member, idx) => (
                  <div key={member.id} className={`wf-crew-card wf-crew-${member.tone}`}>
                    <div className="wf-crew-top">
                      <span className={`wf-crew-avatar wf-av-${idx}`}>
                        {member.role[0]}
                      </span>
                      <span
                        className={`dot ${
                          member.tone === "done"
                            ? "dot-green"
                            : member.tone === "active"
                              ? "dot-blue"
                              : ""
                        }`}
                      />
                    </div>
                    <div className="wf-crew-name">{member.role}</div>
                    <div className="wf-crew-job">{member.job}</div>
                    <span className="wf-crew-badge">{member.badge}</span>
                  </div>
                ))}
              </div>

              <div className="wf-stage-foot">
                <span>{stage.caption}</span>
                <span className="mono">4 agents · 1 goal</span>
              </div>
            </div>
          </div>
        </section>

        {/* Full-width horizontal tools band */}
        <section id="tools" className="wf-tools" aria-label="Supported tools">
          <span className="wf-tools-label">Plug in your favorite agents</span>
          <div className="wf-tools-row">
            {TOOLS.map((tool) => (
              <span key={tool} className="wf-tool-chip">
                {tool}
              </span>
            ))}
          </div>
        </section>

        {/* Full-width 4-column visual showcase */}
        <section id="team" className="wf-grid-section">
          <div className="wf-section-head">
            <h2 className="wf-h2">
              A whole team, <em>minus</em> the chaos.
            </h2>
            <p className="wf-section-sub">
              One calm workspace to brief, supervise, and ship.
            </p>
          </div>

          <div className="wf-bento">
            <article className="wf-card wf-card-sage">
              <div className="wf-art">
                <div className="wf-mini-avatars">
                  <span className="wf-crew-avatar wf-av-0">B</span>
                  <span className="wf-crew-avatar wf-av-1">D</span>
                  <span className="wf-crew-avatar wf-av-2">R</span>
                  <span className="wf-crew-avatar wf-av-3">T</span>
                  <span className="wf-avatar-more">+ more</span>
                </div>
              </div>
              <div className="wf-card-copy">
                <h3>One full crew</h3>
                <p>Planners, builders, reviewers, and testers working together.</p>
              </div>
            </article>

            <article className="wf-card wf-card-warm">
              <div className="wf-art">
                <div className="wf-swap">
                  <span className="wf-chip-muted">Paused</span>
                  <span className="wf-swap-arrow">→</span>
                  <span className="wf-chip-emerald">Backup steps in</span>
                </div>
              </div>
              <div className="wf-card-copy">
                <h3>Work never stops</h3>
                <p>If one agent pauses or hits a limit, another takes over.</p>
              </div>
            </article>

            <article className="wf-card wf-card-sky">
              <div className="wf-art">
                <div className="wf-branches">
                  <span className="wf-branch-main">Your project · safe</span>
                  <div className="wf-branch-forks">
                    <span className="wf-branch-wt">Agent A</span>
                    <span className="wf-branch-wt">Agent B</span>
                  </div>
                </div>
              </div>
              <div className="wf-card-copy">
                <h3>Parallel building</h3>
                <p>Multiple agents build separate tasks at the same time.</p>
              </div>
            </article>

            <article className="wf-card wf-card-sand">
              <div className="wf-art">
                <div className="wf-approve-mini">
                  <span className="wf-diff-badge-add">Tests pass</span>
                  <span className="wf-approve-btn">Approve</span>
                </div>
              </div>
              <div className="wf-card-copy">
                <h3>You stay the boss</h3>
                <p>Every change is checked and waits for your okay.</p>
              </div>
            </article>
          </div>
        </section>

        {/* Full-width split final CTA band */}
        <section className="wf-final">
          <div>
            <h2 className="wf-final-h2">
              Ready to hire your <em>team?</em>
            </h2>
            <p className="wf-final-sub">
              One task in. A full crew of agents out.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-light btn-lg"
            style={{ borderRadius: 999, padding: "13px 28px" }}
            onClick={() => onOpenWorkspace("tasks")}
          >
            Start a project →
          </button>
        </section>
      </main>

      <footer className="wf-footer">
        <div className="wf-footer-inner">
          <span>Orbit · Relay</span>
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
            {onReplayIntro && (
              <button type="button" className="link-btn" style={{ fontSize: 12 }} onClick={onReplayIntro}>
                Replay intro
              </button>
            )}
            <span>One task. A full team of agents.</span>
          </div>
        </div>
      </footer>
    </div>
  );
}
