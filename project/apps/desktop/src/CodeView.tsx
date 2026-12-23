import { useEffect, useRef, type ReactNode } from "react";

interface Line { kind: "add" | "del" | "same" | "gap"; no: number | null; text: string }
export interface CodeFile { path: string; isNew: boolean; added: number; removed: number; lines: Line[] }

/** Reads a git diff into one entry per file. Nothing is invented: what is not in the diff is not shown. */
export function parseDiff(diff: string): CodeFile[] {
  return diff.split(/^diff --git /m).slice(1).map((part) => {
    const rows = part.split("\n");
    const path = /^\+\+\+ b\/(.+)$/m.exec(part)?.[1]?.trim() ?? / b\/(.+)$/.exec(rows[0]!)?.[1]?.trim() ?? rows[0]!;
    const file: CodeFile = { path, isNew: /^new file mode/m.test(part), added: 0, removed: 0, lines: [] };
    let no = 0;
    let inHunk = false;
    for (const raw of rows) {
      const row = raw.replace(/\r$/, "");
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(row);
      if (hunk) {
        if (inHunk) file.lines.push({ kind: "gap", no: null, text: "" });
        no = Number(hunk[1]);
        inHunk = true;
      } else if (inHunk && row[0] === "+") {
        file.added += 1;
        file.lines.push({ kind: "add", no: no++, text: row.slice(1) });
      } else if (inHunk && row[0] === "-") {
        file.removed += 1;
        file.lines.push({ kind: "del", no: null, text: row.slice(1) });
      } else if (inHunk && row[0] === " ") file.lines.push({ kind: "same", no: no++, text: row.slice(1) });
    }
    return file;
  });
}

/** One file of a change that Relay itself compared. */
export const patchFile = (f: { relPath: string; existed: boolean; diffText: string }): CodeFile =>
  parseDiff(`diff --git a/${f.relPath} b/${f.relPath}\n${f.existed ? "" : "new file mode 100644\n"}${f.diffText}`)[0]!;

const TOKEN = /(\/\/.*$|\/\*.*?\*\/|<!--.*?-->)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|\b(import|export|from|const|let|var|function|return|if|else|for|while|of|in|new|class|async|await|try|catch|throw|switch|case|default|break|continue|null|true|false|typeof|undefined)\b|\b(\d+(?:\.\d+)?)\b/g;
export function paint(text: string): ReactNode {
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(TOKEN)) {
    if (m.index > at) out.push(text.slice(at, m.index));
    out.push(<span key={m.index} className={m[1] ? "tk-note" : m[2] ? "tk-text" : m[3] ? "tk-word" : "tk-num"}>{m[0]}</span>);
    at = m.index + m[0].length;
  }
  out.push(text.slice(at));
  return out;
}

/** A file as it is, without a comparison. */
export const plainFile = (path: string, text: string): CodeFile => {
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  return { path, isNew: true, added: lines.length, removed: 0, lines: lines.map((t, i) => ({ kind: "add", no: i + 1, text: t })) };
};

/** One file the team has written or changed. */
export function CodePane({ file, follow = false }: { file: CodeFile; /** Stays at the newest line until the reader scrolls up. */ follow?: boolean }) {
  const box = useRef<HTMLPreElement>(null);
  const atEnd = useRef(true);
  useEffect(() => {
    if (follow && atEnd.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [file, follow]);
  return (
    <div className="code-view">
      <div className="code-meta"><span>{file.path}</span><span>{file.isNew ? `${file.added} lines` : `${file.added} added, ${file.removed} removed`}</span></div>
      <pre className="code-body" tabIndex={0} ref={box} onScroll={(e) => {
        const el = e.currentTarget;
        atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
      }}>
        {file.lines.slice(0, 1_500).map((l, i) => (
          <div key={i} className={`code-line ${file.isNew ? "" : `code-${l.kind}`}`}><i>{l.no ?? ""}</i><span>{l.kind === "gap" ? "…" : paint(l.text)}</span></div>
        ))}
        {file.lines.length > 1_500 && <div className="code-line"><i /><span>{file.lines.length - 1_500} more lines are not shown here.</span></div>}
      </pre>
    </div>
  );
}
