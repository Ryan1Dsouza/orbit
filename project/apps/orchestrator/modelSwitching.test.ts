import { describe, expect, it } from "vitest";
import { Brain, type BrainAttempt } from "./brain.js";
import { isOverload, plainReason } from "./failures.js";
import { GeminiModels, standIns } from "./geminiModels.js";
import { validatePlan, wantsPage, DEFAULT_ROLES, type PlanDraft } from "./projectPlan.js";
import { callSingleTarget } from "./teamEngine.js";
import { z } from "zod";

const BUSY = 'Gemini HTTP 503: {"error":{"code":503,"message":"This model is currently experiencing high demand."}}';
const sse = (...events: object[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\r\n\r\n`).join(""), { headers: { "content-type": "text/event-stream" } });
const ask = (provider: "gemini" | "groq", fetchFn: (url: string, init?: RequestInit) => Promise<Response>, onText?: (t: string) => void) =>
  callSingleTarget({
    target: { provider, modelId: provider === "gemini" ? "gemini-3.5-flash" : "openai/gpt-oss-120b" }, system: "s", user: "u", timeoutMs: 5_000, signal: new AbortController().signal,
    fetchFn: fetchFn as never, ollamaBaseUrl: "http://127.0.0.1:1", jsonSchema: { type: "object", title: "PLAN_SHAPE" }, maxOutputTokens: 100, onText,
    loaderOptions: { env: { GEMINI_API_KEY: "fake-gem-1234567890", GROQ_API_KEY: "fake-groq-1234567890" }, allowDotEnv: false },
  });

describe("changing models when one is busy", () => {
  it("explains a busy model in plain words", () => {
    expect(isOverload(BUSY)).toBe(true);
    expect(plainReason(BUSY)).toBe("is overloaded right now");
    expect(plainReason("Groq HTTP 429 (rate/quota limit reached): x")).toBe("has reached its usage limit");
    expect(isOverload("The plan does not match the schema")).toBe(false);
  });

  it("offers only fast text models, newest first", () => {
    expect(standIns(["gemini-2.5-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.5-flash", "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.8-flash-tts", "gemini-3.1-pro-preview", "gemini-3.1-flash-image"]))
      .toEqual(["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]);
  });

  it("keeps working without the list, and asks for it once", async () => {
    let asked = 0;
    const m = new GeminiModels(() => "k", (async () => (asked++, Response.json({ models: [{ name: "models/gemini-3.5-flash" }] }))) as never);
    await Promise.all([m.refresh(), m.refresh()]);
    await m.refresh();
    expect([asked, m.known()]).toEqual([1, ["gemini-3.5-flash"]]);
    const down = new GeminiModels(() => "k", (async () => { throw new Error("offline"); }) as never);
    await down.refresh();
    expect(down.known()).toEqual([]);
  });

  it("tells who takes over at the moment a model fails", async () => {
    const heard: [BrainAttempt["outcome"], string | null][] = [];
    const b = new Brain([{ provider: "gemini", modelId: "a" }, { provider: "gemini", modelId: "b" }], async (r) => {
      if (r.route.modelId === "a") throw new Error(BUSY);
      return { text: r.user.includes("REJECTED") ? '{"n":1}' : '{"n":2}' };
    });
    const r = await b.ask({ system: "", user: "u", schema: z.object({ n: z.number() }), signal: new AbortController().signal, check: (v) => ((v as { n: number }).n === 1 ? { value: 1 } : { problems: ["no"] }), onSetback: (a, next) => heard.push([a.outcome, next]) });
    expect(r).toMatchObject({ ok: true, route: "gemini/b" });
    expect(heard).toEqual([["failed", "gemini/b"], ["rejected", "gemini/b"]]);
  });
});

describe("streamed answers", () => {
  it("asks the chosen Gemini model, sends the shape, and passes text on as it comes", async () => {
    const heard: string[] = [];
    let url = "";
    let body = "";
    const r = await ask("gemini", async (u, init) => {
      url = u;
      body = String(init?.body);
      return sse({ candidates: [{ content: { parts: [{ text: "hidden", thought: true }, { text: '{"a"' }] } }] }, { candidates: [{ content: { parts: [{ text: ":1}" }] }, finishReason: "STOP" }] });
    }, (t) => heard.push(t));
    expect(url).toContain("/gemini-3.5-flash:streamGenerateContent?alt=sse");
    expect(body).toContain("PLAN_SHAPE");
    expect([r.text, heard]).toEqual(['{"a":1}', ['{"a"', ":1}"]]);
  });

  it("does the same for Groq, and reports an answer that was cut off", async () => {
    const heard: string[] = [];
    const groq = (reason: string) => async (_u: string, init?: RequestInit) => {
      expect(String(init?.body)).toContain("PLAN_SHAPE");
      return sse({ choices: [{ delta: { content: "{" } }] }, { choices: [{ delta: { content: "}" }, finish_reason: reason }] });
    };
    expect((await ask("groq", groq("stop"), (t) => heard.push(t))).text).toBe("{}");
    expect(heard).toEqual(["{", "}"]);
    await expect(ask("groq", groq("length"), () => { })).rejects.toThrow(/cut off/);
  });
});

describe("plans for things people look at", () => {
  const plan: PlanDraft = {
    objective: "Portfolio", stack: [{ part: "Page", choice: "Plain HTML", reason: "No build step" }], decisions: [], contracts: [], launch: "node server.mjs",
    tasks: [{ id: "all", title: "Server", description: "Serve data", role: "general", files: ["server.mjs", "data.db", "portfolio.test.mjs"], dependsOn: [], contracts: [], acceptance: ["works"], complexity: "medium" }],
  };
  const env = { roles: DEFAULT_ROLES, employeeIds: [], goal: "Hey build me a portfolio app" };

  it("knows which goals need a page", () => {
    expect(["Hey build me a portfolio app", "Make a snake game", "a landing page"].map(wantsPage)).toEqual([true, true, true]);
    expect(["Build a CLI app", "Write slug.mjs exporting a function", "an API server for my app"].map(wantsPage)).toEqual([false, false, false]);
  });

  it("sends back a portfolio without a page, and repairs it on the last try", () => {
    expect(validatePlan(plan, { ...env, hasPage: false }).errors.join()).toMatch(/no task writes a page/);
    expect(validatePlan(plan, { ...env, hasPage: true }).errors).toEqual([]);
    const last = validatePlan(plan, { ...env, hasPage: false, settleOverlaps: true });
    expect(last.plan!.tasks[0]!.files).toEqual(["server.mjs", "portfolio.test.mjs", "public/index.html"]);
    expect(last.plan!.stack).toEqual(plan.stack);
  });
});
