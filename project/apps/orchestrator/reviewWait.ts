import type { RelayStore } from "./store.js";

/** Claude Desktop gives up on a tool after about four minutes, so Relay answers well before that. */
const WAIT_MS = 150_000;
const QUIET_MS = 10 * 60_000;

export type WaitAnswer =
  | { status: "next_version"; shareId: string; next: string }
  | { status: "nothing_yet"; next: string }
  | { status: "finished"; next: string };

const FINISHED: WaitAnswer = { status: "finished", next: "The review is finished. Do not call this tool again." };

/** Waits until the user has a new version of the work that was reviewed. Null when the reviewer stopped listening. */
export async function waitForNextReview(
  store: RelayStore,
  shareId: string,
  options: { signal?: AbortSignal; waitMs?: number; quietMs?: number; pollMs?: number } = {},
): Promise<WaitAnswer | null> {
  const until = Date.now() + (options.waitMs ?? WAIT_MS);
  for (;;) {
    const session = store.reviewSessionOfShare(shareId);
    if (options.signal?.aborted) {
      if (session) store.noteReviewWaiting(session.id, false);
      return null;
    }
    if (!session || session.ended) return FINISHED;
    if (session.pending) {
      store.noteReviewDelivered(session.id, session.shareId);
      return { status: "next_version", shareId: session.shareId, next: "Read it with relay_get_shared_diff, submit your findings, then call this tool again with this shareId." };
    }
    if (Date.now() - Date.parse(session.activeAt) > (options.quietMs ?? QUIET_MS)) {
      store.endReviewSession(session.id, "quiet");
      return FINISHED;
    }
    store.noteReviewWaiting(session.id, true);
    if (Date.now() >= until) return { status: "nothing_yet", next: "No new version yet. Call this tool again now with the same shareId." };
    await new Promise((r) => setTimeout(r, options.pollMs ?? 1_000));
  }
}
