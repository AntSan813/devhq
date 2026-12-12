import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdirSync, writeFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { cleanupTmpDirs } from "./helpers";
import {
  interpolate,
  topoSort,
  loadConfig,
  loadProjectConfig,
  readConfig,
  findProjectRoot,
  resetConfigCache,
  parseDotEnv,
  loadDotEnv,
  resolveServiceEnv,
  type ServiceConfig,
} from "../src/core/config";
import { DevhqError } from "../src/ui";

beforeEach(() => {
  resetConfigCache();
});

// ── interpolate ─────────────────────────────────────────────────────────────

describe("interpolate", () => {
  const portMap = { api: 3010, web: 3011, worker: 3012 };

  test("replaces {{port}} with current port", () => {
    expect(interpolate("node server.js --port={{port}}", 3010, portMap)).toBe(
      "node server.js --port=3010",
    );
  });

  test("replaces multiple {{port}} occurrences", () => {
    expect(interpolate("{{port}} and {{port}}", 3010, portMap)).toBe(
      "3010 and 3010",
    );
  });

  test("replaces {{service.port}} references", () => {
    expect(interpolate("http://localhost:{{api.port}}", 3011, portMap)).toBe(
      "http://localhost:3010",
    );
  });

  test("replaces mixed port references", () => {
    const tpl = "PORT={{port}} API={{api.port}} WEB={{web.port}}";
    expect(interpolate(tpl, 3012, portMap)).toBe(
      "PORT=3012 API=3010 WEB=3011",
    );
  });

  test("leaves unknown references as-is", () => {
    expect(interpolate("{{unknown.port}}", 3010, portMap)).toBe(
      "{{unknown.port}}",
    );
  });

  test("returns string unchanged when no templates", () => {
    expect(interpolate("node server.js", 3010, portMap)).toBe("node server.js");
  });

  test("resolves {{$VAR}} from dotEnv", () => {
    const dotEnv = { SECRET: "s3cret", DB_PASS: "pass123" };
    expect(interpolate("key={{$SECRET}}", 3010, portMap, dotEnv)).toBe(
      "key=s3cret",
    );
  });

  test("resolves {{$VAR}} from process.env as fallback", () => {
    process.env._WS_TEST_VAR = "from-env";
    expect(interpolate("val={{$_WS_TEST_VAR}}", 3010, portMap, {})).toBe(
      "val=from-env",
    );
    delete process.env._WS_TEST_VAR;
  });

  test("dotEnv takes precedence over process.env", () => {
    process.env._WS_TEST_VAR2 = "from-process";
    const dotEnv = { _WS_TEST_VAR2: "from-dotenv" };
    expect(interpolate("{{$_WS_TEST_VAR2}}", 3010, portMap, dotEnv)).toBe(
      "from-dotenv",
    );
    delete process.env._WS_TEST_VAR2;
  });

  test("missing {{$VAR}} resolves to empty string", () => {
    expect(interpolate("val={{$NONEXISTENT_WS_TEST}}", 3010, portMap, {})).toBe(
      "val=",
    );
  });

  test("handles mixed port and env references", () => {
    const dotEnv = { HOST: "myhost" };
    const tpl = "http://{{$HOST}}:{{port}}/api?ref={{api.port}}";
    expect(interpolate(tpl, 3010, portMap, dotEnv)).toBe(
      "http://myhost:3010/api?ref=3010",
    );
  });
});

// ── parseDotEnv ─────────────────────────────────────────────────────────────

describe("parseDotEnv", () => {
  test("parses simple key=value pairs", () => {
    expect(parseDotEnv("KEY=value\nFOO=bar")).toEqual({
      KEY: "value",
      FOO: "bar",
    });
  });

  test("ignores comments and blank lines", () => {
    expect(parseDotEnv("# comment\n\nKEY=val\n  \n# another")).toEqual({
      KEY: "val",
    });
  });

  test("strips surrounding double quotes", () => {
    expect(parseDotEnv('KEY="hello world"')).toEqual({ KEY: "hello world" });
  });

  test("strips surrounding single quotes", () => {
    expect(parseDotEnv("KEY='hello world'")).toEqual({ KEY: "hello world" });
  });

  test("handles values with equals signs", () => {
    expect(parseDotEnv("URL=postgres://host:5432/db?opt=1")).toEqual({
      URL: "postgres://host:5432/db?opt=1",
    });
  });

  test("returns empty for empty input", () => {
    expect(parseDotEnv("")).toEqual({});
    expect(parseDotEnv("\n\n")).toEqual({});
  });
});

// ── loadDotEnv ──────────────────────────────────────────────────────────────

describe("loadDotEnv", () => {
  test("loads .env file from directory", () => {
    const dir = join(tmpdir(), `ws-test-dotenv-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".env"), "SECRET=abc123\n");

    const result = loadDotEnv(dir);
    expect(result).toEqual({ SECRET: "abc123" });

    rmSync(dir, { recursive: true, force: true });
  });

  test("returns empty for missing .env", () => {
    const dir = join(tmpdir(), `ws-test-noenv-${Date.now()}`);
    mkdirSync(dir, { recursive: true });

    expect(loadDotEnv(dir)).toEqual({});

    rmSync(dir, { recursive: true, force: true });
  });
});

// ── resolveServiceEnv ───────────────────────────────────────────────────────

describe("resolveServiceEnv", () => {
  test("resolves all env values with interpolation", () => {
    const env = {
      PORT: "{{port}}",
      DB_URL: "postgres://localhost:{{db.port}}/myapp",
      SECRET: "{{$MY_SECRET}}",
      STATIC: "hello",
    };
    const portMap = { api: 3010, db: 5442 };
    const dotEnv = { MY_SECRET: "s3cret" };

    const result = resolveServiceEnv(env, 3010, portMap, dotEnv);
    expect(result).toEqual({
      PORT: "3010",
      DB_URL: "postgres://localhost:5442/myapp",
      SECRET: "s3cret",
      STATIC: "hello",
    });
  });
});

// ── topoSort ────────────────────────────────────────────────────────────────

describe("topoSort", () => {
  test("returns services with no deps in definition order", () => {
    const services: Record<string, ServiceConfig> = {
      api: { path: ".", port: 3000, start: "start" },
      web: { path: ".", port: 3001, start: "start" },
    };
    const sorted = topoSort(services);
    expect(sorted).toEqual(["api", "web"]);
  });

  test("puts dependencies before dependents", () => {
    const services: Record<string, ServiceConfig> = {
      web: { path: ".", port: 3001, start: "start", depends_on: ["api"] },
      api: { path: ".", port: 3000, start: "start" },
    };
    const sorted = topoSort(services);
    expect(sorted.indexOf("api")).toBeLessThan(sorted.indexOf("web"));
  });

  test("handles deep dependency chain", () => {
    const services: Record<string, ServiceConfig> = {
      c: { path: ".", port: 3002, start: "start", depends_on: ["b"] },
      b: { path: ".", port: 3001, start: "start", depends_on: ["a"] },
      a: { path: ".", port: 3000, start: "start" },
    };
    const sorted = topoSort(services);
    expect(sorted).toEqual(["a", "b", "c"]);
  });

  test("handles diamond dependencies", () => {
    const services: Record<string, ServiceConfig> = {
      d: { path: ".", port: 3003, start: "start", depends_on: ["b", "c"] },
      c: { path: ".", port: 3002, start: "start", depends_on: ["a"] },
      b: { path: ".", port: 3001, start: "start", depends_on: ["a"] },
      a: { path: ".", port: 3000, start: "start" },
    };
    const sorted = topoSort(services);
    expect(sorted.indexOf("a")).toBeLessThan(sorted.indexOf("b"));
    expect(sorted.indexOf("a")).toBeLessThan(sorted.indexOf("c"));
    expect(sorted.indexOf("b")).toBeLessThan(sorted.indexOf("d"));
    expect(sorted.indexOf("c")).toBeLessThan(sorted.indexOf("d"));
  });

  test("detects circular dependencies", () => {
    const services: Record<string, ServiceConfig> = {
      a: { path: ".", port: 3000, start: "start", depends_on: ["b"] },
      b: { path: ".", port: 3001, start: "start", depends_on: ["a"] },
    };
    expect(() => topoSort(services)).toThrow(/Circular dependency/);
  });

  test("detects self-referencing dependency", () => {
    const services: Record<string, ServiceConfig> = {
      a: { path: ".", port: 3000, start: "start", depends_on: ["a"] },
    };
    expect(() => topoSort(services)).toThrow(/Circular dependency/);
  });
});

// ── loadConfig / findProjectRoot ────────────────────────────────────────────

describe("loadConfig", () => {
  let tmpDir: string;

  function makeTmpProject(yamlContent: string): string {
    tmpDir = join(tmpdir(), `ws-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(join(tmpDir, "devhq.yaml"), yamlContent);
    return tmpDir;
  }

  function cleanup() {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  }

  test("finds project root by walking up", () => {
    const root = makeTmpProject(`
project:
  name: test
  workspaces_dir: /tmp/ws-workspaces
services:
  api:
    path: ./api
    port: 3000
    start: node server.js
`);
    const subDir = join(root, "deep", "nested");
    mkdirSync(subDir, { recursive: true });

    const found = findProjectRoot(subDir);
    expect(found).toBe(root);
    cleanup();
  });

  test("throws when no devhq.yaml found", () => {
    const dir = join(tmpdir(), `devhq-test-empty-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    expect(() => findProjectRoot(dir)).toThrow(/No devhq\.yaml in this directory/);
    rmSync(dir, { recursive: true, force: true });
  });

  test("loads valid config with defaults", () => {
    const root = makeTmpProject(`
project:
  name: myapp
  workspaces_dir: /tmp/ws-test-workspaces
services:
  api:
    path: ./api
    port: 3000
    start: node server.js
`);
    const { config } = loadConfig(root);

    expect(config.project.name).toBe("myapp");
    expect(config.project.base_branch).toBe("main");
    expect(config.services.api.port).toBe(3000);
    expect(config.services.api.start).toBe("node server.js");
    cleanup();
  });

  test("silently ignores legacy port_step in yaml", () => {
    const root = makeTmpProject(`
project:
  name: legacy
  workspaces_dir: /tmp/ws-test-legacy
  port_step: 100
services:
  api:
    path: ./api
    port: 3000
    start: node server.js
`);
    // Loads cleanly; port_step is no longer part of the schema.
    const { config } = loadConfig(root);
    expect(config.project.name).toBe("legacy");
    expect("port_step" in config.project).toBe(false);
    expect(config.services.api.port).toBe(3000);
    cleanup();
  });

  test("silently ignores a leftover checks: block, the retired receipts' check kinds (acme-223), even one that was never valid", () => {
    const root = makeTmpProject(`
project:
  name: legacy
  workspaces_dir: /tmp/ws-test-legacy
services:
  api:
    path: ./api
    port: 3000
    start: node server.js
checks:
  unit tests: [bun test]
  end to end: cd app
`);
    const { config } = loadConfig(root);
    expect(config.project.name).toBe("legacy");
    expect("checks" in config).toBe(false);
    cleanup();
  });

  test("loads lifecycle hooks", () => {
    const root = makeTmpProject(`
project:
  name: myapp
  workspaces_dir: /tmp/ws-test-workspaces
services:
  api:
    path: ./api
    port: 3000
    pre_start: npm install
    start: npm run dev
    post_start: curl localhost:3000/health
    pre_stop: echo draining
    stop: npm run stop
    post_stop: echo done
`);
    const { config } = loadConfig(root);

    expect(config.services.api.pre_start).toBe("npm install");
    expect(config.services.api.start).toBe("npm run dev");
    expect(config.services.api.post_start).toBe("curl localhost:3000/health");
    expect(config.services.api.pre_stop).toBe("echo draining");
    expect(config.services.api.stop).toBe("npm run stop");
    expect(config.services.api.post_stop).toBe("echo done");
    cleanup();
  });

  test("loads service env", () => {
    const root = makeTmpProject(`
project:
  name: myapp
  workspaces_dir: /tmp/ws-test-workspaces
services:
  api:
    path: ./api
    port: 3000
    start: npm run dev
    env:
      PORT: "{{port}}"
      DB_URL: "postgres://localhost:5432/mydb"
`);
    const { config } = loadConfig(root);

    expect(config.services.api.env).toEqual({
      PORT: "{{port}}",
      DB_URL: "postgres://localhost:5432/mydb",
    });
    cleanup();
  });

  test("rejects config without project.name", () => {
    const root = makeTmpProject(`
project:
  workspaces_dir: /tmp/test
services:
  api:
    path: .
    port: 3000
    start: node server.js
`);
    expect(() => loadConfig(root)).toThrow(/project\.name/);
    cleanup();
  });

  test("rejects config without services", () => {
    const root = makeTmpProject(`
project:
  name: test
  workspaces_dir: /tmp/test
services: {}
`);
    expect(() => loadConfig(root)).toThrow(/defines no services/);
    cleanup();
  });

  test("rejects service with unknown dependency", () => {
    const root = makeTmpProject(`
project:
  name: test
  workspaces_dir: /tmp/test
services:
  api:
    path: .
    port: 3000
    start: node server.js
    depends_on:
      - missing
`);
    expect(() => loadConfig(root)).toThrow(/unknown service "missing"/);
    cleanup();
  });

  test("rejects service without start command", () => {
    const root = makeTmpProject(`
project:
  name: test
  workspaces_dir: /tmp/test
services:
  api:
    path: .
    port: 3000
`);
    expect(() => loadConfig(root)).toThrow(/missing `start`/);
    cleanup();
  });

  test("rejects service without required fields", () => {
    const root = makeTmpProject(`
project:
  name: test
  workspaces_dir: /tmp/test
services:
  api:
    path: .
    start: node server.js
`);
    expect(() => loadConfig(root)).toThrow(/missing `port`/);
    cleanup();
  });

  test("refuses what devhq can't run: a cycle in depends_on, a value of the wrong type, a second document (the S4-J review's 3 and 4)", () => {
    const head = "project:\n  name: test\n  workspaces_dir: /tmp/test\nservices:\n";
    const cases: [string, RegExp][] = [
      [`${head}  a:\n    path: .\n    port: 3000\n    start: x\n    depends_on: [b]\n  b:\n    path: .\n    port: 3001\n    start: y\n    depends_on: [a]\n`, /Circular dependency in services: a → b → a\./],
      [`${head}  a:\n    path: .\n    port: 3000\n    start: x\n    env:\n      PORT: 3000\n`, /services\.a\.env\.PORT must be text/],
      [`${head}  a:\n    path: .\n    port: 70000\n    start: x\n`, /`port` must be a whole number from 1 to 65535/],
      [`${head}  a:\n    path: .\n    port: 3000\n    start: x\n    depends_on: [constructor]\n`, /unknown service "constructor"/],
      [`${head}  a:\n    path: .\n    port: 3000\n    start: x\n---\nmore: 1\n`, /more than one YAML document/],
    ];
    for (const [text, said] of cases) {
      const root = makeTmpProject(text);
      expect(() => readConfig(root)).toThrow(said);
      try {
        readConfig(root);
      } catch (err) {
        expect((err as DevhqError).code).toBe("CONFIG_INVALID");
      }
      cleanup();
    }
  });

  test("reads a service's health check, and refuses a malformed one", () => {
    const yamlWith = (health: string) => `
project:
  name: test
  workspaces_dir: /tmp/test
services:
  api:
    path: .
    port: 3000
    start: node server.js
    health:
${health}
`;
    resetConfigCache();
    expect(loadConfig(makeTmpProject(yamlWith("      http: /healthz\n      timeout: 500ms"))).config.services.api.health).toEqual({
      http: "/healthz",
      timeout_ms: 500,
      interval_ms: 1000,
      start_period_ms: 60_000,
    });
    cleanup();
    resetConfigCache();
    expect(() => loadConfig(makeTmpProject(yamlWith("      http: /a\n      tcp: true")))).toThrow(/services\.api\.health names http and tcp/);
    cleanup();
  });

  test("reads a service's install and setup, and refuses a setup that isn't a command", () => {
    const yamlWith = (extra: string) => `
project:
  name: test
  workspaces_dir: /tmp/test
services:
  api:
    path: .
    port: 3000
    start: node server.js
${extra}
`;
    resetConfigCache();
    const { config } = loadConfig(makeTmpProject(yamlWith("    install: bun install\n    setup: bun run migrate")));
    expect([config.services.api.install, config.services.api.setup]).toEqual([{ run: "bun install", inputs: null }, "bun run migrate"]);
    cleanup();
    resetConfigCache();
    expect(() => loadConfig(makeTmpProject(yamlWith("    setup: [migrate]")))).toThrow("services.api.setup must be a shell command.");
    cleanup();
  });
});

// ── loadConfig's cache vs readConfig / loadProjectConfig ──────────────────────

describe("reading several projects' configs in one process", () => {
  function project(name: string): string {
    const dir = join(tmpdir(), `ws-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "devhq.yaml"),
      `project:\n  name: ${name}\n  workspaces_dir: ./ws\nservices:\n  api:\n    path: .\n    port: 3000\n    start: "true"\n`,
    );
    return dir;
  }

  test("loadConfig keeps the first project; readConfig and loadProjectConfig read each one", () => {
    const a = project("alpha");
    const b = project("beta");
    try {
      expect(loadConfig(a).config.project.name).toBe("alpha");
      expect(loadConfig(b).config.project.name).toBe("alpha"); // cached
      expect(readConfig(b).config.project.name).toBe("beta");
      expect(loadProjectConfig(b)?.project.name).toBe("beta");
      // ...and neither disturbs the cache the rest of the process relies on.
      expect(loadConfig().config.project.name).toBe("alpha");
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });

  test("loadProjectConfig is null for a repo without a usable devhq.yaml", () => {
    expect(loadProjectConfig(join(tmpdir(), "devhq-no-such-repo"))).toBeNull();
  });
});
