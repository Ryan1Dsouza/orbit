import { redactSecrets } from "./redact.js";

/** What an agent sends while it works. */
export type LivePiece =
  | { kind: "start"; employeeId: string }
  | { kind: "text"; text: string }
  | { kind: "file"; path: string; content: string }
  | { kind: "action"; text: string };
export type OnLive = (piece: LivePiece) => void;

/** What the window shows for one agent. Always the whole picture, so a missed event does no harm. */
export interface AgentLive {
  type: "agent_live";
  runId: string;
  /** "plan", "review", or the id of a task. */
  key: string;
  role: string;
  title: string;
  employeeId: string | null;
  working: boolean;
  /** Plan steps as the planner names them. */
  steps: string[];
  file: { path: string; content: string } | null;
  /** Every file it has written for this task so far. */
  files: string[];
  /** Words meant for people, without code or data. */
  says: string;
  actions: string[];
  /** The plan in words, line by line, while it is written. */
  lines: string[];
  updatedAt: string;
}

const MAX_TEXT = 80_000;
const MAX_FILE = 40_000;
const EVERY_MS = 150;

/** The file being written in a reply made of named code blocks. The last block may still be open. */
export function fileInReply(text: string): { path: string; content: string } | null {
  let found: { path: string; content: string } | null = null;
  for (const m of text.matchAll(/^```[^\n`]*?\bpath=(\S+)[^\n]*\n([\s\S]*?)(?:^```|$(?![\s\S]))/gm)) found = { path: m[1]!, content: m[2]! };
  return found;
}

const filesInReply = (text: string): string[] => Array.from(text.matchAll(/^```[^\n`]*?\bpath=(\S+)[^\n]*\n/gm), (m) => m[1]!);

/** Task titles in a plan that may still be half written. */
export function stepsInPlan(text: string): string[] {
  const at = text.indexOf('"tasks"');
  if (at < 0) return [];
  return Array.from(text.slice(at).matchAll(/"title"\s*:\s*("(?:[^"\\]|\\.)*")/g)).flatMap((m) => {
    try {
      return [JSON.parse(m[1]!) as string];
    } catch {
      return [];
    }
  });
}

const PLAN_PARTS = /"(objective|part|choice|reason|title|description|name)"\s*:\s*"((?:[^"\\]|\\.)*)|"(decisions|contracts|tasks)"\s*:\s*\[/g;
const unquote = (raw: string): string => {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    // The last text may stop in the middle of an escape.
    return raw.replace(/\\(?:u[0-9a-f]{0,3})?$/i, "").replace(/\\n/g, " ").replace(/\\(.)/g, "$1");
  }
};

/** A plan as readable lines. It may still be half written; its last line then grows. */
export function planInWords(text: string): string[] {
  const lines: string[] = [];
  let part = "";
  let within = "";
  for (const m of text.matchAll(PLAN_PARTS)) {
    if (m[3]) {
      within = m[3];
      if (within !== "decisions") continue;
      const list = text.slice(m.index + m[0].length).split(/\]\s*,\s*"(?:contracts|tasks|launch|stack|objective)"/)[0]!;
      for (const d of list.matchAll(/"((?:[^"\\]|\\.)*)/g)) {
        const said = unquote(d[1]!).trim();
        if (/\w/.test(said)) lines.push(`Decision: ${said}`);
      }
      continue;
    }
    const said = unquote(m[2]!).trim();
    if (!said) continue;
    if (m[1] === "objective") lines.push(`Goal: ${said}`);
    else if (m[1] === "part") part = said;
    else if (m[1] === "choice") lines.push(`Use ${said}${part ? ` for ${part.toLowerCase()}` : ""}`);
    else if (m[1] === "reason") lines.push(`  because ${said}`);
    else if (m[1] === "title" && within === "tasks") lines.push(`Step: ${said}`);
    else if (m[1] === "description" && within === "tasks") lines.push(`  ${said}`);
    else if (m[1] === "name" && within === "contracts") lines.push(`Connection: ${said}`);
  }
  return lines;
}

const prose = (text: string) => text.replace(/^```[\s\S]*?(?:^```[^\n]*$|$(?![\s\S]))/gm, "").replace(/\n{3,}/g, "\n\n").trim();

interface Entry { shown: AgentLive; text: string; timer: ReturnType<typeof setTimeout> | null }

/** Collects what agents are doing right now. Nothing here is saved; the run's own record stays the truth. */
export class LiveFeed {
  private readonly runs = new Map<string, Map<string, Entry>>();

  constructor(private readonly emit: (live: AgentLive) => void) { }

  open(runId: string, who: Pick<AgentLive, "key" | "role" | "title"> & { employeeId?: string }): { onLive: OnLive; done: () => void } {
    let run = this.runs.get(runId);
    if (!run) {
      this.runs.set(runId, (run = new Map()));
      // Only recent runs can still be on screen.
      for (const old of [...this.runs.keys()].slice(0, -8)) this.runs.delete(old);
    }
    const before = run.get(who.key);
    if (before?.timer) clearTimeout(before.timer);
    const entry: Entry = {
      text: "", timer: null,
      // The last file stays visible until the next one starts.
      shown: { type: "agent_live", runId, ...who, employeeId: who.employeeId ?? null, working: true, steps: before?.shown.steps ?? [], file: before?.shown.file ?? null, files: before?.shown.files ?? [], says: "", actions: before?.shown.actions ?? [], lines: before?.shown.lines ?? [], updatedAt: "" },
    };
    run.set(who.key, entry);
    this.send(entry);
    const current = () => this.runs.get(runId)?.get(who.key) === entry && entry.shown.working;
    return {
      onLive: (p) => {
        if (!current()) return;
        const s = entry.shown;
        if (p.kind === "start") {
          entry.text = "";
          s.employeeId = p.employeeId;
        } else if (p.kind === "text") entry.text = (entry.text + p.text).slice(0, MAX_TEXT);
        else if (p.kind === "file") {
          s.files = [...new Set([...s.files, p.path])].slice(-200);
          s.file = { path: p.path, content: redactSecrets(p.content.slice(0, MAX_FILE)) };
        }
        else s.actions = [...s.actions, redactSecrets(p.text).slice(0, 160)].slice(-12);
        entry.timer ??= setTimeout(() => this.send(entry), EVERY_MS);
      },
      done: () => {
        if (!current()) return;
        entry.shown.working = false;
        this.send(entry);
      },
    };
  }

  snapshot(runId: string): AgentLive[] {
    return [...(this.runs.get(runId)?.values() ?? [])].map((e) => e.shown);
  }

  private send(e: Entry): void {
    if (e.timer) clearTimeout(e.timer);
    e.timer = null;
    const s = e.shown;
    if (e.text) {
      if (s.key === "plan") {
        const steps = stepsInPlan(e.text);
        const lines = planInWords(e.text);
        if (lines.length) s.lines = lines.slice(-80).map((x) => redactSecrets(x).slice(0, 600));
        if (steps.length) s.steps = steps.map((x) => redactSecrets(x).slice(0, 160));
      } else {
        const file = fileInReply(e.text);
        if (file) s.file = { path: file.path, content: redactSecrets(file.content.slice(0, MAX_FILE)) };
        s.files = [...new Set([...s.files, ...filesInReply(e.text)])].slice(-200);
        s.says = redactSecrets(prose(e.text)).slice(-1_500);
      }
    }
    s.updatedAt = new Date().toISOString();
    this.emit({ ...s });
  }
}
