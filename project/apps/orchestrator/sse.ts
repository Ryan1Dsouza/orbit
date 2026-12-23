/** Reads a "server-sent events" reply. Each event's JSON is handed over as it arrives. */
export async function readEvents(body: ReadableStream<Uint8Array>, onEvent: (data: unknown) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  const take = (line: string) => {
    const data = /^data:\s*(.*)$/.exec(line.trimEnd())?.[1];
    if (data && data !== "[DONE]") onEvent(JSON.parse(data));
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
}

export const isEventStream = (res: Response): boolean => /text\/event-stream/i.test(res.headers?.get?.("content-type") ?? "");
