import { getVersion } from "@tauri-apps/api/app";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type {
  ApplyAndRepairResult,
  ClaudeDesktopMcpStatus,
  ConnectorDescriptor,
  DiagnosticEvent,
  DiscoveryResponse,
  DiscoverySnapshot,
  IdeAgentProfile,
  OptionalCloudAdapterSpec,
  ProbeProvidersResult,
  RoleModelTarget,
  RollbackSnapshot,
  SharedContextEnvelope,
  StoredHistoryRun,
  StoredProject,
  StoredProjectMemory,
  StoredReviewFinding,
  StoredReviewShare,
  TeamConfig,
  TeamEvent,
  TeamMessage,
  TeamProviderId,
  TeamRoleId,
  TeamRunResult,
  VerificationResult,
  WorkerStatusResponse,
  WorkflowGraph,
  WorkspaceScanResult,
} from "./types";
import {
  buildApprovedTestPayload,
  FolderPickerGuard,
  ProjectScopeGuard,
  reconcileRunnerSelection,
  validateAbsoluteFolderPath,
  validateApprovalTarget,
  validateProjectFolderName,
  type ApprovedRunnerId,
  type ApprovedRunnerSpec,
  type FolderPickerKind,
} from "./projectGuard";
import { ConnectHelp } from "./ConnectHelp";
import { EmployeesPanel } from "./EmployeesPanel";
import { EndpointSettings } from "./EndpointSettings";
import { ProjectRunPanel } from "./ProjectRunPanel";
import { LandingPage } from "./LandingPage";
import { OrbitIntro } from "./OrbitIntro";
import { TerminalPanel, type PtySessionInfo } from "./TerminalPanel";
import { WorkflowCanvas } from "./WorkflowCanvas";

type ViewId = "landing" | "tasks" | "team" | "history";

const EXAMPLE_WORKSPACE_TASK =
  "Create a tiny integer-cents discount module `discount.mjs` exporting `finalTotalCents(totalCents, discountCents)` and a matching `discount.test.mjs` using `node:test` testing (6000,1500)=4500, (5000,5000)=0, and (5000,0)=5000.";

const EXAMPLE_INLINE_TASK =
  "Fix freeShipping(totalCents, discountCents) so orders with totalCents - discountCents >= 5000 qualify. Test (5000,0)=true, (4999,0)=false, (6000,1500)=false, (5000,5000)=false, (9999,4999)=true.";

/** Menu choice that opens Settings instead of choosing a model. */
const ADD_ENDPOINT = "add-endpoint";

const DEFAULT_TEAM: TeamConfig = {
  manager: {
    primary: { provider: "ollama", modelId: "qwen3.5:4b" },
    fallbacks: [
      { provider: "groq", modelId: "openai/gpt-oss-120b" },
      { provider: "gemini", modelId: "gemini-3.5-flash-lite" },
    ],
  },
  builder: {
    primary: { provider: "ollama", modelId: "qwen3.5:4b" },
    fallbacks: [
      { provider: "groq", modelId: "openai/gpt-oss-120b" },
      { provider: "gemini", modelId: "gemini-3.5-flash-lite" },
    ],
  },
  reviewer: {
    primary: { provider: "groq", modelId: "openai/gpt-oss-120b" },
    fallbacks: [
      { provider: "gemini", modelId: "gemini-3.5-flash-lite" },
      { provider: "ollama", modelId: "qwen3.5:4b" },
    ],
  },
  maxRounds: 2,
  customEndpoint: null,
};

function shortProviderName(provider: string): string {
  if (provider === "groq") return "Groq";
  if (provider === "gemini") return "Gemini";
  if (provider === "ollama") return "Local Qwen";
  if (provider === "opencode") return "OpenCode";
  if (provider === "codex") return "Codex CLI";
  if (provider === "custom-openai") return "Cloud 32B";
  if (provider === "relay-verifier") return "Host checks";
  if (provider === "relay-supervisor") return "Supervisor";
  if (provider === "relay-policy") return "Safety gate";
  if (provider === "ide-assisted") return "IDE MCP";
  return provider;
}

function prettyRole(role: TeamRoleId): string {
  if (role === "manager") return "Brain";
  if (role === "builder") return "Builder";
  if (role === "reviewer") return "Reviewer";
  return "Checks";
}

function makeFallbackChain(primary: RoleModelTarget): RoleModelTarget[] {
  const pool: RoleModelTarget[] = [
    { provider: "ollama", modelId: "qwen3.5:4b" },
    { provider: "groq", modelId: "openai/gpt-oss-120b" },
    { provider: "gemini", modelId: "gemini-3.5-flash-lite" },
  ];
  return pool.filter((p) => p.provider !== primary.provider);
}

function targetValue(t: RoleModelTarget): string {
  return `${t.provider}::${t.modelId}`;
}

function parseTarget(value: string): RoleModelTarget {
  const [provider, ...rest] = value.split("::");
  return {
    provider: provider as TeamProviderId,
    modelId: rest.join("::"),
  };
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString(undefined, {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  });
}

function isBenignShutdownError(msg: string): boolean {
  return /closed during shutdown|worker shut down|worker process stopped/i.test(msg);
}

async function workerCall<T>(
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  if (isTauri()) return invoke<T>("worker_call", { method, params });
  // In a browser, the dev server passes scanning and team settings to the same worker (workerBridge.ts).
  const res = await fetch("/__relay", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ method, params }) });
  const reply = (await res.json().catch(() => ({ error: { message: "Relay's helper is not running." } }))) as { result?: T; error?: { message: string } };
  if (reply.error) throw new Error(reply.error.message);
  return reply.result as T;
}

const VIEW_ORDER: ViewId[] = ["landing", "tasks", "team", "history"];

export function App() {
  const inTauri = isTauri();
  const mountedRef = useRef(true);
  const projectGuardRef = useRef(new ProjectScopeGuard());
  const pickerGuardRef = useRef(new FolderPickerGuard());
  const approveInFlightRef = useRef(false);
  const [view, showView] = useState<ViewId>(() => (isTauri() ? "tasks" : "landing"));
  const viewRef = useRef(view);
  /** Slides to the next page. Browsers without view transitions simply switch. */
  const setView = useCallback((next: ViewId) => {
    if (next === viewRef.current) return;
    const back = VIEW_ORDER.indexOf(next) < VIEW_ORDER.indexOf(viewRef.current);
    viewRef.current = next;
    const change = () => {
      flushSync(() => showView(next));
      window.scrollTo({ top: 0, behavior: "instant" });
    };
    document.documentElement.dataset.nav = back ? "back" : "forward";
    if (document.startViewTransition) document.startViewTransition(change).ready.catch(() => { }); // It is skipped while the window is hidden.
    else change();
  }, []);
  /** Whether Relay's helper answers: always in the desktop app, through the dev server in a browser. */
  const [connected, setConnected] = useState(isTauri);
  const [scan, setScan] = useState<{ busy: boolean; note: string | null }>({ busy: false, note: null });
  const [teamVersion, setTeamVersion] = useState(0);
  const [browserNoteHidden, setBrowserNoteHidden] = useState(false);
  const [showApps, setShowApps] = useState(false);
  const [showIntro, setShowIntro] = useState<boolean>(() => !isTauri());
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    try {
      const saved = window.localStorage.getItem("orbit-theme");
      return saved === "dark" ? "dark" : "light";
    } catch {
      return "light";
    }
  });

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      window.localStorage.setItem("orbit-theme", theme);
    } catch {
      // ignore storage restrictions
    }
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === "light" ? "dark" : "light"));
  }, []);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [showFlowInDrawer, setShowFlowInDrawer] = useState(false);
  const [showFileTree, setShowFileTree] = useState(true);
  const [showAllHistory, setShowAllHistory] = useState(false);

  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [worker, setWorker] = useState<WorkerStatusResponse | null>(null);
  const [snapshot, setSnapshot] = useState<DiscoverySnapshot | null>(null);
  const [probe, setProbe] = useState<ProbeProvidersResult | null>(null);
  const [cloudAdapters, setCloudAdapters] = useState<OptionalCloudAdapterSpec[]>([]);
  const [diagnostics, setDiagnostics] = useState<DiagnosticEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);

  // Project workspace state
  const [activeProject, setActiveProject] = useState<StoredProject | null>(null);
  const [recentProjects, setRecentProjects] = useState<StoredProject[]>([]);
  const [projectScan, setProjectScan] = useState<WorkspaceScanResult | null>(null);
  const [gitInfo, setGitInfo] = useState<{
    isGitRepo: boolean;
    isUnbornHead?: boolean;
    repoRoot: string;
    headSha: string | null;
    branch: string | null;
    dirtyFiles: string[];
    isDirty: boolean;
  } | null>(null);
  const [availableRunners, setAvailableRunners] = useState<ApprovedRunnerSpec[]>([]);
  const [selectedRunnerId, setSelectedRunnerId] = useState<ApprovedRunnerId>("node-test");
  const [selectedScriptPath, setSelectedScriptPath] = useState("");
  const runnersRootRef = useRef<string | null>(null);
  const selectedRunnerRef = useRef<ApprovedRunnerId>("node-test");
  const selectedScriptRef = useRef("");
  selectedRunnerRef.current = selectedRunnerId;
  selectedScriptRef.current = selectedScriptPath;
  const [initGitOnCreate, setInitGitOnCreate] = useState(true);
  const [gitInitBusy, setGitInitBusy] = useState(false);
  const [activeWorktree, setActiveWorktree] = useState<{
    id: string;
    taskId: string;
    writerId: string;
    repoRoot: string;
    worktreePath: string;
    branchName: string;
    baseHeadSha: string;
    createdAt: string;
  } | null>(null);
  const [managedSessions, setManagedSessions] = useState<Array<Record<string, unknown>>>([]);
  const [ptySessions, setPtySessions] = useState<PtySessionInfo[]>([]);
  const [attachedPtyId, setAttachedPtyId] = useState<string | null>(null);
  const [adaptersMatrix, setAdaptersMatrix] = useState<
    Array<{
      id: string;
      label: string;
      status: string;
      installed?: boolean;
      configured?: boolean;
      reachable?: boolean;
      listAccessOk?: boolean | null;
      generationVerified?: boolean;
      zeroCostVerified: boolean;
      protocol: string;
      autonomousDispatch: boolean;
      lastCheckedAt?: string | null;
      lastLiveSuccessAt?: string | null;
      cooldownUntilMs?: number | null;
      cooldownScope?: string | null;
      reason: string;
      setupGuidance: string;
    }>
  >([]);
  const [availabilityBusy, setAvailabilityBusy] = useState<string | null>(null);
  const [availabilityNote, setAvailabilityNote] = useState<string | null>(null);
  const [newProjectModal, setNewProjectModal] = useState(false);
  const [newProjectName, setNewProjectName] = useState("relay-demo-app");
  const [newProjectParentPath, setNewProjectParentPath] = useState("");
  const [newProjectError, setNewProjectError] = useState<string | null>(null);
  const [createProjectBusy, setCreateProjectBusy] = useState(false);
  const [openProjectInput, setOpenProjectInput] = useState("");
  const [openProjectError, setOpenProjectError] = useState<string | null>(null);
  const [openProjectBusy, setOpenProjectBusy] = useState(false);
  const [pickerBusy, setPickerBusy] = useState<FolderPickerKind | null>(null);

  // Team / IDE / Claude Desktop MCP state
  const [ideProfiles, setIdeProfiles] = useState<IdeAgentProfile[]>([]);
  const [selectedIdeId, setSelectedIdeId] = useState<string>("antigravity-ide");
  const [assistedBuilderLabel, setAssistedBuilderLabel] = useState<string | null>(null);
  const [claudeMcp, setClaudeMcp] = useState<ClaudeDesktopMcpStatus | null>(null);
  const [teamConfig, setTeamConfig] = useState<TeamConfig>(DEFAULT_TEAM);
  const [customUrl, setCustomUrl] = useState("");
  const [customModel, setCustomModel] = useState("qwen3-32b");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Tasks run + patch approval state
  const [goal, setGoal] = useState("");
  const [simulateFailRole, setSimulateFailRole] = useState<
    "none" | "manager" | "builder" | "reviewer"
  >("none");
  const [simulateCrash, setSimulateCrash] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [activeRole, setActiveRole] = useState<TeamRoleId | null>(null);
  const [liveMessages, setLiveMessages] = useState<TeamMessage[]>([]);
  const [runResult, setRunResult] = useState<TeamRunResult | null>(null);
  const [rollbackNotice, setRollbackNotice] = useState<string | null>(null);
  /** The proposal that was already submitted, so the same diff cannot be approved twice. */
  const [settledPatchId, setSettledPatchId] = useState<string | null>(null);
  const [liveVerification, setLiveVerification] =
    useState<VerificationResult | null>(null);
  const [repairBusy, setRepairBusy] = useState(false);
  const [repairResult, setRepairResult] = useState<ApplyAndRepairResult | null>(null);
  const [lastRollback, setLastRollback] = useState<RollbackSnapshot | null>(null);
  const [teamRunId, setTeamRunId] = useState<string | null>(null);
  const [teamRunBusy, setTeamRunBusy] = useState(false);

  // History & Shared Project Memory
  const [history, setHistory] = useState<StoredHistoryRun[]>([]);
  const [dbPath, setDbPath] = useState<string | null>(null);
  const [projectMemory, setProjectMemory] = useState<StoredProjectMemory[]>([]);
  const [newMemoryText, setNewMemoryText] = useState("");
  const [newMemoryKind, setNewMemoryKind] = useState<"convention" | "decision" | "constraint">("convention");
  const [newMemoryTopic, setNewMemoryTopic] = useState("");
  const [editingMemoryId, setEditingMemoryId] = useState<string | null>(null);
  const [editingMemoryText, setEditingMemoryText] = useState("");
  const [showMemoryPanel, setShowMemoryPanel] = useState(false);
  const [reviewShares, setReviewShares] = useState<StoredReviewShare[]>([]);
  const [reviewFindings, setReviewFindings] = useState<StoredReviewFinding[]>([]);
  const [ideShares, setIdeShares] = useState<Array<{ id: string; workflowId: string; title: string; status: string; revisionHash: string; projectRoot: string }>>([]);
  const [ideProposals, setIdeProposals] = useState<Array<{ id: string; shareId: string; workflowId: string; worktreeId: string | null; clientName: string; summary: string; proposedFiles: Array<{ relPath: string; newContent: string }>; status: string }>>([]);
  const [agyConfigPreview, setAgyConfigPreview] = useState<{ globalConfigPath: string | null; workspaceConfigPath: string | null; configuredInFile: boolean; mergedConfigPreviewJson: string; backupAndRollbackSteps: string[] } | null>(null);
  const [extCliItems, setExtCliItems] = useState<Array<{ id: string; detected: boolean; resolvedVia: string | null; shimPath: string | null; resolvedCommand: string | null; resolutionKind: string; failClosedDefault: boolean; opencodeCooldown: boolean; opencodeState: string | null }>>([]);
  // Per-run, provider-specific authorization (default OFF — potential subscription/API spend).
  const [authorizedCliProviders, setAuthorizedCliProviders] = useState<{ codex: boolean; "claude-code": boolean }>({
    codex: false,
    "claude-code": false,
  });

  // Diagnostics / Manual handoff
  const [connectors, setConnectors] = useState<ConnectorDescriptor[]>([]);
  const [handoffTarget, setHandoffTarget] = useState<ConnectorDescriptor["id"]>(
    "claude-desktop-free",
  );
  const [handoffBrief, setHandoffBrief] =
    useState<SharedContextEnvelope | null>(null);
  const [pastedReply, setPastedReply] = useState("");
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const [ideRuns, setIdeRuns] = useState<Record<string, { state: "running" | "received" | "failed" | "cancelled"; detail: string }>>({});
  const [acpStatus, setAcpStatus] = useState<{ status: string; reason: string } | null>(null);

  const ollamaReady = Boolean(
    probe?.providers.find((p) => p.id === "ollama")?.selectable,
  );
  const groqReady = Boolean(
    cloudAdapters.find((a) => a.id === "groq-gpt-oss")?.configured,
  );
  const geminiReady = Boolean(
    cloudAdapters.find((a) => a.id === "gemini-flash")?.configured,
  );

  const activeIdeProfile = useMemo(
    () => ideProfiles.find((i) => i.ideId === selectedIdeId) ?? ideProfiles[0] ?? null,
    [ideProfiles, selectedIdeId],
  );

  const refreshHistory = useCallback(
    async (projectRootOverride?: string | null) => {
      if (!inTauri) return;
      const scopeToken = projectGuardRef.current.capture();
      const scopeRoot =
        showAllHistory
          ? undefined
          : projectRootOverride !== undefined
            ? projectRootOverride ?? undefined
            : activeProject?.rootPath ?? undefined;
      try {
        const res = await workerCall<{ dbPath: string; runs: StoredHistoryRun[] }>(
          "team.history",
          scopeRoot ? { projectRoot: scopeRoot } : {},
        );
        if (!mountedRef.current || (!showAllHistory && !projectGuardRef.current.isCurrent(scopeToken))) return;
        setDbPath(res.dbPath);
        setHistory(res.runs ?? []);
      } catch {
        // Non-fatal.
      }
    },
    [inTauri, showAllHistory, activeProject],
  );

  const refreshProjects = useCallback(async () => {
    if (!inTauri) return;
    try {
      const res = await workerCall<{ projects: StoredProject[] }>("projects.list");
      if (mountedRef.current) setRecentProjects(res.projects ?? []);
    } catch {
      // Non-fatal.
    }
  }, [inTauri]);

  const refreshProjectMemory = useCallback(
    async (rootOverride?: string) => {
      const targetRoot = rootOverride ?? activeProject?.rootPath;
      if (!inTauri || !targetRoot) {
        if (mountedRef.current) setProjectMemory([]);
        return;
      }
      const scopeToken = projectGuardRef.current.capture();
      try {
        const res = await workerCall<{ entries: StoredProjectMemory[] }>("memory.project.list", {
          projectRoot: targetRoot,
        });
        if (!mountedRef.current || !projectGuardRef.current.isCurrent(scopeToken)) return;
        setProjectMemory(res.entries ?? []);
      } catch {
        // Non-fatal.
      }
    },
    [inTauri, activeProject],
  );

  const handleSaveProjectMemory = useCallback(async () => {
    if (!inTauri || !activeProject || !newMemoryText.trim()) return;
    setError(null);
    try {
      const res = await workerCall<{ ok: boolean; reason?: string }>("memory.project.save", {
        projectRoot: activeProject.rootPath,
        kind: newMemoryKind,
        topicKey: newMemoryTopic.trim() || undefined,
        content: newMemoryText.trim(),
        provenance: "human_approved",
        sourceRunId: runResult?.runId ?? null,
      });
      if (!res.ok) {
        setError(res.reason === "secret_rejected" ? "Memory rejected: contains a secret or token." : "Memory entry cannot be empty.");
        return;
      }
      setNewMemoryText("");
      setNewMemoryTopic("");
      await refreshProjectMemory(activeProject.rootPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [inTauri, activeProject, newMemoryKind, newMemoryTopic, newMemoryText, runResult, refreshProjectMemory]);

  const handleCorrectProjectMemory = useCallback(
    async (id: string) => {
      if (!inTauri || !activeProject || !editingMemoryText.trim()) return;
      setError(null);
      try {
        const res = await workerCall<{ ok: boolean; reason?: string }>("memory.project.correct", {
          id,
          projectRoot: activeProject.rootPath,
          newContent: editingMemoryText.trim(),
        });
        if (!res.ok) {
          setError(res.reason === "secret_rejected" ? "Correction rejected: contains a secret or token." : "Could not update memory entry.");
          return;
        }
        setEditingMemoryId(null);
        setEditingMemoryText("");
        await refreshProjectMemory(activeProject.rootPath);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [inTauri, activeProject, editingMemoryText, refreshProjectMemory],
  );

  const refreshReviews = useCallback(
    async (rootOverride?: string) => {
      if (!inTauri) return;
      const root = rootOverride ?? activeProject?.rootPath;
      const scopeToken = projectGuardRef.current.capture();
      try {
        const [sh, fi] = await Promise.all([
          workerCall<{ shares: StoredReviewShare[] }>("review.share.list", root ? { projectRoot: root } : {}),
          workerCall<{ findings: StoredReviewFinding[] }>("review.findings.list", root ? { projectRoot: root } : {}),
        ]);
        if (mountedRef.current && projectGuardRef.current.isCurrent(scopeToken)) {
          setReviewShares(sh.shares ?? []);
          setReviewFindings(fi.findings ?? []);
        }
      } catch {
        // Non-fatal.
      }
    },
    [inTauri, activeProject],
  );

  const handleShareDiffForReview = useCallback(async () => {
    if (!inTauri || !activeProject || !runResult?.patchPreview) return;
    setError(null);
    try {
      const diffText = runResult.patchPreview.files.map((f) => f.diffText).join("\n\n");
      const res = await workerCall<{ ok: boolean; error?: string }>("review.share.create", {
        taskId: runResult.worktreeId ?? runResult.runId,
        workflowId: runResult.runId,
        projectRoot: activeProject.rootPath,
        title: runResult.goal.slice(0, 120),
        revisionHash: runResult.patchPreview.patchId,
        diffText,
        openClaude: true,
        contextSummary: `Goal: ${runResult.goal.slice(0, 400)} (bounded redacted snapshot)`,
      });
      if (!res.ok) {
        setError(res.error ?? "Could not share diff snapshot.");
        return;
      }
      await refreshReviews(activeProject.rootPath);
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    }
  }, [inTauri, activeProject, runResult, refreshReviews]);

  const handleCreateSyntheticReviewShare = useCallback(async () => {
    if (!inTauri) return;
    setError(null);
    try {
      const res = await workerCall<{ ok: boolean; error?: string }>("review.share.create", {
        syntheticDemo: true,
        openClaude: true,
        projectRoot: activeProject?.rootPath ?? undefined,
      });
      if (!res.ok) {
        setError(res.error ?? "Could not create synthetic review example.");
        return;
      }
      await refreshReviews(activeProject?.rootPath);
      await refreshHistory();
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    }
  }, [inTauri, activeProject, refreshReviews, refreshHistory]);

  const handleRevokeReviewShare = useCallback(
    async (shareId: string, projectRoot: string) => {
      if (!inTauri) return;
      try {
        await workerCall("review.share.revoke", { shareId, projectRoot });
        await refreshReviews(activeProject?.rootPath);
      } catch (err) {
        if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
      }
    },
    [inTauri, activeProject, refreshReviews],
  );

  const refreshIdeMcp = useCallback(
    async (rootOverride?: string) => {
      if (!inTauri) return;
      const root = rootOverride ?? activeProject?.rootPath;
      const scopeToken = projectGuardRef.current.capture();
      try {
        const [sh, pr, cfg, cliSt] = await Promise.all([
          workerCall<{ shares: typeof ideShares; runs?: typeof ideRuns }>("ide.share.list", root ? { projectRoot: root } : {}),
          workerCall<{ proposals: typeof ideProposals }>("ide.proposals.list", root ? { projectRoot: root } : {}),
          workerCall<typeof agyConfigPreview>("ide.configPreview", root ? { workspaceRoot: root } : {}),
          workerCall<{ items: typeof extCliItems }>("externalCli.status"),
        ]);
        if (mountedRef.current && projectGuardRef.current.isCurrent(scopeToken)) {
          setIdeShares(sh.shares ?? []);
          setIdeRuns(sh.runs ?? {});
          setIdeProposals(pr.proposals ?? []);
          setAgyConfigPreview(cfg ?? null);
          setExtCliItems(cliSt.items ?? []);
        }
      } catch {
        // Non-fatal.
      }
    },
    [inTauri, activeProject],
  );

  const ideWorking = Object.values(ideRuns).some((r) => r.state === "running");
  useEffect(() => {
    if (!ideWorking) return;
    const t = setInterval(() => void refreshIdeMcp(), 3_000);
    return () => clearInterval(t);
  }, [ideWorking, refreshIdeMcp]);

  const handleShareIdeTask = useCallback(
    async (synthetic: boolean, start = false) => {
      if (!inTauri) return;
      setError(null);
      try {
        const res = await workerCall<{ ok: boolean; error?: string; share?: { id: string } }>("ide.share.create", {
          syntheticDemo: synthetic,
          projectRoot: activeProject?.rootPath ?? undefined,
          worktreeId: !synthetic ? activeWorktree?.id ?? undefined : undefined,
          worktreePath: !synthetic ? activeWorktree?.worktreePath ?? undefined : undefined,
          baseHeadSha: !synthetic ? activeWorktree?.baseHeadSha ?? undefined : undefined,
          title: synthetic ? undefined : goal.trim().slice(0, 120) || "IDE MCP task",
          briefText: synthetic ? undefined : goal.trim(),
        });
        if (!res.ok) {
          setError(res.error ?? "Could not share IDE task brief.");
          return;
        }
        if (start && res.share) {
          const begun = await workerCall<{ ok: boolean; error?: string }>("acp.dispatch", { shareId: res.share.id });
          if (!begun.ok) setError(begun.error ?? "Antigravity could not be started.");
        }
        await refreshIdeMcp(activeProject?.rootPath);
      } catch (err) {
        if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
      }
    },
    [inTauri, activeProject, activeWorktree, goal, refreshIdeMcp],
  );

  const applyRunnersForRoot = useCallback((runners: ApprovedRunnerSpec[], rootPath: string | null) => {
    runnersRootRef.current = rootPath;
    setAvailableRunners(runners);
    const rec = reconcileRunnerSelection(runners, selectedRunnerRef.current, selectedScriptRef.current);
    selectedRunnerRef.current = rec.runnerId;
    selectedScriptRef.current = rec.scriptPath;
    setSelectedRunnerId(rec.runnerId);
    setSelectedScriptPath(rec.scriptPath);
  }, []);

  useEffect(() => {
    const rec = reconcileRunnerSelection(availableRunners, selectedRunnerId, selectedScriptPath);
    if (rec.changed) {
      if (rec.runnerId !== selectedRunnerId) setSelectedRunnerId(rec.runnerId);
      if (rec.scriptPath !== selectedScriptPath) setSelectedScriptPath(rec.scriptPath);
    }
  }, [availableRunners, selectedRunnerId, selectedScriptPath]);

  const handleLoadIdeProposal = useCallback(
    async (prop: (typeof ideProposals)[number]) => {
      if (!inTauri || !activeProject) return;
      setError(null);
      const scopeToken = projectGuardRef.current.capture();
      try {
        const targetRoot = activeWorktree && activeWorktree.id === prop.worktreeId ? activeWorktree.worktreePath : activeProject.rootPath;
        const probeEdits = prop.proposedFiles.map((f) => ({
          relPath: f.relPath,
          expectedSha256: null,
          newContent: f.newContent,
        }));
        const preview = await workerCall<TeamRunResult["patchPreview"]>("workspace.previewPatch", {
          rootDir: targetRoot,
          edits: probeEdits,
        });
        if (!mountedRef.current || !projectGuardRef.current.isCurrent(scopeToken) || !preview) return;
        const currentByPath = new Map(preview.files.map((f) => [f.relPath, f.currentSha256]));
        const edits = prop.proposedFiles.map((f) => ({
          relPath: f.relPath,
          expectedSha256: currentByPath.get(f.relPath) ?? null,
          newContent: f.newContent,
        }));
        const reconciledPreview: NonNullable<TeamRunResult["patchPreview"]> = {
          ...preview,
          staleCount: 0,
          files: preview.files.map((f) => ({
            ...f,
            expectedSha256: f.currentSha256,
            stale: false,
          })),
        };
        setRunResult({
          runId: prop.workflowId,
          goal: prop.summary,
          projectRoot: activeProject.rootPath,
          worktreeId: prop.worktreeId,
          revisionHash: prop.id,
          status: "awaiting_patch_approval",
          roundsCompleted: 1,
          messages: [],
          finalOutput: null,
          verification: null,
          patchPreview: reconciledPreview,
          proposedEdits: edits,
          failoverCount: 0,
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          durationMs: 0,
          summary: `IDE-initiated MCP proposal from ${prop.clientName}. Review diff and approve to apply & run real tests.`,
          teamConfig,
        });
      } catch (err) {
        if (mountedRef.current && projectGuardRef.current.isCurrent(scopeToken)) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    },
    [inTauri, activeProject, activeWorktree, teamConfig],
  );

  const handleForgetProjectMemory = useCallback(
    async (id: string) => {
      if (!inTauri || !activeProject) return;
      try {
        await workerCall("memory.project.forget", { id, projectRoot: activeProject.rootPath });
        await refreshProjectMemory(activeProject.rootPath);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [inTauri, activeProject, refreshProjectMemory],
  );

  const openProjectPath = useCallback(
    async (rootDir: string) => {
      if (!inTauri) return;
      const checked = validateAbsoluteFolderPath(rootDir);
      if (!checked.ok) {
        setOpenProjectError(checked.reason);
        setError(checked.reason);
        return;
      }
      if (activeRunId || repairBusy) {
        const msg = "Cannot switch projects while a run or patch apply is in progress. Stop or finish first.";
        setOpenProjectError(msg);
        setError(msg);
        return;
      }
      // Manual or accepted open invalidates any stuck native folder dialog so late resolves cannot clobber state.
      pickerGuardRef.current.invalidatePending();
      setOpenProjectError(null);
      setOpenProjectBusy(true);
      setError(null);
      const token = projectGuardRef.current.beginProject(checked.path);
      try {
        const res = await workerCall<{
          project: StoredProject;
          scan: WorkspaceScanResult;
          gitInfo?: typeof gitInfo;
          runners?: typeof availableRunners;
        }>("projects.open", { rootDir: checked.path });
        if (!mountedRef.current || !projectGuardRef.current.isCurrent(token)) return;
        setOpenProjectInput(res.project.rootPath);
        setActiveProject(res.project);
        setProjectScan(res.scan);
        applyRunnersForRoot(res.runners ?? [], res.project.rootPath);
        setActiveWorktree(null);
        setRunResult(null);
        setSettledPatchId(null);
        setRollbackNotice(null);
        setRepairResult(null);
        setReviewShares([]);
        setReviewFindings([]);
        setIdeShares([]);
        setIdeProposals([]);
        setLiveMessages([]);
        setLiveVerification(null);
        if (res.gitInfo) {
          setGitInfo(res.gitInfo);
        } else {
          try {
            const gi = await workerCall<NonNullable<typeof gitInfo>>("worktrees.inspect", { rootDir, repoDir: res.project.rootPath });
            if (mountedRef.current && projectGuardRef.current.isCurrent(token)) setGitInfo(gi);
          } catch {
            if (mountedRef.current && projectGuardRef.current.isCurrent(token)) setGitInfo(null);
          }
        }
        try {
          const sess = await workerCall<{ sessions: Array<Record<string, unknown>> }>(
            "supervised.list",
            { projectRoot: res.project.rootPath },
          );
          if (mountedRef.current && projectGuardRef.current.isCurrent(token)) setManagedSessions(sess.sessions ?? []);
        } catch {
          // Non-fatal.
        }
        await Promise.all([
          refreshProjects(),
          refreshProjectMemory(res.project.rootPath),
          refreshHistory(res.project.rootPath),
          refreshReviews(res.project.rootPath),
          refreshIdeMcp(res.project.rootPath),
        ]);
      } catch (err) {
        if (mountedRef.current && projectGuardRef.current.isCurrent(token)) {
          const msg = err instanceof Error ? err.message : String(err);
          setOpenProjectError(msg);
          setError(msg);
        }
      } finally {
        if (mountedRef.current) setOpenProjectBusy(false);
      }
    },
    [inTauri, activeRunId, repairBusy, applyRunnersForRoot, refreshProjects, refreshProjectMemory, refreshHistory, refreshReviews, refreshIdeMcp],
  );

  const handleInitGitForProject = useCallback(async () => {
    if (!inTauri || !activeProject || gitInitBusy) return;
    setError(null);
    setGitInitBusy(true);
    const token = projectGuardRef.current.capture();
    try {
      const res = await workerCall<{
        ok: boolean;
        status: string;
        gitInfo: typeof gitInfo;
        runners?: typeof availableRunners;
        message: string;
      }>("worktrees.initGit", { repoDir: activeProject.rootPath });
      if (!mountedRef.current || !projectGuardRef.current.isCurrent(token)) return;
      if (res.gitInfo) setGitInfo(res.gitInfo);
      if (res.runners) applyRunnersForRoot(res.runners, activeProject.rootPath);
      if (!res.ok) {
        setError(res.message);
      } else {
        setDiagnostics((prev) => [
          ...prev,
          {
            id: `gitinit-${Date.now()}`,
            timestamp: new Date().toISOString(),
            level: "info",
            source: "host",
            code: "worktree_git_initialized",
            message: res.message,
          },
        ]);
      }
      const sess = await workerCall<{ sessions: Array<Record<string, unknown>> }>(
        "supervised.list",
        { projectRoot: activeProject.rootPath },
      );
      if (mountedRef.current && projectGuardRef.current.isCurrent(token)) {
        setManagedSessions(sess.sessions ?? []);
      }
    } catch (err) {
      if (mountedRef.current && projectGuardRef.current.isCurrent(token)) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) setGitInitBusy(false);
    }
  }, [inTauri, activeProject, gitInitBusy]);

  const handleOpenProjectPicker = useCallback(async () => {
    if (!inTauri) return;
    const ticket = pickerGuardRef.current.begin("open", projectGuardRef.current.getGeneration());
    if (!ticket) {
      setOpenProjectError("A folder dialog is already open (it may be behind Relay). Paste an absolute path above and click Open.");
      return;
    }
    setOpenProjectError(null);
    setPickerBusy("open");
    try {
      const selected = await invoke<string | null>("pick_project_folder", {
        title: "Open project folder for Relay",
      });
      if (!mountedRef.current || !pickerGuardRef.current.isCurrent(ticket, projectGuardRef.current.getGeneration())) {
        return;
      }
      if (selected) {
        setOpenProjectInput(selected);
        await openProjectPath(selected);
      }
    } catch (err) {
      if (mountedRef.current && pickerGuardRef.current.isCurrent(ticket, projectGuardRef.current.getGeneration())) {
        const msg = err instanceof Error ? err.message : String(err);
        setOpenProjectError(msg);
        setError(msg);
      }
    } finally {
      pickerGuardRef.current.finish(ticket);
      if (mountedRef.current && !pickerGuardRef.current.isActive()) {
        setPickerBusy(null);
      }
    }
  }, [inTauri, openProjectPath]);

  const handleBrowseNewProjectParent = useCallback(async () => {
    if (!inTauri) return;
    const ticket = pickerGuardRef.current.begin("parent", projectGuardRef.current.getGeneration());
    if (!ticket) {
      setNewProjectError("A folder dialog is already open (it may be behind Relay). Paste an absolute parent path above.");
      return;
    }
    setNewProjectError(null);
    setPickerBusy("parent");
    try {
      const selected = await invoke<string | null>("pick_project_folder", {
        title: "Choose parent folder for your new project",
      });
      if (!mountedRef.current || !pickerGuardRef.current.isCurrent(ticket, projectGuardRef.current.getGeneration())) {
        return;
      }
      if (selected) {
        setNewProjectParentPath(selected);
        setNewProjectError(null);
      }
    } catch (err) {
      if (mountedRef.current && pickerGuardRef.current.isCurrent(ticket, projectGuardRef.current.getGeneration())) {
        const msg = err instanceof Error ? err.message : String(err);
        setNewProjectError(msg);
        setError(msg);
      }
    } finally {
      pickerGuardRef.current.finish(ticket);
      if (mountedRef.current && !pickerGuardRef.current.isActive()) {
        setPickerBusy(null);
      }
    }
  }, [inTauri]);

  const handleCreateProject = useCallback(async () => {
    if (!inTauri || createProjectBusy) return;
    if (activeRunId || repairBusy) {
      const msg = "Cannot create a new project while a run or patch apply is in progress.";
      setNewProjectError(msg);
      setError(msg);
      return;
    }
    const parentCheck = validateAbsoluteFolderPath(newProjectParentPath);
    if (!parentCheck.ok) {
      setNewProjectError(parentCheck.reason);
      setError(parentCheck.reason);
      return;
    }
    const nameCheck = validateProjectFolderName(newProjectName);
    if (!nameCheck.ok) {
      setNewProjectError(nameCheck.reason);
      setError(nameCheck.reason);
      return;
    }
    // Manual create invalidates any stuck native folder dialog so late resolves cannot clobber state.
    pickerGuardRef.current.invalidatePending();
    setNewProjectError(null);
    setOpenProjectError(null);
    setCreateProjectBusy(true);
    setError(null);
    const startGen = projectGuardRef.current.getGeneration();
    try {
      const res = await workerCall<{
        project: StoredProject;
        scan: WorkspaceScanResult;
        gitInfo?: typeof gitInfo;
        runners?: typeof availableRunners;
        gitInit?: { ok: boolean; message: string } | null;
      }>("projects.create", {
        parentDir: parentCheck.path,
        name: nameCheck.name,
        initGit: initGitOnCreate,
      });
      if (!mountedRef.current || projectGuardRef.current.getGeneration() !== startGen) return;
      const token = projectGuardRef.current.beginProject(res.project.rootPath);
      setNewProjectModal(false);
      setNewProjectError(null);
      setOpenProjectInput(res.project.rootPath);
      setActiveProject(res.project);
      setProjectScan(res.scan);
      setGitInfo(res.gitInfo ?? null);
      applyRunnersForRoot(res.runners ?? [], res.project.rootPath);
      setActiveWorktree(null);
      setRunResult(null);
      setSettledPatchId(null);
      setRollbackNotice(null);
      setRepairResult(null);
      setReviewShares([]);
      setReviewFindings([]);
      setIdeShares([]);
      setIdeProposals([]);
      setLiveMessages([]);
      setLiveVerification(null);
      if (res.gitInit && !res.gitInit.ok) {
        setError(res.gitInit.message);
      } else {
        setError(null);
      }
      try {
        const sess = await workerCall<{ sessions: Array<Record<string, unknown>> }>(
          "supervised.list",
          { projectRoot: res.project.rootPath },
        );
        if (mountedRef.current && projectGuardRef.current.isCurrent(token)) {
          setManagedSessions(sess.sessions ?? []);
        }
      } catch {
        // Non-fatal.
      }
      await Promise.all([
        refreshProjects(),
        refreshProjectMemory(res.project.rootPath),
        refreshHistory(res.project.rootPath),
        refreshReviews(res.project.rootPath),
        refreshIdeMcp(res.project.rootPath),
      ]);
    } catch (err) {
      if (mountedRef.current && projectGuardRef.current.getGeneration() === startGen) {
        const msg = err instanceof Error ? err.message : String(err);
        setNewProjectError(msg);
        setError(msg);
      }
    } finally {
      if (mountedRef.current) setCreateProjectBusy(false);
    }
  }, [inTauri, createProjectBusy, newProjectParentPath, newProjectName, initGitOnCreate, activeRunId, repairBusy, applyRunnersForRoot, refreshProjects, refreshProjectMemory, refreshHistory, refreshReviews, refreshIdeMcp]);

  const refreshEnvironment = useCallback(async () => {
    try {
      const [disc, pr, cfg, conn, acp, catalog, projs, mat] = await Promise.all([
        inTauri
          ? invoke<DiscoveryResponse>("discover_agents")
          : workerCall<DiscoverySnapshot>("agents.discover").then((found) => ({ worker: null, snapshot: found, diagnostics: found.diagnostics })),
        inTauri ? invoke<ProbeProvidersResult>("probe_providers") : workerCall<ProbeProvidersResult>("providers.probe"),
        workerCall<{
          config: TeamConfig;
          cloudAdapters: OptionalCloudAdapterSpec[];
        }>("team.configDefault"),
        workerCall<{ connectors: ConnectorDescriptor[] }>("connectors.list"),
        workerCall<{ status: string; reason: string }>("acp.probe"),
        workerCall<{
          ides: IdeAgentProfile[];
          claudeDesktopMcp: ClaudeDesktopMcpStatus;
        }>("ide.agents", {
          customEndpointUrl: customUrl.trim() || undefined,
          customModelId: customModel.trim() || undefined,
        }),
        workerCall<{ projects: StoredProject[] }>("projects.list"),
        workerCall<{
          adapters: Array<{
            id: string;
            label: string;
            status: string;
            zeroCostVerified: boolean;
            protocol: string;
            autonomousDispatch: boolean;
            reason: string;
            setupGuidance: string;
          }>;
        }>("adapters.matrix"),
      ]);
      if (!mountedRef.current) return;
      setWorker(disc.worker);
      setSnapshot(disc.snapshot ?? null);
      setDiagnostics(disc.diagnostics ?? []);
      setProbe(pr);
      setCloudAdapters(cfg.cloudAdapters ?? []);
      setConnectors(conn.connectors ?? []);
      setAcpStatus(acp);
      setIdeProfiles(catalog.ides ?? []);
      setClaudeMcp(catalog.claudeDesktopMcp);
      setRecentProjects(projs.projects ?? []);
      setAdaptersMatrix(mat.adapters ?? []);
      const running = catalog.ides.find((i) => i.running);
      if (running) setSelectedIdeId(running.ideId);
      setReconnecting(false);
      setConnected(true);
      await refreshHistory();
    } catch (err) {
      if (!mountedRef.current) return;
      if (!inTauri) {
        setScan({ busy: false, note: err instanceof Error ? err.message : String(err) });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (isBenignShutdownError(msg)) {
        setReconnecting(true);
        return;
      }
      setError(msg);
    }
  }, [inTauri, customUrl, customModel, refreshHistory]);

  /** Looks for editors and command-line tools again. Much quicker than refreshing everything. */
  const rescanTools = useCallback(async () => {
    setScan({ busy: true, note: null });
    try {
      const [found, cli] = await Promise.all([
        workerCall<{ ides: IdeAgentProfile[]; claudeDesktopMcp: ClaudeDesktopMcpStatus }>("ide.agents"),
        workerCall<{ items: typeof extCliItems }>("externalCli.status"),
      ]);
      if (!mountedRef.current) return;
      setConnected(true);
      setIdeProfiles(found.ides);
      setClaudeMcp(found.claudeDesktopMcp);
      setExtCliItems(cli.items);
      const editors = found.ides.filter((i) => i.installed || i.running).map((i) => i.ideLabel);
      setScan({ busy: false, note: `${editors.length ? `Found ${editors.join(", ")}` : "No supported editor found"}. Checked at ${new Date().toLocaleTimeString()}.` });
    } catch (err) {
      if (mountedRef.current) setScan({ busy: false, note: err instanceof Error ? err.message : String(err) });
    }
  }, []);

  useEffect(() => {
    if (!connected) return;
    void workerCall<{ settings: { customEndpoint: { baseUrl: string; modelId: string } | null } }>("brain.get").then(({ settings }) => {
      if (!mountedRef.current || !settings.customEndpoint) return;
      setCustomUrl(settings.customEndpoint.baseUrl);
      setCustomModel(settings.customEndpoint.modelId);
    }).catch(() => { });
  }, [connected]);

  const handleRestartWorker = useCallback(async () => {
    if (!inTauri || activeRunId) return;
    setError(null);
    setReconnecting(true);
    try {
      const status = await invoke<WorkerStatusResponse>("restart_worker");
      if (!mountedRef.current) return;
      setWorker(status);
      await refreshEnvironment();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (!isBenignShutdownError(msg)) setError(msg);
    } finally {
      if (mountedRef.current) setReconnecting(false);
    }
  }, [inTauri, activeRunId, refreshEnvironment]);

  const updateRolePrimary = useCallback(
    (role: "manager" | "builder" | "reviewer", raw: string) => {
      if (raw === ADD_ENDPOINT) {
        setSettingsOpen(true);
        return;
      }
      // Check if user selected an IDE-assisted/MCP Builder (no silent fallback to local Qwen!).
      if (role === "builder" && (raw.startsWith("antigravity-ide::") || raw.startsWith("cursor::") || raw.startsWith("vscode::"))) {
        const opt = activeIdeProfile?.agents.find((a) => a.id === raw);
        setAssistedBuilderLabel(opt?.label ?? raw);
        return;
      }
      if (role === "builder") setAssistedBuilderLabel(null);
      const primary = parseTarget(raw);
      setTeamConfig((prev) => ({
        ...prev,
        [role]: {
          primary,
          fallbacks: makeFallbackChain(primary),
        },
      }));
    },
    [activeIdeProfile],
  );

  const handleCreateWorktree = useCallback(async () => {
    if (!inTauri || !activeProject || !gitInfo?.isGitRepo) return;
    setError(null);
    const token = projectGuardRef.current.capture();
    try {
      const wt = await workerCall<typeof activeWorktree>("worktrees.create", {
        repoDir: activeProject.rootPath,
        taskId: `task-${Date.now().toString(36)}`,
        writerId: assistedBuilderLabel ? "ide" : teamConfig.builder.primary.provider,
      });
      if (!mountedRef.current || !projectGuardRef.current.isCurrent(token)) return;
      setActiveWorktree(wt);
      if (wt) {
        const rr = await workerCall<{ runners: ApprovedRunnerSpec[] }>("workspace.runners", {
          rootDir: wt.worktreePath,
        }).catch(() => null);
        if (mountedRef.current && projectGuardRef.current.isCurrent(token) && rr?.runners) {
          applyRunnersForRoot(rr.runners, wt.worktreePath);
        }
      }
    } catch (err) {
      if (mountedRef.current && projectGuardRef.current.isCurrent(token)) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  }, [inTauri, activeProject, gitInfo, assistedBuilderLabel, teamConfig, applyRunnersForRoot]);

  const refreshPtySessions = useCallback(async () => {
    if (!inTauri) return;
    try {
      const live = await invoke<PtySessionInfo[]>("pty_list_sessions");
      if (!mountedRef.current) return;
      setPtySessions(live);
      await workerCall("supervised.reconcileRestart", {
        liveSessionIds: live.filter((s) => s.isLive).map((s) => s.sessionId),
        projectRoot: activeProject?.rootPath ?? undefined,
      }).catch(() => {});
    } catch {
      // Non-fatal in non-native environments.
    }
  }, [inTauri, activeProject]);

  const handleLaunchPty = useCallback(async () => {
    if (!inTauri || !activeProject) return;
    const wtPath = activeWorktree?.worktreePath ?? activeProject.rootPath;
    const sid = `pty-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    setError(null);
    try {
      const info = await invoke<PtySessionInfo>("pty_spawn_session", {
        request: {
          sessionId: sid,
          taskId: activeWorktree?.taskId ?? `task-${Date.now().toString(36)}`,
          projectRoot: activeProject.rootPath,
          worktreeId: activeWorktree?.id ?? null,
          worktreePath: wtPath,
          role: "builder",
          provider: teamConfig.builder.primary.provider,
          modelId: teamConfig.builder.primary.modelId,
          cols: 100,
          rows: 26,
        },
      });
      await workerCall("supervised.upsert", {
        id: info.sessionId,
        taskId: info.taskId,
        projectRoot: activeProject.rootPath,
        role: info.role,
        provider: info.provider,
        modelId: info.modelId,
        worktreeId: info.worktreeId,
        status: info.status,
        pid: info.pid,
        hasWriterLock: true,
        decisionSummary: "Launched interactive ConPTY employee terminal.",
      }).catch(() => {});
      if (mountedRef.current) {
        setPtySessions((prev) => [info, ...prev.filter((p) => p.sessionId !== info.sessionId)]);
        setAttachedPtyId(info.sessionId);
      }
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    }
  }, [inTauri, activeProject, activeWorktree, teamConfig]);

  const handlePtyTakeover = useCallback(
    async (session: PtySessionInfo) => {
      if (!inTauri) return;
      try {
        const updated = await invoke<PtySessionInfo>("pty_takeover", { sessionId: session.sessionId });
        await workerCall("supervised.takeover", {
          sessionId: session.sessionId,
          worktree: activeWorktree && activeWorktree.id === session.worktreeId ? activeWorktree : undefined,
        }).catch(() => {});
        if (mountedRef.current) {
          setPtySessions((prev) => prev.map((p) => (p.sessionId === updated.sessionId ? updated : p)));
        }
      } catch (err) {
        if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
      }
    },
    [inTauri, activeWorktree],
  );

  const handlePtyResume = useCallback(
    async (session: PtySessionInfo) => {
      if (!inTauri) return;
      try {
        // Reconcile manual worktree edits in SQLite BEFORE returning control to automation!
        await workerCall("supervised.resume", {
          sessionId: session.sessionId,
          worktree: activeWorktree && activeWorktree.id === session.worktreeId ? activeWorktree : undefined,
        }).catch(() => {});
        const updated = await invoke<PtySessionInfo>("pty_resume", { sessionId: session.sessionId });
        if (mountedRef.current) {
          setPtySessions((prev) => prev.map((p) => (p.sessionId === updated.sessionId ? updated : p)));
        }
      } catch (err) {
        if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
      }
    },
    [inTauri, activeWorktree],
  );

  const handlePtyDetach = useCallback(async (sessionId: string) => {
    if (!inTauri) return;
    try {
      const updated = await invoke<PtySessionInfo>("pty_detach", { sessionId });
      if (mountedRef.current) {
        setPtySessions((prev) => prev.map((p) => (p.sessionId === updated.sessionId ? updated : p)));
        setAttachedPtyId((cur) => (cur === sessionId ? null : cur));
      }
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    }
  }, [inTauri]);

  const handlePtyStop = useCallback(async (sessionId: string) => {
    if (!inTauri) return;
    try {
      const updated = await invoke<PtySessionInfo>("pty_stop_session", { sessionId });
      await workerCall("supervised.stop", { sessionId, reason: "Stopped from Terminal panel" }).catch(() => {});
      if (mountedRef.current) {
        setPtySessions((prev) => prev.map((p) => (p.sessionId === updated.sessionId ? updated : p)));
      }
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    }
  }, [inTauri]);

  const handlePtyRunTests = useCallback(
    async (session: PtySessionInfo) => {
      if (!inTauri) return;
      const scopeToken = projectGuardRef.current.capture();
      try {
        let runnersForSession = availableRunners;
        const activeTargetRoot = activeWorktree?.worktreePath ?? activeProject?.rootPath ?? null;
        if (
          runnersRootRef.current !== session.worktreePath ||
          activeTargetRoot !== session.worktreePath ||
          runnersForSession.length === 0
        ) {
          const scanned = await workerCall<{ runners: ApprovedRunnerSpec[] }>("workspace.runners", {
            rootDir: session.worktreePath,
          });
          if (!mountedRef.current || !projectGuardRef.current.isCurrent(scopeToken)) return;
          runnersForSession = scanned.runners ?? [];
          if (activeTargetRoot === session.worktreePath) {
            applyRunnersForRoot(runnersForSession, session.worktreePath);
          }
        }
        const payload = buildApprovedTestPayload(runnersForSession, selectedRunnerId, selectedScriptPath);
        if (!payload.ok) {
          if (mountedRef.current && projectGuardRef.current.isCurrent(scopeToken)) {
            setError(payload.reason);
          }
          return;
        }
        const res = await workerCall<{ commandLabel: string; exitCode: number | null; passed: boolean; durationMs: number; stdout: string; stderr: string }>(
          "workspace.runTests",
          {
            rootDir: session.worktreePath,
            commandId: payload.commandId,
            scriptRelPath: payload.scriptRelPath,
          },
        );
        if (mountedRef.current && projectGuardRef.current.isCurrent(scopeToken)) {
          setError(
            res.passed
              ? null
              : `Independent test check failed (${res.commandLabel}, exit ${res.exitCode ?? "timeout"}): ${(res.stderr || res.stdout).slice(0, 260)}`,
          );
          if (res.passed) {
            setDiagnostics((prev) => [
              ...prev,
              {
                id: `test-${Date.now()}`,
                timestamp: new Date().toISOString(),
                level: "info",
                source: "host",
                code: "pty_independent_test_passed",
                message: `Independent tests passed (${res.commandLabel}, exit 0, ${res.durationMs}ms) in ${session.worktreePath}. Separate merge approval still required.`,
                target: session.sessionId,
              },
            ]);
          }
        }
      } catch (err) {
        if (mountedRef.current && projectGuardRef.current.isCurrent(scopeToken)) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    },
    [inTauri, availableRunners, selectedRunnerId, selectedScriptPath, activeProject, activeWorktree, applyRunnersForRoot],
  );

  const handleSessionAction = useCallback(
    async (action: "pause" | "takeover" | "resume" | "stop", sessionId: string) => {
      if (!inTauri) return;
      try {
        await workerCall(`supervised.${action}`, {
          sessionId,
          worktree: activeWorktree ?? undefined,
        });
        const sess = await workerCall<{ sessions: Array<Record<string, unknown>> }>(
          "supervised.list",
          activeProject ? { projectRoot: activeProject.rootPath } : {},
        );
        if (mountedRef.current) setManagedSessions(sess.sessions ?? []);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [inTauri, activeWorktree, activeProject],
  );

  const handleRun = useCallback(async () => {
    if (!inTauri || activeRunId || !goal.trim()) return;
    const runId = `team-${Date.now()}`;
    setError(null);
    setRunResult(null);
    setSettledPatchId(null);
    setRollbackNotice(null);
    setRepairResult(null);
    setLastRollback(null);
    setLiveMessages([]);
    setLiveVerification(null);
    setActiveRole("manager");
    setActiveRunId(runId);

    const cfg: TeamConfig = {
      ...teamConfig,
      customEndpoint: customUrl.trim()
        ? {
          baseUrl: customUrl.trim(),
          modelId: customModel.trim() || "qwen3-32b",
          label: "Custom Cloud / Kaggle 32B",
        }
        : null,
    };

    try {
      const authorizedProviders = (["codex", "claude-code"] as const).filter(
        (p) => authorizedCliProviders[p],
      );
      const res = await workerCall<TeamRunResult>("team.run", {
        runId,
        goal: goal.trim(),
        projectRoot: activeProject?.rootPath ?? undefined,
        worktreeId: activeWorktree?.id ?? undefined,
        teamConfig: cfg,
        assistedBuilderLabel: assistedBuilderLabel ?? undefined,
        simulateCrashBeforeApply: simulateCrash,
        simulateFailRole,
        authorizedProviders,
        timeoutMsPerCall: 55_000,
      });
      if (!mountedRef.current) return;
      setRunResult(res);
      setLiveMessages(res.messages);
      setLiveVerification(res.verification);
      await refreshHistory();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setError(
        isBenignShutdownError(msg)
          ? "Helper restarted while running. Click Run to resume."
          : msg,
      );
    } finally {
      if (mountedRef.current) {
        setActiveRunId(null);
        setActiveRole(null);
        // Stage 4C: per-run spend authorization strictly expires after each run.
        setAuthorizedCliProviders({ codex: false, "claude-code": false });
      }
    }
  }, [
    inTauri,
    activeRunId,
    goal,
    teamConfig,
    customUrl,
    customModel,
    activeProject,
    activeWorktree,
    assistedBuilderLabel,
    authorizedCliProviders,
    simulateCrash,
    simulateFailRole,
    refreshHistory,
  ]);

  const handleApproveAndApply = useCallback(async () => {
    if (!inTauri || !activeProject || !runResult?.proposedEdits?.length || repairBusy || approveInFlightRef.current) return;
    const guardCheck = validateApprovalTarget({
      activeProjectRoot: activeProject.rootPath,
      targetProjectRoot: runResult.projectRoot,
    });
    if (!guardCheck.ok) {
      setError(guardCheck.reason);
      return;
    }
    const payload = buildApprovedTestPayload(availableRunners, selectedRunnerId, selectedScriptPath);
    if (!payload.ok) {
      setError(payload.reason);
      return;
    }
    const scopeToken = projectGuardRef.current.capture();
    const effectiveCfg: TeamConfig = {
      ...teamConfig,
      customEndpoint: customUrl.trim()
        ? {
          baseUrl: customUrl.trim(),
          modelId: customModel.trim() || "qwen3-32b",
          label: "Custom Cloud / Kaggle 32B",
        }
        : teamConfig.customEndpoint ?? null,
    };
    setError(null);
    setRollbackNotice(null);
    approveInFlightRef.current = true;
    setRepairBusy(true);
    try {
      const res = await workerCall<ApplyAndRepairResult>("workspace.applyAndRepair", {
        runId: runResult.runId,
        rootDir: activeProject.rootPath,
        worktreeId: runResult.worktreeId ?? activeWorktree?.id ?? undefined,
        goal: runResult.goal,
        edits: runResult.proposedEdits,
        humanApproved: true,
        commandId: payload.commandId,
        scriptRelPath: payload.scriptRelPath,
        maxRepairRounds: 2,
        teamConfig: effectiveCfg,
        timeoutMsPerCall: 55_000,
      });
      if (!mountedRef.current || !projectGuardRef.current.isCurrent(scopeToken)) return;
      setRepairResult(res);
      if (res.status !== "paused_approval_required" && res.status !== "rolled_back_error") {
        setSettledPatchId(runResult.patchPreview?.patchId ?? null);
      }
      if (res.status === "awaiting_patch_approval" && res.patchPreview && res.proposedEdits?.length) {
        setRunResult((prev) => ({
          ...(prev ?? {
            runId: `recover-${Date.now()}`,
            goal: "Recovered interrupted task",
            revisionHash: "recovery",
            roundsCompleted: 1,
            messages: [],
            finalOutput: null,
            verification: null,
            failoverCount: 1,
            startedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            durationMs: 0,
            teamConfig: effectiveCfg,
          }),
          status: "awaiting_patch_approval",
          patchPreview: res.patchPreview,
          proposedEdits: res.proposedEdits,
          messages: [], // The earlier review was of a different diff.
          summary: res.summary,
          attributionLabel: res.recoveryLabel ?? "auto_recovery",
        }));
      }
      if (res.rollbackSnapshots.length > 0) {
        setLastRollback(res.rollbackSnapshots[0]!);
      }
      // Refresh active file tree and detected test runners after approved writes.
      const scanRes = await workerCall<{ scan: WorkspaceScanResult; runners?: ApprovedRunnerSpec[] }>("projects.open", {
        rootDir: activeProject.rootPath,
      });
      if (mountedRef.current && projectGuardRef.current.isCurrent(scopeToken)) {
        setProjectScan(scanRes.scan);
        const writtenRoot =
          runResult.worktreeId && activeWorktree?.id === runResult.worktreeId
            ? activeWorktree.worktreePath
            : activeProject.rootPath;
        if (writtenRoot !== activeProject.rootPath) {
          const wtRunners = await workerCall<{ runners: ApprovedRunnerSpec[] }>("workspace.runners", {
            rootDir: writtenRoot,
          }).catch(() => null);
          if (mountedRef.current && projectGuardRef.current.isCurrent(scopeToken)) {
            applyRunnersForRoot(wtRunners?.runners ?? scanRes.runners ?? [], writtenRoot);
          }
        } else if (scanRes.runners) {
          applyRunnersForRoot(scanRes.runners, activeProject.rootPath);
        }
      }
      await refreshHistory(activeProject.rootPath);
    } catch (err) {
      if (mountedRef.current && projectGuardRef.current.isCurrent(scopeToken)) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      approveInFlightRef.current = false;
      if (mountedRef.current) setRepairBusy(false);
    }
  }, [inTauri, activeProject, activeWorktree, runResult, repairBusy, teamConfig, customUrl, customModel, availableRunners, selectedRunnerId, selectedScriptPath, applyRunnersForRoot, refreshHistory]);

  const handleRecoverInterrupted = useCallback(async () => {
    if (!inTauri || !activeWorktree || repairBusy) return;
    const scopeToken = projectGuardRef.current.capture();
    const effectiveCfg: TeamConfig = {
      ...teamConfig,
      customEndpoint: customUrl.trim()
        ? {
          baseUrl: customUrl.trim(),
          modelId: customModel.trim() || "qwen3-32b",
          label: "Custom Cloud / Kaggle 32B",
        }
        : teamConfig.customEndpoint ?? null,
    };
    setError(null);
    setRepairBusy(true);
    try {
      const res = await workerCall<{
        status: TeamRunResult["status"] | "paused_user_control" | "paused_retry_budget" | "paused_no_eligible_route";
        worktreeId: string;
        humanEditsDetected: boolean;
        recoveryLabel: string;
        replacementProvider: string | null;
        replacementModelId: string | null;
        patchPreview: TeamRunResult["patchPreview"];
        proposedEdits: TeamRunResult["proposedEdits"];
        summary: string;
      }>("team.recover", {
        runId: runResult?.runId ?? `recover-${Date.now()}`,
        worktreeId: activeWorktree.id,
        teamConfig: effectiveCfg,
        allowSameModelFallback: true,
        timeoutMsPerCall: 55_000,
      });
      if (!mountedRef.current || !projectGuardRef.current.isCurrent(scopeToken)) return;
      if (res.patchPreview && res.proposedEdits?.length) {
        setRunResult((prev) => ({
          ...(prev ?? {
            runId: `recover-${Date.now()}`,
            goal: "Recovered interrupted task",
            revisionHash: "recovery",
            roundsCompleted: 1,
            messages: [],
            finalOutput: null,
            verification: null,
            failoverCount: 1,
            startedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            durationMs: 0,
            teamConfig,
          }),
          worktreeId: res.worktreeId,
          status: "awaiting_patch_approval",
          patchPreview: res.patchPreview,
          proposedEdits: res.proposedEdits,
          messages: [], // The earlier review was of a different diff.
          summary: res.summary,
          attributionLabel: res.recoveryLabel,
        }));
      } else {
        setError(res.summary);
      }
      const sess = await workerCall<{ sessions: Array<Record<string, unknown>> }>(
        "supervised.list",
        activeProject ? { projectRoot: activeProject.rootPath } : {},
      );
      if (mountedRef.current) setManagedSessions(sess.sessions ?? []);
      await refreshHistory();
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setRepairBusy(false);
    }
  }, [inTauri, activeWorktree, repairBusy, runResult, teamConfig, activeProject, refreshHistory]);

  const handleMergeWorktreeToMain = useCallback(async () => {
    if (!inTauri || !activeProject || !activeWorktree || !repairResult?.appliedFiles.length) return;
    const guardCheck = validateApprovalTarget({
      activeProjectRoot: activeProject.rootPath,
      targetProjectRoot: activeWorktree.repoRoot,
    });
    if (!guardCheck.ok) {
      setError(guardCheck.reason);
      return;
    }
    const scopeToken = projectGuardRef.current.capture();
    setError(null);
    try {
      const res = await workerCall<{ status: string; message: string }>("worktrees.apply", {
        repoDir: activeProject.rootPath,
        sourceWorktreePath: activeWorktree.worktreePath,
        changedFiles: repairResult.appliedFiles,
        expectedBaseHeadSha: activeWorktree.baseHeadSha,
        humanApproved: true,
      });
      if (!mountedRef.current || !projectGuardRef.current.isCurrent(scopeToken)) return;
      if (res.status === "applied") {
        setRepairResult((prev) => (prev ? { ...prev, summary: `${prev.summary} Merged to main.` } : prev));
        const scanRes = await workerCall<{ scan: WorkspaceScanResult; runners?: ApprovedRunnerSpec[] }>("projects.open", { rootDir: activeProject.rootPath });
        if (mountedRef.current && projectGuardRef.current.isCurrent(scopeToken)) {
          setProjectScan(scanRes.scan);
          if (scanRes.runners) applyRunnersForRoot(scanRes.runners, activeProject.rootPath);
        }
      } else {
        setError(res.message);
      }
    } catch (err) {
      if (mountedRef.current && projectGuardRef.current.isCurrent(scopeToken)) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  }, [inTauri, activeProject, activeWorktree, repairResult, applyRunnersForRoot]);

  const handleRollback = useCallback(async () => {
    if (!inTauri || !lastRollback || !activeProject) return;
    const scopeToken = projectGuardRef.current.capture();
    setError(null);
    try {
      const rolledBack = await workerCall<{ restored: string[]; removed: string[]; skipped: string[] }>(
        "workspace.rollback",
        { rollbackSnapshot: lastRollback },
      );
      if (!mountedRef.current || !projectGuardRef.current.isCurrent(scopeToken)) return;
      setLastRollback(null);
      if (rolledBack.skipped.length === 0) setSettledPatchId(null);
      setRepairResult(null);
      setRollbackNotice(
        rolledBack.skipped.length > 0
          ? `Rolled back, except files changed since Relay wrote them: ${rolledBack.skipped.join(", ")}. Those were left as they are.`
          : "Rolled back. The files are as they were before you approved this change.",
      );
      const scanRes = await workerCall<{ scan: WorkspaceScanResult; runners?: ApprovedRunnerSpec[] }>("projects.open", {
        rootDir: activeProject.rootPath,
      });
      if (mountedRef.current && projectGuardRef.current.isCurrent(scopeToken)) {
        setProjectScan(scanRes.scan);
        if (scanRes.runners) applyRunnersForRoot(scanRes.runners, activeProject.rootPath);
      }
      await refreshHistory(activeProject.rootPath);
    } catch (err) {
      if (mountedRef.current && projectGuardRef.current.isCurrent(scopeToken)) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  }, [inTauri, lastRollback, activeProject, refreshHistory, applyRunnersForRoot]);

  const handleCancel = useCallback(async () => {
    if (!inTauri || !activeRunId) return;
    try {
      const method = activeRunId.startsWith("par-") ? "parallel.cancel" : "team.cancel";
      await workerCall(method, { runId: activeRunId });
    } catch {
      // Non-fatal.
    } finally {
      setAuthorizedCliProviders({ codex: false, "claude-code": false });
    }
  }, [inTauri, activeRunId]);

  const handleCheckOpenCodeAvailability = useCallback(async () => {
    if (!inTauri || availabilityBusy) return;
    setAvailabilityBusy("opencode");
    setAvailabilityNote(null);
    try {
      const res = await workerCall<{
        status: string;
        remainingMs: number;
        cooldownScope: string | null;
        message: string;
      }>("opencode.checkAvailability", {
        modelId: "opencode/deepseek-v4.1-flash-free",
        timeoutMs: 25_000,
      });
      if (!mountedRef.current) return;
      setAvailabilityNote(res.message);
      await refreshEnvironment();
    } catch (err) {
      if (!mountedRef.current) return;
      setAvailabilityNote(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setAvailabilityBusy(null);
    }
  }, [inTauri, availabilityBusy, refreshEnvironment]);

  const handleCheckGroqModels = useCallback(async () => {
    if (!inTauri || availabilityBusy) return;
    setAvailabilityBusy("groq");
    setAvailabilityNote(null);
    try {
      const res = await workerCall<{
        ok: boolean;
        status: number;
        modelCount: number;
        hasTargetModel: boolean;
        error: string | null;
      }>("groq.checkModels", {});
      if (!mountedRef.current) return;
      setAvailabilityNote(
        res.ok
          ? `Groq GET /models 200 (${res.modelCount} model(s), openai/gpt-oss-120b=${res.hasTargetModel}). List access does NOT verify generation.`
          : `Groq models check failed (${res.status || "network"}): ${res.error ?? "error"}`,
      );
      await refreshEnvironment();
    } catch (err) {
      if (!mountedRef.current) return;
      setAvailabilityNote(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setAvailabilityBusy(null);
    }
  }, [inTauri, availabilityBusy, refreshEnvironment]);

  /** Hands the goal to the Brain. Planning runs in the background and the run panel follows it. */
  const handleBuildWithTeam = useCallback(async () => {
    if (!inTauri || !activeProject || !goal.trim() || activeRunId || teamRunBusy) return;
    const payload = buildApprovedTestPayload(availableRunners, selectedRunnerId, selectedScriptPath);
    if (!payload.ok) {
      setError(payload.reason);
      return;
    }
    const scopeToken = projectGuardRef.current.capture();
    setTeamRunBusy(true);
    setError(null);
    try {
      const run = await workerCall<{ runId: string }>("project.start", {
        goal: goal.trim(),
        projectRoot: activeProject.rootPath,
        commandId: payload.commandId,
        scriptRelPath: payload.scriptRelPath,
      });
      if (mountedRef.current && projectGuardRef.current.isCurrent(scopeToken)) setTeamRunId(run.runId);
    } catch (err) {
      if (mountedRef.current && projectGuardRef.current.isCurrent(scopeToken)) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setTeamRunBusy(false);
    }
  }, [inTauri, activeProject, goal, activeRunId, teamRunBusy, availableRunners, selectedRunnerId, selectedScriptPath]);
  useEffect(() => setTeamRunId(null), [activeProject?.rootPath]);

  const handleCopy = useCallback((key: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1600);
  }, []);

  const handleExportHandoff = useCallback(async () => {
    if (!inTauri) return;
    try {
      const res = await workerCall<{ envelope: SharedContextEnvelope | null }>(
        "connectors.exportHandoff",
        {
          targetConnector: handoffTarget,
          fixtureCode: "function freeShipping(totalCents, discountCents) {\n  return totalCents >= 5000;\n}",
          approvedRule: "totalCents - discountCents >= 5000",
        },
      );
      setHandoffBrief(res.envelope);
      setPasteNotice(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [inTauri, handoffTarget]);

  const handleIngestPaste = useCallback(async () => {
    if (!inTauri || !pastedReply.trim()) return;
    try {
      const res = await workerCall<{ verification: VerificationResult }>(
        "connectors.ingestResponse",
        {
          connectorId: handoffTarget,
          revisionHash: handoffBrief?.revisionHash ?? "manual-rev",
          pastedResponse: pastedReply,
        },
      );
      setPasteNotice(`${res.verification.passed ? "Passed" : "Failed"} — ${res.verification.summary}`);
      await refreshHistory();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [inTauri, pastedReply, handoffTarget, handoffBrief, refreshHistory]);

  useEffect(() => {
    mountedRef.current = true;
    if (!inTauri) {
      void rescanTools().then(() => refreshEnvironment());
      return () => { mountedRef.current = false; };
    }
    let cancelled = false;
    let unlistenTeam: (() => void) | null = null;
    let unlistenDiag: (() => void) | null = null;
    let unlistenPty: (() => void) | null = null;

    getVersion().then((v) => { if (!cancelled) setAppVersion(v); }).catch(() => { });

    listen<TeamEvent>("relay://team-event", (ev) => {
      if (cancelled || !ev.payload) return;
      const p = ev.payload;
      if (p.type === "role_started" && p.role) setActiveRole(p.role);
      else if (p.type === "role_message" && p.entry) {
        setLiveMessages((prev) => {
          const idx = prev.findIndex((m) => m.id === p.entry!.id);
          if (idx >= 0 && p.status === "streaming") {
            const next = [...prev];
            next[idx] = { ...next[idx]!, content: `${next[idx]!.content}${p.entry!.content}` };
            return next;
          }
          return idx >= 0 ? prev : [...prev, p.entry!];
        });
      } else if (p.type === "verify_result" && p.verification) {
        setLiveVerification(p.verification);
      }
    }).then((fn) => { if (cancelled) fn(); else unlistenTeam = fn; }).catch(() => { });

    listen<DiagnosticEvent>("relay://diagnostic", (ev) => {
      if (!cancelled && ev.payload) {
        setDiagnostics((prev) => [...prev.filter((d) => d.id !== ev.payload.id), ev.payload].slice(-120));
      }
    }).then((fn) => { if (cancelled) fn(); else unlistenDiag = fn; }).catch(() => { });

    listen<PtySessionInfo>("relay://pty-status", (ev) => {
      if (cancelled || !ev.payload) return;
      const info = ev.payload;
      setPtySessions((prev) => {
        const idx = prev.findIndex((p) => p.sessionId === info.sessionId);
        if (idx < 0) return [info, ...prev];
        const next = [...prev];
        next[idx] = info;
        return next;
      });
    }).then((fn) => { if (cancelled) fn(); else unlistenPty = fn; }).catch(() => { });

    void refreshEnvironment();
    void refreshPtySessions();
    void refreshReviews();
    void refreshIdeMcp();

    return () => {
      cancelled = true;
      mountedRef.current = false;
      unlistenTeam?.();
      unlistenDiag?.();
      unlistenPty?.();
    };
  }, [inTauri, refreshEnvironment, rescanTools, refreshPtySessions, refreshReviews, refreshIdeMcp]);

  // Poll review findings live while any external review share is pending (updates Relay without restart!).
  useEffect(() => {
    if (!inTauri || !reviewShares.some((s) => s.status === "pending")) return;
    const timer = setInterval(() => {
      void refreshReviews();
    }, 3500);
    return () => clearInterval(timer);
  }, [inTauri, reviewShares, refreshReviews]);

  useEffect(() => {
    void refreshHistory();
  }, [showAllHistory, refreshHistory]);

  const directModelOptions = useMemo(() => {
    const ocStatus = adaptersMatrix.find((a) => a.id === "opencode")?.status ?? "unverified";
    const codexCli = extCliItems.find((i) => i.id === "codex");
    const claudeCli = extCliItems.find((i) => i.id === "claude-code");
    const codexTag = !codexCli?.detected
      ? "missing"
      : authorizedCliProviders.codex
        ? "opted-in · potential spend"
        : "fail-closed · opt-in required";
    const claudeTag = !claudeCli?.detected
      ? "missing"
      : authorizedCliProviders["claude-code"]
        ? "opted-in · potential spend"
        : "fail-closed · opt-in required";
    const opts: Array<{ value: string; label: string }> = [
      {
        value: "ollama::qwen3.5:4b",
        label: `Local Qwen · 3.5 4B ${ollamaReady ? "(Ready, default)" : "(Offline)"}`,
      },
      {
        value: "groq::openai/gpt-oss-120b",
        label: `Groq · GPT-OSS 120B ${groqReady ? "(Ready)" : "(No key)"}`,
      },
      {
        value: "gemini::gemini-3.5-flash-lite",
        label: `Gemini · 3.5 Flash Lite ${geminiReady ? "(Ready)" : "(No key)"}`,
      },
      {
        value: "opencode::opencode/deepseek-v4.1-flash-free",
        label: `OpenCode · deepseek-v4.1-flash-free (${ocStatus})`,
      },
      {
        value: "codex::codex-exec",
        label: `Codex CLI · codex exec (${codexTag})`,
      },
      {
        value: "claude-code::sonnet",
        label: `Claude Code CLI · sonnet (${claudeTag})`,
      },
    ];
    if (customUrl.trim()) {
      opts.unshift({
        value: `custom-openai::${customModel.trim() || "qwen3-32b"}`,
        label: `Cloud / Kaggle 32B · ${customModel.trim() || "qwen3-32b"}`,
      });
    }
    else opts.push({ value: ADD_ENDPOINT, label: "Qwen3 32B (add its address first)" });
    return opts;
  }, [ollamaReady, groqReady, geminiReady, customUrl, customModel, adaptersMatrix, extCliItems, authorizedCliProviders]);

  const builderSelectOptions = useMemo(() => {
    const ideSpecific = (activeIdeProfile?.agents ?? [])
      .filter((a) => a.provider === activeIdeProfile?.ideId)
      .map((a) => ({
        value: a.id,
        label: `${a.label} (${a.dispatchMode === "direct_automated" ? "ACP Ready" : "IDE MCP / Assisted"})`,
      }));
    return [...directModelOptions, ...ideSpecific];
  }, [activeIdeProfile, directModelOptions]);

  const roleStatus = useCallback(
    (role: TeamRoleId): "idle" | "active" | "done" | "warn" | "err" => {
      if (activeRunId && activeRole === role) return "active";
      const msgs = liveMessages.filter((m) => m.role === role);
      if (msgs.length === 0) return "idle";
      const last = msgs[msgs.length - 1]!;
      if (last.status === "blocked" || last.status === "failed") return "err";
      if (last.status === "failover" || last.status === "changes_requested") return "warn";
      return "done";
    },
    [activeRunId, activeRole, liveMessages],
  );

  const toGraphProvider = (p: TeamProviderId): "groq-gpt-oss" | "gemini-flash" | "ollama" =>
    p === "groq" ? "groq-gpt-oss" : p === "gemini" ? "gemini-flash" : "ollama";

  const flowGraph: WorkflowGraph = useMemo(
    () => ({
      id: "team-live-graph",
      title: "Team Flow",
      description: "Brain -> Builder -> Reviewer -> Host Checks",
      maxCorrectionLoops: teamConfig.maxRounds,
      nodes: [
        { id: "manager", type: "trigger", label: "Brain", provider: toGraphProvider(teamConfig.manager.primary.provider), priority: 1, maxRetries: 1, description: "Plans & routes", position: { x: 10, y: 90 } },
        { id: "builder", type: "review", label: "Builder", provider: toGraphProvider(teamConfig.builder.primary.provider), priority: 2, maxRetries: 1, description: "Builds files", position: { x: 190, y: 90 } },
        { id: "reviewer", type: "handoff", label: "Reviewer", provider: toGraphProvider(teamConfig.reviewer.primary.provider), priority: 3, maxRetries: 1, description: "Reviews diff", position: { x: 370, y: 90 } },
        { id: "tester", type: "verify", label: "Supervisor", provider: "relay-verifier", priority: 4, maxRetries: 0, description: "Real tests & gates", position: { x: 550, y: 90 } },
      ],
      edges: [
        { id: "e1", source: "manager", target: "builder", kind: "next" },
        { id: "e2", source: "builder", target: "reviewer", kind: "next" },
        { id: "e3", source: "reviewer", target: "tester", kind: "next" },
      ],
    }),
    [teamConfig],
  );

  const flowSteps = useMemo(
    () =>
      (["manager", "builder", "reviewer", "tester"] as TeamRoleId[]).map((role) => {
        const s = roleStatus(role);
        return {
          nodeId: role,
          label: prettyRole(role),
          status:
            s === "done" ? ("completed" as const) : s === "active" ? ("running" as const) : s === "warn" ? ("paused" as const) : s === "err" ? ("failed" as const) : ("pending" as const),
          provider: "",
          detail: "",
          timestamp: "",
        };
      }),
    [roleStatus],
  );

  const latestReview = [...(runResult?.messages ?? [])].reverse().find((m) => m.role === "reviewer") ?? null;

  // Before a project is open there is nothing to report, so the side panel stays out of the way.
  const railOpen = Boolean(activeProject) || showApps || [...reviewShares, ...ideShares].some((s) => s.status === "pending");

  if (view === "landing") {
    return (
      <>
        {showIntro && <OrbitIntro onComplete={() => setShowIntro(false)} />}
        <LandingPage
          theme={theme}
          onToggleTheme={toggleTheme}
          onReplayIntro={() => setShowIntro(true)}
          onStart={(wanted) => {
            if (wanted) setGoal(wanted);
            setView("tasks");
          }}
        />
      </>
    );
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-inner">
          <button
            type="button"
            className="brand"
            onClick={() => setView("landing")}
            title="Back to the start page"
          >
            <span className="brand-mark">R</span>
            <span>Relay</span>
          </button>

          <nav className="nav" aria-label="Primary" style={{ "--at": VIEW_ORDER.indexOf(view) - 1 } as React.CSSProperties}>
            <span className="nav-pill" aria-hidden="true" />
            {([["tasks", "Tasks"], ["team", "Team"], ["history", "History"]] as Array<[ViewId, string]>).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`nav-item ${view === id ? "nav-item-active" : ""}`}
                aria-current={view === id ? "page" : undefined}
                onClick={() => setView(id)}
              >
                {label}
              </button>
            ))}
          </nav>

          <div className="topbar-right">
            <button
              type="button"
              className="theme-toggle"
              onClick={toggleTheme}
              aria-label={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
              title={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
            >
              {theme === "light" ? "☾" : "☀"}
            </button>
            <span className="status-chip">
              <span className={`dot ${!inTauri ? (connected ? "dot-green" : "dot-amber") : reconnecting ? "dot-amber" : worker?.state === "running" ? "dot-green" : "dot-amber"}`} />
              {!inTauri ? "Browser" : reconnecting ? "Reconnecting..." : worker?.state === "running" ? "Ready" : "Starting"}
            </span>
            <button type="button" className="btn btn-ghost" onClick={() => setSettingsOpen(true)}>
              Settings
            </button>
          </div>
        </div>
      </header>

      <main className={`canvas ${view === "history" ? "canvas-narrow" : ""}`}>
        {!inTauri && view === "tasks" && !browserNoteHidden && (
          <div className="notice notice-inline">
            <span>
              <strong>You are using Relay in a browser.</strong> You can set up your team here. A browser cannot open your folders, so to run a task, start the desktop app with <code>pnpm desktop</code>.
            </span>
            <button type="button" className="link-btn" onClick={() => setBrowserNoteHidden(true)}>Hide</button>
          </div>
        )}

        {error && <div className="notice notice-err" role="alert">{error}</div>}

        {/* ==================== 1. TASKS (PROJECT-SCOPED WORKFLOW) ==================== */}
        {view === "tasks" && (
          <>
            <div className="project-bar" style={{ flexWrap: "wrap", gap: 8 }}>
              <div className="project-bar-left" style={{ flexWrap: "wrap", gap: 6, flex: "1 1 520px" }}>
                <button
                  type="button"
                  className={activeProject ? "btn" : "btn btn-primary"}
                  onClick={() => {
                    setNewProjectError(null);
                    setNewProjectModal((s) => !s);
                  }}
                  disabled={!inTauri}
                >
                  New project
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void handleOpenProjectPicker()}
                  disabled={!inTauri || pickerBusy !== null}
                  title={pickerBusy ? "Native folder dialog is already open (may be behind Relay)" : "Browse for an existing project folder"}
                >
                  {pickerBusy === "open" ? "Browsing…" : "Open folder"}
                </button>
                {recentProjects.length > 0 && (
                  <select
                    className="select"
                    style={{ width: "auto", fontSize: 12.5, padding: "6px 10px" }}
                    value={activeProject?.rootPath ?? ""}
                    onChange={(e) => {
                      if (e.target.value) void openProjectPath(e.target.value);
                    }}
                  >
                    <option value="">Recent projects…</option>
                    {recentProjects.map((p) => (
                      <option key={p.rootPath} value={p.rootPath}>{p.name}</option>
                    ))}
                  </select>
                )}
                <details className="path-entry">
                  <summary>Type a path</summary>
                  <div>
                <input
                  className="input"
                  style={{ flex: "1 1 260px", minWidth: 200, padding: "6px 10px", fontSize: 12.5 }}
                  aria-label="Open project absolute path"
                  value={openProjectInput}
                  onChange={(e) => {
                    setOpenProjectInput(e.target.value);
                    if (openProjectError) setOpenProjectError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !openProjectBusy) {
                      void openProjectPath(openProjectInput);
                    }
                  }}
                  placeholder="C:\path\to\project"
                  disabled={!inTauri}
                />
                <button
                  type="button"
                  className="btn"
                  onClick={() => void openProjectPath(openProjectInput)}
                  disabled={!inTauri || openProjectBusy}
                >
                  {openProjectBusy ? "Opening…" : "Open"}
                </button>
                  </div>
                </details>
              </div>

              <div className="project-bar-left">
                {activeProject ? (
                  <>
                    <span className="project-path" title={activeProject.rootPath}>
                      {activeProject.rootPath}
                    </span>
                    <button type="button" className="btn btn-ghost" onClick={() => setShowFileTree((s) => !s)}>
                      {showFileTree ? "Hide files" : `Files (${projectScan?.fileCount ?? 0})`}
                    </button>
                    <button type="button" className="btn btn-ghost" onClick={() => { setShowMemoryPanel((s) => !s); void refreshProjectMemory(); }}>
                      {showMemoryPanel ? "Hide memory" : `Memory (${projectMemory.length})`}
                    </button>
                  </>
                ) : (
                  <span className="hint">No folder open</span>
                )}
              </div>

              {pickerBusy && (
                <div className="hint" style={{ width: "100%", fontSize: 12 }}>
                  Native folder dialog is open ({pickerBusy === "open" ? "Open project" : "Choose parent"}) — it may appear behind Relay on Windows. You can still type an absolute path directly and click <strong>Open</strong> or <strong>Create project</strong>.
                </div>
              )}
              {openProjectError && (
                <div role="alert" style={{ width: "100%", fontSize: 12, color: "var(--danger, #b91c1c)" }}>
                  {openProjectError}
                </div>
              )}
            </div>

            {newProjectModal && (
              <div className="mcp-card">
                <div className="diff-head">
                  <strong>Create new project folder</strong>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => {
                      setNewProjectError(null);
                      setNewProjectModal(false);
                    }}
                  >
                    Cancel
                  </button>
                </div>
                <div style={{ display: "flex", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
                  <input
                    className="input"
                    style={{ flex: "1 1 300px" }}
                    aria-label="New project parent absolute path"
                    value={newProjectParentPath}
                    onChange={(e) => {
                      setNewProjectParentPath(e.target.value);
                      if (newProjectError) setNewProjectError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !createProjectBusy) {
                        void handleCreateProject();
                      }
                    }}
                    placeholder="Parent folder absolute path (e.g. C:\Projects)"
                    disabled={!inTauri}
                  />
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handleBrowseNewProjectParent()}
                    disabled={!inTauri || pickerBusy !== null}
                    title={pickerBusy ? "Native folder dialog is already open (may be behind Relay)" : "Browse for parent folder"}
                  >
                    {pickerBusy === "parent" ? "Browsing…" : "Browse parent…"}
                  </button>
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <input
                    className="input"
                    style={{ flex: "1 1 220px" }}
                    aria-label="New project folder name"
                    value={newProjectName}
                    onChange={(e) => {
                      setNewProjectName(e.target.value);
                      if (newProjectError) setNewProjectError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !createProjectBusy) {
                        void handleCreateProject();
                      }
                    }}
                    placeholder="Project folder name"
                    disabled={!inTauri}
                  />
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void handleCreateProject()}
                    disabled={!inTauri || createProjectBusy}
                  >
                    {createProjectBusy ? "Creating…" : "Create project"}
                  </button>
                </div>
                {newProjectError && (
                  <div role="alert" style={{ marginTop: 8, fontSize: 12, color: "var(--danger, #b91c1c)" }}>
                    {newProjectError}
                  </div>
                )}
                <label className="hint" style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 8, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={initGitOnCreate}
                    onChange={(e) => setInitGitOnCreate(e.target.checked)}
                  />
                  Initialize Git with empty baseline commit (enables isolated worktrees &amp; parallel runs; leaves unchecked for plain sequential folder mode)
                </label>
              </div>
            )}

            {activeProject && gitInfo && (
              <div className="project-bar" style={{ fontSize: 12.5, flexWrap: "wrap", gap: 6 }}>
                <div className="project-bar-left">
                  <span className={`badge ${gitInfo.isGitRepo && !gitInfo.isUnbornHead ? "badge-ok" : "badge-warn"}`}>
                    {gitInfo.isGitRepo
                      ? gitInfo.isUnbornHead
                        ? `Git · ${gitInfo.branch ?? "HEAD"} (unborn HEAD — no commits)`
                        : `Git · ${gitInfo.branch ?? "HEAD"} (${gitInfo.headSha?.slice(0, 7)})`
                      : "Plain folder (no Git — sequential mode)"}
                  </span>
                  {gitInfo.isDirty && (
                    <span className="badge badge-warn">{gitInfo.dirtyFiles.length} dirty user file(s) preserved</span>
                  )}
                  {activeWorktree && (
                    <span className="badge badge-ok" title={activeWorktree.worktreePath}>
                      Worktree: {activeWorktree.branchName}
                    </span>
                  )}
                </div>
                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                  {availableRunners.length > 0 && (() => {
                    const scriptRunner = availableRunners.find((r) => r.id === "node-script");
                    const detectedScripts = scriptRunner?.detectedTestFiles ?? [];
                    const activeLabel =
                      selectedRunnerId === "node-script"
                        ? selectedScriptPath
                          ? `Runs: node ${selectedScriptPath}`
                          : "No approved script selected"
                        : selectedRunnerId === "vitest"
                          ? "Runs: local vitest run"
                          : `Runs: node --test (${detectedScripts.length} file${detectedScripts.length === 1 ? "" : "s"})`;
                    return (
                      <>
                        <select
                          className="select"
                          style={{ width: "auto", fontSize: 12, padding: "4px 8px" }}
                          value={selectedRunnerId}
                          onChange={(e) => {
                            const nextId = e.target.value as ApprovedRunnerId;
                            const rec = reconcileRunnerSelection(availableRunners, nextId, selectedScriptPath);
                            setSelectedRunnerId(rec.runnerId);
                            setSelectedScriptPath(rec.scriptPath);
                          }}
                          title="Approved fixed-argv test runner (no arbitrary commands)"
                        >
                          {availableRunners.map((r) => (
                            <option key={r.id} value={r.id} disabled={!r.available} title={r.reason}>
                              {r.label}{!r.available ? " (unavailable)" : ""}
                            </option>
                          ))}
                        </select>
                        {selectedRunnerId === "node-script" && detectedScripts.length > 0 && (
                          <select
                            className="select"
                            style={{ width: "auto", fontSize: 12, padding: "4px 8px", maxWidth: 220 }}
                            value={selectedScriptPath}
                            onChange={(e) => setSelectedScriptPath(e.target.value)}
                            title="Choose an approved *.test.{js,mjs,cjs} script detected in this workspace"
                          >
                            {detectedScripts.map((rel) => (
                              <option key={rel} value={rel}>
                                {rel}
                              </option>
                            ))}
                          </select>
                        )}
                        <span className="hint" style={{ fontSize: 11.5 }} title={activeLabel}>
                          {activeLabel}
                        </span>
                      </>
                    );
                  })()}
                  {!gitInfo.isGitRepo && (projectScan?.fileCount ?? 0) === 0 && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void handleInitGitForProject()}
                      disabled={gitInitBusy}
                      title="Initialize Git with an empty baseline commit so isolated worktrees can run"
                    >
                      {gitInitBusy ? "Initializing..." : "Initialize Git"}
                    </button>
                  )}
                  {gitInfo.isGitRepo && !gitInfo.isUnbornHead && !activeWorktree && (
                    <button type="button" className="btn" onClick={() => void handleCreateWorktree()}>
                      Isolate in worktree
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handleLaunchPty()}
                    title="Launch an interactive ConPTY employee terminal scoped to this worktree"
                  >
                    Launch terminal
                  </button>
                </div>
              </div>
            )}

            <div className={`workspace-grid ${railOpen ? "" : "workspace-solo"}`}>
              <div className="workspace-main">
                {ptySessions.length > 0 && (
              <div className="section" style={{ marginBottom: 10 }}>
                <div className="diff-head" style={{ marginBottom: 4 }}>
                  <strong style={{ fontSize: 13 }}>Employee terminals ({ptySessions.filter((s) => s.isLive).length} live)</strong>
                  <span className="hint">Independent ConPTY sessions · attach/detach across views</span>
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {ptySessions.map((s) => (
                    <button
                      key={s.sessionId}
                      type="button"
                      className={`ide-pill ${attachedPtyId === s.sessionId ? "ide-pill-active" : ""}`}
                      onClick={() => setAttachedPtyId(s.sessionId)}
                    >
                      <span className={`dot ${s.controlMode === "human_takeover" ? "dot-amber" : s.isLive ? "dot-green" : ""}`} />
                      <span>{s.provider}/{s.modelId}</span>
                      <span style={{ fontSize: 11, opacity: 0.7 }}>{s.isLive ? (s.attached ? "attached" : "detached") : s.status}</span>
                    </button>
                  ))}
                </div>
                {(() => {
                  const selected = ptySessions.find((s) => s.sessionId === attachedPtyId);
                  if (!selected) return null;
                  return (
                    <TerminalPanel
                      session={selected}
                      onTakeover={handlePtyTakeover}
                      onResume={handlePtyResume}
                      onDetach={handlePtyDetach}
                      onStop={handlePtyStop}
                      onCheckTests={handlePtyRunTests}
                    />
                  );
                })()}
              </div>
            )}

            <div className="page-intro">
              <h1>What should your team build?</h1>
              <p>
                {activeProject
                  ? "Describe it below. You approve the plan first, and the finished work before it reaches your project."
                  : "Create a project or open a folder above, then describe what you want."}
              </p>
            </div>

            <div className="composer">
              <textarea
                className="composer-input"
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
                disabled={Boolean(activeRunId)}
                placeholder={activeProject ? "Describe files to build or fix in this project..." : "Describe a task or coding fix..."}
              />
              <div className="composer-footer">
                <div className="composer-left">
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => setGoal(activeProject ? EXAMPLE_WORKSPACE_TASK : EXAMPLE_INLINE_TASK)}
                    disabled={Boolean(activeRunId)}
                  >
                    Try example
                  </button>
                  {assistedBuilderLabel && (
                    <span className="badge badge-warn">Builder: {assistedBuilderLabel} (MCP)</span>
                  )}
                  {simulateFailRole !== "none" && (
                    <span className="badge badge-warn">Outage test: {prettyRole(simulateFailRole)}</span>
                  )}
                  {simulateCrash && (
                    <span className="badge badge-warn">Simulated crash checkpoint</span>
                  )}
                  {(["manager", "builder", "reviewer"] as const).some(
                    (r) => teamConfig[r].primary.provider === "codex" || teamConfig[r].primary.provider === "claude-code",
                  ) && (
                    <span className="badge badge-warn">
                      {authorizedCliProviders.codex || authorizedCliProviders["claude-code"]
                        ? "CLI spend opt-in active for this run"
                        : "CLI fail-closed (enable per-provider opt-in in Team)"}
                    </span>
                  )}
                </div>

                {activeRunId ? (
                  <button type="button" className="btn btn-danger" onClick={() => void handleCancel()}>
                    Stop
                  </button>
                ) : (
                  <div style={{ display: "flex", gap: 6 }}>
                    {activeProject && gitInfo?.isGitRepo && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => void handleBuildWithTeam()}
                        disabled={!inTauri || !goal.trim() || teamRunBusy}
                        title="The Brain plans the work, you approve the plan, and AI employees build it in separate copies of your project"
                      >
                        {teamRunBusy ? "Starting…" : "Plan and build with the team"}
                      </button>
                    )}
                    <button type="button" className={activeProject && gitInfo?.isGitRepo ? "btn" : "btn btn-primary"} onClick={() => void handleRun()} disabled={!inTauri || !goal.trim()}>
                      {activeProject && gitInfo?.isGitRepo ? "Quick single change" : "Run"}
                    </button>
                  </div>
                )}
              </div>
            </div>

            {inTauri && activeProject && gitInfo?.isGitRepo && (
              <ProjectRunPanel
                call={workerCall}
                projectRoot={activeProject.rootPath}
                runId={teamRunId}
                onSelect={setTeamRunId}
                onMerged={() => {
                  void refreshHistory(activeProject.rootPath);
                }}
              />
            )}

            {!teamRunId && (activeRunId || runResult) && <div className="steps-strip" aria-label="Pipeline status">
              {([
                ["manager", "Brain", shortProviderName(teamConfig.manager.primary.provider)],
                ["builder", "Builder", assistedBuilderLabel ? "IDE MCP" : shortProviderName(teamConfig.builder.primary.provider)],
                ["reviewer", "Reviewer", shortProviderName(teamConfig.reviewer.primary.provider)],
                ["tester", "Supervisor", "Host checks"],
              ] as Array<[TeamRoleId, string, string]>).map(([role, label, sub]) => {
                const st = roleStatus(role);
                return (
                  <div key={role} className={`step-card ${st === "active" ? "step-card-active" : st === "done" ? "step-card-done" : st === "warn" ? "step-card-warn" : st === "err" ? "step-card-err" : ""}`}>
                    <div className="step-card-top">
                      <span>{label}</span>
                      <span className={`dot ${st === "active" ? "dot-blue" : st === "done" ? "dot-green" : st === "warn" ? "dot-amber" : st === "err" ? "dot-red" : ""}`} />
                    </div>
                    <span className="step-card-sub">{sub}</span>
                  </div>
                );
              })}
            </div>}

            {activeProject && showMemoryPanel && (
              <div className="mcp-card" style={{ marginBottom: 12 }}>
                <div className="diff-head">
                  <strong>Shared project memory ({projectMemory.length} approved)</strong>
                  <span className="hint">Data only with provenance · scoped to this project</span>
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
                  <select className="select" style={{ width: 130 }} value={newMemoryKind} onChange={(e) => setNewMemoryKind(e.target.value as "convention" | "decision" | "constraint")}>
                    <option value="convention">Convention</option>
                    <option value="decision">Decision</option>
                    <option value="constraint">Constraint</option>
                  </select>
                  <input className="input" style={{ width: 150 }} value={newMemoryTopic} onChange={(e) => setNewMemoryTopic(e.target.value)} placeholder="Topic (e.g. exports)" />
                  <input className="input" style={{ flex: 1, minWidth: 180 }} value={newMemoryText} onChange={(e) => setNewMemoryText(e.target.value)} placeholder="Approved rule or decision (no secrets)" />
                  <button type="button" className="btn btn-primary" onClick={() => void handleSaveProjectMemory()} disabled={!newMemoryText.trim()}>Remember</button>
                </div>
                {projectMemory.length === 0 ? (
                  <div className="hint" style={{ marginTop: 6 }}>No approved entries saved for this project yet.</div>
                ) : (
                  <div className="card-list" style={{ marginTop: 8 }}>
                    {projectMemory.map((m) => (
                      <div key={m.id} className="kv-row" style={{ padding: "8px 0", alignItems: "flex-start" }}>
                        <div style={{ flex: 1, paddingRight: 10 }}>
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                            <span className="badge">{m.kind}</span>
                            <span className="kv-key">{m.topicKey}</span>
                            <span className="hint">{m.provenance}{m.sourceRunId ? ` · ${m.sourceRunId}` : ""}</span>
                          </div>
                          {editingMemoryId === m.id ? (
                            <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                              <input className="input" style={{ flex: 1 }} value={editingMemoryText} onChange={(e) => setEditingMemoryText(e.target.value)} />
                              <button type="button" className="btn btn-primary" onClick={() => void handleCorrectProjectMemory(m.id)}>Save</button>
                              <button type="button" className="btn btn-ghost" onClick={() => setEditingMemoryId(null)}>Cancel</button>
                            </div>
                          ) : (
                            <div className="role-desc" style={{ marginTop: 4 }}>{m.content}</div>
                          )}
                        </div>
                        {editingMemoryId !== m.id && (
                          <div style={{ display: "flex", gap: 6 }}>
                            <button type="button" className="btn btn-ghost" onClick={() => { setEditingMemoryId(m.id); setEditingMemoryText(m.content); }}>Correct</button>
                            <button type="button" className="btn btn-ghost" onClick={() => void handleForgetProjectMemory(m.id)}>Forget</button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {runResult && (
              <div className={`notice ${runResult.status === "completed" ? "notice-ok" : runResult.status === "awaiting_patch_approval" || runResult.status === "paused_crash_recovery" || runResult.status === "awaiting_assisted_builder" || runResult.status === "paused_no_eligible_route" ? "notice-warn" : "notice-err"}`}>
                <strong>
                  {runResult.status === "completed"
                    ? "Done & verified"
                    : runResult.status === "awaiting_patch_approval"
                      ? "Review diff before writing"
                      : runResult.status === "paused_crash_recovery"
                        ? "[SIMULATED] Crash recovery checkpoint"
                        : runResult.status === "paused_no_eligible_route"
                          ? "Paused — no eligible route"
                          : runResult.status === "awaiting_assisted_builder"
                            ? "Waiting for IDE Builder"
                            : "Needs attention"}
                </strong>{" "}
                · {runResult.summary} ({formatDuration(runResult.durationMs)})
              </div>
            )}

            {/* Plan, Employee Assignment & Memory Provenance */}
            {runResult && (runResult.subtaskResults?.length || runResult.memoryUsed?.length) ? (
              <div className="mcp-card" style={{ marginTop: 10 }}>
                <div className="diff-head">
                  <strong>
                    Plan &amp; employee assignment ({runResult.planSource === "brain" ? "Brain DAG" : "Host fallback"})
                  </strong>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {runResult.sameModelRoles && <span className="badge badge-warn">Same model across roles</span>}
                    {runResult.memoryUsed && runResult.memoryUsed.length > 0 && (
                      <span className="badge badge-ok">{runResult.memoryUsed.length} memory item(s) used</span>
                    )}
                    {runResult.memoryExcludedConflicts && runResult.memoryExcludedConflicts.length > 0 && (
                      <span className="badge badge-warn">{runResult.memoryExcludedConflicts.length} conflict(s) held back</span>
                    )}
                  </div>
                </div>
                {runResult.planValidationError && (
                  <div className="hint" style={{ marginTop: 4 }}>Plan validation fallback: {runResult.planValidationError}</div>
                )}
                {runResult.subtaskResults && runResult.subtaskResults.length > 0 && (
                  <div className="card-list" style={{ marginTop: 6 }}>
                    {runResult.subtaskResults.map((st) => (
                      <div key={st.id} className="kv-row" style={{ padding: "7px 0" }}>
                        <div style={{ paddingRight: 10 }}>
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                            <span className="kv-key">{st.role} · {st.id}</span>
                            {st.dependsOn.length > 0 && <span className="hint">after {st.dependsOn.join(", ")}</span>}
                            {st.pinned && <span className="badge badge-warn">pinned</span>}
                            {st.fallbackUsed && <span className="badge badge-warn">fallback</span>}
                          </div>
                          <div className="role-desc">{st.assignmentReason}</div>
                        </div>
                        <div style={{ textAlign: "right" }}>
                          <div className="mono" style={{ fontSize: 12 }}>
                            {st.assignedProvider ? `${st.assignedProvider}/${st.assignedModelId}` : "none"}
                          </div>
                          <span className={`badge ${st.status === "completed" ? "badge-ok" : st.status === "paused_no_eligible_route" || st.status === "skipped" ? "badge-warn" : "badge-err"}`}>
                            {st.status.replace(/_/g, " ")}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {runResult.memoryUsed && runResult.memoryUsed.length > 0 && (
                  <div className="hint" style={{ marginTop: 6 }}>
                    Memory used:{" "}
                    {runResult.memoryUsed.map((m) => `[${m.topicKey} · ${m.provenance}]`).join(", ")}
                  </div>
                )}
              </div>
            ) : null}

            {/* Diff Preview & Approval Gate */}
            {runResult?.patchPreview && (
              <div className="diff-card">
                <div className="diff-head">
                  <div>
                    <strong>Proposed changes ({runResult.patchPreview.files.length} file(s))</strong>{" "}
                    <span className="badge badge-ok">+{runResult.patchPreview.totalAdded}</span>{" "}
                    <span className="badge badge-err">-{runResult.patchPreview.totalRemoved}</span>{" "}
                    {runResult.patchPreview.staleCount > 0 && (
                      <span className="badge badge-err">Stale file detected</span>
                    )}
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    {lastRollback && (
                      <button type="button" className="btn" onClick={() => void handleRollback()}>
                        Rollback patch
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void handleShareDiffForReview()}
                      disabled={!activeProject || runResult.patchPreview.staleCount > 0}
                      title="Share only this bounded redacted diff snapshot for Claude Desktop MCP review"
                    >
                      Share with Claude
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void handleApproveAndApply()}
                      disabled={
                        repairBusy ||
                        !activeProject ||
                        runResult.patchPreview.staleCount > 0 ||
                        runResult.patchPreview.patchId === settledPatchId
                      }
                    >
                      {repairBusy
                        ? "Applying & testing..."
                        : runResult.patchPreview.patchId === settledPatchId
                          ? "Already submitted"
                          : "Approve & Apply + Run Tests"}
                    </button>
                  </div>
                </div>
                {latestReview ? (
                  <div
                    className={`notice ${latestReview.status === "approved" ? "notice-ok" : "notice-warn"}`}
                    style={{ marginTop: 8 }}
                  >
                    <strong>
                      {latestReview.status === "approved" ? "Reviewer approved" : "Reviewer requested changes"}
                    </strong>{" "}
                    ({latestReview.provider}/{latestReview.modelId}; a review is not a test run)
                    <div style={{ marginTop: 4, whiteSpace: "pre-wrap" }}>{latestReview.content.slice(0, 1200)}</div>
                  </div>
                ) : (
                  <div className="hint" style={{ marginTop: 8 }}>No reviewer checked this change.</div>
                )}

                {runResult.patchPreview.files.map((f) => (
                  <pre key={f.relPath} className="diff-pre">
                    {f.diffText.split("\n").map((line, idx) => (
                      <span
                        key={idx}
                        className={line.startsWith("+") && !line.startsWith("+++") ? "diff-add" : line.startsWith("-") && !line.startsWith("---") ? "diff-del" : "diff-ctx"}
                      >
                        {line}
                      </span>
                    ))}
                  </pre>
                ))}
              </div>
            )}



            {rollbackNotice && <div className="notice notice-warn">{rollbackNotice}</div>}

            {/* Real Test Execution & Repair Summary */}
            {repairResult && (
                <div
                  className={`notice ${repairResult.status === "passed"
                      ? "notice-ok"
                      : repairResult.status === "interrupted_recoverable"
                        ? "notice-warn"
                        : "notice-err"
                    }`}
                >
                  <div className="diff-head">
                    <div>
                      <strong>
                        {repairResult.status === "passed"
                          ? "Real tests passed"
                          : repairResult.status === "interrupted_recoverable"
                            ? "Interrupted — recoverable checkpoint saved"
                            : `Apply/test status: ${repairResult.status}`}
                      </strong>{" "}
                      · {repairResult.summary}
                      {activeWorktree && " (main branch untouched)"}
                    </div>
                    {activeWorktree && repairResult.status === "interrupted_recoverable" && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => void handleRecoverInterrupted()}
                        disabled={repairBusy}
                      >
                        {repairBusy ? "Recovering..." : "Recover with replacement"}
                      </button>
                    )}
                    {activeWorktree && repairResult.status === "passed" && repairResult.appliedFiles.length > 0 && (
                      <button type="button" className="btn btn-primary" onClick={() => void handleMergeWorktreeToMain()}>
                        Approve merge to main
                      </button>
                    )}
                  </div>
                  {repairResult.repairNotes.length > 0 && (
                    <ul className="hint" style={{ margin: "8px 0 0", paddingLeft: 18 }}>
                      {repairResult.repairNotes.map((note, i) => (
                        <li key={i}>{note}</li>
                      ))}
                    </ul>
                  )}
                  {repairResult.testResults.map((t, i) => (
                    <pre key={i} className="mono-block" style={{ marginTop: 8 }}>
                      {`${t.commandLabel} — exit ${t.exitCode ?? "timeout"} (${t.durationMs}ms)\n${(t.stdout || t.stderr || "").slice(0, 700)}`}
                    </pre>
                  ))}
                </div>
            )}

                {liveVerification && (
                  <div className="checks-card">
                    <table className="cases">
                      <thead>
                        <tr><th>Check</th><th>Expected</th><th>Got</th><th>Status</th></tr>
                      </thead>
                      <tbody>
                        {liveVerification.cases.map((c) => (
                          <tr key={c.id}>
                            <td className="mono">{c.label}</td>
                            <td className="mono">{String(c.expected)}</td>
                            <td className="mono">{c.actual === null ? "err" : String(c.actual)}</td>
                            <td><span className={`badge ${c.passed ? "badge-ok" : "badge-err"}`}>{c.passed ? "Pass" : "Fail"}</span></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {liveMessages.length > 0 && (
                  <div className="feed" aria-live="polite">
                    {liveMessages.map((msg) => (
                      <div key={msg.id} className="feed-item">
                        <div className="feed-rail">
                          <span className="feed-role">{prettyRole(msg.role)}</span>
                          <span className="feed-meta">{shortProviderName(msg.provider)}</span>
                          <span className="feed-meta">{formatDuration(msg.durationMs)}</span>
                          <span className={`badge ${msg.status === "approved" || msg.status === "completed" ? "badge-ok" : msg.status === "failover" || msg.status === "changes_requested" ? "badge-warn" : "badge-err"}`}>
                            {msg.simulated ? "SIM " : ""}
                            {msg.status === "failover" ? "Switched" : msg.status === "changes_requested" ? "Revise" : msg.status === "approved" ? "Approved" : msg.status === "completed" ? "Done" : msg.status}
                          </span>
                        </div>
                        <pre className={`feed-text ${msg.status === "failover" ? "feed-text-muted" : ""}`}>
                          {msg.content}
                        </pre>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {!railOpen && (
                <p className="hint">
                  Want Claude Desktop or your editor to help? <button type="button" className="link-btn" onClick={() => setShowApps(true)}>Show how</button>
                </p>
              )}
              {railOpen && <aside className="workspace-rail" aria-label="Workspace context">
                {activeProject && <div className="rail-card">
                  <div className="rail-title">
                    <span>This project</span>
                    <span className="badge badge-ok">Open</span>
                  </div>
                  <div className="rail-stat-grid">
                    <div className="rail-stat">
                      <span className="rail-stat-val">{projectScan?.fileCount ?? 0}</span>
                      <span className="rail-stat-lbl">Files Relay can read</span>
                    </div>
                    <div className="rail-stat">
                      <span className="rail-stat-val">{projectScan?.excludedSecretsCount ?? 0}</span>
                      <span className="rail-stat-lbl">Secret files kept private</span>
                    </div>
                    <div className="rail-stat">
                      <span className="rail-stat-val">{projectMemory.length}</span>
                      <span className="rail-stat-lbl">Notes remembered</span>
                    </div>
                    <div className="rail-stat">
                      <span className="rail-stat-val">
                        {reviewShares.filter((s) => s.status === "pending").length + ideShares.filter((s) => s.status === "pending").length}
                      </span>
                      <span className="rail-stat-lbl">Waiting for another app</span>
                    </div>
                  </div>
                  <div className="hint" style={{ fontSize: 12 }}>
                    Nothing changes in this folder until you approve it.
                  </div>
                </div>}

                {activeProject && projectScan && showFileTree && (
                  <div className="file-tree">
                    <div className="file-tree-row" style={{ fontWeight: 650, color: "var(--text)" }}>
                      <span>{projectScan.fileCount} file(s) · {projectScan.excludedSecretsCount} secret(s) excluded</span>
                      <span>{projectScan.totalBytes} B</span>
                    </div>
                    {projectScan.files.length === 0 ? (
                      <div className="hint">Empty folder — describe what to build and Relay will propose new files for your approval.</div>
                    ) : (
                      projectScan.files.map((f) => (
                        <div key={f.relPath} className="file-tree-row">
                          <span>{f.relPath}</span>
                          <span>{f.size} B</span>
                        </div>
                      ))
                    )}
                  </div>
                )}

                {managedSessions.length > 0 && (
                  <div className="rail-card">
                    <div className="rail-title">
                      <span>Managed sessions</span>
                      <span className="badge">{managedSessions.length}</span>
                    </div>
                    <div>
                      {managedSessions.slice(0, 4).map((s) => {
                        const sid = String(s.id);
                        return (
                          <div key={sid} className="kv-row" style={{ flexDirection: "column", alignItems: "flex-start", gap: 6 }}>
                            <div style={{ display: "flex", justifyContent: "space-between", width: "100%", alignItems: "center" }}>
                              <span className="kv-key">{String(s.role)} · {String(s.provider)}</span>
                              <span className="badge">{String(s.status)}</span>
                            </div>
                            <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                              <button type="button" className="btn btn-ghost" onClick={() => void handleSessionAction("pause", sid)}>Pause</button>
                              <button type="button" className="btn btn-ghost" onClick={() => void handleSessionAction("takeover", sid)}>Takeover</button>
                              <button type="button" className="btn btn-ghost" onClick={() => void handleSessionAction("resume", sid)}>Resume</button>
                              <button type="button" className="btn btn-ghost" onClick={() => void handleSessionAction("stop", sid)}>Stop</button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* External MCP Review Shares & Findings (Claude Desktop Free — least privilege) */}
                <div className="mcp-card">
                  <div className="diff-head" style={{ gap: 6 }}>
                    <div>
                      <strong style={{ fontSize: 13 }}>Second opinion from Claude Desktop</strong>
                      <div className="hint" style={{ fontSize: 11.5 }}>
                        {reviewShares.filter((s) => s.status === "pending").length} waiting, {reviewFindings.length} received. Sharing opens Claude Desktop with the message ready: press Send there, then Refresh here. It only comments and cannot edit files.
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 4 }}>
                      <button type="button" className="btn btn-ghost" onClick={() => void refreshReviews()}>
                        Refresh
                      </button>
                    </div>
                  </div>
                  <button type="button" className="btn" disabled={!inTauri} onClick={() => void handleCreateSyntheticReviewShare()}>
                    Try with an example
                  </button>
                  <ConnectHelp kind="claude" copied={copiedKey === "help-claude"} onCopy={(text) => handleCopy("help-claude", text)} onOpenTeam={() => setView("team")} />
                  {reviewShares.filter((s) => s.status !== "revoked").slice(0, 4).map((sh) => (
                    <div key={sh.id} className="kv-row" style={{ padding: "6px 0" }}>
                      <div style={{ minWidth: 0 }}>
                        <div className="kv-key" style={{ fontSize: 12 }}>{sh.title}</div>
                        <div className="mono hint" style={{ fontSize: 10.5 }}>{sh.id} · {sh.revisionHash.slice(0, 8)}</div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        <span className={`badge ${sh.status === "reviewed" ? "badge-ok" : sh.status === "pending" ? "badge-warn" : "badge-err"}`}>
                          {sh.status}
                        </span>
                        {sh.status === "pending" && (
                          <button type="button" className="btn btn-ghost" onClick={() => void handleRevokeReviewShare(sh.id, sh.projectRoot)}>
                            Revoke
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                  {reviewFindings.slice(0, 3).map((rf) => (
                    <div key={rf.id} className="notice notice-warn" style={{ fontSize: 12 }}>
                      <div style={{ display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center", marginBottom: 4 }}>
                        <span className="badge">
                          {rf.isClaudeClient
                            ? `Reported: ${rf.reviewerClient}`
                            : `Generic MCP: ${rf.reviewerClient}`}
                        </span>
                        <span className="badge badge-warn">REVIEW ONLY</span>
                      </div>
                      <strong>{rf.verdict.replace(/_/g, " ")}</strong> — {rf.summary}
                    </div>
                  ))}
                </div>

                {/* IDE-Initiated Scoped MCP Tasks (Antigravity IDE without agy acp) */}
                <div className="mcp-card">
                  <div className="diff-head" style={{ gap: 6 }}>
                    <div>
                      <strong style={{ fontSize: 13 }}>Work done in your editor</strong>
                      <div className="hint" style={{ fontSize: 11.5 }}>
                        {ideShares.filter((s) => s.status === "pending").length} waiting, {ideProposals.length} received. Share your goal, let the agent in your editor write the code, then approve it here.
                      </div>
                    </div>
                    <button type="button" className="btn btn-ghost" onClick={() => void refreshIdeMcp()}>
                      Refresh
                    </button>
                  </div>
                  <div className="hint" style={{ fontSize: 11.5 }}>
                    {acpStatus?.status === "available"
                      ? "Relay can start Antigravity in the background. Your goal and this project's code go to Google, and nothing changes until you approve it."
                      : "Start the work from inside your editor. Relay cannot start it for you."}
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {acpStatus?.status === "available" && (
                      <button type="button" className="btn btn-primary" onClick={() => void handleShareIdeTask(false, true)} disabled={!activeProject || !goal.trim() || ideWorking}>
                        {ideWorking ? "Antigravity is working…" : "Send to Antigravity"}
                      </button>
                    )}
                    <button type="button" className="btn" onClick={() => void handleShareIdeTask(false)} disabled={!activeProject || !goal.trim()}>
                      Share goal
                    </button>
                    <button type="button" className="btn" disabled={!inTauri} onClick={() => void handleShareIdeTask(true)}>
                      Try with an example
                    </button>
                  </div>
                  {(!activeProject || !goal.trim()) && <div className="hint" style={{ fontSize: 11.5 }}>Open a project and type a goal in the big box first.</div>}
                  <ConnectHelp kind="editor" copied={copiedKey === "help-editor"} onCopy={(text) => handleCopy("help-editor", text)} onOpenTeam={() => setView("team")} />
                  {ideShares.filter((s) => s.status !== "revoked").slice(0, 3).map((s) => (
                    <div key={s.id} className="kv-row" style={{ padding: "5px 0" }}>
                      <div style={{ minWidth: 0 }}>
                        <div className="kv-key" style={{ fontSize: 12 }}>{s.title}</div>
                        <div className="mono hint" style={{ fontSize: 10.5 }}>{s.id} · {s.revisionHash.slice(0, 8)}</div>
                        {ideRuns[s.id] && <div role="status" style={{ fontSize: 12 }}>{ideRuns[s.id]!.detail}</div>}
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        {ideRuns[s.id]?.state === "running" && (
                          <button type="button" className="btn btn-ghost" onClick={() => void workerCall("acp.cancel", { runId: s.workflowId }).then(() => refreshIdeMcp())}>Stop</button>
                        )}
                        <span className={`badge ${s.status === "pending" ? "badge-warn" : s.status === "proposal_received" ? "badge-ok" : "badge-err"}`}>{s.status}</span>
                        {s.status === "pending" && (
                          <button type="button" className="btn btn-ghost" onClick={() => void workerCall("ide.share.revoke", { shareId: s.id, projectRoot: s.projectRoot }).then(() => refreshIdeMcp()).catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))}>
                            Revoke
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                  {ideProposals.slice(0, 3).map((p) => (
                    <div key={p.id} className="kv-row" style={{ flexDirection: "column", alignItems: "flex-start", gap: 6 }}>
                      <div style={{ fontSize: 12 }}>
                        <span className="badge badge-warn">awaiting approval</span>{" "}
                        <strong>{p.clientName}</strong> · {p.proposedFiles.length} file(s) — {p.summary}
                      </div>
                      <button type="button" className="btn btn-primary" onClick={() => void handleLoadIdeProposal(p)} disabled={!activeProject}>
                        Preview diff
                      </button>
                    </div>
                  ))}
                </div>
              </aside>}
            </div>
              </>
            )}

            {/* ==================== 2. TEAM (IDE, ROLES & CLAUDE DESKTOP MCP) ==================== */}
            {view === "team" && (
              <>
                <div className="page-intro">
                  <h1>Your team</h1>
                  <p>
                    Choose who plans, who builds and who reviews. Everything works with the local model alone.
                  </p>
                </div>

                {connected
                  ? <EmployeesPanel key={teamVersion} call={workerCall} inTauri={inTauri} onAddEndpoint={() => setSettingsOpen(true)} />
                  : <div className="notice notice-inline"><span>{scan.note ? `Relay's helper did not answer. ${scan.note}` : "Connecting to Relay's helper…"}</span>{scan.note && <button type="button" className="btn" onClick={() => void refreshEnvironment()}>Try again</button>}</div>}

                <div className="section">
                  <div className="section-head">
                    <h2 className="section-title">Editors on this computer</h2>
                    <button type="button" className="btn" onClick={() => void rescanTools()} disabled={scan.busy}>
                      {scan.busy ? "Scanning…" : "Rescan"}
                    </button>
                  </div>
                  <div className="ide-strip">
                    {ideProfiles.map((ide) => (
                      <button
                        key={ide.ideId}
                        type="button"
                        className={`ide-pill ${selectedIdeId === ide.ideId ? "ide-pill-active" : ""}`}
                        onClick={() => setSelectedIdeId(ide.ideId)}
                      >
                        <span className={`dot ${ide.running ? "dot-green" : ide.installed ? "dot-amber" : ""}`} />
                        <span>{ide.ideLabel}</span>
                        <span style={{ fontSize: 11.5, opacity: 0.7 }}>
                          {ide.running ? "open" : ide.installed ? "installed" : "not found"}
                        </span>
                      </button>
                    ))}
                  </div>
                  {scan.note && <p className="hint" role="status">{scan.note}</p>}
                  {activeIdeProfile && (
                    <p className="hint">{activeIdeProfile.setupNote}</p>
                  )}
                </div>

                <details className="fold fold-page">
                <summary>Quick changes, Claude Desktop and command-line tools <span>optional</span></summary>

                <div className="section">
                  <h2 className="section-title">Models for quick single changes</h2>
                  <div className="card-list">
                    <div className="roster-row">
                      <div>
                        <div className="role-name">Brain (Planner)</div>
                        <div className="role-desc">Plans the change. Add a 32B model in Settings.</div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <label className="hint" style={{ display: "flex", alignItems: "center", gap: 4, cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={Boolean(teamConfig.manager.pinned)}
                            onChange={(e) => setTeamConfig((prev) => ({ ...prev, manager: { ...prev.manager, pinned: e.target.checked } }))}
                          />
                          Pin
                        </label>
                        <select className="select" value={targetValue(teamConfig.manager.primary)} onChange={(e) => updateRolePrimary("manager", e.target.value)}>
                          {directModelOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </select>
                      </div>
                    </div>

                    <div className="roster-row">
                      <div>
                        <div className="role-name">Builder</div>
                        <div className="role-desc">Writes the code</div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <label className="hint" style={{ display: "flex", alignItems: "center", gap: 4, cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={Boolean(teamConfig.builder.pinned)}
                            onChange={(e) => setTeamConfig((prev) => ({ ...prev, builder: { ...prev.builder, pinned: e.target.checked } }))}
                          />
                          Pin
                        </label>
                        <select
                          className="select"
                          value={assistedBuilderLabel ? builderSelectOptions.find((o) => o.label.startsWith(assistedBuilderLabel))?.value ?? targetValue(teamConfig.builder.primary) : targetValue(teamConfig.builder.primary)}
                          onChange={(e) => updateRolePrimary("builder", e.target.value)}
                        >
                          {builderSelectOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </select>
                      </div>
                    </div>

                    <div className="roster-row">
                      <div>
                        <div className="role-name">Reviewer</div>
                        <div className="role-desc">Reads the result. The tests still run.</div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <label className="hint" style={{ display: "flex", alignItems: "center", gap: 4, cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={Boolean(teamConfig.reviewer.pinned)}
                            onChange={(e) => setTeamConfig((prev) => ({ ...prev, reviewer: { ...prev.reviewer, pinned: e.target.checked } }))}
                          />
                          Pin
                        </label>
                        <select className="select" value={targetValue(teamConfig.reviewer.primary)} onChange={(e) => updateRolePrimary("reviewer", e.target.value)}>
                          {directModelOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </select>
                      </div>
                    </div>

                    <div className="roster-row">
                      <div>
                        <div className="role-name">Runtime Supervisor</div>
                        <div className="role-desc">Timeouts, crashes, checkpoints, quotas &amp; safe failover</div>
                      </div>
                      <span className="hint" style={{ color: "var(--accent)", fontWeight: 600 }}>
                        Deterministic host (always on — survives Brain failure)
                      </span>
                    </div>
                  </div>

                  {activeIdeProfile && (
                    <div className="card-list" style={{ marginTop: 4 }}>
                      {activeIdeProfile.agents.map((a) => (
                        <div key={a.id} className="kv-row" style={{ padding: "10px 0" }}>
                          <div>
                            <div className="kv-key">{a.label}</div>
                            <div className="role-desc">{a.availabilityReason}</div>
                          </div>
                          <span className={`badge ${a.dispatchMode === "direct_automated" ? "badge-ok" : a.dispatchMode === "client_initiated_mcp" ? "badge-warn" : ""}`}>
                            {a.dispatchMode === "direct_automated" ? "Direct" : a.dispatchMode === "client_initiated_mcp" ? "Client MCP" : a.dispatchMode === "assisted_handoff" ? "Assisted" : "Unavailable"}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Claude Desktop & Antigravity IDE MCP — side-by-side grid */}
                <div className="section">
                  <h2 className="section-title">Connections through MCP</h2>
                  <div className="team-grid">
                    <div className="mcp-card">
                    <div className="diff-head">
                      <div>
                        <strong>Claude Desktop · Client-initiated MCP</strong>
                        <div className="role-desc">
                          No Claude Code required. Global config is never modified automatically.
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <span className={`badge ${claudeMcp?.installed ? "badge-ok" : ""}`}>
                          {claudeMcp?.installed ? "Installed" : "Not installed"}
                        </span>
                        <span className={`badge ${claudeMcp?.configured ? "badge-ok" : "badge-warn"}`}>
                          {claudeMcp?.configured ? "Configured" : "Not configured"}
                        </span>
                        <span className={`badge ${claudeMcp?.connected ? "badge-ok" : ""}`}>
                          {claudeMcp?.connected ? "Client-reported Claude (unverified)" : "No Claude client seen"}
                        </span>
                        <span className={`badge ${claudeMcp?.reviewCompleted ? "badge-ok" : ""}`}>
                          {claudeMcp?.reviewCompleted ? `Self-reported Claude review (${claudeMcp.claudeReviewCount}, unverified)` : "No self-reported Claude review yet"}
                        </span>
                        {claudeMcp?.genericMcpConnected && (
                          <span className="badge badge-warn">Generic MCP client seen (unverified)</span>
                        )}
                      </div>
                    </div>

                    {claudeMcp?.lastSeenAt && (
                      <div className="hint">
                        Last observed MCP call: <strong>{claudeMcp.lastToolName ?? "initialize"}</strong> (self-reported, unverified: {claudeMcp.lastClientName ?? "unknown"}) at {formatClock(claudeMcp.lastSeenAt)}.
                        {claudeMcp.genericReviewCount ? ` · ${claudeMcp.genericReviewCount} generic/unverified review(s) recorded separately.` : ""}
                      </div>
                    )}

                    {claudeMcp?.configPreview && (
                      <div className="hint" style={{ fontSize: 12 }}>
                        Install kind: <strong>{claudeMcp.configPreview.installKind.toUpperCase()}</strong> · Config: <span className="mono">{claudeMcp.configPreview.configPath ?? "unknown"}</span>
                      </div>
                    )}

                    {claudeMcp && (
                      <>
                        <ol style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: "var(--text-secondary)" }}>
                          {claudeMcp.setupSteps.map((s, i) => <li key={i}>{s}</li>)}
                        </ol>
                        <pre className="mono-block">{claudeMcp.configSnippetJson}</pre>
                        <div>
                          <button
                            type="button"
                            className="btn"
                            onClick={() => handleCopy("claude-mcp", claudeMcp.configSnippetJson)}
                          >
                            {copiedKey === "claude-mcp" ? "Copied config preview" : "Copy least-privilege reviewer config"}
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                    {agyConfigPreview && (
                      <div className="mcp-card">
                      <div className="diff-head" style={{ flexWrap: "wrap", gap: 6 }}>
                        <div>
                          <strong>Antigravity IDE · Client-initiated MCP (`--mode=ide-scoped`)</strong>
                          <div className="role-desc">
                            {acpStatus?.reason ?? "IDE launcher is NOT `agy` ACP CLI. Use scoped local MCP until `agy` is installed."}
                          </div>
                        </div>
                        <div style={{ display: "flex", gap: 6 }}>
                          <span className={`badge ${acpStatus?.status === "available" ? "badge-ok" : "badge-warn"}`}>
                            {acpStatus?.status === "available" ? "ACP available" : "ACP unavailable (client MCP)"}
                          </span>
                          <span className={`badge ${agyConfigPreview.configuredInFile ? "badge-ok" : ""}`}>
                            {agyConfigPreview.configuredInFile ? "Configured" : "Not configured"}
                          </span>
                        </div>
                      </div>
                      <div className="hint" style={{ fontSize: 12 }}>
                        Global: <span className="mono">{agyConfigPreview.globalConfigPath ?? "unknown"}</span>
                        {agyConfigPreview.workspaceConfigPath ? ` · Workspace: ${agyConfigPreview.workspaceConfigPath}` : ""}
                      </div>
                      <pre className="mono-block">{agyConfigPreview.mergedConfigPreviewJson}</pre>
                      <div>
                        <button type="button" className="btn" onClick={() => handleCopy("agy-mcp", agyConfigPreview.mergedConfigPreviewJson)}>
                          {copiedKey === "agy-mcp" ? "Copied Antigravity MCP preview" : "Copy Antigravity MCP config preview"}
                        </button>
                      </div>
                      </div>
                    )}
                  </div>
                </div>
                {/* Terminal & MCP Adapters Matrix */}
                {extCliItems.length > 0 && (
                  <div className="section">
                    <div className="diff-head" style={{ flexWrap: "wrap", gap: 6 }}>
                      <h2 className="section-title" style={{ margin: 0 }}>External CLI roles (per-run opt-in, default OFF)</h2>
                      <span className="hint">Installing a CLI never grants consent. Potential subscription/API spend.</span>
                    </div>
                    <div className="card-list">
                      {extCliItems.map((c) => {
                        const isAuthProvider = c.id === "codex" || c.id === "claude-code";
                        const optedIn = isAuthProvider ? authorizedCliProviders[c.id as "codex" | "claude-code"] : false;
                        return (
                          <div key={c.id} className="kv-row" style={{ padding: "8px 0" }}>
                            <div style={{ paddingRight: 10 }}>
                              <div className="kv-key">{c.id}</div>
                              <div className="role-desc mono" style={{ fontSize: 11.5 }}>
                                {c.detected
                                  ? `${c.shimPath ?? "?"} (${c.resolvedVia}) → ${c.resolvedCommand ?? "unresolved"} [${c.resolutionKind}]`
                                  : "Not found on PATH"}
                              </div>
                              {isAuthProvider && c.detected && (
                                <label className="hint" style={{ display: "inline-flex", alignItems: "center", gap: 5, marginTop: 4, cursor: "pointer" }}>
                                  <input
                                    type="checkbox"
                                    checked={optedIn}
                                    onChange={(e) =>
                                      setAuthorizedCliProviders((prev) => ({
                                        ...prev,
                                        [c.id]: e.target.checked,
                                      }))
                                    }
                                  />
                                  Authorize {c.id} for this run (may consume subscription/API quota)
                                </label>
                              )}
                            </div>
                            <span
                              className={`badge ${
                                c.opencodeCooldown
                                  ? "badge-err"
                                  : !c.detected
                                    ? ""
                                    : isAuthProvider && !optedIn
                                      ? "badge-warn"
                                      : "badge-ok"
                              }`}
                            >
                              {c.opencodeCooldown
                                ? "cooldown"
                                : !c.detected
                                  ? "missing"
                                  : isAuthProvider && !optedIn
                                    ? "fail-closed"
                                    : isAuthProvider
                                      ? "opted-in (spend risk)"
                                      : c.opencodeState ?? "unverified"}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="section">
                  <div className="diff-head" style={{ flexWrap: "wrap", gap: 6 }}>
                    <h2 className="section-title" style={{ margin: 0 }}>Connection status</h2>
                    <button type="button" className="btn btn-ghost" onClick={() => void refreshEnvironment()} disabled={!connected}>
                      Refresh discovery
                    </button>
                  </div>
                  {availabilityNote && (
                    <div className="notice notice-warn" style={{ marginTop: 6, fontSize: 12.5 }}>{availabilityNote}</div>
                  )}
                  <div className="card-list">
                    {adaptersMatrix.map((a) => {
                      const waitMin =
                        a.cooldownUntilMs && a.cooldownUntilMs > Date.now()
                          ? Math.max(1, Math.ceil((a.cooldownUntilMs - Date.now()) / 60_000))
                          : null;
                      return (
                        <div key={a.id} className="kv-row" style={{ padding: "10px 0", alignItems: "flex-start" }}>
                          <div style={{ paddingRight: 12 }}>
                            <div className="kv-key">{a.label}</div>
                            <div className="role-desc">{a.reason}</div>
                            <div className="hint" style={{ fontSize: 11.5, marginTop: 2 }}>
                              {a.installed !== undefined ? `installed=${a.installed ? "yes" : "no"}` : ""}
                              {a.configured !== undefined ? ` · configured=${a.configured ? "yes" : "no"}` : ""}
                              {a.listAccessOk !== null && a.listAccessOk !== undefined ? ` · list=${a.listAccessOk ? "200" : "fail"}` : ""}
                              {a.generationVerified !== undefined ? ` · live=${a.generationVerified ? "verified" : "unverified"}` : ""}
                              {waitMin !== null ? ` · cooldown=~${waitMin}m (${a.cooldownScope ?? "rate_limit"})` : ""}
                              {a.lastLiveSuccessAt ? ` · last live: ${formatClock(a.lastLiveSuccessAt)}` : ""}
                            </div>
                          </div>
                          <div style={{ display: "flex", gap: 6, alignItems: "center", flexShrink: 0 }}>
                            {a.id === "opencode" && (
                              <button
                                type="button"
                                className="btn"
                                onClick={() => void handleCheckOpenCodeAvailability()}
                                disabled={!inTauri || availabilityBusy !== null}
                                title="Refreshes local discovery; after cooldown expires, sends one bounded nonce probe on opencode/deepseek-v4.1-flash-free"
                              >
                                {availabilityBusy === "opencode" ? "Checking..." : "Check availability"}
                              </button>
                            )}
                            {a.id === "groq" && a.configured && (
                              <button
                                type="button"
                                className="btn"
                                onClick={() => void handleCheckGroqModels()}
                                disabled={!inTauri || availabilityBusy !== null}
                                title="Authenticated GET /openai/v1/models (list access only, does not prove generation)"
                              >
                                {availabilityBusy === "groq" ? "Checking..." : "Check models"}
                              </button>
                            )}
                            <span
                              className={`badge ${a.status === "ready" || a.status === "running"
                                ? "badge-ok"
                                : a.status === "blocked" || a.status === "cooldown"
                                  ? "badge-err"
                                  : a.status === "detected" || a.status === "unverified"
                                    ? "badge-warn"
                                    : ""
                                }`}
                            >
                              {a.status}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
                </details>
              </>
            )}

            {/* ==================== 3. HISTORY (PROJECT-SCOPED) ==================== */}
            {view === "history" && (
              <>
                <div className="section-head">
                  <div className="page-intro">
                    <h1>History</h1>
                    <p>
                      {showAllHistory
                        ? "All saved runs across every project."
                        : activeProject
                          ? `Runs scoped to ${activeProject.rootPath}`
                          : "Saved runs (open a project to scope history)."}
                    </p>
                  </div>
                  <label className="hint" style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={showAllHistory}
                      onChange={(e) => setShowAllHistory(e.target.checked)}
                    />
                    Show all projects
                  </label>
                </div>

                {history.length === 0 ? (
                  <div className="notice">No saved runs in this scope yet.</div>
                ) : (
                  <div className="card-list">
                    {history.map((item) => {
                      let metaNote = "";
                      try {
                        const g = item.graphJson ? JSON.parse(item.graphJson) as {
                          kind?: string;
                          mode?: string;
                          maxObservedConcurrency?: number;
                          concurrencyOverlapMs?: number;
                          crossProviderParallel?: boolean;
                          distinctBuilderProviders?: string[];
                          fallbackOccurred?: boolean;
                          workers?: Array<{ subtaskId?: string; status?: string; provider?: string | null; modelId?: string | null }>;
                          conflictReport?: { overlappingFiles?: string[] } | null;
                          planSource?: string;
                          subtaskResults?: Array<{ assignedProvider?: string | null; assignedModelId?: string | null; fallbackUsed?: boolean }>;
                          memoryIdsUsed?: string[];
                          sameModelRoles?: boolean;
                          pausedReason?: string | null;
                        } : null;
                        if (g?.kind === "parallel_run" && g.workers?.length) {
                          const cf = g.conflictReport?.overlappingFiles?.length
                            ? ` · conflict: ${g.conflictReport.overlappingFiles.join(", ")}`
                            : "";
                          const cp = g.crossProviderParallel
                            ? ` [cross-provider: ${(g.distinctBuilderProviders ?? []).join("+")}, overlap=${g.concurrencyOverlapMs ?? 0}ms]`
                            : g.sameModelRoles
                              ? " [same-model]"
                              : "";
                          metaNote = ` · parallel (${g.mode ?? "worktrees"}, max=${g.maxObservedConcurrency ?? 1}, ${g.workers.length} worker(s))${cp}${g.fallbackOccurred ? " [fallback]" : ""}${cf}`;
                        } else if (g?.subtaskResults?.length) {
                          const models = Array.from(
                            new Set(g.subtaskResults.filter((s) => s.assignedProvider).map((s) => `${s.assignedProvider}/${s.assignedModelId}`)),
                          ).join(", ");
                          const fbCount = g.subtaskResults.filter((s) => s.fallbackUsed).length;
                          metaNote = ` · ${g.subtaskResults.length} subtask(s) [${g.planSource ?? "host"}]${models ? ` · ${models}` : ""}${g.sameModelRoles ? " (same-model)" : ""}${fbCount ? ` · ${fbCount} fallback` : ""}${g.memoryIdsUsed?.length ? ` · ${g.memoryIdsUsed.length} mem` : ""}${g.pausedReason ? ` · paused: ${g.pausedReason}` : ""}`;
                        }
                      } catch {
                        metaNote = "";
                      }
                      return (
                        <div key={item.id} className="history-row">
                          <div style={{ minWidth: 0 }}>
                            <div className="history-title">{item.title}</div>
                            <div className="history-sub">
                              {formatClock(item.updatedAt)} · {item.checkpoints.length} checkpoints · {item.actions.length} attempts · {item.evidence.length} test record(s)
                              {(() => {
                                const rf = reviewFindings.filter((f) => f.workflowId === item.id);
                                return rf.length > 0 ? ` · ${rf.length} ext review(s) [unverified ${rf[0]!.isClaudeClient ? "reported-Claude" : "generic"}: ${rf[0]!.reviewerClient} · ${rf[0]!.verdict}]` : "";
                              })()}
                              {metaNote}
                            </div>
                          </div>
                          <span className={`badge ${item.status === "completed" ? "badge-ok" : item.status.includes("paused") || item.status.includes("awaiting") ? "badge-warn" : "badge-err"}`}>
                            {item.status === "completed" ? "Passed" : item.status === "failed" ? "Failed" : item.status.replace(/_/g, " ")}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </main>

        {/* ==================== SETTINGS & DIAGNOSTICS DRAWER ==================== */}
        {settingsOpen && (
          <div className="drawer-backdrop" onClick={() => setSettingsOpen(false)} role="dialog" aria-modal="true" aria-label="Settings">
            <aside className="drawer" onClick={(e) => e.stopPropagation()}>
              <div className="drawer-head">
                <h2>Settings</h2>
                <button type="button" className="btn btn-ghost" onClick={() => setSettingsOpen(false)}>Done</button>
              </div>

              <EndpointSettings
                call={workerCall}
                connected={connected}
                inTauri={inTauri}
                onSaved={(url, model) => {
                  setCustomUrl(url);
                  setCustomModel(model);
                  setTeamVersion((v) => v + 1);
                }}
              />

              <details className="drawer-section">
                <summary>Use a chat app by hand<span>Copy a brief into any AI chat, then paste its answer back</span></summary>
                <select className="select" value={handoffTarget} onChange={(e) => setHandoffTarget(e.target.value as ConnectorDescriptor["id"])}>
                  {connectors.filter((c) => c.mode === "manual_assisted").map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                </select>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" className="btn" onClick={() => void handleExportHandoff()} disabled={!inTauri}>Create brief</button>
                  {handoffBrief && <button type="button" className="btn" onClick={() => handleCopy("brief", handoffBrief.handoffBriefMarkdown)}>{copiedKey === "brief" ? "Copied" : "Copy"}</button>}
                </div>
                {handoffBrief && <pre className="mono-block">{handoffBrief.handoffBriefMarkdown}</pre>}
                <textarea className="textarea textarea-mono" value={pastedReply} onChange={(e) => setPastedReply(e.target.value)} placeholder="Paste reply here to verify..." />
                <button type="button" className="btn" onClick={() => void handleIngestPaste()} disabled={!inTauri || !pastedReply.trim()}>Check reply</button>
                {pasteNotice && <p className="hint">{pasteNotice}</p>}
              </details>

              <details className="drawer-section">
                <summary>Team diagram<span>See who hands work to whom</span></summary>
                <button type="button" className="btn" onClick={() => setShowFlowInDrawer((s) => !s)}>
                  {showFlowInDrawer ? "Hide diagram" : "Show diagram"}
                </button>
                {showFlowInDrawer && (
                  <WorkflowCanvas graph={flowGraph} steps={flowSteps} activeNodeId={activeRole} selectedNodeId={null} onSelectNode={() => { }} />
                )}
              </details>

              <details className="drawer-section">
                <summary>Practice a failure<span>Pretend a model or the app stopped, to see how Relay recovers</span></summary>
                <select className="select" value={simulateFailRole} onChange={(e) => setSimulateFailRole(e.target.value as typeof simulateFailRole)}>
                  <option value="none">No simulated outage</option>
                  <option value="manager">Simulate Brain outage (test supervisor fallback)</option>
                  <option value="builder">Simulate Builder outage</option>
                  <option value="reviewer">Simulate Reviewer outage</option>
                </select>
                <label className="hint" style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                  <input type="checkbox" checked={simulateCrash} onChange={(e) => setSimulateCrash(e.target.checked)} />
                  Simulate crash checkpoint before disk write
                </label>
              </details>

              <details className="drawer-section">
                <summary>Status and logs<span>For finding out what went wrong</span></summary>
                <div>
                  <div className="kv-row"><span className="kv-key">App</span><span className="kv-val">{appVersion ?? "browser"}</span></div>
                  <div className="kv-row"><span className="kv-key">Local helper</span><span className="kv-val">{worker?.state ?? "stopped"}{worker?.pid ? ` (${worker.pid})` : ""}</span></div>
                  <div className="kv-row"><span className="kv-key">History DB</span><span className="kv-val">{dbPath ? "SQLite connected" : "default"}</span></div>
                  {acpStatus && <div className="kv-row"><span className="kv-key">Antigravity ACP</span><span className="kv-val">{acpStatus.status}</span></div>}
                  {(snapshot?.agents ?? []).map((a) => <div key={a.id} className="kv-row"><span className="kv-key">{a.label}</span><span className="kv-val">{a.cliStatus}</span></div>)}
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" className="btn" onClick={() => void refreshEnvironment()} disabled={!connected}>Refresh</button>
                  <button type="button" className="btn" onClick={() => void handleRestartWorker()} disabled={!inTauri || Boolean(activeRunId)}>Restart helper</button>
                </div>
                <pre className="mono-block" style={{ maxHeight: 160, overflowY: "auto" }}>
                  {diagnostics.slice(-20).reverse().map((ev) => `${formatClock(ev.timestamp)} [${ev.level}] ${ev.message}`).join("\n") || "No events yet."}
                </pre>
              </details>
            </aside>
          </div>
        )}
    </div>
  );
}
