import { useEffect, useState } from "react";
import { connectProvider } from "./ProviderKey";
import { errorText, type BrainSettings, type WorkerCall } from "./projectTypes";

const LOCAL_ENDPOINT = "http://localhost:11434/v1";
const modelsUrl = (base: string) => `${base.trim().replace(/\/chat\/completions\/?$|\/+$/, "")}/models`;
const isWebAddress = (s: string) => /^https?:\/\/[^\s/]+/i.test(s.trim());

function AddressRow({ name, address, open, what, inTauri }: { name: string; address: string; open: string; what: string; inTauri: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="address-row">
      <div>
        <strong>{name}</strong>
        <code>{address}</code>
        <p className="hint">{what}</p>
      </div>
      {inTauri
        ? <button type="button" className="btn" onClick={() => void navigator.clipboard.writeText(open).then(() => setCopied(true))}>{copied ? "Copied" : "Copy link"}</button>
        : <a className="btn" href={open} target="_blank" rel="noreferrer">Open</a>}
    </div>
  );
}

/** Where the models live, and the optional larger planner on a server the user runs. */
export function EndpointSettings({ call, connected, inTauri, onSaved }: { call: WorkerCall; connected: boolean; inTauri: boolean; onSaved: (url: string, model: string) => void }) {
  const [url, setUrl] = useState("");
  const [model, setModel] = useState("qwen3-32b");
  const [key, setKey] = useState("");
  const [skipThinking, setSkipThinking] = useState(true);
  const [seconds, setSeconds] = useState(180);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!connected) return;
    let gone = false;
    void call<{ settings: BrainSettings }>("brain.get").then(({ settings }) => {
      const own = settings.customEndpoint;
      if (gone || !own) return;
      setUrl(own.baseUrl);
      setModel(own.modelId);
      setSkipThinking(own.disableThinking ?? false);
      setSeconds(settings.routes.find((r) => r.provider === "custom-openai")?.timeoutSeconds ?? 180);
    }).catch((err: unknown) => { if (!gone) setNote({ ok: false, text: errorText(err) }); });
    return () => { gone = true; };
  }, [call, connected]);

  const save = async () => {
    setBusy(true);
    setNote(null);
    try {
      if (key.trim()) {
        const k = await connectProvider("custom-openai", key.trim(), url.trim());
        if (!k.ok) return setNote({ ok: false, text: `Nothing was saved. ${k.detail}` });
        setKey("");
      }
      const route = { provider: "custom-openai", modelId: model.trim(), timeoutSeconds: seconds };
      await call("brain.save", { routes: [route], customEndpoint: { baseUrl: url.trim(), modelId: model.trim(), label: "Your endpoint", disableThinking: skipThinking } });
      onSaved(url.trim(), model.trim());
      const r = await call<{ structuredOutput: boolean; latencyMs: number; detail: string }>("brain.test", route);
      setNote(r.structuredOutput
        ? { ok: true, text: `Saved. ${model.trim()} answered correctly in ${(r.latencyMs / 1000).toFixed(1)} s and is now your planner.` }
        : { ok: false, text: `Saved, but the test question failed. Local Qwen is the backup until it works. Reason: ${r.detail}` });
    } catch (err) {
      setNote({ ok: false, text: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="drawer-section">
        <h3>Addresses on this computer</h3>
        <AddressRow inTauri={inTauri} name="Local model (Ollama)" address={LOCAL_ENDPOINT} open={modelsUrl(LOCAL_ENDPOINT)} what="Already connected, no setup needed. The link lists your installed models." />
        {import.meta.env.DEV && <AddressRow inTauri={inTauri} name="Relay in your browser" address="http://localhost:1420" open="http://localhost:1420" what="Works while Relay is running from its project folder." />}
      </div>

      <form className="drawer-section" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <h3>Bigger planner, such as Qwen3 32B</h3>
        <p className="hint">Optional. Paste the address of a server that runs the model: LM Studio, vLLM, or a hosted one. It must start with https://, or http://localhost.</p>
        <label className="field">Address<input className="input" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://your-server/v1" /></label>
        <label className="field">Model name<input className="input" value={model} onChange={(e) => setModel(e.target.value)} placeholder="qwen3-32b" /></label>
        {inTauri
          ? <label className="field">API key, if the server needs one<input className="input" type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} placeholder="Leave empty to keep the current one" /></label>
          : <p className="hint">If the server needs a key, add it in the Relay desktop app.</p>}
        <details>
          <summary className="hint">More options</summary>
          <label className="field">Seconds to wait for an answer<input className="input" type="number" min={10} max={180} value={seconds} onChange={(e) => setSeconds(Number(e.target.value))} /></label>
          <label className="hint"><input type="checkbox" checked={skipThinking} onChange={(e) => setSkipThinking(e.target.checked)} /> Answer directly, without a long thinking step</label>
        </details>
        <div className="run-row">
          <button type="submit" className="btn btn-primary" disabled={!connected || busy || !isWebAddress(url) || !model.trim()}>{busy ? "Testing…" : "Save and test"}</button>
          {isWebAddress(url) && !inTauri && <a className="btn" href={modelsUrl(url)} target="_blank" rel="noreferrer">Open its model list</a>}
        </div>
        {note && <div className={`notice ${note.ok ? "notice-ok" : "notice-warn"}`} role="status">{note.text}</div>}
        <details>
          <summary className="hint">Is your 32B model running on Kaggle?</summary>
          <p className="hint">A Kaggle notebook has no address that Relay can call, so it cannot be a live planner. You can still use its plans: start a team run, then open “Use a plan from a model Relay cannot reach” under the proposed plan.</p>
        </details>
      </form>
    </>
  );
}
