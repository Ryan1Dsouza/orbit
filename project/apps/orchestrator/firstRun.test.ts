import { expect, it } from "vitest";
import { DOWNLOADS, FirstRun } from "./firstRun.js";
import { linkCommand } from "./openLink.js";

const setup = (pull: string[], models: string[] = []) => {
  const fetchFn = (async (url: string) => (String(url).endsWith("/api/pull") ? (models.push("qwen3.5:4b"), new Response(pull.join("\n"))) : Response.json({ models: models.map((name) => ({ name, size: 1 })), version: "0" }))) as unknown as typeof fetch;
  return new FirstRun({ baseUrl: "http://127.0.0.1:11434", fetchFn, model: "qwen3.5:4b", hasGit: () => false });
};
const settled = async (f: FirstRun) => {
  for (let i = 0; i < 100; i++) {
    const n = await f.needs();
    if (n.download.state !== "running") return n;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("never finished");
};

it("says what is missing and downloads the model", async () => {
  const f = setup(['{"status":"pulling","total":100,"completed":40}', '{"status":"success"}']);
  expect(await f.needs()).toMatchObject({ git: false, ollama: true, model: false });
  expect([f.getModel().started, f.getModel().started]).toEqual([true, false]);
  expect(await settled(f)).toMatchObject({ model: true, download: { state: "idle", percent: 100 } });
});

it("does not call a stopped or refused download finished", async () => {
  for (const [lines, detail] of [[['{"status":"pulling"}'], /before it was complete/], [['{"error":"no space left"}'], /no space/]] as const) {
    const f = setup([...lines]);
    f.getModel();
    expect((await settled(f)).download).toMatchObject({ state: "failed", detail: expect.stringMatching(detail) });
  }
});

it("opens only the two download pages", () => {
  for (const url of Object.values(DOWNLOADS)) expect(linkCommand(url, "win32")!.args.at(-1)).toBe(url);
  expect(linkCommand(`${DOWNLOADS.git}/../evil`, "win32")).toBeNull();
});
