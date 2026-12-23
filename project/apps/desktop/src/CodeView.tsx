import { useMemo, useState, type ReactNode } from "react";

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

/** The code the team has written, one file at a time. `prefer` opens the files of the selected task. */
export function CodeView({ diff, prefer, empty }: { diff: string; prefer: readonly string[]; empty: string }) {
  const files = useMemo(() => parseDiff(diff), [diff]);
  const [picked, setPicked] = useState<{ path: string; from: string } | null>(null);
  const from = prefer.join();
  const file = files.find((f) => picked?.from === from && f.path === picked.path) ?? files.find((f) => prefer.includes(f.path)) ?? files[0];
  if (!file) return <div className="code-view code-empty"><p>{empty}</p></div>;
  return (
    <div className="code-view">
      <div className="code-tabs" role="tablist" aria-label="Changed files">
        {files.map((f) => (
          <button key={f.path} type="button" role="tab" aria-selected={f === file} title={f.path} onClick={() => setPicked({ path: f.path, from })}>{f.path.split("/").pop()}</button>
        ))}
      </div>
      <div className="code-meta"><span>{file.path}</span><span>{file.isNew ? `New file, ${file.added} lines` : `${file.added} added, ${file.removed} removed`}</span></div>
      <pre className="code-body" tabIndex={0}>
        {file.lines.slice(0, 1_500).map((l, i) => (
          <div key={i} className={`code-line ${file.isNew ? "" : `code-${l.kind}`}`}><i>{l.no ?? ""}</i><span>{l.kind === "gap" ? "…" : paint(l.text)}</span></div>
        ))}
        {file.lines.length > 1_500 && <div className="code-line"><i /><span>{file.lines.length - 1_500} more lines are not shown here.</span></div>}
      </pre>
    </div>
  );
}
