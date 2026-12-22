import { useState } from "react";
import type { ImportPlanResult, PlanRequestFile, WorkerCall } from "./projectTypes";

/** Planning with a model Relay cannot reach, by moving two files. Always labelled as offline. */
export function OfflinePlan({ call, runId, busy, act }: { call: WorkerCall; runId: string; busy: boolean; act: (work: () => Promise<unknown>) => Promise<void> }) {
  const [problems, setProblems] = useState<string[]>([]);
  const [note, setNote] = useState("");

  const save = (file: PlanRequestFile) => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(file.request, null, 1)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = file.fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    setNote(`Saved ${file.fileName} to your downloads folder.`);
  };
  const importFile = (file: File) =>
    act(async () => {
      let report: unknown;
      try {
        report = JSON.parse(await file.text());
      } catch {
        throw new Error(`${file.name} is not a JSON file.`);
      }
      const result = await call<ImportPlanResult>("project.importPlan", { runId, report });
      setProblems(result.problems);
      setNote("");
      if (!result.accepted && result.request && result.fileName) save({ request: result.request, fileName: result.fileName });
    });

  return (
    <div>
      <p className="hint">This does not connect to the other model. It moves files: save the request, answer it in the Kaggle notebook, then import the reply. The request holds your goal, file names, installed packages and saved project notes, but no code.</p>
      <div className="run-row">
        <button type="button" className="btn" disabled={busy} onClick={() => void act(async () => save(await call<PlanRequestFile>("project.planRequest", { runId })))}>Save plan request</button>
        <label>Import plan reply<input type="file" accept=".json,application/json" className="input" disabled={busy} onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void importFile(file);
        }} /></label>
      </div>
      {note && <p className="hint" role="status">{note}</p>}
      {problems.length > 0 && (
        <div className="notice notice-err" role="alert">That plan cannot run. A corrected request was saved; answer it and import again.
          <ul>{problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </div>
      )}
    </div>
  );
}
