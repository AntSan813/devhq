/**
 * The task verbs (docs/VISION.md §2): a ticket's tasks, his Chrome pins and
 * the tasks he adds first, then the steps of its agent's own plan. The
 * command line (`devhq task …`) and the agent tools (src/mcp/tools.ts
 * task_*) are projections of these rows; each handler reads its arguments
 * and calls core/tasks.ts, which owns every write.
 *
 * Who acts is the agent when an agent tool calls (ctx.actor) or the command
 * says --agent, and him otherwise. That decides a new task's source, whose a
 * message is, and what finishing one does: the agent finishing his pin puts
 * it in review, for him to check on the page (tasks.ts completeTask).
 *
 * A task goes under, and a list is of, the ticket named; else the one the
 * caller works on, as ticket_view finds it (ticket-filing.ts agentHere: its
 * run's, else the workspace's it runs in). No task verb sends anything to a
 * session (#23).
 */
import { join } from "path";
import { feedbackRootDir } from "./chrome-feedback-paths";
import type { AnnotationThreadAttachment } from "./chrome-protocol";
import {
  addTaskMessage,
  blockTask,
  completeTask,
  createTask,
  deleteTask,
  getTask,
  listTasks,
  reopenTask,
  resolveTask,
  startTask,
  taskNotFound,
  unblockTask,
  TASK_SOURCES,
  TASK_STATUSES,
  type ListTasksOptions,
  type Task,
  type TaskMessage,
  type TaskSource,
} from "./tasks";
import { agentHere, runlessSession } from "./ticket-filing";
import { getTicketBySlugOrThrow } from "./tickets";
import type { Args, ArgSpec, Verb, VerbContext, VerbResult } from "./verbs";
import { DevhqError } from "../ui";

/** What `task list --status` takes: a status, `open` (all but done, the default) or `all`. */
export const TASK_LIST_STATUSES = ["open", "all", ...TASK_STATUSES] as const;
export type TaskListStatus = (typeof TASK_LIST_STATUSES)[number];

/** A task as a list gives it: everything but its conversation, which it counts. */
export type TaskSummary = Omit<Task, "messages"> & { messageCount: number };

const summaryOf = ({ messages, ...task }: Task): TaskSummary => ({ ...task, messageCount: messages.length });

/** The filter a `--status` asks listTasks for. */
const statusFilter = (status: TaskListStatus): Pick<ListTasksOptions, "status" | "includeDone"> =>
  status === "open" ? {} : status === "all" ? { includeDone: true } : { status };

const asAgent = (args: Args, ctx: VerbContext): boolean => ctx.actor === "agent" || args.agent === true;

const opt = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/**
 * The ticket the caller works on, by where it runs; null outside every
 * workspace. A session whose launch id names no live run is refused, never
 * given the ticket of the run that replaced it (ticket-filing.ts).
 */
function ticketHere(ctx: VerbContext, follows: string): string | null {
  const here = agentHere({ launchId: ctx.launchId ?? null, folder: ctx.cwd });
  const runless = runlessSession(here, follows);
  if (runless) throw runless;
  return here.ticket?.slug ?? null;
}

function taskNamed(id: string): Task {
  const task = getTask(id);
  if (!task) throw taskNotFound(id);
  return task;
}

const storeOf = (ctx: VerbContext) => ({ now: ctx.now });

// ── Handlers ────────────────────────────────────────────────────────────────

async function taskAdd(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const ticket = opt(args.ticket) ?? ticketHere(ctx, "name the ticket to add the task to");
  if (!ticket) {
    throw new DevhqError("There is no ticket here to add the task to.", "NO_TICKET_HERE", {
      why: "A task is a step of one ticket's work, shown with that ticket; this folder is in no ticket's workspace.",
      hint: 'Name it: devhq task add "<title>" --ticket <slug> (task_add takes ticket).',
    });
  }
  const source: TaskSource = asAgent(args, ctx) ? "agent" : "human";
  return { task: createTask({ ticketSlug: ticket, title: args.title as string, body: opt(args.body), source }, storeOf(ctx)) };
}

/**
 * Tasks, his first, then the agent's: of the ticket named, else of every
 * ticket with --all, else of the ticket here, else of every ticket. Done
 * ones only when --status asks (`done` or `all`); `done_hidden` counts those
 * left out, so a list is never narrowed without saying so.
 */
async function taskList(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const named = opt(args.ticket);
  if (named && args.all === true) throw new DevhqError("--all lists every ticket's tasks, so it takes no --ticket.", "USAGE", { field: "all" });
  const ticket = named ? getTicketBySlugOrThrow(named).slug : args.all === true ? null : ticketHere(ctx, "name the ticket whose tasks to list, or ask for all");
  const status = (args.status as TaskListStatus | undefined) ?? "open";
  const scope: ListTasksOptions = { ticketSlug: ticket ?? undefined, source: args.source as TaskSource | undefined };
  const tasks = listTasks({ ...scope, ...statusFilter(status) });
  const doneHidden = status === "open" ? listTasks({ ...scope, status: "done" }).length : 0;
  return { ticket, status, source: scope.source ?? null, tasks: tasks.map(summaryOf), done_hidden: doneHidden };
}

/** A message's screenshot, with the file it is, for a reader to open from disk. */
export type ViewedAttachment = AnnotationThreadAttachment & { path: string };
export type ViewedTask = Omit<Task, "messages"> & { messages: (Omit<TaskMessage, "attachments"> & { attachments?: ViewedAttachment[] })[] };

async function taskView(args: Args): Promise<VerbResult> {
  const { messages, ...task } = taskNamed(args.id as string);
  const viewed: ViewedTask = {
    ...task,
    messages: messages.map(({ attachments, ...m }) => (attachments ? { ...m, attachments: attachments.map((a) => ({ ...a, path: join(feedbackRootDir(), a.relPath) })) } : m)),
  };
  return { task: viewed };
}

async function taskStart(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { task: startTask(args.id as string, { sessionId: opt(args.session) }, storeOf(ctx)) };
}

async function taskDone(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { task: completeTask(args.id as string, { actor: asAgent(args, ctx) ? "agent" : "user", note: opt(args.note) }, storeOf(ctx)) };
}

async function taskResolve(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { task: resolveTask(args.id as string, storeOf(ctx)) };
}

async function taskReopen(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { task: reopenTask(args.id as string, storeOf(ctx)) };
}

async function taskBlock(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { task: blockTask(args.id as string, args.reason as string, storeOf(ctx)) };
}

async function taskUnblock(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { task: unblockTask(args.id as string, storeOf(ctx)) };
}

async function taskReply(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { task: addTaskMessage(args.id as string, { author: asAgent(args, ctx) ? "agent" : "user", body: args.message as string }, storeOf(ctx)) };
}

async function taskRm(args: Args): Promise<VerbResult> {
  const task = taskNamed(args.id as string);
  if (!deleteTask(task.id)) throw taskNotFound(task.id);
  return { task };
}

// ── The table's rows ────────────────────────────────────────────────────────

const idArg: ArgSpec = { name: "id", kind: "string", positional: true, required: true, label: "<id>" };
const agentFlag: ArgSpec = { name: "agent", kind: "boolean" };
const ticketFlag: ArgSpec = { name: "ticket", kind: "string", label: "--ticket <slug>" };

const row = (name: string, summary: string, args: readonly ArgSpec[], handler: Verb["handler"]): Verb => ({
  name: `task.${name}`,
  summary,
  args,
  cli: ["task", name],
  http: null,
  handler,
});

export const TASK_VERBS: readonly Verb[] = [
  row(
    "add",
    "Add a task to a ticket, last of its tasks: this workspace's ticket unless --ticket names one. --agent makes it a step of the agent's own plan",
    [{ name: "title", kind: "string", positional: true, required: true, label: '"<title>"' }, ticketFlag, { name: "body", kind: "string", label: '--body "<text>"' }, agentFlag],
    taskAdd,
  ),
  row(
    "list",
    "A ticket's tasks, his first, then the agent's: this workspace's ticket, --ticket's, or every ticket's with --all (or outside a workspace). Done ones only with --status done or all",
    [
      ticketFlag,
      { name: "all", kind: "boolean" },
      { name: "source", kind: "string", oneOf: TASK_SOURCES, label: "--source <human|agent>" },
      { name: "status", kind: "string", oneOf: TASK_LIST_STATUSES, label: `--status <${TASK_LIST_STATUSES.join("|")}>` },
    ],
    taskList,
  ),
  row("view", "One task in full: its status, its page and pin when it has them, and its whole conversation", [idArg], taskView),
  row("start", "Start a task: doing, and no longer blocked", [idArg, { name: "session", kind: "string", label: "--session <key>" }], taskStart),
  row(
    "done",
    "Finish a task, with --note saying what was done. Done, except the agent finishing his pin: that goes to review, for him to check on the page",
    [idArg, { name: "note", kind: "string", label: '--note "<text>"' }, agentFlag],
    taskDone,
  ),
  row("resolve", "Close a task: done, whatever it was, a pin in review included", [idArg], taskResolve),
  row("reopen", "Put a task back to todo, unblocked", [idArg], taskReopen),
  row("block", "Mark a task blocked, saying why; its status stays", [idArg, { name: "reason", kind: "string", positional: true, required: true, label: '"<reason>"' }], taskBlock),
  row("unblock", "Clear a task's block", [idArg], taskUnblock),
  row(
    "reply",
    "Add a message to a task's conversation; its status stays. --agent says it is the agent's",
    [idArg, { name: "message", kind: "string", positional: true, required: true, label: '"<message>"' }, agentFlag],
    taskReply,
  ),
  row("rm", "Delete a task and its conversation", [idArg], taskRm),
];
