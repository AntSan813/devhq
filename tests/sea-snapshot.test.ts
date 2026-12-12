/**
 * The sea's shared model (acme-192): the tiers the Deck draws and the
 * Chrome Side Panel's Sea tab reads as one payload, and the machine icons
 * both show.
 */
import { describe, expect, test } from "bun:test";
import { PROJECT_LABEL, RUN_LABEL } from "../src/core/agents/terminal";
import { machineIconKind, machineTitle, MACHINE_ICON_PATHS } from "../src/core/machine-icon";
import { deck } from "../src/core/needs";
import { buildSeaSnapshot, projectChartHref, seaThreadCounts, seaTiers } from "../src/core/sea-snapshot";
import { claudeTerminal, facts, listed, minutesAgo, run, terminal, ticket } from "./deck-fixtures";

describe("machineIconKind: one picture per kind of machine", () => {
  test("home is home whatever its name; a remote one is read from its name, else a plain remote machine", () => {
    expect(machineIconKind("win-desk", true)).toBe("home");
    expect(machineIconKind("dev-server", true)).toBe("home");
    expect(machineIconKind("win-desk", false)).toBe("windows");
    expect(machineIconKind("WSL-desk", false)).toBe("windows");
    expect(machineIconKind("ubuntu-laptop", false)).toBe("linux");
    expect(machineIconKind("thinkpad-x1", false)).toBe("linux");
    expect(machineIconKind("proxmox", false)).toBe("server");
    expect(machineIconKind("build-server", false)).toBe("server");
    expect(machineIconKind("alpha", false)).toBe("remote");
  });

  test("the hover text names the machine and what it is; every kind has a path", () => {
    expect(machineTitle("ubuntu-laptop", false)).toBe("ubuntu-laptop (Linux machine over SSH)");
    expect(machineTitle("dev-server", true)).toBe("dev-server (home machine)");
    for (const kind of ["home", "server", "windows", "linux", "remote"] as const) expect(MACHINE_ICON_PATHS[kind]).toMatch(/^M[\d.]/);
  });
});

/** devhq's tickets with a sailing run, an idle chat mapped to devhq, an idle loose chat, and a remote one. */
function harbourFacts() {
  return facts({
    projects: [{ name: "devhq", repo: "/repos/devhq" }],
    tickets: [
      ticket({ id: 1, project: "devhq", status: "in_progress", title: "Deck nautical blend", updated_at: minutesAgo(3) }),
      ticket({ id: 2, project: "devhq", status: "in_review", title: "Machine icons", updated_at: minutesAgo(9) }),
      ticket({ id: 3, project: "devhq", status: "inbox", title: "Someday" }),
      ticket({ id: 4, project: "devhq", status: "done", title: "Shipped", updated_at: minutesAgo(30) }),
    ],
    runs: [run({ id: 1, ticket_id: 1, project: "devhq", terminal_id: "t1", folder: "/ws/devhq/1", launch_id: "L1" })],
    sources: [
      { backend: "hc", machine: null, reach: "reachable", why: null },
      { backend: "hc", machine: "thinkpad", reach: "reachable", why: null },
    ],
    terminals: [
      listed(claudeTerminal({ id: "t1", cwd: "/ws/devhq/1", status: "working", statusAt: minutesAgo(4), turn: 7, labels: { [RUN_LABEL]: "L1" } })),
      listed(claudeTerminal({ id: "t2", cwd: "/home/me", status: "idle", statusAt: minutesAgo(20), name: "Mapped chat", labels: { [PROJECT_LABEL]: "devhq" } })),
      listed(claudeTerminal({ id: "t3", cwd: "/home/me/notes", status: "idle", statusAt: minutesAgo(90), name: "Loose chat" })),
      listed(terminal({ id: "t4", machine: "thinkpad", cwd: "/home/x", app: "antigravity", status: "idle", statusAt: minutesAgo(120), name: "Remote chat" })),
    ],
  });
}

describe("seaTiers and buildSeaSnapshot", () => {
  test("Live Now holds the sailing run; the mapped chat sails its project's card; loose idle chats wait in the Harbor", () => {
    const f = harbourFacts();
    const tiers = seaTiers(deck(f).sea);
    expect(tiers.live.map((e) => e.boat.session.key)).toEqual(["run:1"]);
    expect(tiers.live[0].stage).toBe("in_progress");
    expect(tiers.projects.map((r) => r.key)).toEqual(["project:devhq"]);
    expect(tiers.projects[0].boats.map((b) => b.session.key)).toEqual(["hc:t2"]);
    expect(tiers.harbor.map((e) => e.boat.session.key).sort()).toEqual(["hc:t3", "hc:thinkpad/t4"]);
  });

  test("the snapshot: summary, Live Now, project cards with counts, active tickets, boats and threads, Harbor, and the projects to map to", () => {
    const f = harbourFacts();
    const d = deck(f);
    const routeThreads = seaThreadCounts(
      [
        { ticketSlug: "acme-1", sessionId: null, status: "open" },
        { ticketSlug: "acme-2", sessionId: null, status: "done" },
        { ticketSlug: null, sessionId: "hc:t2", status: "acknowledged" },
      ],
      f.tickets,
      d.sea,
    );
    const snap = buildSeaSnapshot({ deck: d, routeThreads, projects: ["meal-plan", "devhq"], now: f.now });

    expect(snap.at).toBe(f.now);
    expect(snap.summary).toEqual({ waiting: d.counts.waiting, sailing: d.counts.sailing, anchored: d.counts.anchored, shippedToday: 1 });
    expect(snap.availableProjects).toEqual(["devhq", "meal-plan"]);

    expect(snap.liveNow).toEqual([
      {
        key: "run:1",
        target: "t1",
        name: "Deck nautical blend",
        project: "devhq",
        harness: "claude",
        letter: "C",
        machine: "devbox",
        machineIconKind: "home",
        machineTitle: "devbox (home machine)",
        isHome: true,
        status: "sailing",
        attention: false,
        role: null,
        ticketSlug: "acme-1",
        ticketTitle: "Deck nautical blend",
        turns: 7,
        ageLabel: "4m",
        message: null,
        outOfReach: false,
        canMapProject: false,
      },
    ]);

    expect(snap.projects).toHaveLength(1);
    expect(snap.projects[0]).toMatchObject({
      key: "project:devhq",
      slug: "devhq",
      name: "devhq",
      chartHref: "/chart?project=devhq",
      counts: { todo: 1, ready: 0, inProgress: 1, inReview: 1, blocked: 0, doneToday: 1 },
      activeTickets: [
        { slug: "acme-1", title: "Deck nautical blend", status: "in_progress", waiting: 0 },
        { slug: "acme-2", title: "Machine icons", status: "in_review", waiting: 0 },
      ],
      activeBoats: [{ key: "run:1", name: "Deck nautical blend", status: "sailing", stage: "in_progress", harness: "claude", letter: "C" }],
      threadCount: 3,
      readyThreadCount: 1,
    });
    // A project's name is written into its Chart link encoded, so one with an & stays one filter.
    expect(projectChartHref("meal plan&co")).toBe("/chart?project=meal%20plan%26co");

    // Harbor: the loose chat on home can be mapped; the remote one too (both are live Herdr chats on no ticket).
    const harbor = new Map(snap.harbor.map((h) => [h.key, h]));
    expect(harbor.get("hc:t3")).toMatchObject({ target: "t3", name: "Loose chat", project: null, status: "anchored", machineIconKind: "home", canMapProject: true, ageLabel: "1h" });
    expect(harbor.get("hc:thinkpad/t4")).toMatchObject({
      target: "thinkpad/t4",
      harness: "agy",
      letter: "A",
      machine: "thinkpad",
      machineIconKind: "linux",
      machineTitle: "thinkpad (Linux machine over SSH)",
      isHome: false,
      canMapProject: true,
    });
    // The snapshot is plain data: it survives JSON as it is, for the WebSocket.
    expect(JSON.parse(JSON.stringify(snap))).toEqual(snap);
  });
});
