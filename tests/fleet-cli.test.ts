/**
 * Fleet end to end (ui-spec 2.3): `devhq fleet` and its --json, and
 * Launch posted as a form with scripts off through a real `devhq ui`, a
 * real project in a temp git repo, and the stand-ins: hc records what it is
 * asked to run, and the login shell finds claude logged in and no pi.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { hostname } from "os";
import { resolve } from "path";
import { resetDbPath } from "../src/core/db";
import { liveRunOfTicket } from "../src/core/ledger/runs";
import { getTicketBySlug } from "../src/core/tickets";
import { resetUserConfigPath } from "../src/core/user-config";
import { agentRig as rig, inLedger, jsonLine, live } from "./agent-rig";
import { stripAnsi } from "./e2e-helpers";
import { cleanupTmpDirs } from "./helpers";
import { eventually } from "./standins";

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

describe("devhq fleet", () => {
  test("prints the harbour, and with --json one line of it: home's pier, the ready queue, pi kept and refused with why", () => {
    const r = rig();
    const slug = r.ticket("Map key fits a phone", "refined");
    const out = r.run(["fleet"]);
    expect(out.status).toBe(0);
    const text = stripAnsi(out.stdout);
    expect(text).toContain("Room for more");
    expect(text).toContain(`Next in line: ${slug}  Map key fits a phone`);
    expect(text).toContain(`devhq start ${slug} --harness claude`);
    expect(text).toMatch(/pi {6}can't start: pi isn't on the login PATH on \S+/);
    const json = jsonLine(r.run(["fleet", "--json"]));
    expect(json.ok).toBe(true);
    expect(json.piers.map((p: { machine: { home: boolean } }) => p.machine.home)).toEqual([true]);
    expect(json.launch.chosen).toMatchObject({ ticket: slug, harness: "claude" });
    expect(json.launch.harnesses.find((h: { harness: string }) => h.harness === "claude").refused).toBeNull();
  });
});

/** A real `devhq ui` on the rig's home, at a free high port: its address. */
async function serve(r: ReturnType<typeof rig>): Promise<string> {
  const port = 20000 + Math.floor(Math.random() * 9000);
  const server = Bun.spawn(["bun", "run", ENTRY, "ui", "--port", String(port)], { env: { ...process.env, ...r.env, HOME: r.e.home, DEVHQ_HOME: r.e.home }, stdout: "pipe", stderr: "pipe" });
  children.push(server);
  let out = "";
  void (async () => {
    for await (const chunk of server.stdout) out += new TextDecoder().decode(chunk);
  })();
  expect(await eventually(() => out.includes("Serving the pages"), 15_000)).toBe(true);
  return `http://127.0.0.1:${port}`;
}

const launch = (base: string, fields: Record<string, string>) =>
  fetch(`${base}/fleet/launch`, { method: "POST", redirect: "manual", headers: { origin: base, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

describe("Launch, end to end", () => {
  test("a ticket that stopped being ready since the page drew it is refused inside the claim, not started (S4-C review #2)", async () => {
    const r = rig();
    const slug = r.ticket("Was ready", "refined");
    const other = r.ticket("Not done yet");
    const base = await serve(r);
    expect(await (await fetch(`${base}/fleet`)).text()).toContain(`<option value="${slug}" selected>`);
    // After the page drew it, it came to wait on a ticket that isn't done.
    expect(r.run(["ticket", "dep", "add", slug, "--on", other]).status).toBe(0);
    const res = await launch(base, { ticket: slug, harness: "claude", on: hostname() });
    expect(res.status).toBe(303);
    expect(new URL(res.headers.get("location")!, base).searchParams.get("why")).toStartWith(`${slug} isn't ready any more`);
    expect(live(r.standins)).toEqual([]);
  });

  test("posted with scripts off, it starts the agent through agent.start and comes back to Fleet saying so", async () => {
    const r = rig();
    const slug = r.ticket("From the harbour", "refined");
    const ticket = inLedger(r.e, () => getTicketBySlug(slug)!);
    const base = await serve(r);

    const page = await (await fetch(`${base}/fleet`)).text();
    expect(page).toContain('<form method="post" action="/fleet/launch" class="launch-form">');
    expect(page).toContain(`<option value="${slug}" selected>`);

    const started = await launch(base, { ticket: slug, harness: "claude", on: hostname() });
    expect([started.status, started.headers.get("location")]).toEqual([303, `/fleet?done=started&ticket=${slug}&harness=claude`]);
    expect(live(r.standins).map((t) => t.labels["devhq.ticket"])).toEqual([slug]);
    expect(inLedger(r.e, () => liveRunOfTicket(ticket.id))).toMatchObject({ harness: "claude", machine: null, trust: "ask" });

    // The page after the redirect says what started, and the ticket has left the ready queue.
    const after = await (await fetch(`${base}${started.headers.get("location")}`)).text();
    expect(after).toContain(`<span>Started claude on ${slug}.</span>`);
    expect(after).toContain("No ticket is ready to start.");
    expect(after).toContain('<a href="/run/' + slug + '">From the harbour</a>');
  });
});
