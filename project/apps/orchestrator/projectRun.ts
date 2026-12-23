import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { Brain, parseJsonReply, type BrainAsk, type BrainAttempt, type BrainReply, type ModelCall, type ModelRoute } from "./brain.js";
import { taskLanguage, type EmployeeRegistry, type EmployeeProfile, type EmployeeView } from "./employees.js";
import { classifyFailure, CutOffError, isProviderFailure, plainReason, type FailureKind } from "./failures.js";
import { checkLaunch, type LaunchCheck } from "./launchCheck.js";
import { approveMergeCandidate } from "./parallelRunner.js";
import { retrieveRelevantProjectMemory } from "./projectMemory.js";
import { buildRequest, checkPlanCase, readReport, type BrainRequest } from "./planExchange.js";
import {
  correction, DEFAULT_TASK_LIMIT, PLAN_TOKENS, PLAN_TRIES, planPrompt, PlanSizeSchema, REPAIR_TOKENS, repairPrompt, RepairSchema, SIZE_TOKENS, sizePrompt, taskLimit,
} from "./planPrompt.js";
import {
  describeContract,
  isTestPath,
  ownsFile,
  PlanDraftSchema,
  prerequisites,
  sharedFiles,
  namedCode,
  ownerForNew,
  validatePlan,
  type Contract,
  type PlanDraft,
  type PlanTask,
  type ProjectPlan,
} from "./projectPlan.js";
import { redactSecrets } from "./redact.js";
import type { SessionSupervisor } from "./sessions.js";
import type { RelayStore, TeamBusMessage } from "./store.js";
import { failingTests, testCheckPrompt, TestCheckSchema, type FailingTest, type TestCheck } from "./testCheck.js";
import { describeFindings, reviewPrompt, ReviewSchema, type Finding } from "./review.js";
import { LiveFeed, type AgentLive } from "./liveFeed.js";
import { pageIn } from "./projectPreview.js";
import { EDITS_IN_PLACE } from "./antigravityWorker.js";
import { checkFiles, describeTestFailure, editRules, parseWorkerReply, relevantFiles, replyRules, screenEdits, type WorkerReply } from "./workerReply.js";
import {
  committedFiles,
  createIsolatedWorktree,
  getWorktreeDiff,
  hashCandidate,
  inspectGitRepo,
  integrateFiles,
  readFileAt,
  restoreIntegration,
  type ApplyWorktreeResult,
  type ManagedWorktree,
} from "./worktrees.js";
import {
  applyApprovedPatch,
  runApprovedProjectTest,
  scanWorkspaceContext,
  sha256Text,
  validateRelPath,
  type ApprovedTestCommandId,
  type PatchFileEdit,
  type ProjectTestResult,
} from "./workspace.js";

export type RunStatus =
  | "planning"
  /** Waiting for a plan made elsewhere, by a model Relay cannot reach. */
  | "awaiting_offline_plan"
  | "awaiting_plan_approval"
  | "running"
  | "paused"
  /** The worker process stopped mid-run. Everything already integrated is safe; resume continues. */
  | "interrupted"
  /** Nothing more can happen until the user answers, changes something or retries. */
  | "needs_attention"
  | "awaiting_merge_approval"
  | "completed"
  | "cancelled"
  | "failed";

export type TaskStatus = "pending" | "running" | "waiting_answer" | "done" | "failed";

export interface TaskAttempt {
  employeeId: string;
  startedAt: string;
  endedAt: string;
  outcome: "accepted" | "failed" | "rejected" | "message";
  kind: FailureKind | null;
  detail: string;
}

export interface TaskState {
  status: TaskStatus;
  employeeId: string | null;
  selectionReason: string;
  /** Set while another model does this in place of the one the user chose. */
  standIn?: string | null;
  worktree: ManagedWorktree | null;
  changedFiles: string[];
  /** Contract versions this task's accepted work was built against. */
  builtAgainst: Record<string, number>;
  attempts: TaskAttempt[];
  replacements: number;
  /** What the next attempt must know: failures, answers, changed contracts. */
  feedback: string[];
  extraFiles: string[];
  questionsAsked: number;
  /** Whether Relay has executed this task's current tests. From then on they may not be thinned out. */
  testsHaveRun: boolean;
  /** The last answer repeated files that do not work, so the next prompt leaves them out. */
  startAfresh?: boolean;
  error: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface RunQuestion {
  id: string;
  taskId: string | null;
  question: string;
  answer: string | null;
  answeredBy: string | null;
}

export interface ProjectRunState {
  kind: "project_run";
  runId: string;
  goal: string;
  projectRoot: string;
  status: RunStatus;
  summary: string;
  baseHeadSha: string | null;
  testCommand: ApprovedTestCommandId;
  testScript: string | null;
  /** "brain" plans came from a live model, "offline" ones from an imported file. "degraded" means the host fell back to one plain task. */
  planSource: "brain" | "offline" | "user" | "degraded" | null;
  planNotes: string[];
  brain: { route: string | null; usedBackup: boolean; attempts: BrainAttempt[] };
  plan: ProjectPlan | null;
  requirements: string[];
  tasks: Record<string, TaskState>;
  questions: RunQuestion[];
  /** What the reviewer says must be fixed and is still open. */
  openFindings?: Finding[];
  reviewRounds?: number;
  /** Tasks whose employee the user chose while editing the plan. */
  handPicked?: string[];
  integration: ManagedWorktree | null;
  repairRounds: number;
  /** Who was already asked to fix which failing tests. */
  blamed?: { failure: string; taskId: string }[];
  contractChanges: number;
  tests: ProjectTestResult | null;
  /** Test files edited after they first failed. Shown to the user: check these are not weaker. */
  testsRevised: string[];
  launch: LaunchCheck | null;
  review: { employeeId: string; verdict: "approved" | "changes_requested"; text: string; /** Missing in runs saved by an older Relay. */ findings?: Finding[]; /** True when a stand-in reviewed, whose opinion does not hold work back. */ advisory?: boolean } | null;
  maxObservedWorkers: number;
  overlapMs: number;
  /** Read by the merge gate. */
  candidatePath: string | null;
  candidateHash: string | null;
  includedFiles: string[];
  startedAt: string;
  updatedAt: string;
}

const LIMITS = { attemptsPerTask: 8, tryPerEmployee: 3, questionsPerTask: 2, contractChanges: 3, repairRounds: 5, reviewRounds: 2 };

const id = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, Math.floor(n * 0.6))}\n…\n${s.slice(-Math.floor(n * 0.4))}`);
const message = (err: unknown) => redactSecrets(err instanceof Error ? err.message : String(err));

function newTask(): TaskState {
  return {
    status: "pending", employeeId: null, selectionReason: "", worktree: null, changedFiles: [], builtAgainst: {},
    attempts: [], replacements: 0, feedback: [], extraFiles: [], questionsAsked: 0, testsHaveRun: false, error: null, startedAt: null, completedAt: null,
  };
}

/** Gives testers a correct way to run the real program, which small models rarely get right alone. */
export const serverTestHelper = (entry: string) => `import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

let child, base, dataDir;
async function start() {
  const port = await new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
  child = spawn(process.execPath, ["${entry}"], { env: { ...process.env, PORT: String(port), DATA_DIR: dataDir }, stdio: "inherit" });
  base = "http://127.0.0.1:" + port;
  for (let i = 0; i < 50; i++) {
    try { await fetch(base); return; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error("The server did not start");
}
async function stop() {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((r) => child.once("exit", r));
  child.kill();
  await exited;
}
// Every test gets its own fresh server with empty data.
beforeEach(async () => { dataDir = mkdtempSync(path.join(os.tmpdir(), "app-test-")); await start(); });
afterEach(async () => { await stop(); rmSync(dataDir, { recursive: true, force: true }); });`;

/** General node:http building blocks for projects without a web framework. Nothing here is about any one app. */
const HTTP_HELPERS = `import http from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.DATA_DIR ?? path.join(here, "data");
mkdirSync(dataDir, { recursive: true });

async function readJson(req) {            // throws when the body is not valid JSON; the server below answers 400
  let body = "";
  for await (const chunk of req) body += chunk;
  try { return JSON.parse(body || "{}"); }
  catch { throw Object.assign(new Error("Invalid JSON"), { status: 400 }); }
}
function send(res, status, value) {       // sends JSON; use status 204 with no value for "no content"
  res.writeHead(status, { "content-type": "application/json" });
  res.end(value === undefined ? undefined : JSON.stringify(value));
}
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css" };
function sendFile(res, pathname) {        // serves files from public/, "/" is index.html
  const root = path.join(here, "public");
  const file = path.join(root, pathname === "/" ? "index.html" : pathname);
  if (!file.startsWith(root + path.sep) || !existsSync(file)) return send(res, 404, { error: "Not found" });
  res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
  res.end(readFileSync(file));
}
// An uncaught error ends the server, so keep this try/catch. Write your routes in handle(req, res, pathname).
const server = http.createServer(async (req, res) => {
  try { await handle(req, res, new URL(req.url, "http://localhost").pathname); }
  catch (err) { if (!err.status) console.error(err); if (!res.headersSent) send(res, err.status ?? 500, { error: err.status ? err.message : "Internal server error" }); }
});
server.listen(Number(process.env.PORT ?? 3000));
// New ids: import { randomUUID } from "node:crypto"; never count by hand.
// In handle, answer the contract's endpoints first, by their exact paths. Send every other GET to
// sendFile(res, pathname) at the very end, so / and /app.js load. Never decide by a prefix such as /api.
// For a path such as /api/things/abc: const id = pathname.match(/^\\/api\\/things\\/([^/]+)$/)?.[1];`;

/** Room for the reply, taken from the model's context so that the prompt still fits. */
const replyTokens = (e: EmployeeView) => Math.min(8_000, Math.floor((e.contextTokens ?? 24_000) * 0.45));

/** "GET /" or a file: another task may still have to write it, so it is checked on the combined project only. */
const PAGE_ADDRESS = /^\s*GET\s+\/(?:\S*\.\w+)?\s*$/i;

/** Names of the agreed API endpoints, or of those one task implements. */
const endpointsOf = (contracts: readonly Contract[], task?: PlanTask) =>
  contracts.filter((c) => c.kind === "api" && (!task || task.contracts.includes(c.id))).flatMap((c) => c.items.map((i) => i.name));

const describeRecord = (e: EmployeeView) =>
  `${e.id} (${e.record.passed + e.record.failed ? `${e.record.passed} passed, ${e.record.failed} failed` : "unproven"})`;

/** Total time during which at least two attempts were running. Measured, never estimated. */
export function measureOverlap(spans: readonly { start: number; end: number }[]): number {
  const edges = spans.flatMap((s) => [[s.start, 1], [s.end, -1]] as [number, number][]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let active = 0;
  let since = 0;
  let total = 0;
  for (const [t, d] of edges) {
    if (active >= 2) total += t - since;
    active += d;
    since = t;
  }
  return total;
}

interface LiveRun {
  controller: AbortController;
  done: Promise<void>;
  wake: () => void;
  stopAs: RunStatus | null;
}

export interface ProjectRunnerOptions {
  store: RelayStore;
  registry: EmployeeRegistry;
  supervisor: SessionSupervisor;
  call: ModelCall;
  /** The Brain's routes, in order. The first is the primary. */
  brainRoutes: () => readonly ModelRoute[];
  /** Finds out which models could step in, before the first question. */
  beforePlanning?: () => Promise<void>;
  onEvent?: (msg: TeamBusMessage) => void;
  onLive?: (live: AgentLive) => void;
  workerTimeoutMs?: number;
  brainTimeoutMs?: number;
}

/**
 * Runs a project from one sentence to a tested merge candidate. The Brain proposes; this class
 * validates, schedules, isolates, checks and records. State is saved after every step, so a run
 * survives a restart and every method reads the same record the user sees.
 */
export class ProjectRunner {
  private readonly live = new Map<string, LiveRun>();
  private brain: { key: string; value: Brain } | null = null;

  private readonly feed: LiveFeed;

  constructor(private readonly o: ProjectRunnerOptions) {
    this.feed = new LiveFeed((live) => this.o.onLive?.(live));
  }

  liveNow(runId: string): AgentLive[] {
    return this.feed.snapshot(runId);
  }

  /** Asks the Brain and shows the planner at work meanwhile. */
  private async askBrain<T>(s: ProjectRunState, title: string, input: BrainAsk<T>): Promise<BrainReply<T>> {
    const live = this.feed.open(s.runId, { key: "plan", role: "planner", title });
    try {
      return await this.getBrain().ask<T>({
        ...input, onLive: live.onLive,
        // Said at once, so nobody watches a silent screen while Relay changes models.
        onSetback: (a, next) => {
          const then = !next ? "No other model is left." : next === a.route ? "It tries again." : `${next} takes over.`;
          if (a.outcome === "failed") this.say(s, "BRAIN_UNAVAILABLE", "relay", "brain", null, `${a.route} ${plainReason(a.detail)}. ${then}`);
          else this.say(s, "PLAN_REJECTED", "relay", "brain", null, `${a.route}: ${a.detail} ${then}`);
        },
      });
    } finally {
      live.done();
    }
  }

  getBrain(): Brain {
    const routes = this.o.brainRoutes();
    const key = JSON.stringify(routes);
    if (this.brain?.key !== key) {
      this.brain = { key, value: new Brain(routes, this.o.call, { timeoutMs: this.o.brainTimeoutMs }) };
    }
    return this.brain.value;
  }

  // ---- Reading ---------------------------------------------------------------------------------

  get(runId: string): ProjectRunState {
    const wf = this.o.store.getWorkflow(runId);
    const state = wf ? (JSON.parse(wf.graphJson) as ProjectRunState) : null;
    if (!wf || state?.kind !== "project_run") throw new Error(`Project run "${runId}" was not found.`);
    if (wf.status === "completed") state.status = "completed";
    if ((state.status === "running" || state.status === "planning") && !this.live.has(runId)) {
      state.status = "interrupted";
      state.summary = "Relay stopped during this run. Finished tasks are saved. Resume to continue.";
      for (const t of Object.values(state.tasks)) if (t.status === "running") t.status = "pending";
    }
    return state;
  }

  list(projectRoot: string): { runId: string; goal: string; status: RunStatus; updatedAt: string }[] {
    return this.o.store
      .listWorkflows(30, projectRoot)
      .filter((w) => w.graphJson.startsWith('{"kind":"project_run"'))
      .map((w) => this.get(w.id))
      .map((s) => ({ runId: s.runId, goal: s.goal, status: s.status, updatedAt: s.updatedAt }));
  }

  messages(runId: string, afterSeq = 0): TeamBusMessage[] {
    return this.o.store.listTeamMessages(runId, afterSeq);
  }

  /** Resolves when no work is in progress for this run. */
  async settled(runId: string): Promise<ProjectRunState> {
    while (this.live.has(runId)) await this.live.get(runId)!.done;
    return this.get(runId);
  }

  // ---- User actions ----------------------------------------------------------------------------

  start(input: { goal: string; projectRoot: string; planning?: "live" | "offline"; testCommand?: ApprovedTestCommandId; testScript?: string }): ProjectRunState {
    const goal = input.goal.trim();
    if (!goal) throw new Error("Describe what to build.");
    if (!existsSync(input.projectRoot)) throw new Error(`Project folder does not exist: ${input.projectRoot}`);
    const git = inspectGitRepo(input.projectRoot);
    if (!git.isGitRepo || !git.headSha) {
      throw new Error("Team runs need a Git repository with at least one commit. Use Initialize Git first.");
    }
    if (realpathSync(git.repoRoot) !== realpathSync(input.projectRoot)) {
      throw new Error(`Open the repository's top folder (${git.repoRoot}) to run a team on it.`);
    }
    const now = new Date().toISOString();
    const state: ProjectRunState = {
      kind: "project_run", runId: id("run"), goal, projectRoot: git.repoRoot, status: "planning", summary: "The Brain is planning.",
      baseHeadSha: git.headSha, testCommand: input.testCommand ?? "node-test", testScript: input.testScript ?? null, planSource: null, planNotes: [],
      brain: { route: null, usedBackup: false, attempts: [] }, plan: null, requirements: [], tasks: {}, questions: [],
      integration: null, repairRounds: 0, contractChanges: 0, tests: null, testsRevised: [], launch: null, review: null,
      maxObservedWorkers: 0, overlapMs: 0, candidatePath: null, candidateHash: null, includedFiles: [], startedAt: now, updatedAt: now,
    };
    this.o.store.upsertProject(git.repoRoot);
    if (input.planning === "offline") {
      state.status = "awaiting_offline_plan";
      state.summary = "Export the plan request, answer it where the model runs, and import the reply.";
      this.save(state);
      return state;
    }
    this.save(state);
    this.launchWork(state, (live) => this.makePlan(state, live));
    return state;
  }

  /** A file holding everything a model elsewhere needs to plan this run. It contains no code and no local paths. */
  async planRequest(runId: string, problems: readonly string[] = []): Promise<{ fileName: string; request: BrainRequest }> {
    const s = this.idle(runId, ["awaiting_offline_plan", "awaiting_plan_approval"]);
    const { user } = planPrompt(await this.planInput(s, DEFAULT_TASK_LIMIT));
    const size = sizePrompt(this.goalContext(s));
    return {
      fileName: `relay-plan-request-${runId}.json`,
      request: buildRequest([{
        id: runId, title: s.goal.slice(0, 120), kind: "plan", size: { ...size, user: redactSecrets(size.user) },
        user: redactSecrets(user + (problems.length ? correction(problems) : "")),
      }]),
    };
  }

  /** Accepts a plan made elsewhere under exactly the rules of a live one. The user still has to approve it. */
  async importPlan(runId: string, report: unknown): Promise<{ accepted: boolean; problems: string[]; run: ProjectRunState; request: BrainRequest | null; fileName: string | null }> {
    const s = this.idle(runId, ["awaiting_offline_plan", "awaiting_plan_approval"]);
    const read = readReport(report);
    const answer = read.cases.find((c) => c.id === runId && c.kind === "plan");
    if (!answer) throw new Error("This file answers another run's request.");
    const model = redactSecrets(read.model.id).slice(0, 120);
    // Another round trip costs the user far more than a live retry, so small overlaps are settled here.
    const check = checkPlanCase(answer, { ...(await this.planEnvironment(s)), settleOverlaps: true });
    if (!check.plan) {
      const problems = check.errors.slice(0, 8);
      this.say(s, "PLAN_REJECTED", "relay", "user", null, `The imported plan cannot run. ${problems.join(" ")}`);
      this.save(s);
      return { accepted: false, problems, run: s, ...(await this.planRequest(runId, problems)) };
    }
    s.brain = { route: null, usedBackup: false, attempts: [] };
    await this.propose(s, check.plan, "offline", [
      `Imported from a file. The file says ${model} made this plan on ${read.startedAt.slice(0, 10)}. This is not a live connection to that model.`, ...check.adjustments,
    ]);
    this.save(s);
    return { accepted: true, problems: [], run: s, request: null, fileName: null };
  }

  /** Approves the plan, optionally after the user edited it. An edited plan is validated the same way. */
  async approve(runId: string, edited?: unknown): Promise<ProjectRunState> {
    const s = this.idle(runId, ["awaiting_plan_approval"]);
    if (edited !== undefined) {
      // A person may leave the page out on purpose.
      const check = validatePlan(edited, { ...(await this.planEnvironment(s)), hasPage: undefined });
      if (!check.plan) throw new Error(`The edited plan cannot run. ${check.errors.join(" ")}`);
      const before = new Map(s.plan!.tasks.map((t) => [t.id, t.employeeId]));
      s.handPicked = check.plan.tasks.filter((t) => t.employeeId && t.employeeId !== before.get(t.id)).map((t) => t.id);
      s.plan = check.plan;
      s.planSource = "user";
      s.planNotes = check.adjustments;
      s.tasks = Object.fromEntries(check.plan.tasks.map((t) => [t.id, newTask()]));
    }
    this.say(s, "PLAN_APPROVED", "user", "brain", null, `Plan approved with ${s.plan!.tasks.length} task(s).`);
    for (const c of s.plan!.contracts) this.say(s, "CONTRACT_APPROVED", "user", "team", null, describeContract(c), { contractId: c.id, version: c.version });
    this.run(s);
    return s;
  }

  pause(runId: string): ProjectRunState {
    return this.stop(runId, "paused");
  }

  cancel(runId: string): ProjectRunState {
    return this.stop(runId, "cancelled");
  }

  /**
   * Continues a paused, interrupted or stuck run. A new requirement reaches every later prompt, and
   * finished tasks it affects are reopened. Also how the user asks for changes before merging.
   */
  async resume(runId: string, requirement?: string): Promise<ProjectRunState> {
    const s = this.idle(runId, ["paused", "interrupted", "needs_attention", "awaiting_merge_approval", "awaiting_offline_plan"]);
    const added = requirement?.trim();
    if (s.status === "awaiting_merge_approval" && !added) throw new Error("Describe the change you want.");
    if (added) {
      s.requirements.push(added);
      this.say(s, "REQUIREMENT_CHANGED", "user", "team", null, added);
    }
    if (!s.plan) {
      s.status = "planning";
      this.launchWork(s, (live) => this.makePlan(s, live));
      return s;
    }
    for (const t of Object.values(s.tasks)) {
      if (t.status !== "failed" && t.status !== "running") continue;
      t.status = "pending";
      t.attempts = t.attempts.map((a) => (a.outcome === "failed" ? { ...a, outcome: "message" } : a));
      t.replacements = 0;
      t.error = null;
    }
    s.repairRounds = 0;
    s.reviewRounds = 0;
    s.status = "running";
    this.launchWork(s, async (live) => {
      if (added) await this.reopenFor(s, added, live.controller.signal);
      await this.drive(s, live);
    });
    return s;
  }

  answer(runId: string, questionId: string, text: string): ProjectRunState {
    const s = this.liveState.get(runId) ?? this.get(runId);
    const q = s.questions.find((x) => x.id === questionId);
    if (!q) throw new Error("That question was not found.");
    if (q.answer !== null) throw new Error("That question was already answered.");
    if (!text.trim()) throw new Error("Write an answer first.");
    this.settleQuestion(s, q, text.trim(), "user");
    this.save(s);
    if (this.live.has(runId)) this.live.get(runId)!.wake();
    else if (s.status === "needs_attention") this.run(s);
    return s;
  }

  /** The user changes a shared contract. Work built against the old version is redone. */
  changeContract(runId: string, contractId: string, items: unknown, why: string): ProjectRunState {
    const s = this.liveState.get(runId) ?? this.get(runId);
    const parsed = PlanDraftSchema.shape.contracts.element.shape.items.safeParse(items);
    if (!parsed.success || parsed.data.length === 0) throw new Error("The contract needs at least one item with name, input, output and errors.");
    this.applyContract(s, contractId, parsed.data, why || "Changed by the user.", "user");
    this.save(s);
    if (this.live.has(runId)) this.live.get(runId)!.wake();
    else if (["needs_attention", "awaiting_merge_approval"].includes(s.status)) this.run(s);
    return s;
  }

  /** Where the newest version of the run's page is. A task that is writing web files comes first. */
  lookAt(runId: string): { root: string | null; from: "task" | "combined" | "project" | null; canStart: boolean } {
    const s = this.liveState.get(runId) ?? this.get(runId);
    const there = (root: string | undefined) => (root && pageIn(root) ? root : null);
    const writing = (s.plan?.tasks ?? []).filter((t) => ["running", "waiting_answer"].includes(s.tasks[t.id]?.status ?? "") && t.files.some((f) => /\.(?:html|css)$/i.test(f)));
    for (const t of writing) {
      const root = there(s.tasks[t.id]!.worktree?.worktreePath);
      if (root) return { root, from: "task", canStart: false };
    }
    if (s.status === "completed") return { root: there(s.projectRoot), from: "project", canStart: false };
    const canStart = s.status === "awaiting_merge_approval" && Boolean(s.plan?.launch) && Boolean(s.integration && existsSync(s.integration.worktreePath));
    const root = there(s.integration?.worktreePath) ?? (canStart ? s.integration!.worktreePath : null);
    return { root, from: root ? "combined" : null, canStart };
  }

  /** The combined change, for the user to read before merging. */
  diff(runId: string): string {
    const s = this.get(runId);
    if (!s.integration || !existsSync(s.integration.worktreePath)) return "";
    return getWorktreeDiff({ ...s.integration, baseHeadSha: s.baseHeadSha! }).diffText;
  }

  /** Stops everything because the worker process is exiting. Runs can be resumed later. */
  interruptAll(): void {
    for (const live of this.live.values()) {
      live.stopAs = "interrupted";
      live.controller.abort();
      live.wake();
    }
  }

  merge(runId: string, acceptFindings = false): ApplyWorktreeResult {
    const s = this.idle(runId, ["awaiting_merge_approval", "completed"]);
    if (s.status !== "completed" && s.openFindings?.length && !acceptFindings) throw new Error(`The reviewer still sees ${s.openFindings.length} problem(s). Ask the team to fix them, or choose to merge anyway.`);
    const result = approveMergeCandidate(this.o.store, {
      runId, repoRoot: s.projectRoot, candidatePath: s.candidatePath ?? "", includedFiles: s.includedFiles,
      expectedBaseHeadSha: s.baseHeadSha ?? "", humanApproved: true,
    });
    if (result.status === "applied") {
      this.say(s, "RUN_MERGED", "user", "team", null, result.message);
      this.remember(s);
    }
    return result;
  }

  // ---- Lifecycle -------------------------------------------------------------------------------

  /** In-memory state of live runs, so user actions and workers edit one object. */
  private readonly liveState = new Map<string, ProjectRunState>();

  private idle(runId: string, allowed: RunStatus[]): ProjectRunState {
    if (this.live.has(runId)) throw new Error("This run is still working. Pause it first.");
    const s = this.get(runId);
    if (!allowed.includes(s.status)) throw new Error(`That is not possible while the run is "${s.status.replace(/_/g, " ")}".`);
    return s;
  }

  private stop(runId: string, as: "paused" | "cancelled"): ProjectRunState {
    const live = this.live.get(runId);
    const s = this.liveState.get(runId) ?? this.get(runId);
    if (live) {
      live.stopAs = as;
      live.controller.abort();
      live.wake();
    } else if (["completed", "cancelled"].includes(s.status)) {
      throw new Error(`This run is already ${s.status}.`);
    }
    s.status = as;
    s.summary = as === "paused" ? "Paused. Finished tasks are kept." : "Cancelled. Your project was not changed.";
    this.say(s, as === "paused" ? "RUN_PAUSED" : "RUN_CANCELLED", "user", "team", null, s.summary);
    this.save(s);
    return s;
  }

  private run(s: ProjectRunState): void {
    s.status = "running";
    this.launchWork(s, (live) => this.drive(s, live));
  }

  private launchWork(s: ProjectRunState, work: (live: LiveRun) => Promise<void>): void {
    let wake = () => {};
    const live: LiveRun = { controller: new AbortController(), done: Promise.resolve(), wake: () => wake(), stopAs: null };
    this.wakers.set(s.runId, () => new Promise<void>((r) => (wake = r)));
    this.live.set(s.runId, live);
    this.liveState.set(s.runId, s);
    this.save(s);
    live.done = work(live)
      .catch((err: unknown) => {
        if (live.stopAs) return;
        s.status = "failed";
        s.summary = `Relay hit an internal problem: ${message(err)}`;
        this.say(s, "RUN_FAILED", "relay", "user", null, s.summary);
      })
      .finally(() => {
        if (live.stopAs) s.status = live.stopAs;
        this.live.delete(s.runId);
        this.liveState.delete(s.runId);
        this.wakers.delete(s.runId);
        try {
          this.save(s);
        } catch {
          // The database closes first when the whole worker shuts down; the last save stands.
        }
      });
  }
  private readonly wakers = new Map<string, () => Promise<void>>();

  private save(s: ProjectRunState): void {
    s.updatedAt = new Date().toISOString();
    this.o.store.saveWorkflow({
      id: s.runId, title: s.goal.slice(0, 100), projectRoot: s.projectRoot,
      inputJson: JSON.stringify({ goal: s.goal, projectRoot: s.projectRoot, baseHeadSha: s.baseHeadSha }),
      graphJson: JSON.stringify(s), status: s.status,
      activeNodeId: Object.entries(s.tasks).find(([, t]) => t.status === "running")?.[0] ?? s.status,
      approvedFailover: true,
      pendingSideEffect: ["awaiting_plan_approval", "awaiting_merge_approval", "needs_attention"].includes(s.status),
    });
  }

  private say(s: ProjectRunState, type: string, sender: string, recipient: string, taskId: string | null, body: string, data?: unknown): void {
    // Saved first and always: the record must not depend on whether a window is listening.
    const saved = this.o.store.appendTeamMessage({ runId: s.runId, type, sender, recipient, taskId, body, data });
    this.o.onEvent?.(saved);
  }

  // ---- Planning --------------------------------------------------------------------------------

  private async planEnvironment(s: ProjectRunState) {
    const staff = (await this.o.registry.list()).filter((e) => ["available", "working", "unverified"].includes(e.state));
    return {
      roles: this.o.registry.settings().roles,
      goal: s.goal,
      employeeIds: staff.map((e) => e.id),
      hasFile: (file: string) => existsSync(path.join(s.projectRoot, file)),
      hasPage: scanWorkspaceContext(s.projectRoot, { maxFiles: 400, maxBytesPerFile: 200, maxTotalBytes: 200_000 }).files.some((f) => /\.(?:html|[jt]sx|vue|svelte)$/i.test(f.relPath)),
      hasTypeScript: /"typescript"\s*:/.test(readText(path.join(s.projectRoot, "package.json"))),
      hasTests: scanWorkspaceContext(s.projectRoot, { maxFiles: 400, maxBytesPerFile: 200, maxTotalBytes: 200_000 }).files.some((f) => isTestPath(f.relPath)),
    };
  }

  private memoryFor(s: ProjectRunState, hint: string): string {
    return retrieveRelevantProjectMemory(this.o.store.listProjectMemory(s.projectRoot, { limit: 120 }), {
      projectRoot: s.projectRoot, goal: s.goal, hint, maxEntries: 8, maxChars: 2_400, currentRevision: s.baseHeadSha,
    }).contextBlock;
  }

  private projectFacts(root: string): string {
    const scan = scanWorkspaceContext(root, { maxFiles: 150, maxBytesPerFile: 400, maxTotalBytes: 60_000 });
    let deps = "none";
    try {
      const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as Record<string, Record<string, string>>;
      deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).join(", ") || "none";
    } catch {
      // No package.json yet.
    }
    return scan.files.length === 0
      ? "The project is empty."
      : `Existing files:\n${scan.files.map((f) => `- ${f.relPath} (${f.size} bytes)`).join("\n")}\nInstalled packages: ${deps}`;
  }

  /** Decides how much division a goal deserves before anyone divides it. */
  private async sizeGoal(s: ProjectRunState, signal: AbortSignal): Promise<{ tasks: number }> {
    const reply = await this.askBrain<{ tasks: number }>(s, "Working out the size", {
      ...sizePrompt(this.goalContext(s)), schema: PlanSizeSchema, signal, maxOutputTokens: SIZE_TOKENS,
      check: (v) => {
        const p = PlanSizeSchema.safeParse(v);
        return p.success ? { value: { tasks: taskLimit(p.data) } } : { problems: ["Return userInterface, server, storage and otherParts."] };
      },
    });
    return reply.ok ? reply.value : { tasks: DEFAULT_TASK_LIMIT };
  }

  private goalContext(s: ProjectRunState) {
    return { goal: s.goal, requirements: s.requirements, facts: this.projectFacts(s.projectRoot) };
  }

  private async makePlan(s: ProjectRunState, live: LiveRun): Promise<void> {
    const env = await this.planEnvironment(s);
    this.say(s, "PLANNING_STARTED", "brain", "user", null, "Reading the project and preparing a plan.");
    await this.o.beforePlanning?.();
    const size = await this.sizeGoal(s, live.controller.signal);
    if (live.controller.signal.aborted) return;
    const { system, user } = planPrompt(await this.planInput(s, size.tasks));

    let notes: string[] = [];
    const reply = await this.askBrain<ProjectPlan>(s, "Writing the plan", {
      system, user, schema: PlanDraftSchema.required({ stack: true }), signal: live.controller.signal, maxOutputTokens: PLAN_TOKENS, tries: PLAN_TRIES,
      check: (value, last) => {
        const r = validatePlan(value, { ...env, settleOverlaps: last, maxTasks: size.tasks });
        if (!r.plan) return { problems: r.errors };
        notes = r.adjustments;
        return { value: r.plan };
      },
    });
    if (live.controller.signal.aborted) return;
    s.brain = { route: reply.ok ? reply.route : null, usedBackup: reply.ok && reply.usedBackup, attempts: reply.attempts };
    if (reply.ok) {
      if (reply.usedBackup) {
        const first = reply.attempts.find((a) => a.outcome !== "ok");
        notes.unshift(`The primary Brain was not used${first ? `: ${first.route} ${first.outcome === "failed" ? plainReason(first.detail) : "gave unusable plans"}` : ""}. ${reply.route} made this plan.`);
      }
      await this.propose(s, reply.value, "brain", notes);
    } else {
      // Say so plainly: this is not intelligent planning, just enough structure to continue safely.
      const draft: PlanDraft = {
        objective: s.goal, decisions: [], contracts: [], launch: null,
        tasks: [{
          id: "whole-goal", title: "Complete the whole goal", description: s.goal, role: "general", files: ["src/**", "test/**", "public/**"],
          dependsOn: [], contracts: [], acceptance: ["The goal is met and covered by passing tests"], complexity: "large",
        }],
      };
      await this.propose(s, validatePlan(draft, { ...env, settleOverlaps: true }).plan!, "degraded", [`No Brain produced a usable plan (${reply.reason}). This is a single generic task, not a real plan. Edit it, or cancel and fix the Brain.`]);
    }
  }

  private async planInput(s: ProjectRunState, limit: number) {
    const settings = this.o.registry.settings();
    const { employeeIds } = await this.planEnvironment(s);
    const staff = (await this.o.registry.list()).filter((e) => employeeIds.includes(e.id));
    return {
      ...this.goalContext(s), limit, memory: this.memoryFor(s, "architecture stack contract decision"),
      roles: settings.roles, maxWorkers: settings.maxWorkers, employees: staff.map(describeRecord),
    };
  }

  /** Puts a valid plan in front of the user, whoever made it. */
  private async propose(s: ProjectRunState, plan: ProjectPlan, source: "brain" | "offline" | "degraded", notes: string[]): Promise<void> {
    s.plan = plan;
    s.planSource = source;
    s.planNotes = notes;
    s.tasks = Object.fromEntries(s.plan!.tasks.map((t) => [t.id, newTask()]));
    for (const t of s.plan!.tasks) {
      const pick = await this.o.registry.select(t);
      s.tasks[t.id]!.employeeId = pick.employee?.id ?? null;
      s.tasks[t.id]!.selectionReason = pick.reason;
      s.tasks[t.id]!.standIn = pick.standIn;
    }
    for (const c of s.plan!.contracts) this.say(s, "CONTRACT_PROPOSED", "brain", "user", null, describeContract(c), { contractId: c.id, version: 1 });
    s.status = "awaiting_plan_approval";
    s.summary = s.planSource === "degraded" ? "Planning failed. Review the fallback before continuing." : `Plan ready: ${s.plan!.tasks.length} task(s).`;
    this.say(s, "PLAN_PROPOSED", "brain", "user", null, s.summary);
  }

  // ---- Scheduling ------------------------------------------------------------------------------

  private async drive(s: ProjectRunState, live: LiveRun): Promise<void> {
    const plan = s.plan!;
    const taskOf = (tid: string) => plan.tasks.find((t) => t.id === tid)!;
    if (!s.integration || !existsSync(s.integration.worktreePath)) {
      s.integration = createIsolatedWorktree(s.projectRoot, s.runId, "integration", s.baseHeadSha!);
      this.o.store.saveWorktree({ ...s.integration, patchHash: null, status: "active" });
    }
    // This object is the run's only driver, so a writer lock still stored for it belongs to a dead process.
    for (const t of plan.tasks) {
      for (const old of this.o.store.listManagedSessions({ taskId: `${s.runId}:${t.id}` })) {
        if (old.hasWriterLock) this.o.store.upsertManagedSession({ ...old, status: "stopped", hasWriterLock: false } as never);
      }
    }
    const signal = live.controller.signal;
    for (;;) {
      const inflight = new Map<string, Promise<void>>();
      for (;;) {
        if (!signal.aborted) {
          this.reopenOutdated(s);
          const limit = this.o.registry.settings().maxWorkers;
          for (const t of plan.tasks) {
            if (inflight.size >= limit) break;
            if (inflight.has(t.id) || s.tasks[t.id]!.status !== "pending") continue;
            if (!t.dependsOn.every((d) => s.tasks[d]!.status === "done")) continue;
            if ([...inflight.keys()].some((other) => sharedFiles(taskOf(other), t).length > 0)) continue;
            s.tasks[t.id]!.status = "running";
            const work = this.runTask(s, t, signal)
              .catch((err: unknown) => {
                if (signal.aborted) return;
                Object.assign(s.tasks[t.id]!, { status: "failed", error: `Relay could not run this task: ${message(err)}` });
              })
              .finally(() => {
                if (s.tasks[t.id]!.status === "running") s.tasks[t.id]!.status = "pending";
                inflight.delete(t.id);
                if (!live.stopAs) this.save(s);
              });
            inflight.set(t.id, work);
            s.maxObservedWorkers = Math.max(s.maxObservedWorkers, inflight.size);
          }
        }
        if (inflight.size === 0) break;
        await Promise.race([...inflight.values(), this.wakers.get(s.runId)!()]);
        if (signal.aborted) {
          await Promise.allSettled(inflight.values());
          break;
        }
      }
      if (signal.aborted) return;
      s.overlapMs = measureOverlap(
        Object.values(s.tasks).flatMap((t) => t.attempts.map((a) => ({ start: Date.parse(a.startedAt), end: Date.parse(a.endedAt) }))),
      );
      const stuck = plan.tasks.filter((t) => s.tasks[t.id]!.status !== "done");
      if (stuck.length > 0) {
        const waiting = stuck.filter((t) => s.tasks[t.id]!.status === "waiting_answer");
        const failed = stuck.filter((t) => s.tasks[t.id]!.status === "failed");
        s.status = "needs_attention";
        s.summary = [
          waiting.length ? `Waiting for your answer on ${waiting.map((t) => t.id).join(", ")}.` : "",
          failed.length ? `Could not finish ${failed.map((t) => `${t.id}: ${s.tasks[t.id]!.error}`).join(" ")}` : "",
        ].filter(Boolean).join(" ") || "Nothing can continue.";
        this.say(s, "HUMAN_REQUIRED", "brain", "user", null, s.summary);
        return;
      }
      if (await this.finish(s, signal)) return;
    }
  }

  /** Whether a finished prerequisite was built against an older contract version. */
  private outdated(s: ProjectRunState, taskId: string): boolean {
    const version = new Map(s.plan!.contracts.map((c) => [c.id, c.version]));
    return [...prerequisites(s.plan!.tasks, taskId)].some((d) => Object.entries(s.tasks[d]!.builtAgainst).some(([c, v]) => version.get(c) !== v));
  }

  /** Reopens finished tasks whose contract has since changed, and everything built on them. */
  private reopenOutdated(s: ProjectRunState): void {
    const version = new Map(s.plan!.contracts.map((c) => [c.id, c.version]));
    for (const t of s.plan!.tasks) {
      const st = s.tasks[t.id]!;
      if (st.status !== "done") continue;
      const old = t.contracts.filter((c) => (st.builtAgainst[c] ?? 0) !== version.get(c));
      if (old.length > 0) this.reopen(s, t.id, `Contract ${old.join(", ")} changed after you finished. Update your files to match the current version.`);
    }
  }

  private reopen(s: ProjectRunState, taskId: string, feedback: string): void {
    const st = s.tasks[taskId]!;
    Object.assign(st, { status: "pending", completedAt: null, error: null, attempts: st.attempts.map((a) => ({ ...a, outcome: a.outcome === "failed" ? "message" : a.outcome })) });
    st.feedback.push(feedback);
    this.say(s, "TASK_REOPENED", "brain", taskId, taskId, feedback);
  }

  private async reopenFor(s: ProjectRunState, requirement: string, signal: AbortSignal): Promise<void> {
    const known = new Set(s.plan!.tasks.map((t) => t.id));
    const reply = await this.askBrain<string[]>(s, "Finding what must change", {
      system: "You are the project manager. Decide which tasks must change to satisfy a new requirement. Include every task that implements, displays or tests it. Answer with JSON.",
      user: `NEW REQUIREMENT: ${requirement}\n\nTASKS:\n${s.plan!.tasks.map((t) => `- ${t.id}: ${t.title}. ${t.description} Files: ${t.files.join(", ")}`).join("\n")}`,
      schema: z.object({ taskIds: z.array(z.string()) }), signal, maxOutputTokens: 300,
      check: (v) => {
        const ids = (z.object({ taskIds: z.array(z.string()) }).safeParse(v).data?.taskIds ?? []).filter((x) => known.has(x));
        return ids.length > 0 ? { value: ids } : { problems: [`Name at least one of: ${[...known].join(", ")}.`] };
      },
    });
    // Without a usable answer, redo everything rather than risk ignoring the user.
    const affected = reply.ok ? reply.value : [...known];
    for (const tid of affected) {
      if (s.tasks[tid]!.status === "done") this.reopen(s, tid, `New requirement from the user: ${requirement}`);
      else s.tasks[tid]!.feedback.push(`New requirement from the user: ${requirement}`);
    }
    this.say(s, "REQUIREMENT_ASSIGNED", "brain", "team", null, `"${requirement}" affects ${affected.join(", ")}${reply.ok ? "" : " (the Brain gave no usable answer, so every task is included)"}.`);
  }

  // ---- One task --------------------------------------------------------------------------------

  private async runTask(s: ProjectRunState, task: PlanTask, signal: AbortSignal): Promise<void> {
    const st = s.tasks[task.id]!;
    const integration = s.integration!;
    const head = inspectGitRepo(integration.worktreePath).headSha!;
    st.startedAt ??= new Date().toISOString();
    st.error = null;
    // Continue in the same worktree unless teammates' work has moved on; then carry progress over.
    if (!st.worktree || !existsSync(st.worktree.worktreePath) || st.worktree.baseHeadSha !== head) {
      const previous = st.worktree && existsSync(st.worktree.worktreePath) ? st.worktree : null;
      const fresh = createIsolatedWorktree(s.projectRoot, s.runId, task.id, head);
      if (previous) {
        const unfinished = getWorktreeDiff(previous).changedFiles.filter((f) => ownsFile(task.files, f));
        if (unfinished.length > 0) {
          const edits = unfinished.flatMap((rel) => {
            const { absPath } = validateRelPath(previous.worktreePath, rel);
            return existsSync(absPath) ? [this.edit(fresh.worktreePath, rel, readFileSync(absPath, "utf8"))] : [];
          });
          if (edits.length > 0) applyApprovedPatch(fresh.worktreePath, edits, { humanApproved: true });
        }
      }
      st.worktree = fresh;
    }
    const wt = st.worktree;
    // Work that comes back stays with whoever solved it, not with someone who could not.
    const solver = st.attempts.filter((a) => a.outcome === "accepted").at(-1)?.employeeId;
    const accepted = new Set(st.attempts.filter((a) => a.outcome === "accepted").map((a) => a.employeeId));
    let failedHere = new Set(solver && !s.handPicked?.includes(task.id) ? st.attempts.filter((a) => a.outcome === "rejected" && !accepted.has(a.employeeId)).map((a) => a.employeeId) : []);
    const failedBefore = failedHere.size;
    let employee: EmployeeView | null = null;
    let sessionId = "";
    let triesLeft = 0;
    let repairs = 0;
    let lastFiles = "";

    const release = (status: "completed" | "failed" | "stopped") => {
      if (!sessionId || !employee) return;
      this.o.supervisor.fenceWriter(`${s.runId}:${task.id}`, sessionId);
      this.o.store.upsertManagedSession({
        id: sessionId, taskId: `${s.runId}:${task.id}`, projectRoot: s.projectRoot, role: "builder", provider: employee.provider,
        modelId: employee.modelId, worktreeId: wt.id, status, hasWriterLock: false, lastDiffHash: null, retryCount: repairs,
        outputLog: "", decisionSummary: `${task.id}: ${status}`,
      });
      sessionId = "";
    };

    for (let n = 1; ; n++) {
      if (signal.aborted) return release("stopped");
      if (n > LIMITS.attemptsPerTask) {
        release("failed");
        return this.giveUp(s, task, `No acceptable result after ${LIMITS.attemptsPerTask} attempts. ${st.feedback.at(-1) ?? ""}`);
      }
      if (!employee) {
        const down = new Set(st.attempts.filter((a) => failedHere.has(a.employeeId) && a.kind && isProviderFailure(a.kind)).map((a) => a.employeeId));
        let pick = await this.o.registry.select(task, { exclude: failedHere, down, byHand: s.handPicked?.includes(task.id) });
        // When everyone with this role has failed, whoever fixes code for the team takes over, unless the user chose one model for it.
        const chosen = this.o.registry.profiles().some((p) => p.enabled && p.pinnedRoles.includes(task.role));
        if (!pick.employee && failedHere.size > 0 && !chosen) pick = await this.o.registry.select({ ...task, role: "debugger" }, { exclude: failedHere });
        if (!pick.employee && failedBefore > 0 && failedHere.size === failedBefore) {
          failedHere = new Set();
          pick = await this.o.registry.select(task, { byHand: s.handPicked?.includes(task.id) });
        }
        if (!pick.employee) {
          const last = st.attempts.at(-1);
          return this.giveUp(s, task, failedHere.size > 0 ? `${last?.detail ?? "The assigned employee failed."} No other employee is available. ${pick.reason}` : pick.reason);
        }
        const replacing = st.employeeId && failedHere.has(st.employeeId) ? st.employeeId : null;
        employee = pick.employee;
        st.employeeId = employee.id;
        st.selectionReason = pick.reason;
        st.standIn = pick.standIn;
        triesLeft = LIMITS.tryPerEmployee;
        repairs = 0;
        sessionId = id("sess");
        const lock = this.o.supervisor.startWriterSession(this.o.store, {
          sessionId, taskId: `${s.runId}:${task.id}`, projectRoot: s.projectRoot, role: "builder",
          provider: employee.provider, modelId: employee.modelId, worktree: wt, decisionSummary: pick.reason,
        });
        if (!lock.ok) return this.giveUp(s, task, lock.error);
        if (replacing) this.say(s, "WORKER_REPLACED", "brain", employee.id, task.id, `${employee.id} takes over from ${replacing}. ${st.attempts.at(-1)?.detail ?? ""}`, { from: replacing, to: employee.id });
        this.say(s, "TASK_ASSIGNED", "brain", employee.id, task.id, pick.reason, { ranked: pick.ranked });
        this.save(s);
      }
      const worker = employee;
      const controller = new AbortController();
      const onStop = () => controller.abort();
      signal.addEventListener("abort", onStop, { once: true });
      this.o.supervisor.registerAbort(sessionId, controller);
      const startedAt = new Date().toISOString();
      const t0 = Date.now();
      const log = (outcome: TaskAttempt["outcome"], kind: FailureKind | null, detail: string) =>
        st.attempts.push({ employeeId: worker.id, startedAt, endedAt: new Date().toISOString(), outcome, kind, detail: clip(detail, 600) });
      const score = (passed: boolean, kind: FailureKind | null, detail = "") =>
        this.o.registry.finish({
          employeeId: worker.id, runId: s.runId, taskId: task.id, role: task.role, language: taskLanguage(task.files),
          passed, failureKind: kind, repairs, latencyMs: Date.now() - t0, source: "project", detail,
        });

      const versions = Object.fromEntries(s.plan!.contracts.filter((c) => task.contracts.includes(c.id)).map((c) => [c.id, c.version]));
      const context = this.workerPrompt(s, task, worker, failedHere.size > 0);
      this.say(s, "TASK_STARTED", worker.id, "brain", task.id, `Attempt ${n} at "${task.title}".`);
      this.o.registry.begin(worker.id, task.id);
      const live = this.feed.open(s.runId, { key: task.id, role: task.role, title: task.title, employeeId: worker.id });
      let text: string;
      let cutOff = false;
      try {
        text = (await this.o.call({
          route: worker, system: context.system, user: context.user, signal: controller.signal, onLive: live.onLive,
          timeoutMs: this.o.workerTimeoutMs ?? 240_000, maxOutputTokens: replyTokens(worker),
          // The same prompt at the same temperature tends to repeat the same mistake.
          temperature: Math.min(0.8, Math.round((0.2 + repairs * 0.2) * 10) / 10),
          workspace: { runId: s.runId, taskId: task.id, projectRoot: s.projectRoot, worktreeId: wt.id, worktreePath: wt.worktreePath },
        })).text;
      } catch (caught) {
        let err: unknown = caught;
        // Keep files that were finished before the limit instead of asking for all of them again.
        text = err instanceof CutOffError && !signal.aborted ? err.partial : "";
        cutOff = text !== "" && parseWorkerReply(text, wt.worktreePath, task.files).edits.length > 0;
        if (cutOff) err = null;
        if (err !== null) {
        const detail = message(err);
        const kind: FailureKind = controller.signal.aborted ? "cancelled" : classifyFailure(detail);
        log("failed", kind, detail);
        score(false, kind, detail);
        if (signal.aborted) return release("stopped");
        this.say(s, "WORKER_FAILED", worker.id, "brain", task.id, `${kind.replace(/_/g, " ")}: ${detail}`, { kind });
        if (kind === "environment") {
          release("failed");
          return this.giveUp(s, task, `This is a problem with the project or this computer, so another employee would not help: ${detail}`);
        }
        if (kind === "invalid_output" && --triesLeft > 0) {
          st.feedback.push(`Your last reply was unusable: ${detail} Send smaller, complete files.`);
          continue;
        }
        release("failed");
        if (!this.mayReplace(s, task, worker, failedHere)) return;
        employee = null;
        continue;
        }
      } finally {
        live.done();
        signal.removeEventListener("abort", onStop);
      }
      // A paused or replaced worker may still answer late. Its answer must not count.
      if (signal.aborted || !this.o.supervisor.isWriterFenceValid(`${s.runId}:${task.id}`, sessionId)) {
        this.o.registry.finish({ employeeId: worker.id, runId: s.runId, taskId: task.id, role: task.role, language: "other", passed: false, failureKind: "cancelled", repairs: 0, latencyMs: 0, source: "project" });
        return release("stopped");
      }

      const reply = parseWorkerReply(text, wt.worktreePath, task.files);
      const wait = await this.handleMessages(s, task, worker, reply, signal);
      if (signal.aborted) return release("stopped");
      if (wait === "human") {
        log("message", null, "Waiting for the user.");
        score(false, "cancelled");
        release("stopped");
        st.status = "waiting_answer";
        return;
      }
      if (wait === "again") {
        log("message", null, "Asked for information and will continue with the answer.");
        score(false, "cancelled");
        // A contract change can outdate the finished files this task depends on. Let those be redone first.
        if (this.outdated(s, task.id)) return release("stopped");
        continue;
      }

      const files = JSON.stringify(reply.edits.map((e) => [e.relPath, e.newContent]));
      const repeated = reply.edits.length > 0 && (files === lastFiles || reply.edits.every((e) => readText(path.join(wt.worktreePath, e.relPath)) === e.newContent));
      lastFiles = files;
      const problems = this.accept(s, task, wt, reply, context.shown);
      const diff = getWorktreeDiff(wt).changedFiles;
      if (problems.length === 0) {
        const later = (rel: string) => s.plan!.tasks.some((t) => t.id !== task.id && (s.tasks[t.id]!.status !== "done" ? ownsFile(t.files, rel) : s.tasks[t.id]!.changedFiles.includes(rel)));
        const check = checkFiles(wt.worktreePath, task, diff.length > 0 ? diff : reply.edits.length > 0 ? st.changedFiles : [], later);
        problems.push(...check.problems);
        const entry = s.plan!.launch;
        if (problems.length === 0 && !check.waiting && entry && task.files.some((f) => entry === `node ${f}`)) {
          const launch = await checkLaunch(wt.worktreePath, entry, signal, { expect: "starts", endpoints: endpointsOf(s.plan!.contracts, task).filter((e) => !PAGE_ADDRESS.test(e)) });
          discardStray(wt, diff);
          if (signal.aborted) return release("stopped");
          if (!launch.ok) problems.push(`Relay ran "${entry}" and it did not work: ${launch.detail}`);
        }
        // Once everyone else has finished, the whole project can be tested, whoever wrote the tests.
        const lastOne = s.plan!.tasks.every((t) => t.id === task.id || s.tasks[t.id]!.status === "done");
        if (problems.length === 0 && (check.testsRunnable || (lastOne && s.repairRounds > 0))) {
          st.testsHaveRun = true;
          const tests = await runApprovedProjectTest(wt.worktreePath, { commandId: s.testCommand, scriptRelPath: s.testScript ?? undefined, timeoutMs: 30_000 });
          // Tests may write data files; those are not part of the work.
          discardStray(wt, diff);
          if (signal.aborted) return release("stopped");
          if (!tests.passed) {
            const failure = `Relay ran ${tests.commandLabel} and it failed:\n${describeTestFailure(wt.worktreePath, `${tests.stdout}\n${tests.stderr}`)}`;
            problems.push(failure);
            // The mistake may be in a teammate's finished file, which this employee may not touch.
            const others = s.plan!.tasks.filter((t) => t.id !== task.id && s.tasks[t.id]!.status === "done");
            if (others.length > 0 && s.repairRounds < LIMITS.repairRounds) {
              const blamed = await this.assignRepair(s, failure, wt.worktreePath, [task, ...others], task.id, signal);
              if (signal.aborted) return release("stopped");
              if (blamed.taskId !== task.id) {
                s.repairRounds += 1;
                if (diff.length > 0) integrateFiles(wt, integration, diff, `relay: ${task.title}`);
                log("message", null, `Work kept. The failure was traced to ${blamed.taskId}.`);
                score(false, "cancelled");
                release("completed");
                Object.assign(st, { status: "done", worktree: null, builtAgainst: versions, completedAt: new Date().toISOString(), feedback: [], error: null });
                st.changedFiles = Array.from(new Set([...st.changedFiles, ...diff])).sort();
                this.reopen(s, blamed.taskId, `${blamed.instruction ? `The project manager says: ${blamed.instruction}\n` : ""}${failure}`);
                return;
              }
              if (blamed.instruction) problems.push(`The project manager says: ${blamed.instruction}`);
            }
          }
        }
      }
      if (problems.length === 0) {
        integrateFiles(wt, integration, diff, `relay: ${task.title}`);
        log("accepted", null, `Accepted ${diff.join(", ") || "without changes"}.`);
        score(true, null);
        release("completed");
        Object.assign(st, { status: "done", worktree: null, builtAgainst: versions, completedAt: new Date().toISOString(), feedback: [], error: null });
        st.changedFiles = Array.from(new Set([...st.changedFiles, ...diff])).sort();
        this.say(s, "TASK_COMPLETED", worker.id, "brain", task.id, `Finished: ${diff.join(", ") || "no change was needed"}.`, { files: diff });
        return;
      }

      if (cutOff) problems.unshift("Your reply was cut off. Its complete files were saved; send only what is missing or wrong, without long comments.");
      if (repeated) problems.unshift("You sent exactly the same files as last time.");
      st.startAfresh = repeated;
      const detail = problems.join("\n");
      log("rejected", "verification", detail);
      repairs += 1;
      triesLeft -= 1;
      st.feedback = [...st.feedback.filter((f) => !f.startsWith("Relay checked")), `Relay checked your files and found problems:\n${detail}`];
      if (triesLeft > 0) {
        this.o.registry.finish({ employeeId: worker.id, runId: s.runId, taskId: task.id, role: task.role, language: "other", passed: false, failureKind: "cancelled", repairs: 0, latencyMs: 0, source: "project" });
        this.say(s, "REPAIR_REQUESTED", "relay", worker.id, task.id, clip(detail, 900));
        this.save(s);
        continue;
      }
      score(false, "verification", detail);
      release("failed");
      if (!this.mayReplace(s, task, worker, failedHere)) return;
      employee = null;
    }
  }

  private edit(root: string, relPath: string, newContent: string): PatchFileEdit {
    return { relPath, newContent, expectedSha256: getSha(root, relPath) };
  }

  /** Decides whether someone else may try. When not, records why and leaves the task for the user. */
  private mayReplace(s: ProjectRunState, task: PlanTask, worker: EmployeeView, failedHere: Set<string>): boolean {
    const st = s.tasks[task.id]!;
    const why = st.attempts.at(-1)?.detail ?? "";
    failedHere.add(worker.id);
    const kind = st.attempts.at(-1)?.kind;
    // Bad work by the model the user chose is theirs to judge. A model that cannot work at all gets a stand-in.
    if (worker.pinnedRoles.includes(task.role) && !(this.o.registry.settings().backup && kind && isProviderFailure(kind))) {
      this.giveUp(s, task, `${worker.id} is pinned to ${task.role} work, so Relay did not replace it. ${why}`);
      return false;
    }
    if (st.replacements >= this.o.registry.settings().maxReplacements) {
      this.giveUp(s, task, `Reached the limit of ${st.replacements} replacement(s). ${why}`);
      return false;
    }
    st.replacements += 1;
    return true;
  }

  private giveUp(s: ProjectRunState, task: PlanTask, why: string): void {
    Object.assign(s.tasks[task.id]!, { status: "failed", error: clip(why.trim(), 900) });
    this.say(s, "BLOCKER_REPORTED", "relay", "user", task.id, clip(why.trim(), 900));
  }

  /** Writes the permitted part of a reply and returns what was wrong with the rest. */
  private accept(s: ProjectRunState, task: PlanTask, wt: ManagedWorktree, reply: WorkerReply, shown: readonly string[]): string[] {
    const st = s.tasks[task.id]!;
    const problems = reply.rejectedPaths.map((p) => `${p} is not a path you may write.`);
    const screened = screenEdits(wt.worktreePath, task, reply.edits, (rel) => readFileAt(s.projectRoot, s.baseHeadSha!, rel), st.testsHaveRun);
    const writable = screened.accepted.filter((e) => {
      if (e.expectedSha256 === null || shown.includes(e.relPath)) return true;
      st.extraFiles.push(e.relPath);
      problems.push(`${e.relPath} already exists and you had not seen it. It is included now; keep what it does.`);
      return false;
    });
    for (const r of screened.refused) {
      if (r.ownership) this.say(s, "UNAUTHORIZED_EDIT", "relay", "brain", task.id, `${r.relPath} ${r.reason}. It was not written.`);
      // A stray extra file is dropped; the task fails only if its own work is missing or wrong.
      if (!r.ownership || screened.accepted.length === 0) problems.push(`${r.relPath} was refused: it ${r.reason}.`);
    }
    if (writable.length > 0) {
      if (st.feedback.length > 0) {
        for (const e of writable) {
          if (isTestPath(e.relPath) && e.expectedSha256 && !s.testsRevised.includes(e.relPath)) s.testsRevised.push(e.relPath);
        }
      }
      const res = applyApprovedPatch(wt.worktreePath, writable, { humanApproved: true });
      if (res.status !== "applied") problems.push(res.message);
    }
    // Employees with their own file tools write directly, so check the worktree and not just the reply.
    const stray = getWorktreeDiff(wt).changedFiles.filter((f) => !ownsFile(task.files, f));
    if (stray.length > 0) {
      this.say(s, "UNAUTHORIZED_EDIT", "relay", "brain", task.id, `Changed files outside this task: ${stray.join(", ")}.`);
      problems.push(`You changed files this task does not own: ${stray.join(", ")}. Restore them.`);
    }
    return problems;
  }

  private workerPrompt(s: ProjectRunState, task: PlanTask, worker: EmployeeView, takingOver: boolean): { system: string; user: string; shown: string[] } {
    const plan = s.plan!;
    const st = s.tasks[task.id]!;
    const before = prerequisites(plan.tasks, task.id);
    const related = [...before].flatMap((d) => s.tasks[d]!.changedFiles).concat(st.extraFiles);
    const scan = scanWorkspaceContext(st.worktree!.worktreePath, { maxFiles: 400, maxBytesPerFile: 60_000, maxTotalBytes: 1_500_000, maxDepth: 8 });
    // Roughly three characters per token, after leaving room for the reply and instructions.
    const budget = Math.min(48_000, Math.max(6_000, ((worker.contextTokens ?? 24_000) - replyTokens(worker) - 2_500) * 3));
    // Whoever repairs a failure needs to see the files it names, above all the failing test.
    const failure = st.feedback.join("\n").replace(/\\/g, "/");
    related.push(...scan.files.map((f) => f.relPath).filter((f) => failure.includes(f)));
    // Shown its own broken file, a small model copies it. Files the user already had are always shown,
    // and so is everything to an employee who takes over.
    const dropped = st.startAfresh && !takingOver ? st.changedFiles.concat(task.files).filter((f, i, all) => all.indexOf(f) === i && ownsFile(task.files, f) && scan.files.some((x) => x.relPath === f) && readFileAt(s.projectRoot, s.baseHeadSha!, f) === null) : [];
    const files = relevantFiles(scan.files.filter((f) => !f.truncated && !dropped.includes(f.relPath)), task, related, budget);
    const role = this.o.registry.settings().roles.find((r) => r.id === task.role);
    const contracts = plan.contracts.filter((c) => task.contracts.includes(c.id));
    const others = plan.tasks.filter((t) => t.id !== task.id);
    const decisions = this.o.store
      .listTeamMessages(s.runId)
      .filter((m) => m.type === "DECISION_MADE" && m.taskId !== task.id && (before.has(m.taskId ?? "") || others.some((t) => t.id === m.taskId && t.contracts.some((c) => task.contracts.includes(c)))))
      .slice(-6);
    const answered = s.questions.filter((q) => q.answer !== null && (q.taskId === task.id || q.answeredBy === "user")).slice(-5);
    const entry = /^node (.+)$/.exec(plan.launch ?? "")?.[1];
    const installed = /"(?:dependencies)"\s*:\s*\{\s*"/.test(readText(path.join(st.worktree!.worktreePath, "package.json")));
    const inPlace = worker.tools.includes(EDITS_IN_PLACE);
    const system = `You are the ${role?.label ?? task.role} on a software team. Complete exactly one task.
- Write only these files: ${task.files.join(", ")}. Relay rejects anything else.
- Follow the contracts exactly: names, paths, fields, status codes. Teammates are building against them right now.
- Use only Node.js built-in modules and installed packages. Use ES modules (import/export) in .mjs files. Browser code is plain JavaScript.
- A server reads its port from process.env.PORT (default 3000) and its data folder from process.env.DATA_DIR (default "data" beside the server file, created when missing). It starts as soon as its file is run. Never commit data files.
- Tests use node:test and node:assert/strict, exercise the real code, and finish on their own.${entry && task.files.some(isTestPath) ? `
- Test the real server through HTTP. Start your test file with exactly this working helper, then add short tests that call fetch(base + "/..."). To check that data survives a restart, call await stop() and then await start(). Never write a stand-in server. There is no browser or DOM; check a page only by fetching it. If the contract is unclear, choose one reading and move on; never discuss it in comments. Every test starts with a fresh server and no data, so each test first does every step it needs itself. Work out by hand what each step returns before you assert it. node:assert has no isArray, includes or lengthOf; use assert.ok(Array.isArray(x)).
${serverTestHelper(entry)}` : ""}${entry && task.files.includes(entry) && !installed ? `
- With plain node:http, a request body arrives in pieces and must be awaited, and one route needs both its path and its method checked. These general helpers are correct; use them as they are:
${HTTP_HELPERS}` : ""}
- What the page tells people must be true. Say "sent", "paid" or "saved" only when the code really did it, and say so when something stays in this browser only.
- Never write placeholders or leave parts out.${inPlace ? "" : ` Your whole reply must fit in about ${Math.floor(replyTokens(worker) / 13 / 50) * 50} lines, so write compact code without repetition.`}

${inPlace ? editRules : replyRules(task.files)}`;
    const user = [
      `PROJECT GOAL: ${s.goal}`,
      s.requirements.length ? `REQUIREMENTS ADDED BY THE USER (these override anything older):\n${s.requirements.map((r) => `- ${r}`).join("\n")}` : "",
      `YOUR TASK (${task.id}): ${task.title}\n${task.description}`,
      `DONE WHEN:\n${task.acceptance.map((a) => `- ${a}`).join("\n")}`,
      contracts.map(describeContract).join("\n\n"),
      plan.stack?.length ? `TECHNOLOGY:\n${plan.stack.map((x) => `- ${x.part}: ${x.choice}`).join("\n")}` : "",
      plan.decisions.length ? `TEAM DECISIONS:\n${plan.decisions.map((d) => `- ${d}`).join("\n")}` : "",
      decisions.length ? `NOTES FROM TEAMMATES:\n${decisions.map((m) => `- ${m.taskId}: ${m.body}`).join("\n")}` : "",
      others.length ? `TEAMMATES' FILES (do not write these):\n${others.map((t) => `- ${t.id} (${t.role}): ${t.files.join(", ")}${s.tasks[t.id]!.status === "done" ? " [finished]" : ""}`).join("\n")}` : "",
      this.memoryFor(s, `${task.title} ${task.role}`),
      files.text ? `CURRENT FILES:\n${files.text}` : "There are no relevant files yet.",
      answered.length ? `ANSWERS:\n${answered.map((q) => `- Q: ${q.question}\n  A (${q.answeredBy}): ${q.answer}`).join("\n")}` : "",
      takingOver ? `HANDOFF: You are taking over. Previous attempts:\n${st.attempts.slice(-3).map((a) => `- ${a.employeeId}: ${a.kind ?? a.outcome}: ${clip(a.detail, 400)}`).join("\n")}\nTheir files are shown above. Keep what is correct.` : "",
      st.feedback.length ? `FIX THIS NOW:\n${st.feedback.slice(-3).join("\n\n")}` : "",
      dropped.length ? `Your last version of ${dropped.join(", ")} is not shown, because repeating it did not help. Write ${dropped.length > 1 ? "them" : "it"} again from the start, shorter and simpler, without these problems.` : "",
    ].filter(Boolean).join("\n\n");
    return { system, user, shown: [...files.included, ...dropped] };
  }

  // ---- Communication ---------------------------------------------------------------------------

  /** Routes a worker's messages through the Brain. Returns what the task should do next. */
  private async handleMessages(s: ProjectRunState, task: PlanTask, worker: EmployeeView, reply: WorkerReply, signal: AbortSignal): Promise<"continue" | "again" | "human"> {
    const st = s.tasks[task.id]!;
    const wrote = reply.edits.length > 0;
    let again = false;
    for (const d of reply.decisions) this.say(s, "DECISION_MADE", worker.id, "team", task.id, d);

    const wanted = reply.fileRequests.filter((f) => !st.extraFiles.includes(f));
    for (const f of wanted) {
      this.say(s, "CONTEXT_REQUESTED", worker.id, "brain", task.id, f);
      try {
        const { absPath, relPath } = validateRelPath(st.worktree!.worktreePath, f);
        if (existsSync(absPath)) {
          st.extraFiles.push(relPath);
          again ||= !wrote;
        } else st.feedback.push(`${relPath} does not exist${s.plan!.tasks.some((t) => ownsFile(t.files, relPath)) ? " yet; a teammate is building it. Rely on the contract" : ""}.`);
      } catch {
        st.feedback.push(`${f} may not be read.`);
      }
      again ||= !wrote;
    }

    for (const c of reply.contractChanges) {
      const contract = s.plan!.contracts.find((x) => x.id === c.contractId);
      if (!contract) continue;
      this.say(s, "CONTRACT_PROPOSED", worker.id, "brain", task.id, c.change, { contractId: contract.id });
      if (s.contractChanges >= LIMITS.contractChanges) {
        this.say(s, "CONTRACT_REJECTED", "brain", worker.id, task.id, "The contract has changed too often in this run. Keep to the current version.");
        continue;
      }
      const shape = z.object({ approve: z.boolean(), reason: z.string(), items: PlanDraftSchema.shape.contracts.element.shape.items });
      const verdict = await this.askBrain<z.infer<typeof shape>>(s, "Deciding on a change", {
        system: "You are the project manager. An employee asks to change a shared contract. Approve only if the work is impossible or wrong without it; preferences are not a reason, because every change makes teammates redo work. If you approve, return the complete updated list of items. Answer with JSON.",
        user: `${describeContract(contract)}\n\nREQUESTED BY ${task.id}: ${c.change}`,
        schema: shape, signal, maxOutputTokens: 1_500,
        check: (v) => {
          const p = shape.safeParse(v);
          if (!p.success) return { problems: ["Return approve, reason and items."] };
          return p.data.approve && p.data.items.length === 0 ? { problems: ["Return every contract item, including unchanged ones."] } : { value: p.data };
        },
      });
      if (!verdict.ok || !verdict.value.approve) {
        const reason = verdict.ok ? verdict.value.reason : "The Brain could not decide, so the contract stays as it is.";
        this.say(s, "CONTRACT_REJECTED", "brain", worker.id, task.id, reason);
        st.feedback.push(`Contract change refused: ${reason}`);
        again ||= !wrote;
        continue;
      }
      this.applyContract(s, contract.id, verdict.value.items, verdict.value.reason, "brain");
      st.feedback.push(`Contract ${contract.id} was updated as you asked. Write your files against the version shown above.`);
      again = true;
    }

    // Once files arrive, a question is a remark; the checks decide whether the work is good.
    if (wrote) return again ? "again" : "continue";
    for (const text of [...reply.questions, ...reply.blockers.map((b) => `I am blocked: ${b}`)]) {
      const q: RunQuestion = { id: id("q"), taskId: task.id, question: text.slice(0, 600), answer: null, answeredBy: null };
      s.questions.push(q);
      this.say(s, text.startsWith("I am blocked") ? "BLOCKER_REPORTED" : "QUESTION_ASKED", worker.id, "brain", task.id, q.question, { questionId: q.id });
      st.questionsAsked += 1;
      if (st.questionsAsked > LIMITS.questionsPerTask) {
        this.settleQuestion(s, q, "No more questions. Decide sensibly within the contract, state it as a DECISION, and write the files.", "relay");
        again = true;
        continue;
      }
      const shape = z.object({ answer: z.string(), needsHuman: z.boolean() });
      const res = await this.askBrain<z.infer<typeof shape>>(s, "Answering a question", {
        system: "You are the project manager answering an employee. Use the contracts, decisions and requirements. For a routine technical choice, decide it yourself. Set needsHuman to true only when the answer depends on what the user wants and nothing here settles it. Answer with JSON, in at most three sentences.",
        user: [
          `GOAL: ${s.goal}`, s.requirements.map((r) => `REQUIREMENT: ${r}`).join("\n"), s.plan!.contracts.map(describeContract).join("\n\n"),
          `DECISIONS:\n${s.plan!.decisions.map((d) => `- ${d}`).join("\n") || "none"}`,
          `EARLIER ANSWERS:\n${s.questions.filter((x) => x.answer).map((x) => `- ${x.question} -> ${x.answer}`).join("\n") || "none"}`,
          this.memoryFor(s, q.question), `QUESTION FROM ${task.id} (${task.role}): ${q.question}`,
        ].filter(Boolean).join("\n\n"),
        schema: shape, signal, maxOutputTokens: 400,
        check: (v) => {
          const p = shape.safeParse(v);
          return p.success && (p.data.needsHuman || p.data.answer.trim()) ? { value: p.data } : { problems: ["Return answer and needsHuman."] };
        },
      });
      if (signal.aborted) return "again";
      if (res.ok && !res.value.needsHuman) {
        this.settleQuestion(s, q, res.value.answer.trim(), "brain");
        again = true;
      } else {
        this.say(s, "HUMAN_REQUIRED", "brain", "user", task.id, q.question, { questionId: q.id });
        return "human";
      }
    }
    return again ? "again" : "continue";
  }

  private settleQuestion(s: ProjectRunState, q: RunQuestion, answer: string, by: string): void {
    q.answer = redactSecrets(answer).slice(0, 1_500);
    q.answeredBy = by;
    const st = q.taskId ? s.tasks[q.taskId] : undefined;
    if (st?.status === "waiting_answer") st.status = "pending";
    this.say(s, "QUESTION_ANSWERED", by, q.taskId ?? "team", q.taskId, q.answer, { questionId: q.id });
  }

  private applyContract(s: ProjectRunState, contractId: string, items: Contract["items"], why: string, by: string): void {
    const contract = s.plan?.contracts.find((c) => c.id === contractId);
    if (!contract) throw new Error(`Contract "${contractId}" was not found.`);
    contract.items = items;
    contract.version += 1;
    s.contractChanges += 1;
    const affected = s.plan!.tasks.filter((t) => t.contracts.includes(contractId)).map((t) => t.id);
    this.say(s, "CONTRACT_CHANGED", by, affected.join(", "), null, `${why}\n${describeContract(contract)}`, { contractId, version: contract.version, affected });
  }

  // ---- Integration -----------------------------------------------------------------------------

  /** Tests the combined work. Returns false when a repair was assigned and scheduling must go on. */
  private async finish(s: ProjectRunState, signal: AbortSignal): Promise<boolean> {
    const root = s.integration!.worktreePath;
    s.summary = "Testing the combined work.";
    this.save(s);
    s.tests = await runApprovedProjectTest(root, { commandId: s.testCommand, scriptRelPath: s.testScript ?? undefined, timeoutMs: 60_000, store: this.o.store, workflowId: s.runId });
    restoreIntegration(s.integration!);
    if (signal.aborted) return true;
    this.say(s, "TESTS_RUN", "relay", "team", null, `${s.tests.commandLabel} ${s.tests.passed ? "passed" : "failed"} on the combined work.`, { exitCode: s.tests.exitCode });
    let failure = s.tests.passed ? null : `Relay ran ${s.tests.commandLabel} on the combined project and it failed:\n${describeTestFailure(root, `${s.tests.stdout}\n${s.tests.stderr}`)}`;
    if (!failure && s.plan!.launch) {
      const files = committedFiles(s.integration!, s.baseHeadSha!);
      s.launch = await checkLaunch(root, s.plan!.launch, signal, { expect: files.some((f) => f.endsWith(".html")) ? "page" : "answers", endpoints: endpointsOf(s.plan!.contracts) });
      restoreIntegration(s.integration!);
      if (signal.aborted) return true;
      this.say(s, "LAUNCH_CHECKED", "relay", "team", null, s.launch.detail, { ok: s.launch.ok });
      if (!s.launch.ok) failure = `Relay started the program with "${s.launch.command}" and it did not work: ${s.launch.detail}`;
    }
    if (failure) {
      if (s.repairRounds >= LIMITS.repairRounds) {
        s.status = "needs_attention";
        s.summary = `The parts do not work together after ${s.repairRounds} repair round(s). ${clip(failure, 700)}`;
        this.say(s, "HUMAN_REQUIRED", "relay", "user", null, s.summary);
        return true;
      }
      s.repairRounds += 1;
      const assigned = await this.assignRepair(s, failure, root, s.plan!.tasks, null, signal);
      if (signal.aborted) return true;
      this.reopen(s, assigned.taskId, `${assigned.instruction ? `The project manager says: ${assigned.instruction}\n` : ""}${failure}`);
      return false;
    }

    await this.reviewCombined(s, signal);
    if (signal.aborted) return true;
    if (s.openFindings?.length && this.sendFindingsBack(s)) return false;
    s.candidatePath = root;
    s.includedFiles = committedFiles(s.integration!, s.baseHeadSha!);
    s.candidateHash = hashCandidate(root, s.baseHeadSha!, s.includedFiles);
    if (s.includedFiles.length === 0) {
      s.status = "needs_attention";
      s.summary = "The team finished without changing any file.";
      return true;
    }
    s.status = "awaiting_merge_approval";
    s.summary = `${s.tests.commandLabel} passed on the combined work (${s.includedFiles.length} files). ${s.openFindings?.length ? `The reviewer still sees ${s.openFindings.length} problem(s) that should be fixed before you merge.` : "Ready for you to review and merge."}`;
    this.say(s, "REVIEW_REQUESTED", "relay", "user", null, s.summary);
    return true;
  }

  /** Whether a failing check follows from the contract. Asked of the team's reviewer when it did not write the test, otherwise of the Brain. */
  private async checkTest(s: ProjectRunState, t: FailingTest, author: string | null, signal: AbortSignal): Promise<TestCheck | null> {
    const prompt = testCheckPrompt(s.plan!.contracts, s.requirements, t);
    const { employee } = await this.o.registry.select({ role: "reviewer", files: [], employeeId: null }, author ? { exclude: new Set([author]) } : {});
    if (employee?.roles.includes("reviewer")) {
      const live = this.feed.open(s.runId, { key: "review", role: "reviewer", title: "Checking a test against the plan", employeeId: employee.id });
      try {
        const { text } = await this.o.call({
          route: employee, system: `${prompt.system}\nUse exactly these keys: agreed, checked, verdict. Do not use any tools.`, user: prompt.user,
          signal, timeoutMs: 90_000, maxOutputTokens: 400, jsonSchema: z.toJSONSchema(TestCheckSchema),
        });
        const p = TestCheckSchema.safeParse(parseJsonReply(text));
        if (p.success) return p.data;
      } catch {
        // The Brain answers instead.
      } finally {
        live.done();
      }
      if (signal.aborted) return null;
    }
    const reply = await this.askBrain<TestCheck>(s, "Checking a test against the plan", {
      ...prompt, schema: TestCheckSchema, signal, maxOutputTokens: 400,
      check: (v) => {
        const p = TestCheckSchema.safeParse(v);
        return p.success ? { value: p.data } : { problems: ["Return agreed, checked and verdict."] };
      },
    });
    return reply.ok ? reply.value : null;
  }

  private async assignRepair(
    s: ProjectRunState, failure: string, root: string, tasks: readonly PlanTask[], currentTaskId: string | null, signal: AbortSignal,
  ): Promise<{ taskId: string; instruction: string }> {
    // A task that has not been accepted yet has no recorded files, so fall back to what it owns.
    const filesOf = (t: PlanTask) => (s.tasks[t.id]!.changedFiles.length > 0 ? s.tasks[t.id]!.changedFiles : t.files);
    const mentioned = (t: PlanTask) => filesOf(t).filter((f) => failure.replace(/\\/g, "/").includes(f)).length;
    // Fallback: whoever owns the code named in the failure, preferring code over tests.
    const guess = [...tasks].sort((a, b) => mentioned(b) - mentioned(a) || Number(a.files.some(isTestPath)) - Number(b.files.some(isTestPath)))[0]!;
    // Someone who tried twice and did not fix these tests is probably not the one who is wrong.
    const signature = [...new Set(Array.from(failure.matchAll(/^\s*✖ (.+?)(?: \([\d.]+m?s\))?$/gm), (m) => m[1]!))].sort().join("|").slice(0, 600);
    const tries = (t: PlanTask) => (signature ? (s.blamed ?? []).filter((b) => b.failure === signature && b.taskId === t.id).length : 0);
    const tired = tasks.filter((t) => tries(t) >= 2);
    const untried = tasks.filter((t) => tries(t) < 2 && mentioned(t) > 0);
    let candidates: readonly PlanTask[] = tired.length > 0 && untried.length > 0 ? untried : tasks;
    const history = candidates === tasks ? "" : `\n\nALREADY TRIED: ${tired.map((t) => t.id).join(", ")} changed the code for this twice and the same tests still fail. Look for the mistake in the other files, and check each failing line against the contract.`;
    // Before anyone's code is blamed: does the plan even ask for what the failing test wants?
    let agreedTests = "";
    const failing = s.plan!.contracts.length > 0 ? failingTests(root, failure) : [];
    const author = tasks.find((t) => failing[0] && ownsFile(t.files, failing[0].file));
    if (author && tries(author) < 2) {
      const wrong: string[] = [];
      let matching = 0;
      for (const f of failing.filter((x) => ownsFile(author.files, x.file))) {
        const c = await this.checkTest(s, f, s.tasks[author.id]!.employeeId, signal);
        if (signal.aborted) return { taskId: author.id, instruction: "" };
        if (c?.verdict === "contradicts") wrong.push(`${f.file}:${f.line} \`${f.check}\` contradicts the contract. The contract says: ${c.agreed.slice(0, 300)}`);
        else if (c?.verdict === "matches") matching += 1;
      }
      if (wrong.length > 0) {
        if (signature) s.blamed = [...(s.blamed ?? []), { failure: signature, taskId: author.id }].slice(-40);
        this.say(s, "TEST_QUESTIONED", "brain", s.tasks[author.id]!.employeeId ?? "team", author.id, `The failing test does not match the plan, so the test is corrected and not the code. ${wrong.join(" ")}`);
        return { taskId: author.id, instruction: `The test is wrong, not the program. ${wrong.join("\n")}\nRewrite these checks so that they require what the contract says. Correct every later line of the same test that relies on the same mistake. Keep the number of checks.` };
      }
      if (failing.length > 0 && matching === failing.length) {
        // Correct tests stay as they are, however often the code fails them.
        agreedTests = `\n\nCHECKED: the failing lines ask for what the contract says, so ${author.id} is right and other code is wrong.`;
        const code = (list: readonly PlanTask[]) => list.filter((t) => t.id !== author.id);
        candidates = code(candidates).length > 0 ? code(candidates) : code(tasks).length > 0 ? code(tasks) : tasks;
      }
    }
    const code = relevantFiles(
      scanWorkspaceContext(root, { maxFiles: 200, maxBytesPerFile: 12_000, maxTotalBytes: 400_000 }).files.filter((f) => !f.truncated),
      { files: tasks.flatMap(filesOf).filter((f) => /\.[cm]?js$/.test(f)), title: "", description: "" }, [], 20_000,
    );
    const reply = await this.askBrain<{ taskId: string; instruction: string }>(s, "Finding the cause of a failure", {
      ...repairPrompt({ contracts: s.plan!.contracts, tasks: tasks.map((t) => ({ id: t.id, files: filesOf(t) })), code: code.text, failure: failure + agreedTests + history }),
      schema: RepairSchema, signal, maxOutputTokens: REPAIR_TOKENS,
      check: (v) => {
        const p = RepairSchema.safeParse(v);
        return p.success && candidates.some((t) => t.id === p.data.taskId) ? { value: p.data } : { problems: [`taskId must be one of: ${candidates.map((t) => t.id).join(", ")}.`] };
      },
    });
    const fallback = candidates.some((t) => t.id === currentTaskId) ? currentTaskId! : candidates === tasks ? guess.id : (candidates.find((t) => t.id === guess.id) ?? candidates[0]!).id;
    const chosen = reply.ok ? reply.value : { taskId: fallback, instruction: "" };
    if (signature) s.blamed = [...(s.blamed ?? []), { failure: signature, taskId: chosen.taskId }].slice(-40);
    return chosen;
  }

  private async reviewCombined(s: ProjectRunState, signal: AbortSignal): Promise<void> {
    const builders = new Set(Object.values(s.tasks).flatMap((t) => (t.employeeId ? [t.employeeId] : [])));
    const failed = new Set<string>();
    const down = new Set<string>();
    // A reviewer that has reached its limit is replaced once.
    while (failed.size < 2 && !signal.aborted) {
      const pick = await this.o.registry.select({ role: "reviewer", files: [], employeeId: null }, { avoid: builders, exclude: failed, down });
      if (!pick.employee) {
        this.say(s, "REVIEW_SKIPPED", "relay", "user", null, `Nobody was available to review. ${pick.reason}`);
        return;
      }
      if (await this.reviewBy(s, pick.employee, signal, down)) return;
      failed.add(pick.employee.id);
    }
  }

  private async reviewBy(s: ProjectRunState, reviewer: EmployeeProfile, signal: AbortSignal, down: Set<string>): Promise<boolean> {
    const diff = getWorktreeDiff({ ...s.integration!, baseHeadSha: s.baseHeadSha! }).diffText;
    this.say(s, "REVIEW_REQUESTED", "brain", reviewer.id, null, "Review the combined change.");
    const live = this.feed.open(s.runId, { key: "review", role: "reviewer", title: "Reviewing the change", employeeId: reviewer.id });
    try {
      const { text } = await this.o.call({
        route: reviewer, signal, timeoutMs: this.o.workerTimeoutMs ?? 240_000, maxOutputTokens: 1_500, jsonSchema: z.toJSONSchema(ReviewSchema),
        ...reviewPrompt({ goal: s.goal, requirements: s.requirements, contracts: s.plan!.contracts, earlier: s.openFindings ?? [], diff: clip(diff, Math.min(60_000, ((reviewer.contextTokens ?? 24_000) - 3_000) * 3)) }),
      });
      const parsed = ReviewSchema.safeParse(parseJsonReply(text));
      if (!parsed.success) throw new Error("The review was not in the agreed form.");
      const findings = parsed.data.findings;
      // Only someone chosen as reviewer can hold work back. A stand-in's opinion is shown, not enforced: small models see problems that are not there.
      const blocking = reviewer.roles.includes("reviewer") ? findings.filter((f) => f.severity === "blocking") : [];
      s.openFindings = blocking;
      const clean = findings.map((f): Finding => ({ severity: f.severity, file: redactSecrets(f.file), problem: clip(redactSecrets(f.problem), 1_000), evidence: clip(redactSecrets(f.evidence), 400) }));
      const shown = redactSecrets(describeFindings(findings));
      live.onLive({ kind: "text", text: shown });
      s.review = { employeeId: reviewer.id, verdict: findings.some((f) => f.severity === "blocking") ? "changes_requested" : "approved", text: clip(shown, 3_000), findings: clean, advisory: !reviewer.roles.includes("reviewer") };
      this.say(s, "REVIEW_COMPLETED", reviewer.id, "user", null, s.review.text, { verdict: s.review.verdict });
      return true;
    } catch (err) {
      if (isProviderFailure(classifyFailure(message(err)))) down.add(reviewer.id);
      if (!signal.aborted) this.say(s, "REVIEW_SKIPPED", "relay", "user", null, `The review by ${reviewer.label} failed: ${message(err)}`);
      return false;
    } finally {
      live.done();
    }
  }

  /** Sends what the reviewer must see fixed to the owners of those files. Returns false when there is nothing to send. */
  private sendFindingsBack(s: ProjectRunState): boolean {
    if ((s.reviewRounds ?? 0) >= LIMITS.reviewRounds) return false;
    const byOwner = new Map<string, Finding[]>();
    for (const f of s.openFindings ?? []) {
      const file = f.file.replace(/\\/g, "/").replace(/^\.\//, "").replace(/:\d+.*$/, "");
      const owner = s.plan!.tasks.find((t) => s.tasks[t.id]!.changedFiles.includes(file)) ?? s.plan!.tasks.find((t) => ownsFile(t.files, file)) ?? this.adopt(s, file);
      if (owner) byOwner.set(owner.id, [...(byOwner.get(owner.id) ?? []), f]);
    }
    if (byOwner.size === 0) return false;
    s.reviewRounds = (s.reviewRounds ?? 0) + 1;
    for (const [taskId, list] of byOwner) {
      this.reopen(s, taskId, `The reviewer found problems that must be fixed. The tests passed, so keep everything that works:\n${describeFindings(list)}`);
    }
    return true;
  }

  /** A file that the goal names and nobody wrote gets an owner, so a finding about it can be fixed. */
  private adopt(s: ProjectRunState, file: string): PlanTask | undefined {
    if (!namedCode(s.goal).includes(file) || existsSync(path.join(s.projectRoot, file))) return undefined;
    const owner = ownerForNew(s.plan!.tasks, file);
    owner?.files.push(file);
    return owner;
  }

  /** After a merge, keeps what later runs in this project should know. */
  private remember(s: ProjectRunState): void {
    const save = (topicKey: string, kind: "decision" | "outcome", content: string) => {
      try {
        this.o.store.saveProjectMemory({
          projectRoot: s.projectRoot, topicKey, kind, content, sourceRunId: s.runId, sourceTaskId: s.runId,
          sourceRevision: s.baseHeadSha, provenance: "human_approved", tags: s.includedFiles.slice(0, 5),
        });
      } catch {
        // Memory refuses content that looks like a credential; the merge itself still stands.
      }
    };
    s.plan!.decisions.forEach((d, i) => save(`${s.runId}:decision-${i + 1}`, "decision", d));
    for (const c of s.plan!.contracts) save(`contract:${c.id}`, "decision", `${c.title}: ${c.items.map((i) => `${i.name} (${i.input || "no input"}) -> ${i.output}`).join("; ")}`);
    save(`milestone:${s.runId}`, "outcome", `Merged "${s.goal.slice(0, 160)}". Files: ${s.includedFiles.join(", ")}.${s.plan!.launch ? ` Start with: ${s.plan!.launch}` : ""}`);
  }
}

/** Running a program or its tests can leave data files behind. They are not part of the work. */
function discardStray(wt: ManagedWorktree, work: readonly string[]): void {
  for (const f of getWorktreeDiff(wt).changedFiles) {
    const abs = path.join(wt.worktreePath, f);
    if (!work.includes(f) && existsSync(abs)) unlinkSync(abs);
  }
}

const readText = (abs: string): string => (existsSync(abs) ? readFileSync(abs, "utf8") : "");

function getSha(root: string, rel: string): string | null {
  const { absPath } = validateRelPath(root, rel);
  return existsSync(absPath) ? sha256Text(readFileSync(absPath, "utf8")) : null;
}
