/**
 * What an agent may do to tickets (design §8): file a new one into his
 * inbox, and add a note to its own ticket's technical details. Nothing
 * else. It never sets a status, never edits another ticket, and its filing
 * is marked as its own (migration 0017), so Tidy can say how many agents
 * filed and the Chart who filed each.
 *
 * Which agent is asking is read from where it asks, never from what it
 * says: the run its launch id names (DEVHQ_LAUNCH_ID, which every session
 * devhq starts carries), else, with no launch id, the live run of the
 * workspace it is in.
 */
import { realpathSync } from "fs";
import { getDb } from "./db";
import { filedByAgent } from "./filed-by";
import { appendEvent } from "./ledger/events";
import { liveRunOfWorkspace, runByLaunchId, type Run } from "./ledger/runs";
import { ancestors } from "./paths";
import { createTicket, getTicketById, updateTicket, type Ticket } from "./tickets";
import { getWorkspaceByDir, getWorkspaceByUid, listWorkspaces, type Workspace } from "./workspaces";
import { DevhqError } from "../ui";

/** The agent a call comes from, as far as where it runs says. */
export interface AgentHere {
  /** The launch id its session carries, and the run that names, live or ended (null: devhq has none by it). */
  launch: { id: string; run: Run | null } | null;
  /** The live run asking: the one its launch id names; with no launch id, its workspace's. */
  run: Run | null;
  workspace: Workspace | null;
  /** The ticket it works on: its run's, else, with no launch id, its workspace's. */
  ticket: Ticket | null;
}

const realOr = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** The live workspace on this machine whose folder is `folder` or holds it (handling symlinked paths on either side). */
function workspaceHolding(folder: string): Workspace | null {
  for (const dir of ancestors(folder)) {
    const ws = getWorkspaceByDir(dir);
    if (ws && ws.machine === null) return ws;
  }
  const realFolder = realOr(folder);
  const realAncestors = new Set(ancestors(realFolder));
  if (realFolder !== folder) {
    for (const dir of realAncestors) {
      const ws = getWorkspaceByDir(dir);
      if (ws && ws.machine === null) return ws;
    }
  }
  let best: Workspace | null = null;
  for (const ws of listWorkspaces()) {
    if (ws.machine !== null) continue;
    const realWsDir = realOr(ws.dir);
    if (realAncestors.has(realWsDir) && (!best || realWsDir.length > realOr(best.dir).length)) {
      best = ws;
    }
  }
  return best;
}

/**
 * Who is asking: the live run `launchId` names, else, with no launch id,
 * the live run of the workspace that holds `folder`. A launch id is the
 * session's own: one naming an ended run is a session that outlived its run
 * (a stop that missed it), and one naming none isn't devhq's. Either is no
 * run's, and has no ticket of its own: never the workspace's run now,
 * which is the one that replaced it, and never its ticket.
 */
export function agentHere(o: { launchId: string | null; folder: string | null }): AgentHere {
  const launch = o.launchId ? { id: o.launchId, run: runByLaunchId(o.launchId) } : null;
  const byLaunch = launch?.run && launch.run.ended_at === null ? launch.run : null;
  const workspace =
    (byLaunch?.workspace_uid ? getWorkspaceByUid(byLaunch.workspace_uid) : null) ?? (o.folder ? workspaceHolding(o.folder) : null);
  const run = launch ? byLaunch : workspace ? liveRunOfWorkspace(workspace.uid) : null;
  const ticketId = launch && !run ? null : (run?.ticket_id ?? workspace?.ticket_id ?? null);
  return { launch, run, workspace, ticket: ticketId === null ? null : getTicketById(ticketId) };
}

/**
 * The refusal for a session whose launch id names no live run, when it
 * asks for what only its own run may do or know (a note on its ticket,
 * which ticket that is), saying what follows; null for any other.
 */
export function runlessSession(here: AgentHere, follows: string): DevhqError | null {
  if (!here.launch || here.run) return null;
  const ended = here.launch.run;
  return new DevhqError(
    `${ended ? `This session's run (run ${ended.id}) has ended` : `devhq has no run for this session's launch id (${here.launch.id})`}, so it is no run's: ${follows}.`,
    "SESSION_RUN_ENDED",
    {
      why: "devhq knows a session by its launch id (DEVHQ_LAUNCH_ID), and never takes it for the run working in its workspace now.",
      hint: "ticket_file still files what you found, as an agent devhq can't name.",
    },
  );
}

const refuseNoAgent = (what: string): never => {
  throw new DevhqError(`${what} is for an agent devhq knows, and no agent's run is here.`, "NO_AGENT_HERE", {
    why: "devhq finds the agent by its session's launch id (DEVHQ_LAUNCH_ID), or by the live run of the workspace it is in.",
    hint: 'File a ticket of your own with devhq ticket new "<title>".',
  });
};

const required = (what: string, value: string): string => {
  const v = value.trim();
  if (v === "") throw new DevhqError(`${what} can't be empty.`, "USAGE");
  return v;
};

export interface Filing {
  title: string;
  description: string;
  reason: string;
}

/**
 * File a ticket for the agent `here` into his inbox: in its project (its
 * ticket's, else its workspace's, else its run's), marked as filed by its run.
 * `asAgent` says the caller is an agent even when no run is known (an
 * agent tool); otherwise there must be a run.
 */
export function fileTicket(here: AgentHere, filing: Filing, o: { asAgent: boolean; at?: number }): Ticket {
  if (!here.run && !o.asAgent) refuseNoAgent("devhq ticket file");
  const project = here.ticket?.project ?? here.workspace?.project ?? here.run?.project;
  if (!project) {
    throw new DevhqError("This folder isn't a devhq workspace, so there is no project to file the ticket in.", "NO_WORKSPACE_HERE");
  }
  const title = required("The title", filing.title);
  const reason = required("The reason", filing.reason);
  const runId = here.run?.id ?? null;
  return getDb()
    .transaction((): Ticket => {
      const ticket = createTicket({
        project,
        title,
        description: filing.description.trim(),
        status: "inbox",
        filed_by: filedByAgent(runId),
        filed_reason: reason,
      });
      appendEvent({
        kind: "ticket.created",
        actor: "agent",
        actor_ref: runId === null ? null : String(runId),
        project,
        ticket_id: ticket.id,
        workspace_uid: here.workspace?.uid ?? here.run?.workspace_uid ?? null,
        run_id: runId,
        data: { filed_from: here.ticket?.slug ?? null, reason },
        at: o.at ?? ticket.created_at,
      });
      return ticket;
    })
    .immediate();
}

/** How a note heads its paragraph in the technical details: who wrote it, and when (UTC). */
export function noteHeading(runId: number | null, at: number): string {
  const when = new Date(at).toISOString().slice(0, 16).replace("T", " ");
  return `Note from ${runId === null ? "an agent" : `run ${runId}`}, ${when} UTC:`;
}

/** `text` appended to technical details, under a line that says who wrote it and when. */
export function withNote(details: string, text: string, runId: number | null, at: number): string {
  const note = `${noteHeading(runId, at)}\n${text}`;
  return details.trim() === "" ? note : `${details.trimEnd()}\n\n${note}`;
}

/**
 * Append a note to the technical details of the agent's own ticket. Only
 * those: its status, and every other field, stay as he left them.
 */
export function noteTicket(here: AgentHere, text: string, o: { asAgent: boolean; at?: number }): Ticket {
  const runless = runlessSession(here, "devhq won't add its note to a ticket another run may have now");
  if (runless) throw runless;
  if (!here.run && !o.asAgent) refuseNoAgent("devhq ticket note");
  const ticket = here.ticket;
  if (!ticket) {
    throw new DevhqError("This workspace has no ticket, so there is nothing to add a note to.", "NO_TICKET_HERE");
  }
  const note = required("The note", text);
  const at = o.at ?? Date.now();
  const runId = here.run?.id ?? null;
  return getDb()
    .transaction((): Ticket => {
      // Read inside the write, so a note added at the same moment isn't lost.
      const now = getTicketById(ticket.id)!;
      const updated = updateTicket(now.slug, { technical_details: withNote(now.technical_details, note, runId, at) });
      appendEvent({
        kind: "ticket.noted",
        actor: "agent",
        actor_ref: runId === null ? null : String(runId),
        project: now.project,
        ticket_id: now.id,
        workspace_uid: here.workspace?.uid ?? here.run?.workspace_uid ?? null,
        run_id: runId,
        data: { chars: note.length },
        at,
      });
      return updated;
    })
    .immediate();
}
