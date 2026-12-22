import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KAGGLE_DIR, kaggleFiles } from "./kaggleTools.js";
import { benchmarkRequest, judgeBenchmark, readReport } from "./planExchange.js";
import { taskLimit } from "./planPrompt.js";

const python = ["python3", "python"].find((p) => spawnSync(p, ["-c", "import sys; sys.exit(sys.version_info < (3, 9))"]).status === 0);
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((f) => f()));
const tempDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "relay-kaggle-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const LIBRARY = {
  objective: "Temperature conversion", decisions: [], contracts: [], launch: null,
  tasks: [{
    id: "convert", title: "Conversion", description: "Write the module and its tests.", role: "general", files: ["convert.mjs", "convert.test.mjs"],
    dependsOn: [], contracts: [], acceptance: ["100 C is 212 F"], complexity: "small", employeeId: null,
  }],
};
const SMALL = { userInterface: false, server: false, storage: false, otherParts: ["Tests"] };

/** An OpenAI-compatible server with scripted answers. */
async function modelServer(answer: (body: any, n: number) => unknown, key = "") {
  const seen: any[] = [];
  const server = http.createServer(async (req, res) => {
    const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (key && req.headers.authorization !== `Bearer ${key}`) return send(401, { error: "no" });
    if (req.url === "/v1/models") return send(200, { data: [{ id: "qwen3-32b" }] });
    if (req.url !== "/v1/chat/completions") return send(404, {});
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    seen.push(body);
    const reply = answer(body, seen.length);
    send(200, { choices: [{ finish_reason: "stop", message: { content: typeof reply === "string" ? reply : JSON.stringify(reply) } }], usage: { prompt_tokens: 100, completion_tokens: 50 } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanup.push(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

function runBenchmark(env: Record<string, string>): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(python!, [path.join(KAGGLE_DIR, "benchmark.py")], { env: { ...process.env, PYTHONIOENCODING: "utf-8", ...env } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
  });
}

describe("Kaggle files", () => {
  it("are generated from Relay's current planning code (run `pnpm kaggle:export` when this fails)", () => {
    for (const [name, text] of Object.entries(kaggleFiles(KAGGLE_DIR))) {
      expect(readFileSync(path.join(KAGGLE_DIR, name), "utf8").replace(/\r\n/g, "\n") === text, name).toBe(true);
    }
  });

  it.skipIf(!python)("hold valid Python and pass the server cache checks", () => {
    const notebook = JSON.parse(readFileSync(path.join(KAGGLE_DIR, "relay-brain.ipynb"), "utf8"));
    const code = notebook.cells.filter((c: any) => c.cell_type === "code").map((c: any) => c.source.join("").replace(/^%%writefile.*\n/, ""));
    const compiled = spawnSync(python!, ["-c", "import json,sys\nfor s in json.load(sys.stdin): compile(s,'cell','exec')"], { input: JSON.stringify(code), encoding: "utf8" });
    expect(compiled.stderr).toBe("");
    const tests = spawnSync(python!, ["-B", "-m", "unittest", "test_inference_cache"], { cwd: KAGGLE_DIR, encoding: "utf8" });
    expect(tests.stderr).toMatch(/Ran 7 tests[\s\S]*OK/);
  });
});

describe.skipIf(!python)("Benchmark round trip", () => {
  it("asks with Relay's schema and prompts, corrects malformed answers and never records the key", async () => {
    const plans: unknown[] = [{ goalSummary: "old format", subtasks: [] }, LIBRARY];
    const { url, seen } = await modelServer((b) => ("userInterface" in b.response_format.json_schema.schema.properties ? SMALL : plans.shift()), "test-key-123");
    const out = tempDir();
    const r = await runBenchmark({ RELAY_BRAIN_URL: url, RELAY_BRAIN_API_KEY: "test-key-123", RELAY_BRAIN_CASES: "temperature-library", RELAY_BRAIN_OUT: out });
    expect(r.out).toContain("Saved");
    expect(r.code).toBe(0);
    const text = readFileSync(path.join(out, "relay-brain-report.json"), "utf8");
    expect(text + r.out).not.toContain("test-key-123");

    const request = benchmarkRequest();
    expect(seen[1].response_format.json_schema.schema).toEqual(request.schemas.plan);
    expect(seen[1].messages[0].content).toBe(request.systems.plan["1"]);
    expect(seen[2].messages[1].content).toContain("objective is missing");

    const [library, ...others] = judgeBenchmark(readReport(JSON.parse(text)));
    expect(library).toMatchObject({ verdict: "valid", firstTry: false, completionTokens: 150 });
    expect(others.every((v) => v.verdict === "missing")).toBe(true);
  });

  it("records an unanswered request as a timeout-style error instead of inventing a result", async () => {
    const out = tempDir();
    const r = await runBenchmark({ RELAY_BRAIN_URL: "http://127.0.0.1:9", RELAY_BRAIN_OUT: out });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("No model server answered");
  });

  it("computes the same task limit in Python and in Relay", () => {
    const sizes = [true, false].flatMap((userInterface) => [true, false].flatMap((server) => [true, false].flatMap((storage) =>
      [[], ["Unit Tests", "Documentation"], ["payments"], ["a", "b", "c", "d", "Responsive design"]].map((otherParts) => ({ userInterface, server, storage, otherParts })))));
    const script = "import json,sys,benchmark as b\nprint(json.dumps([b.task_limit({'error':None,'problems':[],'raw':json.dumps(s)},b.REQUEST['limits']) for s in json.load(sys.stdin)]))";
    const p = spawnSync(python!, ["-B", "-c", script], { cwd: KAGGLE_DIR, input: JSON.stringify(sizes), encoding: "utf8" });
    expect(JSON.parse(p.stdout)).toEqual(sizes.map(taskLimit));
  });
});

describe("Report validation", () => {
  const attempt = (raw: unknown) => ({ raw: JSON.stringify(raw), latencySeconds: 12.5, promptTokens: 900, completionTokens: 400, finishReason: "stop", error: null, problems: [] });
  const report = (raw: unknown, over: object = {}) => ({
    format: "relay-brain-report/1", formatId: benchmarkRequest().formatId, model: { id: "qwen3-32b" }, startedAt: "2026-12-22T00:00:00Z",
    cases: [{ id: "temperature-library", kind: "plan", taskLimit: 1, size: attempt(SMALL), attempts: [attempt(raw)] }], ...over,
  });

  it("judges a plan by Relay's own rules, not by the format check in Python", () => {
    const unknownDependency = { ...LIBRARY, tasks: [{ ...LIBRARY.tasks[0], dependsOn: ["nobody"] }] };
    const [v] = judgeBenchmark(readReport(report(unknownDependency)));
    expect(v!.verdict).toBe("invalid");
    expect(v!.problems.join(" ")).toContain("nobody");
  });

  it("separates a usable plan from one that misses what the goal needs", () => {
    const r = report(LIBRARY);
    r.cases[0]!.id = "tax-and-discount";
    const v = judgeBenchmark(readReport(r)).find((x) => x.id === "tax-and-discount");
    expect(v).toMatchObject({ verdict: "weak", problems: ["nobody owns the tax module", "nobody owns the discount module"] });
  });

  it("refuses old and outdated reports with a clear reason", () => {
    expect(() => readReport({ goalSummary: "x", subtasks: [] })).toThrow(/old plan format/);
    expect(() => readReport(report(LIBRARY, { formatId: "0000" }))).toThrow(/Copy the current/);
    expect(() => readReport({ hello: 1 })).toThrow(/not a Relay Brain report/);
  });

  it("asks for all seven kinds of planning work", () => {
    expect(benchmarkRequest().cases.map((c) => c.id)).toEqual([
      "temperature-library", "existing-project", "tax-and-discount", "task-manager", "notes-contract", "booking-order", "worker-failure",
    ]);
  });
});
