# Frontend contract for team runs

For whoever redesigns the desktop on `codex/relay-ui`. The backend work is on `codex/relay-foundation`. Types to copy: `apps/desktop/src/projectTypes.ts`. Working but plain examples: `ProjectRunPanel.tsx`, `OfflinePlan.tsx`, `EmployeesPanel.tsx`.

You can restyle or replace those three components freely. In `App.tsx`, keep `handleBuildWithTeam` and the approval steps: a test checks that they exist.

## Calling the worker

`invoke("worker_call", …)` as the current `call` helper in `App.tsx` does. A method must also be listed in `call_allowlisted` in `src-tauri/src/worker.rs`, or it is refused. Failures arrive as an error whose message can be shown to the user as it is.

Long work runs in the background. Calls return at once, then:

- the event `relay://team-event` with `type: "project_message"` and a `runId` says that something happened;
- `project.get` returns the truth. Re-read it after an event, and every 3 seconds while the status is `planning` or `running`.

## Runs

| Method | Parameters | Returns |
|---|---|---|
| `project.start` | `goal`, `projectRoot`, optional `planning: "live" \| "offline"`, `commandId`, `scriptRelPath` | the run |
| `project.get` | `runId`, optional `afterSeq` | `{ run, messages, brain }`, only messages after `afterSeq` |
| `project.list` | `projectRoot` | `{ runs }` |
| `project.approve` | `runId`, optional edited `plan` | the run. An invalid plan is an error that lists the problems. |
| `project.pause`, `project.cancel` | `runId` | the run |
| `project.resume` | `runId`, optional `requirement` | the run |
| `project.answer` | `runId`, `questionId`, `answer` | the run |
| `project.changeContract` | `runId`, `contractId`, `items`, `reason` | the run. Finished work that used the old version is redone. |
| `project.diff` | `runId` | `{ diff }` |
| `project.merge` | `runId`, `humanApproved: true` | `{ status, message }`. Only `applied` and `already_merged` mean success. |
| `project.planRequest` | `runId` | `{ fileName, request }` to save as a file |
| `project.importPlan` | `runId`, `report` (parsed JSON) | `{ accepted, problems, run, request, fileName }`. If not accepted, `request` is a corrected one. |

### What each status allows

| `run.status` | Show |
|---|---|
| `planning`, `running` | Progress from `run.tasks`; Pause, Cancel |
| `awaiting_offline_plan` | Save request, import reply; or `project.resume` to plan live |
| `awaiting_plan_approval` | The plan, editable; Approve; optional offline plan |
| `needs_attention` | `run.summary` and unanswered `run.questions`; Resume |
| `paused`, `interrupted` | Resume, with an optional requirement |
| `awaiting_merge_approval` | Tests, launch check, review, diff; Merge or request a change |
| `completed` | How to start it: `run.plan.launch` |
| `cancelled`, `failed` | `run.summary` |

## Employees and Brain

| Method | Parameters | Returns |
|---|---|---|
| `employees.list` | | `{ employees, settings }` |
| `employees.save`, `.remove`, `.settings` | see `projectTypes.ts` | |
| `employees.discover` | | `{ added, notes }`. New ones start turned off. |
| `employees.benchmark` | `id`, `authorized` (required unless local) | `{ results }` |
| `brain.get` | | `{ settings, routes, status }`; `status` has latency and failures per model |
| `brain.save` | `routes` (up to 4: `provider`, `modelId`, `timeoutSeconds` 10 to 180), `customEndpoint` | `{ settings, routes }`. Send the complete settings; it replaces them. |
| `brain.health` | | `{ routes, status }`. Contacts the servers but asks the model nothing. |
| `brain.test` | one route | `{ reachable, answers, structuredOutput, latencyMs, model, detail }`. Asks one question; can take 180 s. |

## What the interface must keep honest

1. Never approve or merge without a click. `humanApproved: true` may only be sent from the user's own action.
2. `planSource: "degraded"` is **not a real plan**. Say so clearly.
3. `planSource: "offline"` came from a file. Never show it as a connected cloud Brain. `run.brain.route` is null then.
4. `run.brain.usedBackup` means the primary did not answer. Show which model planned.
5. Health `ready` only means that the server lists the model. Only `structuredOutput: true` proves it can plan.
6. No percentages. Show task states, which are real. Relay does not know how much is left.
7. Show `run.testsRevised`, and say when the reviewer also built part of the work.
8. Unknown ability is "no results yet", not a zero score. Paid employees need the user's explicit permission.
9. Never show or store an API key. Keys live in Relay's `.env`.
