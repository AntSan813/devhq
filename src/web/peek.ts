/**
 * Peek at /run/<target> (ui-spec 2.6): one agent. The head with Stop, what
 * it is waiting for, its chat, its screen, its to-do list and facts.
 *
 * Its regions, in phone order, which is document order (R9): head (with
 * Stop, P8), now (waiting and chat), screen, more (to-do, facts). On the
 * desk Peek fills the window (R11): the left column scrolls inside itself
 * and the screen fills the rest beside it, placed by the stylesheet, never
 * sized by the left column. Each is a pure function of a PeekView and is
 * what GET /region/run.<target>.<part> returns. The live hub watches all
 * but the screen: a screen is a reading, labelled with when it was read
 * (P1), read again when he asks, when its status changes and every 5 s
 * while it sails (T2), and his terminal once he presses Type here
 * (2.6.1, the page's peek-terminal.js), which no update replaces (T6).
 */
import { basename } from "path";
import type { BlockedPromptSnapshot } from "../core/blocked-prompt";
import { stoppedRunning } from "../core/needs";
import { STARTED_BY, type PeekFacts, type Screen, type TrackChoices } from "../core/peek";
import type { EndReason } from "../core/ledger/runs";
import { html, type Html } from "./html";
import { atDesk, blockedView, chatLink, gauge, launchLine, moveRow, PENNANT, quote, since, stateWord, ticketLink, tilde, when, whereLine, WORD_MEANING } from "./parts";
import { restartAtDesk } from "./parts";
import { STOP_ARMED } from "./confirm";
import { moveName, startAction, startName } from "./moves";
import { promptAnswers } from "./prompt";
import { terminalPath } from "./terminal-socket";
import { bannersRegion, page, signalAttrs } from "./shell";
import type { Frame } from "./view";

/** How many more lines "more lines" asks for, and the most a page asks for. */
export const MORE_LINES = 200;
export const MAX_LINES = 2_000;

export interface PeekView {
  /** As it was asked for: a ticket, a run, or a terminal. */
  target: string;
  /** Lines of history asked for; null reads the screen as it stands. */
  lines: number | null;
  peek: PeekFacts;
  /** The read, or "pending" while hc hasn't answered: the page asks again (ui-spec 1.4, "before an answer"). */
  screen: Screen | "pending";
  /** The server's id for that read, so the page's ask picks up the same read rather than starting another. */
  readId: number | null;
  frame: Frame;
  now: number;
  /** The live hub's generation when this was rendered. */
  gen: number;
  /** A first press of Stop came without the script: the server's token for the second, the run it is for, and how long it has left (P3). */
  stopArmed: { token: string; run: number | null; ms: number } | null;
  /** What its toast says: why an action from this page was refused, or what Track it did. */
  toast: string | null;
  /** Track it's choices, for a session on no ticket (P9); null otherwise. */
  track: TrackChoices | null;
  /** The fold is open: a boat's "track it" led here, or Track it was refused. */
  trackOpen: boolean;
  /** What he asked of Track it when it was refused, to fill its forms with again; empty otherwise. */
  trackAsked: TrackAsked;
  /** While it is blocked in Herdr, its prompt's answers (core/blocked-prompt.ts); absent otherwise. */
  prompt?: BlockedPromptSnapshot | null;
}

/** Track it's fields as he sent them: the ticket he picked, or the new one's title and project. */
export const TRACK_FIELDS = ["ticket", "title", "project"] as const;
export type TrackAsked = Partial<Record<(typeof TRACK_FIELDS)[number], string>>;

export const PEEK_PARTS = ["banners", "head", "now", "screen", "more"] as const;
export type PeekPart = (typeof PEEK_PARTS)[number];

export const peekRegion = (target: string, part: PeekPart): string => `run.${target}.${part}`;

/** A region name's target and part, or null for a name that isn't Peek's. */
export function parsePeekRegion(name: string): { target: string; part: PeekPart } | null {
  const m = /^run\.(.+)\.([a-z]+)$/.exec(name);
  return m && (PEEK_PARTS as readonly string[]).includes(m[2]) ? { target: m[1], part: m[2] as PeekPart } : null;
}

export const peekPath = (target: string, lines: number | null = null): string =>
  `/run/${encodeURIComponent(target)}${lines === null ? "" : `?lines=${lines}`}`;

/** "14:22:51": a reading's time, to the second, so reading again visibly moves it. */
function readTime(at: number): Html {
  const d = new Date(at);
  const t = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
  return html`<time datetime="${d.toISOString()}">${t}</time>`;
}

const ENDED: Readonly<Record<EndReason, string>> = {
  stopped: "stopped",
  exited: "it exited",
  failed: "it failed",
  lost: "its terminal was lost",
  migrated: "carried over from devhq v1",
};

// ── Head ────────────────────────────────────────────────────────────────────

/** What names the session, in its head and its tab: its ticket's title, else what the session calls itself (W26); null with neither, for the caller's folder. */
const namedAs = (p: PeekFacts): string | null => p.ticket?.title ?? p.session?.name ?? null;

export function headRegion(v: PeekView): Html {
  const p = v.peek;
  const name = peekRegion(v.target, "head");
  const far = p.session?.reach === "out-of-reach";
  const who = p.who && [p.who.harness, far ? `${p.who.machine}, out of reach` : p.who.machine, ...(p.turn ? [`turn ${p.turn}`] : [])].join(" · ");
  const pennant = p.word && PENNANT[p.word];
  const title = namedAs(p) ?? (p.who ? tilde(p.who.folder) : v.target);
  const state = p.word
    ? html`<div class="row">${stateWord({ id: "peek", word: pennant!.word, meaning: WORD_MEANING[p.word], attention: pennant!.attention })}<span>${who}</span>${
        p.since !== null && html`<span>for ${since(p.since, v.now)}</span>`
      }</div>`
    : html`<div class="row">${who && html`<span>${who}</span>`}</div>${
        p.ended
          ? html`<p class="gone">This session ended at ${when(p.ended.at, v.now)}.</p>`
          : html`<p class="gone">${p.ticket ? "No agent is on this ticket." : "There is no session here."}</p>`
      }`;
  return html`<div class="peek-head" id="peek-head" data-region="${name}"${signalAttrs(v.frame)}>
  <nav class="crumbs" aria-label="Breadcrumb"><a href="/">Deck</a> › ${p.who ? `${p.who.harness} on ${p.who.machine}` : v.target}</nav>
  ${state}
  <h2>${p.ticket ? ticketLink(p.ticket) : title}</h2>
  ${p.ticket ? whereLine(p.ticket) : p.who && html`<p class="voy">Not on a ticket</p>`}
  ${stopControl(v)}
</div>`;
}

/**
 * Stop (P3, P8): in the head, so it is in view at every width: the right
 * end of the state row on the desk, the head's last line on the phone. It
 * asks twice, the second press confirming, and stops the agent and its
 * whole process tree. The first press gets the server's token
 * (web/confirm.ts), which the second must bring back: the page's script
 * arms the button with it for 10 s; without the script the server answers
 * with this page asking, armed with it. Armed, the button is solid, says
 * what the second press does, and the line beneath says what it stops,
 * shown only then. It names the run it shows (`run`), so a press never
 * stops one that took the ticket since.
 */
function stopControl(v: PeekView): Html | null {
  const p = v.peek;
  if (!p.session) return null;
  const armed = v.stopArmed;
  const run = armed ? armed.run : p.run;
  const control = v.frame.canChange
    ? html`<form method="post" action="/stop/${encodeURIComponent(v.target)}" data-confirm="${STOP_ARMED}"${armed && html` data-armed="1" data-armed-ms="${armed.ms}" data-label="${moveName("agent.stop")}"`}>${run !== null && html`<input type="hidden" name="run" value="${run}">`}<input type="hidden" name="token" value="${armed?.token ?? ""}"><button type="submit" class="${armed ? "btn sm" : "btn ghost sm"}">${armed ? STOP_ARMED : moveName("agent.stop")}</button></form>`
    : html`<a class="btn ghost sm" href="/pair">Pair this device</a>`;
  const after = p.resumable ? " Its conversation can be resumed afterwards." : "";
  return html`<div class="halt">${control}${v.frame.canChange && html`<p class="from">It stops the agent and everything running in its terminal.${after}</p>`}</div>`;
}

// ── What it's waiting for, its chat ─────────────────────────────────────────

/**
 * Region 2: while blocked, what it's waiting for, and its answers for a
 * device that can change things; while in error, what went wrong. Peek
 * never says less than its card (P6), and says it once (P7): devhq's
 * reading of Herdr's message, or the message verbatim, never both.
 */
function waitingFor(v: PeekView): Html | null {
  const p = v.peek;
  if (p.error) {
    return html`<section class="sec" aria-labelledby="h-wait">
  <div class="sec-h"><h3 id="h-wait">What went wrong</h3><p>As Herdr reports it.</p></div>
  <div class="pad">${p.error.message === null ? html`<p class="says">Herdr reports an error and says nothing more.</p>` : quote(p.error.message)}</div>
</section>`;
  }
  if (!p.blocked) return null;
  const reading = blockedView(p.blocked.view, p.blocked.message);
  return html`<section class="sec" aria-labelledby="h-wait">
  <div class="sec-h"><h3 id="h-wait">What it's waiting for</h3><p>As Herdr reports it.</p></div>
  <div class="pad">${reading ?? html`<p class="says">Herdr reports it blocked and says nothing more.</p>`}${
    v.prompt && v.frame.canChange && promptAnswers({ target: v.target, prompt: v.prompt, back: peekPath(v.target) })
  }</div>
</section>`;
}

/** W21, with the attach line left to Facts, which already carries it. The terminal is the same conversation through another window. */
function chatSection(p: PeekFacts): Html {
  const chat = chatLink(p.chat, { attach: false });
  return html`<section class="sec" aria-labelledby="h-chat">
  <div class="sec-h"><h3 id="h-chat">Its chat</h3><p>The same conversation, in its own app.</p></div>
  <div class="pad">${moveRow(chat.control, [], chat.line)}</div>
</section>`;
}

/**
 * Region 1b (P9): for a session on no ticket, a closed fold directly under
 * the head that puts it on one, through agent.adopt. Two forms that post
 * and redirect with scripts off, each with one button, Track it: an open
 * ticket with no agent on it, or a new one, which he names and devhq never
 * does, In progress since an agent is already on it. A session in a
 * project's folder goes on that project's tickets alone (#41): its open
 * ones, and a new one fixed to it. Afterwards Peek is at the ticket's
 * address.
 */
function trackFold(v: PeekView): Html | null {
  const t = v.track;
  if (!t) return null;
  const action = `/track/${encodeURIComponent(v.target)}`;
  // A refusal comes back with what he sent, so nothing he typed or picked is lost.
  const asked = v.trackAsked;
  const project = asked.project ?? t.project;
  const chosen = (yes: boolean) => (yes ? html` selected` : "");
  const forms = !v.frame.canChange
    ? html`<div class="pad"><a class="btn ghost" href="/pair">Pair this device</a></div>`
    : html`<form method="post" action="${action}" class="track-form">
  <h4>On an open ticket</h4>
  ${
    t.groups.length === 0
      ? html`<p class="field-help">${t.project === null ? "Every open ticket has an agent on it." : html`Every open ticket in <b>${t.project}</b> has an agent on it.`}</p>`
      : html`<div class="field"><label for="track-ticket">Ticket</label><select id="track-ticket" name="ticket" required>${t.groups.map(
          (g) => html`<optgroup label="${g.project}">${g.tickets.map((x) => html`<option value="${x.slug}"${chosen(x.slug === asked.ticket)}>${x.slug} · ${x.project} · ${x.title}</option>`)}</optgroup>`,
        )}</select></div><div class="acts"><button type="submit" class="btn ghost">${moveName("agent.adopt")}</button></div>`
  }
</form>
<form method="post" action="${action}" class="track-form">
  <h4>On a new ticket</h4>
  ${
    t.projects.length === 0
      ? html`<p class="field-help">devhq has no projects yet. Add one in <a href="/settings/projects">Settings › Projects</a>.</p>`
      : html`<div class="field"><label for="track-title">Title</label><input type="text" id="track-title" name="title" required maxlength="200" autocomplete="off"${asked.title !== undefined && html` value="${asked.title}"`}></div>
  ${
    t.project !== null
      ? html`<div class="field"><span class="label">Project</span><input type="hidden" name="project" value="${t.project}"><p class="field-help">In <b>${t.project}</b>, the project this session's folder is in.</p></div>`
      : html`<div class="field"><label for="track-project">Project</label><select id="track-project" name="project" required>${(project === null || !t.projects.includes(project)) && html`<option value="" selected disabled>Choose a project</option>`}${t.projects.map(
          (p) => html`<option value="${p}"${chosen(p === project)}>${p}</option>`,
        )}</select></div>`
  }
  <p class="field-help">It starts In progress, since an agent is already on it.</p>
  <div class="acts"><button type="submit" class="btn ghost">${moveName("agent.adopt")}</button></div>`
  }
</form>`;
  return html`<details class="fold track" id="track" data-key="fold-track"${v.trackOpen ? html` open` : ""}><summary><b>${moveName("agent.adopt")}</b> <span>· put this session on a ticket</span></summary>${forms}</details>`;
}

export function nowRegion(v: PeekView): Html {
  const p = v.peek;
  const live = p.session !== null;
  return html`<div class="contents" data-region="${peekRegion(v.target, "now")}">${live && trackFold(v)}${live && waitingFor(v)}${live && chatSection(p)}</div>`;
}

// ── Screen ──────────────────────────────────────────────────────────────────

/** The pane's footer, which is constant (2.6.1): what the pane is, and why he can't type when he can't (T8). */
export const FOOT = {
  reading: "A reading. Nothing you type reaches the agent until you press Type here.",
  noScript: "A reading. Typing here needs the page's script.",
  unpaired: "A reading. Typing here needs a paired device.",
  tmux: "A reading. devhq can't type into this one: it runs in tmux, not Herdr.",
} as const;

/**
 * Region 4 (2.6.1): a reading of the terminal, the text the server read,
 * which is all there is with scripts off; until he presses Type here, which
 * the page's script (peek-terminal.js) shows and which makes it his
 * terminal. Type here is in the bar, hidden until the script shows it, the
 * one solid button on the page when the chat has no link (K4). An unpaired
 * device, when pairing is required, has "Pair this device to type" in its
 * place (T10); a session in tmux, or one out of reach, has none, and the
 * footer says why (T8). It carries what the script needs: the socket's path
 * and the terminal's address, and whether the agent is sailing, which the
 * page re-reads every 5 s (T2).
 */
export function screenRegion(v: PeekView): Html {
  const name = peekRegion(v.target, "screen");
  const p = v.peek;
  if (p.session === null) return html`<div class="contents" data-region="${name}" data-on-demand></div>`;
  const s = v.screen;
  const here = peekPath(v.target, v.lines);
  const more = Math.min(MAX_LINES, (v.lines ?? 0) + MORE_LINES);
  const herdr = p.hold === "herdr";
  const holdable = herdr && v.frame.canChange;
  const typeHere = herdr
    ? v.frame.canChange
      ? html`<button type="button" class="${p.chat.kind === "remote" ? "btn ghost sm" : "btn sm"}" data-type-here hidden>Type here</button>`
      : html`<a class="btn ghost sm" href="/pair">Pair this device to type</a>`
    : null;
  const links = html`<a class="end" href="${here}" data-refresh="${name}">read again</a>${
    s !== "pending" && s.ok && (v.lines ?? 0) < MAX_LINES && html`<a href="${peekPath(v.target, more)}#screen">more lines</a>`
  }${typeHere}`;
  const short = s !== "pending" && s.ok && !s.complete ? " It may be cut short: Herdr read only the visible screen." : "";
  const foot = holdable
    ? html`<p class="none foot" data-foot data-scripted="${FOOT.reading}${short}">${FOOT.noScript}${short}</p>`
    : herdr
      ? html`<p class="none foot" data-foot>${FOOT.unpaired}${short}</p>`
      : p.hold === "tmux"
        ? html`<p class="none foot" data-foot>${FOOT.tmux}${short}</p>`
        : short && html`<p class="none foot" data-foot>A reading.${short}</p>`;
  const reading =
    s === "pending"
      ? html`<p class="none">Reading the screen. Herdr hasn't answered yet.</p>`
      : !s.ok
        ? html`<p class="none">${s.why}</p>`
        : s.text.trim() === ""
          ? html`<p class="none">Herdr read the screen, and it is blank.</p>`
          : html`<pre>${s.text.replace(/\n+$/, "")}</pre>`;
  const heading = s !== "pending" && s.ok ? html`Screen · <span class="typed">${s.terminal}</span> · read ${readTime(s.readAt)}` : html`Screen`;
  const attrs = html`${s === "pending" && html` data-pending="${v.readId ?? ""}"`}${
    holdable && html` data-hold="${terminalPath(v.target)}" data-term="${p.session.terminal ?? v.target}"`
  }${p.word === "sailing" && html` data-sailing="1"`}`;
  return html`<section class="screen" id="screen" data-region="${name}" data-on-demand${attrs} aria-labelledby="h-screen">
  <div class="barline"><h3 id="h-screen">${heading}</h3>${links}</div>
  <div class="reading" tabindex="0" role="region" aria-label="The screen, as Herdr read it">${reading}</div>
  ${foot}
</section>`;
}

// ── To-do, facts, stop ──────────────────────────────────────────────────────

const TODO_MARK = { done: "✓", current: "▸", waiting: "·" } as const;
const TODO_SAID = { done: "done", current: "in progress", waiting: "not started" } as const;

/** The harness's own to-do list (ToDo, ui-spec 5), read only; none when it keeps none. Peek's, and the Ticket page's region 4. */
export function todoSection(p: Pick<PeekFacts, "todo">): Html | null {
  const t = p.todo;
  if (!t || t.total === 0) return null;
  return html`<section class="sec" aria-labelledby="h-todo">
  <div class="sec-h"><h3 id="h-todo">To-do</h3><p><span class="bar" aria-hidden="true">${t.items.map(
    (i) => html`<i class="is-${i.state}"></i>`,
  )}</span> ${t.done} of ${t.total} · its own list</p></div>
  <ol class="todo">${t.items.map(
    (i) => html`<li class="is-${i.state}"><span aria-hidden="true">${TODO_MARK[i.state]}</span><span>${i.text}<span class="sr">, ${TODO_SAID[i.state]}</span></span></li>`,
  )}</ol>
</section>`;
}

const fact = (label: string, value: Html | string) => html`<div><dt class="label">${label}</dt><dd>${value}</dd></div>`;

function factsSection(v: PeekView): Html | null {
  const p = v.peek;
  const started = p.started
    ? p.started.tracked
      ? html`By hand, outside devhq. Tracked ${when(p.started.at, v.now)}, by ${STARTED_BY[p.started.by]}.`
      : html`${when(p.started.at, v.now)}, by ${STARTED_BY[p.started.by]}`
    : p.session
      ? "By hand, outside devhq. devhq keeps no record of it."
      : null;
  const folder = p.workspace?.dir ?? p.who?.folder ?? null;
  const rows = [
    started && fact("Started", started),
    p.ended && fact("Ended", html`${when(p.ended.at, v.now)}${p.ended.reason && `, ${ENDED[p.ended.reason]}`}`),
    folder && fact(p.workspace ? "Workspace" : "Folder", html`<span class="typed">${tilde(folder)}</span>`),
    // W4: a service that stopped, and the command that restarts it at a desk, which its Died card leaves to its chat.
    ...p.stopped.map((x) => fact("Service", html`<span>${stoppedRunning(x.service)}</span>${x.restart && restartAtDesk(x.restart)}`)),
    p.attach && fact("At a desk", atDesk(p.attach)),
    // F9: only for a harness that keeps a usage store; unknown when that store can't answer.
    p.fuel && fact("Fuel", gauge(p.fuel, v.now, { glance: false })),
  ].filter((r): r is Html => !!r);
  // A ticket no agent has ever been on has no facts to show, so no empty heading either.
  if (rows.length === 0) return null;
  return html`<section class="sec" aria-labelledby="h-facts">
  <div class="sec-h"><h3 id="h-facts">Facts</h3></div>
  <dl class="facts">${rows}</dl>
</section>`;
}

/**
 * No agent on the ticket any more (2.6's "agent gone"): Resume its
 * conversation, or Start it again where devhq can't carry it on; on a
 * ticket no agent has been on, Start an agent. W27's line beneath says
 * what it will start.
 */
function againSection(v: PeekView): Html | null {
  const p = v.peek;
  if (!p.again || !p.ticket) return null;
  // The button's words (Y2), which the section takes as its heading.
  const label = startName(p.again.move);
  const control = v.frame.canChange
    ? html`<form method="post" action="${startAction(p.again.move, p.ticket.slug)}"><input type="hidden" name="back" value="peek"><button type="submit" class="btn">${label}</button></form>`
    : html`<a class="btn ghost" href="/pair">Pair this device</a>`;
  return html`<section class="sec" aria-labelledby="h-again">
  <div class="sec-h"><h3 id="h-again">${label}</h3></div>
  <div class="pad">${control}${launchLine(p.again.launch)}${p.again.move === "resume" && html`<p class="from">A new run in the same workspace, told to carry on where it left off.</p>`}</div>
</section>`;
}

export function moreRegion(v: PeekView): Html {
  return html`<div class="contents" data-region="${peekRegion(v.target, "more")}">${todoSection(v.peek)}${factsSection(v)}${againSection(v)}</div>`;
}

// ── The page ────────────────────────────────────────────────────────────────

export function peekRegions(v: PeekView): Record<PeekPart, Html> {
  return {
    banners: bannersRegion(v.frame, peekRegion(v.target, "banners"), v.now),
    head: headRegion(v),
    now: nowRegion(v),
    screen: screenRegion(v),
    more: moreRegion(v),
  };
}

/** Peek's own files (2.6.1, F2, F3): xterm.js 6.0.0 and its fit addon, exact-pinned and served by devhq with their licence, then the pane's script. */
export const PEEK_ASSETS = {
  styles: ["vendor/xterm.css"],
  scripts: ["vendor/xterm.js", "vendor/addon-fit.js", "peek-terminal.js"],
  license: "vendor/xterm-LICENSE.txt",
} as const;

/** W14: what names this session in its tab, after the count: its own name (namedAs), else its folder's. */
export function peekTitle(v: PeekView): string {
  const p = v.peek;
  return namedAs(p) ?? (p.who ? basename(p.who.folder) || p.who.folder : v.target);
}

export function peekPage(v: PeekView): string {
  const r = peekRegions(v);
  return page({
    heading: "Peek",
    current: null,
    waiting: v.frame.waiting,
    titleName: `Peek: ${peekTitle(v)}`,
    extra: PEEK_ASSETS,
    banners: r.banners,
    main: html`${r.head}<div class="peek-frame"><div class="peek">${r.now}${r.screen}${r.more}</div></div>`,
    toast: v.toast === null ? null : html`<span>${v.toast}</span>`,
    gen: v.gen,
  });
}

/** Nothing is called that: no ticket, run or terminal. */
export function peekMissingPage(message: string, hint: string | null, frame: Frame): string {
  return page({
    heading: "Peek",
    current: null,
    waiting: frame.waiting,
    banners: html``,
    main: html`<section class="placeholder" aria-label="Nothing to peek at"><p>${message}</p>${hint && html`<p>${hint}</p>`}<p><a href="/">Back to the Deck</a>.</p></section>`,
    toast: null,
    gen: null,
  });
}
