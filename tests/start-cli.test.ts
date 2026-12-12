/**
 * `devhq start`, `stop`, `resume` and `ticket ready` through the command
 * line, each a real devhq process against a temp HOME, a real project in a
 * temp git repo, and the stand-ins: hc records what it is asked to run and
 * runs nothing, and the claude `available()` finds is the stand-in, on a
 * login PATH this test's login shell gives.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "fs";
import { join, resolve } from "path";
import { LAUNCH_LINES } from "../src/core/agents/harness";
import { resetDbPath } from "../src/core/db";
import { getRun, liveRunOfTicket, recordHarnessSession, runsOfTicket } from "../src/core/ledger/runs";
import { getTicketBySlug } from "../src/core/tickets";
import { resetUserConfigPath } from "../src/core/user-config";
import { agentRig as rig, inLedger, jsonLine, live } from "./agent-rig";
import { stripAnsi } from "./e2e-helpers";
import { cleanupTmpDirs } from "./helpers";
import { eventually } from "./standins";
import { programOf } from "./standins/hc";

const ENTRY = resolve(import.meta.dir, "..", "src", "index.ts");

const children: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
  for (const c of children.splice(0)) {
    c.kill("SIGKILL");
    await c.exited;
  }
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});


describe("devhq start", () => {
  test("starts claude on the ticket in its new workspace, and says where, what it was told, and what's next", () => {
    const r = rig();
    const slug = r.ticket("Weekly planner: drag recipes onto days");
    const started = r.run(["start", slug]);
    expect(started.status).toBe(0);
    const out = stripAnsi(started.stdout);
    expect(out).toContain(`✓ Workspace ${slug} on `);
    expect(out).toContain("(app, 1 repo), made now");
    expect(out).toContain(`web   https://web.${slug}.dev.localhost`);
    expect(out).toContain(`✓ claude started as t1. It was told: "${LAUNCH_LINES.kickoff}"`);
    expect(out).toContain("fuel: claude unknown");
    expect(out).toContain(`devhq open ${slug}`);
    expect(out).toContain(`devhq peek ${slug}`);
    expect(out).toContain("hc attach t1");

    const [term] = live(r.standins);
    expect(term.labels["devhq.ticket"]).toBe(slug);
    expect(term.labels.where).toBe("app / Weekly planner: drag recipes onto days");
    expect(programOf(term.argv).at(-1)).toBe(LAUNCH_LINES.kickoff);
    const ticket = inLedger(r.e, () => getTicketBySlug(slug)!);
    const run = inLedger(r.e, () => liveRunOfTicket(ticket.id)!);
    expect(run).toMatchObject({ terminal_id: "t1", machine: null, harness: "claude", trust: "ask" });
    expect(term.labels["devhq.run"]).toBe(run.launch_id!);
  });

  test("--json prints one line with the run, its workspace and its terminal, the text on stderr", () => {
    const r = rig();
    const slug = r.ticket("A");
    const started = r.run(["start", slug, "--json", "--no-kickoff", "--trust", "auto"]);
    expect(started.status).toBe(0);
    const j = jsonLine(started);
    expect(j).toMatchObject({ ok: true, terminal: "t1", told: null, harness: "claude", ticket: { slug }, workspace: { made: true, branch: slug } });
    expect(j.run.trust).toBe("auto");
    expect(stripAnsi(started.stderr)).toContain("It opened idle and was told nothing");
  });

  test("two starts at once, in two processes: one wins, and the other is refused naming the run that holds the ticket", async () => {
    const r = rig();
    const slug = r.ticket("Raced");
    const spawn = () =>
      Bun.spawn(["bun", "run", ENTRY, "start", slug, "--json"], {
        cwd: r.e.home,
        env: { ...process.env, ...r.env, HOME: r.e.home, DEVHQ_HOME: r.e.home },
        stdout: "pipe",
        stderr: "pipe",
      });
    const procs = [spawn(), spawn()];
    const results = await Promise.all(procs.map(async (p) => ({ code: await p.exited, out: await new Response(p.stdout).text() })));
    const won = results.filter((x) => x.code === 0);
    const lost = results.filter((x) => x.code !== 0);
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    const winner = JSON.parse(won[0].out).run;
    const refusal = JSON.parse(lost[0].out);
    expect(refusal.error.code).toBe("RUN_CLAIMED");
    expect(refusal.error.message).toContain(`#${winner.id}`);
    expect(live(r.standins)).toHaveLength(1);
  });

  test("a refusal leaves no live run, says why, and exits 1", () => {
    const r = rig();
    const slug = r.ticket("Not here");
    const refused = r.run(["start", slug, "--harness", "pi", "--json"]);
    expect(refused.status).toBe(1);
    expect(jsonLine(refused).error).toMatchObject({ code: "HARNESS_UNAVAILABLE" });
    const ticket = inLedger(r.e, () => getTicketBySlug(slug)!);
    expect(inLedger(r.e, () => runsOfTicket(ticket.id).map((x) => x.end_reason))).toEqual(["failed"]);
    expect(live(r.standins)).toEqual([]);
  });
});

describe("fuel never stops a start (acme-169)", () => {
  test("its week at 97%: devhq start starts, and its report gives both windows as every page does; --force-high-usage is no flag any more", () => {
    const r = rig();
    const slug = r.ticket("Over the week");
    const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
    writeFileSync(
      join(r.e.home, ".claude.json"),
      JSON.stringify({ cachedUsageUtilization: { fetchedAtMs: Date.now() - 60_000, utilization: { five_hour: { utilization: 12, resets_at: iso(3_600_000) }, seven_day: { utilization: 97, resets_at: iso(2 * 86_400_000) } } } }),
    );
    const flagged = r.run(["start", slug, "--force-high-usage", "--json"]);
    expect(flagged.status).not.toBe(0);
    expect(jsonLine(flagged).error).toMatchObject({ code: "USAGE" });
    expect(jsonLine(flagged).error.message).toContain("--force-high-usage");
    expect(live(r.standins)).toEqual([]);

    const started = r.run(["start", slug]);
    expect(started.status).toBe(0);
    const out = stripAnsi(started.stdout);
    expect(out).toMatch(/^ {4}fuel: claude 12% of 5 h, resets in [^·\n]+ · 97% of the week, resets in [^\n]+$/m);
    expect(out).not.toMatch(/devhq (stops|warns)|--force-high-usage/);
    expect(live(r.standins)).toHaveLength(1);
  });
});

describe("devhq stop and resume", () => {
  test("stop kills its terminal and ends the run; again is nothing to stop; resume carries on its conversation", () => {
    const r = rig();
    const slug = r.ticket("Stop and go");
    expect(r.run(["start", slug]).status).toBe(0);
    const ticket = inLedger(r.e, () => getTicketBySlug(slug)!);
    const first = inLedger(r.e, () => liveRunOfTicket(ticket.id)!);
    // Its SessionStart hook would have reported this.
    expect(inLedger(r.e, () => recordHarnessSession(first.launch_id!, "claude", "S-77", { switched: false }))).toBe(true);

    const stopped = r.run(["stop", slug]);
    expect(stopped.status).toBe(0);
    expect(stripAnsi(stopped.stdout)).toContain(`✓ Stopped claude on ${slug}: killed t1 and everything running in it. Run #${first.id} ended.`);
    expect(stripAnsi(stopped.stdout)).toContain(`devhq resume ${slug} carries on its conversation.`);
    expect(r.standins.hc().terminals[0]).toMatchObject({ state: "finished", reason: "killed" });
    expect(inLedger(r.e, () => getRun(first.id)!.end_reason)).toBe("stopped");

    const again = r.run(["stop", slug, "--json"]);
    expect(again.status).toBe(0);
    expect(jsonLine(again)).toMatchObject({ ok: true, ended: false, killed: null });

    const resumed = r.run(["resume", slug]);
    expect(resumed.status).toBe(0);
    expect(stripAnsi(resumed.stdout)).toContain(`✓ claude carries on run #${first.id}'s conversation as t2. It was told: "${LAUNCH_LINES.resume}"`);
    const program = programOf(live(r.standins)[0].argv);
    expect(program).toEqual(expect.arrayContaining(["--resume", "S-77"]));
    expect(program.at(-1)).toBe(LAUNCH_LINES.resume);
  });

  test("resume with no known conversation says so, and how to start afresh", () => {
    const r = rig();
    const slug = r.ticket("Never started");
    const refused = r.run(["resume", slug]);
    expect(refused.status).toBe(1);
    const said = stripAnsi(refused.stderr + refused.stdout);
    expect(said).toContain(`devhq has no record of a conversation on ${slug} to carry on.`);
    expect(said).toContain(`devhq start ${slug} starts afresh.`);
  });
});

describe("the ready queue", () => {
  test("ticket ready lists what is ready, oldest first, and start --next starts the first", () => {
    const r = rig();
    r.ticket("Inbox, not ready");
    const first = r.ticket("First ready", "refined");
    const second = r.ticket("Second ready", "refined");
    const listed = stripAnsi(r.run(["ticket", "ready"]).stdout);
    expect(listed.indexOf(first)).toBeGreaterThanOrEqual(0);
    expect(listed.indexOf(first)).toBeLessThan(listed.indexOf(second));
    expect(listed).toContain(`devhq start --next starts ${first}, the first.`);
    expect(jsonLine(r.run(["ticket", "ready", "--json"])).tickets.map((t: { slug: string }) => t.slug)).toEqual([first, second]);

    const next = r.run(["start", "--next", "--json"]);
    expect(next.status).toBe(0);
    expect(jsonLine(next).ticket.slug).toBe(first);
    expect(jsonLine(r.run(["ticket", "ready", "--json"])).tickets.map((t: { slug: string }) => t.slug)).toEqual([second]);
    // The rest of `devhq ticket` is still v1's.
    expect(r.run(["ticket", "list"]).status).toBe(0);
  });
});

describe("the web actions, end to end", () => {
  test("Start from the Chart, Stop from Peek with two presses, and Resume from a Died card, each a form post through the guard", async () => {
    const r = rig();
    const slug = r.ticket("From the phone");
    const ticket = inLedger(r.e, () => getTicketBySlug(slug)!);
    const port = 20000 + Math.floor(Math.random() * 9000);
    const server = Bun.spawn(["bun", "run", ENTRY, "ui", "--port", String(port)], { env: { ...process.env, ...r.env, HOME: r.e.home, DEVHQ_HOME: r.e.home }, stdout: "pipe", stderr: "pipe" });
    children.push(server);
    let out = "";
    void (async () => {
      for await (const chunk of server.stdout) out += new TextDecoder().decode(chunk);
    })();
    expect(await eventually(() => out.includes("Serving the pages"), 15_000)).toBe(true);
    const base = `http://127.0.0.1:${port}`;
    const form = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
      fetch(base + path, {
        method: "POST",
        redirect: "manual",
        headers: { origin: base, "content-type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams(fields).toString(),
      });

    // The Chart offers it; another site can't start one.
    expect(await (await fetch(`${base}/chart`)).text()).toContain(`action="/start/${slug}"`);
    expect((await form(`/start/${slug}`, { back: "chart" }, { origin: "https://evil.example" })).status).toBe(403);
    expect(live(r.standins)).toEqual([]);

    // Start, from the Chart: back to the view it was pressed on (its address), the agent running.
    const started = await form(`/start/${slug}`, { back: "/chart/view/1" });
    expect([started.status, started.headers.get("location")]).toEqual([303, "/chart/view/1"]);
    expect(live(r.standins).map((t) => t.labels["devhq.ticket"])).toEqual([slug]);
    const first = inLedger(r.e, () => liveRunOfTicket(ticket.id)!);
    inLedger(r.e, () => recordHarnessSession(first.launch_id!, "claude", "S-1", { switched: false }));

    // Stop, from Peek: the first press only asks, with the server's token; the second, bringing it, stops it, its whole terminal.
    expect(await (await fetch(`${base}/run/${slug}`)).text()).toContain(`action="/stop/${slug}" data-confirm="Press again to stop"><input type="hidden" name="run" value="${first.id}">`);
    expect((await form(`/stop/${slug}`, { sure: "1", run: String(first.id) })).status).toBe(303);
    const asked = new URL((await form(`/stop/${slug}`, { run: String(first.id) })).headers.get("location")!, base);
    expect(asked.pathname).toBe(`/run/${slug}`);
    expect(await (await fetch(`${base}${asked.pathname}${asked.search}`)).text()).toContain("Press again to stop</button>");
    expect(live(r.standins)).toHaveLength(1);
    const stopped = await form(`/stop/${slug}`, { run: String(first.id), token: asked.searchParams.get("stop")! });
    expect(stopped.headers.get("location")).toBe(`/run/${slug}`);
    expect(live(r.standins)).toEqual([]);
    expect(inLedger(r.e, () => getRun(first.id)!.end_reason)).toBe("stopped");

    // Peek, the agent gone, offers Resume; as the page's script posts it (JSON), it carries the conversation on.
    expect(await (await fetch(`${base}/run/${slug}`)).text()).toContain(`action="/resume/${slug}"`);
    const resumed = await form(`/resume/${slug}`, { back: "peek" }, { accept: "application/json" });
    expect(await resumed.json()).toMatchObject({ ok: true, toast: `Resumed claude on ${slug}.`, undo: null });
    expect(programOf(live(r.standins)[0].argv)).toEqual(expect.arrayContaining(["--resume", "S-1"]));

    // Its terminal lost (not a restart): a Died card whose move is Resume, and it resumes.
    const second = inLedger(r.e, () => liveRunOfTicket(ticket.id)!);
    inLedger(r.e, () => recordHarnessSession(second.launch_id!, "claude", "S-2", { switched: false }));
    r.standins.removeHcTerminal(live(r.standins)[0].address);
    const deck = await (await fetch(`${base}/`)).text();
    expect(deck).toContain(`aria-label="Died: From the phone"`);
    expect(deck).toContain(`action="/resume/${slug}" data-clear="Resumed"`);
    const again = await form(`/resume/${slug}`, { card: `died:lost:run:${second.id}` });
    expect(again.status).toBe(303);
    expect(again.headers.get("location")).toBe(`/?done=resumed&ticket=${slug}&harness=claude`);
    expect(programOf(live(r.standins)[0].argv)).toEqual(expect.arrayContaining(["--resume", "S-2"]));
    expect(inLedger(r.e, () => getRun(second.id)!.end_reason)).toBe("lost");
  }, 60_000);
});
