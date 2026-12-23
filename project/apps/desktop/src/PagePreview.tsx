import { useEffect, useRef, useState } from "react";
import { errorText, isWorking, type RunStatus, type WorkerCall } from "./projectTypes";

interface Look { url: string | null; version: string; from: "task" | "combined" | "project" | null; app: boolean; canStart: boolean }
const FROM = { task: "This is a draft. The team is still changing it.", combined: "This is the team's combined work. It is not in your project yet.", project: "This is the version in your project." };

/** The page the team is making, reloaded whenever its files change. */
export function PagePreview({ call, runId, status, expected, server, onPage }: { call: WorkerCall; runId: string; status: RunStatus; /** Hears whether there is a page to show. */ onPage: (has: boolean) => void; /** The plan includes a page. */ expected: boolean; /** The page needs the project's own server to work fully. */ server: boolean }) {
  const [look, setLook] = useState<Look | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = useRef(runId);
  shown.current = runId;
  const working = isWorking(status);

  useEffect(() => {
    let gone = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const again = async () => {
      const next = await call<Look>("project.look", { runId }).catch(() => null);
      if (gone) return;
      if (next) setLook((now) => (now && JSON.stringify(now) === JSON.stringify(next) ? now : next));
      if (working) timer = setTimeout(() => void again(), 1_500);
    };
    void again();
    return () => {
      gone = true;
      if (timer) clearTimeout(timer);
    };
  }, [call, runId, working, status]);

  const ask = async (extra: { start?: true; open?: true }) => {
    setBusy(true);
    setError(null);
    try {
      const next = await call<Look>("project.look", { runId, ...extra });
      if (shown.current === runId) setLook(next);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const has = Boolean(look?.url || look?.canStart);
  useEffect(() => onPage(has), [onPage, has]);

  if (!has && !expected) return null;
  return (
    <section className="page-preview" aria-label="Preview">
      <header>
        <strong>Preview</strong>
        <span>{look?.app ? "The whole app is running from the team's combined work." : look?.from ? `${FROM[look.from]}${server && look.from !== "project" ? " Its server is not running, so saving and loading will not work here." : ""}` : ""}</span>
        {look?.canStart && !look.app && <button type="button" className="btn" disabled={busy} onClick={() => void ask({ start: true })}>{busy ? "Starting…" : "Start the whole app"}</button>}
        {look?.url && <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void ask({ open: true })}>Open in browser</button>}
      </header>
      {error && <div className="notice notice-err" role="alert">{error}</div>}
      {look?.url
        // Written by a model: it may run its own scripts at its own address, but cannot move this window or open others.
        ? <iframe title="The page the team is making" src={`${look.url}?v=${look.version}`} sandbox="allow-scripts allow-same-origin allow-forms" referrerPolicy="no-referrer" />
        : <p className="page-empty">{look?.canStart ? "The tests passed. Start the app to try it here." : working ? "Your page appears here as soon as the team writes it." : "There is no page to show yet."}</p>}
    </section>
  );
}
