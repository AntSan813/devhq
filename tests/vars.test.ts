import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { resetDbPath, setDbPath } from "../src/core/db";
import { registerWorkspace } from "../src/core/registry";
import type { ServiceConfig } from "../src/core/config";
import {
  declaredPorts,
  envPorts,
  loadPorts,
  loadVars,
  portEnvName,
  resolvePorts,
} from "../src/core/vars";

beforeEach(() => {
  setDbPath(join(tmpDir(), "test.db"));
});

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

const services: Record<string, ServiceConfig> = {
  api: { path: "./api", port: 3000, start: "node server.js", addressable: true },
  web: { path: "./web", port: 3001, start: "node app.js", port_env: "WEB_PORT" },
  worker: { path: "./worker", port: 3002, start: "node worker.js" },
};

describe("resolvePorts", () => {
  test("allocated beats env beats declared, per service", () => {
    expect(
      resolvePorts({
        allocated: { api: 30000 },
        env: { api: 4000, web: 4001 },
        declared: { api: 3000, web: 3001, worker: 3002 },
      }),
    ).toEqual({ api: 30000, web: 4001, worker: 3002 });
  });

  test("ignores allocations for services devhq.yaml no longer declares", () => {
    expect(
      resolvePorts({ allocated: { gone: 30005 }, env: {}, declared: { api: 3000 } }),
    ).toEqual({ api: 3000 });
  });
});

describe("declaredPorts", () => {
  test("returns the port declared on each service verbatim", () => {
    expect(declaredPorts(services)).toEqual({ api: 3000, web: 3001, worker: 3002 });
    expect(declaredPorts({})).toEqual({});
  });
});

describe("portEnvName", () => {
  test("is port_env, defaulting to PORT", () => {
    expect(portEnvName(services.web)).toBe("WEB_PORT");
    expect(portEnvName(services.api)).toBe("PORT");
  });
});

describe("envPorts", () => {
  test("reads each service's .env under its port variable, ignoring non-ports", () => {
    const checkout = tmpDir();
    for (const d of ["api", "web", "worker"]) mkdirSync(join(checkout, d));
    writeFileSync(join(checkout, "api", ".env"), "PORT=4000\nOTHER=1\n");
    // web reads WEB_PORT, so its PORT line is someone else's business.
    writeFileSync(join(checkout, "web", ".env"), "PORT=9999\nWEB_PORT=4001\n");
    writeFileSync(join(checkout, "worker", ".env"), "PORT=http://localhost:1\n");
    expect(envPorts(checkout, services)).toEqual({ api: 4000, web: 4001 });
  });
});

describe("loadPorts / loadVars", () => {
  function workspace(ports?: Record<string, number>): string {
    const dir = tmpDir();
    for (const d of ["api", "web", "worker"]) mkdirSync(join(dir, d));
    registerWorkspace("app", "/repo", {
      dir,
      branch: `b-${Math.random().toString(36).slice(2)}`,
      index: 1,
      created_at: "2026-01-01",
      ports,
    });
    return dir;
  }

  test("a workspace's allocation wins over its .env and devhq.yaml", () => {
    const dir = workspace({ api: 30001 });
    writeFileSync(join(dir, "api", ".env"), "PORT=4000\n");
    writeFileSync(join(dir, "web", ".env"), "WEB_PORT=4001\n");
    expect(loadPorts(dir, dir, services)).toEqual({ api: 30001, web: 4001, worker: 3002 });
  });

  test("two workspaces of one project get their own allocated ports", () => {
    const a = workspace({ api: 30001 });
    const b = workspace({ api: 30002 });
    expect(loadPorts(a, a, services).api).toBe(30001);
    expect(loadPorts(b, b, services).api).toBe(30002);
  });

  test("a folder with no workspace row (a main checkout) uses env, then declared", () => {
    const repo = tmpDir();
    mkdirSync(join(repo, "api"));
    writeFileSync(join(repo, "api", ".env"), "PORT=4000\n");
    expect(loadPorts(repo, repo, services)).toEqual({ api: 4000, web: 3001, worker: 3002 });
  });

  test("loadVars carries the {{$VAR}} values from the checkout's .env", () => {
    const dir = workspace();
    writeFileSync(join(dir, ".env"), "SECRET=s3\n");
    expect(loadVars(dir, dir, services).dotEnvs).toEqual({ api: { SECRET: "s3" }, web: { SECRET: "s3" }, worker: { SECRET: "s3" } });
  });

  test("{{$VAR}} falls back to the main repo's .env per variable, so a seeded PORT can't hide its secrets", () => {
    const repo = tmpDir();
    writeFileSync(join(repo, ".env"), "SECRET=s3\nPORT=3000\nSHARED=main\n");
    const dir = tmpDir();
    registerWorkspace("app", repo, { dir, branch: "rooted", index: 1, created_at: "2026-01-01", ports: { api: 30001 } });
    // What `workspace create` writes for a service with `path: .`, plus a value of the checkout's own.
    writeFileSync(join(dir, ".env"), "PORT=30001\nSHARED=checkout\n");
    expect(loadVars(dir, dir, services).dotEnvs.api).toEqual({ SECRET: "s3", PORT: "30001", SHARED: "checkout" });
  });
});
