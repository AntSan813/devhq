/**
 * The Model Context Protocol (MCP), as much of it as devhq's one server
 * needs: JSON-RPC 2.0 messages, one per line over stdio, and tools.
 * Hand-rolled, with no SDK (design §8).
 *
 * It is dual-era (the spec's versioning page, revision 2026-07-28):
 * - a modern client declares its protocol version on every request, in
 *   `_meta["io.modelcontextprotocol/protocolVersion"]`, and may ask
 *   `server/discover` first. Each request is served on its own, and its
 *   result says `resultType: "complete"`. A version devhq doesn't speak is
 *   refused with UnsupportedProtocolVersionError (-32022), naming those it
 *   does.
 * - a legacy client opens with `initialize` (2025-11-25 and before), which
 *   settles the version for the process: the one it asked for when devhq
 *   speaks it, else devhq's newest legacy one.
 * A request with neither, before any `initialize`, is served as legacy:
 * the harnesses of today send `initialize` first anyway.
 *
 * A line may hold a JSON-RPC batch, an array of messages (handleBatch):
 * 2025-03-26 requires a server to take one (Basic, Batching). Later
 * revisions dropped batches; one is taken whatever version was settled,
 * which costs their clients nothing, since they send none.
 *
 * Pure but for the tools it calls: a message in, the reply out (null for a
 * notification, which has none).
 */

export const MODERN_VERSIONS = ["2026-07-28"] as const;
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const SUPPORTED_VERSIONS: readonly string[] = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];

const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo";

/** JSON-RPC's error codes, and MCP's own. */
export const ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  unsupportedVersion: -32022,
} as const;

/** A tool's answer: shown to the model as text, and given as structured content. `isError` marks a refusal it can act on. */
export interface ToolAnswer {
  result: Record<string, unknown>;
  isError: boolean;
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  call(args: Record<string, unknown>): Promise<ToolAnswer>;
}

export interface ServerSpec {
  info: { name: string; version: string };
  /** What the model is told about the server as a whole. */
  instructions: string;
  tools: readonly Tool[];
}

/** What one server process remembers: the version a legacy `initialize` settled, if one did. */
export interface Session {
  legacyVersion: string | null;
}

export type Id = string | number | null;
export type Message = Record<string, unknown>;

/** A protocol error, with the id of the request it answers. */
export const errorReply = (id: Id, code: number, message: string, data?: unknown): Message => ({
  jsonrpc: "2.0",
  id,
  error: data === undefined ? { code, message } : { code, message, data },
});

const resultReply = (id: Id, result: Record<string, unknown>): Message => ({ jsonrpc: "2.0", id, result });

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is string | number => typeof v === "string" || (typeof v === "number" && Number.isInteger(v));

/** A request's id, when it has a usable one: what an error about it can answer. */
export const idOf = (msg: unknown): Id => (isObject(msg) && isId(msg.id) ? msg.id : null);

/** The modern version a request declares in its `_meta`, if it declares one. */
function declaredVersion(params: unknown): string | null {
  const meta = isObject(params) && isObject(params._meta) ? params._meta : null;
  const v = meta?.[VERSION_KEY];
  return typeof v === "string" ? v : null;
}

/** A tool as tools/list gives it. */
const listed = (t: Tool) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema });

/** A tool's answer as tools/call gives it: its JSON as text (on one line, as everything is), and as structured content. */
const callResult = (a: ToolAnswer) => ({
  content: [{ type: "text", text: JSON.stringify(a.result) }],
  structuredContent: a.result,
  isError: a.isError,
});

/** The reply to one message, or null when it is a notification (or a reply, which a client never sends). */
export async function handle(msg: unknown, server: ServerSpec, session: Session): Promise<Message | null> {
  if (!isObject(msg) || msg.jsonrpc !== "2.0") return errorReply(idOf(msg), ERRORS.invalidRequest, "Not a JSON-RPC 2.0 message.");
  if (typeof msg.method !== "string") {
    // A reply has no method: devhq sends no requests, so there is nothing to match it to.
    return "result" in msg || "error" in msg ? null : errorReply(idOf(msg), ERRORS.invalidRequest, "A request needs a method.");
  }
  const notification = !("id" in msg);
  if (notification) return null; // notifications/initialized, notifications/cancelled (the stdio loop's): nothing to answer.
  if (!isId(msg.id)) return errorReply(null, ERRORS.invalidRequest, "A request's id is a string or a whole number.");
  const id = msg.id;
  const params = msg.params;

  if (msg.method === "initialize") {
    const asked = isObject(params) && typeof params.protocolVersion === "string" ? params.protocolVersion : null;
    const version = asked !== null && (LEGACY_VERSIONS as readonly string[]).includes(asked) ? asked : LEGACY_VERSIONS[0];
    session.legacyVersion = version;
    return resultReply(id, {
      protocolVersion: version,
      capabilities: { tools: { listChanged: false } },
      serverInfo: server.info,
      instructions: server.instructions,
    });
  }

  const declared = declaredVersion(params);
  const modern = declared !== null;
  if (modern && !(MODERN_VERSIONS as readonly string[]).includes(declared)) {
    return errorReply(id, ERRORS.unsupportedVersion, "Unsupported protocol version", { supported: SUPPORTED_VERSIONS, requested: declared });
  }
  const answer = (result: Record<string, unknown>) => resultReply(id, modern ? { resultType: "complete", ...result } : result);

  switch (msg.method) {
    case "server/discover":
      return answer({
        supportedVersions: SUPPORTED_VERSIONS,
        capabilities: { tools: {} },
        _meta: { [SERVER_INFO_KEY]: server.info },
        instructions: server.instructions,
      });
    case "ping":
      return answer({});
    case "tools/list":
      return answer({ tools: server.tools.map(listed) });
    case "tools/call": {
      const name = isObject(params) ? params.name : undefined;
      const args = isObject(params) ? (params.arguments ?? {}) : {};
      const tool = server.tools.find((t) => t.name === name);
      if (!tool) return errorReply(id, ERRORS.invalidParams, `Unknown tool: ${String(name)}`);
      if (!isObject(args)) return errorReply(id, ERRORS.invalidParams, `${tool.name}'s arguments are an object.`);
      try {
        return answer(callResult(await tool.call(args)));
      } catch (err) {
        return errorReply(id, ERRORS.internal, `${tool.name} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    default:
      return errorReply(id, ERRORS.methodNotFound, `Method not found: ${msg.method}`);
  }
}

/**
 * The replies to a batch, each of its messages answered by `answer` (one
 * message's reply, or null when it has none): one array of them once every
 * one is in, in the batch's order, and none at all when it held only
 * notifications. An empty batch is invalid, and `initialize` can't be in
 * one (2025-03-26, Lifecycle): nothing else is possible until it is done.
 */
export async function handleBatch(msgs: readonly unknown[], answer: (msg: unknown) => Promise<Message | null>): Promise<Message | Message[] | null> {
  if (msgs.length === 0) return errorReply(null, ERRORS.invalidRequest, "An empty batch.");
  const replies = await Promise.all(
    msgs.map((m) =>
      isObject(m) && m.method === "initialize" && "id" in m
        ? errorReply(idOf(m), ERRORS.invalidRequest, "initialize can't be in a batch.")
        : answer(m),
    ),
  );
  const sent = replies.filter((r): r is Message => r !== null);
  return sent.length === 0 ? null : sent;
}

/** One line of input, parsed: the message, or the parse error to send back. */
export function parseLine(line: string): { msg: unknown } | { reply: Message } {
  try {
    return { msg: JSON.parse(line) };
  } catch {
    return { reply: errorReply(null, ERRORS.parse, "Not JSON.") };
  }
}
