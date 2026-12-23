import { useEffect, useMemo, useState } from "react";
import { roleName } from "./AgentPanels";
import { CodePane, parseDiff, plainFile, type CodeFile } from "./CodeView";
import { PagePreview } from "./PagePreview";
import { isWorking, type AgentLive, type PlanTask, type ProjectRun, type WorkerCall } from "./projectTypes";

type State = "planned" | "writing" | "checking" | "done" | "changing" | "stuck" | "added" | "edited" | "same";
const STATE: Record<State, string> = { planned: "planned", writing: "writing now", checking: "written", done: "done", changing: "being changed", stuck: "not finished", added: "new", edited: "changed", same: "" };
interface TeamFile { path: string; owner: string | null; state: State }
interface Folder { name: string; folders: Map<string, Folder>; files: TeamFile[]; owner: string | null }

/** "public/**" stands for a folder whose files are not named yet. */
const folderOf = (pattern: string) => (/[*?{[]/.test(pattern) ? pattern.split("/").filter((p) => !/[*?{[]/.test(p)).join("/") : null);
const owns = (t: PlanTask, path: string) => t.files.some((f) => {
  const folder = folderOf(f);
  return folder === null ? f === path : folder === "" || path.startsWith(`${folder}/`);
});

/** Every file the team has planned, is writing or has finished. Nothing is listed that the plan or an agent has not named. */
export function teamFiles(tasks: readonly PlanTask[], run: Pick<ProjectRun, "tasks" | "status">, agents: Record<string, AgentLive>, finished: readonly string[]): TeamFile[] {
  const written = tasks.flatMap((t) => agents[t.id]?.files ?? []);
  const paths = new Set([...tasks.flatMap((t) => t.files.filter((f) => folderOf(f) === null)), ...written, ...finished]);
  return [...paths].sort().map((path) => {
    const owner = tasks.find((t) => run.tasks[t.id]?.changedFiles.includes(path)) ?? tasks.find((t) => t.files.includes(path)) ?? tasks.find((t) => owns(t, path)) ?? null;
    const status = owner && run.tasks[owner.id]?.status;
    const live = owner && agents[owner.id];
    const busy = (status === "running" || status === "waiting_answer") && isWorking(run.status);
    const state: State = busy && live?.working && live.file?.path === path ? "writing"
      : finished.includes(path) ? (busy ? "changing" : "done")
      : live?.files.includes(path) ? (busy ? "checking" : "stuck")
      : status === "failed" ? "stuck" : "planned";
    return { path, owner: owner ? roleName(owner.role) : null, state };
  });
}

function folderTree(files: readonly TeamFile[], tasks: readonly PlanTask[]): Folder {
  const top: Folder = { name: "", folders: new Map(), files: [], owner: null };
  const enter = (parts: readonly string[]) => parts.reduce((at, name) => {
    if (!at.folders.has(name)) at.folders.set(name, { name, folders: new Map(), files: [], owner: null });
    return at.folders.get(name)!;
  }, top);
  for (const t of tasks) for (const f of t.files) {
    const folder = folderOf(f);
    if (folder) enter(folder.split("/")).owner = roleName(t.role);
  }
  for (const f of files) enter(f.path.split("/").slice(0, -1)).files.push(f);
  return top;
}

/** A folder nobody touches stays closed, so the changes are easy to find. */
const settled = (f: Folder): boolean => !f.owner && f.files.every((x) => x.state === "same") && [...f.folders.values()].every(settled);

/** The files that are in the project now. Secrets and installed packages are never among them. */
export function useProjectFiles(call: WorkerCall, root: string, version: string): Map<string, CodeFile> {
  const [files, setFiles] = useState<Map<string, CodeFile>>(new Map());
  useEffect(() => {
    let gone = false;
    call<{ files: { relPath: string; preview: string }[] }>("workspace.scan", { rootDir: root, forViewing: true })
      .then((r) => { if (!gone) setFiles(new Map(r.files.map((f) => [f.relPath, plainFile(f.relPath, f.preview)]))); })
      .catch(() => { if (!gone) setFiles(new Map()); });
    return () => { gone = true; };
  }, [call, root, version]);
  return files;
}

export interface BrowserFile { path: string; state: State; code: CodeFile }

/** The project's folders on the left and the chosen file on the right. */
export function FileBrowser({ call, root, version, changes, writing = null }: {
  call: WorkerCall; root: string; /** Reads the project again when this changes. */ version: string;
  changes: readonly BrowserFile[]; /** The file being written, followed until the reader picks another. */ writing?: string | null;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const project = useProjectFiles(call, root, version);
  const all = [...changes, ...[...project].filter(([path]) => !changes.some((c) => c.path === path)).map(([path, code]): BrowserFile => ({ path, state: "same", code }))]
    .sort((a, b) => a.path.localeCompare(b.path));
  const shown = all.find((f) => f.path === picked) ?? changes.find((f) => f.path === writing) ?? changes[0] ?? all[0];
  if (!shown) return null;
  return (
    <div className="workbench">
      <nav className="tree" aria-label="Project files">
        {writing && picked && <button type="button" className="tree-page" onClick={() => setPicked(null)}>Follow the writing</button>}
        <Rows at={folderTree(all.map((f) => ({ path: f.path, owner: null, state: f.state })), [])} picked={shown.path} onPick={setPicked} />
      </nav>
      <div className="workbench-main"><CodePane key={shown.path} file={shown.code} follow={shown.path === writing} /></div>
    </div>
  );
}

function Rows({ at, picked, onPick }: { at: Folder; picked: string | null; onPick: (path: string) => void }) {
  return (
    <ul>
      {[...at.folders.values()].sort((a, b) => a.name.localeCompare(b.name)).map((f) => (
        <li key={`${f.name}/`}>
          <details open={!settled(f)}>
            <summary>{f.name}{f.files.length + f.folders.size === 0 && <small>{f.owner}, planned</small>}</summary>
            <Rows at={f} picked={picked} onPick={onPick} />
          </details>
        </li>
      ))}
      {at.files.map((f) => (
        <li key={f.path}>
          <button type="button" className={`tree-file is-${f.state}`} aria-pressed={picked === f.path} title={f.path} onClick={() => onPick(f.path)}>
            <span>{f.path.split("/").pop()}</span>
            {STATE[f.state] && <small>{f.owner ? `${f.owner}, ${STATE[f.state]}` : STATE[f.state]}</small>}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** The team's folders on the left; the page or the chosen file on the right. */
export function Workbench({ call, run, tasks, launch, agents, seen, diff }: {
  call: WorkerCall; run: ProjectRun; tasks: readonly PlanTask[]; launch: string | null; agents: Record<string, AgentLive>;
  /** The newest text of each file the agents have sent. */
  seen: Record<string, string>; diff: string;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const [hasPage, setHasPage] = useState(false);
  const changes = useMemo(() => parseDiff(diff), [diff]);
  const project = useProjectFiles(call, run.projectRoot, `${run.runId}${run.status === "completed"}`);
  const team = teamFiles(tasks, run, agents, changes.map((c) => c.path));
  const files: TeamFile[] = [...team, ...[...project.keys()].filter((path) => !team.some((f) => f.path === path)).map((path): TeamFile => ({ path, owner: null, state: "same" }))];
  const proposing = run.status === "awaiting_plan_approval";
  const pages = !proposing && !["cancelled", "failed"].includes(run.status);
  const expected = files.some((f) => /\.html$/i.test(f.path));
  const showPage = pages && (hasPage || expected);
  // Without a page, the file being written is the most interesting thing to see.
  const shown = files.find((f) => f.path === picked) ?? (showPage ? null : files.find((f) => f.state === "writing") ?? files.find((f) => f.state === "done") ?? team[0] ?? null);
  const change = shown && changes.find((c) => c.path === shown.path);
  const code = !shown ? null : shown.state !== "done" && seen[shown.path] !== undefined ? plainFile(shown.path, seen[shown.path]!) : change ?? (shown.state === "same" || shown.state === "planned" ? project.get(shown.path) ?? null : null);
  if (!team.length && !tasks.length) return null;
  return (
    <div className="workbench">
      <nav className="tree" aria-label="Files the team is making">
        {showPage && <button type="button" className="tree-page" aria-pressed={!shown} onClick={() => setPicked(null)}>Preview</button>}
        <Rows at={folderTree(files, tasks)} picked={shown?.path ?? null} onPick={setPicked} />
      </nav>
      <div className="workbench-main">
        {pages && <div hidden={Boolean(shown)}><PagePreview call={call} runId={run.runId} status={run.status} server={Boolean(launch)} expected={expected} onPage={setHasPage} /></div>}
        {shown && (code ? <CodePane key={shown.path} file={code} follow={shown.state === "writing"} />
          : <div className="code-view code-empty"><p>{proposing ? `${shown.path} is planned. Approve the plan and the team writes it.` : shown.state === "planned" ? `${shown.path} is planned, but nobody has written it yet.` : `The code of ${shown.path} appears here once it passes Relay's checks.`}</p></div>)}
      </div>
    </div>
  );
}
