import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { failingTests, testCheckPrompt } from "./testCheck.js";
import { describeTestFailure } from "./workerReply.js";

it("finds the whole test around a failing line, once for each test, and leaves the failure out of the question", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-testcheck-"));
  fs.writeFileSync(path.join(root, "a.test.mjs"), [
    "function helper() {", "  assert.ok(1);", "}",
    'test("one", async () => {', "  const x = {", "    a: 1,", "  };", "  assert.equal(x.a, 2);", "  assert.equal(x.b, 2);", "});",
    'test("two", () => { assert.ok(0); });',
  ].join("\n"));
  fs.writeFileSync(path.join(root, "server.mjs"), "throw 1;");
  const failure = "Failing lines:\na.test.mjs:2: assert.ok(1);\na.test.mjs:9: x\na.test.mjs:8: x\nserver.mjs:1: throw 1;\ngone.test.mjs:1: x\nℹ fail 3";
  const found = failingTests(root, failure);
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ file: "a.test.mjs", line: 8, check: "assert.equal(x.a, 2);" });
  expect(found[0]!.test.split("\n")).toHaveLength(7);
  expect(testCheckPrompt([], ["Be kind"], found[0]!).user).not.toMatch(/fail 3/);
  fs.rmSync(root, { recursive: true });
});

it("puts an error the program reported before the failed checks, and says when one was hidden", () => {
  const out = '✖ failing tests:\n✖ saves\n  AssertionError [ERR_ASSERTION]: Expected\n\n  500 !== 201\n';
  const shown = describeTestFailure("C:\\p", `ReferenceError: newNote is not defined\n    at handle (file:///C:/p/server.mjs:75:20)\n${out}`);
  expect(shown).toMatch(/^The program reported these errors[^\n]*\nReferenceError: newNote is not defined \(server\.mjs:75\)/);
  expect(describeTestFailure("C:\\p", out)).toMatch(/^The program answered 500/);
  expect(describeTestFailure("C:\\p", out.replace("500 !== 201", "404 !== 201"))).not.toMatch(/500|reported/);
});
