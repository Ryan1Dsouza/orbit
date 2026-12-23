import { expect, it } from "vitest";
import { createMcpHandler } from "./mcpServer.js";
import { MAX_SESSION_REVIEWS, RelayStore } from "./store.js";
import { waitForNextReview } from "./reviewWait.js";

const ROOT = "C:/work/app";
const FAST = { waitMs: 60, pollMs: 5 };

function setup() {
  const store = new RelayStore(":memory:");
  const share = (workflowId: string, revisionHash: string) => {
    const r = store.createReviewShare({ taskId: workflowId, workflowId, projectRoot: ROOT, title: "Work", revisionHash, diffText: `+${revisionHash}` });
    if (!r.ok) throw new Error(r.error);
    return r.share;
  };
  const review = (shareId: string, expectedRevisionHash: string, verdict: "approved" | "changes_requested" = "changes_requested") =>
    store.submitReviewFinding({ shareId, expectedRevisionHash, reviewerClient: "claude-ai", verdict, summary: "Looked at it." });
  const first = share("wf1", "v1");
  store.startReviewSession(first);
  return { store, share, review, first };
}

it("gives a waiting reviewer the reworked version, also when it has its own workflow", async () => {
  const { store, share, review, first } = setup();
  review(first.id, "v1");
  const wait = waitForNextReview(store, first.id, { waitMs: 2_000, pollMs: 5 });
  await new Promise((r) => setTimeout(r, 30));
  expect(store.reviewSessionOfWorkflow("wf1")).toMatchObject({ waiting: true, reviews: 1, pending: false, ended: null });

  share("other", "x"); // Work the user did not ask Claude about never reaches it.
  await new Promise((r) => setTimeout(r, 30));
  store.noteReviewRework("wf1", "wf2");
  const second = share("wf2", "v2");
  expect(store.continueReviewSession(store.reviewSessionOfWorkflow("wf2")!.id, second)).toBe(true);
  expect(await wait).toMatchObject({ status: "next_version", shareId: second.id });
  expect(store.reviewSessionOfWorkflow("wf2")).toMatchObject({ delivered: true, pending: true });

  review(second.id, "v2", "approved");
  expect(store.reviewSessionOfWorkflow("wf1")).toMatchObject({ ended: "approved", waiting: false });
  expect(await waitForNextReview(store, second.id, FAST)).toMatchObject({ status: "finished" });
});

it("answers in time when nothing is new, and ends after a quiet while", async () => {
  const { store, review, first } = setup();
  review(first.id, "v1");
  expect(await waitForNextReview(store, first.id, FAST)).toMatchObject({ status: "nothing_yet" });
  expect(await waitForNextReview(store, first.id, { ...FAST, waitMs: 1_000, quietMs: 40 })).toMatchObject({ status: "finished" });
  expect(store.reviewSessionOfShare(first.id)?.ended).toBe("quiet");
});

it("ends at the limit, when stopped, and when a new session starts", async () => {
  const { store, share, review, first } = setup();
  review(first.id, "v1");
  for (let n = 2; n <= MAX_SESSION_REVIEWS; n++) {
    const s = share("wf1", `v${n}`);
    expect(store.continueReviewSession(store.reviewSessionOfWorkflow("wf1")!.id, s)).toBe(true);
    review(s.id, `v${n}`);
  }
  const old = store.reviewSessionOfWorkflow("wf1")!;
  expect(old).toMatchObject({ ended: "limit", reviews: MAX_SESSION_REVIEWS });
  expect(store.continueReviewSession(old.id, share("wf1", "late"))).toBe(false);

  const a = share("wfA", "a");
  store.startReviewSession(a);
  review(a.id, "a");
  const wait = waitForNextReview(store, a.id, { waitMs: 2_000, pollMs: 5 });
  store.endReviewSession(store.reviewSessionOfShare(a.id)!.id, "stopped");
  expect(await wait).toMatchObject({ status: "finished" });

  const b = share("wfB", "b");
  store.startReviewSession(b);
  store.startReviewSession(share("wfC", "c"));
  expect(store.reviewSessionOfShare(b.id)?.ended).toBe("replaced");
});

it("waits through Claude's connection without blocking it, and stops when Claude gives up", async () => {
  const { store, first } = setup();
  const mcp = createMcpHandler({ store, mode: "reviewer", reviewWait: { waitMs: 5_000, pollMs: 5 } });
  const call = async (id: number, name: string, args: object) => {
    const raw = await mcp.handleRequest(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
    return raw && JSON.parse(JSON.parse(raw).result.content[0].text);
  };
  const sent = await call(1, "relay_submit_review_findings", { shareId: first.id, expectedRevisionHash: "v1", verdict: "changes_requested", summary: "One problem." });
  expect(sent.next).toContain(`relay_wait_for_next_review now with shareId "${first.id}"`);
  const wait = call(2, "relay_wait_for_next_review", { shareId: first.id });
  await new Promise((r) => setTimeout(r, 20));
  expect((await call(3, "relay_list_pending_reviews", {})).pendingReviews).toEqual([]);
  expect(store.reviewSessionOfShare(first.id)?.waiting).toBe(true);
  await mcp.handleRequest(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } }));
  expect(await wait).toBeNull();
  expect(store.reviewSessionOfShare(first.id)?.waiting).toBe(false);
});
