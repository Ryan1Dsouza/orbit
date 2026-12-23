import { spawn } from "node:child_process";
import path from "node:path";

/** The program and arguments that open a link. Explorer is not used: it opens Documents for links with a query. */
export function linkCommand(url: string, platform: NodeJS.Platform = process.platform): { command: string; args: string[] } | null {
  if (!/^(claude:\/\/claude\.ai\/|http:\/\/localhost:\d+\/)/.test(url)) return null;
  if (platform === "win32") return { command: path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe"), args: ["url.dll,FileProtocolHandler", url] };
  return platform === "darwin" ? { command: "/usr/bin/open", args: [url] } : null;
}

/** Opens Claude Desktop or a page on this computer. Other links are refused. */
export function openLink(url: string, platform: NodeJS.Platform = process.platform): boolean {
  const c = linkCommand(url, platform);
  if (!c) return false;
  const child = spawn(c.command, c.args, { detached: true, stdio: "ignore", shell: false });
  child.on("error", () => { });
  child.unref();
  return true;
}
