import { describe, expect, it } from "vitest";
import { fileInReply, LiveFeed, planInWords, stepsInPlan, type AgentLive } from "./liveFeed.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("live feed", () => {
  it("shows the file being written, finished or not", () => {
    expect(fileInReply("Here it is\n```js path=a.mjs\nconst a = 1;\nconst b")).toEqual({ path: "a.mjs", content: "const a = 1;\nconst b" });
    expect(fileInReply("```js path=a.mjs\nconst a = 1;\n```\n```html path=web/b.html\n<p>")).toEqual({ path: "web/b.html", content: "<p>" });
    expect(fileInReply("no code yet")).toBeNull();
  });

  it("reads finished task titles from half a plan", () => {
    expect(stepsInPlan('{"contracts":[{"title":"API"}],"tasks":[{"id":"a","title":"Build \\"it\\""},{"id":"b","title":"Test i')).toEqual(['Build "it"']);
  });

  it("puts half a plan into words", () => {
    expect(planInWords('{"objective":"A portfolio","stack":[{"part":"Page","choice":"Plain HTML","reason":"nothing to install"}],"decisions":["One page","Dark mode"],"contracts":[{"title":"x","items":[{"name":"GET /a"}]}],"tasks":[{"title":"Build it","description":"Three sec')).toEqual([
      "Goal: A portfolio", "Use Plain HTML for page", "  because nothing to install", "Decision: One page", "Decision: Dark mode", "Connection: GET /a", "Step: Build it", "  Three sec",
    ]);
    expect(planInWords('{"userInterface":true')).toEqual([]);
  });

  it("sends few, complete and redacted pictures, and ignores an agent that was replaced", async () => {
    const sent: AgentLive[] = [];
    const feed = new LiveFeed((l) => sent.push(l));
    const first = feed.open("r", { key: "page", role: "frontend", title: "Page", employeeId: "x/one" });
    for (const c of "```js path=k.mjs\nconst key = \"gsk_1234567890abcdefghij\";\n```\nDone.") first.onLive({ kind: "text", text: c });
    await wait(220);
    expect(sent.length).toBe(2);
    expect(sent[1]).toMatchObject({ working: true, file: { path: "k.mjs" }, says: "Done." });
    expect(JSON.stringify(sent)).not.toContain("gsk_1234567890abcdefghij");
    const second = feed.open("r", { key: "page", role: "frontend", title: "Page", employeeId: "x/two" });
    first.onLive({ kind: "action", text: "late" });
    first.done();
    second.onLive({ kind: "file", path: "web/index.html", content: "<p>" });
    second.done();
    expect(feed.snapshot("r")).toMatchObject([{ employeeId: "x/two", working: false, file: { path: "web/index.html" }, files: ["k.mjs", "web/index.html"], actions: [] }]);
  });
});
