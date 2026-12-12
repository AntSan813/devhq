/**
 * The services of a repo `workspace add-repo` added (workspace-services.ts):
 * `svc` runs them as `<project>/<service>`, each from its own folder on its
 * own port, and Caddy routes them, beside the workspace's own.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(20_000);
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { readCaddyfile, regenerateAndReload } from "../src/core/caddy";
import { resetConfigCache } from "../src/core/config";
import { resetPortRange, setPortRange } from "../src/core/ports";
import { readServiceProcess } from "../src/core/process";
import { envOverlays, serviceContext, SILENT, startServices, stopServices } from "../src/core/services";
import { whatFacts } from "../src/core/service-why";
import { addRepo } from "../src/core/workspace-add-repo";
import { createWorkspace } from "../src/core/workspace-create";
import { addedServices } from "../src/core/workspace-services";
import { freePortRange, PORT_SERVER, waitForPortServer } from "./helpers";
import { setupWorld, teardownWorld, type World } from "./workspace-fixtures";

describe("an added repo's services, as the workspace runs them", () => {
  test("named <project>/<service>, from its own folder, naming its own services, its {{$VAR}}s left for its own repo's .env; its own host", () => {
    const services = addedServices(
      "api",
      {
        web: {
          path: "srv",
          port: 4000,
          start: "serve --port {{port}} --db {{db.port}} --key {{$API_KEY}} --home {{$HOME_ONLY}}",
          depends_on: ["db"],
          env: { DB_URL: "postgres://localhost:{{db.port}}/x" },
          addressable: true,
        },
        db: { path: ".", port: 5432, start: "pg" },
      },
      { own: "/ws/feat/app", checkout: "/ws/feat/api", repo: "/repos/api" },
    );
    expect(services).toEqual({
      "api/web": {
        path: "../api/srv",
        port: 4000,
        start: "serve --port {{port}} --db {{api/db.port}} --key {{$API_KEY}} --home {{$HOME_ONLY}}",
        depends_on: ["api/db"],
        env: { DB_URL: "postgres://localhost:{{api/db.port}}/x" },
        addressable: true,
        hostname: "web-api",
        checkout: "/ws/feat/api",
        repo: "/repos/api",
      },
      "api/db": { path: "../api", port: 5432, start: "pg", hostname: "db-api", checkout: "/ws/feat/api", repo: "/repos/api" },
    });
  });
});

describe("svc start and Caddy, with a repo added", () => {
  let world: World;
  beforeEach(() => {
    world = setupWorld();
    // Its services really start, on the ports allocated: ones nothing else holds, not the default range's first.
    setPortRange(freePortRange(10));
  });
  afterEach(() => {
    resetPortRange();
    teardownWorld();
  });

  const server = `${process.execPath} ${PORT_SERVER} {{port}}`;

  test("svc start runs both repos' services on their own ports, svc stop stops them, and Caddy routes the added one at its own host", async () => {
    const app = world.project("app", { services: `  web:\n    path: .\n    start: ${server}\n    port: 3000\n    addressable: true\n` });
    const api = world.project("api", {
      services: `  web:\n    path: srv\n    start: ${server}\n    port: 4000\n    addressable: true\n    env:\n      GREETING: "{{$GREETING}}"\n`,
    });
    mkdirSync(join(api.repo, "srv"), { recursive: true });
    writeFileSync(join(api.repo, "srv", ".keep"), "");
    writeFileSync(join(api.repo, ".env"), "GREETING=from-api\n");
    const { workspace } = await createWorkspace({ projectRoot: app.repo, config: app.config, branch: "feat" });
    const added = await addRepo(workspace, { project: "api", repoPath: api.repo, config: api.config });
    const ws = added.workspace;
    const own = ws.ports!.web;
    const theirs = ws.ports!["api/web"];
    expect(theirs).toBe(added.ports.web);
    // The route is there as soon as the repo is.
    expect(readCaddyfile()).toContain(`web-api.${ws.slug}.dev.localhost`);
    expect(readCaddyfile()).toContain(`reverse_proxy 127.0.0.1:${theirs}`);
    try {
      resetConfigCache();
      const started = await startServices(ws.dir, undefined, { say: SILENT });
      expect(started.failed).toEqual([]);
      expect(started.started.map((s) => [s.name, s.port]).sort()).toEqual([
        ["api/web", theirs],
        ["web", own],
      ]);
      // Its own process, from its own folder, with its own repo's .env filled in.
      expect(await waitForPortServer(theirs)).toMatchObject({ port: theirs, PORT: String(theirs), greeting: "from-api" });
      expect(await waitForPortServer(own)).toMatchObject({ port: own });
      expect(readServiceProcess(ws.dir, "api/web")).toMatchObject({ port: theirs });
      expect(existsSync(join(ws.dir, ".devhq", "pids", "api%2Fweb.json"))).toBe(true);
      const stopped = await stopServices(ws.dir, undefined, { say: SILENT });
      expect(stopped.stopped.sort()).toEqual(["api/web", "web"]);
      expect(readServiceProcess(ws.dir, "api/web")).toBeNull();
      regenerateAndReload();
      expect(readFileSync(world.caddyfile, "utf8")).toContain(`web-api.${ws.slug}.dev.localhost`);
    } finally {
      await stopServices(ws.dir, undefined, { say: SILENT });
    }
  });

  test("each repo's services fill {{$VAR}} from their own repo's .env alone: one the added repo lacks never gets the workspace's secret (review s2f #3)", async () => {
    const app = world.project("app", {
      services: `  web:\n    path: srv\n    start: ${server}\n    port: 3000\n    addressable: true\n    env:\n      GREETING: "{{$API_KEY}}"\n`,
    });
    const api = world.project("api", {
      services: `  web:\n    path: srv\n    start: ${server}\n    port: 4000\n    addressable: true\n    env:\n      GREETING: "{{$DB_PASSWORD}}"\n`,
    });
    for (const repo of [app.repo, api.repo]) {
      mkdirSync(join(repo, "srv"), { recursive: true });
      writeFileSync(join(repo, "srv", ".keep"), "");
    }
    // Each secret is in one repo's .env only.
    writeFileSync(join(app.repo, ".env"), "DB_PASSWORD=app-secret\n");
    writeFileSync(join(api.repo, ".env"), "API_KEY=api-key\n");
    const { workspace } = await createWorkspace({ projectRoot: app.repo, config: app.config, branch: "feat" });
    const ws = (await addRepo(workspace, { project: "api", repoPath: api.repo, config: api.config })).workspace;
    const ctx = serviceContext(ws.dir);
    expect(envOverlays(ctx.checkout, ctx.config, ctx.vars)).toEqual([
      { service: "web", dir: join(ws.dir, "app", "srv"), values: { GREETING: "" } },
      { service: "api/web", dir: join(ws.dir, "api", "srv"), values: { GREETING: "" } },
    ]);
    // svc why says which is missing, from the service's own repo.
    expect((await whatFacts(ws.dir, "api/web")).env.missing).toEqual([{ name: "DB_PASSWORD", in: ["env.GREETING"] }]);
    expect((await whatFacts(ws.dir, "web")).env.missing).toEqual([{ name: "API_KEY", in: ["env.GREETING"] }]);
    try {
      const started = await startServices(ws.dir, undefined, { say: SILENT });
      expect(started.failed).toEqual([]);
      // What each process was started with, and what its .env was given.
      expect(await waitForPortServer(ws.ports!["api/web"])).toMatchObject({ greeting: "" });
      expect(await waitForPortServer(ws.ports!.web)).toMatchObject({ greeting: "" });
      expect(readFileSync(join(ws.dir, "api", "srv", ".env"), "utf8")).not.toContain("app-secret");
      expect(readFileSync(join(ws.dir, "app", "srv", ".env"), "utf8")).not.toContain("api-key");
    } finally {
      await stopServices(ws.dir, undefined, { say: SILENT });
    }
  });
});
