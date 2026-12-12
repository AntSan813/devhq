/**
 * How the command line writes each verb's result for a person (design §4:
 * cli/ holds "text renderers"). Pure: a result in, lines out. Under --json
 * the same lines go to stderr. Copy follows ui-spec 9: plain, short, the
 * agent quoted and never paraphrased, and no command offered that would
 * reply to an agent.
 */
import { homedir } from "os";
import { basename } from "path";
import type { ChatDestination } from "../core/agents/chat";
import type { BlockedView } from "../core/agents/harness";
import type { Started } from "../core/agents/launch";
import { fuelWordsOf } from "../core/fuel";
import { LOG_RANGES, partsText, type Logbook } from "../core/logbook";
import { stoppedRunning, type Card, type Deck, type Move, type Route, type SessionRef, type TidyItem } from "../core/needs";
import type { Screen } from "../core/verbs";
import { WORDS, type StateWord } from "../core/state-words";
import type { Todo } from "../core/transcripts/reader";
import type { Actor } from "../core/ledger/events";
import type { Run } from "../core/ledger/runs";
import { STARTED_BY } from "../core/peek";
import type { MemoryLink } from "../core/memory-link";
import type { ProjectEdit } from "../core/project-edit";
import type { UserConfig } from "../core/user-config";
import { formatDuration, formatStamp, formatWhen } from "../core/when";
import { addRepoText, cleanupText, convertText, createText, listText, statusText } from "./workspace-text";
import { fleetText } from "./fleet-text";
import { ticketArchiveText, ticketDepAddText, ticketDepRmText, ticketEditText, ticketNewText, ticketRankText, ticketStatusText, undoHead } from "./ticket-text";
import { viewListText, viewMoveText, viewRestoreText, viewRmText, viewSaveText } from "./view-text";
import {
  taskAddText,
  taskBlockText,
  taskDoneText,
  taskListText,
  taskReopenText,
  taskReplyText,
  taskResolveText,
  taskRmText,
  taskStartText,
  taskUnblockText,
  taskViewText,
} from "./task-text";
import { bold, dim, icons } from "../ui";

type Lines = string[];

// ── Shared bits ─────────────────────────────────────────────────────────────


/** A folder as he'd type it on this machine. */
const tilde = (folder: string): string => {
  const home = homedir();
  return folder === home || folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder;
};

const cut = (s: string, width: number): string => (s.length <= width ? s : `${s.slice(0, width - 1)}…`);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What a card or boat is about, for its first column: the ticket's slug, or its folder's name. */
const tagOf = (c: { ticket: { slug: string } | null; session: SessionRef | null }): string =>
  c.ticket?.slug ?? (c.session ? basename(c.session.folder) : "");

/** How to name it to another verb: exactly its session, when it has one. */
const targetOf = (c: { ticket: { slug: string } | null; session: SessionRef | null }): string | null => c.session?.target ?? c.ticket?.slug ?? null;

/** What he runs at a desk (Y9): Herdr's command introduced as Herdr's; another backend's as it is. */
const atDesk = (argv: readonly string[]): string => `At a desk${argv[0] === "hc" ? " · Herdr's command" : ""}: ${argv.join(" ")}`;

export function chatLines(chat: ChatDestination): Lines {
  switch (chat.kind) {
    case "remote":
      return [chat.line, chat.url];
    case "herdr":
      return [chat.line, `${chat.why}. ${atDesk(chat.attach)}`];
    case "none":
      return [`No chat to open: ${chat.why}.${chat.attach ? ` ${atDesk(chat.attach)}` : ""}`];
  }
}

/** W24, W25: the reading when there is one, else Herdr's message in quotes with no lead-in. */
function blockedLines(view: BlockedView | null, message: string | null): Lines {
  if (view?.says === "asks") return [`Asks you: ${view.text}`, ...(view.options ? [`It offers: ${view.options.join(" · ")}`] : [])];
  if (view?.says === "wants-to-run") return [`Wants to run: ${view.text}`];
  if (view?.says === "wants-to-use") return [`Wants to use ${view.tool}: ${view.text}`];
  return message === null ? [] : [`"${message}"`];
}

// ── home ────────────────────────────────────────────────────────────────────

/** Each project's lines in range, three at most (ui-spec 2.1, region 4). */
function logbookLines(book: Logbook, now: number): Lines {
  const lines: Lines = [];
  for (const g of book.groups) {
    lines.push(`  ${bold(g.project)}`);
    for (const e of g.shown) lines.push(`    ${formatWhen(e.at, now).padEnd(10)}${partsText(e.parts)}`);
    if (g.folded.length > 0) lines.push(dim(`    and ${g.folded.length} more`));
  }
  return lines;
}

function factLines(c: Card): Lines {
  switch (c.kind) {
    case "blocked":
      return blockedLines(c.view, c.message);
    case "died":
      if (c.what.cause === "service") return [`${stoppedRunning(c.what.service)}.`, ...(c.what.restart ? [`To restart it: ${c.what.restart}`] : [])];
      if (c.what.cause === "lost") return ["Its terminal is gone."];
      return c.what.message === null ? ["Herdr reports an error."] : [`"${c.what.message}"`];
    case "review":
      return [c.firstLine === null ? `${plural(c.count, "review")} waiting.` : `"${c.firstLine}"${c.count > 1 ? ` The first of ${c.count}.` : ""}`];
    case "finished":
      return c.lastLine === null ? [] : [`"${c.lastLine}"`];
  }
}

/** The move as a command where one exists in S1, with a Blocked card's chat destination (W9). */
function moveLines(c: Card): Lines {
  const target = targetOf(c);
  const move: Move = c.move;
  switch (move.kind) {
    case "open-chat": {
      // A Review card's open also takes it off the list (W5): its own verb.
      const command = c.kind === "review" && c.ticket ? `devhq review open ${c.ticket.slug} ${c.pr.number} --project ${c.pr.project}` : target && `devhq open ${target}`;
      return command ? [`${command}${c.session ? `   ${c.session.chat.line}` : ""}`] : [];
    }
    case "start":
      return c.ticket ? [`devhq start ${c.ticket.slug}`] : [];
    case "seen":
      return c.ticket ? [`devhq seen ${c.ticket.slug}${move.latest ? "" : ` --run ${move.run}`}`] : [];
    case "resume":
      return c.ticket ? [`devhq resume ${c.ticket.slug}`] : [];
  }
}

function cardLines(c: Card, now: number): Lines {
  const who =
    c.kind === "review" ? `PR ${c.pr.number} · ${c.reviewer}` : c.session ? `${c.session.harness} · ${c.session.machine}` : "";
  const when =
    c.at === null ? "unknown" : c.kind === "blocked" || c.kind === "died" ? formatDuration(now - c.at) : formatWhen(c.at, now);
  const title = c.ticket?.title ?? (c.session ? tilde(c.session.folder) : "");
  // Columns as design 02 §5.2's sample has them; a long machine name pushes the time along rather than into it.
  const head = `  ${c.kind.padEnd(10)}${cut(tagOf(c), 12).padEnd(13)}${cut(title, 34).padEnd(36)}${who.padEnd(Math.max(19, who.length + 2))}${when}`;
  return [head.trimEnd(), ...[...factLines(c), ...moveLines(c)].map((l) => `            ${l}`)];
}

function boatsLine(sea: Route[], words: StateWord[]): string {
  return sea
    .flatMap((r) => [...r.stops.flatMap((s) => s.boats), ...(r.rock?.boats ?? []), ...r.boats])
    .filter((b) => words.includes(b.word))
    .map((b) => `${b.session.harness} ${b.ticket ?? basename(b.session.folder)}${b.word === "quiet" ? " (quiet)" : ""}`)
    .join(" · ");
}

function tidyLines(t: TidyItem): Lines {
  switch (t.kind) {
    case "merged":
      // Ruling 8: the fact first, then the command: Remove it's own, which removes it only while it is so.
      return [`${t.branch} in ${t.project} is merged. Every commit is on a remote. To remove it: devhq workspace cleanup --merged ${t.event}`];
    case "missing-folder":
      return [`${t.branch} in ${t.project}: its folder is gone (${tilde(t.dir)}). To record it removed: ${t.command}`];
    case "resumable": {
      const width = Math.max(...t.sessions.map((s) => `devhq ${s.move} ${s.ticket.slug}`.length)) + 3;
      return [
        `${plural(t.sessions.length, "session")} can be resumed since ${t.machine} restarted:`,
        ...t.sessions.map((s) =>
          `  ${`devhq ${s.move} ${s.ticket.slug}`.padEnd(width)}${s.harness} on ${s.ticket.title}${s.move === "start" ? " (afresh: devhq doesn't know its conversation)" : ""}`,
        ),
      ];
    }
    case "filed": {
      const slugs = t.tickets.map((f) => f.slug);
      const named = slugs.length <= 5 ? slugs.join(", ") : `${slugs.slice(0, 4).join(", ")} and ${slugs.length - 4} more`;
      return [`${plural(slugs.length, "ticket")} filed by agents ${slugs.length === 1 ? "is" : "are"} in your inbox (${named}): devhq ticket view ${slugs[0]}`];
    }
  }
}

export function homeText(r: Deck & { at: number; home: string; logbook: Logbook }): Lines {
  const cards = [...r.shown, ...r.more];
  const boats = r.sea.reduce((n, route) => n + route.stops.reduce((m, s) => m + s.boats.length, 0) + (route.rock?.boats.length ?? 0) + route.boats.length, 0);
  const lines: Lines = [bold(`devhq · ${formatStamp(r.at)} · ${r.home}`), ""];

  // A machine that couldn't answer may hold what waits: no first run, and no all clear (ui-spec 1.4).
  const partial = r.unanswered.some((u) => u.source === "machines") || r.machines.some((m) => m.reach === "out-of-reach");
  if (cards.length === 0 && partial) {
    lines.push("Nothing waiting that devhq can see.");
  } else if (cards.length === 0 && boats === 0 && r.sea.length === 0) {
    lines.push("Nothing here yet. Start an agent anywhere and it will appear.", dim("  devhq projects add <url|path>"));
  } else if (cards.length === 0) {
    lines.push(`All clear. Nothing is waiting on you. ${plural(r.counts.sailing, "agent")} ${r.counts.sailing === 1 ? "is" : "are"} sailing.`);
  } else {
    lines.push(bold(`WAITING ON YOU  ${r.counts.waiting}`));
    for (const c of r.shown) lines.push(...cardLines(c, r.at));
    if (r.more.length > 0) {
      lines.push(dim(`  ${r.more.length} more waiting`));
      for (const c of r.more) lines.push(...cardLines(c, r.at));
    }
  }

  lines.push("");
  const sailing = boatsLine(r.sea, ["sailing", "quiet"]);
  const anchored = boatsLine(r.sea, ["anchored"]);
  lines.push(`${bold("SAILING")}   ${r.counts.sailing}${sailing ? `   ${sailing}` : ""}`);
  lines.push(`${bold("ANCHORED")}  ${r.counts.anchored}${anchored ? `   ${anchored}` : ""}`);
  if (r.fuel.length > 0) lines.push(`${bold("FUEL")}  ${r.fuel.map((g) => `${g.harness} ${fuelWordsOf(g, r.at)}`).join("; ")}`);
  for (const m of r.machines.filter((m) => m.reach === "out-of-reach")) {
    lines.push(`${bold("OUT OF REACH")}  ${m.name}${m.why ? dim(`  ${m.why}`) : ""}`);
  }
  for (const u of r.unanswered.filter((u) => u.source === "machines")) lines.push(`${bold("MACHINES")}  unknown  ${dim(u.why)}`);
  for (const u of r.unanswered.filter((u) => u.source === "transcripts")) lines.push(dim(`Chat links and quiet are missing: ${u.why}.`));
  const range = LOG_RANGES.find((l) => l.range === r.logbook.range)!.label;
  lines.push("", bold(`LOGBOOK  ${range.toLowerCase()}`));
  lines.push(...(r.logbook.groups.length === 0 ? [dim(`  Nothing logged ${range.toLowerCase()}.`)] : logbookLines(r.logbook, r.at)));
  if (r.tidy.length > 0) {
    lines.push("");
    lines.push(dim(`Tidy: ${plural(r.tidy.length, "thing")} that can wait.`));
    for (const t of r.tidy) lines.push(...tidyLines(t).map((l) => dim(`  ${l}`)));
  }
  return lines;
}

// ── agent.open, agent.peek ──────────────────────────────────────────────────

export const openText = (r: { chat: ChatDestination }): Lines => chatLines(r.chat);

export const reviewOpenText = (r: { chat: ChatDestination; to: { kind: "chat" | "review"; url: string }; acknowledged: number }): Lines => [
  ...(r.to.kind === "review" ? [`Read the review on the pull request: ${r.to.url}`] : chatLines(r.chat)),
  ...(r.acknowledged > 0 ? [dim(`${plural(r.acknowledged, "review")} off the waiting list.`)] : []),
];

const TODO_MARK = { done: "✓", current: "▸", waiting: "·" } as const;

export function peekText(r: {
  ticket: { slug: string; title: string; project: string } | null;
  session: SessionRef | null;
  word: StateWord | null;
  since: number | null;
  turn: number | null;
  blocked: { view: BlockedView | null; message: string | null } | null;
  error: { message: string | null } | null;
  chat: ChatDestination;
  todo: Todo | null;
  started: { at: number; by: Actor } | null;
  ended: { at: number; reason: Run["end_reason"] } | null;
  attach: string[] | null;
  screen: Screen;
}): Lines {
  const now = r.screen.ok ? r.screen.readAt : Date.now();
  const lines: Lines = [];
  const state = r.word ? WORDS[r.word].text : r.ended ? "ended" : "no agent";
  const facts = [
    state[0].toUpperCase() + state.slice(1),
    ...(r.session ? [r.session.harness, r.session.machine] : []),
    ...(r.turn ? [`turn ${r.turn}`] : []),
    ...(r.since !== null ? [`for ${formatDuration(now - r.since)}`] : []),
  ];
  lines.push(bold(facts.join(" · ")));
  if (r.ticket) lines.push(`${r.ticket.title} · ${r.ticket.project} · ${r.ticket.slug}`);
  else if (r.session) lines.push(`${tilde(r.session.folder)} · not on a ticket`);

  if (r.error) lines.push("", bold("What went wrong"), `  ${r.error.message === null ? "Herdr reports an error and says nothing more." : `"${r.error.message}"`}`);
  if (r.blocked) {
    lines.push("", bold("What it's waiting for"));
    const reading = blockedLines(r.blocked.view, r.blocked.message);
    lines.push(...reading.map((l) => `  ${l}`));
    // W24: hc's message beneath the reading, verbatim.
    if (r.blocked.view && r.blocked.message !== null) lines.push(dim(`  ${r.blocked.message}`));
  }

  lines.push("", bold("Its chat"), ...chatLines(r.chat).map((l) => `  ${l}`));

  lines.push("");
  if (r.screen.ok) {
    const d = new Date(r.screen.readAt);
    const at = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
    lines.push(bold(`Screen · ${r.screen.terminal} · read ${at}`), r.screen.text.replace(/\n+$/, ""));
    lines.push(dim(`A reading, not a terminal. Nothing typed here reaches the agent.${r.screen.complete ? "" : " It may be cut short: Herdr read only the visible screen."}`));
  } else {
    lines.push(r.screen.why);
  }

  if (r.todo && r.todo.total > 0) {
    lines.push("", bold(`To-do  ${r.todo.done} of ${r.todo.total}`));
    for (const item of r.todo.items) lines.push(`  ${TODO_MARK[item.state]} ${item.state === "current" ? bold(item.text) : item.text}`);
  }

  const more = [
    ...(r.started ? [`Started ${formatWhen(r.started.at, now)}, by ${STARTED_BY[r.started.by]}`] : []),
    ...(r.ended ? [`Ended ${formatWhen(r.ended.at, now)}${r.ended.reason ? ` (${r.ended.reason})` : ""}`] : []),
    ...(r.attach ? [atDesk(r.attach)] : []),
  ];
  if (more.length > 0) lines.push("", ...more.map((l) => dim(l)));
  return lines;
}

// ── agent.start, agent.resume, agent.stop, ticket.ready ─────────────────────

/** What design §5.2's sample shows: the workspace and its addresses, the terminal and what it was told, fuel, and what's next. */
export function startText(r: Started): Lines {
  const at = r.run.started_at;
  const ws = r.workspace;
  const repos = plural(ws.repos, "repo");
  const urlWidth = Math.max(0, ...ws.urls.map((u) => u.service.length));
  const told = r.told === null ? "It opened idle and was told nothing." : `It was told: "${r.told}"`;
  const lines: Lines = [
    `${icons.check} Workspace ${bold(ws.branch)} on ${r.machine} (${ws.project}, ${repos})${ws.made ? dim(", made now") : ""}`,
    `    ${tilde(ws.dir)}`,
    ...ws.urls.map((u) => `    ${u.service.padEnd(urlWidth)}   ${u.url}   ${dim(`:${u.port}`)}`),
    r.resumed === null
      ? `${icons.check} ${r.harness} started as ${bold(r.terminal)}. ${told}`
      : `${icons.check} ${r.harness} carries on run #${r.resumed}'s conversation as ${bold(r.terminal)}. ${told}`,
    ...(r.fuel ? [`    fuel: ${r.harness} ${fuelWordsOf(r.fuel, at)}`] : []),
    ...(r.replaced ? [dim(`    It took the ticket from run #${r.replaced.run}, which ended ${r.replaced.reason}.`)] : []),
    ...r.notes.map((n) => `${icons.warn} ${n}`),
    "",
    bold("What's next"),
  ];
  const next: [string, string][] = [
    [`devhq open ${r.ticket.slug}`, r.remote ? `its chat (Remote Control · ${r.remote})` : "where its chat is"],
    [`devhq peek ${r.ticket.slug}`, "see its screen"],
    [r.attach.join(" "), "take the keyboard"],
  ];
  const width = Math.max(...next.map(([c]) => c.length)) + 3;
  return [...lines, ...next.map(([c, d]) => `  ${c.padEnd(width)}${dim(d)}`)];
}

export function stopText(r: { target: string; ticket: string | null; run: Run | null; killed: string | null; ended: boolean; resumable: boolean }): Lines {
  const name = r.ticket ?? r.target;
  if (!r.run && r.killed) return [`${icons.check} Stopped the session in ${bold(r.killed)}: killed it and everything running in it.`];
  if (!r.run || !r.ended) return [`${icons.dot} ${dim(`No agent is running on ${name}: nothing to stop.`)}`];
  const head = r.killed
    ? `${icons.check} Stopped ${r.run.harness} on ${bold(name)}: killed ${r.killed} and everything running in it. Run #${r.run.id} ended.`
    : `${icons.check} Run #${r.run.id} on ${bold(name)} ended (${r.run.end_reason}): nothing was running to kill.`;
  return [head, ...(r.resumable && r.ticket ? [dim(`  devhq resume ${r.ticket} carries on its conversation.`)] : [])];
}

export function runForgetText(r: { run: Run; forgotten: boolean; ticket: string | null; machine: string; terminal: string | null; kill: string[] | null }): Lines {
  const what = `run #${r.run.id}, ${r.run.harness}${r.ticket ? ` on ${bold(r.ticket)}` : ""}`;
  if (!r.forgotten) return [`${icons.dot} ${dim(`Nothing to forget: ${what} already ended (${r.run.end_reason ?? "ended"}) at ${formatStamp(r.run.ended_at!)}.`)}`];
  return [
    `${icons.check} Forgot ${what}: it ended as lost.`,
    r.kill
      ? `  Its terminal may still be running on ${r.machine}: devhq stopped nothing. To stop it there, ${r.kill[0] === "hc" ? "Herdr's command" : "run"}: ${r.kill.join(" ")}`
      : `  Its terminal may still be running on ${r.machine}: devhq stopped nothing, and never learned where it is.`,
  ];
}

// ── config.show, config.set ─────────────────────────────────────────────────

export function configShowText(r: { config: UserConfig; path: string; editable: readonly string[]; pairing: { said: string; how: string } }): Lines {
  const keys = [...r.editable, "require_pairing"];
  const width = Math.max(...keys.map((k) => k.length));
  return [
    dim(`From ${tilde(r.path)}:`),
    ...keys.map((k) => `  ${k.padEnd(width)}  ${String(r.config[k as keyof UserConfig]) || dim("(unset)")}`),
    dim(`devhq config set --<setting> <value> changes one. ${r.pairing.said}`),
  ];
}

export const configSetText = (r: { changed: string[]; path: string }): Lines =>
  r.changed.length === 0 ? [`${icons.dot} ${dim("Nothing changed: each setting was already so.")}`] : [`${icons.check} Saved ${r.changed.join(", ")} in ${tilde(r.path)}.`];

export function ticketReadyText(r: { tickets: { slug: string; title: string; project: string }[] }): Lines {
  if (r.tickets.length === 0) {
    return [dim("No ticket is ready. A ticket is ready when its status is refined, everything it depends on is done or archived, and no agent is on it.")];
  }
  const width = Math.max(...r.tickets.map((t) => t.slug.length));
  const pWidth = Math.max(...r.tickets.map((t) => t.project.length));
  return [
    ...r.tickets.map((t) => `${t.slug.padEnd(width)}  ${dim(t.project.padEnd(pWidth))}  ${t.title}`),
    dim(`devhq start --next starts ${r.tickets[0].slug}, the first.`),
  ];
}

// ── agent.adopt, agent.project, seen ────────────────────────────────────────

export const adoptText = (r: { run: Run; ticket: string; made: boolean; terminal: string; machine: string }): Lines => [
  `${icons.check} Adopted ${r.terminal} on ${r.machine} as run #${r.run.id}: ${r.run.harness} on ${bold(r.ticket)}${r.made ? ", a new ticket, in progress" : ""}.`,
];

export const mapProjectText = (r: { terminal: string; project: string | null; was: string | null }): Lines => [
  r.project === r.was
    ? `${icons.dot} ${dim(`${r.terminal} is ${r.project === null ? "on no project" : `mapped to ${r.project}`} already.`)}`
    : r.project === null
      ? `${icons.check} Took ${r.terminal} off ${bold(r.was ?? "its project")}.`
      : `${icons.check} Mapped ${r.terminal} to ${bold(r.project)}${r.was ? dim(` (was ${r.was})`) : ""}.`,
];

export const seenText = (r: { ticket: string; event: number }): Lines => [
  `${icons.check} Marked ${bold(r.ticket)} seen.`,
  dim(`  devhq seen undo ${r.event} takes it back.`),
];

export const seenUndoText = (r: { removed: boolean }): Lines => [
  r.removed ? `${icons.check} Took back the seen mark.` : `${icons.dot} ${dim("That seen mark is already gone.")}`,
];

// ── ticket.file, ticket.note ────────────────────────────────────────────────

type FiledRef = { slug: string; title: string; project: string };

export const ticketFileText = (r: { ticket: FiledRef; from: string | null }): Lines => [
  `${icons.check} Filed ${bold(r.ticket.slug)} ${dim("·")} ${r.ticket.title}`,
  dim(`  in the inbox, ${r.ticket.project}${r.from ? `; filed from ${r.from}` : ""}. Don't do it: carry on with yours.`),
];

export const ticketNoteText = (r: { ticket: FiledRef }): Lines => [
  `${icons.check} Added the note to ${bold(r.ticket.slug)}'s technical details.`,
];

// ── project.link-memory ─────────────────────────────────────────────────────

export function linkMemoryText(r: MemoryLink): Lines {
  if (r.after === null) return [`${icons.check} ${r.project}'s folders are already mapped in ${tilde(r.path)}${r.key === r.project ? "" : `, as ${r.key}`}.`];
  return [
    `${tilde(r.path)}, for ${r.project}:`,
    ...(r.before === null ? [] : [`  - ${r.before}`]),
    `  + ${r.after}`,
    r.written ? `${icons.check} Wrote ${tilde(r.path)}.` : dim("Nothing written (--dry-run)."),
  ];
}

// ── project.edit, project.rename ────────────────────────────────────────────

export function projectEditText(r: ProjectEdit & { relabelled: number }): Lines {
  if (!r.changed) return [`${icons.dot} ${dim(`${r.name} is already so: nothing changed.`)}`];
  return [
    ...(r.name === r.was ? [] : [`${icons.check} Renamed ${bold(r.was)} to ${bold(r.name)}.`]),
    ...(r.repo === r.wasRepo ? [] : [`${icons.check} ${bold(r.name)} is at ${tilde(r.repo)} now ${dim(`(was ${tilde(r.wasRepo)})`)}.`]),
    // Each worktree reads its own devhq.yaml, so a branch names it so once it has the change.
    ...(r.yamlUpdated ? [dim(`  ${tilde(r.repo)}/devhq.yaml names it ${r.name} now. Commit it, so its branches' worktrees do too.`)] : []),
    ...(r.yamlRefused ? [`${icons.warn} Its devhq.yaml still names it ${r.was}: ${r.yamlRefused} Change project.name there by hand.`] : []),
    ...(r.relabelled > 0 ? [dim(`  ${plural(r.relabelled, "live terminal")} now ${r.relabelled === 1 ? "shows" : "show"} under ${r.name}.`)] : []),
  ];
}

/** Each verb's renderer, by name. Every verb the command line names has one (a test holds it). */
export const TEXT: Readonly<Record<string, (result: any) => Lines>> = {
  home: homeText,
  "agent.open": openText,
  "review.open": reviewOpenText,
  "agent.peek": peekText,
  "agent.adopt": adoptText,
  "agent.project": mapProjectText,
  "agent.start": startText,
  "agent.resume": startText,
  "agent.stop": stopText,
  "run.forget": runForgetText,
  "ticket.ready": ticketReadyText,
  seen: seenText,
  "seen.undo": seenUndoText,
  "ticket.file": ticketFileText,
  "ticket.note": ticketNoteText,
  "project.link-memory": linkMemoryText,
  "project.edit": projectEditText,
  "project.rename": projectEditText,
  "config.show": configShowText,
  "config.set": configSetText,
  "workspace.create": createText,
  "workspace.list": (r) => listText(r),
  "workspace.status": (r) => statusText(r),
  "workspace.cleanup": cleanupText,
  "workspace.convert": convertText,
  "workspace.add-repo": addRepoText,
  fleet: fleetText,
  // S4-B
  "ticket.new": ticketNewText,
  "ticket.edit": ticketEditText,
  "ticket.status": ticketStatusText,
  "ticket.dep.add": ticketDepAddText,
  "ticket.dep.rm": ticketDepRmText,
  "ticket.rank": ticketRankText,
  "ticket.archive": ticketArchiveText,
  "view.list": viewListText,
  "view.save": viewSaveText,
  "view.rm": viewRmText,
  "view.move": viewMoveText,
  "view.restore": viewRestoreText,
  undo: (r) => [undoHead(r), ...(TEXT[r.undone.verb]?.(r.result) ?? [])],
  // v2 Phase 1
  "task.add": taskAddText,
  "task.list": taskListText,
  "task.view": taskViewText,
  "task.start": taskStartText,
  "task.done": taskDoneText,
  "task.resolve": taskResolveText,
  "task.reopen": taskReopenText,
  "task.block": taskBlockText,
  "task.unblock": taskUnblockText,
  "task.reply": taskReplyText,
  "task.rm": taskRmText,
};

