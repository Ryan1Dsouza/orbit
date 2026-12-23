import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { describeContract, isTestPath, type Contract } from "./projectPlan.js";

/** One failing check, with the whole test around it. */
export interface FailingTest { file: string; line: number; check: string; test: string }

const START = /^(\s*)(?:test|it)(?:\.\w+)?\(/;

/** Reads the failing checks named in describeTestFailure's text. One for each test: the first is what stopped it. */
export function failingTests(root: string, failure: string): FailingTest[] {
  const found = new Map<string, FailingTest>();
  for (const [, file, no] of failure.matchAll(/^([\w./-]+\.[cm]?js):(\d+): /gm)) {
    if (!isTestPath(file!)) continue;
    let lines: string[];
    try {
      lines = readFileSync(path.join(root, file!), "utf8").split(/\r?\n/);
    } catch {
      continue;
    }
    const at = Number(no) - 1;
    let from = at;
    while (from >= 0 && !START.test(lines[from]!)) from -= 1;
    // A failure in a shared helper says nothing about what one test asks for.
    if (from < 0) continue;
    const indent = START.exec(lines[from]!)![1]!;
    let to = /\}\);?\s*$/.test(lines[from]!) && at === from ? from : from + 1;
    while (to < lines.length - 1 && !(to >= at && lines[to]!.startsWith(`${indent}}`))) to += 1;
    if (to - from > 80 || lines.slice(from + 1, at).some((l) => l.startsWith(`${indent}}`))) continue;
    const key = `${file}:${from}`;
    const before = found.get(key);
    if (!before || before.line > at + 1) found.set(key, { file: file!, line: at + 1, check: lines[at]!.trim(), test: lines.slice(from, to + 1).join("\n") });
  }
  return [...found.values()].slice(0, 3);
}

// The order matters: a small model decides better after it has written down both sides.
export const TestCheckSchema = z.object({
  agreed: z.string(),
  checked: z.string(),
  verdict: z.enum(["matches", "contradicts", "not_agreed"]),
});
export type TestCheck = z.infer<typeof TestCheckSchema>;

/** Asks only whether a check follows from the contract. The failure itself is left out, because it invites blaming the code. */
export function testCheckPrompt(contracts: readonly Contract[], requirements: readonly string[], t: FailingTest): { system: string; user: string } {
  return {
    system: [
      "You check one line of a test against the contract the team agreed. You do not judge the program and you do not know whether it works.",
      "agreed: quote what the contract says about exactly the request this test makes (same method and path) and the value the line looks at. Mind the difference between one object and an array of objects.",
      "checked: what the line requires that value to be.",
      'verdict: "matches" if a program that follows the contract passes the line, "contradicts" if a program that follows the contract fails it, "not_agreed" if the contract does not say.',
      "Answer with JSON.",
    ].join("\n"),
    user: [contracts.map(describeContract).join("\n\n"), ...requirements.map((r) => `REQUIREMENT: ${r}`), `TEST in ${t.file}:\n${t.test}`, `THE LINE TO CHECK:\n${t.check}`].join("\n\n"),
  };
}
