import { expect, it } from "vitest";
import { usageLimit } from "./acpClient.js";
import { classifyFailure } from "./failures.js";

it("recognises Antigravity's used-up limit and leaves real answers alone", () => {
  const said = usageLimit("\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 166h26m15s.\n");
  expect(said).toBe("Antigravity has reached its usage limit. It resets in about 7 days.");
  expect(classifyFailure(said!)).toBe("quota");
  expect(usageLimit("⚠ Individual quota reached. Resets in 1h2m.")).toContain("about 1 hour.");
  expect(usageLimit('{"files":[{"relPath":"a.js","newContent":"throw new Error(\\"quota reached\\")"}]}')).toBeNull();
});
