/**
 * devhq's agent tools (design §8), for the workspace one server serves:
 *
 * - tickets: ticket_view and ticket_list read; ticket_file and ticket_note
 *   are the verbs ticket.file and ticket.note, called as the agent. None of
 *   them sets a status.
 * - tasks: task_add, task_list, task_view, task_start, task_done,
 *   task_block, task_unblock and task_reply, the task.* verbs called as the
 *   agent (core/task-verbs.ts). Closing his pin, reopening and deleting a
 *   task are his alone.
 * - env: service_status, service_wait, service_why and service_logs, as
 *   SERVICE_TOOLS has them.
 *
 * Every one is something an agent does to devhq's ledger or services. None
 * sends anything to a session; a task's message is written to its
 * conversation, where he reads it.
 *
 * Which agent calls is read from where it runs (ticket-filing.ts
 * agentHere): the run DEVHQ_LAUNCH_ID names, when the harness passes its
 * environment on to the server, else, with no launch id, the live run of
 * the workspace. A session whose launch id names no live run is no run's.
 */
import { LAUNCH_ID_VAR, MCP_SERVER_NAME } from "../core/agents/harness/shared";
import { defaultBackends } from "../core/facts";
import { answer, argsOf, SERVICE_TOOLS, type ToolResult } from "../core/service-tools";
import { agentHere, runlessSession } from "../core/ticket-filing";
import { listTicketsFiltered, viewTicket } from "../core/ticket-read";
import { TICKET_STATUSES } from "../core/tickets";
import { readArgs, verbNamed, type ArgKind, type VerbContext } from "../core/verbs";
import { DevhqError } from "../ui";
import pkg from "../../package.json";
import { browserTools } from "./browser-tools";
import type { ServerSpec, Tool, ToolAnswer } from "./protocol";

/** A refusal devhq can name is the model's to act on; a result's own `ok: false` beside an `error` says so. */
const toAnswer = (result: ToolResult): ToolAnswer => ({ result, isError: result.ok === false && "error" in result });

/** The verb a tool projects, called as the agent in `wsDir`, its arguments read by the verb's own spec. */
async function viaVerb(name: string, wsDir: string, launchId: string | null, args: Record<string, unknown>): Promise<ToolResult> {
  return answer(async () => {
    const verb = verbNamed(name);
    const here = agentHere({ launchId, folder: wsDir });
    const ctx: VerbContext = {
      actor: "agent",
      actorRef: here.run === null ? null : String(here.run.id),
      cwd: wsDir,
      launchId,
      interactive: null,
      backends: defaultBackends(),
      transcripts: () => null,
      tidy: { doctor: () => [] },
      now: Date.now,
    };
    return { ok: true, ...(await verb.handler(readArgs(verb, args, (a) => `${name.replace(".", "_")} needs ${a.name}.`), ctx)) };
  });
}

const TEXT = (description: string) => ({ type: "string", description }) as const;

export function ticketTools(wsDir: string, launchId: string | null): Tool[] {
  return [
    {
      name: "ticket_view",
      description:
        "A ticket in full, read live: every field, its dependencies and what it blocks, who filed it, its pull " +
        "request and the reviews and failed checks waiting on it, and the path of each of its images, to open from disk. " +
        "With no slug, this workspace's ticket.",
      inputSchema: { type: "object", properties: { slug: TEXT("The ticket's slug, e.g. devhq-42. Default: this workspace's.") }, additionalProperties: false },
      call: async (args) =>
        toAnswer(
          await answer(async () => {
            argsOf("ticket_view", args, { slug: "string" });
            const here = agentHere({ launchId, folder: wsDir });
            const slug = (args.slug as string | undefined) ?? here.ticket?.slug;
            if (!slug) {
              throw (
                runlessSession(here, "name the ticket to view: ticket_view(slug)") ??
                new DevhqError("This workspace has no ticket, so name the one to view: ticket_view(slug).", "NO_TICKET_HERE")
              );
            }
            return { ok: true, ticket: viewTicket(slug, here.workspace) };
          }),
        ),
    },
    {
      name: "ticket_list",
      description:
        "Tickets, filtered: by default every open one (not done or archived), in every project. Never silently narrowed: " +
        "left_out says how many each filter left out, and how to see them.",
      inputSchema: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["open", "all", ...TICKET_STATUSES], description: 'A status, "open" (the default) or "all".' },
          project: TEXT("Only this project's."),
        },
        additionalProperties: false,
      },
      call: async (args) =>
        toAnswer(
          await answer(async () => {
            argsOf("ticket_list", args, { status: "string", project: "string" });
            return { ok: true, ...listTicketsFiltered(args as { status?: string; project?: string }) };
          }),
        ),
    },
    {
      name: "ticket_file",
      description:
        "File something worth doing that isn't your ticket into his inbox, marked as filed by you, in your ticket's project. " +
        "Then don't do it: carry on with your own ticket.",
      inputSchema: {
        type: "object",
        properties: {
          title: TEXT("What is worth doing, as a ticket's title."),
          description: TEXT("What it is, what you saw, where."),
          reason: TEXT("Why it is worth doing, in a sentence."),
        },
        required: ["title", "description", "reason"],
        additionalProperties: false,
      },
      call: async (args) => toAnswer(await viaVerb("ticket.file", wsDir, launchId, args)),
    },
    {
      name: "ticket_note",
      description:
        "Add a note to your own ticket's technical details: a finding, a decision, a caveat. It changes nothing else of the ticket, its status least of all.",
      inputSchema: { type: "object", properties: { text: TEXT("The note.") }, required: ["text"], additionalProperties: false },
      call: async (args) => toAnswer(await viaVerb("ticket.note", wsDir, launchId, args)),
    },
  ];
}

const JSON_SCHEMA_OF: Readonly<Record<ArgKind, Record<string, unknown>>> = {
  string: { type: "string" },
  number: { type: "integer" },
  boolean: { type: "boolean" },
  json: {},
};

const usage = (message: string): never => {
  throw new DevhqError(message, "USAGE");
};

interface VerbToolSpec {
  name: string;
  verb: string;
  description: string;
  /** The verb's arguments the tool takes, each as the model is told of it. */
  props: Readonly<Record<string, string>>;
}

/**
 * A verb as an agent tool, called as the agent: it takes `props` of the
 * verb's arguments, each typed, constrained and required as the verb's own
 * spec has it, and refuses any other (one the command line takes, --agent,
 * included: an agent tool is always the agent).
 */
function verbTool(spec: VerbToolSpec, wsDir: string, launchId: string | null): Tool {
  const args = verbNamed(spec.verb).args;
  const unknown = Object.keys(spec.props).filter((p) => !args.some((a) => a.name === p));
  if (unknown.length > 0) throw new Error(`${spec.name} names arguments ${spec.verb} doesn't take: ${unknown.join(", ")}`);
  const taken = args.filter((a) => Object.hasOwn(spec.props, a.name));
  const required = taken.filter((a) => a.required).map((a) => a.name);
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(taken.map((a) => [a.name, { ...JSON_SCHEMA_OF[a.kind], ...(a.oneOf ? { enum: a.oneOf } : {}), description: spec.props[a.name] }])),
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: false,
    },
    call: async (given) => {
      const extra = Object.keys(given).find((k) => !Object.hasOwn(spec.props, k));
      if (extra === undefined) return toAnswer(await viaVerb(spec.verb, wsDir, launchId, given));
      return toAnswer(await answer(async () => usage(`${spec.name} takes no argument "${extra}".`)));
    },
  };
}

const TASK_ID = "The task's id, e.g. tsk-a1b2c3, as task_list gives it.";

/** The task verbs (core/task-verbs.ts) an agent works its ticket's tasks with. Deleting one, closing his pin and reopening are his. */
const TASK_TOOLS: readonly VerbToolSpec[] = [
  {
    name: "task_add",
    verb: "task.add",
    description:
      "Add a step of your own plan to your ticket's tasks (another ticket's with ticket), last of yours. His pins and tasks stay above your plan. " +
      "body is its first message, when there is more to say than its title.",
    props: { title: "What the step is, in a line.", ticket: "A ticket's slug. Default: this workspace's.", body: "More about it, as its first message." },
  },
  {
    name: "task_list",
    verb: "task.list",
    description:
      "Your ticket's tasks (another's with ticket, every ticket's with all): his first, his Chrome pins and notes and the tasks he added, then your plan, " +
      "each with its status, whether it is blocked and how many messages it has. Done ones are left out unless status is \"done\" or \"all\"; done_hidden counts them.",
    props: {
      ticket: "A ticket's slug. Default: this workspace's.",
      all: "Every ticket's tasks.",
      source: '"human" for his alone, "agent" for your plan alone.',
      status: '"open" (the default: all but done), "all", or one status.',
    },
  },
  {
    name: "task_view",
    verb: "task.view",
    description: "A task in full: its status, its page, element and pin when it is one of his pins, and its whole conversation, each message's screenshots as files to open.",
    props: { id: TASK_ID },
  },
  {
    name: "task_start",
    verb: "task.start",
    description: "Start a task you are working on now: doing, and no longer blocked.",
    props: { id: TASK_ID, session: "The Chrome Canvas session key to bind it to, when you know it." },
  },
  {
    name: "task_done",
    verb: "task.done",
    description:
      "Finish a task, with a note saying what you did. A step of your plan, or a task he added, is done; his pin on a page goes to review instead, " +
      "for him to check on the page and close.",
    props: { id: TASK_ID, note: "What you did, as a message on it." },
  },
  {
    name: "task_block",
    verb: "task.block",
    description: "Mark a task blocked, saying on what. Its status stays; task_unblock clears it.",
    props: { id: TASK_ID, reason: "What it waits on." },
  },
  {
    name: "task_unblock",
    verb: "task.unblock",
    description: "Clear a task's block.",
    props: { id: TASK_ID },
  },
  {
    name: "task_reply",
    verb: "task.reply",
    description: "Add your message to a task's conversation, to answer him on a pin or note what you found. Its status stays.",
    props: { id: TASK_ID, message: "Your message." },
  },
];

export const taskTools = (wsDir: string, launchId: string | null): Tool[] => TASK_TOOLS.map((spec) => verbTool(spec, wsDir, launchId));

export const envTools = (wsDir: string): Tool[] =>
  SERVICE_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    call: async (args) => toAnswer(await t.handler(wsDir, args)),
  }));

/** The server for the workspace at `wsDir`, as `devhq mcp <folder>` runs it. */
export function serverFor(wsDir: string, env: NodeJS.ProcessEnv = process.env): ServerSpec {
  const launchId = env[LAUNCH_ID_VAR] || null;
  return {
    info: { name: MCP_SERVER_NAME, version: pkg.version },
    instructions:
      "devhq's tools for this workspace. ticket_view reads your ticket live, reviews waiting on its pull request included. " +
      "Something worth doing that isn't your ticket: ticket_file it, and don't do it. " +
      "Your ticket's tasks are his pins and tasks, then your own plan: task_list reads them, task_view one in full; " +
      "keep your plan with task_add, task_start and task_done, answer on one with task_reply, and task_block one that waits on something. " +
      "task_done puts his pin in review, for him to check on the page. " +
      "Wait for a service with service_wait, never sleep; if one won't start, service_why says why. " +
      "Use browser_tabs, browser_connect, browser_snapshot, browser_threads, browser_thread_create, and browser_reply when inspecting a localhost Chrome tab or working with Canvas threads. " +
      "Drive a tab with browser_click, browser_type, browser_scroll, browser_hover, and browser_press, targeting the refs (e1, e2, ...) from your latest browser_snapshot; the person watching can stop you at any time. " +
      "When a page misbehaves, read what it logged and which requests failed with browser_console and browser_network before guessing.",
    tools: [...ticketTools(wsDir, launchId), ...taskTools(wsDir, launchId), ...envTools(wsDir), ...browserTools(wsDir, launchId, env)],
  };
}
