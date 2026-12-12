/**
 * Fleet, the harbour (ui-spec 2.3, plan ruling 13): the pure model from
 * Facts fixtures, each region and state as HTML, Launch as a form that
 * posts with scripts off, the navigation (F5, F11), and Y9. Rule ids are
 * the spec's.
 */
import { describe, expect, test } from "bun:test";
import { RUN_LABEL } from "../src/core/agents/terminal";
import type { Facts } from "../src/core/facts";
import { boatsOf, fleetMachines, fleetOf, NOT_WORKSPACES, type FleetInputs, type HarnessAvailability, type ReadyTicket } from "../src/core/fleet";
import type { FuelReading } from "../src/core/fuel";
import { decideMemoryGate, type MemoryGate } from "../src/core/memory-gate";
import { deck } from "../src/core/needs";
import { sessionsOf } from "../src/core/sessions";
import { formatWhen } from "../src/core/when";
import { fleetText } from "../src/cli/fleet-text";
import { fleetPage, fuelRegion, launchRegion, piersRegion, roomRegion, type FleetView } from "../src/web/fleet";
import { bannersRegion } from "../src/web/shell";
import type { Frame } from "../src/web/view";
import { claudeTerminal, facts, listed, minutesAgo, NOW, run, ticket, workspace } from "./deck-fixtures";
import { hcInSentences } from "./helpers";

const FRAME: Frame = { service: { running: true }, canChange: true, machine: "devbox", waiting: 1 };
const HOUR = 3_600_000;

const usage = (fiveHour: number | null, week: number | null): FuelReading["reading"] => ({
  fiveHour: fiveHour === null ? null : { usedPct: fiveHour, resetsAt: NOW + 70 * 60_000 },
  week: week === null ? null : { usedPct: week, resetsAt: NOW + 50 * HOUR },
  at: minutesAgo(2),
});

/**
 * Home (devbox) and two machines: thinkpad in reach, win-desk out of reach. A
 * run on home sailing in its workspace, a run on win-desk Herdr can't see, a
 * session he started by hand on home and one on thinkpad, both on no
 * ticket; two workspaces; claude's store answering, codex's not, no store
 * for pi, and agy's not read.
 */
function harbour(over: Partial<Facts> = {}): Facts {
  return facts({
    sources: [
      { backend: "hc", machine: null, reach: "reachable", why: null },
      { backend: "hc", machine: "thinkpad", reach: "reachable", why: null },
      { backend: "hc", machine: "win-desk", reach: "out-of-reach", why: "Herdr reports it unreachable" },
    ],
    projects: [{ name: "app", repo: "/repos/app" }],
    tickets: [
      ticket({ id: 1, title: "Ready list in the Chart" }),
      ticket({ id: 2, title: "Terminal seam" }),
      ticket({ id: 3, title: "Map key fits a phone", status: "refined" }),
      ticket({ id: 4, title: "Logbook groups" }),
    ],
    runs: [
      run({ id: 1, ticket_id: 1, terminal_id: "t1", folder: "/ws/app/1", launch_id: "L1", workspace_uid: "uid-/ws/app/1" }),
      run({ id: 2, ticket_id: 2, terminal_id: "t2", folder: "/ws/app/2", launch_id: "L2", machine: "win-desk", harness: "pi" }),
    ],
    terminals: [
      listed(claudeTerminal({ id: "t1", cwd: "/ws/app/1", status: "working", statusAt: minutesAgo(5), labels: { [RUN_LABEL]: "L1" } })),
      listed(claudeTerminal({ id: "t8", cwd: "/home/me/notes", status: "idle", statusAt: minutesAgo(9) })),
      listed(claudeTerminal({ id: "t9", machine: "thinkpad", cwd: "/home/me/spike", status: "idle", statusAt: minutesAgo(20) })),
    ],
    workspaces: [workspace({ dir: "/ws/app/1", ticket_id: 1, branch: "acme-1" }), workspace({ dir: "/ws/app/4", ticket_id: 4, branch: "acme-4" })],
    fuel: [
      { harness: "claude", reading: usage(86, 41) },
      { harness: "codex", reading: null },
    ],
    ...over,
  });
}

const gate = (machine: string | null): MemoryGate =>
  machine === null
    ? decideMemoryGate({ machine: null, reading: { freeMb: 9_800, totalMb: 32_000 }, thresholdMb: 1024, users: [] })
    : decideMemoryGate({ machine, reading: null, thresholdMb: 1024, users: [], unreadable: `devhq reads free memory on this machine only; ${machine}'s would need Herdr, which doesn't report it.` });

const AVAILABLE: HarnessAvailability[] = [
  { harness: "claude", answer: { ok: true } },
  { harness: "codex", answer: { ok: true } },
  { harness: "pi", answer: { ok: false, why: "pi isn't on the login PATH on devbox" } },
  { harness: "agy", answer: null },
];
const READY: ReadyTicket[] = [
  { slug: "acme-3", title: "Map key fits a phone", project: "app" },
  { slug: "acme-7", title: "Recipe scaling", project: "hearth" },
];

function inputs(f: Facts = harbour(), over: Partial<FleetInputs> = {}): FleetInputs {
  const d = deck(f, sessionsOf(f));
  return {
    facts: f,
    deck: d,
    memory: new Map(fleetMachines(f, d).map((m) => [m.name, gate(m.machine)])),
    services: [{ workspace: "uid-/ws/app/1", name: "web", url: "https://web.acme-1.dev.localhost", port: 30410, preview: null }],
    availability: AVAILABLE,
    ready: READY,
    ...over,
  };
}

const view = (i: FleetInputs = inputs(), over: Partial<FleetView> = {}): FleetView => ({ fleet: fleetOf(i), frame: FRAME, now: NOW, gen: 1, flash: null, ...over });

describe("the pure model (core/fleet.ts)", () => {
  test("a machine per pier, home first: home, one in reach that makes no workspaces, one out of reach", () => {
    const f = fleetOf(inputs());
    expect(f.piers.map((p) => [p.machine.name, p.machine.home, p.machine.machine, p.machine.reach])).toEqual([
      ["devbox", true, null, "reachable"],
      ["thinkpad", false, "thinkpad", "reachable"],
      ["win-desk", false, "win-desk", "out-of-reach"],
    ]);
    expect(f.piers[2].machine.why).toBe("Herdr reports it unreachable");
  });

  test("each live session is a berth on its machine's pier, as the Deck draws it; one started by hand on no ticket carries Track it (P9)", () => {
    const i = inputs();
    const f = fleetOf(i);
    const berths = (n: number) => f.piers[n].berths.map((b) => [b.boat.ticket ?? b.boat.session.folder, b.boat.word, b.byHand, b.track]);
    expect(berths(0)).toEqual([
      ["acme-1", "sailing", false, false],
      ["/home/me/notes", "anchored", true, true],
    ]);
    expect(berths(1)).toEqual([["/home/me/spike", "anchored", true, true]]);
    // Out of reach: its run's session reads no report, drawn where it last was.
    expect(berths(2)).toEqual([["acme-2", "no-report", false, false]]);
    expect(f.piers[2].berths[0].boat.session.reach).toBe("out-of-reach");
    // Every boat the Deck draws is a berth, once.
    expect(f.piers.flatMap((p) => p.berths).length).toBe(boatsOf(i.deck).length);
  });

  test("home's workspaces' running services are on its pier; another machine has none to show (it makes no workspaces)", () => {
    const f = fleetOf(inputs());
    expect(f.piers[0].services).toEqual([
      { workspace: { uid: "uid-/ws/app/1", branch: "acme-1", project: "app", ticket: "acme-1" }, services: [{ name: "web", url: "https://web.acme-1.dev.localhost", port: 30410 }] },
    ]);
    expect(f.piers.slice(1).map((p) => p.services)).toEqual([null, null]);
  });

  test("ruling 13, FL2: room for more is the spawn check's answer for home, the one machine devhq starts on, its memory gate alone, never a count of berths", () => {
    const f = fleetOf(inputs());
    // F9, S3: a machine devhq can't start on has no row, however its gate would answer.
    expect(f.room.machines.map((m) => [m.machine.name, m.memory.state])).toEqual([["devbox", "ok"]]);
    // Fuel never stops a start, so the check has nothing to say of it: Fuel and Launch show the shares.
    expect(Object.keys(f.room)).toEqual(["machines"]);
    expect(JSON.stringify(f)).not.toMatch(/berths?":\s*\d|free berth/i);
  });

  test("F9: fuel for each harness that keeps a store, both windows; none for one that keeps none", () => {
    const f = fleetOf(inputs());
    expect(f.fuel.map((g) => [g.harness, g.known, g.fiveHour?.usedPct ?? null, g.week?.usedPct ?? null])).toEqual([
      ["claude", true, 86, 41],
      ["codex", false, null, null],
    ]);
  });

  test("Launch: the ready queue; every harness kept, one that can't run refused with available()'s sentence; a machine refused unless it is home in reach", () => {
    const l = fleetOf(inputs()).launch;
    expect(l.tickets.map((t) => t.slug)).toEqual(["acme-3", "acme-7"]);
    expect(l.harnesses.map((h) => [h.harness, h.refused])).toEqual([
      ["claude", null],
      ["codex", null],
      ["pi", "pi isn't on the login PATH on devbox"],
      // Not checked yet: never refused for it.
      ["agy", null],
    ]);
    expect(l.harnesses.map((h) => h.gauge?.harness ?? null)).toEqual(["claude", "codex", null, null]);
    expect(l.machines.map((m) => [m.machine.name, m.refused])).toEqual([
      ["devbox", null],
      ["thinkpad", NOT_WORKSPACES],
      ["win-desk", "out of reach"],
    ]);
    expect(l.chosen).toEqual({ ticket: "acme-3", harness: "claude", machine: "devbox" });
    expect(l.trust).toBe("ask");
  });

  test("fuel never stops a start: a harness at 96% of its week, or of both windows, stays open, and the form keeps the default; Launch's option says its share", () => {
    for (const reading of [usage(30, 96), usage(96, 97), usage(100, null)]) {
      const l = fleetOf(inputs(harbour({ fuel: [{ harness: "claude", reading }, { harness: "codex", reading: usage(10, 10) }] }))).launch;
      expect(l.harnesses.map((h) => [h.harness, h.refused])).toEqual([
        ["claude", null],
        ["codex", null],
        ["pi", "pi isn't on the login PATH on devbox"],
        ["agy", null],
      ]);
      expect(l.chosen.harness).toBe("claude");
    }
    const html = launchRegion(view(inputs(harbour({ fuel: [{ harness: "claude", reading: usage(30, 96) }] })))).text;
    expect(html).toContain('<option value="claude" selected>claude · 96% of the week</option>');
  });

  test("Herdr's other machines unknown is said, not shown as none", () => {
    const f = fleetOf(inputs(harbour({ unanswered: [{ source: "machines", why: "couldn't ask Herdr which machines are connected: timeout" }, { source: "transcripts", why: "x" }] })));
    expect(f.unanswered.map((u) => u.source)).toEqual(["machines"]);
  });
});

describe("the regions (web/fleet.ts)", () => {
  test("Fuel: each window with its reset, the share bold when high, unknown hatched; no tank for a harness that keeps no store (F9)", () => {
    const html = fuelRegion(view()).text;
    expect(html).toContain('<li class="tank"><h3>claude</h3><dl class="windows"><div><dt class="label">5 hours</dt><dd><span class="gauge high" style="--v:86%"><i aria-hidden="true"></i><span><b>86%</b>, resets in 1 h 10</span></span></dd></div>');
    expect(html).toContain('<dt class="label">Week</dt><dd><span class="gauge" style="--v:41%"><i aria-hidden="true"></i><span>41%, resets in 2 d</span></span></dd>');
    expect(html).toContain('<li class="tank"><h3>codex</h3><p><span class="gauge unknown"><i aria-hidden="true"></i><span class="unknown">unknown</span></span></p></li>');
    expect(html).not.toMatch(/<h3>pi<\/h3>/);
    expect(fuelRegion(view(inputs(harbour({ fuel: [] })))).text).toMatch(/data-region="fleet.fuel"[^>]* hidden>/);
  });

  test("acme-221: a tank shows only the windows its store still measures; an unknown one says when it was last read, and Claude's how to refresh it", () => {
    const tankOf = (fuel: FuelReading[], harness: string) => {
      const html = fuelRegion(view(inputs(harbour({ fuel })))).text;
      return html.slice(html.indexOf(`<li class="tank"><h3>${harness}</h3>`)).split("</li>")[0];
    };
    // Claude's plan with no 5-hour window, and Codex's 5-hour window reset since while its week stands: the week alone.
    const weekOnly = tankOf([{ harness: "claude", reading: usage(null, 41) }], "claude");
    expect(weekOnly).toBe('<li class="tank"><h3>claude</h3><dl class="windows"><div><dt class="label">Week</dt><dd><span class="gauge" style="--v:41%"><i aria-hidden="true"></i><span>41%, resets in 2 d</span></span></dd></div></dl>');
    const reset = { fiveHour: { usedPct: 70, resetsAt: NOW - 60_000 }, week: { usedPct: 12, resetsAt: NOW + 50 * HOUR }, at: minutesAgo(90) };
    const codex = tankOf([{ harness: "codex", reading: reset }], "codex");
    expect(codex).toContain("12%, resets in 2 d");
    expect(codex).not.toMatch(/5 hours|unknown|70%/);
    // Too old to tell: hatched, with when it was last read; Claude's says how to read it again, Codex's has no such command.
    const at = NOW - 3 * 24 * HOUR;
    const stale = (harness: "claude" | "codex") => tankOf([{ harness, reading: { ...usage(90, 50)!, at } }], harness);
    expect(stale("claude")).toBe(
      `<li class="tank"><h3>claude</h3><p><span class="gauge unknown"><i aria-hidden="true"></i><span class="unknown">unknown</span></span> <span class="dest">Last read ${formatWhen(at, NOW)}. Unknown is not zero.</span> <span class="dest">Run <span class="typed">/usage</span> in Claude to refresh.</span></p>`,
    );
    expect(stale("codex")).toContain(`Last read ${formatWhen(at, NOW)}. Unknown is not zero.</span></p>`);
    expect(stale("codex")).not.toContain("/usage");
    // Never read at all: no "last read", and Claude's still says how.
    const unread = tankOf([{ harness: "claude", reading: null }], "claude");
    expect(unread).not.toContain("Last read");
    expect(unread).toContain("Run <span class=\"typed\">/usage</span> in Claude to refresh.");
    // agy's tank, from `agy usage --json`, like any other.
    expect(tankOf([{ harness: "agy", reading: usage(12, 32) }], "agy")).toContain('<dt class="label">5 hours</dt><dd><span class="gauge" style="--v:12%">');
  });

  test("Room for more: home's gauge and the gate's own sentence, and the one line saying devhq starts nowhere else; nothing on fuel, which stops no start", () => {
    const html = roomRegion(view()).text;
    expect(html).toContain('<b>devbox</b><span class="gauge" style="--v:69%"><i aria-hidden="true"></i><span>room</span></span></div><p class="dest">9.6 GB free of 31.3 GB, above the 1.0 GB devhq keeps free.</p>');
    // S3: no row, and no "unknown" paragraph, for a machine devhq never starts on.
    expect(html).not.toContain("<b>win-desk</b>");
    expect(html).not.toContain("<b>thinkpad</b>");
    expect(html.match(/<div class="room-h">/g)?.length).toBe(1);
    expect(html).toContain('<p class="dest pad-l">devhq starts agents on devbox only.</p>');
    expect(html).not.toMatch(/fuel/i);
    const low = decideMemoryGate({ machine: null, reading: { freeMb: 500, totalMb: 32_000 }, thresholdMb: 1024, users: [{ pid: 1, name: "bun", rssMb: 2048, service: { workspace: "/ws/app/1", service: "web" } }] });
    const lowHtml = roomRegion(view(inputs(harbour(), { memory: new Map([["devbox", low]]) }))).text;
    expect(lowHtml).toContain('<span class="gauge high" style="--v:98%"><i aria-hidden="true"></i><span><b>low memory</b></span></span>');
    expect(lowHtml).toContain('Holding the most: web in <span class="typed">1</span> (2.0 GB).');
  });

  test("a pier: name, home or not, in reach or not; each berth a row: its Vessel, its title to Peek, its state line, its chat as W21's quiet link; track it to Peek's fold", () => {
    const html = piersRegion(view()).text;
    expect(html).toContain('<header><h3 id="pier-devbox">devbox</h3><span>home</span><span>in reach</span></header>');
    expect(html).toContain('<span class="v sail" aria-hidden="true"><span class="art"><svg aria-hidden="true"><use href="#b-sail"/></svg><span class="h" aria-hidden="true">C</span></span></span>');
    expect(html).toContain('<p class="b-title"><a href="/run/acme-1">Ready list in the Chart</a></p>');
    expect(html).toMatch(/<p class="b-who">claude · <button type="button" class="word" popovertarget="w-fl-run-1"><span class="sw go">sailing<\/span><\/button>/);
    // S4-G: its ticket's slug links to the ticket's page as a dedicated badge beside its title.
    expect(html).toContain('<a class="b-ticket typed" href="/t/acme-1">acme-1</a>');
    // W21 as a quiet link (FL2): no chat link, a terminal devhq can type into: "open its terminal", right-aligned in .berth-acts.
    expect(html).toContain('<div class="berth-acts"><a class="lnk" href="/run/acme-1#screen">open its terminal</a></div>');
    // Started by hand, on no ticket, on another machine: compact tag, and "track it" leads to Peek's fold.
    expect(html).toContain('<p class="b-title"><a href="/run/thinkpad%2Ft9">/home/me/spike</a></p>');
    expect(html).toContain('<a class="lnk" href="/run/thinkpad%2Ft9?track=1#track">track it</a>');
    // FL2: nothing on a berth is solid; no free berth is drawn.
    expect(html).not.toContain('class="btn');
    expect(html).not.toMatch(/free berth|dashed/i);
    expect(html.match(/<span class="b-tag" title="Started by hand, outside devhq\.">by hand<\/span>/g)?.length).toBe(2);
    // Services, with their URLs, on home only.
    expect(html).toContain('<span class="typed">acme-1</span> <span class="svc">web <a class="typed" href="https://web.acme-1.dev.localhost" target="_blank" rel="noopener noreferrer">https://web.acme-1.dev.localhost</a></span>');
    expect(html.match(/<div class="svcs">/g)?.length).toBe(1);
  });

  test("a berth on no ticket with a name of its own is titled by it, its folder beside its harness; with none, its folder is its title", () => {
    const f = harbour();
    f.terminals = f.terminals.map((t) => (t.facts.ref.id === "t8" ? { ...t, facts: { ...t.facts, name: "UX triage bottleneck" } } : t));
    const html = piersRegion(view(inputs(f))).text;
    expect(html).toContain('<p class="b-title"><a href="/run/t8">UX triage bottleneck</a></p>');
    expect(html).toMatch(/<p class="b-who">claude in \/home\/me\/notes · <button type="button" class="word" popovertarget="w-fl-hc-t8">/);
    expect(html).toContain('<p class="b-title"><a href="/run/thinkpad%2Ft9">/home/me/spike</a></p>');
    expect(html).toMatch(/<p class="b-who">claude · <button type="button" class="word" popovertarget="w-fl-hc-thinkpad-t9">/);
  });

  test("1.4, F10: a machine out of reach is drawn in outline with a line, and no banner says so", () => {
    const v = view();
    const html = piersRegion(v).text;
    expect(html).toContain('<section class="pier far" aria-labelledby="pier-win-desk">');
    expect(html).toContain('<p class="pier-line">win-desk out of reach. Its sessions read no report until it answers. See why with Herdr\'s command:</p><code class="cmd">hc machine ls</code>');
    expect(html).toContain('<li class="berth far" data-key="b-run:2">');
    expect(html).toContain('<span class="v far" aria-hidden="true">');
    expect(html).toContain("no report, its machine out of reach");
    expect(bannersRegion(v.frame, "fleet.banners", NOW).text).not.toContain("win-desk");
    expect(fleetPage(v)).not.toMatch(/class="banner"[^>]*>[^<]*<p>[^<]*win-desk/);
  });

  test("a machine without devhq: can run agents, not workspaces, and doctor's command, said once above the first of them (P1-10)", () => {
    const html = piersRegion(view()).text;
    expect(html).toContain('<section class="pier away" aria-labelledby="pier-thinkpad">');
    const note = '<div class="pier-note"><p class="pier-line">Every machine but devbox can run agents, not workspaces: devhq makes those on devbox. Start one there in Herdr, then Track it here. Doctor checks Herdr\'s machines:</p><code class="cmd">devhq doctor</code></div>';
    expect(html).toContain(note);
    expect(html.indexOf(note)).toBeGreaterThan(html.indexOf('aria-labelledby="pier-devbox"'));
    expect(html.indexOf(note)).toBeLessThan(html.indexOf('aria-labelledby="pier-thinkpad"'));
    // Three machines away from home, and still said once.
    const more = harbour({ sources: [...harbour().sources, { backend: "hc", machine: "alpha-box", reach: "reachable", why: null }] });
    const three = piersRegion(view(inputs(more))).text;
    expect(three).toContain('aria-labelledby="pier-alpha-box"');
    expect(three.match(/can run agents, not workspaces/g)?.length).toBe(1);
    expect(three.match(/devhq doctor/g)?.length).toBe(1);
  });

  test("with home and machines out of reach alone, no note: each far pier says why on its own line", () => {
    const f = harbour({ sources: harbour().sources.filter((s) => s.machine !== "thinkpad"), terminals: harbour().terminals.filter((t) => t.facts.ref.machine !== "thinkpad") });
    const html = piersRegion(view(inputs(f))).text;
    expect(html).not.toContain("pier-note");
    expect(html).toContain("win-desk out of reach.");
  });

  test("P1-10: a pier lists what needs him first, then what is at work, then what is idle, whoever started it", () => {
    const f = harbour();
    // Started by hand in a folder that sorts last, and blocked on him: it still heads home's pier.
    f.terminals.push(listed(claudeTerminal({ id: "t7", cwd: "/home/me/zz", status: "blocked", blockedKind: "question", message: "answer: Keep it? (Yes · No)", statusAt: minutesAgo(2) })));
    const berths = fleetOf(inputs(f)).piers[0].berths.map((b) => [b.boat.ticket ?? b.boat.session.folder, b.boat.word]);
    expect(berths).toEqual([
      ["/home/me/zz", "blocked"],
      ["acme-1", "sailing"],
      ["/home/me/notes", "anchored"],
    ]);
  });

  test("an empty pier says so; Herdr's machines unknown is a line, not nothing", () => {
    const f = harbour({ terminals: [], runs: [], unanswered: [{ source: "machines", why: "timeout" }] });
    const html = piersRegion(view(inputs(f))).text;
    expect(html).toContain('<p class="dest pier-line">No agents here.</p>');
    expect(html).toContain("Herdr's other machines are unknown: devhq couldn't ask which are connected.");
  });

});

describe("Launch (F1, W27, 03-reply #2)", () => {
  test("a form that posts to agent.start with scripts off: the ready queue, each harness with its fuel, the unavailable one kept with why, each machine", () => {
    const html = launchRegion(view()).text;
    expect(html).toContain('<form method="post" action="/fleet/launch" class="launch-form">');
    expect(html).toContain('<select id="l-ticket" name="ticket" required><option value="acme-3" selected>acme-3 · Map key fits a phone · app</option><option value="acme-7">acme-7 · Recipe scaling · hearth</option></select>');
    expect(html).toContain('<option value="claude" selected>claude · 86% of 5 h</option><option value="codex">codex · fuel unknown</option>');
    expect(html).toContain("<option value=\"pi\" disabled>pi · can&#39;t start: pi isn&#39;t on the login PATH on devbox</option>");
    // agy keeps no store (F9: no figure) and isn't checked yet (never refused for it).
    expect(html).toContain('<option value="agy">agy</option>');
    // Home is named too (agent.start takes its name for none); the others are kept, each saying why a start can't go there.
    expect(html).toContain('<select id="l-on" name="on" required><option value="devbox" selected>devbox · home</option><option value="thinkpad" disabled>thinkpad · can run agents, not workspaces</option><option value="win-desk" disabled>win-desk · out of reach</option></select>');
    expect(html).toContain('<button type="submit" class="btn">Start an agent</button>');
  });

  test("W27's line and the command follow the selects through the stylesheet: a part for each choice, a rule for each ticket", () => {
    const html = launchRegion(view()).text;
    expect(html).toContain('<p class="dest"><span class="for-h" data-h="claude">claude</span><span class="for-h" data-h="codex">codex</span><span class="for-h" data-h="pi">pi</span><span class="for-h" data-h="agy">agy</span> on devbox · asks before it acts</p>');
    expect(html).toContain('<code class="cmd">devhq start <span class="for-t" data-t="acme-3">acme-3</span><span class="for-t" data-t="acme-7">acme-7</span> --harness <span class="for-h" data-h="claude">claude</span>');
    expect(html).toContain('<style>.launch-form:has(#l-ticket option[value="acme-3"]:checked) .for-t[data-t="acme-3"]{display:inline}');
  });

  test("a refusal from a post without the script is the line beneath it; a device that can't change anything is offered pairing; no ready ticket, no form (N2)", () => {
    const refused = launchRegion(view(inputs(), { flash: { kind: "failed", card: null, why: "Not starting claude on acme-3: only 500 MB free." } })).text;
    expect(refused).toContain('<p class="err" role="alert">Not starting claude on acme-3: only 500 MB free.</p>');
    const unpaired = launchRegion(view(inputs(), { frame: { ...FRAME, canChange: false } })).text;
    expect(unpaired).toContain('<a class="btn ghost" href="/pair">Pair this device</a>');
    expect(unpaired).not.toContain('type="submit"');
    const none = launchRegion(view(inputs(harbour(), { ready: [] }))).text;
    expect(none).not.toContain("<form");
    expect(none).toContain("No ticket is ready to start. One is ready once you mark it Ready and what it waits on is done.");
  });

  test("after its redirect the page says what started", () => {
    expect(fleetPage(view(inputs(), { flash: { kind: "started", ticket: "acme-3", harness: "codex", resumed: false } }))).toContain('<div class="toast" id="toast" role="status"><span>Started codex on acme-3.</span></div>');
  });
});

describe("the page", () => {
  test("P1-15: the tab names Fleet after the count", () => {
    expect(fleetPage(view())).toContain("<title>(1) Fleet · devhq</title>");
  });

  test("phone order is document order (R9, 2.3 as amended): fuel, room, Launch, piers; one h1; every region live; no crossing paths (#44)", () => {
    const html = fleetPage(view());
    const order = ["fleet.banners", "fleet.fuel", "fleet.room", "fleet.launch", "fleet.piers"].map((r) => html.indexOf(`data-region="${r}"`));
    expect(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1]))).toBe(true);
    expect(html.match(/<h1>/g)?.length).toBe(1);
    expect(html).toContain("<h1>Fleet</h1>");
    expect(html).not.toMatch(/crossing|Crossing/);
  });

  test("F5, F11: three page links, Fleet current, in the top bar and the bottom bar; Settings only in the top bar", () => {
    const html = fleetPage(view());
    expect(html).toContain('<nav aria-label="Pages"><a class="navlink" href="/">Deck</a><a class="navlink" href="/chart">Chart</a><a class="navlink" href="/fleet" aria-current="page">Fleet</a></nav>');
    expect(html).toContain('<nav class="tabs" aria-label="Pages"><a class="" href="/">Deck</a><a class="" href="/chart">Chart</a><a class="" href="/fleet" aria-current="page">Fleet</a></nav>');
    const top = /<header class="top">(.*?)<\/header>/s.exec(html)![1];
    expect(top).toMatch(/<\/nav>\s*<button type="button" class="find" data-palette-open hidden[^>]*>.*?<\/button>\s*<a class="util" href="\/settings\/config"/s);
  });

  test("Y9: no sentence says hc; hc is only inside a command", () => {
    expect(hcInSentences(fleetPage(view()))).toEqual([]);
  });

  test("N1: nothing on it sends text or keys to a session: its one post is Launch's, to agent.start", () => {
    const html = fleetPage(view());
    expect([...html.matchAll(/<form[^>]*action="([^"]*)"/g)].map((m) => m[1])).toEqual(["/fleet/launch"]);
  });

  test("FL2, K4: Fleet's one solid button is Start an agent", () => {
    const html = fleetPage(view());
    const solid = [...html.matchAll(/<(?:a|button)[^>]*class="btn"[^>]*>([^<]*)</g)].map((m) => m[1]);
    expect(solid).toEqual(["Start an agent"]);
  });
});

describe("devhq fleet's text", () => {
  test("fuel, room, a pier per machine with its sessions and Track it's command, and what Launch would start", () => {
    const lines = fleetText(fleetOf(inputs())).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
    const text = lines.join("\n");
    expect(text).toContain("Fuel\n  claude  86% of 5 h, resets in 1 h 10 · 41% of the week, resets in 2 d\n  codex   unknown");
    expect(text).toContain("  devbox  room: 9.6 GB free of 31.3 GB, above the 1.0 GB devhq keeps free.\n  devhq starts agents on devbox only.");
    expect(text).not.toContain("win-desk    unknown");
    expect(text).toContain("win-desk  out of reach: its sessions read no report until it answers. See why: hc machine ls");
    expect(text).toContain("thinkpad  can run agents, not workspaces");
    expect(text).toContain("started by hand; track it: devhq adopt thinkpad/t9 <ticket>");
    expect(text).toContain("  acme-1: web https://web.acme-1.dev.localhost");
    expect(text).not.toContain("Crossing paths");
    expect(text).toContain("  devhq start acme-3 --harness claude");
    expect(text).toContain("  pi      can't start: pi isn't on the login PATH on devbox");
  });
});

// ── The S4-C review (impl/review-s4c-gemini.txt) ────────────────────────────

describe("fuel never contradicts itself (review #5)", () => {
  test("a known week beside an unknown 5-hour window: Fuel and Launch both show the week, and nothing refuses it", () => {
    const i = inputs(harbour({ fuel: [{ harness: "codex", reading: { fiveHour: null, week: { usedPct: 58, resetsAt: NOW + 50 * HOUR }, at: minutesAgo(2) } }] }));
    const f = fleetOf(i);
    expect(f.fuel.map((g) => [g.harness, g.known, g.fiveHour, g.week?.usedPct])).toEqual([["codex", true, null, 58]]);
    expect(f.launch.harnesses.find((h) => h.harness === "codex")!.refused).toBeNull();
    expect(launchRegion(view(i)).text).toContain('<option value="codex">codex · 58% of the week</option>');
  });
});

describe("Launch with nothing it can start (review #8)", () => {
  test("every harness refused: none is chosen, Start is disabled with why, and no default is posted", () => {
    const none: HarnessAvailability[] = ["claude", "codex", "pi", "agy"].map((harness) => ({ harness, answer: { ok: false, why: `${harness} isn't on the login PATH on devbox` } }) as HarnessAvailability);
    const i = inputs(harbour(), { availability: none });
    expect(fleetOf(i).launch.chosen.harness).toBeNull();
    const html = launchRegion(view(i)).text;
    expect(html).toContain('<button type="submit" class="btn" disabled>Start an agent</button>');
    expect(html).toContain("No harness can start now: each says why in its list.");
    expect(html).toContain('<option value="" selected disabled>None can start now</option>');
    expect(html).not.toContain("--harness");
    expect(fleetText(fleetOf(i)).join("\n")).not.toContain("devhq start acme-3");
  });

  test("home out of reach: no machine can take a start, and Start is disabled", () => {
    const f = harbour({ sources: [{ backend: "hc", machine: null, reach: "out-of-reach", why: "x" }] });
    const i = inputs(f);
    expect(fleetOf(i).launch.chosen.machine).toBeNull();
    expect(launchRegion(view(i)).text).toContain("No machine can take a start now: each says why in its list.");
  });
});

describe("a refusal keeps his choices, with scripts off (review #6)", () => {
  test("the redirect's ticket, harness and machine are chosen again, and the refusal is said though no ticket is ready now", () => {
    const failed = { kind: "failed" as const, card: null, why: "Not starting codex on acme-7: only 500 MB free." };
    const html = launchRegion(view(inputs(), { flash: failed, asked: { ticket: "acme-7", harness: "codex", on: "devbox" } })).text;
    expect(html).toContain('<option value="acme-7" selected>');
    expect(html).toContain('<option value="codex" selected>');
    expect(html).toContain('<p class="err" role="alert">Not starting codex on acme-7: only 500 MB free.</p>');
    const empty = launchRegion(view(inputs(harbour(), { ready: [] }), { flash: { ...failed, why: "acme-7 already has a live run." }, asked: { ticket: "acme-7" } })).text;
    expect(empty).toContain('<p class="err" role="alert">acme-7 already has a live run.</p>');
  });
});

describe("devhq fleet's text (review #11)", () => {
  test("a machine out of reach is said with Herdr's command, never hc in a sentence", () => {
    const f = harbour({ sources: [{ backend: "hc", machine: null, reach: "reachable", why: null }, { backend: "hc", machine: "win-desk", reach: "out-of-reach", why: "hc doesn't know the machine win-desk" }] });
    const text = fleetText(fleetOf(inputs(f))).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
    expect(text.find((l) => l.startsWith("win-desk"))).toBe("win-desk  out of reach: its sessions read no report until it answers. See why: hc machine ls");
    expect(text.filter((l) => /\bhc\b/.test(l.replace(/hc machine ls|devhq adopt \S+/g, "")))).toEqual([]);
  });
});
