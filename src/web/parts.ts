/**
 * Small components more than one region uses (ui-spec 5): times, the
 * Pennant, the StateWord, the BlockedView and the ChatLink. Pure: data in,
 * markup out.
 */
import { homedir } from "os";
import type { ChatDestination } from "../core/agents/chat";
import type { BlockedView } from "../core/agents/harness";
import { figuresOf, fillOf, fuelWordsOf, isHigh, isHighPct, resetWords, tighterOf, type FuelFigure, type FuelGauge } from "../core/fuel";
import type { Part } from "../core/logbook";
import type { Launch, SessionRef, TicketRef } from "../core/needs";
import { isPullRequestUrl } from "../core/pr-sync";
import { projectChartHref, type ThreadTally } from "../core/sea-snapshot";
import type { StateWord } from "../core/state-words";
import { STATUS_ROUTE, type TicketStatus } from "../core/tickets";
import { formatDuration, formatWhen } from "../core/when";
import { cls, html, markdown, raw, type Html } from "./html";
import { moveName, OPEN_TERMINAL } from "./moves";

/** A string as a fragment of an element id: popovers are named per card, boat or chat. */
export const idOf = (key: string): string => key.replace(/[^A-Za-z0-9_-]+/g, "-");

const iso = (at: number): string => new Date(at).toISOString();

/** "14:05", or "Mon 22:40" with the weekday on its own small line (R8), or "3 Nov" (9.4). */
export function when(at: number, now: number): Html {
  const text = formatWhen(at, now);
  const day = /^([A-Z][a-z]{2}) (\d\d:\d\d)$/.exec(text);
  return html`<time datetime="${iso(at)}">${day ? html`<small>${day[1]}</small>${day[2]}` : text}</time>`;
}

/** How long since `at`: "3 min" (9.4). */
export const since = (at: number, now: number): Html => html`<time datetime="${iso(at)}">${formatDuration(now - at)}</time>`;

/** "86% of 5 h", its number bold only when high (ui-spec 5, Gauge). */
const figure = (f: FuelFigure): Html => html`${isHighPct(f.pct) ? html`<b>${f.pct}%</b>` : `${f.pct}%`} of ${f.of}`;

/** Compact rail figure ("86% 5h", "16% wk") so all harnesses share one status rail line with the counts. */
const railFigure = (f: FuelFigure): Html => html`${isHighPct(f.pct) ? html`<b>${f.pct}%</b>` : `${f.pct}%`} ${f.of === "5 h" ? "5h" : "wk"}`;

/**
 * A harness's fuel as a Gauge (ui-spec 5): its track filled to the tighter
 * window's share, then the words, which carry every number; hatched and
 * "unknown" when its store can't answer, or answered too long ago to tell.
 * High is a 2 px track edge and the number in bold, nothing else, never the
 * attention colour (K3). The Glance's (`glance`) names the harness and
 * shows one compact figure, the tighter window (2.1, M2), its reset left to
 * Peek; Peek's shows both windows and when each resets.
 */
export function gauge(g: FuelGauge, now: number, o: { glance: boolean }): Html {
  const fill = fillOf(g);
  const cls = ["gauge", !g.known && "unknown", isHigh(g) && "high"].filter(Boolean).join(" ");
  const style = fill === null ? "" : `--v:${fill}%`;
  const why =
    g.readAt === null
      ? `${g.harness}'s usage store couldn't be read just now. Unknown is not zero.`
      : `${g.harness}'s usage store last measured ${formatWhen(g.readAt, now)}, which doesn't say what it holds now. Unknown is not zero.`;
  const tighter = tighterOf(g);
  const said = !g.known
    ? html`<span class="unknown" title="${why}">${fuelWordsOf(g, now)}</span>`
    : o.glance && tighter
      ? railFigure(tighter)
      : figuresOf(g).map((f, i) => html`${i > 0 && " · "}${figure(f)}${resetWords(f, now)}`);
  return html`<span class="${cls}"${style ? raw(` style="${style}"`) : ""}><i aria-hidden="true"></i><span>${o.glance && `${g.harness} `}${said}</span></span>`;
}

/**
 * What he runs at a desk to reach a session (Y9): Herdr's command
 * introduced as Herdr's, since every sentence says Herdr and hc appears
 * only inside a command; any other backend's command as it is.
 */
export const atDesk = (argv: readonly string[]): Html =>
  argv[0] === "hc" ? html`Herdr's command: <span class="typed desk">${argv.join(" ")}</span>` : html`<span class="typed desk">${argv.join(" ")}</span>`;

/** doctor marks a command inside a sentence with backticks: the command in the typed face, not the backticks. */
export const typedSpans = (text: string): Html[] =>
  text.split("`").map((part, i) => (i % 2 === 1 ? html`<span class="typed">${part}</span>` : html`${part}`));


/** "unknown": a source that exists can't say (F7, F9). */
export const unknown = (title: string): Html => html`<span class="unknown" title="${title}">unknown</span>`;

/** A folder as he'd type it here. */
export const tilde = (folder: string): string => {
  const home = homedir();
  return folder === home || folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder;
};

/** How to name a session to Peek and the verbs: the word that names exactly it (needs.ts SessionRef.target). */
export const targetOf = (s: SessionRef | null): string | null => s?.target ?? null;

export const peekHref = (s: SessionRef | null): string | null => {
  const target = targetOf(s);
  return target === null ? null : `/run/${encodeURIComponent(target)}`;
};

/** Peek's pane, where Open its terminal goes: it lands on the reading and never takes the keyboard (T3). */
export const terminalHref = (s: SessionRef | null): string | null => {
  const peek = peekHref(s);
  return peek === null ? null : `${peek}#screen`;
};

/** A ticket's status as the interface writes it, never the database's name for it (S6). */
export const STATUS_WORD: Readonly<Record<TicketStatus, string>> = {
  inbox: "to do",
  refined: "ready",
  in_progress: "in progress",
  blocked: "blocked",
  in_review: "in review",
  done: "done",
  archived: "archived",
};

/** The statuses in route order (V5), blocked after the stops it sits between, as Stats lists them (2.8). */
export const ROUTE_ORDER: readonly TicketStatus[] = STATUS_ROUTE;

/** "In review": a status as a heading or a list's item starts it. */
export const statusHeading = (status: TicketStatus): string => `${STATUS_WORD[status][0].toUpperCase()}${STATUS_WORD[status].slice(1)}`;

// ── S4-G: ticket names as links to their pages (ui-spec 1.3) ──

/** A ticket's page. */
export const ticketHref = (slug: string): string => `/t/${encodeURIComponent(slug)}`;

/** A ticket's name as a link to its page: its title, or `text` in its place. Everywhere but the Chart, whose rows are F's. */
export const ticketLink = (t: { slug: string; title: string }, text: Html | string = t.title): Html => html`<a href="${ticketHref(t.slug)}">${text}</a>`;

/** A part of a log sentence (logbook.ts Part): a ticket as a link to its page, a pull request to GitHub, an attention phrase, a name set off. */
export function logPart(p: Part): Html | string {
  if ("text" in p) return p.text;
  if ("ticket" in p) return ticketLink(p.ticket);
  // Only GitHub's address is a link: an event's data came from a sync, and a page never sends him elsewhere.
  if ("pr" in p) return p.pr.url && isPullRequestUrl(p.pr.url) ? html`<a href="${p.pr.url}" target="_blank" rel="noopener noreferrer">PR ${p.pr.number}</a>` : `PR ${p.pr.number}`;
  if ("attention" in p) return html`<span class="w">${p.attention}</span>`;
  return html`<b>${p.name}</b>`;
}

/**
 * The toast a refusal said beside its field brings too (A7): on a phone the
 * field can be a screen away, and a refused edit must never read as saved.
 */
export const notSavedSaid = (what: string): string => `Not saved — check ${what}.`;

/** The field a refusal is about takes the focus as its page loads, so the browser brings him to it and the refusal beside it, scripts or none. */
export const autofocusIf = (refused: boolean): Html | "" => (refused ? raw(" autofocus") : "");

/** "ledger-api · acme-42", with the project linking to its tickets on the Chart. */
export const whereLine = (t: TicketRef): Html =>
  html`<p class="voy"><a href="${projectChartHref(t.project)}">${t.project}</a> · <span class="typed">${t.slug}</span></p>`;

// ── Pennant and StateWord ───────────────────────────────────────────────────

/** What a state word means, for what opens from it (ui-spec 9.3). */
export const WORD_MEANING: Readonly<Record<StateWord, string>> = {
  sailing: "Working. Herdr reports it busy.",
  quiet: "Herdr reports it working, but its chat has been silent for ten minutes.",
  anchored: "Stopped, and needs nothing from you.",
  finished: "It finished, and you haven't looked yet.",
  blocked: "Waiting on you. Answer it in its chat or its terminal.",
  error: "Herdr reports an error. Its chat says what.",
  lost: "Its terminal is gone, and it didn't exit cleanly.",
  "no-report": "Herdr reports nothing about it.",
};

/**
 * A state as a Pennant says it (Y3): the plain word for what needs him,
 * the chart's words for the calm states. Attention is K3's: Blocked, Died
 * and quiet.
 */
export const PENNANT: Readonly<Record<StateWord, { word: string; attention: boolean }>> = {
  sailing: { word: "Sailing", attention: false },
  quiet: { word: "Quiet", attention: true },
  anchored: { word: "Anchored", attention: false },
  finished: { word: "Finished", attention: false },
  blocked: { word: "Blocked", attention: true },
  error: { word: "Died", attention: true },
  lost: { word: "Died", attention: true },
  "no-report": { word: "No report", attention: false },
};

/** A ticket's anchor for its Task Board, where its Chrome pins are (ticket.ts tasksRegion). */
export const tasksHref = (slug: string): string => `${ticketHref(slug)}#t-tasks`;

/**
 * Where the browser that asked for this page reaches `port` on the machine
 * that served it: the host it asked by (its Host header: an IPv4 or
 * bracketed IPv6 address, localhost, or a name, with or without a port),
 * over http, at `port`. So a page opened at 192.168.0.10:8558 links a
 * service at http://192.168.0.10:30001, and one opened on loopback links
 * loopback. Null without a host it can read, or a port that is none. Pure.
 */
export function directUrl(requestHost: string | null, port: number): string | null {
  if (!requestHost || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
  try {
    const u = new URL(`http://${requestHost}`);
    if (!u.hostname || u.username || u.password || u.pathname !== "/" || u.search || u.hash) return null;
    u.port = String(port);
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * Chrome threads that aren't resolved, as one pill linking to them: "2
 * threads · 1 ready". Its tone is the most advanced thread's, as /t/:slug
 * colours them: teal once one is ready, cobalt while an agent has one in
 * hand, quiet while all wait on an agent.
 */
export function threadsBadge(t: ThreadTally, href: string): Html {
  const tone = t.done > 0 ? "has-ready" : t.acknowledged > 0 ? "has-ack" : "is-open";
  const said = [t.done > 0 && `${t.done} ready`, t.acknowledged > 0 && `${t.acknowledged} in progress`, t.open > 0 && `${t.open} open`].filter(Boolean).join(", ");
  return html`<a class="${cls("badge-threads", tone)}" title="Chrome threads: ${said}" href="${href}">${t.total} ${t.total === 1 ? "thread" : "threads"}${t.done > 0 ? ` · ${t.done} ready` : ""}</a>`;
}

/**
 * A word that opens what it means (ui-spec 5, StateWord). As a Pennant, a
 * notched tag in the attention colour for what is waiting on him badly (K3),
 * in ink otherwise; `plain`, the word as a row writes it, coloured the same
 * way. It opens without a script.
 */
export function stateWord(o: { id: string; word: string; meaning: string; attention: boolean; plain?: boolean; strong?: boolean }): Html {
  const pop = `w-${o.id}`;
  const look = o.plain ? cls("sw", o.attention && "attn", o.strong && "go") : cls("kind", o.attention && "attn");
  const said = `${o.word[0].toUpperCase()}${o.word.slice(1)}`;
  return html`<button type="button" class="word" popovertarget="${pop}"><span class="${look}">${o.word}</span></button><span popover id="${pop}" class="word-pop" role="note"><b>${said}.</b> ${o.meaning}</span>`;
}

// ── BlockedView (W23–W25) ───────────────────────────────────────────────────

/**
 * hc's reason, read only when its message has the harness's exact shape:
 * "Asks you" with the question and its options as text, "Wants to run" with
 * the command, "Wants to use <Tool>". Otherwise the message, verbatim, in a
 * quote with no lead-in. The options are never controls.
 */
/** An agent's words, quoted: its markdown drawn, so `**`, `` ` `` and `- ` read as what they mean. */
export const quote = (text: string): Html => html`<blockquote class="q md-body">${markdown(text)}</blockquote>`;

export function blockedView(view: BlockedView | null, message: string | null): Html | null {
  switch (view?.says) {
    case "asks":
      return html`<p class="says"><b>Asks you</b></p>${quote(view.text)}${
        view.options && html`<p class="opts">It offers: ${view.options.join(" · ")}</p>`
      }`;
    case "wants-to-run":
      return html`<p class="says"><b>Wants to run</b></p><code class="cmd">${view.text}</code>`;
    case "wants-to-use":
      return html`<p class="says"><b>Wants to use ${view.tool ?? "a tool"}</b></p><code class="cmd">${view.text}</code>`;
    default:
      return message === null ? null : quote(message);
  }
}

// ── ChatLink (W21) ──────────────────────────────────────────────────────────

/** A reason as a sentence. Not capitalised: it starts with a name, "agy" or "devhq" (ui-spec 9.5). */
const sentence = (s: string): string => `${s}${/[.?!]$/.test(s) ? "" : "."}`;

/**
 * A session's chat, as W21 gives it. "Open the chat" is a button only when
 * pressing it opens the chat: a Remote Control link, with the line naming
 * where it goes. A place in Herdr is text, where it sits and the attach
 * line, since nothing on a page can reach into the Herdr window; with
 * neither, "No chat to open" and why. No case is a disabled button or one
 * that opens a note (N2). `attach: false` leaves the attach line out, where
 * the page already carries it (Peek's Facts).
 */
export function chatLink(chat: ChatDestination, o: { attach?: boolean; outline?: boolean } = {}): { control: Html | null; line: Html } {
  const attach = (argv: readonly string[] | null) => o.attach !== false && argv && argv.length > 0 && html`At a desk · ${atDesk(argv)}`;
  switch (chat.kind) {
    case "remote":
      return {
        control: html`<a class="${cls("btn", o.outline && "ghost")}" href="${chat.url}" target="_blank" rel="noopener noreferrer">${moveName("agent.open")}</a>`,
        line: html`<p class="dest">${chat.line}</p>`,
      };
    case "herdr": {
      const at = attach(chat.attach);
      return { control: null, line: html`<p class="dest">Its chat is in Herdr · ${[chat.machine, ...chat.place].join(" › ")}</p>${at && html`<p class="dest">${at}</p>`}` };
    }
    case "none": {
      const at = attach(chat.attach);
      return { control: null, line: html`<p class="dest">No chat to open. ${sentence(chat.why)}${at && html` ${at}`}</p>` };
    }
  }
}

/**
 * Where he answers a session from a card (W21), in its order: its chat's
 * link, a solid Open the chat, with the quiet "open its terminal" beside it
 * when devhq can type into it, else "peek at its screen"; no link and a
 * terminal devhq can type into, a solid Open its terminal, which goes to
 * Peek's pane and never takes the keyboard itself (T3), with where its chat
 * sits in Herdr beneath it; no terminal devhq can type into (tmux, a machine
 * out of reach), where it is as text, the attach line, and "peek at its
 * screen"; nothing, "No chat to open" and why. `outline`, where another
 * move is the one solid button (K4: the Ticket's head on a finished ticket).
 */
export function sessionMove(s: SessionRef, o: { outline?: boolean } = {}): { control: Html | null; beside: Html | null; line: Html | null } {
  const peek = s.terminal ? peekHref(s) : null;
  const terminal = s.hold === "herdr" ? terminalHref(s) : null;
  const peekLink: Html | null = peek ? html`<a class="lnk" href="${peek}">peek at its screen</a>` : null;
  const chat = chatLink(s.chat, { outline: o.outline });
  if (s.chat.kind === "remote") return { control: chat.control, beside: terminal ? html`<a class="lnk" href="${terminal}">open its terminal</a>` : peekLink, line: chat.line };
  if (terminal) {
    const place = s.chat.kind === "herdr" ? html`<p class="dest">Its chat is in Herdr · ${[s.chat.machine, ...s.chat.place].join(" › ")}</p>` : null;
    return { control: html`<a class="${cls("btn", o.outline && "ghost")}" href="${terminal}">${OPEN_TERMINAL}</a>`, beside: null, line: place };
  }
  return { control: null, beside: peekLink, line: chat.line };
}

/** A service's restart, at a desk (W4): devhq's pages have no Restart, so the command, in its box. */
export const restartAtDesk = (command: string): Html => html`<p class="from">Restart it at a desk:</p><code class="cmd">${command}</code>`;

/**
 * W27: what a control that starts or resumes an agent will start, in one
 * line beneath it, as a chat's destination line is: "claude on dev-server
 * · asks before it acts", or "· runs without asking" for trust auto.
 */
export const launchLine = (l: Launch): Html =>
  html`<p class="dest">${l.harness} on ${l.machine} · ${l.trust === "auto" ? "runs without asking" : "asks before it acts"}</p>`;

/**
 * A move laid out on a card (W9, W21): the control and the links beside it,
 * with the destination line beneath; or, when the chat is text, that text
 * in the control's place and the links after it.
 */
export function moveRow(control: Html | null, beside: readonly (Html | null | false | "")[], line: Html | null): Html {
  const acts = [control, ...beside].filter((a): a is Html => !!a);
  const row = acts.length > 0 ? html`<div class="acts">${acts}</div>` : null;
  return control ? html`${row}${line}` : html`${line}${row}`;
}
