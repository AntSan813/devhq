/**
 * Fleet's edge (core/fleet-read.ts): the services running in home's
 * workspaces, archived projects' too, and each harness's availability,
 * where a check that couldn't run is unchecked, not a no. Temp repos and
 * this test's own process as a service's; nothing reaches a harness.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import type { Harness } from "../src/core/agents/harness";
import { writeCaddyPid } from "../src/core/caddy";
import type { WorkspaceFact } from "../src/core/facts";
import { readAvailability, runningServices, serviceStates } from "../src/core/fleet-read";
import { HARNESSES, type HarnessId } from "../src/core/harness-id";
import { resetLanAddress, setLanAddress } from "../src/core/previews";
import { processStartTicks, writeServiceProcess } from "../src/core/process";
import { archiveProject } from "../src/core/registry";
import { envOverlays, serviceContext } from "../src/core/services";
import { createWorkspace } from "../src/core/workspace-create";
import { setupWorld, teardownWorld, type World } from "./workspace-fixtures";

let world: World;
beforeEach(() => {
  world = setupWorld();
});
afterEach(() => teardownWorld());

describe("runningServices (S4-C review #9)", () => {
  test("a running service in a workspace of an archived project is on home's pier still", async () => {
    const { repo, config } = world.project("hearth");
    const ws = (await createWorkspace({ projectRoot: repo, config, branch: "feat", layout: "folder" })).workspace;
    writeServiceProcess(ws.dir, "web", { pid: process.pid, sid: process.pid, port: 3000, start: processStartTicks(process.pid) ?? undefined } as never);
    const fact = { uid: ws.uid, machine: null, present: true, project: ws.project, dir: ws.dir } as unknown as WorkspaceFact;
    expect(runningServices([fact]).map((s) => s.name)).toEqual(["web"]);
    archiveProject("hearth");
    expect(runningServices([fact]).map((s) => s.name)).toEqual(["web"]);
  });
});

describe("serviceStates (acme-226): every declared service, so the Ticket page can start a stopped one", () => {
  test("running and stopped, in devhq.yaml's order, each with its port (the one it runs on, else its allocation, which only an addressable one has) and whether it is addressable; Fleet still lists only the running", async () => {
    const { repo, config } = world.project("hearth", {
      services: `  web:\n    path: web\n    start: bun start\n    port: 3000\n    addressable: true\n  worker:\n    path: worker\n    start: bun start\n    port: 3100\n`,
    });
    const ws = (await createWorkspace({ projectRoot: repo, config, branch: "feat", layout: "folder" })).workspace;
    const fact = { uid: ws.uid, machine: null, present: true, project: ws.project, dir: ws.dir } as unknown as WorkspaceFact;
    const pick = () => serviceStates([fact]).map(({ name, running, addressable, port }) => ({ name, running, addressable, port }));
    expect(ws.ports!.web).toBeGreaterThan(0);
    expect(pick()).toEqual([
      { name: "web", running: false, addressable: true, port: ws.ports!.web },
      { name: "worker", running: false, addressable: false, port: null },
    ]);
    writeServiceProcess(ws.dir, "worker", { pid: process.pid, sid: process.pid, port: 4242, start: processStartTicks(process.pid) ?? undefined } as never);
    expect(pick()[1]).toEqual({ name: "worker", running: true, addressable: false, port: 4242 });
    expect(runningServices([fact]).map((s) => s.name)).toEqual(["worker"]);
    expect(Object.keys(runningServices([fact])[0]!).sort()).toEqual(["name", "port", "preview", "url", "workspace"]);
    // A workspace on another machine, or whose folder is gone, has none devhq can read.
    expect(serviceStates([{ ...fact, machine: "mbp" } as WorkspaceFact])).toEqual([]);
    expect(serviceStates([{ ...fact, present: false } as WorkspaceFact])).toEqual([]);
  });
});

describe("runningServices: phone previews (S4-I)", () => {
  afterEach(() => resetLanAddress());

  test("a ticket's running service carries its preview while devhq's Caddy serves it; its env points browser_env there", async () => {
    setLanAddress("192.168.0.10");
    writeFileSync(join(world.dir, "user-config.yaml"), "previews: true\n");
    const { repo, config } = world.project("hearth", {
      services: `  web:\n    path: web\n    start: bun start\n    port: 3000\n    addressable: true\n    env:\n      VITE_API_URL: "http://localhost:{{api.port}}"\n    browser_env: [VITE_API_URL]\n  api:\n    path: api\n    start: bun start\n    port: 8000\n    addressable: true\n`,
    });
    // Create writes the Caddyfile, previews and all; no Caddy runs yet, so nothing is reloaded.
    const made = await createWorkspace({ projectRoot: repo, config, branch: "feat", layout: "folder", newTicketTitle: "Badge" });
    const ws = made.workspace;
    const slug = made.ticket!.slug;
    expect(readFileSync(world.caddyfile, "utf8")).toContain(`\t@${slug}--web host ${slug}--web.192-168-0-10.sslip.io`);
    writeServiceProcess(ws.dir, "web", { pid: process.pid, sid: process.pid, port: ws.ports!.web, start: processStartTicks(process.pid) ?? undefined } as never);
    const fact = { uid: ws.uid, machine: null, present: true, project: ws.project, dir: ws.dir } as unknown as WorkspaceFact;
    expect(runningServices([fact]).map((s) => [s.name, s.preview])).toEqual([["web", null]]);
    // devhq's Caddy running: this process stands in (written after create, so nothing reloads a real one).
    writeCaddyPid(process.pid);
    expect(runningServices([fact]).map((s) => [s.name, s.preview])).toEqual([["web", `http://${slug}--web.192-168-0-10.sslip.io:8580`]]);
    const ctx = serviceContext(ws.dir);
    expect(envOverlays(ctx.checkout, ctx.config, ctx.vars).find((o) => o.service === "web")).toMatchObject({ values: { VITE_API_URL: `http://${slug}--api.192-168-0-10.sslip.io:8580` } });
  });
});

describe("readAvailability (S4-C review #7)", () => {
  test("a check that couldn't run is unchecked, never refused for; a no is a no", async () => {
    const harness = (answer: Awaited<ReturnType<Harness["available"]>>) => ({ available: async () => answer }) as unknown as Harness;
    const table = Object.fromEntries(HARNESSES.map((h) => [h, harness({ ok: true })])) as Record<HarnessId, Harness>;
    table.pi = harness({ ok: false, why: "pi isn't on the login PATH on devbox" });
    table.agy = harness({ ok: false, unchecked: true, why: "couldn't check devbox: its login shell didn't answer within 20 s" });
    const answers = Object.fromEntries((await readAvailability(null, table)).map((a) => [a.harness, a.answer]));
    expect(answers).toEqual({ claude: { ok: true }, codex: { ok: true }, pi: { ok: false, why: "pi isn't on the login PATH on devbox" }, agy: null });
  });
});
