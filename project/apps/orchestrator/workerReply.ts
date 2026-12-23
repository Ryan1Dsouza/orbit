import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import vm from "node:vm";
import { sandboxHint } from "./sandbox.js";
import { isTestPath, ownsFile, type PlanTask } from "./projectPlan.js";
import { extractProposedFileEdits } from "./teamEngine.js";
import { validateRelPath, type PatchFileEdit } from "./workspace.js";

/**
 * What a worker may say back, and the checks its files must pass before anyone else sees them.
 * Everything here is deterministic; no model judges its own work.
 */

export interface WorkerReply {
  edits: PatchFileEdit[];
  rejectedPaths: string[];
  questions: string[];
  fileRequests: string[];
  blockers: string[];
  contractChanges: { contractId: string; change: string }[];
  decisions: string[];
}

const fenceFor = (file: string) => `\`\`\`${/\.(\w+)$/.exec(file)?.[1]?.replace(/^[cm]js$/, "js") ?? ""} path=${file}`;

const messageRules = `You may also use these single-line messages outside code blocks:
QUESTION: <one specific question>      (only if the contracts and files do not answer it)
NEED_FILE: <path>                      (to read another project file)
CONTRACT_CHANGE <contract id>: <what must change and why>
DECISION: <an implementation decision teammates should know>
BLOCKED: <what stops you>
If you must have an answer before you can write anything, send only the message.`;

/** For employees who work in the folder themselves. */
export const editRules = `Your current folder is your own copy of the project. Create and change the files directly with your file tools.
Do not run commands, install anything or use Git; Relay runs the tests. Do not repeat file contents in your reply.
When you are done, reply with one or two sentences about what you built.
${messageRules}`;

export const replyRules = (files: readonly string[]) => `Reply with every file you create or change, complete, each in its own fenced block. The first line of each block names the file, exactly like this:
${(files.some((f) => !f.includes("*")) ? files.filter((f) => !f.includes("*")) : ["folder/file.mjs"]).map((f) => `${fenceFor(f)}\n...whole file...\n\`\`\``).join("\n")}
${messageRules}`;

const LANGUAGE_FILES: Record<string, RegExp> = {
  html: /\.html?$/i, css: /\.css$/i, js: /\.[cm]?jsx?$/i, javascript: /\.[cm]?jsx?$/i, mjs: /\.[cm]?jsx?$/i,
  ts: /\.[cm]?tsx?$/i, typescript: /\.[cm]?tsx?$/i, json: /\.json$/i, md: /\.md$/i, markdown: /\.md$/i,
};
const PATH = String.raw`((?:[\w.@-]+\/)*[\w.@-]+\.[a-z0-9]{1,5})`;
const IN_FIRST_LINE = new RegExp(String.raw`^\s*(?:<!--|\/\/|\/\*+|#)\s*(?:file(?:name)?|path)?\s*[:=]?\s*${PATH}\s*(?:-->|\*\/)?\s*$`, "i");
const IN_LINE_ABOVE = new RegExp(String.raw`^\s*(?:#{1,6}\s+|[-*]\s+|\*\*|\d+[.)]\s+)*(?:file\s*:?\s*)?[\x60*]*${PATH}[\x60*]*\s*:?\s*[\x60*]*$`, "i");

/**
 * Models often write a complete file but label it with a comment or a heading instead of the fence.
 * Moves such a label into the fence. An unlabelled block is matched only when one owned file fits.
 */
function labelFences(text: string, owned: readonly string[]): string {
  const blocks = Array.from(text.matchAll(/```([^\r\n`]*)\r?\n([\s\S]*?)```/g));
  const languageOf = (info: string) => info.trim().split(/\s+/)[0]!.toLowerCase();
  return blocks.reduceRight((out, m) => {
    const [whole, info, body] = [m[0], m[1]!, m[2]!];
    if (/\b(?:path|file)=/.test(info)) return out;
    const above = text.slice(0, m.index).trimEnd().split(/\r?\n/).at(-1) ?? "";
    let label = IN_FIRST_LINE.exec(body.split(/\r?\n/, 1)[0]!)?.[1] ?? IN_LINE_ABOVE.exec(above)?.[1];
    if (!label) {
      const fits = LANGUAGE_FILES[languageOf(info)];
      const candidates = fits ? owned.filter((f) => !f.includes("*") && fits.test(f)) : [];
      const rivals = blocks.filter((b) => languageOf(b[1]!) === languageOf(info)).length;
      if (candidates.length === 1 && rivals === 1) label = candidates[0];
    }
    return label ? `${out.slice(0, m.index)}\`\`\`${languageOf(info)} path=${label}\n${body}\`\`\`${out.slice(m.index + whole.length)}` : out;
  }, text);
}

export function parseWorkerReply(text: string, rootDir: string, owned: readonly string[]): WorkerReply {
  const { edits, rejectedPaths } = extractProposedFileEdits(labelFences(text, owned), rootDir);
  const prose = text.replace(/```[\s\S]*?```/g, "");
  const lines = (re: RegExp) => Array.from(prose.matchAll(re), (m) => m[1]!.trim()).filter((s) => s.length > 2 && !s.startsWith("<"));
  return {
    edits,
    rejectedPaths,
    questions: lines(/^[ \t*-]*QUESTION:\s*(.+)$/gim).slice(0, 3),
    fileRequests: lines(/^[ \t*-]*NEED_FILE:\s*`?([^\s`]+)`?/gim).slice(0, 4),
    blockers: lines(/^[ \t*-]*BLOCKED:\s*(.+)$/gim).slice(0, 2),
    contractChanges: Array.from(prose.matchAll(/^[ \t*-]*CONTRACT_CHANGE\s+([\w-]+)\s*:\s*(.+)$/gim), (m) => ({
      contractId: m[1]!.toLowerCase(),
      change: m[2]!.trim(),
    })).slice(0, 2),
    decisions: lines(/^[ \t*-]*DECISION:\s*(.+)$/gim).slice(0, 4),
  };
}

const CODE = /\.[cm]?js$/i;
const IMPORT = /(?:^|\n)\s*(?:import|export)\s+(?:[^"';]*?\s+from\s+)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)|\brequire\(\s*["']([^"']+)["']\s*\)/g;

export function importsOf(source: string): string[] {
  return Array.from(source.matchAll(IMPORT), (m) => m[1] ?? m[2] ?? m[3]!).filter(Boolean);
}

/** Resolves a relative import to a project path, or null when no such file exists. */
function resolveImport(root: string, fromRel: string, spec: string): string | null {
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  const abs = path.join(root, target);
  return existsSync(abs) && statSync(abs).isFile() ? target : null;
}

const countOf = (source: string, re: RegExp) => (source.match(re) ?? []).length;
const TESTS = /\b(?:test|it)\s*\(/g;
const ASSERTS = /\b(?:assert\b[.\w]*|expect)\s*\(/g;

/** Tells the author what a rewrite left out, so it can be put back or replaced one for one. */
function droppedFrom(before: string, after: string): string {
  const names = (s: string) => Array.from(s.matchAll(/\b(?:test|it)\(\s*(["'`])(.*?)\1/g), (m) => m[2]!);
  const kept = new Set(names(after));
  const tests = names(before).filter((n) => !kept.has(n)).slice(0, 5);
  const left = after.split(/\r?\n/).map((l) => l.trim());
  let name = "";
  const lines: string[] = [];
  for (const line of before.split(/\r?\n/).map((l) => l.trim())) {
    name = names(line)[0] ?? name;
    if (!/^(?:await )?(?:assert|expect)\b/.test(line)) continue;
    const at = left.indexOf(line);
    if (at >= 0) left.splice(at, 1);
    else if (kept.has(name)) lines.push(`in "${name}": ${line.slice(0, 160)}`);
  }
  return [tests.length ? ` Missing tests: ${tests.map((t) => `"${t}"`).join(", ")}.` : "", lines.length ? ` Lines that are gone; put each back, or a corrected one in its place:\n${lines.slice(0, 8).join("\n")}` : ""].join("");
}

/**
 * Splits edits into those this task may write and those it may not. A test file may be corrected
 * but never thinned out, and assertions the project had before the run must all survive.
 */
export function screenEdits(
  root: string,
  task: Pick<PlanTask, "files">,
  edits: readonly PatchFileEdit[],
  originalTests: (relPath: string) => string | null,
  /** False while the current draft of the tests has never run, so replacing it hides nothing. */
  testsHaveRun = true,
): { accepted: PatchFileEdit[]; refused: { relPath: string; reason: string; ownership: boolean }[] } {
  const accepted: PatchFileEdit[] = [];
  const refused: { relPath: string; reason: string; ownership: boolean }[] = [];
  for (const edit of edits) {
    const refuse = (reason: string, ownership = false) => refused.push({ relPath: edit.relPath, reason, ownership });
    if (!ownsFile(task.files, edit.relPath)) {
      refuse(`is outside the files this task owns (${task.files.join(", ")})`, true);
      continue;
    }
    if (edit.newContent.includes("[REDACTED")) {
      refuse("contains a redaction marker instead of the real value");
      continue;
    }
    if (isTestPath(edit.relPath)) {
      const { absPath } = validateRelPath(root, edit.relPath);
      const before = existsSync(absPath) ? readFileSync(absPath, "utf8") : "";
      const [tests, had] = [countOf(edit.newContent, TESTS), countOf(before, TESTS)];
      if ((testsHaveRun || originalTests(edit.relPath) !== null) && (tests < had || countOf(edit.newContent, ASSERTS) < countOf(before, ASSERTS))) {
        refuse(`removes tests or assertions (it had ${had} tests, yours has ${tests}; ${countOf(before, ASSERTS)} assertions, yours has ${countOf(edit.newContent, ASSERTS)}). Keep every test and correct only what is wrong.${droppedFrom(before, edit.newContent)}`);
        continue;
      }
      if (/\b(?:test|it|describe)\.(?:skip|todo)\b|\bskip:\s*true/.test(edit.newContent)) {
        refuse("skips tests");
        continue;
      }
      const original = originalTests(edit.relPath);
      const lost = original
        ?.split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /\bassert\b.*\(|\bexpect\s*\(/.test(l))
        .find((l) => !edit.newContent.includes(l));
      if (lost) {
        refuse(`changes an assertion the project already had: ${lost.slice(0, 120)}`);
        continue;
      }
    }
    accepted.push(edit);
  }
  return { accepted, refused };
}

/** Test output with Node's own stack frames and bookkeeping removed, and paths made relative. */
export function describeTestFailure(root: string, output: string): string {
  const slashed = root.replace(/\\/g, "/");
  const encoded = slashed.replaceAll(" ", "%20");
  const lines = output
    .replaceAll(root + "\\", "")
    .replaceAll(`file:///${encoded}/`, "")
    .replaceAll(slashed + "/", "")
    .split(/\r?\n/)
    .filter((l) => l.trim() && !/node:internal|^\s*(?:generatedMessage|operator|diff|code: 'ERR_ASSERTION')|\(node:|^ℹ (?:suites|cancelled|skipped|todo|duration)/.test(l));
  // The summary list repeats each failure with its details, so the first list adds nothing.
  const details = lines.findIndex((l) => l.startsWith("✖ failing tests"));
  // A crash explains every "connection reset" after it, and Node prints it before the summary.
  const crashes = [...new Set(Array.from(lines.join("\n").matchAll(/^\S.*\.[cm]?js:\d+\n(?:.*\n){1,14}?Node\.js v.*$/gm), (m) => m[0].replace(/\nNode\.js v.*$/, "")))];
  // An error the program caught and reported is usually the cause behind a failed check. Test errors are indented or assertions.
  const reported = [...new Set(Array.from(lines.join("\n").matchAll(/^(?!AssertionError)(\w*Error: .*)\n\s+at .*?([\w./-]+\.[cm]?js):(\d+)/gm), (m) => (isTestPath(m[2]!) ? "" : `${m[1]} (${m[2]}:${m[3]})`)).filter(Boolean))];
  // The assertion itself says more than its message, and shows at a glance when the test is what is wrong.
  const failing = new Set<string>();
  for (const [, file, line] of lines.join("\n").matchAll(/([\w./\\-]+\.[cm]?js):(\d+):(?!1\b)\d+/g)) {
    try {
      const source = readFileSync(path.join(root, file!), "utf8").split(/\r?\n/)[Number(line) - 1]?.trim();
      if (source) failing.add(`${file!.replace(/\\/g, "/")}:${line}: ${source.slice(0, 200)}`);
    } catch {
      // Not a file of this project.
    }
  }
  const hint = sandboxHint(output);
  const text = [
    ...(hint ? [hint] : []),
    ...(crashes.length ? ["The program crashed. Fix this first; the failures below may only be its result:", ...crashes.slice(0, 3)] : []),
    ...(crashes.some((c) => /at (?:async )?Server\./.test(c)) ? ["An error thrown while answering a request was not caught, and that ends the whole server. Keep the throw, and put the body of the request handler in try/catch: answer 400 for a body that is not valid JSON, 500 for anything else."] : []),
    ...(reported.length && !crashes.length ? ["The program reported these errors while the tests ran. Fix them first; they are probably the cause:", ...reported.slice(0, 4)] : []),
    ...(!reported.length && !crashes.length && /^\s*500 !== [1-4]\d\d\s*$/m.test(output) ? ["The program answered 500, so it caught an error and hid it. Find what throws. In every catch block that answers 500, call console.error(err) first; the next run then shows the cause."] : []),
    ...(failing.size ? ["Failing lines:", ...[...failing].slice(0, 6)] : []),
    ...(details > 0 ? [...lines.filter((l) => /^ℹ (?:tests|pass|fail)/.test(l)), ...lines.slice(details)] : lines),
  ].join("\n");
  return text.length > 3_500 ? `${text.slice(0, 3_500)}\n(more failures not shown)` : text;
}

function usesProjectCode(root: string, rel: string, source: string): boolean {
  if (importsOf(source).some((s) => s.startsWith("."))) return true;
  return Array.from(source.matchAll(/["'`]([^"'`\n]*?[\w-]+\.[cm]?js)["'`]/g), (m) => m[1]!)
    .some((s) => !isTestPath(s) && [path.join(root, s), path.join(root, path.dirname(rel), s)].some((p) => existsSync(p)));
}

export interface FileCheck {
  problems: string[];
  /** True when every import in the task's test files already resolves, so its tests can run now. */
  testsRunnable: boolean;
  /** True when something these files import has not been written yet. */
  waiting: boolean;
}

/** Node points at the second declaration only. The first is what the author has to compare it with. */
function declaredTwice(stderr: string, source: string): string {
  const name = /Identifier '([\w$]+)' has already been declared/.exec(stderr)?.[1];
  if (!name) return "";
  const declares = new RegExp(`\\b(?:const|let|var|function|class|import)\\b[^=;(]*(?<![\\w$])${name.replaceAll("$", "\\$")}(?![\\w$])`);
  const at = source.split(/\r?\n/).flatMap((l, i) => (declares.test(l) ? [i + 1] : []));
  return `\n"${name}" is declared on lines ${at.join(", ")}. All cases of a switch share one scope: put the body of each case in its own braces, or declare the name once.`;
}

/** Scripts a page loads as ordinary scripts, where import, export and top-level await are errors. Compiled, never run. */
function pageScriptProblems(root: string, page: string): string[] {
  const html = readFileSync(path.join(root, page), "utf8");
  return Array.from(html.matchAll(/<script\b([^>]*)>/gi), (m) => m[1]!).flatMap((attrs) => {
    const src = /\bsrc\s*=\s*["']([^"'?#]+)/i.exec(attrs)?.[1];
    if (!src || /^(?:[a-z]+:)?\/\//i.test(src) || /\btype\s*=\s*["']?module/i.test(attrs)) return [];
    const rel = path.posix.join(path.posix.dirname(page.replace(/\\/g, "/")), src);
    if (rel.startsWith("..") || !existsSync(path.join(root, rel))) return [];
    try {
      new vm.Script(readFileSync(path.join(root, rel), "utf8"), { filename: rel });
      return [];
    } catch (err) {
      const where = String((err as Error).stack).split("\n")[0];
      return [`${page} loads ${rel}, but a browser cannot run it as an ordinary script: ${where} ${(err as Error).message}. The whole script would do nothing. Load it with <script type="module" src="${src}"></script>, or avoid import, export and await outside a function.`];
    }
  });
}

/** Files next to the page that its scripts need. Addresses that start with "/" belong to the server. */
function pageLoads(html: string): string[] {
  return Array.from(html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)).flatMap(([, attrs, body]) => {
    const src = /\bsrc\s*=\s*["']([^"'?#]+)/i.exec(attrs!)?.[1];
    if (src) return /^(?:[a-z]+:|\/)/i.test(src) ? [] : [src];
    return /\btype\s*=\s*["']?module/i.test(attrs!) ? importsOf(body!).filter((s) => s.startsWith(".")) : [];
  });
}

/** Names the file that was probably meant, such as text.mjs for text.mjs.js. */
function nearName(root: string, target: string): string {
  const meant = [target.replace(/\.[^./]+$/, ""), `${target}.mjs`, `${target}.js`, target.replace(/\.js$/, ".mjs"), target.replace(/\.mjs$/, ".js")].find((f) => f !== target && existsSync(path.join(root, f)) && statSync(path.join(root, f)).isFile());
  return meant ? ` The file is called ${meant}.` : "";
}

/** Static checks on a task's files: present, parseable, and importing only things that exist. */
export function checkFiles(
  root: string,
  task: PlanTask,
  changed: readonly string[],
  /** Files another unfinished task will provide. */
  comingLater: (relPath: string) => boolean,
): FileCheck {
  const problems: string[] = [];
  if (changed.length === 0) problems.push("You returned no file for this task.");
  for (const f of task.files) {
    if (!f.includes("*") && !existsSync(path.join(root, f))) problems.push(`Required file ${f} is missing.`);
  }
  const packages = new Set<string>(builtinModules);
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as Record<string, Record<string, string>>;
    for (const key of ["dependencies", "devDependencies"]) Object.keys(pkg[key] ?? {}).forEach((d) => packages.add(d));
  } catch {
    // No readable package.json; a changed one is reported below.
  }
  let waiting = false;
  for (const rel of changed) {
    const abs = path.join(root, rel);
    if (!existsSync(abs)) continue;
    const source = readFileSync(abs, "utf8");
    if (/\.html?$/i.test(rel)) {
      problems.push(...pageScriptProblems(root, rel));
      for (const spec of pageLoads(source)) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
        if (resolveImport(root, rel, spec) || target.startsWith("..")) continue;
        if (comingLater(target)) waiting = true;
        else problems.push(`${rel} loads "${spec}", but ${target} does not exist and nobody is creating it.${nearName(root, target)}`);
      }
    }
    if (rel.endsWith(".json")) {
      try {
        JSON.parse(source);
      } catch (err) {
        problems.push(`${rel} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }
    if (!CODE.test(rel)) continue;
    const syntax = spawnSync(process.execPath, ["--check", abs], { encoding: "utf8", timeout: 10_000, windowsHide: true });
    if (syntax.status !== 0 && syntax.stderr) {
      const useful = syntax.stderr.split(/\r?\n/).filter((l) => l.trim() && !/^\s+at |^Node\.js/.test(l));
      const hint = /reserved word|await is only valid/.test(syntax.stderr) && /\bawait\b/.test(useful.join("\n"))
        ? "\n\"await\" works only inside an async function: mark the function that contains it as async, and await its callers."
        : declaredTwice(syntax.stderr, source);
      problems.push(`${rel} does not parse:\n${useful.slice(0, 5).join("\n").replaceAll(root, ".")}${hint}`);
      continue;
    }
    // A test that builds its own copy of the feature passes without proving anything.
    if (isTestPath(rel) && !usesProjectCode(root, rel, source)) {
      problems.push(`${rel} never uses the project's own code. Import the real modules, or start the real program as a child process. Do not write a stand-in inside the test.`);
    }
    for (const spec of importsOf(source)) {
      if (spec.startsWith(".")) {
        if (resolveImport(root, rel, spec)) continue;
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
        if (comingLater(target)) waiting = true;
        else problems.push(`${rel} imports "${spec}", but ${target} does not exist and nobody is creating it.${nearName(root, target)}`);
      } else if (!spec.startsWith("node:") && !spec.startsWith("/") && !/^https?:/.test(spec)) {
        const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!;
        if (!packages.has(name)) problems.push(`${rel} imports the package "${name}", which this project does not have. Use Node.js built-in modules.`);
      }
    }
  }
  return { problems, waiting, testsRunnable: !waiting && changed.some(isTestPath) };
}

/**
 * Chooses the few project files a task needs, in order of relevance, within a character budget.
 * Files the task owns come first, then files they import, then what prerequisites produced.
 */
export function relevantFiles(
  files: readonly { relPath: string; preview: string }[],
  task: Pick<PlanTask, "files" | "title" | "description">,
  related: readonly string[],
  budget: number,
): { text: string; included: string[] } {
  const words = new Set(`${task.title} ${task.description}`.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3));
  const imported = new Set(
    files
      .filter((f) => ownsFile(task.files, f.relPath))
      .flatMap((f) =>
        importsOf(f.preview).filter((s) => s.startsWith(".")).map((s) => path.posix.normalize(path.posix.join(path.posix.dirname(f.relPath), s))),
      ),
  );
  const score = (rel: string) => {
    if (ownsFile(task.files, rel)) return 100;
    if (related.includes(rel)) return isTestPath(rel) ? 40 : 80;
    if (imported.has(rel)) return 70;
    if (rel === "package.json") return 60;
    return rel.toLowerCase().split(/[^a-z0-9]+/).filter((w) => words.has(w)).length * 10;
  };
  let left = budget;
  const included: string[] = [];
  const parts: string[] = [];
  for (const f of files.map((x) => ({ ...x, s: score(x.relPath) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s)) {
    const block = `--- ${f.relPath} ---\n${f.preview}`;
    if (block.length > left) continue;
    left -= block.length;
    included.push(f.relPath);
    parts.push(block);
  }
  return { text: parts.join("\n\n"), included };
}
