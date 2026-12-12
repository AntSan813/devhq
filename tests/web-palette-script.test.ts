/**
 * The keys and the palette (src/web/assets/palette.js) in the fake browser
 * of tests/fake-dom.ts, on markup the server draws: the shell's hint and
 * dialogs, the Deck's cards and boats, the Chart's rows, Peek's pane. §6's
 * keys; I1 (no letter in a field); ruling 11 (nothing while Peek's terminal
 * holds the keyboard); I3; the palette's results swapped in as HTML, chosen
 * with the arrows and said politely; focus into a dialog and back (A5).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { RUN_LABEL } from "../src/core/agents/terminal";
import { chart } from "../src/core/chart";
import type { Facts } from "../src/core/facts";
import { logbook } from "../src/core/logbook";
import { deck } from "../src/core/needs";
import { sessionsOf } from "../src/core/sessions";
import { chartAddress, chartSpecOf, rowsRegion } from "../src/web/chart";
import { DECK_REGIONS } from "../src/web/deck";
import { KEY_DIALOGS, PALETTE_HINT } from "../src/web/keys";
import { mapKey } from "../src/web/marks";
import { rangeQuery, type DeckView, type Frame } from "../src/web/view";
import { chat, claudeTerminal, facts, listed, minutesAgo, run, ticket } from "./deck-fixtures";
import { loadPage, settle, type FakeElement, type Page } from "./fake-dom";

const SHELL = `<header class="top"><a class="logo" href="/">devhq</a><h1>Deck</h1>${PALETTE_HINT.text}<a class="util" href="/settings/config">Settings</a></header><main id="main" tabindex="-1">MAIN</main><div class="toast" id="toast" role="status">TOAST</div><div class="sr" id="announce" aria-live="polite"></div>${KEY_DIALOGS.text}`;
const shell = (main: string, toast = "") => SHELL.replace("MAIN", main).replace("TOAST", toast);
const html = (body: string) => new Response(body, { status: 200, headers: { "content-type": "text/html" } });

/** A key pressed with the focus on `at` (the body unless it says), heard as the browser's keydown. */
function key(page: Page, k: string, o: { at?: FakeElement; ctrl?: boolean; meta?: boolean; shift?: boolean } = {}) {
  return page.doc.dispatch("keydown", o.at ?? page.doc.activeElement ?? page.doc.body, { key: k, ctrlKey: !!o.ctrl, metaKey: !!o.meta, shiftKey: !!o.shift } as never);
}

const PC = { navigator: { platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64)" } };
const MAC = { navigator: { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh)" } };

function load(main: string, o: { toast?: string; window?: Record<string, unknown>; pathname?: string; hash?: string } = {}): Page {
  return loadPage(shell(main, o.toast), { gen: null, scripts: ["devhq.js", "palette.js"], window: { ...PC, ...o.window }, pathname: o.pathname, hash: o.hash });
}

const palette = (p: Page) => p.doc.getElementById("palette")!;
const field = (p: Page) => p.doc.getElementById("pal-q")!;
const announced = (p: Page) => {
  p.advance(50);
  return p.doc.getElementById("announce")!.textContent;
};

// ── The Deck and the Chart, as the server draws them ────────────────────────

/** A live claude run on ticket `id`, blocked on him, in terminal t<id>. */
function blocked(id: number, session: string | null = null) {
  return {
    run: run({ id, ticket_id: id, terminal_id: `t${id}`, folder: `/ws/app/${id}`, launch_id: `L${id}`, harness_session_id: session }),
    terminal: listed(claudeTerminal({ id: `t${id}`, cwd: `/ws/app/${id}`, status: "blocked", blockedKind: "question", message: "answer: Swap or replace? (Swap · Replace)", statusAt: minutesAgo(3 + id), labels: { [RUN_LABEL]: `L${id}` } })),
    ticket: ticket({ id, title: `Ticket ${id}`, status: "in_progress" }),
  };
}

/** Two Blocked cards: the first agent's chat has a Remote Control link, the second's is in Herdr. */
function deckFacts(): Facts {
  const a = blocked(1, "s-one");
  const b = blocked(2);
  return facts({
    runs: [a.run, b.run],
    terminals: [a.terminal, b.terminal],
    tickets: [a.ticket, b.ticket],
    chats: [chat({ sessionId: "s-one", folder: "/ws/app/1", chatUrl: "https://claude.ai/code/session_one" })],
  });
}

function deckView(f: Facts): DeckView {
  return { data: { at: f.now, home: f.home, ...deck(f), logbook: logbook(f, "since-yesterday") }, range: "since-yesterday", query: rangeQuery("since-yesterday"), canChange: true, machine: "devbox", service: { running: true }, flash: null, armed: null, gen: 3 };
}

const deckMain = () => {
  const v = deckView(deckFacts());
  return `${DECK_REGIONS["deck.waiting"](v).text}${DECK_REGIONS["deck.sea"](v).text}${mapKey().text}`;
};

const FRAME: Frame = { service: { running: true }, canChange: true, machine: "devbox", waiting: 0 };

/** The Chart: two tickets with no agent (one he can start), one with an agent on it. */
function chartMain(query = ""): string {
  const a = blocked(3);
  const f = facts({
    runs: [a.run],
    terminals: [a.terminal],
    tickets: [ticket({ id: 1, title: "One", status: "inbox" }), ticket({ id: 2, title: "Two", status: "done" }), a.ticket],
  });
  const spec = chartSpecOf(new URLSearchParams(query)).spec;
  return rowsRegion({ chart: chart(f, sessionsOf(f), { prs: [], deps: [] }, { spec, views: [], projects: ["app"] }), frame: FRAME, now: f.now, gen: 1, savedId: null, from: null, here: chartAddress(spec), bad: null, gone: false, flash: null, refused: null }).text;
}

const PEEK_HELD = `<section class="screen" data-region="run.t1.screen" data-hold data-held data-typing><div class="bar"><button type="button" data-type-here>Type here</button></div><textarea aria-label="Terminal t1"></textarea></section>`;

// ── The hint, and the scripts-off page ──────────────────────────────────────

describe("the hint (TopBar, F2, I2, I3)", () => {
  test("drawn hidden for a page with no script; the script shows it", () => {
    expect(PALETTE_HINT.text).toContain("data-palette-open hidden");
    const page = load("");
    expect(page.doc.querySelector("[data-palette-open]")!.hidden).toBe(false);
  });

  test("I3: off a Mac its key is Ctrl K; on one, ⌘ K, and ⌘ K opens the palette where Ctrl K doesn't", () => {
    const pc = load("");
    expect(pc.doc.querySelector("[data-palette-open] kbd[data-mod]")!.textContent).toBe("Ctrl");
    const mac = load("", { window: MAC });
    expect(mac.doc.querySelector("[data-palette-open] kbd[data-mod]")!.textContent).toBe("⌘");
    expect(mac.doc.querySelector("#keylist kbd[data-mod]")!.textContent).toBe("⌘");
    expect(mac.doc.querySelector("[data-palette-open]")!.getAttribute("aria-keyshortcuts")).toBe("Meta+K /");
    key(mac, "k", { ctrl: true });
    expect(palette(mac).popoverOpen).toBe(false);
    key(mac, "k", { meta: true });
    expect(palette(mac).popoverOpen).toBe(true);
  });

  test("pressing the hint opens the palette, the focus in its field (A5)", () => {
    const page = load("");
    const hint = page.doc.querySelector("[data-palette-open]")!;
    hint.focus();
    hint.click();
    expect(palette(page).popoverOpen).toBe(true);
    expect(page.doc.activeElement).toBe(field(page));
  });
});

// ── The palette ─────────────────────────────────────────────────────────────

const RESULTS = `<div class="pal-results" id="pal-results" data-count="3" data-said="3 results."><div role="listbox" id="pal-list" aria-label="Results"><a role="option" id="pal-o-0" class="pal-o" href="/chart" aria-selected="false"><span class="pal-l">Chart</span></a><a role="option" id="pal-o-1" class="pal-o" href="/chart#nt-title" aria-selected="false"><span class="pal-l">Make a ticket</span></a><button role="option" id="pal-o-2" class="pal-o" type="button" data-keys aria-selected="false"><span class="pal-l">Keys</span></button></div></div>`;

describe("the palette (§6, the Palette component)", () => {
  test("Ctrl K and / open it: the focus in its field, and it asks the server for the empty query's results", () => {
    const page = load("");
    const before = page.doc.body;
    key(page, "k", { ctrl: true });
    expect(palette(page).popoverOpen).toBe(true);
    expect(page.doc.activeElement).toBe(field(page));
    expect(page.fetches.map((f) => f.url)).toEqual(["/palette?q="]);
    // Ctrl K again closes it.
    expect(key(page, "k", { ctrl: true, at: field(page) }).defaultPrevented).toBe(true);
    expect(palette(page).popoverOpen).toBe(false);
    const slash = load("");
    expect(key(slash, "/").defaultPrevented).toBe(true);
    expect(palette(slash).popoverOpen).toBe(true);
    expect(before).toBeTruthy();
  });

  test("its results are the server's HTML, swapped in; the first is chosen, the count said politely, and the field says it controls a list", async () => {
    const page = load("");
    key(page, "/");
    page.fetches[0].answer(html(RESULTS));
    await settle();
    expect(page.doc.querySelectorAll('#pal-results [role="option"]')).toHaveLength(3);
    expect(field(page).getAttribute("aria-expanded")).toBe("true");
    expect(field(page).getAttribute("aria-activedescendant")).toBe("pal-o-0");
    expect(page.doc.getElementById("pal-o-0")!.getAttribute("aria-selected")).toBe("true");
    expect(page.doc.getElementById("pal-said")!.textContent).toBe("3 results.");
  });

  test("as he types it asks once he pauses, and an older answer arriving after a newer one is dropped", async () => {
    const page = load("");
    key(page, "/");
    field(page).value = "cha";
    page.doc.dispatch("input", field(page));
    field(page).value = "chart";
    page.doc.dispatch("input", field(page));
    page.advance(119);
    expect(page.fetches.map((f) => f.url)).toEqual(["/palette?q="]);
    page.advance(1);
    expect(page.fetches.map((f) => f.url)).toEqual(["/palette?q=", "/palette?q=chart"]);
    page.fetches[1].answer(html(RESULTS));
    await settle();
    page.fetches[0].answer(html(`<div class="pal-results" id="pal-results" data-count="0" data-said="Nothing matches."></div>`));
    await settle();
    expect(page.doc.querySelectorAll('#pal-results [role="option"]')).toHaveLength(3);
  });

  test("the arrows choose, Enter takes the chosen: a link is the browser's to follow", async () => {
    const page = load("", { pathname: "/fleet" });
    key(page, "/");
    page.fetches[0].answer(html(RESULTS));
    await settle();
    expect(key(page, "ArrowDown", { at: field(page) }).defaultPrevented).toBe(true);
    expect(field(page).getAttribute("aria-activedescendant")).toBe("pal-o-1");
    key(page, "ArrowUp", { at: field(page) });
    key(page, "ArrowUp", { at: field(page) });
    expect(field(page).getAttribute("aria-activedescendant")).toBe("pal-o-0");
    key(page, "End", { at: field(page) });
    expect(field(page).getAttribute("aria-activedescendant")).toBe("pal-o-2");
    key(page, "Home", { at: field(page) });
    key(page, "Enter", { at: field(page) });
    expect(page.doc.getElementById("pal-o-0")!.clicks).toBe(1);
  });

  test("a result whose form is on this page opens it here, keeping his view: the fold opened, its field focused", async () => {
    const page = load(chartMain(), { pathname: "/chart" });
    key(page, "/");
    page.fetches[0].answer(html(RESULTS));
    await settle();
    key(page, "ArrowDown", { at: field(page) });
    key(page, "Enter", { at: field(page) });
    expect(page.doc.getElementById("pal-o-1")!.clicks).toBe(0);
    expect(palette(page).popoverOpen).toBe(false);
    expect(page.doc.querySelector("details.newt")!.hasAttribute("open")).toBe(true);
    expect(page.doc.activeElement).toBe(page.doc.getElementById("nt-title"));
  });

  test("a result whose form is on this page at another address of it (Save view's, the built default's) opens it here, keeping his filters (the r9a review's 2)", async () => {
    const page = load(chartMain(), { pathname: "/chart" });
    key(page, "/");
    page.fetches[0].answer(html(RESULTS.replace('href="/chart#nt-title"', 'href="/chart?group=project#nt-title"')));
    await settle();
    key(page, "ArrowDown", { at: field(page) });
    key(page, "Enter", { at: field(page) });
    expect(page.doc.getElementById("pal-o-1")!.clicks).toBe(0);
    expect(page.doc.activeElement).toBe(page.doc.getElementById("nt-title"));
    // On another page, the same result is the browser's: its address, which draws the form.
    const other = load(chartMain(), { pathname: "/chart/view/1" });
    key(other, "/");
    other.fetches[0].answer(html(RESULTS.replace('href="/chart#nt-title"', 'href="/chart?group=project#nt-title"')));
    await settle();
    key(other, "ArrowDown", { at: field(other) });
    key(other, "Enter", { at: field(other) });
    expect(other.doc.getElementById("pal-o-1")!.clicks).toBe(1);
  });

  test("the keys' result closes the palette and opens the key list; closed, the focus goes back to where the palette was opened from", async () => {
    const page = load(deckMain());
    const link = page.doc.querySelector("article.sig h3 a")!;
    link.focus();
    key(page, "/", { at: link });
    page.fetches[0].answer(html(RESULTS));
    await settle();
    key(page, "End", { at: field(page) });
    key(page, "Enter", { at: field(page) });
    expect(palette(page).popoverOpen).toBe(false);
    const list = page.doc.getElementById("keylist")!;
    expect(list.popoverOpen).toBe(true);
    palette(page).fire("toggle", { newState: "closed" });
    expect(page.doc.activeElement).toBe(list.querySelector("[autofocus]"));
    list.hidePopover();
    list.fire("toggle", { newState: "closed" });
    expect(page.doc.activeElement).toBe(link);
  });

  test("a result clicked goes the way Enter does: one whose form is on this page opens it here", async () => {
    const page = load(chartMain(), { pathname: "/chart" });
    key(page, "/");
    page.fetches[0].answer(html(RESULTS));
    await settle();
    const e = page.doc.dispatch("click", page.doc.getElementById("pal-o-1")!);
    expect(e.defaultPrevented).toBe(true);
    expect(palette(page).popoverOpen).toBe(false);
    expect(page.doc.activeElement).toBe(page.doc.getElementById("nt-title"));
    // A link to another page is the browser's.
    expect(page.doc.dispatch("click", page.doc.getElementById("pal-o-0")!).defaultPrevented).toBe(false);
  });

  test("A5: closing it puts the focus back where it was when it opened", () => {
    const page = load(deckMain());
    const link = page.doc.querySelector("article.sig h3 a")!;
    link.focus();
    key(page, "k", { ctrl: true, at: link });
    expect(page.doc.activeElement).toBe(field(page));
    palette(page).hidePopover();
    palette(page).fire("toggle", { newState: "closed" });
    expect(page.doc.activeElement).toBe(link);
  });

  test("a search that fails says so in the polite region", async () => {
    const page = load("");
    key(page, "/");
    page.fetches[0].fail(new Error("offline"));
    await settle();
    expect(page.doc.getElementById("pal-said")!.textContent).toBe("The search didn't answer. Reload the page and try again.");
  });
});

// ── The keys ────────────────────────────────────────────────────────────────

describe("§6's keys on the Deck", () => {
  /** The Deck's card for ticket `slug`. */
  const cardOf = (p: Page, slug: string) => p.doc.querySelector(`[data-region="deck.waiting"] h3 a[href="/t/${slug}"]`)!.closest("article.sig")!;

  test("j and k move between the cards, each focused in its turn; Enter does its move", () => {
    const page = load(deckMain());
    const cards = page.doc.querySelectorAll('[data-region="deck.waiting"] article.sig');
    expect(cards).toHaveLength(2);
    // The longer a Blocked card has waited, the higher it is: acme-2's, whose chat is in Herdr, then acme-1's.
    expect(cards).toEqual([cardOf(page, "acme-2"), cardOf(page, "acme-1")]);
    expect(key(page, "j").defaultPrevented).toBe(true);
    expect(page.doc.activeElement).toBe(cards[0]);
    expect(cards[0].getAttribute("tabindex")).toBe("-1");
    key(page, "j");
    expect(page.doc.activeElement).toBe(cards[1]);
    key(page, "j");
    expect(page.doc.activeElement).toBe(cards[1]);
    key(page, "Enter");
    expect([cards[1].querySelector(".acts .btn")!.textContent, cards[1].querySelector(".acts .btn")!.clicks]).toEqual(["Open the chat", 1]);
    key(page, "k");
    expect(page.doc.activeElement).toBe(cards[0]);
    key(page, "Enter");
    // Its move is Open its terminal, which lands on Peek's reading: the key takes no keyboard (T3).
    const move = cards[0].querySelector(".acts .btn")!;
    expect([move.textContent, move.getAttribute("href"), move.clicks]).toEqual(["Open its terminal", "/run/acme-2#screen", 1]);
  });

  test("Enter on a control inside a card is the browser's own", () => {
    const page = load(deckMain());
    const link = page.doc.querySelector("article.sig h3 a")!;
    link.focus();
    expect(key(page, "Enter", { at: link }).defaultPrevented).toBe(false);
    expect(page.doc.querySelector("article.sig .acts .btn")!.clicks).toBe(0);
  });

  test("o opens a card's chat; one whose chat has no link says so", () => {
    const page = load(deckMain());
    const [withLink, inHerdr] = [cardOf(page, "acme-1"), cardOf(page, "acme-2")];
    withLink.querySelector("h3 a")!.focus();
    key(page, "o");
    expect(withLink.querySelector(".acts .btn")!.clicks).toBe(1);
    inHerdr.querySelector("h3 a")!.focus();
    key(page, "o");
    expect(announced(page)).toBe("No chat to open here.");
    page.doc.body.focus();
    key(page, "o");
    expect(announced(page)).toBe("Move to a card or a row first, with j and k.");
  });

  test("o on a boat opens its card's chat", () => {
    const page = load(deckMain());
    const boat = page.doc.querySelector('button.mk[popovertarget="bc-run-1"]')!;
    boat.focus();
    key(page, "o");
    expect(page.doc.getElementById("bc-run-1")!.querySelector('a[href="https://claude.ai/code/session_one"]')!.clicks).toBe(1);
  });

  test("m opens the map key; with a dialog open, the page's keys wait", () => {
    const page = load(deckMain());
    key(page, "m");
    const opener = page.doc.querySelector('[popovertarget="mapkey"]')!;
    expect(opener.clicks).toBe(1);
    page.doc.getElementById("mapkey")!.showPopover();
    key(page, "j");
    expect(page.doc.activeElement).toBe(page.doc.body);
  });

  test("u presses the toast's Undo while it shows; none, it says so", () => {
    const page = load(deckMain(), { toast: `<span>Marked seen.</span><form method="post" action="/seen/5/undo" data-undo><button type="submit">Undo</button></form>` });
    key(page, "u");
    expect(page.doc.querySelector("#toast button")!.clicks).toBe(1);
    const none = load(deckMain());
    key(none, "u");
    expect(announced(none)).toBe("Nothing to undo.");
  });
});

describe("§6's keys on the Chart", () => {
  const row = (p: Page, slug: string) => p.doc.querySelector(`[data-slug="${slug}"]`)!;

  test("j and k move between rows; Enter opens the row's ticket", () => {
    const page = load(chartMain());
    key(page, "j");
    const first = page.doc.activeElement!;
    expect(first.matches(".trow")).toBe(true);
    key(page, "Enter");
    expect(first.querySelector("a.open")!.clicks).toBe(1);
  });

  test("n opens + Ticket, its title focused", () => {
    const page = load(chartMain());
    expect(key(page, "n").defaultPrevented).toBe(true);
    expect(page.doc.querySelector("details.newt")!.hasAttribute("open")).toBe(true);
    expect(page.doc.activeElement).toBe(page.doc.getElementById("nt-title"));
  });

  test("e opens the row's Edit, its title focused; s presses its Start", () => {
    const page = load(chartMain());
    row(page, "acme-1").querySelector("a.open")!.focus();
    key(page, "e");
    const fold = row(page, "acme-1").querySelector("details.ed")!;
    expect(fold.hasAttribute("open")).toBe(true);
    expect(page.doc.activeElement).toBe(fold.querySelector('input[name="value"]'));
    row(page, "acme-1").querySelector("a.open")!.focus();
    key(page, "s");
    expect(row(page, "acme-1").querySelector('form[action="/start/acme-1"] button')!.clicks).toBe(1);
  });

  test("s on a row with no Start says so; e with no row chosen says how to choose one", () => {
    const page = load(chartMain());
    row(page, "acme-3").querySelector("a.open")!.focus();
    key(page, "s");
    expect(announced(page)).toBe("There's no Start on this row.");
    page.doc.body.focus();
    key(page, "e");
    expect(announced(page)).toBe("Move to a row first, with j and k.");
  });

  test("o on a row with an agent opens its chat through agent.open's page, in a new tab", () => {
    const opened: string[] = [];
    const page = load(chartMain(), { window: { open: (url: string, target: string) => void opened.push(`${url} ${target}`) } });
    row(page, "acme-3").querySelector("a.open")!.focus();
    key(page, "o");
    expect(opened).toEqual(["/open/acme-3 _blank"]);
    row(page, "acme-1").querySelector("a.open")!.focus();
    key(page, "o");
    expect(opened).toHaveLength(1);
    expect(announced(page)).toBe("No chat to open here.");
  });
});

describe("keys anywhere", () => {
  test("g then d, c or f goes to the Deck, the Chart, Fleet; g's wait lapses", () => {
    const page = load("");
    key(page, "g");
    key(page, "c");
    expect(page.assigned).toEqual(["/chart"]);
    key(page, "g");
    page.advance(1600);
    key(page, "f");
    expect(page.assigned).toEqual(["/chart"]);
  });

  test("? opens the key list, its Close focused, and the focus goes back when it closes (A5)", () => {
    const page = load(deckMain());
    const link = page.doc.querySelector("article.sig h3 a")!;
    link.focus();
    key(page, "?", { shift: true, at: link });
    const list = page.doc.getElementById("keylist")!;
    expect(list.popoverOpen).toBe(true);
    expect(page.doc.activeElement).toBe(list.querySelector("[autofocus]"));
    list.hidePopover();
    list.fire("toggle", { newState: "closed" });
    expect(page.doc.activeElement).toBe(link);
  });

  test("Esc in a row's field returns the focus to its row, so j carries on from there (A5, S19); in a field in no row it leaves the field", () => {
    const page = load(chartMain());
    const title = page.doc.querySelector('details.ed input[name="value"]')!;
    const rowOfTitle = title.closest(".trow")!;
    title.focus();
    key(page, "Escape", { at: title });
    expect(page.doc.activeElement).toBe(rowOfTitle);
    // j carries on from its row: the next row, where from the page it would be the first, this one.
    key(page, "j");
    expect(page.doc.activeElement).not.toBe(rowOfTitle);
    expect(page.doc.activeElement!.matches(".trow")).toBe(true);
    const status = page.doc.querySelector("form.st select")!;
    status.focus();
    key(page, "Escape", { at: status });
    expect(page.doc.activeElement).toBe(status.closest(".trow"));
    const nt = page.doc.getElementById("nt-title")!;
    nt.focus();
    key(page, "Escape", { at: nt });
    expect(page.doc.activeElement).toBe(page.doc.body);
  });
});

describe("I1: no single letter acts while a field has focus", () => {
  test("j, k, n, e, s, g, /, ?, m, u, o in a field do nothing; Ctrl K still opens the palette", () => {
    const page = load(chartMain());
    const title = page.doc.getElementById("nt-title")!;
    title.focus();
    for (const k of ["j", "k", "n", "e", "s", "g", "c", "/", "?", "m", "u", "o"]) expect([k, key(page, k, { at: title }).defaultPrevented]).toEqual([k, false]);
    expect(page.doc.activeElement).toBe(title);
    expect(page.assigned).toEqual([]);
    expect(palette(page).popoverOpen).toBe(false);
    key(page, "k", { ctrl: true, at: title });
    expect(palette(page).popoverOpen).toBe(true);
  });

  test("a select is a field too: its arrows and letters are its own", () => {
    const page = load(chartMain());
    const select = page.doc.querySelector("form.st select")!;
    select.focus();
    expect(key(page, "j", { at: select }).defaultPrevented).toBe(false);
    expect(page.doc.activeElement).toBe(select);
  });
});

describe("ruling 11, T4: while Peek's terminal holds the keyboard, every key is the agent's", () => {
  test("no key acts, Ctrl K included, and none is taken from the terminal; the palette doesn't open from its hint either", () => {
    const page = load(PEEK_HELD + chartMain());
    const term = page.doc.querySelector("textarea")!;
    term.focus();
    for (const [k, o] of [["k", { ctrl: true }], ["/", {}], ["?", {}], ["j", {}], ["Escape", {}], ["Enter", {}]] as const) {
      expect([k, key(page, k, { ...o, at: term }).defaultPrevented]).toEqual([k, false]);
    }
    // Even with the focus out of the terminal (a click elsewhere), the keys stay off until he lets go.
    page.doc.body.focus();
    for (const k of ["j", "/", "?", "g"]) expect([k, key(page, k).defaultPrevented]).toEqual([k, false]);
    expect(palette(page).popoverOpen).toBe(false);
    page.doc.querySelector("[data-palette-open]")!.click();
    expect(palette(page).popoverOpen).toBe(false);
    expect(page.fetches).toEqual([]);
    expect(page.doc.querySelector("[data-type-here]")!.clicks).toBe(0);
  });

  test("let go, the keys come back", () => {
    const page = load(PEEK_HELD + chartMain());
    page.doc.querySelector("[data-typing]")!.removeAttribute("data-typing");
    key(page, "/");
    expect(palette(page).popoverOpen).toBe(true);
  });
});

describe("a region's hold is no terminal's (the S4-H review's 1): the keys stand down only for Peek's terminal", () => {
  test("the Chart's rows held (a pointer over them, an unsaved edit): /, Ctrl K, j, the hint and Esc in a field all still work", () => {
    const page = load(chartMain());
    page.doc.querySelector(".chart-rows")!.setAttribute("data-held", "");
    expect(key(page, "j").defaultPrevented).toBe(true);
    expect(page.doc.activeElement!.matches(".trow")).toBe(true);
    key(page, "/");
    expect(palette(page).popoverOpen).toBe(true);
    key(page, "k", { ctrl: true, at: field(page) });
    expect(palette(page).popoverOpen).toBe(false);
    page.doc.querySelector("[data-palette-open]")!.click();
    expect(palette(page).popoverOpen).toBe(true);
    palette(page).hidePopover();
    const title = page.doc.getElementById("nt-title")!;
    title.focus();
    key(page, "Escape", { at: title });
    expect(page.doc.activeElement).not.toBe(title);
  });

  test("a Ticket page region held with his text in it: Ctrl K, ? and Esc still work", () => {
    const page = load(`<section class="sec" data-region="ticket.acme-1.fields" data-held><form><input type="text" name="value" id="tf-title"></form></section>`, { pathname: "/t/acme-1" });
    const input = page.doc.getElementById("tf-title")!;
    input.focus();
    key(page, "Escape", { at: input });
    expect(page.doc.activeElement).not.toBe(input);
    key(page, "?");
    expect(page.doc.getElementById("keylist")!.popoverOpen).toBe(true);
    page.doc.getElementById("keylist")!.hidePopover();
    expect(key(page, "k", { ctrl: true }).defaultPrevented).toBe(true);
    expect(palette(page).popoverOpen).toBe(true);
  });

  test("the hint hides itself only while Peek's terminal holds the keyboard", () => {
    const css = readFileSync(join(import.meta.dir, "..", "src", "web", "assets", "devhq.css"), "utf8");
    expect(css).toContain("body:has([data-typing]) .find{display:none}");
    expect(css).not.toContain("body:has([data-held]) .find");
  });
});

describe("the rest of the S4-H review", () => {
  test("3: o with nothing chosen never opens a closed boat card's chat: on the Deck it says to choose", () => {
    const sailing = run({ id: 4, ticket_id: 4, terminal_id: "t4", folder: "/ws/app/4", launch_id: "L4", harness_session_id: "s-four" });
    const f = facts({
      runs: [sailing],
      terminals: [listed(claudeTerminal({ id: "t4", cwd: "/ws/app/4", status: "working", statusAt: minutesAgo(2), labels: { [RUN_LABEL]: "L4" } }))],
      tickets: [ticket({ id: 4, title: "Ticket 4", status: "in_progress" })],
      chats: [chat({ sessionId: "s-four", folder: "/ws/app/4", chatUrl: "https://claude.ai/code/session_four" })],
    });
    const v = deckView(f);
    const page = load(`${DECK_REGIONS["deck.waiting"](v).text}${DECK_REGIONS["deck.sea"](v).text}`);
    const hidden = page.doc.querySelector('.boatcard a[href="https://claude.ai/code/session_four"]');
    expect(hidden).not.toBeNull();
    key(page, "o");
    expect(hidden!.clicks).toBe(0);
    expect(announced(page)).toBe("No chat to open here.");
  });

  test("3: on a page about one session (Peek) its one shown chat still opens with o", () => {
    const page = load(`<section class="sec"><a class="btn" href="https://claude.ai/code/session_one" target="_blank">Open the chat</a></section>`, { pathname: "/run/1" });
    key(page, "o");
    expect(page.doc.querySelector("a.btn")!.clicks).toBe(1);
  });

  test("P1-10: on Fleet, a berth's quiet \"open the chat\", in lower case mid-line, is the same move, and o opens it", () => {
    const page = load(
      `<section class="pier"><ul class="berths"><li class="berth"><div class="berth-b"><p class="b-who">claude · sailing · <a class="lnk" href="https://claude.ai/code/session_one" target="_blank" rel="noopener noreferrer">open the chat</a></p></div></li></ul></section>`,
      { pathname: "/fleet" },
    );
    key(page, "o");
    expect(page.doc.querySelector("a.lnk")!.clicks).toBe(1);
  });

  test("4: a focusable child of an editable host is a field; contenteditable=false is none", () => {
    const page = load(`<div contenteditable="true"><span tabindex="0" id="ed-child">edit</span></div><div contenteditable="false" tabindex="0" id="not-ed">read</div>${chartMain()}`);
    const child = page.doc.getElementById("ed-child")!;
    child.focus();
    expect(key(page, "j", { at: child }).defaultPrevented).toBe(false);
    expect(key(page, "/", { at: child }).defaultPrevented).toBe(false);
    expect(page.doc.activeElement).toBe(child);
    const plain = page.doc.getElementById("not-ed")!;
    plain.focus();
    expect(key(page, "j", { at: plain }).defaultPrevented).toBe(true);
  });

  test("5: a malformed % in the address leaves every key bound", () => {
    const page = load(chartMain(), { pathname: "/chart", hash: "#%" });
    key(page, "/");
    expect(palette(page).popoverOpen).toBe(true);
  });

  test("5: a result naming a section on this page (Every workspace, /fleet#piers) closes the palette and takes the focus there", async () => {
    const page = load(`<section class="piers" id="piers" aria-labelledby="h-piers"><h2 id="h-piers">Piers</h2></section>`, { pathname: "/fleet" });
    key(page, "/");
    page.fetches[0].answer(html(`<div class="pal-results" id="pal-results" data-count="1" data-said="1 result."><div role="listbox" id="pal-list" aria-label="Results"><a role="option" id="pal-o-0" class="pal-o" href="/fleet#piers" aria-selected="false"><span class="pal-l">Every workspace</span></a></div></div>`));
    await settle();
    key(page, "Enter", { at: field(page) });
    expect(palette(page).popoverOpen).toBe(false);
    expect(page.doc.activeElement).toBe(page.doc.getElementById("piers"));
    expect(page.doc.getElementById("piers")!.getAttribute("tabindex")).toBe("-1");
  });
});

describe("arriving where the palette led", () => {
  test("an address naming a field opens its fold and focuses it", () => {
    const page = load(chartMain(), { pathname: "/chart", hash: "#nt-title" });
    expect(page.doc.querySelector("details.newt")!.hasAttribute("open")).toBe(true);
    expect(page.doc.activeElement).toBe(page.doc.getElementById("nt-title"));
  });

  test("a button the server armed (Stop's first press) has the focus, so the second press is his Enter; nothing presses it", () => {
    const armed = `<form method="post" action="/stop/acme-1" data-confirm="Press again to stop" data-armed="1" data-armed-ms="9000" data-label="Stop the agent"><input type="hidden" name="run" value="7"><input type="hidden" name="token" value="7.1.x"><button type="submit" class="btn sm">Press again to stop</button></form>`;
    const page = load(armed);
    const b = page.doc.querySelector('form[data-armed="1"] button')!;
    expect(page.doc.activeElement).toBe(b);
    expect(b.clicks).toBe(0);
  });
});
