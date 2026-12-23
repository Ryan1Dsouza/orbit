import { useCallback, useEffect, useRef, useState } from "react";
import { errorText, type ProjectRun, type WorkerCall } from "./projectTypes";
import { plainFile } from "./CodeView";
import { FileBrowser } from "./Workbench";
import type { StoredReviewFinding, StoredReviewSession, StoredReviewShare } from "./types";

export const CLAUDE_MESSAGE = "Use the relay-reviewer tools to list pending Relay reviews, review the newest one, and submit your findings. Then call relay_wait_for_next_review and do what it says until it tells you the review is finished.";
export const EDITOR_MESSAGE = "Use the relay-ide tools to list the pending Relay tasks, read the task brief, and submit your code as a proposal. Do not edit any files directly.";
/** The worker keeps this much of a shared change. */
const SHARE_LIMIT = 60_000;

function CopyMessage({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return <button type="button" className="btn" onClick={() => void navigator.clipboard.writeText(text).then(() => setDone(true)).catch(() => { })}>{done ? "Copied" : "Copy message"}</button>;
}

/** Code first and styles last, so a very large change loses the least important part. */
function forReview(diff: string): string {
  const parts = diff.split(/^(?=diff --git )/m);
  const styles = (p: string) => /^diff --git .*\.(?:css|svg|md)\s*$/m.test(p.split("\n")[0]!);
  return [...parts.filter((p) => !styles(p)), ...parts.filter(styles)].join("");
}
async function fingerprint(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(bytes.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

const LEVEL = { high: "Must fix", medium: "Should fix", low: "Minor", info: "Note" } as const;
const ORDER = ["high", "medium", "low", "info"] as const;

interface Problem { severity: keyof typeof LEVEL; file?: string | null; line?: number | null; message: string; evidence?: string }

function ProblemList({ problems }: { problems: readonly Problem[] }) {
  return (
    <ul className="helper-list">
      {problems.map((p, i) => (
        <li key={i}>
          <span className={`helper-level is-${p.severity}`}>{LEVEL[p.severity]}</span>
          <div>{p.file && <code>{p.file}{p.line ? `:${p.line}` : ""}</code>} {p.message}{p.evidence && <p className="helper-proof">{p.evidence}</p>}</div>
        </li>
      ))}
    </ul>
  );
}

/** What the team's own reviewer said about the finished change. */
export function TeamReview({ review, name, builtPart, open, busy, onFix }: {
  review: NonNullable<ProjectRun["review"]>; name: string;
  /** The reviewer also built some of the work. */ builtPart: boolean;
  /** How many problems still hold the merge back. */ open: number;
  busy: boolean; onFix?: () => void;
}) {
  const found = review.findings;
  // A stand-in's opinion does not hold work back, so it never says "must".
  const problems = (found ?? []).map((f): Problem => ({ severity: f.severity === "minor" ? "low" : review.advisory ? "medium" : "high", file: f.file, message: f.problem, evidence: f.evidence }))
    .sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity));
  const serious = problems.filter((p) => p.severity !== "low").length;
  const title = review.verdict === "approved" ? `${name} approves this change`
    : !found ? `${name} asks for changes`
    : review.advisory ? `${name} sees ${serious === 1 ? "a possible problem" : `${serious} possible problems`}`
    : `${name} found ${serious === 1 ? "a problem" : `${serious} problems`}`;
  return (
    <section className="helper" aria-label="Review by your team">
      <div className="helper-head">
        <div>
          <h3>{title}</h3>
          <p>{open > 0 ? "The tests pass, but the team has not fixed everything the reviewer found." : problems.length ? "Nothing here holds back the merge." : review.verdict === "approved" ? "Your team's reviewer read the change after the tests passed." : "Read the notes before you merge."}
            {builtPart && " This model also built part of the work, so the review is not independent."}
            {review.advisory && " Nobody on your team has the reviewer role, so this is only an opinion and may be wrong."}</p>
        </div>
      </div>
      {problems.length > 0 && <ProblemList problems={problems} />}
      {!found && <pre className="run-pre">{review.text}</pre>}
      {open > 0 && onFix && <button type="button" className="btn btn-primary" disabled={busy} onClick={onFix}>Ask the team to fix {open === 1 ? "it" : "them"}</button>}
    </section>
  );
}

/** A second opinion on one finished change. Claude Desktop reads it and answers; it cannot edit anything. */
export function ClaudeReview({ call, projectRoot, workflowId, goal, diff, busy = false, fixer = "the team", onFix, onSetUp }: {
  /** Who the problems go back to. */ fixer?: string;
  call: WorkerCall; projectRoot: string; workflowId: string; goal: string; diff: string; busy?: boolean;
  /** Sends the problems back to the team. Without it they are only shown. */
  onFix?: (problems: string) => void;
  onSetUp: () => void;
}) {
  const [connected, setConnected] = useState<boolean | null>(null);
  const [print, setPrint] = useState({ of: "", version: "" });
  /** Empty until the change on screen has its own fingerprint. */
  const version = print.of === diff ? print.version : "";
  const [known, setKnown] = useState<{ workflowId: string; share: StoredReviewShare | null; answer: StoredReviewFinding | null; session: StoredReviewSession | null } | null>(null);
  const { share, answer, session } = known?.workflowId === workflowId ? known : { share: null, answer: null, session: null };
  const [opened, setOpened] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const at = { projectRoot, workflowId };
    const [s, f] = await Promise.all([
      call<{ shares: StoredReviewShare[]; session: StoredReviewSession | null }>("review.share.list", at),
      call<{ findings: StoredReviewFinding[] }>("review.findings.list", at),
    ]);
    const newest = <T extends { createdAt: string }>(list: T[]) => [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
    const last = newest(s.shares.filter((x) => x.workflowId === workflowId && x.status !== "revoked"));
    setKnown({ workflowId, share: last, answer: last ? newest(f.findings.filter((x) => x.shareId === last.id)) : null, session: s.session ?? null });
  }, [call, projectRoot, workflowId]);

  const check = useCallback(() => call<{ configuredInFile: boolean }>("review.claude.configPreview").then((r) => setConnected(r.configuredInFile)).catch(() => setConnected(false)), [call]);
  useEffect(() => {
    setKnown(null);
    void check();
    void load().catch(() => { });
  }, [load, check]);
  useEffect(() => { void fingerprint(diff).then((v) => setPrint({ of: diff, version: v })); }, [diff]);

  const waiting = share?.status === "pending" && share.revisionHash === version;
  const goesOn = session !== null && !session.ended;
  useEffect(() => {
    if (!waiting && !goesOn) return;
    const t = setInterval(() => void load().catch(() => { }), 3_000);
    return () => clearInterval(t);
  }, [waiting, goesOn, load]);

  const text = forReview(diff);
  const ask = async (next = false) => {
    setSending(true);
    setError(null);
    try {
      if (!next && share?.status === "pending") await call("review.share.revoke", { shareId: share.id, projectRoot });
      const res = await call<{ ok: boolean; error?: string; claudeOpened?: boolean }>("review.share.create", {
        taskId: workflowId, workflowId, projectRoot, title: goal.slice(0, 120), revisionHash: version, diffText: text, ...(next ? { continueSession: true } : { openClaude: true }),
        contextSummary: `Goal: ${goal.slice(0, 2_000)}${next ? "\nThis is the next version after your last review. Check that the problems you reported are fixed, and look for new ones." : ""}${text.length > SHARE_LIMIT ? "\nThe change is larger than what can be shared, so its end is missing. Do not report missing files." : ""}`,
      });
      if (!res.ok) throw new Error(res.error ?? "The change could not be shared.");
      setOpened(res.claudeOpened !== false);
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };

  // Claude asked for the next version, so it goes there without another click.
  const sentVersion = useRef("");
  useEffect(() => {
    const at = `${workflowId} ${version}`;
    if (!version || !diff.trim() || busy || sending || !goesOn || !session?.waiting || session.pending || share?.revisionHash === version || sentVersion.current === at) return;
    sentVersion.current = at;
    void ask(true);
  });
  const stopWaiting = () => void call("review.share.revoke", { stopWaitingFor: workflowId }).then(load).catch((err: unknown) => setError(errorText(err)));
  /** This version is one that Claude gets without a new message. */
  const following = waiting && goesOn && session.reviews > 0;
  const missed = following && !session.delivered && !session.waiting;

  const current = answer !== null && share?.revisionHash === version;
  const problems = [...(answer?.findings ?? [])].sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity));
  const toFix = problems.filter((p) => p.severity === "high" || p.severity === "medium");
  const who = answer?.isClaudeClient === false ? answer.reviewerClient : "Claude";
  return (
    <section className="helper" aria-label="Second opinion from Claude">
      <div className="helper-head">
        <div>
          <h3>{answer && current ? (answer.verdict === "approved" ? `${who} approves this change` : toFix.length ? `${who} found ${toFix.length === 1 ? "a problem" : `${toFix.length} problems`}` : `${who} has comments`) : missed ? "Claude stopped waiting" : following ? "Claude is checking the new version" : waiting ? "Waiting for Claude" : "Get a second opinion"}</h3>
          <p>{answer && current ? answer.summary
            : missed ? "It did not get the new version. Ask it again to have this checked."
            : following ? "You don't need to press Send again. The answer appears here by itself."
            : waiting ? (opened ? "Claude Desktop is open with the message ready. Press Send there. The answer appears here by itself." : "Claude Desktop could not be opened. Open it yourself and send this message. The answer appears here by itself.")
            : answer ? "The work has changed since Claude looked at it."
            : connected === false ? "Claude Desktop can check this change for mistakes. Connect it once to use it."
            : "Claude Desktop checks this change for mistakes. It can only read it."}</p>
        </div>
        {current && goesOn && session.waiting ? <button type="button" className="btn btn-ghost" onClick={stopWaiting}>Stop waiting</button>
          : waiting && !missed ? <button type="button" className="btn btn-ghost" onClick={() => void call("review.share.revoke", { shareId: share.id, projectRoot }).then(load).catch((err: unknown) => setError(errorText(err)))}>Cancel</button>
          : connected === false ? <span className="helper-actions"><button type="button" className="btn" onClick={onSetUp}>Connect Claude</button><button type="button" className="btn btn-ghost" onClick={() => void check()}>Check again</button></span>
          : <button type="button" className="btn" disabled={sending || busy || !version || !diff.trim()} onClick={() => void ask()}>{sending ? "Opening Claude…" : answer ? "Ask again" : "Ask Claude"}</button>}
      </div>
      {waiting && !following && !opened && <CopyMessage text={CLAUDE_MESSAGE} />}
      {current && problems.length > 0 && <ProblemList problems={problems} />}
      {current && toFix.length > 0 && onFix && (
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => onFix(toFix.map((p) => `${p.file ? `${p.file}${p.line ? `:${p.line}` : ""}: ` : ""}${p.message}`).join("\n"))}>Ask {fixer} to fix {toFix.length === 1 ? "it" : "them"}</button>
      )}
      {current && goesOn && session.waiting && <p className="hint" role="status">Claude is waiting for the next version and checks it by itself. You don't need to press Send again.</p>}
      {current && session?.ended === "limit" && <p className="hint">Claude has checked {session.reviews} versions and stopped. Press Ask again to go on.</p>}
      {current && session?.ended === "quiet" && <p className="hint">Claude stopped waiting because nothing changed for 10 minutes. Press Ask again to go on.</p>}
      {text.length > SHARE_LIMIT && !current && <p className="hint">This change is large, so Claude sees the first part. Style files are left out first.</p>}
      {error && <div className="notice notice-err" role="alert">{error}</div>}
    </section>
  );
}

export interface EditorShare { id: string; workflowId: string; title: string; status: string; projectRoot: string }
export interface EditorProposal { id: string; shareId: string; clientName: string; summary: string; proposedFiles: { relPath: string }[]; status: string }

/** Work that an app outside Relay is doing or has sent back. Shows nothing when there is none. */
export function EditorWork<P extends EditorProposal>({ call, live, openId, shares, runs, proposals, onReview, onStop, onRemove }: {
  call: WorkerCall; /** Code being written, by share. */ live: Record<string, Record<string, string>>;
  /** The proposal that is open below. */ openId: string | null;
  shares: readonly EditorShare[]; runs: Record<string, { state: string; detail: string }>; proposals: readonly P[];
  onReview: (p: P) => void; onStop: (s: EditorShare) => void; onRemove: (s: EditorShare) => void;
}) {
  const active = shares.filter((s) => s.status === "pending" || (s.status === "proposal_received" && proposals.some((p) => p.shareId === s.id && p.status !== "rejected"))).slice(0, 3);
  return (
    <>
      {active.map((s) => {
        const p = proposals.find((x) => x.shareId === s.id && x.status !== "rejected");
        const run = runs[s.id];
        const files = p?.proposedFiles.length ?? 0;
        return (
          <section key={s.id} className="helper" aria-label={`Editor work: ${s.title}`}>
            <div className="helper-head">
              <div>
                <h3>{p ? `${run ? "Antigravity" : "Your editor"} finished: ${files === 1 ? "1 file" : `${files} files`} to check` : run?.state === "running" ? "Antigravity is working" : run ? "Antigravity stopped" : "Waiting for your editor"}</h3>
                <p className="helper-task">{s.title}</p>
                <p role="status">{p ? p.summary : run ? run.detail : "Open the agent chat in your editor and send this message. Its code appears here by itself."}</p>
                {p && <p className="helper-files">{p.proposedFiles.slice(0, 6).map((f) => <code key={f.relPath}>{f.relPath}</code>)}{files > 6 && ` and ${files - 6} more`}</p>}
              </div>
              <span className="helper-actions">
                {p ? <button type="button" className="btn btn-primary" disabled={openId === p.id} onClick={() => onReview(p)}>{openId === p.id ? "Shown below" : "Check the changes"}</button> : !run && <CopyMessage text={EDITOR_MESSAGE} />}
                {run?.state === "running" ? <button type="button" className="btn btn-ghost" onClick={() => onStop(s)}>Stop</button> : <button type="button" className="btn btn-ghost" onClick={() => onRemove(s)}>Remove</button>}
              </span>
            </div>
            {!p && run?.state === "running" && Object.keys(live[s.id] ?? {}).length > 0 && (
              <FileBrowser call={call} root={s.projectRoot} version={s.id} writing={Object.keys(live[s.id]!).at(-1)!}
                changes={Object.entries(live[s.id]!).map(([path, text], i, all) => ({ path, state: i === all.length - 1 ? "writing" as const : "checking" as const, code: plainFile(path, text) }))} />
            )}
          </section>
        );
      })}
    </>
  );
}
