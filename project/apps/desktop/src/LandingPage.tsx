import { useState } from "react";
import { TeamSimulation } from "./TeamSimulation";

const IDEAS = [
  ["Habit tracker", "A habit tracker where I can add habits, mark them done each day and see my streak."],
  ["Quiz game", "A quiz game with ten questions, a timer and a final score."],
  ["Expense log", "A page where I can add expenses, group them by category and see the monthly total."],
] as const;

export interface LandingPageProps {
  /** Opens the workspace, with the goal already filled in when there is one. */
  onStart: (goal: string) => void;
  onReplayIntro?: () => void;
  theme: "light" | "dark";
  onToggleTheme: () => void;
}

/** One screen: say what you want on the left, see how the team would work on it on the right. */
export function LandingPage({ onStart, onReplayIntro, theme, onToggleTheme }: LandingPageProps) {
  const [goal, setGoal] = useState("");
  const otherTheme = theme === "light" ? "dark" : "light";

  return (
    <div className="ld">
      <header className="ld-header">
        <span className="brand"><span className="brand-mark">R</span><span>Relay</span></span>
        <div className="ld-header-end">
          <button type="button" className="theme-toggle" onClick={onToggleTheme} aria-label={`Switch to ${otherTheme} mode`} title={`Switch to ${otherTheme} mode`}>
            {theme === "light" ? "☾" : "☀"}
          </button>
          <button type="button" className="btn" onClick={() => onStart("")}>Open workspace</button>
        </div>
      </header>

      <main className="ld-hero">
        <form className="ld-ask" onSubmit={(e) => { e.preventDefault(); onStart(goal.trim()); }}>
          <h1><label htmlFor="ld-goal">What do you want to build?</label></h1>
          <p>A team of AI agents plans it, writes it and tests it while you watch.</p>
          <div className="ld-box">
            <textarea id="ld-goal" rows={3} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="Describe it in a sentence or two" onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && goal.trim()) {
                e.preventDefault();
                onStart(goal.trim());
              }
            }} />
            <button type="submit" className="ld-cta" disabled={!goal.trim()}>Continue</button>
          </div>
          <div className="ld-ideas" role="group" aria-label="Example ideas">
            {IDEAS.map(([name, text]) => <button key={name} type="button" onClick={() => setGoal(text)}>{name}</button>)}
          </div>
        </form>
        <TeamSimulation />
      </main>

      <footer className="ld-footer">
        <span>Works with Ollama, OpenCode, Groq, Gemini, Codex, Claude and Antigravity.</span>
        {onReplayIntro && <button type="button" className="link-btn" onClick={onReplayIntro}>Replay intro</button>}
      </footer>
    </div>
  );
}
