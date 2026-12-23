/** The parts of Relay's project-run records that the desktop shows. The worker owns the full shape. */

export type RunStatus =
  | "planning" | "awaiting_offline_plan" | "awaiting_plan_approval" | "running" | "paused" | "interrupted" | "needs_attention"
  | "awaiting_merge_approval" | "completed" | "cancelled" | "failed";

export interface PlanTask {
  id: string;
  title: string;
  description: string;
  role: string;
  files: string[];
  dependsOn: string[];
  contracts: string[];
  acceptance: string[];
  complexity: "small" | "medium" | "large";
  employeeId: string | null;
}

export interface ContractItem { name: string; input: string; output: string; errors: string }

export interface ProjectPlan {
  objective: string;
  /** Missing in plans made by an older Relay. */
  stack?: { part: string; choice: string; reason: string }[];
  decisions: string[];
  contracts: { id: string; title: string; kind: string; items: ContractItem[]; version: number }[];
  tasks: PlanTask[];
  waves: string[][];
  launch: string | null;
}

export interface TaskState {
  status: "pending" | "running" | "waiting_answer" | "done" | "failed";
  employeeId: string | null;
  selectionReason: string;
  changedFiles: string[];
  attempts: { employeeId: string; startedAt: string; endedAt: string; outcome: string; kind: string | null; detail: string }[];
  replacements: number;
  error: string | null;
}

export interface ReviewFinding { severity: "blocking" | "minor"; file: string; problem: string; evidence: string }

export interface ProjectRun {
  runId: string;
  goal: string;
  projectRoot: string;
  status: RunStatus;
  summary: string;
  planSource: "brain" | "offline" | "user" | "degraded" | null;
  planNotes: string[];
  brain: { route: string | null; usedBackup: boolean };
  plan: ProjectPlan | null;
  requirements: string[];
  tasks: Record<string, TaskState>;
  questions: { id: string; taskId: string | null; question: string; answer: string | null; answeredBy: string | null }[];
  tests: { passed: boolean; commandLabel: string; exitCode: number | null; stdout: string; stderr: string } | null;
  testsRevised: string[];
  launch: { command: string; ok: boolean; serves: boolean; detail: string } | null;
  review: { employeeId: string; verdict: "approved" | "changes_requested"; text: string; findings?: ReviewFinding[]; advisory?: boolean } | null;
  openFindings?: { file: string; problem: string }[];
  maxObservedWorkers: number;
  overlapMs: number;
  includedFiles: string[];
}

export interface ProjectMessage {
  seq: number;
  runId: string;
  type: string;
  sender: string;
  recipient: string;
  taskId: string | null;
  body: string;
  createdAt: string;
}

/** What one agent is doing now. Not saved: the run's messages are the record. */
export interface AgentLive {
  type: "agent_live";
  runId: string;
  key: string;
  role: string;
  title: string;
  employeeId: string | null;
  working: boolean;
  steps: string[];
  file: { path: string; content: string } | null;
  files: string[];
  says: string;
  actions: string[];
  /** The plan in words, while it is written. */
  lines?: string[];
  updatedAt: string;
}

/** Code that Antigravity is writing for a task it does alone. Only the files that changed since the last one. */
export interface IdeLive { type: "ide_live"; runId: string; shareId: string; files: { path: string; content: string }[] }

export interface Employee {
  id: string;
  label: string;
  provider: string;
  modelId: string;
  connection: "autonomous" | "human_assisted";
  enabled: boolean;
  roles: string[];
  pinnedRoles: string[];
  priority: number;
  cost: "local" | "free_tier" | "paid";
  contextTokens: number | null;
  tools: string[];
  state: string;
  detail: string;
  tested: boolean;
  currentTask: string | null;
  record: {
    passed: number;
    failed: number;
    averageLatencyMs: number | null;
    averageRepairs: number | null;
    recentFailures: { kind: string; at: string }[];
  };
}

export interface KeyStatus { configured: boolean; source: "stored" | "process_env" | "project_dotenv" | "missing"; /** The provider accepted this exact key. */ verified: boolean }

export interface TeamSettings {
  allowPaid: boolean;
  maxWorkers: number;
  maxReplacements: number;
  roles: { id: string; label: string; brief: string }[];
}

export interface ModelRoute { provider: string; modelId: string; /** 10 to 180. Relay uses 180 when it is missing. */ timeoutSeconds?: number }
export interface BrainSettings {
  routes: ModelRoute[];
  customEndpoint: { baseUrl: string; modelId: string; label?: string; disableThinking?: boolean } | null;
}
/** Measured since Relay started. */
export interface BrainStatus {
  active: string | null;
  activeModel: string | null;
  routes: { id: string; coolingDown: boolean; answers: number; failures: number; lastLatencyMs: number | null; averageLatencyMs: number | null; lastError: string | null }[];
}
/** Reachability only. "ready" does not mean the model has answered a question. */
export interface BrainHealth {
  id: string;
  role: "primary" | "backup";
  state: "ready" | "model_missing" | "not_authorized" | "unreachable" | "unknown";
  detail: string;
  models: string[];
  latencyMs: number;
  timeoutSeconds: number;
}

export interface PlanRequestFile { fileName: string; request: unknown }
export interface ImportPlanResult { accepted: boolean; problems: string[]; run: ProjectRun; request: unknown; fileName: string | null }

export type WorkerCall = <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
export const isWorking = (s?: RunStatus) => s === "planning" || s === "running";
export const words = (s: string) => s.replace(/_/g, " ").toLowerCase();
export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
