import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { AgySetup, type AgyStatus } from "./agySetup.js";
import { antigravityEmployees, antigravityHealth, runAntigravity, type AcpDispatcher } from "./antigravityWorker.js";
import { Brain, MAX_ANSWER_SECONDS, routeId, type ModelCall, type ModelRoute } from "./brain.js";
import { EmployeeRegistry, type HealthProbe } from "./employees.js";
import { detectProviders } from "./detectProviders.js";
import { cliStatus, type ExternalCliRunner } from "./externalCliRunner.js";
import { classifyFailure, isOverload, isProviderFailure, plainReason, type FailureKind } from "./failures.js";
import { DEFAULT_OLLAMA_BASE_URL, PREFERRED_OLLAMA_MODEL, probeOllama, type FetchLike } from "./ollama.js";
import type { OpenCodeRunner } from "./opencode.js";
import type { AgentLive } from "./liveFeed.js";
import { DOWNLOADS, FirstRun } from "./firstRun.js";
import { GeminiModels } from "./geminiModels.js";
import { openLink } from "./openLink.js";
import { ProjectPreviews } from "./projectPreview.js";
import { ProjectRunner } from "./projectRun.js";
import type { RelayStore, TeamBusMessage } from "./store.js";
import {
  CustomOpenAiConfigSchema, callSingleTarget, TeamProviderIdSchema, validateCustomEndpointUrl,
  type TeamConfig, type TeamOrchestrator,
} from "./teamEngine.js";
import { loadScopedApiKey, type ScopedKeyLoaderOptions } from "./envLoader.js";
import { createProviderKeys, customModelsUrl, KeyProviderSchema } from "./providerKeys.js";
import { runApprovedProjectTest } from "./workspace.js";

/**
 * Connects the project runner, employee registry and Brain to Relay's worker process.
 * Long work runs in the background: every call here returns promptly and progress arrives as events.
 */

const RouteSchema = z.strictObject({ provider: TeamProviderIdSchema, modelId: z.string().min(1).max(160) });
const BrainRouteSchema = RouteSchema.extend({ timeoutSeconds: z.number().int().min(10).max(MAX_ANSWER_SECONDS).optional() });
const BrainSettingsSchema = z.strictObject({
  routes: z.array(BrainRouteSchema).max(4),
  customEndpoint: CustomOpenAiConfigSchema.nullable(),
});
type BrainSettings = z.infer<typeof BrainSettingsSchema>;

const LOCAL_BRAIN: z.infer<typeof RouteSchema> = { provider: "ollama", modelId: PREFERRED_OLLAMA_MODEL };
/** Run id of the coding exercises, which belong to no project. */
const EXERCISE = "benchmark";
const OLLAMA_CONTEXT = 12_288;

export interface ProjectServicesOptions {
  store: RelayStore;
  orchestrator: TeamOrchestrator;
  opencodeRunner: OpenCodeRunner;
  externalCliRunner: ExternalCliRunner;
  acp: AcpDispatcher;
  agySetup?: AgySetup;
  fetchFn?: FetchLike;
  ollamaBaseUrl?: string;
  loaderOptions?: ScopedKeyLoaderOptions;
  onEvent: (msg: TeamBusMessage) => void;
  onLive?: (live: AgentLive) => void;
}

/** Two tiny coding tasks with tests the model never sees. */
const BENCHMARKS = [
  {
    id: "bench-slugify",
    prompt: "Write slug.mjs exporting slugify(text): lowercase, trim, replace every run of characters other than a-z and 0-9 with one hyphen, no leading or trailing hyphen.",
    file: "slug.mjs",
    test: `import test from "node:test";import assert from "node:assert/strict";import {slugify} from "./slug.mjs";
test("slug",()=>{assert.equal(slugify("  Hello, World! "),"hello-world");assert.equal(slugify("--A__b--"),"a-b");assert.equal(slugify("!!!"),"");});`,
  },
  {
    id: "bench-ranges",
    prompt: "Write ranges.mjs exporting mergeRanges(ranges): ranges is an array of [start, end] integers in any order; return a new sorted array with overlapping or touching ranges merged. Do not modify the input.",
    file: "ranges.mjs",
    test: `import test from "node:test";import assert from "node:assert/strict";import {mergeRanges} from "./ranges.mjs";
test("ranges",()=>{const a=[[5,7],[1,3],[3,4]];assert.deepEqual(mergeRanges(a),[[1,4],[5,7]]);assert.deepEqual(a,[[5,7],[1,3],[3,4]]);assert.deepEqual(mergeRanges([]),[]);assert.deepEqual(mergeRanges([[1,10],[2,3]]),[[1,10]]);});`,
  },
];

export function createProjectServices(o: ProjectServicesOptions) {
  const fetchFn: FetchLike = o.fetchFn ?? ((input, init) => fetch(input, init));
  const ollamaBaseUrl = o.ollamaBaseUrl ?? DEFAULT_OLLAMA_BASE_URL;

  const brainSettings = (): BrainSettings => {
    const saved = BrainSettingsSchema.safeParse(o.store.getSetting("brain"));
    return saved.success ? saved.data : { routes: [LOCAL_BRAIN], customEndpoint: null };
  };
  /** The user's choices, then the local model as the last resort. */
  const brainRoutes = (): ModelRoute[] => {
    const { routes } = brainSettings();
    const local = routes.findIndex((r) => routeId(r) === routeId(LOCAL_BRAIN));
    // Local models first is a choice for privacy or cost, so nothing is put ahead of them.
    if (local === 0) return routes;
    const all: ModelRoute[] = local > 0 ? routes.slice(0, local) : [...routes];
    const add = (r: ModelRoute) => void (all.some((x) => routeId(x) === routeId(r)) || all.push(r));
    // A model the user chose may be overloaded. Others behind the same key, then Groq if it is on the team, are far better than the small local one.
    if (all.some((r) => r.provider === "gemini")) {
      gemini.known().forEach((modelId) => add({ provider: "gemini", modelId, timeoutSeconds: 60 }));
      registry.profiles().filter((p) => p.provider === "groq" && p.enabled && loadScopedApiKey("GROQ_API_KEY", o.loaderOptions)).forEach((p) => add({ provider: "groq", modelId: p.modelId, timeoutSeconds: 60 }));
    }
    return [...all, ...(local > 0 ? routes.slice(local) : [LOCAL_BRAIN])];
  };
  const gemini = new GeminiModels(() => loadScopedApiKey("GEMINI_API_KEY", o.loaderOptions), fetchFn);

  const keys = createProviderKeys({ store: o.store, fetchFn, loaderOptions: o.loaderOptions, customBaseUrl: () => brainSettings().customEndpoint?.baseUrl ?? null });

  const paidAllowed = () => {
    const allow = registry.settings().allowPaid;
    return registry.profiles().filter((p) => allow && p.enabled && p.cost === "paid").map((p) => p.provider)
      .filter((p): p is "codex" | "claude-code" => p === "codex" || p === "claude-code");
  };

  const agy = o.agySetup ?? new AgySetup();
  let agySeen: { at: number; status: Promise<AgyStatus> } | null = null;
  /** Employees are listed before every task, so the answer is kept for a minute. */
  const agyStatus = (fresh = false) => {
    if (fresh || !agySeen || Date.now() - agySeen.at > 60_000) agySeen = { at: Date.now(), status: agy.status() };
    return agySeen.status;
  };

  const call: ModelCall = async (req) => {
    if (req.route.provider === "antigravity") return runAntigravity(o.acp, o.store, req);
    let heard = false;
    const onText = req.onLive && ((text: string) => {
      heard = true;
      req.onLive!({ kind: "text", text });
    });
    const reply = await callModel(req, onText).catch(async (err: unknown) => {
      // A builder whose Gemini model is full continues on another one behind the same key. The Brain has its own list.
      // An exercise measures one model, so nobody may answer for it.
      if (req.route.provider !== "gemini" || !req.workspace || req.workspace.runId === EXERCISE || heard) throw err;
      await gemini.refresh();
      let last = err;
      for (const modelId of gemini.known().filter((m) => m !== req.route.modelId)) {
        if (req.signal.aborted || !isOverload(last instanceof Error ? last.message : String(last))) break;
        req.onLive?.({ kind: "action", text: `${req.route.modelId} is busy, so ${modelId} continues` });
        try {
          return await callModel({ ...req, route: { ...req.route, modelId } }, onText);
        } catch (next) {
          last = next;
        }
      }
      throw last;
    });
    // Providers that cannot stream are shown once they have answered.
    if (onText && !heard) onText(reply.text);
    return reply;
  };
  const callModel = (req: Parameters<ModelCall>[0], onText?: (text: string) => void) =>
    callSingleTarget({
      target: RouteSchema.parse({ provider: req.route.provider, modelId: req.route.modelId }),
      system: req.system,
      user: req.user,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      fetchFn,
      ollamaBaseUrl,
      opencodeRunner: o.opencodeRunner,
      externalCliRunner: o.externalCliRunner,
      store: o.store,
      loaderOptions: o.loaderOptions,
      customEndpoint: brainSettings().customEndpoint,
      maxOutputTokens: req.maxOutputTokens,
      temperature: req.temperature,
      contextTokens: OLLAMA_CONTEXT,
      jsonSchema: req.jsonSchema,
      onText,
      onChunk: onText,
      authorizedProviders: paidAllowed(),
      ...(req.workspace ? { ...req.workspace, role: "builder" as const } : {}),
    });

  const probe: HealthProbe = async (employees) => {
    const inAgy = employees.filter((e) => e.provider === "antigravity");
    const seen = inAgy.length ? await agyStatus() : null;
    const others = await probeModels(employees);
    return new Map([...others, ...inAgy.map((e) => [e.id, antigravityHealth(seen!, e.modelId)] as const)]);
  };
  const probeModels: HealthProbe = async (employees) => {
    const targets = employees.flatMap((e) => {
      const r = RouteSchema.safeParse({ provider: e.provider, modelId: e.modelId });
      return r.success ? [r.data] : [];
    });
    if (targets.length === 0) return new Map();
    const role = { primary: targets[0]!, fallbacks: targets.slice(1) };
    const config: TeamConfig = { manager: role, builder: role, reviewer: role, maxRounds: 1, customEndpoint: brainSettings().customEndpoint };
    const pool = await o.orchestrator.buildCandidatePool(o.store, config, { authorizedProviders: paidAllowed() });
    return new Map(
      pool.map((c) => {
        // A present key or CLI is not proof of a working login. A key the provider accepted is.
        const keyed = KeyProviderSchema.safeParse(c.provider);
        const accepted = keyed.success && c.health !== "offline" && c.health !== "blocked" && keys.verified(keyed.data);
        return [
          c.id,
          {
            installed: c.health !== "offline",
            authenticated: c.provider === "ollama" || accepted ? true : null,
            reachable: c.health === "offline" || c.health === "blocked" ? false : c.provider === "ollama" ? c.health === "ready" : accepted ? true : null,
            cooldownUntilMs: c.cooldownUntilMs ?? null,
            detail: accepted ? "The key was accepted. Free limits may apply." : c.reason ?? "",
          },
        ];
      }),
    );
  };

  const registry = new EmployeeRegistry(o.store, probe);
  const runner = new ProjectRunner({
    store: o.store, registry, supervisor: o.orchestrator.getSupervisor(), call, brainRoutes, beforePlanning: () => (brainSettings().routes.some((r) => r.provider === "gemini") ? gemini.refresh() : Promise.resolve()), onEvent: o.onEvent, onLive: o.onLive,
  });

  const listCustomModels = async (): Promise<string[]> => {
    const endpoint = brainSettings().customEndpoint;
    if (!endpoint) return [];
    const key = loadScopedApiKey("CUSTOM_OPENAI_API_KEY", o.loaderOptions);
    const res = await fetchFn(customModelsUrl(endpoint.baseUrl), {
      headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`The endpoint answered HTTP ${res.status} for its model list.`);
    const data = (await res.json()) as { data?: { id?: unknown }[] };
    return (data.data ?? []).flatMap((m) => (typeof m.id === "string" ? [m.id] : [])).slice(0, 50);
  };

  /** Asks each Brain's server which models it has. Sends no prompt, so it costs nothing and proves nothing about answers. */
  const brainHealth = () =>
    Promise.all(brainRoutes().map(async (route, i) => {
      const t0 = Date.now();
      const result = (state: "ready" | "model_missing" | "not_authorized" | "unreachable" | "unknown", detail: string, models: string[] = []) =>
        ({ id: routeId(route), role: i === 0 ? "primary" : "backup", state, detail, models, latencyMs: Date.now() - t0, timeoutSeconds: route.timeoutSeconds ?? MAX_ANSWER_SECONDS });
      try {
        let models: string[];
        if (route.provider === "ollama") {
          const seen = await probeOllama({ baseUrl: ollamaBaseUrl, fetchFn });
          if (!seen.reachable) return result("unreachable", seen.reason);
          models = seen.models.map((m) => m.name);
        } else if (route.provider === "custom-openai") {
          models = await listCustomModels();
        } else {
          return result("unknown", "This provider is only checked when it is used.");
        }
        return models.includes(route.modelId)
          ? result("ready", "The server answers and has this model.", models)
          : result("model_missing", `The server answers but does not list ${route.modelId}.`, models);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return /HTTP 40[13]/.test(detail) ? result("not_authorized", "The server refused the key. Set CUSTOM_OPENAI_API_KEY.") : result("unreachable", detail);
      }
    }));

  /** Reports each level separately: reachable, answering, and able to produce structured output. */
  const testBrain = async (route: ModelRoute) => {
    const result = { route: routeId(route), model: null as string | null, reachable: false, answers: false, structuredOutput: false, latencyMs: null as number | null, detail: "", problem: null as string | null };
    const t0 = Date.now();
    const probeBrain = new Brain([route], async (r) => {
      const reply = await call(r);
      result.reachable = true;
      result.answers = true;
      result.model = reply.model ?? null;
      return reply;
    });
    const shape = z.object({ ready: z.boolean(), sum: z.number() });
    const reply = await probeBrain.ask({
      system: "Answer with one JSON object.", user: 'Return {"ready": true, "sum": <17 + 25>}.', schema: shape,
      signal: new AbortController().signal, maxOutputTokens: 200, tries: 1,
      check: (v) => (shape.safeParse(v).data?.sum === 42 ? { value: true } : { problems: ["The answer was wrong."] }),
    });
    result.structuredOutput = reply.ok;
    result.latencyMs = Date.now() - t0;
    if (!reply.ok) {
      result.detail = reply.reason;
      result.problem = result.answers ? "answers, but not in the form Relay needs" : plainReason(reply.reason);
      // An HTTP error still proves something is listening there.
      if (/HTTP \d{3}/.test(reply.reason)) result.reachable = true;
    }
    return result;
  };

  const benchmark = async (employeeId: string, authorized: boolean) => {
    const e = (await registry.list()).find((x) => x.id === employeeId);
    if (!e) throw new Error("That employee was not found.");
    if (e.cost !== "local" && !authorized) throw new Error(`${e.label} runs outside this computer and may use quota or money. Confirm the benchmark first.`);
    // Trying a free model does not put it on the team, so it may be off.
    if (!["available", "unverified"].includes(e.state) && !(e.state === "disabled" && e.cost !== "paid" && e.connection === "autonomous")) throw new Error(`${e.label} cannot be benchmarked: ${e.detail}`);
    const results = [];
    for (const b of BENCHMARKS) {
      const dir = mkdtempSync(path.join(os.tmpdir(), "relay-bench-"));
      const t0 = Date.now();
      let passed = false;
      let detail = "";
      let kind: string | null = null;
      registry.begin(e.id, b.id);
      try {
        const { text } = await call({
          route: e, system: "You are a careful JavaScript developer. Reply with only the requested file in one fenced block.",
          user: `${b.prompt}\nLabel the block exactly: \`\`\`js path=${b.file}`, signal: new AbortController().signal, timeoutMs: 120_000, maxOutputTokens: 1_500,
          workspace: { runId: EXERCISE, taskId: b.id, projectRoot: dir, worktreeId: "", worktreePath: dir },
        });
        const code = /```[^\n]*\n([\s\S]*?)```/.exec(text)?.[1];
        if (!code) throw new Error("The reply contained no file.");
        writeFileSync(path.join(dir, b.file), code);
        writeFileSync(path.join(dir, "hidden.test.mjs"), b.test);
        const t = await runApprovedProjectTest(dir, { commandId: "node-test", timeoutMs: 15_000 });
        passed = t.passed;
        if (!passed) {
          kind = "verification";
          detail = "The hidden tests failed.";
        }
      } catch (err) {
        detail = err instanceof Error ? err.message : String(err);
        kind = classifyFailure(detail);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      registry.finish({
        employeeId: e.id, runId: EXERCISE, taskId: b.id, role: "general", language: "javascript", passed,
        failureKind: kind, repairs: 0, latencyMs: Date.now() - t0, source: "benchmark", detail,
      });
      results.push({ id: b.id, passed, latencyMs: Date.now() - t0, detail });
      // It could not work at all, so the next exercise would only fail the same way.
      if (kind && isProviderFailure(kind as FailureKind)) return { employeeId, results, problem: plainReason(detail) };
    }
    return { employeeId, results, problem: null };
  };

  const previews = new ProjectPreviews();
  const firstRun = new FirstRun({ baseUrl: ollamaBaseUrl, fetchFn: fetchFn ?? fetch, model: PREFERRED_OLLAMA_MODEL });
  const str = z.string().min(1);
  const run = z.object({ runId: str });
  const methods: Record<string, (p: unknown) => unknown> = {
    "project.start": (p) => runner.start(z.object({ goal: str, projectRoot: str, planning: z.enum(["live", "offline"]).optional(), commandId: z.enum(["node-test", "vitest", "node-script"]).optional(), scriptRelPath: str.optional() })
      .transform(({ commandId, scriptRelPath, ...rest }) => ({ ...rest, testCommand: commandId, testScript: scriptRelPath })).parse(p)),
    "project.get": (p) => {
      const q = run.extend({ afterSeq: z.number().int().optional() }).parse(p);
      return { run: runner.get(q.runId), messages: runner.messages(q.runId, q.afterSeq), brain: runner.getBrain().status() };
    },
    "project.list": (p) => ({ runs: runner.list(z.object({ projectRoot: str }).parse(p).projectRoot) }),
    "project.approve": (p) => {
      const q = run.extend({ plan: z.unknown().optional() }).parse(p);
      return runner.approve(q.runId, q.plan);
    },
    "project.planRequest": (p) => runner.planRequest(run.parse(p).runId),
    "project.importPlan": (p) => {
      const q = run.extend({ report: z.unknown() }).parse(p);
      return runner.importPlan(q.runId, q.report);
    },
    "project.pause": (p) => runner.pause(run.parse(p).runId),
    "project.cancel": (p) => {
      const { runId } = run.parse(p);
      previews.closeLook(runId);
      return runner.cancel(runId);
    },
    "project.resume": (p) => {
      const q = run.extend({ requirement: z.string().max(2_000).optional() }).parse(p);
      previews.closeLook(q.runId);
      o.store.noteReviewRework(q.runId);
      return runner.resume(q.runId, q.requirement);
    },
    "project.answer": (p) => {
      const q = run.extend({ questionId: str, answer: str }).parse(p);
      return runner.answer(q.runId, q.questionId, q.answer);
    },
    "project.changeContract": (p) => {
      const q = run.extend({ contractId: str, items: z.unknown(), reason: z.string().max(600).default("") }).parse(p);
      return runner.changeContract(q.runId, q.contractId, q.items, q.reason);
    },
    "project.needs": () => firstRun.needs(),
    "project.getModel": () => firstRun.getModel(),
    "project.getTool": (p) => ({ opened: openLink(DOWNLOADS[z.object({ tool: z.enum(["git", "ollama"]) }).parse(p).tool]) }),
    "project.live": (p) => ({ agents: runner.liveNow(run.parse(p).runId) }),
    "project.diff": (p) => ({ diff: runner.diff(run.parse(p).runId) }),
    // Serves the page as files. The program itself runs only when the user presses start, after the tests have passed.
    "project.look": async (p) => {
      const q = run.extend({ start: z.literal(true).optional(), open: z.literal(true).optional() }).parse(p);
      const at = runner.lookAt(q.runId);
      if (q.start && !at.canStart) throw new Error("The app can be started once its tests have passed.");
      const shown = await previews.look(q.runId, at.root, q.start ? runner.get(q.runId).plan!.launch : null);
      if (q.open && shown) openLink(shown.url);
      return { url: shown?.url ?? null, version: shown?.version ?? "", from: shown ? at.from : null, app: shown?.app ?? false, canStart: at.canStart };
    },
    // Runs only code the user has already approved and merged.
    "project.open": async (p) => {
      const s = runner.get(run.parse(p).runId);
      if (s.status !== "completed") throw new Error("Approve and merge the work first, then open the project.");
      const url = await previews.start(s.projectRoot, s.plan?.launch ?? null);
      return { url, opened: openLink(url) };
    },
    "project.merge": (p) => {
      const q = run.extend({ humanApproved: z.literal(true), acceptFindings: z.boolean().default(false) }).parse(p);
      previews.closeLook(q.runId);
      return runner.merge(q.runId, q.acceptFindings);
    },
    "employees.list": async () => ({ employees: await registry.list(), settings: registry.settings() }),
    "employees.cliStatus": async () => {
      const [codex, claude] = await Promise.all([cliStatus("codex"), cliStatus("claude-code")]);
      return { codex, "claude-code": claude };
    },
    "agy.status": () => agyStatus(true),
    /** Adds the account's models: the first builds pages, the next also tests and reviews. The user can change their role like anyone else's. */
    "agy.join": async () => {
      const s = await agyStatus(true);
      if (!s.signedIn || !s.models.length) throw new Error("Sign in to Antigravity first.");
      const known = new Map(registry.profiles().map((p) => [p.id, p]));
      return { employees: antigravityEmployees(s.models).map((p) => registry.save(known.has(p.id) ? { ...known.get(p.id)!, enabled: true } : p)) };
    },
    // Both run in the background; agy.status shows how they are going.
    "agy.install": () => ({ started: agy.install().started }),
    "agy.login": () => ({ started: agy.login().started }),
    "employees.save": (p) => registry.save(z.object({ employee: z.unknown() }).parse(p).employee),
    "employees.remove": (p) => ({ removed: registry.remove(z.object({ id: str }).parse(p).id) }),
    "employees.settings": (p) =>
      registry.saveSettings(
        z.strictObject({
          allowPaid: z.boolean().optional(), maxWorkers: z.number().optional(), maxReplacements: z.number().optional(), backup: z.boolean().optional(),
          roles: z.array(z.strictObject({ id: z.string().regex(/^[a-z][a-z0-9-]{1,27}$/), label: str.max(60), brief: str.max(200) })).min(1).max(20)
            .refine((r) => r.some((x) => x.id === "general"), "The General Developer role is required.").optional(),
        }).parse(p),
      ),
    "employees.discover": async () => {
      const providers = await detectProviders({
        fetchFn,
        ollama: () => probeOllama({ baseUrl: ollamaBaseUrl, fetchFn }),
        // Lists models only. Paid OpenCode models are never offered.
        opencodeModels: async () => (await o.opencodeRunner.probeProviders()).providers.find((p) => p.id === "opencode")?.models.map((m) => m.id) ?? [],
        cli: cliStatus,
        agy: () => agyStatus(true),
        key: (p) => loadScopedApiKey(p === "groq" ? "GROQ_API_KEY" : "GEMINI_API_KEY", o.loaderOptions),
        checkKey: (p) => keys.checkCurrent(p),
        geminiModels: async () => {
          await gemini.refresh();
          return gemini.known();
        },
      });
      const notes: string[] = [];
      const found = providers.flatMap((p) => (["ollama", "gemini", "groq", "opencode"].includes(p.id) ? (p.models ?? []).map((modelId) => ({ provider: p.id as ModelRoute["provider"], modelId, local: p.id === "ollama" })) : []));
      try {
        found.push(...(await listCustomModels()).map((modelId) => ({ provider: "custom-openai" as const, modelId, local: false })));
      } catch (err) {
        notes.push(`Your own server: ${err instanceof Error ? err.message : String(err)}`);
      }
      return { added: registry.addDiscovered(found), notes, providers };
    },
    "employees.benchmark": (p) => {
      const q = z.object({ id: str, authorized: z.boolean().default(false) }).parse(p);
      return benchmark(q.id, q.authorized);
    },
    "keys.status": () => keys.status(),
    "keys.verify": (p) => keys.checkCurrent(z.object({ provider: KeyProviderSchema }).parse(p).provider),
    // The next two carry a key. Only the desktop host calls them; the page cannot (worker.rs, workerBridge.ts).
    "keys.check": (p) => {
      const q = z.object({ provider: KeyProviderSchema, key: z.string(), baseUrl: z.string().nullish() }).parse(p);
      return keys.check(q.provider, q.key.trim(), q.baseUrl ?? undefined);
    },
    "keys.set": (p) => {
      const q = z.object({ provider: KeyProviderSchema, key: z.string().nullable() }).parse(p);
      keys.set(q.provider, q.key?.trim() || null);
      return keys.status();
    },
    "brain.get": () => ({ settings: brainSettings(), routes: brainRoutes().map(routeId), status: runner.getBrain().status() }),
    "brain.save": (p) => {
      const next = BrainSettingsSchema.parse(p);
      if (next.customEndpoint) validateCustomEndpointUrl(next.customEndpoint.baseUrl);
      if (next.routes.some((r) => r.provider === "custom-openai") && !next.customEndpoint) throw new Error("Enter the endpoint address for the custom Brain.");
      if (next.routes.some((r) => r.provider === "codex" || r.provider === "claude-code")) throw new Error("CLI employees cannot be the Brain.");
      o.store.setSetting("brain", next);
      return { settings: next, routes: brainRoutes().map(routeId) };
    },
    "brain.test": (p) => testBrain(BrainRouteSchema.parse(p)),
    "brain.health": async () => ({ routes: await brainHealth(), status: runner.getBrain().status() }),
  };

  return {
    runner,
    previews,
    registry,
    handles: (method: string) => Object.hasOwn(methods, method),
    handle: async (method: string, params: unknown): Promise<unknown> => {
      try {
        return await methods[method]!(params ?? {});
      } catch (err) {
        if (err instanceof z.ZodError) throw new Error(err.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join(" "));
        throw err;
      }
    },
  };
}
