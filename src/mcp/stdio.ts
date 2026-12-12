/**
 * The stdio transport: one JSON-RPC message (or batch of them) per line in,
 * one per line out (no line holds a line break: JSON.stringify writes none).
 *
 * Each request is answered as soon as it is done, so a long service_wait
 * doesn't hold up the others; a batch, once all of its are. One the client
 * cancels (notifications/cancelled) gets no answer. It returns when the
 * input ends, once what is in flight has been answered.
 */
import { errorReply, ERRORS, handle, handleBatch, idOf, parseLine, type Id, type Message, type ServerSpec, type Session } from "./protocol";

export async function serveLines(input: AsyncIterable<Uint8Array | string>, write: (line: string) => void, server: ServerSpec): Promise<void> {
  const session: Session = { legacyVersion: null };
  const cancelled = new Set<Id>();
  const inFlight = new Set<Promise<void>>();
  const send = (m: Message | Message[]) => write(`${JSON.stringify(m)}\n`);

  /** One message's reply: none for a notification, a cancel (recorded at once), or a request cancelled while in flight. */
  const answer = async (msg: unknown): Promise<Message | null> => {
    const m = msg as Record<string, unknown> | null;
    if (m?.method === "notifications/cancelled") {
      const requestId = (m.params as { requestId?: Id } | undefined)?.requestId;
      if (requestId !== undefined) cancelled.add(requestId);
      return null;
    }
    const id = idOf(msg);
    const reply = await handle(msg, server, session).catch((err): Message => errorReply(id, ERRORS.internal, err instanceof Error ? err.message : String(err)));
    return reply && !(id !== null && cancelled.delete(id)) ? reply : null;
  };

  const onLine = (line: string) => {
    if (line.trim() === "") return;
    const parsed = parseLine(line);
    if ("reply" in parsed) return send(parsed.reply);
    const task: Promise<void> = (Array.isArray(parsed.msg) ? handleBatch(parsed.msg, answer) : answer(parsed.msg))
      .then((reply) => {
        if (reply) send(reply);
      })
      .finally(() => inFlight.delete(task));
    inFlight.add(task);
  };

  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of input) {
    pending += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let at: number;
    while ((at = pending.indexOf("\n")) >= 0) {
      onLine(pending.slice(0, at));
      pending = pending.slice(at + 1);
    }
  }
  onLine(pending + decoder.decode());
  while (inFlight.size > 0) await Promise.all([...inFlight]);
}
