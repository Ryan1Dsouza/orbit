import { spawnSync } from "node:child_process";
import { probeOllama, type FetchLike } from "./ollama.js";
import { redactSecrets } from "./redact.js";

export const DOWNLOADS = { git: "https://git-scm.com/downloads/win", ollama: "https://ollama.com/download/windows" } as const;

export interface Needs { git: boolean; ollama: boolean; model: boolean; modelName: string; download: { state: "idle" | "running" | "failed"; percent: number; detail: string } }

/** What this computer still needs before a team can work, and the download of the local model. */
export class FirstRun {
  private download: Needs["download"] = { state: "idle", percent: 0, detail: "" };

  constructor(private readonly o: { baseUrl: string; fetchFn: FetchLike; model: string; hasGit?: () => boolean }) { }

  async needs(): Promise<Needs> {
    const git = this.o.hasGit ? this.o.hasGit() : spawnSync("git", ["--version"], { windowsHide: true, stdio: "ignore", timeout: 5_000 }).status === 0;
    const ollama = await probeOllama({ baseUrl: this.o.baseUrl, fetchFn: this.o.fetchFn });
    const model = ollama.reachable && ollama.models.some((m) => m.name === this.o.model);
    return { git, ollama: ollama.reachable, model, modelName: this.o.model, download: { ...this.download } };
  }

  /** Downloads the model through the user's own Ollama. Returns at once; `needs` shows how it is going. */
  getModel(): { started: boolean } {
    if (this.download.state === "running") return { started: false };
    this.download = { state: "running", percent: 0, detail: "" };
    void this.pull().then(
      () => (this.download = { state: "idle", percent: 100, detail: "" }),
      (err: unknown) => (this.download = { state: "failed", percent: 0, detail: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300) }),
    );
    return { started: true };
  }

  private async pull(): Promise<void> {
    const res = await this.o.fetchFn(`${this.o.baseUrl.replace(/\/$/, "")}/api/pull`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: this.o.model }) });
    if (!res.ok || !res.body) throw new Error(`Ollama answered ${res.status}.`);
    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    let rest = "";
    let finished = false;
    const take = (line: string) => {
      if (!line.trim()) return;
      const p = JSON.parse(line) as { status?: string; error?: string; total?: number; completed?: number };
      if (p.error) throw new Error(p.error);
      if (p.status === "success") finished = true;
      // The largest part is the model itself; the small ones after it must not move the bar back.
      if (p.total && p.completed) this.download.percent = Math.max(this.download.percent, Math.min(99, Math.floor((p.completed / p.total) * 100)));
    };
    for (;;) {
      const { done, value } = await reader.read();
      rest += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = rest.split("\n");
      rest = lines.pop()!;
      lines.forEach(take);
      if (done) break;
    }
    take(rest);
    if (!finished) throw new Error("The download stopped before it was complete. Try again; it continues where it stopped.");
  }
}
