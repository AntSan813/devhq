/**
 * The waiting list (ui-spec 3): Tidy, then at most four cards, then "N
 * more"; or the lighthouse when nothing waits and nothing sails (W15), or
 * the first-run line when there is nothing at all. Which cards exist and in what order is
 * needs.ts's; this draws each card per W9 and its one move. Pure.
 */
import { isPullRequestUrl } from "../core/pr-sync";
import { stoppedRunning, type Card, type FinishedCard, type ReviewCard, type TidyItem } from "../core/needs";
import { seaTiers } from "../core/sea-snapshot";
import { REMOVE_ARMED } from "./confirm";
import { cls, html, raw, type Html } from "./html";
import { buoyInner, lookOf, vesselInner } from "./marks";
import { moveName, OPEN_TERMINAL, startAction, startName } from "./moves";
import { blockedView, chatLink, quote, idOf, launchLine, moveRow, peekHref, restartAtDesk, sessionMove, since, stateWord, terminalHref, ticketLink, tilde, unknown, when, whereLine } from "./parts";
import { promptAnswers } from "./prompt";
import { signalAttrs } from "./shell";
import { signalsOf, type DeckView } from "./view";

/** Each card kind's word, colour and meaning (Y3, K3): its Pennant, here and on the Ticket page's head. */
export const KIND: Readonly<Record<Card["kind"], { word: string; attention: boolean; meaning: string }>> = {
  blocked: {
    word: "Blocked",
    attention: true,
    meaning: "Herdr reports the agent waiting on you. Answer it here, in its chat or in its terminal; this card leaves by itself.",
  },
  died: {
    word: "Died",
    attention: true,
    meaning: "A service under a live agent stopped, its terminal was lost, or Herdr reports an error. It leaves when it is back, or after a day.",
  },
  review: {
    word: "Review",
    attention: false,
    meaning: "A review or a failed check arrived on its pull request. It leaves when you act on it, or when the pull request closes.",
  },
  finished: {
    word: "Finished",
    attention: false,
    meaning: "The agent finished a turn you haven't looked at. It leaves when you mark it seen or give it a new turn, or after a day.",
  },
};

export const cardId = (c: Card): string => `card-${idOf(c.key)}`;

/** The card's boat, as its crest. */
function crest(c: Card): Html {
  const inner =
    c.kind === "review"
      ? buoyInner(c.count)
      : vesselInner({ look: lookOf(c.kind === "blocked" ? "blocked" : c.kind === "died" ? "error" : "finished"), letter: null });
  return html`<div class="crest" aria-hidden="true">${inner}</div>`;
}

/** Who: harness and machine, or the source. */
function who(c: Card): string {
  if (c.kind === "review") return `PR ${c.pr.number} · ${c.check ? "a check failed" : `${c.reviewer} reviewed`}`;
  if (c.session) return `${c.session.harness} · ${c.session.machine}`;
  return c.kind === "died" && c.what.cause === "service" ? "service" : "";
}

/** Blocked and Died say how long they've waited; Review and Finished, when. */
function time(c: Card, now: number): Html {
  if (c.at === null) return unknown("No source says when this began.");
  return c.kind === "blocked" || c.kind === "died" ? since(c.at, now) : when(c.at, now);
}

/** What a card on no ticket is called: its session's own name, else its folder. */
const sessionTitle = (c: Card): string => (c.session ? (c.session.name ?? tilde(c.session.folder)) : "");

/** Its title: its ticket's page (ui-spec 1.3); for a session on no ticket, its name, linking to Peek while its terminal is there. */
function title(c: Card): Html {
  if (c.ticket) return html`<h3>${ticketLink(c.ticket)}</h3>`;
  const href = c.session?.terminal ? peekHref(c.session) : null;
  const text = sessionTitle(c);
  return html`<h3>${href ? html`<a href="${href}">${text}</a>` : text}</h3>`;
}

/** A card's fact (W9): what the agent asks or wants, what stopped, the review's first line, the finished work. The Ticket's head says it too (TK4). */
export function cardFact(c: Card): Html | null {
  switch (c.kind) {
    case "blocked":
      return blockedView(c.view, c.message);
    case "died":
      if (c.what.cause === "service") return html`<p class="says">${stoppedRunning(c.what.service)}</p>`;
      if (c.what.cause === "lost") return html`<p class="says">Its terminal is gone.</p>`;
      return c.what.message === null ? html`<p class="says">Herdr reports an error.</p>` : quote(c.what.message);
    case "review": {
      const what = c.checks === 0 ? "comments" : c.checks === c.count ? "failed checks" : "comments and failed checks";
      const of = c.count > 1 ? `The first of ${c.count} ${what}.` : null;
      return html`${c.firstLine !== null && quote(c.firstLine)}${of && html`<p class="from">${of}</p>`}`;
    }
    case "finished":
      return finishedFact(c);
  }
}

/**
 * A Finished card's fact (design §11): its newest still as a thumbnail,
 * the picture first (L1); and the agent's last line, quoted when it asks
 * something (W6).
 */
function finishedFact(c: FinishedCard): Html | null {
  const still = c.still;
  return html`${still && html`<figure class="thumb"><img src="${still.url}" alt="${still.caption}" loading="lazy" decoding="async"><figcaption>${still.caption}</figcaption></figure>`}${c.lastLine !== null && quote(c.lastLine)}`;
}

/** A form that posts and redirects; with the script, it clears the card in place (W11). `primary`: the card's one move, a solid button. */
function clearForm(action: string, card: Card, label: string, stamp: string, v: DeckView, fields: Record<string, string> = {}, o: { primary?: boolean } = {}): Html {
  if (!v.canChange) return html`<a class="btn ghost" href="/pair">Pair this device</a>`;
  return html`<form method="post" action="${action}${v.query}" data-clear="${stamp}"><input type="hidden" name="card" value="${card.key}">${Object.entries(fields).map(
    ([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`,
  )}<button type="submit" class="${cls("btn", !o.primary && "ghost")}">${label}</button></form>`;
}

/**
 * A Review card's move (W5): Open the chat when the ticket's agent has a
 * Remote Control link; Open its terminal when it has none and devhq can
 * type into its terminal; otherwise Read the review, with no agent on the
 * ticket too (ruling 4: starting one doesn't deal with the review, since
 * devhq tells a new agent nothing). Each posts to review.open, which
 * acknowledges the pull request's reviews and then goes to the chat, to
 * Peek's pane, or to the pull request, so the card leaves as he uses it.
 * The chat and the pull request open in a new tab, as every link out of
 * devhq does, and the script stamps the card here (W11); Peek's pane opens
 * in this one, by the browser's own post and redirect. An unpaired device
 * can't acknowledge anything, so it opens the chat, the pane or the pull
 * request alone.
 */
export function reviewMove(c: ReviewCard, v: Pick<DeckView, "canChange" | "query">, peekLink: Html | null): Html {
  const chat = c.session?.chat ?? null;
  const toChat = chat?.kind === "remote";
  const terminal = !toChat && c.session?.hold === "herdr" ? terminalHref(c.session) : null;
  if (terminal) {
    const control =
      !v.canChange || !c.ticket
        ? html`<a class="btn" href="${terminal}">${OPEN_TERMINAL}</a>`
        : html`<form method="post" action="/reviews/${encodeURIComponent(c.ticket.slug)}/${c.pr.number}/open${v.query}"><input type="hidden" name="to" value="terminal"><input type="hidden" name="project" value="${c.pr.project}"><button type="submit" class="btn">${OPEN_TERMINAL}</button></form>`;
    return moveRow(control, [isPullRequestUrl(c.pr.url) && html`<a class="lnk" href="${c.pr.url}" target="_blank" rel="noopener noreferrer">the pull request</a>`], sessionMove(c.session!).line);
  }
  const label = moveName(toChat ? "agent.open" : "review.open");
  // Only GitHub's address is a link: the row's address came from a sync, and a page never sends him elsewhere.
  const review = isPullRequestUrl(c.pr.url) ? c.pr.url : null;
  const plain = (href: string | null) => (href === null ? null : html`<a class="btn" href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`);
  const control =
    !v.canChange || !c.ticket
      ? plain(chat?.kind === "remote" ? chat.url : review)
      : // noopener alone: noreferrer would post with Origin null, which the guard refuses. The redirect withholds the referrer instead.
        html`<form method="post" action="/reviews/${encodeURIComponent(c.ticket.slug)}/${c.pr.number}/open${v.query}" target="_blank" rel="noopener" data-clear="${toChat ? "Opened" : "Read"}"><input type="hidden" name="card" value="${c.key}"><input type="hidden" name="to" value="${toChat ? "chat" : "review"}"><input type="hidden" name="project" value="${c.pr.project}"><button type="submit" class="btn">${label}</button></form>`;
  const prLink = review && html`<a class="lnk" href="${review}" target="_blank" rel="noopener noreferrer">the pull request</a>`;
  if (toChat) return moveRow(control, [prLink], chatLink(chat).line);
  // Its chat is a place in Herdr or nothing, or no agent is on it: the review itself, with where the chat is beneath.
  return moveRow(control, [peekLink], chat && chatLink(chat).line);
}

/** The one move, at most one secondary link, and where its chat is (W9, W21). */
function move(c: Card, v: DeckView): Html {
  const peek = c.session?.terminal ? peekHref(c.session) : null;
  const peekLink = peek ? html`<a class="lnk" href="${peek}">peek at its screen</a>` : null;
  if (c.kind === "review") return reviewMove(c, v, peekLink);
  const m = c.move;
  switch (m.kind) {
    case "open-chat": {
      // A service's restart is a command at a desk (W4): the card prints it only when its chat gives no button (N2).
      const restart = c.kind === "died" && c.what.cause === "service" ? c.what.restart : null;
      const to = c.session && sessionMove(c.session);
      return html`${to && moveRow(to.control, [to.beside], to.line)}${!to?.control && restart && restartAtDesk(restart)}`;
    }
    case "seen": {
      // W6: Mark seen, the card's one move; its title leads to the ticket. A run on no ticket can't be marked: its chat, by W21's rules, instead.
      if (!c.ticket) {
        const to = c.session && sessionMove(c.session);
        return moveRow(to?.control ?? null, [], to?.line ?? null);
      }
      // The card's key, which every clear form carries, names its run: the seen verb marks that card alone.
      return moveRow(clearForm(`/seen/${encodeURIComponent(c.ticket.slug)}`, c, moveName("seen"), "Seen", v, {}, { primary: true }), [], null);
    }
    // W27: beneath Resume or Start it again, what it will start.
    case "resume":
      return c.ticket ? moveRow(clearForm(startAction("resume", c.ticket.slug), c, startName("resume"), "Resumed", v, {}, { primary: true }), [peekLink], launchLine(m.launch)) : html``;
    case "start":
      return c.ticket ? moveRow(clearForm(startAction("again", c.ticket.slug), c, startName("again"), "Started", v, {}, { primary: true }), [peekLink], launchLine(m.launch)) : html``;
  }
}

/** A Blocked card's prompt, answerable in place, for a device that can change things. */
function answers(c: Card, v: DeckView): Html | null {
  const prompt = c.kind === "blocked" && v.canChange ? v.prompts?.[c.key] : undefined;
  return prompt && c.session ? promptAnswers({ target: c.session.target, prompt, back: "/", card: c.key }) : null;
}

export function card(c: Card, v: DeckView): Html {
  const kind = KIND[c.kind];
  const failed = v.flash?.kind === "failed" && v.flash.card === c.key ? v.flash.why : null;
  const name = `${kind.word}: ${c.ticket?.title ?? sessionTitle(c)}`;
  return html`<article class="${cls("sig", c.kind)}" id="${cardId(c)}" data-key="${c.key}" aria-label="${name}">
  ${crest(c)}
  <div class="sig-b">
    <header><span class="kw">${stateWord({ id: idOf(c.key), word: kind.word, meaning: kind.meaning, attention: kind.attention })}<span>${who(c)}</span></span>${time(c, v.data.at)}</header>
    ${title(c)}
    ${c.ticket && whereLine(c.ticket)}
    ${cardFact(c)}
    ${answers(c, v)}
    ${move(c, v)}
    ${failed && html`<p class="err" role="alert">${failed}</p>`}
  </div>
</article>`;
}

// ── All clear, first run ────────────────────────────────────────────────────

const LIGHTHOUSE = html`<svg class="lh" viewBox="0 0 230 120" aria-hidden="true">
  <defs>
    <linearGradient id="lh-beam-g" x1="110" y1="33" x2="18" y2="33" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#cc880c" stop-opacity=".88"/>
      <stop offset="46%" stop-color="#dba018" stop-opacity=".64"/>
      <stop offset="80%" stop-color="#e5b62c" stop-opacity=".22"/>
      <stop offset="100%" stop-color="#e8bc35" stop-opacity="0"/>
    </linearGradient>
    <clipPath id="lh-tower-clip"><path d="M104 96L110 38H122L128 96Q116 94.5 104 96Z"/></clipPath>
  </defs>
  <circle class="i-mine lh-sun" cx="182" cy="20" r="15"/>
  <path class="i-mine lh-beam" d="M112 30.5 20 12v42l92-18.5z"/>
  <path class="lh-body" d="M104 96L110 38H122L128 96Q116 94.5 104 96Z"/>
  <path class="i-attn" d="M107.52 62H124.48L125.72 74H106.28Z" clip-path="url(#lh-tower-clip)"/>
  <path class="lh-edge" d="M104 96L110 38M122 38L128 96" stroke-width="2.2" stroke-linecap="round"/>
  <path class="i-mine lh-lamp" d="M108 38h16v-10h-16z" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/>
  <path class="i-ink" d="M105 28h22l-11-11z"/>
  <path class="i-wave" d="M80 102Q116 88.5 152 102" stroke-width="2.2" stroke-linecap="round"/>
  <path class="i-wave" d="M20 106q10-5 20 0t20 0 20 0M152 106q10-5 20 0t20 0 20 0" stroke-width="1.8" stroke-linecap="round" opacity=".5"/>
</svg>`;

/** W15: nothing waits and nothing sails. The lighthouse stays small and to one side so the projects beneath it stay in view. */
const calmSea = (): Html =>
  html`<div class="allclear">${LIGHTHOUSE}<div class="allclear-t"><strong>All clear · calm sea</strong><span>Nothing waiting and no agents sailing.</span></div></div>`;

const firstRun = (): Html =>
  html`<div class="firstrun"><strong>Nothing here yet.</strong><p>Start an agent anywhere and it will appear.</p><code>devhq projects add &lt;url|path&gt;</code></div>`;

// ── "N more", Tidy ──────────────────────────────────────────────────────────

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function more(cards: readonly Card[], v: DeckView): Html | null {
  if (cards.length === 0) return null;
  const kinds = (["blocked", "died", "review", "finished"] as const)
    .map((k) => [k, cards.filter((c) => c.kind === k).length] as const)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${n} ${KIND[k].word.toLowerCase()}`);
  return html`<details class="fold more" data-key="fold-more"><summary><b>${cards.length} more waiting</b> <span>· ${kinds.join(", ")}</span></summary><div class="sigs">${cards.map((c) => card(c, v))}</div></details>`;
}

function tidyItem(t: TidyItem, v: DeckView): Html {
  switch (t.kind) {
    case "merged":
      return mergedItem(t, v);
    case "missing-folder":
      return html`<li><p>The folder of <span class="typed">${t.branch}</span> in ${t.project} is gone: <span class="typed">${tilde(t.dir)}</span>. devhq still counts it as a workspace.</p>${markRemoved(t, v)}</li>`;
    case "resumable":
      return html`<li><p>${plural(t.sessions.length, "session")} can be resumed since ${t.machine} restarted.</p><ul class="back">${t.sessions.map(
        (s) => html`<li><p>${s.harness} on ${ticketLink(s.ticket)} · <span class="typed">${s.ticket.slug}</span>${s.move === "start" && " · devhq doesn't know its conversation, so it starts afresh"}</p><div class="go">${
          v.canChange
            ? html`<form method="post" action="${startAction(s.move === "resume" ? "resume" : "again", s.ticket.slug)}${v.query}" data-clear="${s.move === "resume" ? "Resumed" : "Started"}"><button type="submit" class="btn ghost sm">${startName(s.move === "resume" ? "resume" : "again")}</button></form>`
            : html`<a class="btn ghost sm" href="/pair">Pair this device</a>`
        }${launchLine(s.launch)}</div></li>`,
      )}</ul></li>`;
    case "filed":
      return html`<li><p>${plural(t.tickets.length, "ticket")} filed by agents ${t.tickets.length === 1 ? "is" : "are"} in your inbox: ${t.tickets.map(
        (f, i) => html`${i > 0 ? "; " : ""}<span class="typed">${f.slug}</span> ${ticketLink(f)}`,
      )}.</p><a class="btn ghost sm" href="/chart">Open the Chart</a></li>`;
  }
}

/**
 * Mark it removed, Tidy's one move for a workspace whose folder is gone
 * (W16): a post to workspace.cleanup, which records it removed. It destroys
 * nothing, so it acts on one press, and its toast has no Undo (W12).
 */
function markRemoved(t: { project: string; branch: string }, v: DeckView): Html {
  if (!v.canChange) return html`<a class="btn ghost sm" href="/pair">Pair this device</a>`;
  return html`<form method="post" action="/workspaces/cleanup${v.query}" data-clear="Removed"><input type="hidden" name="project" value="${t.project}"><input type="hidden" name="branch" value="${t.branch}"><button type="submit" class="btn ghost sm">Mark it removed</button></form>`;
}

/** A merged line's key, as its form's failure names it, so the refusal is said beneath the line. */
export const mergedKey = (t: { event: number }): string => `merged:${t.event}`;

/**
 * A merged workspace (W16, ruling 8), the fact first. Remove it can't be
 * undone, so it asks twice (N3): the first press arms the button with the
 * server's token for 10 s, solid, saying what the second does, and the
 * line beneath names what else goes. Without the script the server's
 * answer is this page, armed. A press its verb refused leaves the line,
 * the refusal beneath it.
 */
function mergedItem(t: Extract<TidyItem, { kind: "merged" }>, v: DeckView): Html {
  const key = mergedKey(t);
  const refused = v.flash?.kind === "failed" && v.flash.card === key ? v.flash.why : null;
  const armed = v.armed?.event === t.event ? v.armed : null;
  const remove = moveName("workspace.cleanup");
  const control = v.canChange
    ? html`<form method="post" action="/workspaces/merged/${t.event}/remove${v.query}" data-clear="Removed" data-confirm="${REMOVE_ARMED}"${armed && html` data-armed="1" data-armed-ms="${armed.ms}" data-label="${remove}"`}><input type="hidden" name="card" value="${key}"><input type="hidden" name="token" value="${armed?.token ?? ""}"><button type="submit" class="${armed ? "btn sm" : "btn ghost sm"}">${armed ? REMOVE_ARMED : remove}</button></form>`
    : html`<a class="btn ghost sm" href="/pair">Pair this device</a>`;
  return html`<li><p><span class="typed">${t.branch}</span> in ${t.project} is merged. Every commit is on a remote.</p>${
    refused && html`<p class="field-error" role="alert">${refused}</p>`
  }<div class="acts">${control}</div><p class="from" data-also${armed?.also ? "" : raw(" hidden")}>${armed?.also ?? ""}</p></li>`;
}

/**
 * Closed by default, with a count, in no attention colour (W16). Open when
 * a line in it is armed, or was refused: with scripts off, the press's
 * answer is this page, and a closed fold would hide the second press and
 * what else goes, or why it was refused.
 */
function tidy(items: readonly TidyItem[], v: DeckView): Html | null {
  if (items.length === 0) return null;
  const failed = v.flash?.kind === "failed" ? v.flash.card : null;
  const open = items.some((t) => t.kind === "merged" && (t.event === v.armed?.event || mergedKey(t) === failed));
  return html`<details class="fold tidy" data-key="fold-tidy"${open && raw(" open")}><summary><b>Tidy</b> <span>· ${plural(items.length, "thing")} that can wait</span></summary><ul>${items.map((t) => tidyItem(t, v))}</ul></details>`;
}

// ── The region ──────────────────────────────────────────────────────────────

/** Nothing at all: no card, no route, no agent, and nothing shipped or logged in range. */
export const isFirstRun = (v: DeckView): boolean =>
  v.data.counts.waiting === 0 && v.data.sea.length === 0 && v.data.shippedToday === 0 && v.data.logbook.groups.length === 0;

/**
 * The top of the Deck's water, in one of three states: the cards that need
 * him; nothing, when agents sail and the sea's live strip leads; or, with
 * neither, the calm sea's lighthouse. Tidy sits above them all, a quiet
 * fold under the rail.
 */
export function waitingRegion(v: DeckView): Html {
  const d = v.data;
  const body = isFirstRun(v)
    ? firstRun()
    : d.shown.length > 0
      ? html`<div class="sigs">${d.shown.map((c) => card(c, v))}</div>`
      : seaTiers(d.sea).live.length === 0
        ? calmSea()
        : null;
  return html`<section class="waiting" id="waiting" data-region="deck.waiting"${signalAttrs(signalsOf(d))} aria-labelledby="h-wait">
  <h2 id="h-wait" class="sr" tabindex="-1">Waiting on you</h2>
  ${tidy(d.tidy, v)}
  ${body}
  ${more(d.more, v)}
</section>`;
}
