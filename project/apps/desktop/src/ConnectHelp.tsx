const GUIDES = {
  claude: {
    app: "Claude Desktop",
    tool: "relay-reviewer",
    copy: "Copy least-privilege reviewer config",
    add: "In Claude Desktop, open Settings, Developer, Edit Config. Add the relay-reviewer entry next to any tools already there, and save.",
    load: "Fully quit Claude Desktop from its icon near the clock, then open it again.",
    prompt: "Use the relay-reviewer tools to list pending Relay reviews, review the newest one, and submit your findings.",
  },
  editor: {
    app: "Antigravity",
    tool: "relay-ide",
    copy: "Copy Antigravity MCP config preview",
    add: "In Antigravity's settings, find Installed MCP Servers and click Open MCP Config. Add the relay-ide entry next to any tools already there, and save.",
    load: "On the same page, click Refresh MCP servers and check that relay-ide is turned on.",
    prompt: "Use the relay-ide tools to list the pending Relay tasks, read the task brief, and submit your code as a proposal. Do not edit any files directly.",
  },
} as const;

/** Setup and test steps for an app that connects to Relay by itself. */
export function ConnectHelp({ kind, copied, onCopy, onOpenTeam }: { kind: keyof typeof GUIDES; copied: boolean; onCopy: (text: string) => void; onOpenTeam: () => void }) {
  const g = GUIDES[kind];
  return (
    <details className="connect-help">
      <summary>How to connect and test</summary>
      <strong>Connect {g.app} once</strong>
      <ol>
        <li>Open the <button type="button" className="link-btn" onClick={onOpenTeam}>Team page</button>, then "Quick changes, Claude Desktop and command-line tools". Click "{g.copy}".</li>
        <li>{g.add}</li>
        <li>{g.load}</li>
      </ol>
      <strong>Test it</strong>
      <ol>
        <li>Click "Try with an example" here.</li>
        <li>{kind === "claude" ? "Claude Desktop opens with this message ready. Press Send" : `Send this in a new ${g.app} chat`}, and allow {g.tool} if it asks:
          <code>{g.prompt}</code>
          <button type="button" className="btn" onClick={() => onCopy(g.prompt)}>{copied ? "Copied" : "Copy message"}</button>
        </li>
        <li>Come back and click Refresh. It should say 1 received.</li>
      </ol>
    </details>
  );
}
