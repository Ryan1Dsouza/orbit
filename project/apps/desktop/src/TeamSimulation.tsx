import { useEffect, useState } from "react";

const CREW = [
  { name: "Planner", idle: "Waiting for a goal" },
  { name: "Builder", idle: "Waiting for the plan" },
  { name: "Reviewer", idle: "Waiting for code" },
  { name: "Tester", idle: "Waiting for review" },
] as const;

/** One beat per state of the example run. `at` is who holds the work. */
const BEATS: { at: number; says: string; ms: number }[] = [
  { at: 0, says: "Reading the goal", ms: 1400 },
  { at: 0, says: "Split into 2 tasks", ms: 1800 },
  { at: 1, says: "Writing discount.mjs", ms: 1100 },
  { at: 1, says: "Writing discount.mjs", ms: 1500 },
  { at: 2, says: "Reading the change", ms: 1500 },
  { at: 2, says: "Found a problem", ms: 2800 },
  { at: 1, says: "Fixing line 2", ms: 2200 },
  { at: 2, says: "Approved the fix", ms: 1500 },
  { at: 3, says: "Running 3 tests", ms: 900 },
  { at: 3, says: "Running 3 tests", ms: 900 },
  { at: 3, says: "3 of 3 passed", ms: 1300 },
  { at: 3, says: "3 of 3 passed", ms: 7000 },
];
const LAST = BEATS.length - 1;
const TESTS = ["6000 minus 1500 is 4500", "5000 minus 5000 is 0", "1000 minus 5000 is 0"];

/** A scripted example of a run: plan, build, review, repair, test, then the person's approval. */
export function TeamSimulation() {
  const [still] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [beat, setBeat] = useState(still ? LAST : 0);
  const [playing, setPlaying] = useState(!still);
  const [approved, setApproved] = useState(false);

  useEffect(() => {
    if (!playing) return;
    const timer = setTimeout(() => {
      setApproved(false);
      setBeat((b) => (b === LAST ? 0 : b + 1));
    }, approved ? 3200 : BEATS[beat]!.ms);
    return () => clearTimeout(timer);
  }, [beat, playing, approved]);

  const { at, says } = BEATS[beat]!;
  const planned = beat >= 1;
  const coded = beat >= 3;
  const flagged = beat === 5;
  const fixed = beat >= 6;
  const testsDone = Math.max(0, Math.min(3, beat - 7));

  const line = (id: string) => {
    if (id === "Planner") return at === 0 ? says : "Split into 2 tasks";
    if (id === "Builder") return at === 1 ? says : beat < 2 ? CREW[1].idle : fixed ? "Fixed line 2" : "Wrote discount.mjs";
    if (id === "Reviewer") return at === 2 ? says : beat < 4 ? CREW[2].idle : beat === 6 ? "Waiting for the fix" : "Approved the fix";
    return at === 3 ? says : CREW[3].idle;
  };

  return (
    <div className="sim" role="group" aria-label="Example of a team run">
      <div className="sim-head">
        <p><span>Example goal</span>Add a checkout discount and test it</p>
        <button type="button" onClick={() => setPlaying((p) => !p)}>{playing ? "Pause" : "Play"}</button>
      </div>

      <ol className="sim-track" style={{ "--at": at } as React.CSSProperties}>
        <li className="sim-baton" aria-hidden="true" />
        {CREW.map((c, i) => (
          <li key={c.name} className={i === at ? "is-now" : line(c.name) === c.idle ? "" : "is-done"}>
            <i aria-hidden="true" />
            <strong>{c.name}</strong>
            <span>{line(c.name)}</span>
          </li>
        ))}
      </ol>

      <div className="sim-work">
        <div className={`sim-code ${flagged ? "is-flagged" : ""}`}>
          <p>discount.mjs</p>
          <pre>
            <span className={coded ? "is-in" : ""}>{"export function finalTotal(total, discount) {"}</span>
            <span className={`${coded ? "is-in" : ""} ${flagged ? "is-bad" : fixed ? "is-good" : ""}`} key={fixed ? "fixed" : "first"}>
              {fixed ? "  return Math.max(0, total - discount);" : "  return total - discount;"}
            </span>
            <span className={coded ? "is-in" : ""}>{"}"}</span>
          </pre>
          <p className={`sim-note ${flagged ? "is-in" : ""}`}>
            {flagged && <><strong>Reviewer</strong> A discount bigger than the total goes below zero.</>}
          </p>
        </div>

        <div className="sim-side">
          <p>Tasks</p>
          <ul>
            <li className={planned ? (fixed ? "is-ok" : "is-in") : ""}>Discount rule</li>
            <li className={planned ? (testsDone === 3 ? "is-ok" : "is-in") : ""}>Tests for it</li>
          </ul>
          <p>Tests</p>
          <ul>
            {TESTS.map((t, i) => <li key={t} className={i < testsDone ? "is-ok" : beat >= 8 ? "is-in" : ""}>{t}</li>)}
          </ul>
        </div>
      </div>

      <div className={`sim-foot ${beat === LAST ? "is-ready" : ""}`}>
        <span>{approved ? "Merged into your project." : beat === LAST ? "Everything passed. Your turn." : "Your project stays untouched until you approve."}</span>
        <button type="button" disabled={beat !== LAST || approved} onClick={() => setApproved(true)}>{approved ? "Approved" : "Approve"}</button>
      </div>
    </div>
  );
}
