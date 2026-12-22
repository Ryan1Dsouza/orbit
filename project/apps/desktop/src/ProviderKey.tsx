import { invoke } from "@tauri-apps/api/core";
import { useState } from "react";
import { errorText, type KeyStatus, type WorkerCall } from "./projectTypes";

export const KEY_PAGES: Record<string, { name: string; url: string }> = {
  groq: { name: "Groq", url: "https://console.groq.com/keys" },
  gemini: { name: "Gemini", url: "https://aistudio.google.com/apikey" },
};

/** The host checks the key, keeps it in the system credential store and never hands it back. */
export const connectProvider = (provider: string, key: string, baseUrl?: string) =>
  invoke<{ ok: boolean; detail: string }>("connect_provider", { provider, key, baseUrl: baseUrl ?? null });
export const disconnectProvider = (provider: string) => invoke<Record<string, KeyStatus>>("disconnect_provider", { provider });

/** Connect, check, replace or remove the API key of one cloud provider. */
export function ProviderKey({ provider, status, inTauri, call, onChanged }: {
  provider: string; status: KeyStatus; inTauri: boolean; call: WorkerCall; onChanged: (connected: boolean) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const page = KEY_PAGES[provider]!;

  const act = async (work: () => Promise<{ ok: boolean; text: string }>) => {
    setBusy(true);
    setNote(null);
    try {
      setNote(await work());
    } catch (err) {
      setNote({ ok: false, text: errorText(err) });
    } finally {
      setBusy(false);
    }
  };
  const connect = () => act(async () => {
    const r = await connectProvider(provider, key.trim());
    if (r.ok) {
      setKey("");
      setOpen(false);
      await onChanged(true);
    }
    return { ok: r.ok, text: r.detail };
  });
  const check = () => act(async () => {
    const r = await call<{ ok: boolean; detail: string }>("keys.verify", { provider });
    await onChanged(false);
    return { ok: r.ok, text: r.detail };
  });
  const disconnect = () => act(async () => {
    const after = (await disconnectProvider(provider))[provider];
    await onChanged(false);
    return { ok: true, text: after?.configured ? "Removed. Relay still finds a key in its .env file or the system environment." : "Disconnected. The key was removed from this computer." };
  });

  if (!inTauri) return status.verified ? null : <p className="hint">{status.configured ? "Check this key" : `Connect ${page.name}`} in the Relay desktop app.</p>;
  return (
    <div>
      <div className="run-row">
        <button type="button" className={status.configured ? "btn" : "btn btn-primary"} disabled={busy} aria-expanded={open} onClick={() => setOpen(!open)}>{status.configured ? "Replace key" : `Connect ${page.name}`}</button>
        {status.configured && !status.verified && <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void check()}>{busy ? "Checking…" : "Check connection"}</button>}
        {status.source === "stored" && <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void disconnect()}>Disconnect</button>}
      </div>
      {open && (
        <form onSubmit={(e) => { e.preventDefault(); void connect(); }}>
          <p className="hint">Create a key at <code>{page.url}</code> <button type="button" className="btn btn-ghost" onClick={() => void navigator.clipboard.writeText(page.url).then(() => setCopied(true))}>{copied ? "Copied" : "Copy link"}</button></p>
          <div className="run-row">
            <label className="grow">{page.name} API key<input className="input" type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} /></label>
            <button type="submit" className="btn btn-primary" disabled={busy || !key.trim()}>{busy ? "Checking…" : "Connect"}</button>
          </div>
          <p className="hint">Relay checks the key without sending a prompt, then keeps it in this computer's credential store. When this model works on a task, your goal and the code it needs go to {page.name}.</p>
        </form>
      )}
      {note && <div className={`notice ${note.ok ? "notice-ok" : "notice-warn"}`} role="status">{note.text}</div>}
    </div>
  );
}
