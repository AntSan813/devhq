/**
 * The agent sessions devhq shows, worked out from Facts (pure). A session is
 * either a live run, matched to its terminal by label and then by id
 * (design §5.1), or a live terminal hc names a harness for that no run
 * claims: one he started by hand, which devhq keeps no history of.
 *
 * A run's label value is its launch_id (`devhq.run=<launch_id>`); an
 * adopted run has none and is found at its ref (runRef: the bare terminal
 * id with the machine beside it).
 */
import { harnessOf, HARNESS } from "./agents/harness";
import { isOrchestratorTerminal, matchRun, projectLabelOf, RUN_LABEL, type Machine, type TerminalFacts } from "./agents/terminal";
import { basename } from "path";
import type { Facts, ListedTerminal, ProjectFact, Reach, TicketFact, WorkspaceFact } from "./facts";
import type { HarnessId } from "./harness-id";
import { isStarting, runRef, type Run } from "./ledger/runs";
import { ancestors } from "./paths";
import type { ChatRecord } from "./transcripts/reader";
import { DevhqError } from "../ui";

export interface Session {
  /** "run:12" for a run; "hc:<address>" for a session no run claims. */
  key: string;
  run: Run | null;
  /** Its live terminal; null when it was lost, or its machine is out of reach. */
  terminal: TerminalFacts | null;
  /** What a person runs to attach to it, when it has a terminal. */
  attach: string[] | null;
  harness: HarnessId;
  /** null = home. */
  machine: Machine;
  folder: string;
  /** Its run's ticket; for a session no run claims, the ticket whose workspace holds its folder. */
  ticket: TicketFact | null;
  /** Role from Herdr `devhq.role` label (e.g. `"orchestrator"`), or null. */
  role: "orchestrator" | null;
  /**
   * The project it works on: its run's, else its ticket's, else its
   * terminal's Herdr `devhq.project` label (an orchestrator's, or a chat
   * mapped by hand), else its folder's (projectAt, then
   * projectByFolderName); null for none.
   */
  project: string | null;
  reach: Reach;
  /** A live run whose terminal is gone from a machine that answered, with no exit seen (and not one still being started). */
  lost: boolean;
  /** Its chat, when its session id names it, or exactly one transcript begun since it began does. */
  chat: ChatRecord | null;
}

export const runKey = (runId: number): string => `run:${runId}`;

const address = (t: TerminalFacts): string => (t.ref.machine ? `${t.ref.machine}/${t.ref.id}` : t.ref.id);

/**
 * Whether a session's terminal can be held from Peek (ui-spec 2.6.1, T8):
 * "herdr" for a live terminal in Herdr within reach, which devhq attaches
 * to; "tmux" for one it can't; null with no live terminal to reach.
 */
export function holdOf(s: Session | null): "herdr" | "tmux" | null {
  if (!s?.terminal || s.terminal.state !== "live" || s.reach === "out-of-reach") return null;
  return (s.run?.terminal_backend ?? "hc") === "hc" ? "herdr" : "tmux";
}

/** How a source answered for a backend on a machine. A source nobody asked about is out of reach. */
export function reachOf(facts: Facts, backend: ListedTerminal["backend"], machine: Machine): Reach {
  return facts.sources.find((s) => s.backend === backend && s.machine === machine)?.reach ?? "out-of-reach";
}

/** The live workspace on `machine` that holds `folder`, nearest first, whichever ticket it is for. */
export function workspaceAt<W extends Pick<WorkspaceFact, "dir" | "machine">>(facts: { readonly workspaces: readonly W[] }, folder: string, machine: Machine): W | null {
  const byDir = new Map(facts.workspaces.filter((w) => w.machine === machine).map((w) => [w.dir, w]));
  for (const dir of ancestors(folder)) {
    const ws = byDir.get(dir);
    if (ws) return ws;
  }
  return null;
}

/**
 * The project `folder` on `machine` is in: its workspace's, else the one
 * whose checkout (`repo`) holds it, deepest first; null for a folder in
 * neither.
 */
export function projectAt(facts: Pick<Facts, "workspaces" | "projects">, folder: string, machine: Machine): string | null {
  const byRepo = new Map(facts.projects.map((p) => [p.repo, p.name]));
  return workspaceAt(facts, folder, machine)?.project ?? ancestors(folder).map((d) => byRepo.get(d)).find((p) => p !== undefined) ?? null;
}

/**
 * The project of a folder in another clone of it, a guess for grouping
 * only (never to refuse anything): the one whose checkout's folder name
 * `folder` or its nearest ancestor has. A name two checkouts share names
 * neither.
 */
export function projectByFolderName(projects: readonly ProjectFact[], folder: string): string | null {
  // null: a folder name two checkouts share.
  const byName = new Map<string, string | null>();
  for (const p of projects) byName.set(basename(p.repo), byName.has(basename(p.repo)) ? null : p.name);
  return ancestors(folder).map((d) => byName.get(basename(d))).find((p) => !!p) ?? null;
}

/** Whether `slug` is a whole token of `branch` (bounded by its start or end, or `-`, `_`, `/`): devhq-21 isn't in feat-devhq-210-x. */
export function branchNames(branch: string, slug: string): boolean {
  const bounded = (s: string) => `-${s.toLowerCase().replace(/[_/]/g, "-")}-`;
  return slug !== "" && bounded(branch).includes(bounded(slug));
}

/**
 * The ticket a workspace is for: the one it was made for, else, for one
 * made with no ticket (`devhq workspace create feat-devhq-210-x`), the
 * one its branch names as a whole token; of a branch naming two, the
 * longer slug, the more specific name.
 */
export function workspaceTicket<T extends Pick<TicketFact, "id" | "slug">>(ws: Pick<WorkspaceFact, "ticket_id" | "branch">, tickets: readonly T[]): T | null {
  if (ws.ticket_id !== null) return tickets.find((t) => t.id === ws.ticket_id) ?? null;
  return tickets.filter((t) => branchNames(ws.branch, t.slug)).sort((a, b) => b.slug.length - a.slug.length)[0] ?? null;
}

/** The ticket of the workspace that holds `folder` on `machine`. */
function ticketByFolder(facts: Facts, folder: string, machine: Machine): TicketFact | null {
  const ws = workspaceAt(facts, folder, machine);
  return ws ? workspaceTicket(ws, facts.tickets) : null;
}

export function sessionsOf(facts: Facts): Session[] {
  const ticketOf = (id: number) => facts.tickets.find((t) => t.id === id) ?? null;
  const claimed = new Set<ListedTerminal>();

  const runSessions = facts.runs
    .filter((run) => run.ended_at === null)
    .flatMap((run): Omit<Session, "chat">[] => {
      const listed = facts.terminals.filter((t) => t.backend === run.terminal_backend);
      const found = matchRun(listed.map((t) => t.facts), { id: run.launch_id, ref: runRef(run) });
      const entry = found ? listed.find((t) => t.facts === found)! : null;
      if (entry) claimed.add(entry);
      const reach = reachOf(facts, run.terminal_backend, run.machine);
      // It ended while nobody was watching: the supervisor ends the run. It isn't live, and it wasn't lost.
      if (entry && entry.facts.state === "finished") return [];
      const ticket = ticketOf(run.ticket_id);
      return [
        {
          key: runKey(run.id),
          run,
          terminal: entry?.facts ?? null,
          attach: entry?.attach ?? null,
          harness: run.harness,
          machine: run.machine,
          folder: run.folder,
          ticket,
          role: null,
          project: run.project,
          reach,
          // One being started has no terminal yet, and isn't lost for that.
          lost: entry === null && reach === "reachable" && !isStarting(run, facts.now),
        },
      ];
    });

  const handStarted = facts.terminals
    .filter((t) => t.backend === "hc" && t.facts.state === "live" && !claimed.has(t))
    .flatMap((t): Omit<Session, "chat">[] => {
      // A terminal labelled for a run that is still live belongs to it, even if matching chose another.
      const owner = t.facts.labels[RUN_LABEL];
      if (owner !== undefined && facts.runs.some((r) => r.launch_id === owner && r.ended_at === null)) return [];
      const isOrch = isOrchestratorTerminal(t.facts);
      // Freshly spawned orchestrator terminals may briefly lack `foreground`/`app` before agy initializes.
      const harness = harnessOf(t.facts) ?? (isOrch ? HARNESS.agy : null);
      if (!harness) return [];
      const machine = t.facts.ref.machine;
      const ticket = isOrch ? null : ticketByFolder(facts, t.facts.cwd, machine);
      // Its ticket's project wins; the label maps a session on no ticket (an orchestrator, or a chat he mapped), and is his word, so it outranks its folder's.
      const project =
        ticket?.project ?? projectLabelOf(t.facts) ?? projectAt(facts, t.facts.cwd, machine) ?? projectByFolderName(facts.projects, t.facts.cwd);
      return [
        {
          key: `hc:${address(t.facts)}`,
          run: null,
          terminal: t.facts,
          attach: t.attach,
          harness: harness.id,
          machine,
          folder: t.facts.cwd,
          ticket,
          role: isOrch ? "orchestrator" : null,
          project,
          reach: "reachable",
          lost: false,
        },
      ];
    });

  const all = [...runSessions, ...handStarted];
  return all.map((s) => ({ ...s, chat: chatOf(facts, all, s) }));
}

/**
 * When a session began, as far as the facts say: the earlier of its run's
 * start and its terminal's. A run devhq starts is written before its
 * terminal exists; an adopted one began with its terminal, before the
 * adoption.
 */
function beganAt(s: Omit<Session, "chat">): number | null {
  const times = [s.run?.started_at ?? null, s.terminal?.startedAt ?? null].filter((t): t is number => t !== null);
  return times.length === 0 ? null : Math.min(...times);
}

/**
 * A session's chat. A run that knows its session id has that session's
 * chat, or none. Otherwise a chat is its only when it is the one transcript
 * of its harness, filed under its folder, that began after the session did,
 * and no other live session of that harness shares the folder. An older
 * transcript there is an earlier session's, and a wrong chat link is worse
 * than none.
 */
function chatOf(facts: Facts, all: readonly Omit<Session, "chat">[], s: Omit<Session, "chat">): ChatRecord | null {
  if (HARNESS[s.harness].transcripts() === null) return null;
  const sessionId = s.run?.harness_session_id;
  if (sessionId) return facts.chats.find((c) => c.harness === s.harness && c.sessionId === sessionId) ?? null;
  // Transcripts are read on home only.
  if (s.machine !== null) return null;
  const began = beganAt(s);
  if (began === null) return null;
  const sharing = all.filter((o) => o.machine === null && o.harness === s.harness && o.folder === s.folder);
  if (sharing.length !== 1) return null;
  const claimedIds = new Set(all.flatMap((o) => (o.run?.harness_session_id ? [o.run.harness_session_id] : [])));
  const since = facts.chats.filter(
    (c) => c.harness === s.harness && c.folder === s.folder && !claimedIds.has(c.sessionId) && c.startedAt >= began,
  );
  return since.length === 1 ? since[0] : null;
}

// ── What a session calls itself ─────────────────────────────────────────────

/** Lowercase letters and digits only, so "devhq v2", "devhq-v2" and "Devhq V2" are one name. */
const nameKey = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** A program's or shell's bare name, as nameKey has it: a title that says only this names nothing. */
const PROGRAM_NAMES = new Set(["agy", "antigravity", "claude", "claudecode", "codex", "pi", "zsh", "bash", "sh", "fish", "node", "bun", "vim", "nvim"]);

/** Herdr's own tab names, which say nothing about what runs in them. */
const DEFAULT_TAB = /^(?:tab\s*\d+|main|shell|terminal)$/i;

/**
 * A name as a person reads it: without the status glyph an agent puts
 * before its title (● ✳ ⠋ ◑), and none at all when what is left is a path,
 * a shell's user@host prompt, or the bare name of the program.
 */
function cleanName(raw: string | null | undefined): string | null {
  const name = raw?.replace(/^[\p{So}•·\s]+/u, "").trim();
  if (!name || /^(?:\/|~(?:[/\\]|$))/.test(name) || /^[\w.-]+@[\w.-]+:/.test(name) || PROGRAM_NAMES.has(nameKey(name))) return null;
  return name;
}

/** Herdr's tab, from `where` ("space / tab"), unless it is one Herdr named. */
function tabOf(where: string | undefined): string | null {
  const w = where?.trim();
  if (!w) return null;
  const slash = w.indexOf(" / ");
  const tab = cleanName(slash === -1 ? w : w.slice(slash + 3));
  return tab && !DEFAULT_TAB.test(tab) ? tab : null;
}

/**
 * What a session is called, apart from its ticket: the name its Herdr
 * terminal was given, else the tab it sits in, else the title its terminal
 * or chat shows; a title that says the name and more stands for it, and a
 * tab with a different title says both. null when it has none of these, so
 * a caller falls back to its folder.
 */
export function sessionDisplayName(s: Pick<Session, "terminal" | "chat">): string | null {
  if (isOrchestratorTerminal(s.terminal)) return "Orchestrator";
  const name = cleanName(s.terminal?.name);
  const tab = tabOf(s.terminal?.labels.where);
  const title = cleanName(s.terminal?.title) ?? cleanName(s.chat?.title);
  const fuller = (short: string): string | null => {
    const [k, t] = [nameKey(short), title === null ? "" : nameKey(title)];
    return k !== "" && t !== k && t.includes(k) ? title : null;
  };
  if (name) return fuller(name) ?? name;
  if (tab && title) return fuller(tab) ?? (nameKey(tab) === nameKey(title) ? tab : `${tab} — ${title}`);
  return tab ?? title;
}

// ── Naming a session ────────────────────────────────────────────────────────

/** What a verb was asked about: a ticket, a run, or a terminal, and the session it names, if any is live. */
export interface Target {
  ticket: TicketFact | null;
  run: Run | null;
  session: Session | null;
}

const TERMINAL_ADDRESS = /^(?:([^/\s]+)\/)?(t[0-9a-z]+)$/;

/**
 * A target as he types it: a ticket's slug (its live run's session, else a
 * session in its workspace), a run id (`12`), or a terminal (`t3`, or
 * `workstation/t3` on another machine).
 */
export function findTarget(facts: Facts, sessions: readonly Session[], target: string): Target {
  const ticket = facts.tickets.find((t) => t.slug === target);
  if (ticket) {
    const onTicket = sessions.filter((s) => s.ticket?.id === ticket.id);
    const session = onTicket.find((s) => s.run !== null) ?? onTicket[0] ?? null;
    return { ticket, run: session?.run ?? null, session };
  }
  if (/^\d+$/.test(target)) {
    const run = facts.runs.find((r) => r.id === Number(target)) ?? null;
    if (run) {
      return { ticket: facts.tickets.find((t) => t.id === run.ticket_id) ?? null, run, session: sessions.find((s) => s.key === runKey(run.id)) ?? null };
    }
  }
  const m = TERMINAL_ADDRESS.exec(target);
  if (m) {
    const [, machine = null, id] = m;
    const session = sessions.find((s) => s.terminal?.ref.id === id && s.terminal.ref.machine === machine) ?? null;
    if (session) return { ticket: session.ticket, run: session.run, session };
  }
  throw new DevhqError(`Nothing called "${target}" is here: no ticket, run or agent's terminal by that name.`, "TARGET_NOT_FOUND", {
    hint: "Name a ticket (devhq-42), a run (12) or a terminal (t3, or workstation/t3 on another machine).",
  });
}
