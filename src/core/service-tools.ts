/**
 * The env group of the agent tools (design §8), so an agent never sleeps or
 * polls: service_status, service_wait, service_why and service_logs. Each is
 * a handler over one workspace that returns plain JSON, the same JSON as the
 * matching `devhq svc … --json`, and prints nothing. Task E's MCP server
 * wires them up: it takes a tool's name, description and input schema from
 * SERVICE_TOOLS, calls its handler with the workspace folder it serves and
 * the call's arguments, and sends back what comes.
 *
 * A failure devhq can name (an unknown service, a bad argument, no log yet)
 * comes back as `{ ok: false, error: { code, message, hint? } }`, never
 * thrown; anything else is a bug and is thrown. A result's own `ok` says
 * what the tool found (healthy, or not), and is no error.
 */
import { DEFAULT_WAIT_MS, getStatus, serviceLogs, waitForService } from "./services";
import { whyService } from "./service-why";
import { parseDuration } from "./when";
import { DevhqError } from "../ui";

export type ToolResult = Record<string, unknown>;

export interface ServiceTool {
  name: "service_status" | "service_wait" | "service_why" | "service_logs";
  description: string;
  /** JSON Schema for the call's arguments, as MCP's tools/list gives it. */
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
  handler(wsDir: string, args: Record<string, unknown>): Promise<ToolResult>;
}

const NAME = { type: "string", description: "The service, as devhq.yaml names it." } as const;

/** A known failure as a result; anything else thrown on. The ticket tools (src/mcp/tools.ts) answer the same way. */
export async function answer(run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof DevhqError)) throw err;
    return { ok: false, error: { code: err.code, message: err.message, ...(err.detail?.hint ? { hint: err.detail.hint } : {}) } };
  }
}

const refuse = (message: string): never => {
  throw new DevhqError(message, "USAGE");
};

/** Only the arguments a tool takes, each of the type it takes. */
export function argsOf(tool: string, args: Record<string, unknown>, spec: Record<string, "string" | "duration" | "integer">, required: string[] = []) {
  for (const key of Object.keys(args)) if (!(key in spec)) refuse(`${tool} takes no argument "${key}".`);
  for (const key of required) if (args[key] === undefined) refuse(`${tool} needs ${key}.`);
  for (const [key, kind] of Object.entries(spec)) {
    const v = args[key];
    if (v === undefined) continue;
    const fits = kind === "string" ? typeof v === "string" : kind === "integer" ? Number.isInteger(v) && (v as number) > 0 : typeof v === "string" || typeof v === "number";
    if (!fits) refuse(`${tool}'s ${key} must be ${kind === "integer" ? "a whole number above 0" : kind === "duration" ? 'a duration such as "90s" or a number of seconds' : "text"}.`);
  }
}

/** A wait's timeout: a duration ("90s", "2m") or seconds. */
function timeoutOf(v: unknown): number {
  if (v === undefined) return DEFAULT_WAIT_MS;
  const ms = parseDuration(v as string | number);
  return ms !== null && ms > 0 ? ms : refuse(`service_wait's timeout must be a duration such as "90s" or a number of seconds, not ${JSON.stringify(v)}.`);
}

/** service_status(): every service's health, as `svc ps --json`. */
export const serviceStatusTool = (wsDir: string, args: Record<string, unknown> = {}): Promise<ToolResult> =>
  answer(async () => {
    argsOf("service_status", args, {});
    return { ok: true, workspace: wsDir, services: await getStatus(wsDir, { actor: "agent" }) };
  });

/** service_wait(name, timeout?): once it's healthy, or why it isn't, as `svc wait --json`. */
export const serviceWaitTool = (wsDir: string, args: Record<string, unknown>): Promise<ToolResult> =>
  answer(async () => {
    argsOf("service_wait", args, { name: "string", timeout: "duration" }, ["name"]);
    return { ...(await waitForService(wsDir, args.name as string, timeoutOf(args.timeout))) };
  });

/** service_why(name): the likely cause and its fix, then each fact, as `svc why --json`. */
export const serviceWhyTool = (wsDir: string, args: Record<string, unknown>): Promise<ToolResult> =>
  answer(async () => {
    argsOf("service_why", args, { name: "string" }, ["name"]);
    return { ...(await whyService(wsDir, args.name as string)) };
  });

/** service_logs(name, since?, lines?): its last lines as plain text, as `svc logs --json`. */
export const serviceLogsTool = (wsDir: string, args: Record<string, unknown>): Promise<ToolResult> =>
  answer(async () => {
    argsOf("service_logs", args, { name: "string", since: "string", lines: "integer" }, ["name"]);
    return { ...serviceLogs(wsDir, args.name as string, { since: args.since as string | undefined, lines: args.lines as number | undefined }) };
  });

export const SERVICE_TOOLS: readonly ServiceTool[] = [
  {
    name: "service_status",
    description:
      "Every service of this workspace and its health: healthy, starting, unhealthy, unknown (running with no health check), " +
      "stopped, or exited (with its exit code), with its port, pid and its check's answer.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: serviceStatusTool,
  },
  {
    name: "service_wait",
    description:
      "Wait until a service is healthy instead of sleeping: returns once its health check passes, at once if it isn't running " +
      "or stops (with how it ended and its log's last lines), or when the timeout passes. One with no health check returns at once, saying so.",
    inputSchema: {
      type: "object",
      properties: {
        name: NAME,
        timeout: { type: ["string", "number"], description: 'How long to wait: "90s", "2m", or seconds. Default 120s.' },
      },
      required: ["name"],
      additionalProperties: false,
    },
    handler: serviceWaitTool,
  },
  {
    name: "service_why",
    description:
      "Why a service isn't running or healthy: one answer with the most likely cause and its fix, then each fact checked " +
      "(its process and exit, its health check, who holds its port, unset {{$VAR}}s, its dependencies, install and setup) and its log's last lines.",
    inputSchema: { type: "object", properties: { name: NAME }, required: ["name"], additionalProperties: false },
    handler: serviceWhyTool,
  },
  {
    name: "service_logs",
    description:
      "A service's last log lines as plain text: the last 50, or with since the last 200 written since then. " +
      "Says how many earlier lines it left out.",
    inputSchema: {
      type: "object",
      properties: {
        name: NAME,
        since: { type: "string", description: 'Only lines since: "10m", "2h", "14:05" (today), "2026-11-25 14:05".' },
        lines: { type: "integer", minimum: 1, description: "How many of the last lines." },
      },
      required: ["name"],
      additionalProperties: false,
    },
    handler: serviceLogsTool,
  },
];
