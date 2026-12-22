/**
 * Disposable synthetic fixtures for Stage 2. No project files are attached or read.
 * Rule matches project/docs/ROADMAP.md acceptance fixtures.
 */
export const SYNTHETIC_SHIPPING_REVIEW_PROMPT = [
  "SYNTHETIC FIXTURE (no repository files): Review this JavaScript helper for a shipping-policy rule.",
  "",
  "```js",
  "function freeShipping(totalCents, discountCents) {",
  "  return totalCents >= 5000;",
  "}",
  "```",
  "",
  "The discount rule is missing. Do NOT guess the policy. Briefly explain what is missing and ask for the approved discount rule before proposing the final fix. Reply in plain text only (no tool calls).",
].join("\n");

export const SYNTHETIC_SHIPPING_FOLLOWUP_PROMPT = [
  "Approved discount rule (integer cents): free shipping applies when `totalCents - discountCents >= 5000`.",
  "Check these cases and return the corrected `freeShipping(totalCents, discountCents)` function in plain text only (no tool calls):",
  "- (5000, 0) => true",
  "- (4999, 0) => false",
  "- (6000, 1500) => false",
  "- (5000, 5000) => false",
  "- (9999, 4999) => true",
].join("\n");
