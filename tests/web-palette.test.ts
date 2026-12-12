/**
 * The palette's results (src/web/palette.ts) and the keys' markup (src/web/
 * keys.ts, the hint in shell.ts): what it finds (pages, tickets by slug
 * and title, projects, views, and the verb table's rows, a verb added later
 * with no palette code), what it never does (run a verb, guess arguments,
 * press Stop's second press, type into a session: N1, N3), and #23's walk
 * over every action it can offer, made for real against a spy terminal.
 * A temp ledger; nothing reaches hc.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "path";
import { RUN_LABEL, type Terminal, type TerminalFacts, type TerminalRef } from "../src/core/agents/terminal";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { createRun, getRun } from "../src/core/ledger/runs";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { registerProject } from "../src/core/registry";
import { createTicket } from "../src/core/tickets";
import { NO_ACTIONS, type TranscriptStore } from "../src/core/transcripts/cache";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { VERBS, type Verb } from "../src/core/verbs";
import { handleRequest } from "../src/server/app";
import type { GuardContext, ServedHosts } from "../src/server/guard";
import { webContext, type WebContext } from "../src/web/context";
import { escapeHtml, html } from "../src/web/html";
import { KEY_DIALOGS, KEY_LIST } from "../src/web/keys";
import { deskCommand, firstSentence, paletteEntries, readPalette, resultsFor, resultsFragment, verbLabel, type Act, type PaletteData, type PaletteTicket } from "../src/web/palette";
import { MOVE_NAMES, unnamedWebVerbs } from "../src/web/moves";
import { appendEvent } from "../src/core/ledger/events";
import { addDependency } from "../src/core/dependencies";
import { regionsNow } from "../src/web/routes";
import { page } from "../src/web/shell";
import { chat, claudeTerminal } from "./deck-fixtures";
import { findDevice } from "../src/core/devices";
import { cleanupTmpDirs, tmpDir } from "./helpers";

// ── A palette's data, by hand ───────────────────────────────────────────────

const ticket = (over: Partial<PaletteTicket> & { slug: string; title: string }): PaletteTicket => ({ status: "in_progress", project: "app", live: null, start: null, waitsOn: [], holdsUp: [], ...over });

function data(over: Partial<PaletteData> = {}): PaletteData {
  return {
    verbs: VERBS,
    tickets: [
      ticket({ slug: "acme-137", title: "Leftovers into tomorrow's lunch", live: { run: 7, chat: "link" } }),
      // It waits on another ticket: Stop waiting is on its page. No agent has been on it: its page offers Start an agent.
      ticket({ slug: "acme-140", title: "Roast-date badge", status: "refined", waitsOn: ["acme-128"], start: "start" }),
      ticket({ slug: "acme-99", title: "Aging report importer", status: "done" }),
      // A run was on it and is gone: its conversation can be carried on.
      ticket({ slug: "acme-128", title: "Pantry sync", status: "in_progress", start: "resume", holdsUp: ["acme-140"] }),
      // A live session with no chat link, in a terminal devhq can type into.
      ticket({ slug: "acme-131", title: "Drag recipes onto days", status: "blocked", live: { run: 9, chat: "terminal" } }),
    ],
    views: [
      { id: 1, name: "All work" },
      { id: 3, name: "Ready to start" },
    ],
    projects: ["app", "cafe"],
    canChange: true,
    ...over,
  };
}

const goes = (a: Act): string | null => ("go" in a ? a.go : null);
const find = (q: string, d = data()) => resultsFor(d, q).results;
const labels = (q: string, d = data()) => find(q, d).map((e) => `${e.tag}: ${e.label}${e.detail ? ` (${e.detail})` : ""}`);

describe("what the palette finds", () => {
  test("pages: the three, Settings' tabs and each project's memory; the first a page names comes first", () => {
    expect(goes(find("chart")[0].act)).toBe("/chart");
    expect(goes(find("fleet")[0].act)).toBe("/fleet");
    expect(goes(find("deck")[0].act)).toBe("/");
    // A page is found by what it holds, too; a section with a name of its own leads there, saying on which page (I5).
    expect(find("launch")[0]).toMatchObject({ label: "Launch", detail: "on Fleet", act: { go: "/fleet#l-ticket" } });
    expect(goes(find("logbook")[0].act)).toBe("/");
    expect(goes(find("stats")[0].act)).toBe("/settings/stats");
    expect(find("settings doctor").map((e) => goes(e.act))).toContain("/settings/doctor");
    expect(goes(find("cafe memory")[0].act)).toBe("/memory/cafe");
  });

  test("P1-23: of tickets that match as well, the open ones come before the done and the archived", () => {
    const d = data({
      tickets: [
        ticket({ slug: "app-1", title: "Badge roast", status: "done" }),
        ticket({ slug: "app-2", title: "Badge roast", status: "archived" }),
        ticket({ slug: "app-3", title: "Badge roast", status: "inbox" }),
        ticket({ slug: "app-4", title: "Badge roast", status: "blocked" }),
      ],
    });
    expect(find("badge roast", d).filter((e) => e.tag === "Ticket").map((e) => goes(e.act))).toEqual(["/t/app-3", "/t/app-4", "/t/app-1", "/t/app-2"]);
    // A better match still wins, open or not.
    const closer = data({ tickets: [ticket({ slug: "app-5", title: "Badge", status: "done" }), ticket({ slug: "app-6", title: "Roast badge", status: "inbox" })] });
    expect(goes(find("badge", closer).find((e) => e.tag === "Ticket")!.act)).toBe("/t/app-5");
  });

  test("tickets by slug and by title, to their page", () => {
    expect(find("acme-137")[0]).toMatchObject({ tag: "Ticket", label: "Leftovers into tomorrow's lunch", act: { go: "/t/acme-137" } });
    expect(find("137")[0]).toMatchObject({ tag: "Ticket", act: { go: "/t/acme-137" } });
    expect(find("roast badge")[0]).toMatchObject({ tag: "Ticket", act: { go: "/t/acme-140" } });
  });

  test("each of his projects, to its tickets on the Chart; saved views, to their pages", () => {
    expect(find("cafe project")[0]).toMatchObject({ tag: "Project", label: "cafe", detail: "on the Chart", act: { go: "/chart?project=cafe" } });
    expect(find("ready")[0]).toMatchObject({ tag: "View", label: "Ready to start", act: { go: "/chart/view/3" } });
  });

  test("a project matching as well as a ticket comes after it, and after its memory page", () => {
    const d = data({ tickets: [ticket({ slug: "app-1", title: "Cafe" })] });
    expect(labels("cafe", d).slice(0, 3)).toEqual(["Page: cafe's memory", "Ticket: Cafe (app-1 · in progress)", "Project: cafe (on the Chart)"]);
  });

  test("an empty query offers the pages, Settings, the saved views and the keys", () => {
    expect(labels("")).toEqual(["Page: Deck", "Page: Chart", "Page: Fleet", "Page: Settings › Config", "View: All work", "View: Ready to start", "Keys: Keys (Every key, and where it works)"]);
  });

  test("the keys are a result of their own", () => {
    expect(find("keys")[0]).toMatchObject({ tag: "Keys", act: { keys: true } });
  });

  test("a result is one per place it leads: a word matching several verbs on one page shows that page once", () => {
    const hrefs = find("device").map((e) => goes(e.act));
    expect(hrefs.filter((h) => h === "/settings/devices")).toHaveLength(1);
  });

  test("at most twelve results, and three commands", () => {
    const many = data({ tickets: Array.from({ length: 40 }, (_, i) => ticket({ slug: `app-${i}`, title: `Thing ${i}` })) });
    expect(find("thing", many)).toHaveLength(12);
    expect(resultsFor(data(), "workspace").desk.length).toBeLessThanOrEqual(3);
  });
});

describe("verbs, from the table (02 #13), called by their buttons' names (I4)", () => {
  test("each is called by its button's name, from one table, never its summary; its command is still its own", () => {
    const start = VERBS.find((v) => v.name === "agent.start")!;
    expect(verbLabel(start)).toBe("Start an agent");
    expect(deskCommand(start)).toBe("devhq start [<ticket>]");
    expect(firstSentence(VERBS.find((v) => v.name === "workspace.cleanup")!.summary)).toBe("Stop a workspace's services and remove it.");
  });

  test("I4: round 9's table, as the buttons say it", () => {
    expect(MOVE_NAMES).toMatchObject({
      "agent.start": "Start an agent",
      "agent.resume": "Resume",
      "agent.adopt": "Track it",
      "agent.stop": "Stop the agent",
      "agent.peek": "Peek",
      "agent.open": "Open the chat",
      seen: "Mark seen",
      "ticket.done": "Done",
      "ticket.new": "+ Ticket",
      "ticket.status": "Change status",
      "ticket.dep.add": "Make it wait on",
      "view.save": "Save view",
      "review.open": "Read the review",
      "workspace.cleanup": "Remove it",
    });
  });

  test("I4: a verb with a web route and no name in the table fails here, so none is forgotten and none named by accident", () => {
    expect(unnamedWebVerbs(VERBS)).toEqual([]);
    const later: Verb = { name: "ticket.polish", summary: "Polish a ticket's words", args: [], cli: ["ticket", "polish"], http: { method: "POST", path: "/api/tickets/:ticket/polish" }, handler: async () => ({}) };
    expect(unnamedWebVerbs([...VERBS, later])).toEqual(["ticket.polish"]);
    // One the web doesn't do needs no name: it is its command, at a desk.
    expect(unnamedWebVerbs([{ ...later, name: "frob.wiggle", http: null }])).toEqual([]);
  });

  test("the Ticket page, the Deck, Peek and their shared parts take their buttons' words from the table, as the Chart and Fleet do: none writes one itself", () => {
    const { readFileSync } = require("fs") as typeof import("fs");
    // Their moves' buttons; Done, Edit and Peek are words elsewhere too (a stamp, a page's heading), so only as a button's text.
    const named = ["Start an agent", "Resume", "Start it again", "Stop the agent", "Mark seen", "Open the chat", "Open its terminal", "Read the review", "Track it", "Stop waiting", "Make it wait on", "Undo", "Change status"];
    const asText = ["Done", "Edit", "Peek"];
    const written: string[] = [];
    for (const file of ["ticket.ts", "waiting.ts", "deck.ts", "peek.ts", "parts.ts"]) {
      // Its code, without its comments' lines, which may name a button in prose.
      const code = readFileSync(join(import.meta.dir, "..", "src", "web", file), "utf8")
        .split("\n")
        .filter((l) => !/^\s*(\*|\/\*\*|\/\/)/.test(l))
        .join("\n");
      for (const n of [...named, ...asText]) if (code.includes(`>${n}<`) || (named.includes(n) && code.includes(`"${n}"`))) written.push(`${file}: ${n}`);
    }
    expect(written).toEqual([]);
  });

  test("no result is named by a summary: the labels round 8 garbled are gone", () => {
    const { entries } = paletteEntries(data());
    const labels = entries.map((e) => e.label);
    for (const garbled of ["Stop a ticket depending on the on ticket", "The devices paired with devhq pair", "Make a session you started by hand a run on a ticket", "Peek at its screen"]) expect(labels).not.toContain(garbled);
  });

  test("every verb he can use is found by its name: as a result, or as its command at a desk; an agent's own are neither", () => {
    const { entries, desk } = paletteEntries(data());
    for (const v of VERBS) {
      const asResult = entries.some((e) => e.tag === "Do" && e.words.name.includes(v.name));
      const asCommand = desk.some((x) => x.words.name.includes(v.name));
      if (v.name === "ticket.file" || v.name === "ticket.note") expect([v.name, asResult || asCommand]).toEqual([v.name, false]);
      // view.restore is undo's alone: no command, no page.
      else if (v.name === "view.restore") expect([v.name, asResult || asCommand]).toEqual([v.name, false]);
      else expect([v.name, asResult || asCommand]).toEqual([v.name, true]);
    }
  });

  test("a verb added later appears with no palette code: one the web doesn't do as its command, one on a ticket on each ticket named (until it is named, which I4's test asks for)", () => {
    const desk: Verb = { name: "frob.wiggle", summary: "Wiggle the frob, gently: it changes nothing", args: [{ name: "frob", kind: "string", positional: true, required: true, label: "<frob>" }], cli: ["frob", "wiggle"], http: null, handler: async () => ({}) };
    const onTicket: Verb = {
      name: "ticket.polish",
      summary: "Polish a ticket's words",
      args: [{ name: "ticket", kind: "string", positional: true, required: true, label: "<ticket>" }],
      cli: ["ticket", "polish"],
      http: { method: "POST", path: "/api/tickets/:ticket/polish" },
      handler: async () => ({}),
    };
    const d = data({ verbs: [...VERBS, desk, onTicket] });
    expect(resultsFor(d, "wiggle")).toEqual({ results: [], desk: [expect.objectContaining({ command: "devhq frob wiggle <frob>", about: "Wiggle the frob." })] });
    expect(find("polish 140", d)[0]).toMatchObject({ tag: "Do", label: "Polish a ticket's words", detail: "acme-140 · Roast-date badge", act: { go: "/t/acme-140" } });
    // Named alone, it leads nowhere it would only guess at: the ticket's own result leads to its page.
    expect(find("polish", d)).toEqual([]);
  });

  test("a verb that needs arguments leads to its page or form, with what he named and nothing guessed", () => {
    expect(find("new ticket")[0]).toMatchObject({ label: "+ Ticket", detail: "on the Chart", act: { go: "/chart#nt-title" } });
    expect(find("add project")[0].act).toEqual({ go: "/settings/projects#f-source" });
    // Save view's form is on a view not saved: the built default's address, which bare /chart is not (C7, the r9a review's 2).
    expect(find("save view")[0].act).toEqual({ go: "/chart?group=project#sv-name" });
    expect(find("archive 140")[0]).toMatchObject({ detail: "acme-140 · Roast-date badge", act: { go: "/t/acme-140" } });
  });

  test("a verb on a ticket leads to the ticket's own page only when he names both: the ticket's result goes there already", () => {
    expect(find("140").map((e) => goes(e.act))).toEqual(["/t/acme-140"]);
  });

  test("Peek and the chat are offered on each ticket where their buttons would be, named by their buttons (I4)", () => {
    expect(labels("peek")).toEqual(["Do: Peek (acme-137 · Leftovers into tomorrow's lunch)", "Do: Peek (acme-131 · Drag recipes onto days)"]);
    expect(find("peek 137")[0].act).toEqual({ go: "/run/acme-137" });
    // W21: Open the chat only where devhq has its link on record; otherwise Open its terminal, to Peek's pane.
    expect(find("open the chat 137")[0].act).toEqual({ go: "/open/acme-137", newTab: true });
    expect(labels("open")).toEqual(["Do: Open the chat (acme-137 · Leftovers into tomorrow's lunch)", "Do: Open its terminal (acme-131 · Drag recipes onto days)", "Do: Read the review (on the Deck)"]);
    expect(find("open").find((e) => e.label === "Open its terminal")!.act).toEqual({ go: "/run/acme-131#screen" });
    expect(find("open the chat 131").some((e) => e.label === "Open the chat")).toBe(false);
    // Look is gone (acme-223): nothing leads to a ticket's /look.
    expect(find("look").map((e) => goes(e.act)).filter((g) => g?.endsWith("/look"))).toEqual([]);
  });

  test("typing a button's name finds it, its second line saying where it leads (I4, I5, 12.26): track, done, start, stop, resume", () => {
    expect(labels("track")[0]).toBe("Do: Track it (on Fleet)");
    expect(find("track")[0].act).toEqual({ go: "/fleet" });
    // Done on each ticket not done yet, to its page, where the head's Done is.
    expect(labels("done")).toEqual(["Do: Done (acme-137 · Leftovers into tomorrow's lunch)", "Do: Done (acme-140 · Roast-date badge)", "Do: Done (acme-128 · Pantry sync)", "Do: Done (acme-131 · Drag recipes onto days)"]);
    expect(find("done").map((e) => goes(e.act))).not.toContain("/t/acme-99");
    // A move's own name outranks a word inside another name.
    const start = labels("start", data({ views: [{ id: 3, name: "Ready to start" }] }));
    expect(start.indexOf("Do: Start an agent (on Fleet)")).toBeLessThan(start.indexOf("View: Ready to start"));
    expect(start[0]).toBe("Do: Start an agent (on Fleet)");
    expect(labels("stop")[0]).toBe("Do: Stop the agent (acme-137 · Leftovers into tomorrow's lunch)");
    expect(labels("resume")).toEqual(["Do: Resume (acme-128 · Pantry sync)"]);
    // Resume leads to the ticket's page, whose head offers it (startOffered).
    // Stop waiting only where it waits on another (I4): never on a ticket that waits on none.
    expect(find("stop waiting 140")[0]).toMatchObject({ label: "Stop waiting", act: { go: "/t/acme-140" } });
    expect(find("stop waiting 137").some((e) => e.label === "Stop waiting" && goes(e.act) === "/t/acme-137")).toBe(false);
    expect(find("resume")[0].act).toEqual({ go: "/t/acme-128" });
    // A result that opens a page carries no command (I5).
    for (const q of ["track", "done", "start", "stop", "resume", "archive", "settings"]) {
      for (const e of find(q)) expect([q, e.label, e.detail ?? ""]).not.toEqual([q, e.label, expect.stringMatching(/^devhq /)]);
    }
  });

  test("a verb the web doesn't do is text, its command at a desk (N2): never a control", () => {
    const r = resultsFor(data(), "create workspace");
    expect(r.desk).toContainEqual(expect.objectContaining({ command: "devhq workspace create <branch>", about: "Create a workspace on a branch." }));
    expect(r.results.some((e) => e.label === "Create a workspace on a branch")).toBe(false);
    const html = resultsFragment(r, "create workspace").text;
    expect(html).toContain('<section class="pal-desk" aria-labelledby="pal-desk-h"><h3 id="pal-desk-h" class="label">At a desk</h3>');
    // N2, I5: the command is its name, in its box, with its summary's first sentence beneath.
    expect(html).toContain('<li><code class="cmd">devhq workspace create &lt;branch&gt;</code><p>Create a workspace on a branch.</p></li>');
    // Remove it is at a desk too: its command, and what it does.
    expect(resultsFor(data(), "cleanup").desk).toContainEqual({ command: "devhq workspace cleanup <branch>", about: "Stop a workspace's services and remove it.", words: expect.anything() });
  });
});

describe("bounded however many tickets there are (the S4-H review's 2)", () => {
  /** `n` tickets as months of work leave them: every slug starts with the org, some ran, a few are live. */
  const many = (n: number): PaletteData =>
    data({
      tickets: Array.from({ length: n }, (_, i) =>
        ticket({
          slug: `acme-${n - i}`,
          title: `${["Leftovers", "Roast-date", "Aging", "Lunch"][i % 4]} item ${n - i}`,
          status: (["in_progress", "done", "refined", "blocked"] as const)[i % 4],
          live: i % 97 === 0 ? { run: i + 1, chat: i % 2 === 0 ? "link" : "terminal" } : null,
          resumable: i % 5 === 1,
        }),
      ),
    });

  /** The results as ranking every entry paletteEntries can make would give them: the product, made in full. */
  function everyEntryRanked(d: PaletteData, q: string): string[] {
    const qw = q.toLowerCase().split(/\s+/).filter(Boolean);
    const all = paletteEntries(d).entries.map((e, at) => ({ e, at, s: scoreOf(qw, e) }));
    const ORDER = { Page: 0, View: 1, Ticket: 2, Project: 3, Do: 4, Keys: 5 } as const;
    const ranked = all
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s || ORDER[a.e.tag] - ORDER[b.e.tag] || Number(!!a.e.closed) - Number(!!b.e.closed) || Number(!!a.e.bare) - Number(!!b.e.bare) || a.e.label.length - b.e.label.length || a.e.label.localeCompare(b.e.label) || a.at - b.at);
    const seen = new Set<string>();
    return ranked.flatMap(({ e }) => {
      const key = JSON.stringify(e.act);
      if (seen.has(key)) return [];
      seen.add(key);
      return [`${e.tag} ${e.label} ${JSON.stringify(e.act)}`];
    }).slice(0, 12);
  }
  /** resultsFor's own score, read back from what it ranks first: the same words, scored as the palette scores them. */
  function scoreOf(q: string[], e: { label: string; words: { name: readonly string[]; rest: readonly string[] }; pair?: { verb: { name: readonly string[]; rest: readonly string[] }; thing: { name: readonly string[]; rest: readonly string[] }; either: boolean } }): number {
    const one = (x: string, w: { name: readonly string[]; rest: readonly string[] }) =>
      Math.max(...w.name.map((n) => (n === x ? 4 : n.startsWith(x) ? 3 : 0)), ...w.rest.map((n) => (n === x ? 2 : n.startsWith(x) ? 1 : 0)), 0);
    const scores = q.map((x) => one(x, e.words));
    if (scores.some((s) => s === 0) || !scores.some((s) => s >= 3)) return 0;
    if (e.pair && !e.pair.either && !(q.some((x) => one(x, e.pair!.verb) > 0) && q.some((x) => one(x, e.pair!.thing) > 0))) return 0;
    // I4: one more for a name that starts with what he typed.
    const starts = e.label.toLowerCase().replace(/^[^\p{L}\p{N}]+/u, "").startsWith(q.join(" ")) ? 1 : 0;
    return scores.reduce((a, b) => a + b, 0) + starts;
  }

  test("its results are what ranking every verb on every ticket would give, without making that product", () => {
    const d = many(120);
    for (const q of ["a", "an", "acme", "acme-7", "stop", "peek 24", "archive 9", "lunch", "leftovers item", "roast done", "open the chat", "open its terminal", "edit 12", "in progress", "done", "resume", "start", "zz"]) {
      expect([q, resultsFor(d, q).results.map((e) => `${e.tag} ${e.label} ${JSON.stringify(e.act)}`)]).toEqual([q, everyEntryRanked(d, q)]);
    }
  });

  test("the worst query on 5,000 tickets (one letter every slug starts with) answers in a few milliseconds, not hundreds", () => {
    const d = many(5000);
    for (const q of ["a", "ac", "done"]) resultsFor(d, q);
    for (const q of ["a", "ac", "done"]) {
      const t = performance.now();
      const r = resultsFor(d, q);
      expect([q, r.results.length]).toEqual([q, 12]);
      expect([q, performance.now() - t < 100]).toEqual([q, true]);
    }
  });
});

describe("N3, N1: what the palette never does", () => {
  test("Stop is its first press alone: a post with no token, naming the run, only on a ticket an agent is on, from a device that can change", () => {
    const stops = find("stop");
    expect(stops[0]).toMatchObject({ label: "Stop the agent", detail: "acme-137 · Leftovers into tomorrow's lunch" });
    expect(stops.filter((e) => "arm" in e.act).map((e) => e.act)).toEqual([
      { arm: "/stop/acme-137", fields: { run: "7", token: "" } },
      { arm: "/stop/acme-131", fields: { run: "9", token: "" } },
    ]);
    expect(find("stop", data({ canChange: false })).some((e) => "arm" in e.act)).toBe(false);
    // Named with its ticket, it comes first: the shorter name the query says more of.
    expect(find("stop 137")[0]).toMatchObject({ label: "Stop the agent", act: { arm: "/stop/acme-137" } });
    const html = resultsFragment(resultsFor(data(), "stop 137"), "stop 137").text;
    expect(html).toMatch(/<button role="option" id="pal-o-0" class="pal-o" type="submit" form="pal-f-0" aria-selected="false"><span class="pal-k">Do<\/span><span class="pal-l">Stop the agent<\/span>/);
    expect(html).toContain('<form id="pal-f-0" method="post" action="/stop/acme-137" hidden><input type="hidden" name="run" value="7"><input type="hidden" name="token" value=""></form>');
  });

  test("every action it can offer is a link to a page, the key list, or Stop's first press: none posts anything else, and none is the terminal", () => {
    const { entries } = paletteEntries(data());
    for (const e of entries) {
      const a = e.act;
      if ("arm" in a) {
        expect(a.arm).toMatch(/^\/stop\/[^/]+$/);
        expect(a.fields.token).toBe("");
      } else if ("go" in a) {
        expect(a.go).toMatch(/^\/(?!api\/)/);
        expect(a.go).not.toMatch(/terminal|socket|type/i);
      } else expect(a).toEqual({ keys: true });
    }
    // Nothing it draws types or holds a terminal: no Type here, no socket, no form but Stop's.
    const all = resultsFragment({ results: entries, desk: [] }, "").text;
    expect(all).not.toMatch(/data-type-here|data-hold|\/ws\b|Type here/);
    expect([...all.matchAll(/<form [^>]*action="([^"]*)"/g)].map((m) => m[1])).toEqual(["/stop/acme-137", "/stop/acme-131"]);
  });

  test("what it shows is escaped: a title is text", () => {
    const html = resultsFragment(resultsFor(data({ tickets: [ticket({ slug: "app-1", title: '<img src=x onerror="alert(1)">' })] }), "app-1"), "app-1").text;
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });

  test("the fragment says how many it found, for the polite region; none found says so", () => {
    expect(resultsFragment(resultsFor(data(), "chart"), "chart").text).toMatch(/data-count="\d+" data-said="\d+ results?\."/);
    expect(resultsFragment(resultsFor(data(), "zzzz"), "zzzz").text).toContain('data-count="0" data-said="Nothing matches."');
    expect(resultsFragment(resultsFor(data(), "zzzz"), "zzzz").text).toContain('<p class="pal-none">Nothing matches <span class="typed">zzzz</span>.</p>');
  });
});

describe("the hint and the dialogs (TopBar, F2, I2, I3)", () => {
  const shell = () => page({ heading: "Deck", current: "deck", waiting: 0, banners: html``, main: html`<p>Main.</p>`, toast: null, gen: 1 });

  test("the hint sits after the page links and before Settings, drawn hidden: with scripts off there is no palette", () => {
    const html = shell();
    const top = /<header class="top">(.*?)<\/header>/s.exec(html)![1];
    expect(top).toMatch(/<\/nav>\s*<button type="button" class="find" data-palette-open hidden aria-label="Find" aria-keyshortcuts="Control\+K \/" title="Find \(Ctrl K\)"><svg[^>]*aria-hidden="true">.*?<\/svg><span class="find-word">Find<\/span><kbd data-mod>Ctrl<\/kbd> <kbd>K<\/kbd><\/button>\s*<a class="util"/s);
  });

  test("every page loads the palette's script after devhq's, and carries the palette and the key list outside its regions", () => {
    const html = shell();
    expect(html).toMatch(/<script src="\/assets\/devhq\.js\?v=[^"]+" defer><\/script>\n<script src="\/assets\/palette\.js\?v=[^"]+" defer><\/script>/);
    expect(html).toContain('<div popover id="palette" role="dialog" aria-labelledby="pal-t" class="sheet-dialog palette">');
    expect(html).toContain('<input id="pal-q" type="text" placeholder="Search pages, tickets, projects, or actions…" role="combobox" aria-expanded="false" aria-controls="pal-list" aria-autocomplete="list"');
    expect(html).toContain('<p id="pal-help" class="from">A page, a ticket, a project, a view, or something to do. Up and down choose; Enter goes.</p>');
    expect(html).toContain('<p class="sr" id="pal-said" role="status" aria-live="polite"></p>');
    expect(html).toContain('<div popover id="keylist" role="dialog" aria-labelledby="keylist-t" class="sheet-dialog keylist">');
    expect(html.indexOf('id="palette"')).toBeGreaterThan(html.indexOf("</main>"));
  });

  test("the key list names §6's keys, the modifier as Ctrl for the script to rename on a Mac, and each move by its button's name (Y2)", () => {
    const html = KEY_DIALOGS.text;
    expect(html).toContain('<span class="kd">Undo, while the toast shows</span>');
    expect(html).not.toContain("Take it back");
    expect(html).toContain('<span class="kd">+ Ticket</span>');
    for (const k of ["/", "g", "d", "c", "f", "j", "k", "Enter", "o", "u", "m", "n", "e", "s", "Esc", "?"]) expect(html).toContain(`<kbd>${k}</kbd>`);
    expect(html).toContain("<kbd data-mod>Ctrl</kbd> <kbd>K</kbd>");
    expect(KEY_LIST).toHaveLength(12);
  });
});

// ── Over HTTP, and #23's walk ───────────────────────────────────────────────

const SERVED: ServedHosts = { names: new Set(["localhost", "127.0.0.1"]), domain: "dev.localhost", machine: "devbox" };
const guard: GuardContext = { served: SERVED, requirePairing: false, findDevice };
const HOST = "127.0.0.1:18558";
const LOCAL = "::ffff:127.0.0.1";
const addr = (ref: TerminalRef) => (ref.machine ? `${ref.machine}/${ref.id}` : ref.id);

/** A Terminal over fixed terminals that records every method called on it, as #23's walk in verbs.test.ts does. */
function spyTerminal(id: "hc" | "tmux", terminals: TerminalFacts[] = []) {
  const calls: string[] = [];
  const t: Terminal = {
    id,
    label: id === "hc" ? "Herdr Core" : "tmux",
    can: { status: id === "hc", machines: id === "hc", events: false, attach: false, manageHosts: false, daemonControl: false },
    run: async () => (calls.push("run"), { machine: null, id: "tnew" }),
    get: async (ref) => (calls.push("get"), terminals.find((x) => addr(x.ref) === addr(ref)) ?? null),
    list: async () => (calls.push("list"), terminals),
    read: async (ref) => (calls.push("read"), { text: `screen of ${addr(ref)}\n`, complete: true }),
    kill: async () => void calls.push("kill"),
    attachArgv: (ref) => (calls.push("attachArgv"), ["hc", "attach", addr(ref)]),
    machines: async () => (calls.push("machines"), []),
    send: async () => (calls.push("send"), "sent"),
    interrupt: async () => void calls.push("interrupt"),
    attach: async () => {
      calls.push("attach");
      throw new Error("nothing the palette offers attaches to a terminal");
    },
  };
  return { terminal: t, calls };
}

const chats = [chat({ sessionId: "s-1", folder: "/ws/app/leftovers", chatUrl: "https://claude.ai/code/session_1" })];
/** The transcripts as the page reads them: the chats alone, and no session's actions. */
const fakeCache = (): TranscriptStore => ({
  refresh: async () => {
    throw new Error("only the daemon refreshes the whole cache");
  },
  refreshFolders: async () => ({ files: 0, read: 0, bytesRead: 0, dropped: 0, failed: [] }),
  chatsForFolder: (folder) => chats.filter((c) => c.folder === folder),
  chatsActiveSince: (at) => chats.filter((c) => c.lastActivityAt >= at),
  chatBySession: (harness, id) => chats.find((c) => c.harness === harness && c.sessionId === id) ?? null,
  close: () => {},
  actionsOf: () => ({ actions: [], mark: NO_ACTIONS }),
  actionsMark: () => NO_ACTIONS,
  caughtUp: () => true,
});

let web: WebContext;
let hc: ReturnType<typeof spyTerminal>;

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "config.yaml"));
  setLogPath(join(dir, "logs"));
});

afterEach(() => {
  web?.stop();
  resetDbPath();
  resetUserConfigPath();
  resetLogPath();
  cleanupTmpDirs();
});

/** Two tickets in app: one with a live claude run in t1, with a Remote Control chat; one with a run that ended. */
function harbour() {
  registerProject("app", "/repos/app");
  const live = createTicket({ project: "app", title: "Leftovers into tomorrow's lunch" });
  const past = createTicket({ project: "app", title: "Roast-date badge" });
  const run = createRun({ ticket_id: live.id, project: "app", folder: "/ws/app/leftovers", harness: "claude", terminal_backend: "hc", terminal_id: "t1", launch_id: "L1", trust: "ask", started_by: "you", harness_session_id: "s-1" });
  const ended = createRun({ ticket_id: past.id, project: "app", folder: "/ws/app/badge", harness: "claude", terminal_backend: "hc", terminal_id: "t2", launch_id: "L2", trust: "ask", started_by: "you" });
  getDb().query("UPDATE runs SET ended_at = ?, end_reason = 'exited' WHERE id = ?").run(Date.now() - 60_000, ended.id);
  hc = spyTerminal("hc", [claudeTerminal({ id: "t1", cwd: "/ws/app/leftovers", status: "working", statusAt: Date.now() - 60_000, labels: { [RUN_LABEL]: "L1" } })]);
  web = webContext({
    backends: { hc: hc.terminal, tmux: spyTerminal("tmux").terminal },
    openTranscripts: fakeCache,
    tidy: { doctor: () => [] },
    supervising: true,
    regions: regionsNow,
    now: () => Date.now(),
  });
  return { live, past, run };
}

async function call(path: string, o: { method?: string; body?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = { host: HOST, ...(o.method === "POST" ? { origin: `http://${HOST}`, "content-type": "application/x-www-form-urlencoded" } : {}) };
  const res = await handleRequest(new Request(`http://${HOST}${path}`, { method: o.method ?? "GET", headers, body: o.body }), LOCAL, guard, () => web);
  if (!res) throw new Error(`no answer for ${path}`);
  return res;
}

describe("GET /palette and GET /open (S4-H routes)", () => {
  test("the results fragment, behind the guard and with devhq's headers, read from the ledger", async () => {
    const { live } = harbour();
    const res = await call(`/palette?q=${encodeURIComponent("leftovers")}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    const html = await res.text();
    expect(html).toStartWith('<div class="pal-results" id="pal-results"');
    expect(html).toContain(`href="/t/${live.slug}"`);
    // It asked hc nothing: the palette reads the ledger.
    expect(hc.calls).toEqual([]);
    // The live session's chat link is on record (its transcript's Remote Control address): Open the chat, to /open.
    const open = await (await call(`/palette?q=${encodeURIComponent(`open ${live.slug}`)}`)).text();
    expect(open).toContain(`href="/open/${live.slug}" aria-selected="false" target="_blank" rel="noopener noreferrer"><span class="pal-k">Do</span><span class="pal-l">Open the chat</span>`);
    expect(open).not.toContain("Open its terminal");
    // His registered project, to its tickets on the Chart.
    const project = await (await call(`/palette?q=${encodeURIComponent("app project")}`)).text();
    expect(project).toMatch(/href="\/chart\?project=app"[^>]*><span class="pal-k">Project<\/span><span class="pal-l">app<\/span>/);
    expect(hc.calls).toEqual([]);
  });

  test("a key press reads each ticket's slug, title, status and project alone, never SELECT *; the empty query reads no ticket at all", async () => {
    harbour();
    const db = getDb();
    const asked: string[] = [];
    const query = db.query.bind(db);
    const prepare = db.prepare.bind(db);
    const spyQ = spyOn(db, "query").mockImplementation(((sql: string) => (asked.push(sql), query(sql))) as typeof db.query);
    const spyP = spyOn(db, "prepare").mockImplementation(((sql: string) => (asked.push(sql), prepare(sql))) as typeof db.prepare);
    try {
      expect((await call("/palette?q=")).status).toBe(200);
      expect(asked.filter((s) => /\bfrom\s+tickets\b/i.test(s))).toEqual([]);
      asked.length = 0;
      expect(await (await call("/palette?q=leftovers")).text()).toContain("Leftovers into tomorrow");
      expect(asked.some((s) => /\bfrom\s+tickets\b/i.test(s))).toBe(true);
      expect(asked.filter((s) => /select\s+\*/i.test(s) || /description|technical_details/i.test(s))).toEqual([]);
    } finally {
      spyQ.mockRestore();
      spyP.mockRestore();
    }
  });

  test("readPalette: live runs and where their chat is, ones that can be resumed, views, projects", () => {
    const { live, past, run } = harbour();
    const d = readPalette(true);
    // No link on record (none asked): its terminal, which devhq can type into.
    expect(d.tickets.find((t) => t.slug === live.slug)).toMatchObject({ live: { run: run.id, chat: "terminal" }, start: null });
    expect(readPalette(true, { linked: (h, id) => h === "claude" && id === "s-1" }).tickets.find((t) => t.slug === live.slug)!.live).toEqual({ run: run.id, chat: "link" });
    // Its last run can't be carried on: its page offers Start it again.
    expect(d.tickets.find((t) => t.slug === past.slug)).toMatchObject({ live: null, start: "again" });
    const ended = getDb().query("SELECT id FROM runs WHERE ticket_id = ? ORDER BY id DESC").get(past.id) as { id: number };
    getDb().query("UPDATE runs SET harness_session_id = 's-2' WHERE id = ?").run(ended.id);
    expect(readPalette(true).tickets.find((t) => t.slug === past.slug)).toMatchObject({ live: null, start: "resume", waitsOn: [] });
    addDependency(past.id, live.id);
    expect(readPalette(true).tickets.find((t) => t.slug === past.slug)!.waitsOn).toEqual([live.slug]);
    expect(readPalette(true).tickets.find((t) => t.slug === live.slug)!.holdsUp).toEqual([past.slug]);
    expect(d.views.map((v) => v.name)).toContain("Ready to start");
    expect(d.projects).toEqual(["app"]);
  });

  test("/open/<ticket>: its Remote Control chat when it has one; Peek, which says where its chat is, when not", async () => {
    const { live, past } = harbour();
    const toChat = await call(`/open/${live.slug}`);
    expect([toChat.status, toChat.headers.get("location"), toChat.headers.get("referrer-policy")]).toEqual([303, "https://claude.ai/code/session_1", "no-referrer"]);
    const toPeek = await call(`/open/${past.slug}`);
    expect([toPeek.status, toPeek.headers.get("location")]).toEqual([303, `/run/${past.slug}`]);
    const nothing = await call("/open/no-such-1");
    expect([nothing.status, nothing.headers.get("location")]).toEqual([303, "/run/no-such-1"]);
  });
});

/**
 * The harbour, and a ticket in each state a page's buttons depend on: one no
 * agent has been on, one whose last run devhq can carry on, a blocked one, a
 * done one a turn finished on, an archived one, one that waits on another.
 */
function fullHarbour() {
  const h = harbour();
  const fresh = createTicket({ project: "app", title: "Pantry sync" });
  const again = createTicket({ project: "app", title: "Drag recipes onto days" });
  const blocked = createTicket({ project: "app", title: "Grocery list export", status: "blocked" });
  const done = createTicket({ project: "app", title: "Aging report importer", status: "done" });
  const archived = createTicket({ project: "app", title: "Old badge", status: "archived" });
  const ended = (ticketId: number, session: string | null) => {
    const r = createRun({ ticket_id: ticketId, project: "app", folder: "/ws/app/x", harness: "claude", terminal_backend: "hc", terminal_id: `t${ticketId}`, launch_id: `L${ticketId}`, trust: "ask", started_by: "you", harness_session_id: session });
    getDb().query("UPDATE runs SET ended_at = ?, end_reason = 'exited' WHERE id = ?").run(Date.now() - 30_000, r.id);
    return r;
  };
  ended(again.id, "s-again");
  const finished = ended(done.id, "s-done");
  appendEvent({ kind: "run.finished", actor: "daemon", project: "app", ticket_id: done.id, run_id: finished.id, at: Date.now() - 30_000, data: { turn: 1, message: null } });
  ended(blocked.id, "s-blocked");
  addDependency(h.past.id, fresh.id);
  return { ...h, fresh, again, blocked, done, archived };
}

/** GET a page devhq draws, following its one redirect (bare /chart to the first view, C7). */
async function drawn(href: string): Promise<{ status: number; html: string }> {
  const path = href.split("#")[0]!;
  let res = await call(path);
  if (res.status === 303 && (res.headers.get("location") ?? "").startsWith("/")) res = await call(res.headers.get("location")!);
  return { status: res.status, html: await res.text() };
}

describe("the r9a review's 2-6 and 9: the palette offers a move only where its button is (I4)", () => {
  test("every move the palette offers on a ticket or a view leads to a page with its control: a link's fragment is there, and a button by its name", async () => {
    fullHarbour();
    const { entries } = paletteEntries(readPalette(true));
    const moves = entries.filter((e) => e.tag === "Do" && "go" in e.act && !e.act.newTab && VERBS.some((v) => v.http !== null && v.http.method !== "GET" && e.words.name.includes(v.name)));
    expect(moves.length).toBeGreaterThan(20);
    const missing: string[] = [];
    for (const e of moves) {
      const href = (e.act as { go: string }).go;
      const page = await drawn(href);
      const fragment = href.includes("#") ? href.slice(href.indexOf("#") + 1) : null;
      // Archive on a ticket is its status control's Archived (T2, #37): there is no button of that name.
      const control = fragment !== null ? `id="${fragment}"` : e.label === "Archive" && href.startsWith("/t/") ? '<option value="archived">' : `>${escapeHtml(e.label)}<`;
      // A verb named alone leads to the page or section its button is on, which stands while there is something to press it
      // on (a card waiting, a device paired): only a fragment it names must be there.
      const checked = e.pair !== undefined || fragment !== null;
      if (page.status !== 200 || (checked && !page.html.includes(control))) missing.push(`${e.label} (${e.detail}) -> ${href}`);
    }
    expect(missing).toEqual([]);
    // Named alone, none leads to the Chart that its button isn't on: archiving, waiting and Stop waiting are each ticket's page's.
    const bareOnChart = moves.filter((e) => e.bare && (e.act as { go: string }).go.startsWith("/chart")).map((e) => e.label);
    expect(bareOnChart.sort()).toEqual(["+ Ticket", "Change status", "Edit", "Save view", "Up one"]);
  });

  test("the start a ticket's page offers, and nothing else: Start an agent, Start it again or Resume, none on a blocked, done or archived ticket, nor one an agent is on (C6)", () => {
    const { live, past, fresh, again, blocked, done, archived } = fullHarbour();
    const d = readPalette(true);
    const startOf = (slug: string) => d.tickets.find((t) => t.slug === slug)!.start;
    expect([live, past, fresh, again, blocked, done, archived].map((t) => [t.slug, startOf(t.slug)])).toEqual([
      [live.slug, null],
      [past.slug, "again"],
      [fresh.slug, "start"],
      [again.slug, "resume"],
      [blocked.slug, null],
      [done.slug, null],
      [archived.slug, null],
    ]);
    const offered = (q: string) => find(q, d).map((e) => `${e.label} · ${e.detail}`);
    expect(offered(`start ${fresh.slug}`)).toContain(`Start an agent · ${fresh.slug} · Pantry sync`);
    expect(offered(`start ${past.slug}`)).toContain(`Start it again · ${past.slug} · Roast-date badge`);
    for (const t of [live, blocked, done, archived]) expect(offered(`start ${t.slug}`).filter((x) => /^(Start an agent|Start it again|Resume) ·/.test(x))).toEqual([]);
    // Named alone, Start an agent is Launch's, on Fleet, only while a ticket is ready.
    const launch = (x: PaletteData) => find("start an agent", x).find((e) => e.bare && e.label === "Start an agent");
    expect(launch(d)).toBeUndefined();
    expect(launch({ ...d, ready: true })).toMatchObject({ detail: "on Fleet", act: { go: "/fleet#l-ticket" } });
  });

  test("no Archive on the Chart, nor on an archived ticket; Make it wait on only where its page has a ticket to choose", () => {
    const { archived, done } = fullHarbour();
    const d = readPalette(true);
    expect(find("archive", d).filter((e) => e.label === "Archive" && e.detail === "on the Chart")).toEqual([]);
    expect(find(`archive ${archived.slug}`, d).some((e) => e.label === "Archive" && e.detail?.startsWith(archived.slug))).toBe(false);
    expect(find(`archive ${done.slug}`, d).some((e) => e.label === "Archive" && e.detail?.startsWith(done.slug))).toBe(true);
    // One open ticket, waiting on nothing and held up by nothing, with no other open ticket: nothing to make it wait on.
    const alone = data({ tickets: [ticket({ slug: "acme-1", title: "Alone" }), ticket({ slug: "acme-2", title: "Shipped", status: "done" })] });
    expect(find("make it wait on acme-1", alone).some((e) => e.label === "Make it wait on")).toBe(false);
    expect(find("make it wait on 128").some((e) => e.label === "Make it wait on")).toBe(true);
    // acme-140 waits on acme-128, and the other open tickets are there to choose.
    expect(find("make it wait on 140").some((e) => e.label === "Make it wait on")).toBe(true);
  });

  test("the r9a review's 9: Resume follows the ticket's newest run, as its page does: a newer run that can't be carried on is Start it again on both", async () => {
    const h = harbour();
    const older = createRun({ ticket_id: h.past.id, project: "app", folder: "/ws/app/badge", harness: "claude", terminal_backend: "hc", terminal_id: "t9", launch_id: "L9", trust: "ask", started_by: "you", harness_session_id: "s-old" });
    getDb().query("UPDATE runs SET started_at = ?, ended_at = ?, end_reason = 'exited' WHERE id = ?").run(Date.now() - 600_000, Date.now() - 500_000, older.id);
    expect(readPalette(true).tickets.find((t) => t.slug === h.past.slug)!.start).toBe("again");
    const page = await (await call(`/t/${h.past.slug}`)).text();
    expect(page).toContain(">Start it again</button>");
    expect(page).not.toContain(">Resume</button>");
  });

  test("from a device that can't change anything, no move that changes something: only pages, Peek and the chat", () => {
    fullHarbour();
    const { entries } = paletteEntries(readPalette(false));
    const changes = entries.filter((e) => e.tag === "Do" && VERBS.some((v) => v.http !== null && v.http.method !== "GET" && e.words.name.includes(v.name)));
    expect(changes.map((e) => `${e.label} (${e.detail})`)).toEqual([]);
  });
});

describe("#23, N1, N3: every action the palette offers, made for real", () => {
  test("each link is a page that answers and changes nothing; Stop's first press only asks for its token and leads to the armed button; no terminal is typed into, attached or killed", async () => {
    const { live, run } = harbour();
    const events = () => (getDb().query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    const before = events();
    const { entries } = paletteEntries(readPalette(true));
    const acts = new Map(entries.map((e) => [JSON.stringify(e.act), e.act]));
    let armed = 0;
    for (const a of acts.values()) {
      if ("keys" in a) continue;
      if ("go" in a) {
        const res = await call(a.go.split("#")[0]);
        // A page, or a redirect to one: agent.open's to the chat or Peek, the Chart link's to the first view (C7). Never an error, never a change.
        const redirect = res.status === 303 && (a.go.startsWith("/open/") || (a.go.split("#")[0] === "/chart" && /^\/chart\/view\/\d+$/.test(res.headers.get("location") ?? "")));
        expect([a.go, res.status === 200 || redirect]).toEqual([a.go, true]);
        continue;
      }
      armed++;
      const res = await call(a.arm, { method: "POST", body: new URLSearchParams(a.fields).toString() });
      expect(res.status).toBe(303);
      const to = new URL(res.headers.get("location")!, `http://${HOST}`);
      expect(to.pathname).toBe(`/run/${live.slug}`);
      // The page it leads to has the button armed with the server's token: the second press is his.
      const peek = await (await call(to.pathname + to.search)).text();
      expect(peek).toContain('data-armed="1"');
      expect(peek).toContain("Press again to stop");
    }
    expect(armed).toBe(1);
    // Nothing stopped, nothing written; hc was asked only to list, get and read, and Peek named its attach command.
    expect(getRun(run.id)!.ended_at).toBeNull();
    expect(events()).toBe(before);
    expect([...new Set(hc.calls)].filter((c) => !["list", "get", "read", "attachArgv", "machines"].includes(c))).toEqual([]);
  });
});
