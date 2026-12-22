import { expect, it } from "vitest";
import { firstFreeRoute } from "./routing.js";
import { entrypoint } from "@langchain/langgraph";
const fallback = {
  id: "backup",
  available: true,
  approved: true,
  billing: "free",
};
const blocked = [
  { ...fallback, id: "primary", available: false },
  { ...fallback, id: "private", approved: false },
  { ...fallback, billing: "unknown" },
  { ...fallback, billing: "paid" },
];
it("runs the first eligible route selection in LangGraph", async () => {
  const run = entrypoint("route", async (input: unknown) =>
    firstFreeRoute(input),
  );
  expect(
    await run.invoke([...blocked, fallback, { ...fallback, id: "last" }]),
  ).toBe("backup");
});
it("pauses if no route qualifies", () =>
  expect(firstFreeRoute(blocked)).toBeNull());
it("rejects malformed permissions", () =>
  expect(() => firstFreeRoute([{ ...fallback, approved: "false" }])).toThrow());
