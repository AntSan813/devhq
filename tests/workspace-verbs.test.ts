/**
 * The workspace verbs in a process that lives on (devhq serve): each acts on
 * the project it is asked about, however many projects the process acted on
 * before. A config cached for the whole process once put beta's workspace
 * under alpha's, labelled alpha, and repointed alpha at beta's repo.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import type { Terminal } from "../src/core/agents/terminal";
import { loadRegistry } from "../src/core/registry";
import { serviceContext } from "../src/core/services";
import { handleRequest } from "../src/server/app";
import type { GuardContext } from "../src/server/guard";
import { findDevice } from "../src/core/devices";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { setupWorld, teardownWorld, type World } from "./workspace-fixtures";

const HOST = "127.0.0.1:18558";
const guard: GuardContext = { served: { names: new Set(["127.0.0.1"]), domain: "dev.localhost", machine: "devbox" }, requirePairing: false, findDevice };

const idle: Terminal = {
  id: "hc",
  label: "Herdr Core",
  can: { status: true, machines: true, events: false, attach: false, manageHosts: false, daemonControl: false },
  run: async () => ({ machine: null, id: "t1" }),
  get: async () => null,
  list: async () => [],
  read: async () => ({ text: "", complete: true }),
  kill: async () => {},
  attachArgv: (ref) => ["hc", "attach", ref.id],
  machines: async () => [],
  send: async () => "sent",
  interrupt: async () => {},
};

let world: World;
let web: WebContext;

beforeEach(() => {
  world = setupWorld();
  web = webContext({
    backends: { hc: idle, tmux: { ...idle, id: "tmux" } },
    openTranscripts: () => null,
    tidy: { doctor: () => [] },
    readFuel: async () => [],
    supervising: true,
    regions: regionsNow,
  });
});

afterEach(() => {
  web.stop();
  teardownWorld();
});

/** A verb's route, called as the pages' scripts and other tools call it: JSON in, JSON out. */
async function postJson(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const req = new Request(`http://${HOST}${path}`, {
    method: "POST",
    headers: { host: HOST, origin: `http://${HOST}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await (await handleRequest(req, "::ffff:127.0.0.1", guard, () => web)).json()) as Record<string, unknown>;
}

describe("two projects, one process", () => {
  test("HTTP creates in alpha, then beta: each workspace is its own project's, where its own devhq.yaml puts it", async () => {
    const alpha = world.project("alpha");
    const beta = world.project("beta", { services: "  api:\n    path: .\n    start: bun start\n    port: 4000\n    addressable: true\n" });

    const a = await postJson("/api/workspaces/create", { branch: "feat-a", project: "alpha" });
    expect(a).toMatchObject({ ok: true, outcome: "created", workspace: { project: "alpha" }, services: ["web"] });
    const b = await postJson("/api/workspaces/create", { branch: "feat-b", project: "beta" });
    const betaDir = join(world.dir, "workspaces", "beta", "feat-b");
    expect(b).toMatchObject({ ok: true, outcome: "created", dir: betaDir, workspace: { project: "beta", dir: betaDir }, services: ["api"] });
    expect(existsSync(join(betaDir, "beta"))).toBe(true);
    expect(existsSync(join(world.dir, "workspaces", "alpha", "feat-b"))).toBe(false);

    // Each project still names its own repo, and holds only its own workspace.
    const { projects } = loadRegistry();
    expect(projects.alpha.repo).toBe(alpha.repo);
    expect(projects.beta.repo).toBe(beta.repo);
    expect(Object.keys(projects.alpha.workspaces)).toEqual(["feat-a"]);
    expect(Object.keys(projects.beta.workspaces)).toEqual(["feat-b"]);

    // What svc and cleanup act on, read in the same process: each workspace's own services.
    expect(Object.keys(serviceContext(join(world.dir, "workspaces", "alpha", "feat-a")).config.services)).toEqual(["web"]);
    expect(Object.keys(serviceContext(betaDir).config.services)).toEqual(["api"]);

    // And a cleanup of beta's, asked after alpha's was read, removes beta's.
    const c = await postJson("/api/workspaces/cleanup", { branch: "feat-b", project: "beta" });
    expect(c).toMatchObject({ ok: true, removed: [{ project: "beta", branch: "feat-b", dir: betaDir }] });
    expect(existsSync(betaDir)).toBe(false);
  });
});

test("nothing a long-running process runs reads the config cached for the process", () => {
  // core, the pages, the API, the watcher and the MCP server: one process acts there on many projects.
  const root = join(import.meta.dir, "..", "src");
  const files = ["core", "server", "web", "daemon", "mcp", "cli"].flatMap((d) =>
    [...new Bun.Glob("**/*.ts").scanSync(join(root, d))].map((f) => join(d, f)),
  );
  const offenders = files.filter((f) => f !== join("core", "config.ts") && /\bloadConfig\(|\bresetConfigCache\(/.test(readFileSync(join(root, f), "utf8")));
  expect(offenders).toEqual([]);
});
