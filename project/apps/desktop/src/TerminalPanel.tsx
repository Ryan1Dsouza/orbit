import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";

export interface PtySessionInfo {
  sessionId: string;
  taskId: string;
  projectRoot: string | null;
  worktreeId: string | null;
  worktreePath: string;
  role: string;
  provider: string;
  modelId: string;
  executable: string;
  pid: number | null;
  status: string;
  controlMode: "automated" | "human_takeover";
  fenceToken: number;
  attached: boolean;
  isLive: boolean;
  cols: number;
  rows: number;
  exitCode: number | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

interface PtyOutputEvent {
  sessionId: string;
  data: string;
  seq: number;
}

interface PtyReattachResponse {
  info: PtySessionInfo;
  scrollback: string;
  isLive: boolean;
}

interface TerminalPanelProps {
  session: PtySessionInfo;
  onTakeover: (session: PtySessionInfo) => Promise<void>;
  onResume: (session: PtySessionInfo) => Promise<void>;
  onDetach: (sessionId: string) => Promise<void>;
  onStop: (sessionId: string) => Promise<void>;
  onCheckTests?: (session: PtySessionInfo) => Promise<void>;
}

/**
 * Embedded @xterm/xterm + FitAddon view bound strictly to a single Rust ConPTY session.
 * Keyboard input is forwarded ONLY when `controlMode === "human_takeover"`.
 */
export function TerminalPanel({
  session,
  onTakeover,
  onResume,
  onDetach,
  onStop,
  onCheckTests,
}: TerminalPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const controlModeRef = useRef(session.controlMode);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    controlModeRef.current = session.controlMode;
  }, [session.controlMode]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !isTauri()) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12.5,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      theme: {
        background: "#1c1b18",
        foreground: "#f4f1ea",
        cursor: "#e0b36c",
        selectionBackground: "#444038",
      },
      scrollback: 2000,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);
    termRef.current = term;

    let cancelled = false;
    let unlistenOut: (() => void) | undefined;

    const syncSize = () => {
      try {
        fitAddon.fit();
        if (term.cols >= 20 && term.rows >= 5) {
          void invoke("pty_resize", {
            sessionId: session.sessionId,
            cols: term.cols,
            rows: term.rows,
          }).catch(() => {});
        }
      } catch {
        // Container hidden or collapsed.
      }
    };

    // Reattach with bounded redacted scrollback so view switches never lose live session output.
    void invoke<PtyReattachResponse>("pty_reattach", { sessionId: session.sessionId })
      .then((res) => {
        if (cancelled) return;
        if (res.scrollback) term.write(res.scrollback);
        if (!res.isLive) {
          term.writeln("\r\n[session exited — relaunch required to run new commands; no edits replayed]");
        }
        syncSize();
      })
      .catch((err) => {
        if (!cancelled) setNotice(err instanceof Error ? err.message : String(err));
      });

    void listen<PtyOutputEvent>("relay://pty-output", (ev) => {
      if (cancelled || !ev.payload || ev.payload.sessionId !== session.sessionId) return;
      term.write(ev.payload.data);
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlistenOut = fn;
      })
      .catch(() => {});

    const dataDisposable = term.onData((data) => {
      if (controlModeRef.current !== "human_takeover") {
        setNotice("Click Takeover before sending keyboard input to this session.");
        return;
      }
      setNotice(null);
      void invoke("pty_write_input", {
        sessionId: session.sessionId,
        data,
      }).catch((err) => {
        setNotice(err instanceof Error ? err.message : String(err));
      });
    });

    const ro = new ResizeObserver(() => syncSize());
    ro.observe(el);

    return () => {
      cancelled = true;
      ro.disconnect();
      dataDisposable.dispose();
      unlistenOut?.();
      term.dispose();
      termRef.current = null;
    };
  }, [session.sessionId]);

  const isTakeover = session.controlMode === "human_takeover";

  return (
    <div className="mcp-card" style={{ marginTop: 8 }}>
      <div className="diff-head" style={{ flexWrap: "wrap", gap: 6 }}>
        <div>
          <strong>
            {session.role} · {session.provider}/{session.modelId}
          </strong>{" "}
          <span className="hint mono" style={{ fontSize: 11.5 }}>
            ({session.sessionId}{session.pid ? ` · pid ${session.pid}` : ""})
          </span>{" "}
          <span
            className={`badge ${
              isTakeover
                ? "badge-warn"
                : session.isLive
                  ? "badge-ok"
                  : session.status === "stopped"
                    ? ""
                    : "badge-err"
            }`}
          >
            {isTakeover ? "human takeover" : session.status}
          </span>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {session.isLive && !isTakeover && (
            <button type="button" className="btn" onClick={() => void onTakeover(session)}>
              Takeover
            </button>
          )}
          {session.isLive && isTakeover && (
            <button type="button" className="btn btn-primary" onClick={() => void onResume(session)}>
              Resume (reconcile diff)
            </button>
          )}
          <button type="button" className="btn btn-ghost" onClick={() => void onDetach(session.sessionId)}>
            Detach
          </button>
          {onCheckTests && (
            <button type="button" className="btn btn-ghost" onClick={() => void onCheckTests(session)}>
              Run tests
            </button>
          )}
          {session.isLive && (
            <button type="button" className="btn btn-danger" onClick={() => void onStop(session.sessionId)}>
              Stop
            </button>
          )}
        </div>
      </div>
      <div className="hint" style={{ fontSize: 11.5, marginTop: 2 }}>
        Worktree: <span className="mono">{session.worktreePath}</span> · {session.cols}×{session.rows} ·{" "}
        {isTakeover ? "Keyboard routed ONLY to this session (automation fenced)" : "Read-only until Takeover"}
      </div>
      {notice && <div className="hint" style={{ color: "var(--warn)", marginTop: 4 }}>{notice}</div>}
      <div
        ref={containerRef}
        style={{
          marginTop: 6,
          height: 240,
          width: "100%",
          borderRadius: 6,
          overflow: "hidden",
          background: "#1c1b18",
          padding: 4,
        }}
      />
    </div>
  );
}
