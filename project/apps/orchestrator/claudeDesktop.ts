import { spawn } from "node:child_process";
import path from "node:path";

export const CLAUDE_REVIEW_PROMPT = "Use the relay-reviewer tools to list pending Relay reviews, review the newest one, and submit your findings.";

/** Claude Desktop's own link for a new chat. It fills in the message; only the user can send it. */
export const claudeReviewLink = () => `claude://claude.ai/new?q=${encodeURIComponent(CLAUDE_REVIEW_PROMPT)}`;

/** Opens the fixed link above with the system's handler. Nothing from a project is put in it. */
export function openClaudeReviewChat(platform: NodeJS.Platform = process.platform): boolean {
  const command = platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "explorer.exe") : platform === "darwin" ? "/usr/bin/open" : null;
  if (!command) return false;
  const child = spawn(command, [claudeReviewLink()], { detached: true, stdio: "ignore", shell: false });
  child.on("error", () => { });
  child.unref();
  return true;
}
