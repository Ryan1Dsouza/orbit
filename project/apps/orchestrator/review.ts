import { z } from "zod";
import { describeContract, type Contract } from "./projectPlan.js";

export const FindingSchema = z.object({
  severity: z.enum(["blocking", "minor"]),
  file: z.string(),
  problem: z.string(),
  /** The code or the agreed line that proves it. */
  evidence: z.string(),
});
export type Finding = z.infer<typeof FindingSchema>;
export const ReviewSchema = z.object({ findings: z.array(FindingSchema).max(12) });

export function reviewPrompt(c: {
  goal: string; requirements: readonly string[]; contracts: readonly Contract[]; diff: string;
  /** What an earlier round sent back. */ earlier: readonly Finding[];
}): { system: string; user: string } {
  return {
    system: [
      "You review a teammate's finished change. The tests already pass. Report only defects you can prove from the change below.",
      'severity "blocking": normal use fails, crashes, hangs or loses data; something the goal asks for is missing; the page tells people something happened that the code does not do, such as "message sent" when it is only kept in the browser; or an answer differs from the contract. Quote the contract or the code in evidence.',
      'severity "minor": everything else, such as hardening, limits, style and unusual input.',
      c.earlier.length ? "This is a second look. Report an earlier finding again only if it is still there. A new blocking finding is allowed only if the repair caused it." : "At most five findings. An empty list is a good answer when nothing is wrong.",
      "Relay opens pages through a local web address, so a page may import .js and .mjs modules even when the goal wants no server. Do not report that file:// would block them.",
      'Answer with JSON only: {"findings":[{"severity","file","problem","evidence"}]}. Do not use any tools and do not praise.',
    ].join("\n"),
    user: [
      `GOAL: ${c.goal}`, ...c.requirements.map((r) => `REQUIREMENT: ${r}`), c.contracts.map(describeContract).join("\n\n"),
      ...(c.earlier.length ? [`EARLIER FINDINGS:\n${c.earlier.map((f) => `- ${f.file}: ${f.problem}`).join("\n")}`] : []),
      `THE CHANGE:\n${c.diff}`,
    ].join("\n\n"),
  };
}

export const describeFindings = (list: readonly Finding[]) =>
  list.length ? list.map((f) => `- ${f.severity === "blocking" ? "Must fix" : "Minor"}, ${f.file}: ${f.problem}${f.evidence ? ` (${f.evidence.slice(0, 240)})` : ""}`).join("\n") : "No problems found.";
