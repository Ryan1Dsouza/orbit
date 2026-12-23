import { createHash } from "node:crypto";
import { z } from "zod";
import { DEFAULT_ROLES, describeContract, MAX_PLAN_TASKS, PlanDraftSchema, type Contract, type RoleDefinition } from "./projectPlan.js";

/**
 * Every prompt the Brain receives when planning or tracing a failure. The live Brain, the offline
 * plan request and the Kaggle benchmark are all built from here, so none of them can drift.
 */

export const PlanSizeSchema = z.object({
  userInterface: z.boolean(),
  server: z.boolean(),
  storage: z.boolean(),
  otherParts: z.array(z.string()),
});
export type PlanSize = z.infer<typeof PlanSizeSchema>;

/** Used when no Brain could size the goal. */
export const DEFAULT_TASK_LIMIT = 4;

/** Things models call "parts" that are really qualities of another part. */
export const NOT_A_PART = /test|doc|valid|respons|style|design/i;

/** One part needs one person. Otherwise allow one task per part and one for tests. */
export function taskLimit(size: PlanSize): number {
  const parts =
    [size.userInterface, size.server || size.storage].filter(Boolean).length +
    Math.min(size.otherParts.filter((x) => !NOT_A_PART.test(x)).length, 3);
  return parts <= 1 ? 1 : Math.min(parts + 1, MAX_PLAN_TASKS);
}

export interface GoalContext {
  goal: string;
  requirements: readonly string[];
  /** Existing files and installed packages. */
  facts: string;
}

export interface Prompt {
  system: string;
  user: string;
}

export function sizePrompt(c: GoalContext): Prompt {
  return {
    system: `Classify a software request. Mark a part true only if the request clearly needs it.
userInterface: people use it in a browser. server: a program answers HTTP requests. storage: data must survive a restart. otherParts: other large, separate parts the request names, usually none.
A function, module, script or bug fix needs none of these. Answer with JSON.`,
    user: `REQUEST: ${[c.goal, ...c.requirements].join("\n")}\n\n${c.facts.slice(0, 2_000)}`,
  };
}

export function planPrompt(
  c: GoalContext & {
    limit: number;
    memory?: string;
    roles?: readonly RoleDefinition[];
    /** Employee id and what is known about it. */
    employees: readonly string[];
    maxWorkers: number;
  },
): Prompt {
  const small = c.limit === 1;
  return {
    system: `You are the project manager of a software team and its technical lead. You choose how to build the goal and divide the work; you do not write code.
Answer with one JSON object matching the schema.

What a good plan says:
- "objective": two or three sentences on what the user will have at the end and what they can do with it.
- "stack": two to five technology choices. "part" is what it is for (Page, Style, Logic, Data, Server, Tests), "choice" names it, and "reason" says why it is the best fit for THIS goal compared with the obvious alternative. Never give "it is required" as the reason.
- "decisions": three to six choices about structure, data, look and behavior that the builders must follow, each specific to this goal. Do not repeat the rules below.
- Choose the simplest approach that fully works. A page that only shows things or computes in the browser needs no server. Data that one person keeps needs only localStorage. Use a server when data is shared between people or devices, or the goal asks for one.
- A short goal still deserves a complete result. Decide a sensible first version yourself and name its sections, features and example content in the task description, so that nobody has to guess. Say in "decisions" what you assumed.
- Something people open in a browser always needs an .html page.
- Never plan something that only pretends to work. Nothing here can send email, take payments or check a real login. For contact, plan visible contact details with a mailto: link, not a form that says a message was sent. When the page saves something only in the browser, it says so next to it; a page that saves nothing needs no such notice.

Rules Relay enforces:
- Every file has exactly one owner. Tasks that can run at the same time must own different files.
- "files" lists exact paths (preferred) or folder patterns such as "public/**".
- Give a task "dependsOn" only when it needs another task's finished files. An agreed contract is enough for a frontend and a backend to work at the same time.
- Tasks that run at the same time need a contract: the endpoints or exported functions between them, with exact names, inputs, outputs and errors, precise enough that neither side has to guess.
- Go through every action and every piece of information the goal mentions. Each one must be possible with the fields in the contract: anything a person can change needs an input field, and anything they see needs an output field. State each status code.
- Server code and the code that stores its data belong to the same task.
- Give each task the most specific role.
- List in "contracts" the id of every contract the task implements or uses.
- Some task must write automated tests as "*.test.mjs" files using node:test. Tests that need several parts depend on the tasks that build them.
- One test file is enough. Tests run in Node.js without a browser or DOM, so they check the server or modules, never clicks or layout.
- A task description has three to six short sentences: what to build, its parts, how it behaves, and how it should look. Keep every other text to one or two short sentences.
- Give two to five acceptance criteria per task. They must be checkable facts about this goal.
- Never list files that a program creates while it runs, such as databases, and no images or fonts.
- Do not add tasks for reviewing or running tests; Relay does both.
- Do not add parts the goal has no use for. Do not invent a server, page, README, health check or setup task.
- ${small ? "This is a small goal: exactly ONE task that owns every file, including its test file, no contracts, launch null. For a page that means the .html, a .css, the browser script and an .mjs module with the logic or content that the test can import." : `At most ${c.limit} tasks: one for each part that a different person would build, plus one for tests.`}
- Only Node.js built-in modules and packages already installed can be used. Nothing can be installed. Browser code is plain HTML, CSS and JavaScript. Use .mjs for server code.
- "launch" is "node <file>" when the result can be started, otherwise null.
${small ? "" : `
Example of a good division for "a bookmark manager" (yours must fit the actual goal): contract "bookmarks-api" lists GET /api/bookmarks, POST /api/bookmarks and DELETE /api/bookmarks/:id with exact JSON fields, status codes and the error shape {"error": string}. Task "backend" (role backend) owns server.mjs and store.mjs, dependsOn []. Task "frontend" (role frontend) owns public/index.html, public/app.js and public/style.css, dependsOn []. Both list contracts ["bookmarks-api"], so they run at the same time. Task "tests" (role tester) owns test/api.test.mjs, dependsOn ["backend"]. launch is "node server.mjs".`}`,
    user: [
      `GOAL: ${c.goal}`,
      c.requirements.length ? `ADDED REQUIREMENTS:\n${c.requirements.map((r) => `- ${r}`).join("\n")}` : "",
      c.facts,
      c.memory ?? "",
      `ROLES: ${(c.roles ?? DEFAULT_ROLES).filter((r) => r.id !== "reviewer").map((r) => `${r.id} (${r.brief})`).join("; ")}`,
      `EMPLOYEES: ${c.employees.join("; ") || "none available"}`,
      `Up to ${c.maxWorkers} employees can work at once.`,
    ].filter(Boolean).join("\n\n"),
  };
}

export const RepairSchema = z.object({ taskId: z.string(), instruction: z.string() });

export function repairPrompt(c: {
  contracts: readonly Contract[];
  tasks: readonly { id: string; files: readonly string[] }[];
  code: string;
  failure: string;
}): Prompt {
  return {
    system:
      "You are the project manager. The combined project failed. Find the single task whose files must change and say exactly what to change. The contract decides who is right: if a test contradicts the contract, the test is wrong; otherwise the code is wrong. If a program crashed, the cause is the crashed line. Tests pass a free port in the PORT variable, so port numbers are never the cause. Answer with JSON.",
    user: [
      c.contracts.map(describeContract).join("\n\n"),
      `TASKS:\n${c.tasks.map((t) => `- ${t.id}: ${t.files.join(", ")}`).join("\n")}`,
      c.code,
      c.failure,
    ].join("\n\n"),
  };
}

/** Added to the prompt when an answer was rejected. */
export const correction = (problems: readonly string[]) =>
  `\n\nYOUR PREVIOUS ANSWER WAS REJECTED. Fix every problem and answer again in full:\n${problems.map((p) => `- ${p}`).join("\n")}`;

export const PLAN_TOKENS = 4_000;
export const SIZE_TOKENS = 200;
export const REPAIR_TOKENS = 500;
export const PLAN_TRIES = 3;

/** Changes whenever the schema or any prompt does, so an outdated notebook or report is recognised. */
export function planFormatId(): string {
  const sample = { goal: "g", requirements: ["r"], facts: "f" };
  const parts = [
    z.toJSONSchema(PlanDraftSchema), z.toJSONSchema(PlanSizeSchema), z.toJSONSchema(RepairSchema), sizePrompt(sample),
    [1, 3].map((limit) => planPrompt({ ...sample, limit, employees: ["e"], maxWorkers: 2 })),
    repairPrompt({ contracts: [], tasks: [], code: "", failure: "" }), correction(["p"]), MAX_PLAN_TASKS,
  ];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}
