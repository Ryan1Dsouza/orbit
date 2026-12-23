import { useEffect, useState } from "react";
import { errorText, type WorkerCall } from "./projectTypes";

interface Needs { git: boolean; ollama: boolean; model: boolean; modelName: string; download: { state: "idle" | "running" | "failed"; percent: number; detail: string } }

/** Shown only while this computer is missing something a team needs. */
export function FirstRun({ call }: { call: WorkerCall }) {
  const [needs, setNeeds] = useState<Needs | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ready = needs !== null && needs.git && needs.ollama && needs.model;
  const downloading = needs?.download.state === "running";

  useEffect(() => {
    if (ready) return;
    let gone = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const look = async () => {
      const next = await call<Needs>("project.needs").catch(() => null);
      if (gone) return;
      if (next) setNeeds(next);
      timer = setTimeout(() => void look(), next?.download.state === "running" ? 1_000 : 5_000);
    };
    void look();
    return () => {
      gone = true;
      if (timer) clearTimeout(timer);
    };
  }, [call, ready]);

  if (!needs || ready) return null;
  const run = (method: string, params?: Record<string, unknown>) => {
    setError(null);
    call(method, params).catch((err: unknown) => setError(errorText(err)));
  };
  return (
    <section className="first-run" aria-label="Get this computer ready">
      <h2>Get this computer ready</h2>
      <p>Relay needs three free things. You set them up once.</p>
      <ol>
        <li className={needs.git ? "is-ready" : ""}>
          <div><strong>Git</strong><span>{needs.git ? "Ready" : "Keeps each teammate's work in its own copy. After installing it, close Relay and open it again."}</span></div>
          {!needs.git && <button type="button" className="btn" onClick={() => run("project.getTool", { tool: "git" })}>Download Git</button>}
        </li>
        <li className={needs.ollama ? "is-ready" : ""}>
          <div><strong>Ollama</strong><span>{needs.ollama ? "Ready" : "Runs the planner on this computer, without usage limits. If you already have it, start it."}</span></div>
          {!needs.ollama && <button type="button" className="btn" onClick={() => run("project.getTool", { tool: "ollama" })}>Download Ollama</button>}
        </li>
        <li className={needs.model ? "is-ready" : ""}>
          <div>
            <strong>Qwen, the planner</strong>
            <span>{needs.model ? "Ready" : downloading ? `Downloading, ${needs.download.percent}%` : needs.download.state === "failed" ? needs.download.detail : needs.ollama ? "A download of about 3.4 GB." : "Available once Ollama is running."}</span>
            {downloading && <progress max={100} value={needs.download.percent} aria-label="Model download" />}
          </div>
          {!needs.model && !downloading && <button type="button" className="btn" disabled={!needs.ollama} onClick={() => run("project.getModel")}>Download Qwen</button>}
        </li>
      </ol>
      {error && <div className="notice notice-err" role="alert">{error}</div>}
    </section>
  );
}
