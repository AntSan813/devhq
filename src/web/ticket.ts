/**
 * The Ticket page at /t/:slug (ui-spec 2.5): one ticket, in phone order,
 * which is document order (R9): its head (status control and verbs), its
 * Task Board, its fields edited in place, its images, then what is
 * happening on it now, the agent's to-do list, what it waits on and holds
 * up, and its log. The ticket's own words come first, so a phone opens on
 * them rather than on an empty Now; what is waiting on him is already in
 * the head.
 *
 * Every change is a form that posts and redirects with scripts off (F1):
 * one verb each (ticket.edit, ticket.status or ticket.archive, ticket.dep.*,
 * task.*, undo), as the verb table names it. An edit carries what the page showed
 * (`was`), so one made on a ticket that changed since is refused, and the
 * page comes back with the refusal beside its field and what he typed still
 * in it (A7; B's TICKET_CHANGED). The refusal is the page itself, answered
 * to the post: a long field's text can't ride a redirect's address. A
 * change that can be undone says so in a toast with Undo (W12); Stop asks
 * twice (N3), through Peek's own route, which comes back here.
 *
 * Each region is a pure function of a TicketView and is what GET
 * /region/ticket.<slug>.<part> returns; the live hub watches them. A region
 * holding what he typed and hasn't saved isn't swapped (F8; the page's
 * script marks it held).
 *
 * Images are files (S4 ruling 8, D's ticket-images.ts), uploaded as
 * multipart/form-data with scripts off, and served fenced (ruling 7) from
 * the ticket's own folder: its real path inside it, never through a link,
 * of the four kinds devhq keeps, sandboxed with no source of its own.
 * Taking one off destroys it, so it asks twice (N3).
 */
import { lstatSync, realpathSync } from "fs";
import { basename, dirname, join } from "path";
import { withSavedAttachments } from "../core/chrome-feedback";
import { THREAD_ID_PATTERN, THREAD_MESSAGE_ID_PATTERN } from "../core/chrome-protocol";
import type { Device } from "../core/devices";
import type { Facts } from "../core/facts";
import { getEvent } from "../core/ledger/events";
import { logWarn, toErrorPayload } from "../core/logger";
import { stripMarkdownInline } from "../core/markdown";
import { refreshPrimers } from "../core/primer";
import { isShotName } from "../core/shots";
import { sessionsOf, type Session } from "../core/sessions";
import { WORDS } from "../core/state-words";
import { getTask, listTasks, type Task, type TaskKind, type TaskMessage, type TaskStatus } from "../core/tasks";
import { isOpen, startable, stoppedRunning, type FinishedCard, type Launch } from "../core/needs";
import { STARTED_BY, startOffered, type AgainMove } from "../core/peek";
import { projectChartHref } from "../core/sea-snapshot";
import { fieldWordOf, readTicketPage, ticketWorkspace, type TicketMention, type TicketPage, type TicketService } from "../core/ticket-page";
import { addTicketImage, ACCEPTED_IMAGES, imageTypeOf, MAX_TICKET_IMAGE_BYTES, refuseUnkeepable, removeTicketImage, ticketImagesDir, type TicketImage } from "../core/ticket-images";
import { getTicketBySlug, isValidStatus, STATUS_ROUTE, type Ticket, type TicketStatus } from "../core/tickets";
import { fieldText, type EditField } from "../core/ticket-verbs";
import { readArgs, verbNamed, type VerbContext, type VerbResult } from "../core/verbs";
import { DevhqError } from "../ui";
import { confirmedRun, confirmToken, CONFIRM_MS, REMOVE_ARMED, spendToken, STOP_ARMED } from "./confirm";
import type { ServiceAnswer, ServiceVerb, WebContext } from "./context";
import { cls, html, markdown, raw, type Html } from "./html";
import { moveName, startAction, startName } from "./moves";
import { autofocusIf, directUrl, idOf, launchLine, logPart, notSavedSaid, PENNANT, restartAtDesk, sessionMove, since, stateWord, STATUS_WORD, statusHeading, ticketHref, ticketLink, tilde, when, WORD_MEANING } from "./parts";
import { PEEK_ASSETS, todoSection } from "./peek";
import type { WebRequest } from "./routes";
import { fencedFile, FENCE } from "./shots";
import { bannersRegion, page, signalAttrs } from "./shell";
import { terminalPath } from "./terminal-socket";
import type { Frame } from "./view";
import { cardFact, KIND, reviewMove } from "./waiting";

/**
 * What routes.ts lends the pages G added, so they share its reads and its
 * one way of acting without importing it back: the facts a page reads, the
 * frame (banners, count), the drop of what is kept after a change, a verb's
 * context for a request, a page's response, and act (a verb for a form
 * post, then a redirect).
 */
export interface RouteKit {
  pageFacts(web: WebContext): Promise<Facts>;
  frameFrom(web: WebContext, facts: Facts, sessions: readonly Session[], who: { canChange: boolean; machine: string }): Frame;
  changed(web: WebContext): void;
  verbContext(web: WebContext, device: Device | null): VerbContext;
  /** A page's HTML, with devhq's headers (its CSP). */
  htmlResponse(body: string, status?: number): Response;
  act(
    r: WebRequest,
    verb: string,
    args: Record<string, unknown> | (() => Record<string, unknown>),
    done: (result: VerbResult) => { toast: string; undo: string | null; said: Record<string, string> },
    from: string | null,
    o?: { say?: boolean; keep?: Record<string, string>; at?: string },
  ): Promise<Response>;
}

/** What an action's redirect said: what was done, to what, and the event its Undo takes back. */
export interface TicketDone {
  what: (typeof DONE)[number];
  name: string | null;
  event: number | null;
}

const DONE = ["edited", "unchanged", "moved", "archived", "waits", "unwaits", "seen", "undone", "image", "image-removed", "task-added", "task-moved", "task-replied", "services"] as const;

export interface TicketView {
  page: TicketPage;
  frame: Frame;
  now: number;
  gen: number;
  done: TicketDone | null;
  /** A refusal, answered as this page: why, which field it was about, and what he sent, for the form to hold again. */
  refused: { why: string; field: string | null; sent: Readonly<Record<string, string>> } | null;
  /** Stop's first press came without the script: the token for the second, its run, how long it has left (P3). */
  stopArmed: { token: string; run: number | null; ms: number } | null;
  /** Taking an image off: its first press came without the script (N3). */
  imageArmed: { name: string; token: string; ms: number } | null;
  /** Its tasks, his (pins and the ones he added) first, then the agent's plan; each with only the screenshots still on disk. */
  tasks: readonly Task[];
  /** The host this page was asked by (its Host header), for the services' direct addresses; null rendering for no browser (the live hub's look). */
  requestHost: string | null;
}

export const TICKET_PARTS = ["banners", "head", "now", "todo", "links", "tasks", "fields", "images", "log"] as const;
export type TicketPart = (typeof TICKET_PARTS)[number];

export const ticketRegion = (slug: string, part: TicketPart): string => `ticket.${slug}.${part}`;

/** A region name's ticket and part, or null for a name that isn't the Ticket page's. */
export function parseTicketRegion(name: string): { slug: string; part: TicketPart } | null {
  const m = /^ticket\.(.+)\.([a-z]+)$/.exec(name);
  return m && (TICKET_PARTS as readonly string[]).includes(m[2]!) ? { slug: m[1]!, part: m[2] as TicketPart } : null;
}

/** The fields the page edits in place (T1): ticket-verbs' first six. */
const PAGE_FIELDS = ["title", "overview", "requirements", "story", "technical_details", "blocked_reason"] as const satisfies readonly EditField[];

const FIELD_LABEL: Readonly<Record<(typeof PAGE_FIELDS)[number], string>> = {
  title: "Title",
  overview: "Overview",
  requirements: "Requirements",
  story: "Story",
  technical_details: "Technical details",
  blocked_reason: "Blocked because",
};

const path = (slug: string, rest: string): string => `${ticketHref(slug)}/${rest}`;
const undoPath = (slug: string, event: number): string => path(slug, `undo/${event}`);
export const imagePath = (slug: string, name: string): string => path(slug, `images/${encodeURIComponent(name)}`);
/** A pin's message's `index`th screenshot, served through this ticket's page (a pin is a Chrome thread: its id is the task's). */
export const threadAttachmentPath = (slug: string, threadId: string, messageId: string, index: number): string =>
  path(slug, `threads/${encodeURIComponent(threadId)}/${encodeURIComponent(messageId)}/${index}`);
const THREAD_ATTACHMENT_ROUTE = new RegExp(`^/t/([^/]+)/threads/(${THREAD_ID_PATTERN})/(${THREAD_MESSAGE_ID_PATTERN})/(\\d{1,2})$`);
/** Where a task of this ticket's moves (`status`) or is answered (`reply`). */
const taskPath = (slug: string, id: string, rest: "status" | "reply"): string => path(slug, `tasks/${encodeURIComponent(id)}/${rest}`);

/** The region whose form a refusal about `field` is said beside. */
const refusedIn = (field: string | null): TicketPart | null =>
  field === null
    ? null
    : (PAGE_FIELDS as readonly string[]).includes(field)
      ? "fields"
      : field === "status" || field === "archived_reason"
        ? "head"
        : field === "on"
          ? "links"
          : field === "image"
            ? "images"
            : field === "task"
              ? "tasks"
              : null;

/**
 * A region holding a refusal and what he sent is drawn held (F8, A7): the
 * script swaps no held region (devhq.js held()), so the live update that
 * follows a refused post can't put back the saved form over his text and
 * the refusal. The next post, or a reload, draws it afresh.
 */
const heldIf = (v: TicketView, part: TicketPart): Html | "" => (v.refused && refusedIn(v.refused.field) === part ? raw(" data-held") : "");

/** A refused field as the toast names it (notSavedSaid). */
const refusedWord = (field: string): string =>
  field === "status"
    ? "its status"
    : field === "archived_reason"
      ? "why it is put away"
      : field === "on"
        ? "what it waits on"
        : field === "image"
          ? "the image"
          : field === "task"
            ? "the task"
            : `its ${fieldWordOf(field)}`;

// ── Head ────────────────────────────────────────────────────────────────────

/** "filed by you, 12 Nov", or by an agent with its run and, in its words, why (F4). */
function filedLine(p: TicketPage, now: number): Html {
  const at = when(p.ticket.created_at, now);
  if (p.filed.by === "you") return html`filed by you, ${at}`;
  return html`filed by an agent${p.filed.run === null ? "" : ` (run ${p.filed.run})`}, ${at}${p.filed.reason && html`: <q>${p.filed.reason}</q>`}`;
}

/**
 * The waiting state (2.5, TK4): for each card waiting on him about it, its
 * Pennant, how long, and its fact, so the head never says less than the
 * card: what the agent asks or wants to run, read once (P7); what stopped;
 * the reviewer's first line; "finished, not looked at yet".
 */
function waitingState(p: TicketPage, now: number): Html | null {
  if (p.cards.length === 0) return null;
  return html`<div class="t-cards">${p.cards.map((c) => {
    const k = KIND[c.kind];
    const fact = c.kind === "finished" ? html`<p class="says">finished, not looked at yet</p>` : cardFact(c);
    return html`<div class="${cls("t-card", c.kind)}"><span class="t-wait">${stateWord({ id: `t-${idOf(c.key)}`, word: k.word, meaning: k.meaning, attention: k.attention })}${
      c.at !== null && (c.kind === "blocked" || c.kind === "died" ? since(c.at, now) : when(c.at, now))
    }</span>${fact}</div>`;
  })}</div>`;
}

/**
 * The status control (T2), the only thing on the page that changes the
 * status: a select of every status, Archived among them (#37: delete
 * became Archive, with why), and Move. It posts what the page showed, so a
 * move made on a status that changed since is refused.
 */
function statusControl(v: TicketView): Html {
  const t = v.page.ticket;
  const refused = v.refused?.field === "status" || v.refused?.field === "archived_reason" ? v.refused : null;
  const chosen = refused?.sent.status ?? t.status;
  if (!v.frame.canChange) return html`<p class="t-status"><span class="label">Status</span> ${statusHeading(t.status)} <a class="btn ghost sm" href="/pair">Pair this device</a></p>`;
  return html`<form method="post" action="${path(t.slug, "status")}" class="${cls("t-status", refused && "refused")}" data-status-auto>
    <label class="label" for="t-status">Status</label>
    <select id="t-status" name="status"${refused && raw(' aria-describedby="t-status-err"')}${autofocusIf(refused?.field === "status")}>${STATUS_ROUTE.map((s) => html`<option value="${s}"${s === chosen ? raw(" selected") : ""}>${statusHeading(s)}</option>`)}</select>
    <input type="hidden" name="was" value="${t.status}">
    ${t.status === "archived" && html`<input type="hidden" name="reason-was" value="${t.archived_reason ?? ""}">`}
    <span class="field t-why"><label for="t-reason">Why it is put away</label><input type="text" id="t-reason" name="reason" maxlength="300" autocomplete="off" value="${refused?.sent.reason ?? (t.status === "archived" ? (t.archived_reason ?? "") : "")}"${autofocusIf(refused?.field === "archived_reason")}></span>
    <button type="submit" class="btn ghost sm t-status-go">${moveName("ticket.status")}</button>
    ${refused && html`<p class="err" id="t-status-err" role="alert">${refused.why}</p>`}
  </form>`;
}

/** Stop (P3, N3), through Peek's own route, which comes back here: armed, it says what the second press does, and what it stops. */
function stopControl(v: TicketView): Html | null {
  const p = v.page.peek;
  if (!p.session || !v.frame.canChange) return null;
  const armed = v.stopArmed;
  const run = armed ? armed.run : p.run;
  const slug = v.page.ticket.slug;
  return html`<div class="halt"><form method="post" action="/stop/${encodeURIComponent(slug)}" data-confirm="${STOP_ARMED}"${armed && html` data-armed="1" data-armed-ms="${armed.ms}" data-label="${moveName("agent.stop")}"`}><input type="hidden" name="back" value="ticket">${run !== null && html`<input type="hidden" name="run" value="${run}">`}<input type="hidden" name="token" value="${armed?.token ?? ""}"><button type="submit" class="${armed ? "btn sm" : "btn ghost sm"}">${armed ? STOP_ARMED : moveName("agent.stop")}</button></form><p class="from">It stops the agent and everything running in its terminal.${p.resumable ? " Its conversation can be resumed afterwards." : ""}</p></div>`;
}

/**
 * A move in the head: what it puts in the row of buttons, and the line that
 * says where its control goes or what it starts. The lines sit beneath the
 * whole row, so a long one never pushes the next button away (P1-1). A move
 * whose control is text (W21's place in Herdr) puts that text in the row.
 */
interface Move {
  row: readonly (Html | null | false | "")[];
  line: Html | null;
}

const move = (control: Html | null, line: Html | null = null, beside: Html | null = null): Move =>
  control === null ? { row: [line, beside], line: null } : { row: [control, beside], line };

/** Start an agent, Resume or Start it again, as a post that comes back here, saying what it starts (W27). */
function startVerb(v: TicketView, again: AgainMove, launch: Launch, solid: boolean): Move {
  const slug = v.page.ticket.slug;
  if (!v.frame.canChange) return move(html`<a class="btn ghost" href="/pair">Pair this device</a>`);
  return move(
    html`<form method="post" action="${startAction(again, slug)}"><input type="hidden" name="back" value="ticket"><button type="submit" class="${cls("btn", !solid && "ghost")}">${startName(again)}</button></form>`,
    launchLine(launch),
  );
}

/** The start the page offers with no agent on it (startOffered, which the palette asks too), with what it will start. */
function startOf(v: TicketView): { move: AgainMove; launch: Launch } | null {
  const again = v.page.peek.again;
  const offered = startOffered(v.page.ticket.status, again?.move ?? null);
  return offered && again && { move: offered, launch: again.launch };
}

/** Mark seen (W6), a Finished card's move, as a post that comes back here: it marks only the card the head drew, while it stands as drawn. */
function seenControl(v: TicketView, card: FinishedCard): Html {
  if (!v.frame.canChange) return html`<a class="btn ghost" href="/pair">Pair this device</a>`;
  return html`<form method="post" action="${path(v.page.ticket.slug, "seen")}"><input type="hidden" name="card" value="${card.key}"><button type="submit" class="btn">${moveName("seen")}</button></form>`;
}

/**
 * The head's one solid button (K4, TK4): its first card's move, Mark seen
 * on a finished ticket, its chat or terminal on a blocked one or a stopped
 * service (W4), Resume or Start it again on a lost one, the review's move
 * (W5); with nothing waiting, the session's chat while a run is live, and
 * Start an agent when none is. A lost one on a status that already says
 * why (C6) offers no start, and a lost terminal no chat. Null when there is
 * no such move.
 */
function primary(v: TicketView): { kind: "seen" | "chat" | "start" | "review"; move: Move | null } {
  const p = v.page.peek;
  const t = v.page.ticket;
  const card = v.page.cards[0];
  if (card?.kind === "finished" && card.move.kind === "seen") return { kind: "seen", move: move(seenControl(v, card)) };
  if (card?.kind === "review") return { kind: "review", move: move(reviewMove(card, { canChange: v.frame.canChange, query: "" }, null)) };
  if (card && (card.move.kind === "resume" || card.move.kind === "start"))
    return { kind: "start", move: startable(t.status) ? startVerb(v, card.move.kind === "resume" ? "resume" : "again", card.move.launch, true) : null };
  if (p.session && p.word !== "lost") {
    const to = sessionMove(p.session);
    return { kind: "chat", move: move(to.control, to.line, to.beside) };
  }
  const start = startOf(v);
  return { kind: "start", move: start && startVerb(v, start.move, start.launch, true) };
}

/**
 * The head's verbs (2.5): its one solid move (primary), then, in outline,
 * where he answers its live run when that isn't the solid one (W21), the
 * start when a card's move took the solid place (a review waiting on a
 * ticket no agent is on), Done while it isn't, and Stop. The buttons sit
 * side by side, their lines beneath them in the same order.
 */
function verbs(v: TicketView): Html {
  const p = v.page.peek;
  const t = v.page.ticket;
  const first = primary(v);
  const offered = first.kind === "start" ? null : startOf(v);
  const start = offered && startVerb(v, offered.move, offered.launch, false);
  // A lost terminal's chat is no way to answer it: its move is Resume or Start it again.
  const quiet = p.session && p.word !== "lost" && first.kind !== "chat" && first.kind !== "review" ? sessionMove(p.session, { outline: true }) : null;
  const chat = quiet && move(quiet.control, quiet.line, quiet.control && quiet.beside);
  const done =
    v.frame.canChange &&
    isOpen(t.status) &&
    move(html`<form method="post" action="${path(t.slug, "status")}"><input type="hidden" name="status" value="done"><input type="hidden" name="was" value="${t.status}"><button type="submit" class="btn ghost">${moveName("ticket.done")}</button></form>`);
  const moves = [first.move, chat, start, done].filter((m): m is Move => !!m);
  const row = moves.flatMap((m) => m.row).filter((a): a is Html => !!a);
  const lines = moves.flatMap((m) => (m.line ? [m.line] : []));
  return html`<div class="t-verbs">${row.length > 0 && html`<div class="acts">${row}</div>`}${lines}${stopControl(v)}</div>`;
}

export function headRegion(v: TicketView): Html {
  const p = v.page;
  const t = p.ticket;
  return html`<div class="t-head" id="t-head" data-region="${ticketRegion(t.slug, "head")}"${signalAttrs(v.frame)}${heldIf(v, "head")}>
  <div class="t-head-id">
    <div class="t-head-meta">
      <nav class="crumbs" aria-label="Breadcrumb"><a href="/chart">Chart</a> › <a href="${projectChartHref(t.project)}">${t.project}</a> › <span class="typed">${t.slug}</span></nav>
      <span class="t-sep" aria-hidden="true">·</span>
      <p class="t-filed">${filedLine(p, v.now)}</p>
    </div>
    <h2>${t.title}</h2>
  </div>
  <div class="t-head-ctl">
    ${statusControl(v)}
    ${verbs(v)}
  </div>
  ${waitingState(p, v.now)}
</div>`;
}

// ── Now, to-do ──────────────────────────────────────────────────────────────

const fact = (label: string, value: Html | string) => html`<div><dt class="label">${label}</dt><dd>${value}</dd></div>`;

/** Where the browser reaches a service: straight at its port on the host this page was asked by (directUrl), else Caddy's address. */
const serviceHref = (v: TicketView, s: TicketService): string | null => (s.port === null ? null : directUrl(v.requestHost, s.port)) ?? s.url;

/**
 * The workspace's own moves (docs/VISION.md §1): Open workspace in Chrome,
 * to its first running addressable service, carrying what the extension
 * binds that tab to (the workspace, the ticket and the agent's session);
 * Start services while any it declares is stopped, Stop services while any
 * runs, each `devhq svc` on this machine. Null with none of them.
 */
function workspaceMoves(v: TicketView): Html | null {
  const p = v.page;
  const ws = p.workspace;
  if (!ws) return null;
  const services = p.services ?? [];
  const first = services.find((s) => s.running && s.addressable);
  const href = first ? serviceHref(v, first) : null;
  const open =
    href &&
    html`<a class="btn sm t-open-ws" href="${href}" target="_blank" rel="noopener" data-open-workspace-tab data-workspace-url="${href}" data-workspace-slug="${ws.slug ?? ""}" data-ticket-slug="${p.ticket.slug}" data-session-id="${p.peek.session?.key ?? ""}">Open workspace in Chrome ↗</a>`;
  const can = v.frame.canChange && ws.machine === null && services.length > 0;
  const move = (verb: ServiceVerb, label: string, quiet: boolean) =>
    html`<form method="post" action="${path(p.ticket.slug, `services/${verb}`)}"><button type="submit" class="${cls("btn ghost", quiet ? "flat" : "sm")}">${label}</button></form>`;
  const start = can && services.some((s) => !s.running) && move("start", "Start services", false);
  const stop = can && services.some((s) => s.running) && move("stop", "Stop services", true);
  return open || start || stop ? html`<div class="t-ws">${open}${start}${stop}</div>` : null;
}

/**
 * Region 3: the workspace's moves (workspaceMoves), then the live run
 * (harness, machine, turn, who started it), its workspace, and every
 * service it declares: a running one with where this browser reaches it,
 * a stopped one said so, one that died under its run with the command
 * that restarts it at a desk (W4).
 */
export function nowRegion(v: TicketView): Html {
  const p = v.page;
  const peek = p.peek;
  const s = peek.session;
  const w = peek.word;
  const agent = s
    ? html`${s.harness} on ${s.reach === "out-of-reach" ? `${s.machine}, out of reach` : s.machine}${peek.turn !== null && ` · turn ${peek.turn}`} · ${
        w ? stateWord({ id: "t-now", word: WORDS[w].text, meaning: WORD_MEANING[w], attention: PENNANT[w].attention, plain: true, strong: w === "sailing" }) : "no report"
      }${peek.since !== null && html` · ${since(peek.since, v.now)}`} <a class="lnk" href="/run/${encodeURIComponent(p.ticket.slug)}">${moveName("agent.peek")}</a>`
    : peek.ended
      ? html`No agent is on it. Its last session ended at ${when(peek.ended.at, v.now)}.`
      : "No agent is on it.";
  const started =
    s && peek.started && (peek.started.tracked ? html`by hand, outside devhq; tracked ${when(peek.started.at, v.now)}` : html`${when(peek.started.at, v.now)}, by ${STARTED_BY[peek.started.by]}`);
  const died = (x: (typeof peek.stopped)[number]) => html`<li class="stopped"><span>${stoppedRunning(x.service)}</span>${x.restart && restartAtDesk(x.restart)}</li>`;
  const declared = (p.services ?? []).map((x) => {
    if (!x.running) {
      const under = peek.stopped.find((d) => d.service === x.name);
      return under ? died(under) : html`<li class="stopped"><span>${x.name}</span> <span class="dest">stopped</span></li>`;
    }
    const href = x.addressable ? serviceHref(v, x) : null;
    return html`<li><span>${x.name}</span> ${href ? html`<a class="typed" href="${href}" target="_blank" rel="noopener noreferrer">${href}</a>` : x.port !== null ? html`<span class="typed">:${x.port}</span>` : html`<span class="dest">no address</span>`}</li>`;
  });
  // W4: one that died under its run though its workspace doesn't declare it here (another machine's, a config since changed).
  const undeclared = peek.stopped.filter((d) => !(p.services ?? []).some((x) => x.name === d.service)).map(died);
  const services = declared.length + undeclared.length > 0 && html`<ul class="t-svcs">${declared}${undeclared}</ul>`;
  const rows = [
    fact("Agent", agent),
    started && fact("Started", started),
    p.workspace && fact("Workspace", html`<span class="typed">${p.workspace.branch}</span> · <span class="typed">${tilde(p.workspace.dir)}</span>${p.workspace.machine && ` on ${p.workspace.machine}`}`),
    (p.workspace || services) && fact("Services", services || (p.services === null ? html`<span class="dest">On another machine: devhq can't see them from here.</span>` : html`<span class="dest">None declared.</span>`)),
  ];
  return html`<section class="sec" id="t-now" data-region="${ticketRegion(p.ticket.slug, "now")}" aria-labelledby="h-t-now">
  <div class="sec-h"><h3 id="h-t-now">Now</h3></div>
  ${workspaceMoves(v)}
  <dl class="facts">${rows}</dl>
</section>`;
}

/**
 * The live terminal (docs/VISION.md §1, 5): Peek's pane, embedded, which
 * the page's peek-terminal.js connects on its own to watch (data-auto-connect)
 * and which becomes his only when he clicks into it and types. It is no
 * region: no live update replaces it, so none drops its socket. Drawn only
 * for a live terminal in Herdr this device may attach to (T10); with scripts
 * off its footer says so and points at Peek.
 */
export function liveTerminal(v: TicketView): Html | null {
  const s = v.page.peek.session;
  if (!s || v.page.peek.hold !== "herdr" || !v.frame.canChange) return null;
  const name = s.terminal ?? s.target;
  const peekScreen = `/run/${encodeURIComponent(s.target)}#screen`;
  return html`<section class="screen t-term" id="t-term" data-hold="${terminalPath(s.target)}" data-term="${name}" data-auto-connect="1" data-term-live="0" aria-labelledby="h-t-term">
  <div class="barline"><h3 id="h-t-term">Live terminal · <span class="typed">${name}</span></h3><span class="t-term-state" data-term-state>Not connected</span><a class="end" href="${peekScreen}">Pop out to Peek</a><button type="button" class="btn ghost sm" data-term-toggle hidden>Reconnect</button></div>
  <p class="none foot" data-foot data-scripted="Connecting to watch it live.">Watching it live needs the page's script; Peek reads its screen without it.</p>
</section>`;
}

/** Region 4: the harness's own list, read only; absent when it keeps none. */
export function todoRegion(v: TicketView): Html {
  return html`<div class="contents" data-region="${ticketRegion(v.page.ticket.slug, "todo")}">${todoSection(v.page.peek)}</div>`;
}

// ── Waits on, holds up ──────────────────────────────────────────────────────

const mention = (t: TicketMention): Html => html`${ticketLink(t)} <span class="dest"><span class="typed">${t.slug}</span> · ${STATUS_WORD[t.status]}</span>`;

/** Region 5: facts, each linking to the other ticket; what it waits on can be added and taken off here, each undoable. */
export function linksRegion(v: TicketView): Html {
  const p = v.page;
  const t = p.ticket;
  const refused = v.refused?.field === "on" ? v.refused : null;
  const can = v.frame.canChange;
  const waits = p.waitsOn.map(
    (w) =>
      html`<li>${mention(w)}${can && html`<form method="post" action="${path(t.slug, "deps/rm")}"><input type="hidden" name="on" value="${w.slug}"><button type="submit" class="btn ghost flat">${moveName("ticket.dep.rm")}<span class="sr"> on ${w.slug}</span></button></form>`}</li>`,
  );
  // S7: a select of open tickets, grouped by project (this ticket's project first), with an explicit empty placeholder so
  // nothing looks pre-selected. A refusal is said here though none is left to offer now: it was about this place.
  const chosenOn = refused?.sent.on;
  const hasChosen = !!chosenOn && p.canWaitOn.some((g) => g.tickets.some((x) => x.slug === chosenOn));
  const add =
    can &&
    (p.canWaitOn.length === 0
      ? html`<p class="field-help">No other open ticket to make it wait on.</p>${refused && html`<p class="err" id="t-on-err" role="alert">${refused.why}</p>`}`
      : html`<form method="post" action="${path(t.slug, "deps")}" class="t-add t-dep-add">
    <div class="field"><label class="sr" for="t-on">${moveName("ticket.dep.add")}</label><select id="t-on" name="on" required${refused && raw(' aria-describedby="t-on-err"')}${autofocusIf(refused !== null)}><option value="" disabled${hasChosen ? "" : raw(" selected")}>Wait on a ticket…</option>${p.canWaitOn.map(
      (g) =>
        html`<optgroup label="${g.project}">${g.tickets.map((x) => html`<option value="${x.slug}"${x.slug === chosenOn ? raw(" selected") : ""}>${x.slug} · ${x.title}</option>`)}</optgroup>`,
    )}</select></div>
    <button type="submit" class="btn ghost sm">Add</button>
    ${refused && html`<p class="err" id="t-on-err" role="alert">${refused.why}</p>`}
  </form>`);
  return html`<section class="sec" id="t-links" data-region="${ticketRegion(t.slug, "links")}" aria-labelledby="h-t-links"${heldIf(v, "links")}>
  <div class="sec-h"><h3 id="h-t-links">Waits on, holds up</h3></div>
  <div class="t-dep-group">
    <div class="t-dep-h"><h4 class="label">Waits on</h4>${waits.length === 0 && html`<p class="dest">Nothing.</p>`}</div>
    ${waits.length > 0 && html`<ul class="t-list">${waits}</ul>`}
    ${add}
  </div>
  <div class="t-dep-group">
    <div class="t-dep-h"><h4 class="label">Holds up</h4>${p.holdsUp.length === 0 && html`<p class="dest">Nothing.</p>`}</div>
    ${p.holdsUp.length > 0 && html`<ul class="t-list">${p.holdsUp.map((h) => html`<li>${mention(h)}</li>`)}</ul>`}
  </div>
</section>`;
}

// ── The ticket's fields ─────────────────────────────────────────────────────

/**
 * One visible field (T1): its text, then a fold holding its form, which works
 * with scripts off. The form carries what the page showed (`was`). Refused,
 * the fold is open, his text still in it, the refusal beside it (A7), and
 * `was` what the ticket holds now, which the page shows above it.
 */
function visibleField(v: TicketView, f: (typeof PAGE_FIELDS)[number]): Html {
  const t = v.page.ticket;
  const now = fieldText(t, f);
  const refused = v.refused?.field === f ? v.refused : null;
  const id = `f-${f}`;
  const value = refused?.sent.value ?? now;
  const line = f === "title" || f === "blocked_reason";
  const input = line
    ? html`<input type="text" id="${id}" name="value" maxlength="300" autocomplete="off" value="${value}"${f === "title" && raw(" required")}${refused && raw(` aria-describedby="${id}-err"`)}${autofocusIf(refused !== null)}>`
    : // The parser drops a new line straight after <textarea>: one is written there, so a field that begins with one keeps it.
      html`<textarea id="${id}" name="value" rows="${Math.min(16, Math.max(4, value.split("\n").length + 1))}"${refused && raw(` aria-describedby="${id}-err"`)}${autofocusIf(refused !== null)}>${"\n"}${value}</textarea>`;
  const form = v.frame.canChange
    ? html`<details class="edit" data-key="edit-${f}"${refused && raw(" open")}><summary>${moveName("ticket.edit")}<span class="sr"> the ${fieldWordOf(f)}</span></summary><form method="post" action="${path(t.slug, "edit")}">
      <input type="hidden" name="field" value="${f}"><input type="hidden" name="was" value="${now}">
      <div class="field"><label for="${id}">${FIELD_LABEL[f]}</label>${input}</div>
      ${refused && html`<p class="err" id="${id}-err" role="alert">${refused.why}</p>`}
      <div class="acts"><button type="submit" class="btn ghost sm">Save</button></div>
    </form></details>`
    : null;
  return html`<div class="tf">
    <h4 class="label">${FIELD_LABEL[f]}</h4>
    ${now === "" ? html`<p class="dest">${f === "blocked_reason" ? "Not written yet." : "Nothing written yet."}</p>` : line ? html`<p class="tf-text line">${now}</p>` : html`<div class="tf-text md-body">${markdown(now)}</div>`}
    ${form}
  </div>`;
}

/**
 * An empty optional spec field folded into a native HTML `<details>` pill so
 * pages stay compact without losing F1 no-JS editing or `was` conflict checks.
 */
function collapsedField(v: TicketView, f: (typeof PAGE_FIELDS)[number]): Html {
  const t = v.page.ticket;
  const id = `f-${f}`;
  const line = f === "title" || f === "blocked_reason";
  const input = line
    ? html`<input type="text" id="${id}" name="value" maxlength="300" autocomplete="off" value="">`
    : html`<textarea id="${id}" name="value" rows="4">${"\n"}</textarea>`;
  return html`<details class="t-add-field" data-key="add-${f}"><summary><span aria-hidden="true">+</span> ${FIELD_LABEL[f]}</summary><form method="post" action="${path(t.slug, "edit")}">
    <input type="hidden" name="field" value="${f}"><input type="hidden" name="was" value="">
    <div class="field"><label class="sr" for="${id}">${FIELD_LABEL[f]}</label>${input}</div>
    <div class="acts"><button type="submit" class="btn ghost sm">Save</button></div>
  </form></details>`;
}

/** Region 6: the ticket's fields, each edited in place on this page, never in a dialog (T1). Empty optional spec fields fold into `+ Add` pills. */
export function fieldsRegion(v: TicketView): Html {
  const t = v.page.ticket;
  const visible: Html[] = [];
  const collapsed: (typeof PAGE_FIELDS)[number][] = [];
  for (const f of PAGE_FIELDS) {
    const now = fieldText(t, f);
    const refused = v.refused?.field === f ? v.refused : null;
    // S6: why it is blocked, only while it is, or while it holds text (and with what he sent, after a refusal).
    if (f === "blocked_reason" && t.status !== "blocked" && now === "" && !refused) continue;
    const showFull = f === "title" || now !== "" || refused !== null || (f === "blocked_reason" && t.status === "blocked");
    if (showFull) visible.push(visibleField(v, f));
    else collapsed.push(f);
  }
  const addBar =
    v.frame.canChange && collapsed.length > 0
      ? html`<div class="t-add-fields" aria-label="Add spec fields">${collapsed.map((f) => collapsedField(v, f))}</div>`
      : null;
  return html`<section class="sec" id="t-fields" data-region="${ticketRegion(t.slug, "fields")}" aria-labelledby="h-t-fields"${heldIf(v, "fields")}>
  <div class="sec-h"><h3 id="h-t-fields">The ticket</h3><p>Edited here. A change made since you opened it is refused, never overwritten.</p></div>
  <div class="tfs">${visible}</div>
  ${addBar}
</section>`;
}

// ── Images ──────────────────────────────────────────────────────────────────

const KB = (bytes: number): string => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.ceil(bytes / 1024))} KB`);

/** An image's caption, which names it for its button: the script rewrites the button's words as it arms it. */
const imageId = (name: string): string => `img-${idOf(name)}`;

/** Taking an image off destroys it, so it asks twice (N3), as Stop does; armed, it says so. */
function removeImage(v: TicketView, i: TicketImage): Html {
  const armed = v.imageArmed?.name === i.name ? v.imageArmed : null;
  return html`<form method="post" action="${path(v.page.ticket.slug, "images/rm")}" data-confirm="${REMOVE_ARMED}"${armed && html` data-armed="1" data-armed-ms="${armed.ms}" data-label="Take it off"`}><input type="hidden" name="name" value="${i.name}"><input type="hidden" name="token" value="${armed?.token ?? ""}"><button type="submit" class="${armed ? "btn sm" : "btn ghost flat"}" aria-describedby="${imageId(i.name)}">${armed ? REMOVE_ARMED : "Take it off"}</button></form>`;
}

/** Region 7: thumbnails, each opening the picture, and the upload, a multipart form that works with scripts off. */
export function imagesRegion(v: TicketView): Html {
  const p = v.page;
  const t = p.ticket;
  const refused = v.refused?.field === "image" ? v.refused : null;
  const upload =
    v.frame.canChange &&
    html`<form method="post" action="${path(t.slug, "images")}" enctype="multipart/form-data" class="t-add">
    <div class="field"><label for="t-image">Add an image</label><input type="file" id="t-image" name="image" required accept="image/png,image/jpeg,image/gif,image/webp" aria-describedby="t-image-help${refused ? " t-image-err" : ""}"${autofocusIf(refused !== null)}></div>
    <button type="submit" class="btn ghost sm">Add</button>
    <p class="field-help" id="t-image-help">${ACCEPTED_IMAGES}, up to 10 MB. Its agent reads it from its workspace.</p>
    ${refused && html`<p class="err" id="t-image-err" role="alert">${refused.why}</p>`}
  </form>`;
  return html`<section class="sec" id="t-images" data-region="${ticketRegion(t.slug, "images")}" aria-labelledby="h-t-images"${heldIf(v, "images")}>
  <div class="sec-h"><h3 id="h-t-images">Images</h3><p>${p.images.length === 0 ? "None yet." : `${p.images.length} · each copied into its workspace`}</p></div>
  ${p.images.length > 0 && html`<ul class="thumbs">${p.images.map(
    (i) => html`<li><figure><a href="${imagePath(t.slug, i.name)}" target="_blank" rel="noopener"><img src="${imagePath(t.slug, i.name)}" alt="${i.name}" loading="lazy"></a><figcaption id="${imageId(i.name)}"><span class="typed">${i.name}</span> · ${KB(i.bytes)}</figcaption></figure>${v.frame.canChange && removeImage(v, i)}</li>`,
  )}</ul>`}
  ${upload && html`<div class="pad">${upload}</div>`}
</section>`;
}

// ── Tasks (his pins and tasks first, then the agent's own plan) ─────────────

/** A message's screenshots as clickable thumbnails (crop, then viewport), each opening full size in a new tab as ticket images do. */
function taskShots(slug: string, m: TaskMessage): Html | null {
  const shots = m.attachments ?? [];
  if (shots.length === 0) return null;
  return html`<ul class="t-tk-shots">${shots.map((a, i) => {
    const href = threadAttachmentPath(slug, m.taskId, m.id, i);
    const label = a.kind === "crop" ? "Crop" : "Viewport";
    return html`<li><a href="${href}" target="_blank" rel="noopener" title="${label} screenshot — open full size"><img src="${href}" alt="${label} screenshot" loading="lazy"></a><span class="t-tk-shot-k">${label}</span></li>`;
  })}</ul>`;
}

function safePageHref(rawUrl: string | null | undefined): string | null {
  const trimmed = rawUrl?.trim() ?? "";
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/** Where a pin sits, as its caption says it: an element's component and selector, a region's size; null for a task with no pin. */
function pinTarget(t: Task): string | null {
  if (t.kind === "region") return t.anchor ? `Region (${Math.round(t.anchor.rect.width)}×${Math.round(t.anchor.rect.height)})` : "Region";
  if (t.kind !== "element") return null;
  const base = t.selector ?? t.anchor?.tag ?? "element";
  const comps = t.anchor?.reactComponents;
  return comps && comps.length > 0 ? `<${comps[comps.length - 1]}> ${base}` : base;
}

/** The path of the page it was pinned on; null for a task on no page. */
function pagePath(t: Task): string | null {
  const page = t.pageKey || t.pageUrl;
  if (!page) return null;
  try {
    return new URL(page).pathname || "/";
  } catch {
    return page;
  }
}

function messageAuthor(m: Pick<TaskMessage, "author" | "authorLabel">): string {
  const who = m.author === "user" ? "You" : "Agent";
  return m.authorLabel ? `${who} · ${m.authorLabel}` : who;
}

/** A task's status as its badge says it: review is the agent saying it's ready for him to check. */
const TASK_STATUS_WORD: Readonly<Record<TaskStatus, string>> = { todo: "To do", doing: "Doing", review: "Ready", done: "Done" };

/** What a Chrome annotation is called beside its title; a plain task has no badge. */
const KIND_WORD: Readonly<Partial<Record<TaskKind, string>>> = { element: "Pin", region: "Pin", note: "Note" };

const isBlocked = (t: Task): boolean => t.blockedReason !== null && t.status !== "done";

/**
 * His tasks' tally, for the section's head: how many are open, ready for him
 * and blocked while any is open or ready; once none is, how many are done.
 * Null with none.
 */
export function taskTally(tasks: readonly Task[]): { said: string; complete: boolean } | null {
  if (tasks.length === 0) return null;
  const count = (p: (t: Task) => boolean) => tasks.filter(p).length;
  const open = count((t) => t.status === "todo" || t.status === "doing");
  const ready = count((t) => t.status === "review");
  if (open + ready === 0) return { said: `${tasks.length}/${tasks.length} done`, complete: true };
  const blocked = count(isBlocked);
  return { said: [open > 0 && `${open} open`, ready > 0 && `${ready} ready`, blocked > 0 && `${blocked} blocked`].filter(Boolean).join(" · "), complete: false };
}

/** The ways a task moves from the page, each a verb of the task table (task-verbs.ts). */
export const TASK_ACTIONS = ["start", "done", "resolve", "reopen", "unblock", "block"] as const;
export type TaskAction = (typeof TASK_ACTIONS)[number];

/** What a task offers him: Unblock while blocked, Start while to do, Done (Resolve once the agent says it's ready) while open, Reopen once done. */
function movesOf(t: Task): readonly { action: TaskAction; label: string }[] {
  if (t.status === "done") return [{ action: "reopen", label: "Reopen" }];
  return [
    ...(isBlocked(t) ? [{ action: "unblock" as const, label: "Unblock" }] : []),
    ...(t.status === "todo" ? [{ action: "start" as const, label: "Start" }] : []),
    t.status === "review" ? { action: "resolve" as const, label: "Resolve" } : { action: "done" as const, label: "Done" },
  ];
}

function taskMoves(v: TicketView, t: Task): Html | null {
  if (!v.frame.canChange) return null;
  return html`<div class="t-tk-acts">${movesOf(t).map(
    (m) =>
      html`<form method="post" action="${taskPath(v.page.ticket.slug, t.id, "status")}"><input type="hidden" name="action" value="${m.action}"><button type="submit" class="btn ghost flat">${m.label}<span class="sr">: ${t.title}</span></button></form>`,
  )}</div>`;
}

/**
 * A task's conversation, folded: its messages, oldest first, each reply's
 * screenshots with it (the first message's are on the card), and, where he
 * can answer, the reply form. A reply refused comes back open, holding what
 * he typed, the refusal beside it. Null with nothing to show or say.
 */
function conversation(v: TicketView, t: Task, o: { reply: boolean }): Html | null {
  const slug = v.page.ticket.slug;
  const n = t.messages.length;
  const reply = o.reply && v.frame.canChange;
  if (n === 0 && !reply) return null;
  const refused = v.refused?.field === "task" && v.refused.sent.task === t.id ? v.refused : null;
  const id = `tk-reply-${idOf(t.id)}`;
  const latest = t.messages[n - 1];
  const summary = latest
    ? html`<span class="t-tk-conv-n">${n} ${n === 1 ? "message" : "messages"}</span><span class="t-tk-conv-last">${messageAuthor(latest)}: ${stripMarkdownInline(latest.body)}</span>`
    : html`<span class="t-tk-conv-n">Reply</span>`;
  const messages = html`<ol class="t-tk-msgs">${t.messages.map(
    (m, i) =>
      html`<li class="t-tk-msg" data-author="${m.author}"><div class="t-tk-msg-h"><span class="${cls("who", m.author === "user" && "you")}">${messageAuthor(m)}</span>${when(m.createdAt, v.now)}</div><div class="t-tk-body md-body">${markdown(m.body)}</div>${i > 0 && taskShots(slug, m)}</li>`,
  )}</ol>`;
  // The parser drops a new line straight after <textarea>: one is written there, so a reply that begins with one keeps it.
  const form =
    reply &&
    html`<form method="post" action="${taskPath(slug, t.id, "reply")}" class="t-add t-tk-reply"><div class="field"><label class="sr" for="${id}">Reply to ${t.title}</label><textarea id="${id}" name="message" rows="2" required${refused && raw(` aria-describedby="${id}-err"`)}${autofocusIf(refused !== null)}>${"\n"}${refused?.sent.message ?? ""}</textarea></div><button type="submit" class="btn ghost sm">Reply</button>${refused && html`<p class="err" id="${id}-err" role="alert">${refused.why}</p>`}</form>`;
  return html`<details class="t-tk-conv" data-key="tk-conv-${t.id}"${refused && raw(" open")}><summary>${summary}</summary>${n > 0 && messages}${form}</details>`;
}

/** One of his: its status (and Blocked, with why), what it is, its pin's page and target, its screenshots, his moves, its conversation. */
function humanTask(v: TicketView, t: Task): Html {
  const href = safePageHref(t.pageUrl);
  const where = pagePath(t);
  const target = pinTarget(t);
  const kind = KIND_WORD[t.kind];
  const first = t.messages[0];
  return html`<li class="t-tk" data-status="${t.status}" data-kind="${t.kind}"${isBlocked(t) && raw(' data-blocked="1"')}>
    <div class="t-tk-top"><span class="t-tk-st" data-status="${t.status}">${TASK_STATUS_WORD[t.status]}</span>${isBlocked(t) && html`<span class="t-tk-st" data-status="blocked">Blocked</span>`}${kind && html`<span class="t-tk-kind">${kind}</span>`}<p class="t-tk-title">${t.title}</p>${href && html`<a class="t-tk-open" href="${href}" target="_blank" rel="noopener noreferrer">Open page ↗</a>`}</div>
    ${isBlocked(t) && html`<p class="t-tk-why">Blocked: ${t.blockedReason}</p>`}
    <div class="t-tk-meta">${where && html`<span class="typed t-tk-path">${where}</span>`}${target && html`<span class="typed t-tk-target">${target}</span>`}${when(t.updatedAt, v.now)}<span class="typed t-tk-id">${t.id}</span></div>
    ${first && taskShots(v.page.ticket.slug, first)}
    ${taskMoves(v, t)}
    ${conversation(v, t, { reply: t.status !== "done" })}
  </li>`;
}

/** A step of the agent's plan as its to-do list marks it (peek.ts todoSection), blocked set apart. */
const STEP = {
  todo: { cls: "is-waiting", mark: "·", said: "not started" },
  doing: { cls: "is-current", mark: "▸", said: "in progress" },
  review: { cls: "is-done", mark: "✓", said: "ready" },
  done: { cls: "is-done", mark: "✓", said: "done" },
  blocked: { cls: "is-blocked", mark: "!", said: "blocked" },
} as const;

function planStep(v: TicketView, t: Task): Html {
  const s = STEP[isBlocked(t) ? "blocked" : t.status];
  return html`<li class="${s.cls}" data-status="${t.status}"><span aria-hidden="true">${s.mark}</span><div class="t-pl-step">${t.title}<span class="sr">, ${s.said}</span>${isBlocked(t) && html`<p class="t-tk-why">Blocked: ${t.blockedReason}</p>`}${conversation(v, t, { reply: false })}</div></li>`;
}

/** The agent's own plan, folded beneath his tasks so its bookkeeping never buries them; open while a step is under way or blocked. Null when it keeps none. */
function agentPlan(v: TicketView, plan: readonly Task[]): Html | null {
  if (plan.length === 0) return null;
  const done = plan.filter((t) => t.status === "done" || t.status === "review").length;
  const live = plan.some((t) => t.status === "doing" || isBlocked(t));
  return html`<details class="fold t-plan" data-key="t-plan"${live && raw(" open")}><summary><b>Agent plan</b> <span>· ${done}/${plan.length} done</span></summary><ol class="todo">${plan.map((t) => planStep(v, t))}</ol></details>`;
}

/** Add a task of his, last of his: one line, a refusal beside it holding what he typed. */
function addTaskForm(v: TicketView): Html | null {
  if (!v.frame.canChange) return null;
  const refused = v.refused?.field === "task" && v.refused.sent.title !== undefined ? v.refused : null;
  return html`<form method="post" action="${path(v.page.ticket.slug, "tasks")}" class="t-add t-tk-add">
    <div class="field"><label for="t-task">Add a task</label><input type="text" id="t-task" name="title" maxlength="140" required autocomplete="off" value="${refused?.sent.title ?? ""}"${refused && raw(' aria-describedby="t-task-err"')}${autofocusIf(refused !== null)}></div>
    <button type="submit" class="btn ghost sm">Add</button>
    ${refused && html`<p class="err" id="t-task-err" role="alert">${refused.why}</p>`}
  </form>`;
}

/**
 * The Task Board (docs/VISION.md §2): his pins and tasks first, open ones
 * then the done ones folded, the form that adds one, then the agent's plan
 * folded beneath them. Always drawn, so he can add the first. A refusal of a
 * move is said at its top; one of an add or a reply beside its form.
 */
export function tasksRegion(v: TicketView): Html {
  const slug = v.page.ticket.slug;
  const mine = v.tasks.filter((t) => t.source === "human");
  const open = mine.filter((t) => t.status !== "done");
  const closed = mine.filter((t) => t.status === "done");
  const tally = taskTally(mine);
  const refused = v.refused?.field === "task" && v.refused.sent.title === undefined && v.refused.sent.task === undefined ? v.refused : null;
  return html`<div class="contents" data-region="${ticketRegion(slug, "tasks")}"${heldIf(v, "tasks")}><section class="sec" id="t-tasks" aria-labelledby="h-t-tasks">
  <div class="sec-h"><h3 id="h-t-tasks">Tasks</h3>${tally && html`<span class="t-tk-tally" data-complete="${tally.complete ? "true" : "false"}">${tally.said}</span>`}</div>
  ${refused && html`<p class="err t-tk-err" role="alert">${refused.why}</p>`}
  <div class="t-tk-mine">
    <h4 class="label">Your pins and tasks</h4>
    ${mine.length === 0 && html`<p class="dest">None yet. Add one here, or pin one on the running app in Chrome.</p>`}
    ${open.length > 0 && html`<ul class="t-tasks">${open.map((t) => humanTask(v, t))}</ul>`}
    ${closed.length > 0 && html`<details class="fold t-tk-done" data-key="t-tk-done"><summary>${closed.length} completed</summary><ul class="t-tasks">${closed.map((t) => humanTask(v, t))}</ul></details>`}
    ${addTaskForm(v)}
  </div>
  ${agentPlan(v, v.tasks.filter((t) => t.source === "agent"))}
</section></div>`;
}

// ── Log ─────────────────────────────────────────────────────────────────────

/** How many log lines show before the rest fold. */
const LOG_SHOWN = 12;

/** Region 8 (2.5's 7): its events, newest first, each marked with who did it. */
export function logRegion(v: TicketView): Html {
  const p = v.page;
  const line = (l: TicketPage["log"][number]) =>
    html`<li class="ev" data-key="tl-${l.event}">${when(l.at, v.now)}<p><span class="${cls("who", l.mine && "you")}">${l.who}</span> ${l.parts.map(logPart)}${l.undone && html` <span class="dest">Undone.</span>`}</p></li>`;
  const shown = p.log.slice(0, LOG_SHOWN);
  const folded = p.log.slice(LOG_SHOWN);
  return html`<section class="sec" id="t-log" data-region="${ticketRegion(p.ticket.slug, "log")}" aria-labelledby="h-t-log">
  <div class="sec-h"><h3 id="h-t-log">Log</h3><p>This ticket, newest first.</p></div>
  ${p.log.length === 0 ? html`<p class="silent">Nothing logged yet.</p>` : html`<ol class="evs">${shown.map(line)}</ol>`}
  ${folded.length > 0 && html`<details class="fold" data-key="fold-tlog"><summary>${folded.length} more</summary><ol class="evs">${folded.map(line)}</ol></details>`}
</section>`;
}

// ── The page ────────────────────────────────────────────────────────────────

export const TICKET_RENDER: Record<TicketPart, (v: TicketView) => Html> = {
  banners: (v) => bannersRegion(v.frame, ticketRegion(v.page.ticket.slug, "banners"), v.now),
  head: headRegion,
  now: nowRegion,
  todo: todoRegion,
  links: linksRegion,
  fields: fieldsRegion,
  images: imagesRegion,
  tasks: tasksRegion,
  log: logRegion,
};

/** What a change's toast says (W12). */
function doneSaid(d: TicketDone): string {
  switch (d.what) {
    case "edited":
      return `Saved its ${fieldWordOf(d.name ?? "field")}.`;
    case "unchanged":
      return "Nothing changed.";
    case "moved":
      return `Moved it to ${isValidStatus(d.name ?? "") ? statusHeading(d.name as TicketStatus) : "its new status"}.`;
    case "archived":
      return "Archived it.";
    case "waits":
      return `It waits on ${d.name ?? "it"} now.`;
    case "unwaits":
      return `It no longer waits on ${d.name ?? "it"}.`;
    case "seen":
      return "Marked seen.";
    case "undone":
      return "Undone.";
    case "image":
      return `Added ${d.name ?? "the image"}.`;
    case "image-removed":
      return `Took ${d.name ?? "the image"} off.`;
    case "task-added":
      return d.name ? `Added the task “${d.name}”.` : "Added the task.";
    case "task-moved":
      return TASK_MOVED[d.name as TaskAction] ?? "Moved the task.";
    case "task-replied":
      return "Replied.";
    case "services":
      return d.name ?? "Done.";
  }
}

/** What a task's move says in the toast, by its action. */
const TASK_MOVED: Readonly<Record<TaskAction, string>> = {
  start: "Started the task.",
  done: "Marked the task done.",
  resolve: "Marked the task done.",
  reopen: "Reopened the task.",
  unblock: "Unblocked the task.",
  block: "Marked the task blocked.",
};

/**
 * The toast after a change, with Undo when its event can be taken back; or a
 * refusal: one said beside its field names the field, and one about no field
 * drawn here says why.
 */
function toastOf(v: TicketView): Html | null {
  const r = v.refused;
  if (r) return html`<span>${r.field === null || refusedIn(r.field) === null ? r.why : notSavedSaid(refusedWord(r.field))}</span>`;
  const d = v.done;
  if (!d) return null;
  // A plain form: the browser's own post and redirect, which brings the page back as the undo left it.
  return html`<span>${doneSaid(d)}</span>${d.event !== null && html`<form method="post" action="${undoPath(v.page.ticket.slug, d.event)}"><button type="submit">${moveName("undo")}</button></form>`}`;
}

export function ticketPage(v: TicketView): string {
  const r = TICKET_RENDER;
  const terminal = liveTerminal(v);
  return page({
    heading: "Ticket",
    current: null,
    waiting: v.frame.waiting,
    titleName: v.page.ticket.title,
    // xterm.js and the pane's script, as Peek loads them, only with a terminal to watch.
    extra: terminal ? PEEK_ASSETS : undefined,
    banners: r.banners(v),
    main: html`<div class="tix">${r.head(v)}${terminal}<div class="t-main">${r.tasks(v)}${r.fields(v)}${r.images(v)}</div><div class="t-side">${r.now(v)}${r.todo(v)}${r.links(v)}${r.log(v)}</div></div>`,
    toast: toastOf(v),
    gen: v.gen,
  });
}

/** No ticket by that name. */
function missingPage(slug: string, frame: Frame, now: number): string {
  return page({
    heading: "Ticket",
    current: null,
    waiting: frame.waiting,
    banners: bannersRegion(frame, "ticket.banners", now),
    main: html`<section class="placeholder" aria-label="No such ticket"><p>There is no ticket called ${slug}.</p><p><a href="/chart">Open the Chart</a> to find it.</p></section>`,
    toast: null,
    gen: null,
  });
}

// ── Reading a view ──────────────────────────────────────────────────────────

/** Who asks, and by which host (the request's, for the services' direct addresses; null for the live hub's look). */
type Who = { canChange: boolean; machine: string; host: string | null };

const whoOf = (r: WebRequest): Who => ({ canChange: r.canChange, machine: r.machine, host: r.url.host });

/** Whether the event `id` is one of `ticket`'s: the only ones its page undoes. */
const eventOf = (id: number, ticket: Pick<Ticket, "id">): boolean => getEvent(id)?.ticket_id === ticket.id;

/** What an action's redirect said, from its query; its Undo only for an event of this ticket's. */
function doneOf(q: URLSearchParams, ticket: Pick<Ticket, "id">): TicketDone | null {
  const what = q.get("done");
  if (!(DONE as readonly string[]).includes(what ?? "")) return null;
  const event = Number(q.get("event"));
  return { what: what as TicketDone["what"], name: q.get("name"), event: Number.isSafeInteger(event) && event > 0 && eventOf(event, ticket) ? event : null };
}

/** The page of `ticket` as `facts` and the request say. */
function viewOf(web: WebContext, kit: RouteKit, facts: Facts, ticket: Ticket, who: Who, extra: Partial<Pick<TicketView, "done" | "refused" | "stopArmed" | "imageArmed">> = {}): TicketView {
  return {
    page: readTicketPage(facts, ticket),
    frame: kit.frameFrom(web, facts, sessionsOf(facts), who),
    now: facts.now,
    gen: web.hub.gen(),
    done: extra.done ?? null,
    refused: extra.refused ?? null,
    stopArmed: extra.stopArmed ?? null,
    imageArmed: extra.imageArmed ?? null,
    tasks: listTasks({ ticketSlug: ticket.slug, includeDone: true }).map(withSavedAttachments),
    requestHost: who.host,
  };
}

/**
 * The page of the ticket `slug` as `facts` say, from its row read now; null
 * when it isn't there, or went before the facts were read (deleted while
 * the request was answered), which the page answers as its 404.
 */
function viewNow(web: WebContext, kit: RouteKit, facts: Facts, slug: string, who: Who, extra: Parameters<typeof viewOf>[5] = {}): TicketView | null {
  const ticket = getTicketBySlug(slug);
  if (!ticket || !facts.tickets.some((t) => t.id === ticket.id)) return null;
  return viewOf(web, kit, facts, ticket, who, extra);
}

/**
 * The regions the live hub watches, as they would render now, from one
 * read of facts: each watched ticket's, read once whatever parts are asked.
 */
export async function ticketRegionsNow(web: WebContext, kit: RouteKit, names: Iterable<string>, facts: () => Promise<Facts>): Promise<Record<string, string>> {
  const asked = new Map<string, TicketPart[]>();
  for (const n of names) {
    const p = parseTicketRegion(n);
    if (p) asked.set(p.slug, [...(asked.get(p.slug) ?? []), p.part]);
  }
  const out: Record<string, string> = {};
  for (const [slug, parts] of asked) {
    if (!getTicketBySlug(slug)) continue;
    // Read once a watched ticket is there, and gone from them if it went meanwhile.
    const v = viewNow(web, kit, await facts(), slug, { canChange: true, machine: "", host: null });
    if (!v) continue;
    for (const part of parts) out[ticketRegion(slug, part)] = TICKET_RENDER[part](v).text;
  }
  return out;
}

// ── Acting ──────────────────────────────────────────────────────────────────

const wantsJson = (req: Request) => (req.headers.get("accept") ?? "").includes("application/json");
const errorStatus = (code: string) => (code === "USAGE" || code === "IMAGE_REFUSED" || code === "INVALID_TASK" ? 400 : code.endsWith("NOT_FOUND") ? 404 : 409);

/** Where a change's redirect lands on its page: the section it was made in, so the page doesn't come back at its top; null for the head, which is. */
type Section = "t-fields" | "t-links" | "t-images" | "t-tasks" | "t-now" | null;

/** The page after a change made in `at`, saying `said`. */
const backTo = (slug: string, said: Record<string, string>, at: Section): Response =>
  new Response(null, { status: 303, headers: { location: `${ticketHref(slug)}?${new URLSearchParams(said)}${at === null ? "" : `#${at}`}` } });

async function formOf(req: Request): Promise<Record<string, string>> {
  const form = await req.formData().catch(() => null);
  const out: Record<string, string> = {};
  form?.forEach((v, k) => {
    if (typeof v === "string") out[k] = v;
  });
  return out;
}

interface Acting {
  r: WebRequest;
  kit: RouteKit;
  ticket: Ticket;
}

/** The page answered to a post: a refusal, beside its field, with what he sent; the 404 when the ticket went meanwhile. */
async function refusedPage(a: Acting, refused: NonNullable<TicketView["refused"]>, status: number): Promise<Response> {
  const web = a.r.web();
  const facts = await a.kit.pageFacts(web);
  const who = whoOf(a.r);
  const v = viewNow(web, a.kit, facts, a.ticket.slug, who, { refused });
  if (!v) return a.kit.htmlResponse(missingPage(a.ticket.slug, a.kit.frameFrom(web, facts, sessionsOf(facts), who), facts.now), 404);
  return a.kit.htmlResponse(ticketPage(v), status);
}

/** A refusal of a post: as JSON for the page's script, else the page again with why beside the form it was about, holding what he sent. */
function refusal(a: Acting, verb: string, err: unknown, sent: Record<string, string>): Promise<Response> | Response {
  const e = err instanceof DevhqError ? err : new DevhqError(err instanceof Error ? err.message : String(err), "ERROR");
  logWarn("ui", "action_failed", { verb, ...toErrorPayload(err) });
  const why = [e.message, e.detail?.hint].filter(Boolean).join(" ");
  const field = typeof e.detail?.field === "string" ? e.detail.field : null;
  if (wantsJson(a.r.req)) return Response.json({ ok: false, error: { code: e.code, message: why, ...(field ? { field } : {}) } }, { status: errorStatus(e.code) });
  return refusedPage(a, { why, field: refusedField(verb, field, sent), sent }, errorStatus(e.code));
}

/**
 * Run one verb for a form post on this page, then back to it, at the section
 * it was made in (`at`), saying what was done (`ok`), with its Undo when it
 * has one; as JSON when the page's script asks. A refusal is the page again,
 * saying why beside the field it was about, holding what he sent (`sent`).
 */
async function run(
  a: Acting,
  verb: string,
  raw: Record<string, unknown>,
  sent: Record<string, string>,
  at: Section,
  ok: (res: VerbResult) => { what: TicketDone["what"]; name?: string; event?: number | null },
): Promise<Response> {
  const web = a.r.web();
  try {
    const args = readArgs(verbNamed(verb), raw, (x) => `${x.name} needs a value.`);
    const res = await verbNamed(verb).handler(args, a.kit.verbContext(web, a.r.device));
    a.kit.changed(web);
    const o = ok(res);
    const d: TicketDone = { what: o.what, name: o.name ?? null, event: o.event ?? null };
    if (wantsJson(a.r.req)) return Response.json({ ok: true, toast: doneSaid(d), undo: d.event === null ? null : undoPath(a.ticket.slug, d.event), result: res });
    return backTo(a.ticket.slug, { done: d.what, ...(d.name ? { name: d.name } : {}), ...(d.event !== null ? { event: String(d.event) } : {}) }, at);
  } catch (err) {
    return refusal(a, verb, err, sent);
  }
}

/** Which form a refusal belongs beside: the field it names, else the form its verb posts from. */
function refusedField(verb: string, field: string | null, sent: Record<string, string>): string | null {
  if (verb === "ticket.edit") return field === "field" || field === "value" || field === null ? (sent.field ?? null) : field;
  if (verb === "ticket.status" || verb === "ticket.archive") return "status";
  if (verb === "ticket.dep.add" || verb === "ticket.dep.rm") return "on";
  // The Task Board says a task verb's refusal: beside the form it came from (tasksRegion reads which from what he sent).
  if (verb.startsWith("task.")) return "task";
  // An undo's refusal is about no one field: the toast says it.
  return null;
}

/** Edit one field (T1): ticket.edit, with what the page showed. */
async function edit(a: Acting): Promise<Response> {
  const sent = await formOf(a.r.req);
  const f = sent.field ?? "";
  // The verb's own list of fields refuses one that isn't a ticket's.
  const raw = { ticket: a.ticket.slug, field: f || undefined, value: sent.value, was: sent.was };
  return run(a, "ticket.edit", raw, sent, "t-fields", (res) => {
    const edits = res.edits as { event: number }[];
    return edits.length > 0 ? { what: "edited", name: f, event: edits[0]!.event } : { what: "unchanged" };
  });
}

/**
 * The status control and Done (T2): ticket.status, or ticket.archive with
 * why for Archived. Kept on Archived, Move changes only why it is put away:
 * an edit of its reason, made on the reason the page showed.
 */
async function moveStatus(a: Acting): Promise<Response> {
  const sent = await formOf(a.r.req);
  if (sent.status === "archived" && sent.was === "archived" && a.ticket.status === "archived") {
    const raw = { ticket: a.ticket.slug, field: "archived_reason", value: sent.reason ?? "", was: sent["reason-was"] ?? "" };
    return run(a, "ticket.edit", raw, sent, null, (res) => {
      const edits = res.edits as { event: number }[];
      return edits.length > 0 ? { what: "edited", name: "archived_reason", event: edits[0]!.event } : { what: "unchanged" };
    });
  }
  if (sent.status === "archived") {
    return run(a, "ticket.archive", { ticket: a.ticket.slug, reason: sent.reason ?? "", was: sent.was }, sent, null, (res) => ({ what: res.changed ? "archived" : "unchanged", event: res.event as number | null }));
  }
  const raw = { ticket: a.ticket.slug, status: sent.status, was: sent.was, ...(sent["reason-was"] !== undefined ? { "reason-was": sent["reason-was"] } : {}) };
  return run(a, "ticket.status", raw, sent, null, (res) => ({ what: res.changed ? "moved" : "unchanged", name: String(res.to), event: res.event as number | null }));
}

/** What it waits on (region 5): ticket.dep.add or ticket.dep.rm, each undoable. */
async function depend(a: Acting, adding: boolean): Promise<Response> {
  const sent = await formOf(a.r.req);
  const on = (sent.on ?? "").trim();
  return run(a, adding ? "ticket.dep.add" : "ticket.dep.rm", { ticket: a.ticket.slug, on }, sent, "t-links", (res) => ({
    what: !res.changed ? "unchanged" : adding ? "waits" : "unwaits",
    name: String(res.on),
    event: res.event as number | null,
  }));
}

/** Mark seen (W6): the seen verb, for the Finished card the head drew, with Undo (W12). A card cleared or finished again since is refused in the toast. */
async function markSeen(a: Acting): Promise<Response> {
  const sent = await formOf(a.r.req);
  return run(a, "seen", { ticket: a.ticket.slug, card: sent.card ?? "" }, sent, null, (res) => ({ what: "seen", event: res.event as number }));
}

/** Take back an event's change (W12): undo, whose refusal (changed since) is said in the toast. Only this ticket's events. */
async function undo(a: Acting, event: number): Promise<Response> {
  if (!eventOf(event, a.ticket)) return refusal(a, "undo", new DevhqError(`Change #${event} isn't one of ${a.ticket.slug}'s changes, so nothing was undone.`, "NOT_THIS_TICKET"), {});
  return run(a, "undo", { event }, {}, null, () => ({ what: "undone" }));
}

/** Add a task of his to this ticket (task.add), last of his. */
async function addTask(a: Acting): Promise<Response> {
  const sent = await formOf(a.r.req);
  return run(a, "task.add", { title: sent.title ?? "", ticket: a.ticket.slug }, sent, "t-tasks", (res) => ({ what: "task-added", name: (res.task as Task).title }));
}

/** The refusal for a task that isn't this ticket's: the page answers only for its own. */
const notThisTicketsTask = (a: Acting, id: string): DevhqError =>
  new DevhqError(`${a.ticket.slug} has no task "${id}", so nothing was changed.`, "TASK_NOT_FOUND", { hint: "The page may be out of date: reload it." });

/** Move one of this ticket's tasks (TASK_ACTIONS): the task verb of that name; block says why. */
async function moveTask(a: Acting, id: string): Promise<Response> {
  const sent = await formOf(a.r.req);
  const action = sent.action ?? "";
  if (!(TASK_ACTIONS as readonly string[]).includes(action)) {
    return refusal(a, "task.move", new DevhqError(`A task moves by ${TASK_ACTIONS.join(", ")}, not "${action}".`, "USAGE", { field: "action" }), sent);
  }
  if (getTask(id)?.ticketSlug !== a.ticket.slug) return refusal(a, `task.${action}`, notThisTicketsTask(a, id), sent);
  const raw = action === "block" ? { id, reason: sent.reason ?? "" } : { id };
  return run(a, `task.${action}`, raw, sent, "t-tasks", () => ({ what: "task-moved", name: action }));
}

/** How long Start or Stop services waits for `devhq svc` before the page comes back saying it goes on (a long install). */
export const SERVICES_WAIT_MS = 20_000;

/** What `devhq svc start` or `stop` did, as the toast says it: what started or stopped, what already ran, what failed and why. Pure. */
export function servicesSaid(verb: ServiceVerb, a: ServiceAnswer): string {
  if (a.error) return a.error.message;
  const list = (names: readonly string[]) => names.join(", ");
  const failed = (a.failed ?? []).map((f) => `${f.name} didn't ${verb}: ${f.reason}.`);
  if (verb === "stop") {
    const stopped = a.stopped ?? [];
    return [stopped.length > 0 ? `Stopped ${list(stopped)}.` : failed.length === 0 && "Nothing was running.", ...failed].filter(Boolean).join(" ");
  }
  const started = (a.started ?? []).map((s) => s.name);
  const already = (a.alreadyRunning ?? []).map((s) => s.name);
  const said = [started.length > 0 && `Started ${list(started)}.`, already.length > 0 && `${list(already)} ${already.length === 1 ? "was" : "were"} already running.`, ...failed];
  return said.filter(Boolean).join(" ") || "Nothing to start.";
}

/**
 * Start or Stop services: `devhq svc start|stop` on the workspace the page
 * is about, when it is on this machine (WebContext.services). The page comes
 * back saying what it did, or, past SERVICES_WAIT_MS, that it goes on; it
 * hears again when it finishes, since the services' pid files are no part
 * of the ledger the hub watches.
 */
async function moveServices(a: Acting, verb: ServiceVerb): Promise<Response> {
  const web = a.r.web();
  const facts = await a.kit.pageFacts(web);
  const ws = ticketWorkspace(facts, sessionsOf(facts), a.ticket.slug);
  if (!ws) return refusal(a, `service.${verb}`, new DevhqError(`${a.ticket.slug} has no workspace, so there are no services to ${verb}.`, "NO_WORKSPACE"), {});
  if (ws.machine !== null) return refusal(a, `service.${verb}`, new DevhqError(`Its workspace is on ${ws.machine}: devhq starts and stops services only on this machine.`, "WORKSPACE_ELSEWHERE"), {});
  const running = web.services(verb, { branch: ws.branch, project: ws.project }).catch(
    (err): ServiceAnswer => ({ ok: false, error: { code: "ERROR", message: `devhq svc ${verb} couldn't run: ${err instanceof Error ? err.message : String(err)}` } }),
  );
  void running.then(() => a.kit.changed(web));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), SERVICES_WAIT_MS)));
  const answer = await Promise.race([running, late]);
  clearTimeout(timer);
  if (answer && !answer.ok) logWarn("ui", "services_failed", { verb, ticket: a.ticket.slug, workspace: ws.dir, error: answer.error ?? null, failed: answer.failed ?? [] });
  const said = answer ? servicesSaid(verb, answer) : `devhq svc ${verb} is still going: Now shows each service as it changes.`;
  a.kit.changed(web);
  if (wantsJson(a.r.req)) return Response.json({ ok: answer?.ok ?? true, toast: said, result: answer });
  return backTo(a.ticket.slug, { done: "services", name: said }, "t-now");
}

/** Answer one of this ticket's tasks (task.reply): a message of his in its conversation; its status stays. */
async function replyTask(a: Acting, id: string): Promise<Response> {
  // Which task's form a refusal goes back to is the address's, whatever else came with it.
  const sent: Record<string, string> = { ...(await formOf(a.r.req)), task: id };
  if (getTask(id)?.ticketSlug !== a.ticket.slug) return refusal(a, "task.reply", notThisTicketsTask(a, id), sent);
  return run(a, "task.reply", { id, message: sent.message ?? "" }, sent, "t-tasks", () => ({ what: "task-replied" }));
}

/**
 * An image uploaded with scripts off (multipart/form-data): refused by its
 * size before its body is read when it says it is too big, then by D's
 * checks (kind by name and first bytes, never SVG, 10 MB); kept, and its
 * workspaces' primers written again (D: ticket-images can't, for an import
 * cycle).
 */
async function upload(a: Acting): Promise<Response> {
  const refuse = (why: string, status = 400) =>
    wantsJson(a.r.req) ? Response.json({ ok: false, error: { code: "IMAGE_REFUSED", message: why, field: "image" } }, { status }) : refusedPage(a, { why, field: "image", sent: {} }, status);
  const said = Number(a.r.req.headers.get("content-length"));
  // What a form adds around the file is small: one that says it is past 10 MB and that much more holds a file past it.
  if (Number.isFinite(said) && said > MAX_TICKET_IMAGE_BYTES + 64 * 1024) return refuse(`That file is over the 10 MB devhq keeps. Nothing was added.`, 413);
  const form = await a.r.req.formData().catch(() => null);
  const file = form?.get("image");
  if (!(file instanceof File) || file.name === "") return refuse("Choose an image to add.");
  try {
    const bytes = file.size > MAX_TICKET_IMAGE_BYTES ? new Uint8Array() : new Uint8Array(await file.arrayBuffer());
    refuseUnkeepable(file.name, bytes, file.size);
    const { image } = addTicketImage(a.ticket, { name: file.name, bytes });
    refreshPrimers([a.ticket.id]);
    a.kit.changed(a.r.web());
    if (wantsJson(a.r.req)) return Response.json({ ok: true, toast: `Added ${image.name}.`, undo: null, result: { image: { name: image.name, bytes: image.bytes, type: image.type } } });
    return backTo(a.ticket.slug, { done: "image", name: image.name }, "t-images");
  } catch (err) {
    if (!(err instanceof DevhqError)) throw err;
    logWarn("ui", "action_failed", { verb: "ticket.image.add", ...toErrorPayload(err) });
    return refuse([err.message, err.detail?.hint].filter(Boolean).join(" "));
  }
}

/** The confirmation an image's removal asks for names the ticket and the image. */
const imageTarget = (slug: string, name: string) => `${slug}/${name}`;

/**
 * Take an image off: it can't be undone, so a press without a token the
 * server issued gets one for the second (N3), as JSON for the page's script
 * or, with scripts off, as this page asking; only a press that brings it
 * back takes it off, and out of its workspaces' copies.
 */
async function unload(a: Acting): Promise<Response> {
  const sent = await formOf(a.r.req);
  const name = sent.name ?? "";
  const now = a.r.web().verbs.now();
  const target = imageTarget(a.ticket.slug, name);
  const confirmed = spendToken(sent.token || null, "image-rm", target, now);
  if ("why" in confirmed) {
    const issued = confirmToken("image-rm", target, null, now);
    if (wantsJson(a.r.req)) return Response.json({ ok: true, confirm: issued, ms: CONFIRM_MS, ...(confirmed.why ? { why: confirmed.why } : {}) });
    return backTo(a.ticket.slug, { armed: name, token: issued }, "t-images");
  }
  try {
    const { removed } = removeTicketImage(a.ticket, name);
    refreshPrimers([a.ticket.id]);
    a.kit.changed(a.r.web());
    if (wantsJson(a.r.req)) return Response.json({ ok: true, toast: `Took ${removed.name} off.`, undo: null });
    return backTo(a.ticket.slug, { done: "image-removed", name: removed.name }, "t-images");
  } catch (err) {
    if (!(err instanceof DevhqError)) throw err;
    const why = [err.message, err.detail?.hint].filter(Boolean).join(" ");
    if (wantsJson(a.r.req)) return Response.json({ ok: false, error: { code: err.code, message: why } }, { status: errorStatus(err.code) });
    return refusedPage(a, { why, field: "image", sent: {} }, errorStatus(err.code));
  }
}

// ── The image, fenced ───────────────────────────────────────────────────────

const fenceSaid = (status: number, text: string) => new Response(text, { status, headers: { ...FENCE, "content-type": "text/plain; charset=utf-8" } });

/**
 * The ticket's image `name` as a file devhq may serve: its folder where it
 * belongs, never through a link (the ticket's folder or its images/ a link
 * to another ticket's, or anywhere, is refused), and the name a regular
 * file directly in it, never a link, whatever it names (a hidden file
 * beside it too). The folders above them may be reached through a link of
 * his. "missing" when there is no such file.
 */
function imageFile(ticketId: number, name: string): { path: string; ino: number; at: number } | "missing" | "refused" {
  const dir = ticketImagesDir(ticketId);
  let folder: string;
  try {
    folder = realpathSync(dir);
    if (folder !== join(realpathSync(dirname(dirname(dir))), basename(dirname(dir)), basename(dir)) || !lstatSync(dir).isDirectory()) return "refused";
  } catch {
    return "missing";
  }
  const path = join(folder, name);
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return "missing";
  return st.isFile() ? { path, ino: st.ino, at: Math.trunc(st.mtimeMs) } : "refused";
}

/**
 * The ticket's image `name`, fenced (ruling 7): a plain name of a kind devhq
 * keeps (never SVG), a regular file directly in the ticket's own folder with
 * no link on the way (imageFile), opened without following one and checked
 * to be that file (web/shots.ts fencedFile).
 */
export function imageResponse(req: Request, ticket: Ticket, name: string): Response {
  const type = isShotName(name) ? imageTypeOf(name) : null;
  if (type === null) return fenceSaid(403, `devhq serves a ticket's ${ACCEPTED_IMAGES} images only.`);
  const file = imageFile(ticket.id, name);
  if (file === "missing") return fenceSaid(404, "No such image.");
  if (file === "refused") return fenceSaid(403, `devhq serves a ticket's ${ACCEPTED_IMAGES} images only, from its own folder, never through a link.`);
  return fencedFile(req, { ...file, type }) ?? fenceSaid(403, "That image changed as it was opened.");
}

// ── The route ───────────────────────────────────────────────────────────────

const decoded = (part: string): string | null => {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
};

/**
 * The Ticket page's routes, or null for a path that isn't one of them:
 * GET /t/:slug, its regions, its images and its pins' screenshots; POST its
 * edits, status, edges, Mark seen, undo, images, tasks (add, move, reply),
 * and its workspace's services (start, stop).
 */
export async function ticketRoute(r: WebRequest, kit: RouteKit): Promise<Response | null> {
  const { req, url } = r;
  const get = req.method === "GET" || req.method === "HEAD";
  const region = get ? /^\/region\/(ticket\.[^/]+)$/.exec(url.pathname) : null;
  if (region) {
    const p = parseTicketRegion(decoded(region[1]!) ?? "");
    if (!p || !getTicketBySlug(p.slug)) return new Response("No such region", { status: 404 });
    const web = r.web();
    const v = viewNow(web, kit, await kit.pageFacts(web), p.slug, whoOf(r));
    return v ? kit.htmlResponse(TICKET_RENDER[p.part](v).text) : new Response("No such region", { status: 404 });
  }
  const shot = get ? THREAD_ATTACHMENT_ROUTE.exec(url.pathname) : null;
  if (shot) {
    const slug = decoded(shot[1]!);
    const file = slug === null ? null : r.web().chrome.threadAttachmentFile(shot[2]!, shot[3]!, Number(shot[4]), slug);
    return (file && fencedFile(req, { ...file, type: "image/png" })) ?? fenceSaid(404, "No such screenshot.");
  }
  const m = /^\/t\/([^/]+)(?:\/(edit|status|deps|deps\/rm|seen|undo\/(\d+)|images|images\/rm|images\/([^/]+)|tasks|tasks\/([^/]+)\/(status|reply)|services\/(start|stop)))?$/.exec(url.pathname);
  if (!m) return null;
  const slug = decoded(m[1]!);
  const [, , action, undoEvent, imageName, taskId, taskAct, serviceVerb] = m;
  if (slug === null) return new Response("That address isn't well formed.", { status: 400 });
  const ticket = getTicketBySlug(slug);
  const web = r.web();
  if (get && action === undefined) {
    const facts = await kit.pageFacts(web);
    const who = whoOf(r);
    const missing = () => kit.htmlResponse(missingPage(slug, kit.frameFrom(web, facts, sessionsOf(facts), who), facts.now), 404);
    if (!ticket) return missing();
    const q = url.searchParams;
    const now = web.verbs.now();
    const stop = q.get("stop");
    const stopRun = stop === null ? null : confirmedRun(stop, "stop", slug, now);
    const armedName = q.get("armed");
    const token = q.get("token");
    const imageArmed = armedName === null ? null : confirmedRun(token, "image-rm", imageTarget(slug, armedName), now);
    const why = q.get("why");
    const v = viewNow(web, kit, facts, slug, who, {
      done: doneOf(q, ticket),
      // A refusal a redirect brought (Start's, Stop's), said in the toast.
      refused: why === null ? null : { why, field: null, sent: {} },
      stopArmed: stopRun && { token: stop!, run: stopRun.run, ms: stopRun.ms },
      imageArmed: imageArmed && { name: armedName!, token: token!, ms: imageArmed.ms },
    });
    return v ? kit.htmlResponse(ticketPage(v)) : missing();
  }
  if (get && imageName !== undefined) {
    const name = decoded(imageName);
    if (!ticket || name === null) return fenceSaid(404, "No such image.");
    return imageResponse(req, ticket, name);
  }
  if (req.method !== "POST" || action === undefined || imageName !== undefined) return null;
  if (!ticket) return new Response(`There is no ticket called ${slug}.`, { status: 404 });
  const a: Acting = { r, kit, ticket };
  if (action === "edit") return edit(a);
  if (action === "status") return moveStatus(a);
  if (action === "deps") return depend(a, true);
  if (action === "deps/rm") return depend(a, false);
  if (action === "seen") return markSeen(a);
  if (undoEvent !== undefined) return undo(a, Number(undoEvent));
  if (action === "images") return upload(a);
  if (action === "images/rm") return unload(a);
  if (action === "tasks") return addTask(a);
  if (serviceVerb !== undefined) return moveServices(a, serviceVerb as ServiceVerb);
  if (taskId !== undefined) {
    const id = decoded(taskId);
    if (id === null) return new Response("That address isn't well formed.", { status: 400 });
    return taskAct === "status" ? moveTask(a, id) : replyTask(a, id);
  }
  return null;
}
