import { useState } from "react";
import { errorText, type Employee, type WorkerCall } from "./projectTypes";
import type { ClaudeDesktopMcpStatus } from "./types";

interface CliStatus { installed: boolean; signedIn: boolean | null }

const CLI: Record<string, { name: string; install: string; signIn: string; account: string }> = {
  codex: { name: "Codex", install: "npm install -g @openai/codex", signIn: "codex login", account: "ChatGPT or OpenAI" },
  "claude-code": { name: "Claude Code", install: "npm install -g @anthropic-ai/claude-code", signIn: "claude auth login", account: "Claude" },
};
const MCP: Record<string, { name: string; entry: string; reload: string; use: string }> = {
  "claude-desktop": { name: "Claude Desktop", entry: "relay-reviewer", reload: "Quit Claude Desktop fully, then open it again.", use: "Share a change on the Tasks page, then ask Claude Desktop to review what is waiting in Relay." },
  antigravity: { name: "Antigravity", entry: "relay-ide", reload: "In the agent panel, open MCP Servers and press Refresh.", use: "Share your goal on the Tasks page, then ask the agent in Antigravity to pick up the Relay task." },
};
export const hasSetup = (e: Employee) => e.provider in CLI || e.provider in MCP || e.provider === "opencode";

function Copy({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return <button type="button" className="btn" onClick={() => void navigator.clipboard.writeText(text).then(() => setDone(true))}>{done ? "Copied" : label}</button>;
}
const Command = ({ text }: { text: string }) => <span className="run-row"><code>{text}</code><Copy text={text} /></span>;

/** Explains how to connect a model that has no API key, and turns it on. */
export function ToolSetup({ employee: e, allowPaid, inTauri, call, onTurnOn }: {
  employee: Employee; allowPaid: boolean; inTauri: boolean; call: WorkerCall; onTurnOn: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cli, setCli] = useState<CliStatus | null>(null);
  const [mcp, setMcp] = useState<{ path: string | null; added: boolean; entry: string } | null>(null);
  const tool = CLI[e.provider];
  const app = MCP[e.provider];

  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const check = () => act(async () => {
    if (tool) return setCli((await call<Record<string, CliStatus>>("employees.cliStatus"))[e.provider] ?? null);
    if (!app) return;
    const seen = e.provider === "claude-desktop"
      ? (await call<{ claudeDesktopMcp: ClaudeDesktopMcpStatus }>("ide.agents")).claudeDesktopMcp.configPreview
      : await call<{ globalConfigPath: string | null; configuredInFile: boolean; mergedConfigPreviewJson: string }>("ide.configPreview");
    if (!seen) throw new Error(`${app.name} was not found on this computer.`);
    // Only Relay's own entry: the full file can hold other servers and hidden tokens.
    const entry = (JSON.parse(seen.mergedConfigPreviewJson) as { mcpServers: Record<string, unknown> }).mcpServers[app.entry];
    setMcp({ path: "configPath" in seen ? seen.configPath : seen.globalConfigPath, added: seen.configuredInFile, entry: `"${app.entry}": ${JSON.stringify(entry, null, 2)}` });
  });
  const toggle = () => {
    if (!open) void check();
    setOpen(!open);
  };
  const problem = error && <div className="notice notice-warn" role="alert">{error}</div>;

  if (e.provider === "opencode") {
    return e.enabled ? null : <div><button type="button" className="btn" disabled={busy} onClick={() => void act(onTurnOn)}>Turn on</button>{problem}</div>;
  }
  if (tool) {
    const on = e.enabled && allowPaid;
    return (
      <div>
        <button type="button" className={on ? "btn" : "btn btn-primary"} aria-expanded={open} onClick={toggle}>{on ? "Connection" : `Connect ${tool.name}`}</button>
        {open && (
          <div className="notice">
            <ol>
              <li>{cli?.installed ? `${tool.name} is installed.` : cli ? <>Install it. Run this in a terminal: <Command text={tool.install} /></> : error ? "Relay could not check this tool." : "Checking…"}</li>
              {cli?.installed && <li>{cli.signedIn ? "You are signed in." : <>Sign in with your {tool.account} account. Run this in a terminal: <Command text={tool.signIn} /></>}</li>}
              {cli?.installed && cli.signedIn && <li>{on ? "It is on and can join your team." : `Turn it on. It uses your ${tool.account} plan or credit and may cost money.`}</li>}
            </ol>
            <div className="run-row">
              {cli?.installed && cli.signedIn && !on && (inTauri || allowPaid
                ? <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void act(async () => {
                  if (!allowPaid) await call("employees.settings", { allowPaid: true });
                  await onTurnOn();
                })}>{allowPaid ? "Turn on" : "Allow paid models and turn on"}</button>
                : <span className="hint">Turn it on in the Relay desktop app.</span>)}
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void check()}>{busy ? "Checking…" : "Check again"}</button>
            </div>
            <p className="hint">You sign in to {tool.name} itself. Relay never sees your password.</p>
            {problem}
          </div>
        )}
      </div>
    );
  }
  if (!app) return null;
  return (
    <div>
      <button type="button" className="btn" aria-expanded={open} onClick={toggle}>Set up {app.name}</button>
      {open && (
        <div className="notice">
          {mcp ? (mcp.added
            ? <p>Relay is already in {app.name}'s settings. {app.use}</p>
            : <ol>
              <li>Make a copy of this file, then open it: <Command text={mcp.path ?? "No settings file was found."} /></li>
              <li>Add this inside "mcpServers". Keep the other entries and put a comma between them. <pre><code>{mcp.entry}</code></pre><Copy text={mcp.entry} label="Copy Relay's entry" /></li>
              <li>{app.reload}</li>
              <li>{app.use}</li>
            </ol>) : !error && <p>Checking…</p>}
          {problem}
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void check()}>{busy ? "Checking…" : "Check again"}</button>
        </div>
      )}
    </div>
  );
}
