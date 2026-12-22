import { expect, it } from "vitest";
import { CLAUDE_REVIEW_PROMPT, claudeReviewLink, openClaudeReviewChat } from "./claudeDesktop.js";

it("links to a new Claude Desktop chat with the review message filled in", () => {
  const url = new URL(claudeReviewLink());
  expect([url.protocol, url.host, url.pathname]).toEqual(["claude:", "claude.ai", "/new"]);
  expect(url.searchParams.get("q")).toBe(CLAUDE_REVIEW_PROMPT);
});

it("does nothing where Claude Desktop has no link handler", () => {
  expect(openClaudeReviewChat("linux")).toBe(false);
});
