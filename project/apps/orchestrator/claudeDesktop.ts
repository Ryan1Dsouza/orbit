import { openLink } from "./openLink.js";

export const CLAUDE_REVIEW_PROMPT = "Use the relay-reviewer tools to list pending Relay reviews, review the newest one, and submit your findings. Then call relay_wait_for_next_review and do what it says until it tells you the review is finished.";

/** Claude Desktop's own link for a new chat. It fills in the message; only the user can send it. */
export const claudeReviewLink = () => `claude://claude.ai/new?q=${encodeURIComponent(CLAUDE_REVIEW_PROMPT)}`;

/** Opens the fixed link above with the system's handler. Nothing from a project is put in it. */
export function openClaudeReviewChat(platform: NodeJS.Platform = process.platform): boolean {
  return openLink(claudeReviewLink(), platform);
}
