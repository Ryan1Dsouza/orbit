# Relay project team

How Relay turns one sentence into a tested, merged change. Current status and evidence: `QA_RESULTS.md`, `RELAY-TEAM-1222`.

## Flow

1. `project.start` takes only a goal. The Brain first sizes it (interface, server, storage), which sets a task limit, then writes a plan: tasks, file owners, dependencies, contracts, acceptance criteria.
2. `validatePlan` accepts, adjusts or rejects the plan. The Brain gets three tries per route. If every route fails, the user sees one plain task labelled as **not a real plan**.
3. The user approves or edits the plan. Edits go through the same validation.
4. Up to `maxWorkers` tasks run at once, each in its own Git worktree. One worker uses the same plan, one task at a time.
5. Relay checks every reply: file ownership, syntax, imports, whether tests use the real code, whether the server starts, and whether tests pass. Accepted files are committed to a private integration worktree, which dependent tasks start from.
6. If a test fails, the Brain decides whose file is wrong and that task is reopened with the failing test. After two failed fixes by one task it must choose another.
7. When all tasks are done: full tests, launch check, review, then the user approves the merge. Nothing touches the user's folder before that.

## Where things are (`apps/orchestrator`)

| Concern | File |
|---|---|
| Plan format and rules | `projectPlan.ts` |
| Every Brain prompt, answer limits, format id | `planPrompt.ts` |
| Plan requests and reports for a model Relay cannot reach | `planExchange.ts`, `kaggleTools.ts` |
| Brain routes, retries, fallback, latency and health | `brain.ts` |
| Employees, selection, cooldown | `employees.ts` |
| Failure categories | `failures.ts` |
| Reply format and file checks | `workerReply.ts` |
| Scheduling, messages, contracts, replacement, repair, merge | `projectRun.ts` |
| Starting the finished program, calling its endpoints, loading its page files | `launchCheck.ts` |
| RPC methods, provider calls, benchmark | `projectRpc.ts` |
| Desktop | `ProjectRunPanel.tsx`, `EmployeesPanel.tsx`, `OfflinePlan.tsx` |

Run state is one JSON record in `workflows.graph_json`. Messages are in `team_messages`, results in `employee_outcomes`, employees in `employees`, preferences in `settings`.

## Rules worth knowing

- Employees are chosen by recorded results on similar tasks. With no results they rank equally and are shown as unknown.
- Provider failures (limits, timeouts, crashes, sign-in) cause a cooldown, not a lower ability score.
- A pinned employee is never replaced. Project or computer problems never trigger a replacement.
- Only the local model is on by default. Codex and Claude Code also need "Allow employees that may cost money".
- Limits: 8 tasks per plan, 4 workers, 8 attempts per task, 2 questions per task, 3 contract changes and 5 repair rounds per run.

## Connecting a cloud Brain (Qwen3-32B on Kaggle or elsewhere)

There are two ways. To plan **offline** with a model in a notebook, save a request, answer it there and import the reply: see `tools/kaggle/README.md`. That is not a live connection, and Relay labels the plan as offline. The rest of this section is about connecting **live**.

Relay needs an HTTPS address that speaks the OpenAI chat format. A model that answers only inside the notebook is not enough.

| Requirement | Detail |
|---|---|
| Address | `https://<host>/v1`. Plain HTTP is accepted only on this computer. |
| Methods | `POST /v1/chat/completions` (not streamed). `GET /v1/models` is used only by "Find models". |
| Fields sent | `model`, `messages` (system, user), `temperature`, `max_tokens`, `response_format` of type `json_schema` when planning |
| Sign-in | Bearer key. Put it in Relay's `.env` as `CUSTOM_OPENAI_API_KEY`. Do not expose an endpoint without a key. |
| Context | At least 16k tokens, or plans and repairs may be cut off |
| Time | An answer within the time set for this Brain, 180 seconds at most |
| Reasoning | Turn it off with "skip thinking" if possible. `<think>` text is ignored but uses up the reply limit. |

vLLM and llama.cpp's server both offer this format. How to make a Kaggle notebook reachable is your decision and must follow Kaggle's rules; Relay does not create tunnels.

To connect: Team → Brain → enter address and model → **Use as Brain** → **Test connection**. Local Qwen stays as the backup, and each plan shows which Brain wrote it.

These are separate facts, and only the last proves the integration:

1. The model is loaded in the notebook.
2. It answers inside the notebook.
3. The address is reachable from this computer.
4. **Test connection** succeeds.
5. A plan in Relay says "Planned by custom-openai/…".
