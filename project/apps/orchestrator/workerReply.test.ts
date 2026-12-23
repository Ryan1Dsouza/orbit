import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { PlanTask } from "./projectPlan.js";
import { checkFiles, describeTestFailure, parseWorkerReply, screenEdits } from "./workerReply.js";

const owned = ["public/index.html", "public/app.js", "public/style.css"];
const fence = (info: string, body: string) => `\`\`\`${info}\n${body}\n\`\`\``;
const paths = (text: string, files = owned) => parseWorkerReply(text, os.tmpdir(), files).edits.map((e) => e.relPath);

describe("worker replies", () => {
  it("finds files however the model labelled them", () => {
    expect(paths(fence("html path=public/index.html", "<p>a</p>"))).toEqual(["public/index.html"]);
    expect(paths(fence("html", "<!-- public/index.html -->\n<p>a</p>"))).toEqual(["public/index.html"]);
    expect(paths(fence("javascript", "// public/app.js\nlet a;"))).toEqual(["public/app.js"]);
    expect(paths(fence("css", "/* public/style.css */\nb{}"))).toEqual(["public/style.css"]);
    expect(paths(`### 2. \`public/app.js\`\n\n${fence("js", "let a;")}`)).toEqual(["public/app.js"]);
    expect(paths(`**public/style.css**:\n${fence("css", "b{}")}`)).toEqual(["public/style.css"]);
  });

  it("matches an unlabelled block only when exactly one owned file can be meant", () => {
    expect(paths(fence("css", "b{}"))).toEqual(["public/style.css"]);
    expect(paths(fence("js", "let a;"), ["a.mjs", "b.mjs"])).toEqual([]);
    expect(paths(`${fence("css", "b{}")}\n${fence("css", "c{}")}`)).toEqual([]);
    expect(paths(fence("bash", "npm test"))).toEqual([]);
  });

  it("names the tests and assertions a rewrite dropped", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-reply-"));
    const old = 'test("adds", () => {\n  assert.equal(add(1, 2), 3);\n  assert.ok(add);\n});\ntest("zero", () => {\n  assert.equal(add(0, 0), 0);\n});\n';
    fs.writeFileSync(path.join(root, "a.test.mjs"), old);
    const refused = (next: string) => screenEdits(root, { files: ["a.test.mjs"] }, [{ relPath: "a.test.mjs", newContent: next, expectedSha256: null } as never], () => null).refused.map((r) => r.reason).join();
    expect(refused(old.replace("  assert.ok(add);\n", ""))).toMatch(/assert\.ok\(add\)/);
    expect(refused(old.slice(0, old.indexOf('test("zero"')))).toMatch(/"zero"/);
    expect(refused(old.replace("assert.ok(add)", 'assert.equal(typeof add, "function")'))).toBe("");
  });

  it("finds a page script that a browser cannot run", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-reply-"));
    fs.mkdirSync(path.join(root, "public"));
    const problems = (tag: string, js: string) => {
      fs.writeFileSync(path.join(root, "public/index.html"), `<html><body>${tag}</body></html>`);
      fs.writeFileSync(path.join(root, "public/app.js"), js);
      return checkFiles(root, { files: ["public/index.html", "public/app.js"] } as PlanTask, ["public/index.html", "public/app.js"], () => false).problems.join();
    };
    const awaits = "const load = async () => 1;\nconsole.log(await load());\n";
    expect(problems('<script src="/app.js"></script>', awaits)).toMatch(/app\.js:2[\s\S]*type="module"/);
    expect(problems('<script type="module" src="/app.js"></script>', awaits)).toBe("");
    expect(problems('<script src="app.js"></script>', "console.log(1);")).toBe("");
  });

  it("says where a name was declared twice and how to separate them", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-reply-"));
    fs.writeFileSync(path.join(root, "a.mjs"), "switch (process.argv[2]) {\n  case 'a':\n    const state = 1;\n    break;\n  case 'b':\n    const state = 2;\n}\n");
    expect(checkFiles(root, { files: ["a.mjs"] } as PlanTask, ["a.mjs"], () => false).problems.join()).toMatch(/"state" is declared on lines 3, 6[\s\S]*braces/);
  });

  it("rejects a test that never touches the project's own code", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-reply-"));
    try {
      fs.writeFileSync(path.join(root, "server.mjs"), "export const a = 1;\n");
      const check = (body: string) => {
        fs.writeFileSync(path.join(root, "a.test.mjs"), body);
        return checkFiles(root, { files: ["a.test.mjs"] } as PlanTask, ["a.test.mjs"], () => false).problems.join();
      };
      expect(check('import http from "node:http";\nhttp.createServer();\n')).toMatch(/never uses the project/);
      expect(check('import { a } from "./server.mjs";\na;\n')).toBe("");
      expect(check('import { spawn } from "node:child_process";\nspawn(process.execPath, ["server.mjs"]);\n')).toBe("");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps what matters in a failure and drops the noise", () => {
    const root = path.join(os.tmpdir(), "work tree");
    const out = describeTestFailure(root, [
      "✖ creates (5ms)", "  200 !== 201", `      at TestContext.<anonymous> (file:///${root.replaceAll("\\", "/").replaceAll(" ", "%20")}/test/a.test.mjs:47:10)`,
      "      at async Test.run (node:internal/test_runner/test:1409:7)", "    generatedMessage: true,", "ℹ cancelled 0", "ℹ fail 9",
    ].join("\n"));
    expect(out).toBe("✖ creates (5ms)\n  200 !== 201\n      at TestContext.<anonymous> (test/a.test.mjs:47:10)\nℹ fail 9");
  });

  it("puts a program's crash before the test failures it caused", () => {
    const root = path.join(os.tmpdir(), "app");
    const crash = [
      `file:///${root.replace(/\\/g, "/")}/server.mjs:38`, "    return send(res, 500);", "                ^", "",
      "ReferenceError: res is not defined", `    at getTasks (file:///${root.replace(/\\/g, "/")}/server.mjs:38:17)`, "    at Server.emit (node:events:514:20)", "", "Node.js v26.13.1",
    ];
    const out = describeTestFailure(root, ["Server running on port 1", ...crash, "✖ lists (1ms)", ...crash, "✖ adds (1ms)", "ℹ fail 2", "✖ failing tests:", "✖ lists (1ms)", "  [TypeError: fetch failed]"].join("\n"));
    expect(out).toMatch(/^The program crashed[\s\S]*server\.mjs:38[\s\S]*ReferenceError: res is not defined[\s\S]*failing tests[\s\S]*fetch failed/);
    expect(out.match(/res is not defined/g)).toHaveLength(1);
    expect(out).not.toContain("node:events");
  });

  it("explains a crash caused by an error thrown while a request is answered", () => {
    const crash = ["server.mjs:40", '    throw new Error("Invalid JSON");', "    ^", "", "Error: Invalid JSON", "    at readJson (server.mjs:40:11)", "    at async Server.<anonymous> (server.mjs:76:22)", "", "Node.js v26.13.1"];
    expect(describeTestFailure(os.tmpdir(), [...crash, "ℹ fail 1"].join("\n"))).toMatch(/not caught[\s\S]*try\/catch[\s\S]*400/);
    const start = ["server.mjs:4", "boom();", "^", "", "ReferenceError: boom is not defined", "    at server.mjs:4:1", "", "Node.js v26.13.1"];
    expect(describeTestFailure(os.tmpdir(), [...start, "ℹ fail 1"].join("\n"))).not.toContain("try/catch");
  });

  it("reads messages outside code only", () => {
    const r = parseWorkerReply(`QUESTION: Which port?\n${fence("js path=public/app.js", "// QUESTION: not this")}\nCONTRACT_CHANGE api: add done`, os.tmpdir(), owned);
    expect(r.questions).toEqual(["Which port?"]);
    expect(r.contractChanges).toEqual([{ contractId: "api", change: "add done" }]);
  });
});

it("notices a page that loads a file nobody makes, and names the one that was meant", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-page-"));
  try {
    fs.writeFileSync(path.join(root, "text.mjs"), "export const n = 1;");
    const look = (body: string, later = false) => {
      fs.writeFileSync(path.join(root, "index.html"), body);
      return checkFiles(root, { files: ["index.html"] } as PlanTask, ["index.html"], () => later);
    };
    const wrong = '<script type="module">import { n } from "./text.mjs.js";</script>';
    expect(look(wrong).problems.join()).toMatch(/text\.mjs\.js does not exist[\s\S]*called text\.mjs\./);
    expect(look(wrong, true)).toMatchObject({ problems: [], waiting: true });
    expect(look('<script src="app.js"></script>').problems.join()).toMatch(/app\.js does not exist/);
    expect(look('<script type="module">import { n } from "./text.mjs";</script><script src="/api.js"></script>').problems).toEqual([]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
