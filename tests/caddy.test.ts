import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { setDbPath, resetDbPath } from "../src/core/db";
import { registerWorkspace } from "../src/core/registry";
import {
  baseDomain,
  collectRoutes,
  renderCaddyfile,
  routesForWorkspace,
  urlFor,
  type ServiceRoute,
} from "../src/core/caddy";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import type { DevhqConfig, ServiceConfig } from "../src/core/config";

beforeEach(() => {
  setDbPath(join(tmpDir(), "test.db"));
  // Force the default base_domain so assertions don't pick up a real
  // ~/.devhq/config.yaml from the dev's machine.
  setUserConfigPath(join(tmpDir(), "missing-user-config.yaml"));
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

function svc(over: Partial<ServiceConfig> = {}): ServiceConfig {
  return {
    path: "./svc",
    port: 3000,
    start: "true",
    ...over,
  };
}

function configWith(services: Record<string, ServiceConfig>): DevhqConfig {
  return {
    project: {
      name: "myapp",
      workspaces_dir: "/tmp/x",
      base_branch: "main",
      max_workspaces: 3,
    },
    services,
  };
}

describe("routesForWorkspace", () => {
  test("only addressable services become routes, on the ports given", () => {
    const services = {
      api: svc({ addressable: true }),
      db: svc({ addressable: false }),
      web: svc({ addressable: true, hostname: "ui" }),
    };
    const routes = routesForWorkspace(
      { slug: "feature-auth" },
      services,
      { api: 30000, db: 30001, web: 30002 },
    );
    expect(routes).toHaveLength(2);
    expect(routes.map((r) => [r.serviceName, r.port])).toEqual([["api", 30000], ["web", 30002]]);
    expect(routes.find((r) => r.serviceName === "web")!.hostname).toBe("ui");
  });

  test("returns empty when workspace has no slug", () => {
    const services = { api: svc({ addressable: true }) };
    expect(routesForWorkspace({}, services, { api: 30000 })).toEqual([]);
    expect(routesForWorkspace({ slug: null }, services, { api: 30000 })).toEqual([]);
  });

  test("hostname defaults to service name", () => {
    const services = { api: svc({ addressable: true }) };
    const r = routesForWorkspace({ slug: "feature" }, services, { api: 30000 })[0];
    expect(r.hostname).toBe("api");
  });
});

describe("renderCaddyfile", () => {
  test("emits global block + per-route blocks, sorted", () => {
    const routes: ServiceRoute[] = [
      { workspaceSlug: "feature-b", serviceName: "api", hostname: "api", port: 30001 },
      { workspaceSlug: "feature-a", serviceName: "api", hostname: "api", port: 30000 },
    ];
    const out = renderCaddyfile(routes);
    expect(out).toContain("local_certs");
    expect(out).toContain("admin localhost:2019");
    // Sorted: feature-a comes before feature-b
    const aIdx = out.indexOf("api.feature-a");
    const bIdx = out.indexOf("api.feature-b");
    expect(aIdx).toBeGreaterThan(0);
    expect(bIdx).toBeGreaterThan(aIdx);
    expect(out).toContain("reverse_proxy 127.0.0.1:30000");
    expect(out).toContain("reverse_proxy 127.0.0.1:30001");
  });

  test("renders empty-state comment when no routes", () => {
    const out = renderCaddyfile([]);
    expect(out).toContain("(no addressable services");
    expect(out).not.toContain("reverse_proxy");
  });

  test("uses tls internal for each host", () => {
    const out = renderCaddyfile([
      { workspaceSlug: "x", serviceName: "api", hostname: "api", port: 1 },
    ]);
    expect(out).toContain("tls internal");
  });
});

describe("urlFor", () => {
  test("formats host with base domain", () => {
    const url = urlFor({
      workspaceSlug: "feature-auth",
      serviceName: "api",
      hostname: "api",
      port: 30000,
    });
    expect(url).toBe(`https://api.feature-auth.${baseDomain()}`);
  });

  test("reflects user-config base_domain override", () => {
    const path = join(tmpDir(), "user-config.yaml");
    writeFileSync(path, "base_domain: dev.example.com\n");
    setUserConfigPath(path);
    const url = urlFor({
      workspaceSlug: "feature-auth",
      serviceName: "api",
      hostname: "api",
      port: 30000,
    });
    expect(url).toBe("https://api.feature-auth.dev.example.com");
  });
});

describe("renderCaddyfile: base_domain override", () => {
  test("interpolates configured domain into hostnames", () => {
    const path = join(tmpDir(), "user-config.yaml");
    writeFileSync(path, "base_domain: dev.test\n");
    setUserConfigPath(path);

    const out = renderCaddyfile([
      { workspaceSlug: "feature-x", serviceName: "api", hostname: "api", port: 30000 },
    ]);
    expect(out).toContain("https://api.feature-x.dev.test {");
    expect(out).not.toContain("dev.localhost");
  });
});

describe("collectRoutes", () => {
  test("walks the registry and aggregates routes per workspace", () => {
    registerWorkspace("myapp", "/r", {
      dir: "/ws/a",
      branch: "feature-a",
      index: 1,
      created_at: "x",
      slug: "feature-a",
      ports: { api: 30000 },
    });
    registerWorkspace("myapp", "/r", {
      dir: "/ws/b",
      branch: "feature-b",
      index: 2,
      created_at: "x",
      slug: "feature-b",
      ports: { api: 30001 },
    });

    const config = configWith({ api: svc({ addressable: true }) });
    const routes = collectRoutes(() => config);
    expect(routes.map((r) => r.workspaceSlug).sort()).toEqual([
      "feature-a",
      "feature-b",
    ]);
  });

  test("skips projects whose config can't be loaded", () => {
    registerWorkspace("dead", "/missing", {
      dir: "/ws/x",
      branch: "x",
      index: 1,
      created_at: "x",
      slug: "x",
      ports: { api: 30000 },
    });
    const routes = collectRoutes(() => null);
    expect(routes).toEqual([]);
  });
});

describe("collectRoutes: ports and configs per workspace", () => {
  test("routes each workspace to its own vars: allocation, else the service .env, else devhq.yaml", () => {
    const allocated = tmpDir();
    const viaEnv = tmpDir();
    mkdirSync(join(viaEnv, "svc"), { recursive: true });
    writeFileSync(join(viaEnv, "svc", ".env"), "PORT=4100\n");
    const declared = tmpDir();
    const reg = (dir: string, branch: string, ports?: Record<string, number>) =>
      registerWorkspace("myapp", "/r", { dir, branch, index: 1, created_at: "x", slug: branch, ports });
    reg(allocated, "a", { api: 30007 });
    reg(viaEnv, "b");
    reg(declared, "c");

    const routes = collectRoutes(() => configWith({ api: svc({ addressable: true }) }));
    expect(Object.fromEntries(routes.map((r) => [r.workspaceSlug, r.port]))).toEqual({
      a: 30007,
      b: 4100,
      c: 3000,
    });
  });

  test("by default reads each project's own devhq.yaml, not the first one loaded", () => {
    const yaml = (name: string, service: string) =>
      `project:\n  name: ${name}\n  workspaces_dir: ./ws\nservices:\n  ${service}:\n    path: .\n    port: 3000\n    start: "true"\n    addressable: true\n`;
    for (const [name, service] of [["one", "api"], ["two", "web"]] as const) {
      const repo = tmpDir();
      writeFileSync(join(repo, "devhq.yaml"), yaml(name, service));
      registerWorkspace(name, repo, {
        dir: join(repo, "ws", "feat"),
        branch: "feat",
        index: 1,
        created_at: "x",
        slug: `feat-${name}`,
        ports: { [service]: name === "one" ? 30001 : 30002 },
      });
    }
    const routes = collectRoutes();
    expect(routes.map((r) => [r.workspaceSlug, r.serviceName, r.port]).sort()).toEqual([
      ["feat-one", "api", 30001],
      ["feat-two", "web", 30002],
    ]);
  });
});

describe("one site block per host", () => {
  test("a repeated host keeps its first route and the rest are commented out", () => {
    const out = renderCaddyfile([
      { workspaceSlug: "feat", serviceName: "web", hostname: "web", port: 30001 },
      { workspaceSlug: "other", serviceName: "web", hostname: "web", port: 30002 },
      { workspaceSlug: "feat", serviceName: "web", hostname: "web", port: 30003 },
    ]);
    expect(out.match(/^https:\/\/web\.feat\.dev\.localhost \{$/gm)).toHaveLength(1);
    expect(out).toContain("reverse_proxy 127.0.0.1:30001");
    expect(out).not.toContain("reverse_proxy 127.0.0.1:30003");
    expect(out).toContain("# not served: web.feat.dev.localhost → 127.0.0.1:30003");
  });

  test("collectRoutes lists older workspaces first, so the oldest keeps a repeated host", () => {
    const services = { web: svc({ addressable: true }) };
    // Two projects' workspaces that both got slug "feat" before slugs were unique.
    registerWorkspace("zeta", "/rz", {
      dir: "/wz/feat", branch: "feat", index: 1, created_at: "2026-01-01T00:00:00Z", slug: "feat", ports: { web: 30001 },
    });
    registerWorkspace("alpha", "/ra", {
      dir: "/wa/feat", branch: "feat", index: 1, created_at: "2026-02-01T00:00:00Z", slug: "feat", ports: { web: 30002 },
    });
    const routes = collectRoutes(() => configWith(services));
    expect(routes.map((r) => r.port)).toEqual([30001, 30002]);
    const out = renderCaddyfile(routes);
    expect(out).toContain("reverse_proxy 127.0.0.1:30001");
    expect(out).toContain("# not served: web.feat.dev.localhost → 127.0.0.1:30002");
  });
});

describe("one URL scheme", () => {
  test("every Caddy site address is exactly the URL urlFor prints for that route", () => {
    const routes: ServiceRoute[] = [
      { workspaceSlug: "feat", serviceName: "api", hostname: "api", port: 30001 },
      { workspaceSlug: "feat", serviceName: "web", hostname: "ui", port: 30002 },
    ];
    const sites = [...(renderCaddyfile(routes).match(/^\S+(?= \{$)/gm) ?? [])];
    expect(sites).toEqual(routes.map((r) => urlFor(r)));
    expect(sites.every((s) => s.startsWith("https://"))).toBe(true);
  });
});
