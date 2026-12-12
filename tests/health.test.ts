import { afterEach, describe, expect, test } from "bun:test";
import { HEALTH_DEFAULTS, healthOf, parseHealth, probe } from "../src/core/health";
import { parseDuration } from "../src/core/when";
import { cleanupTmpDirs, freePort, pidsRunning, tmpDir, uniqueSleep } from "./helpers";

afterEach(() => cleanupTmpDirs());

const parse = (raw: unknown) => parseHealth(raw, "web", "/x/devhq.yaml");

describe("parseHealth: a service's health block", () => {
  test("one check, with its timing or the defaults", () => {
    expect(parse({ http: "/healthz" })).toEqual({ http: "/healthz", ...HEALTH_DEFAULTS });
    expect(parse({ http: "http://127.0.0.1:{{port}}/up", timeout: "500ms", interval: 2, start_period: "2m" })).toEqual({
      http: "http://127.0.0.1:{{port}}/up",
      timeout_ms: 500,
      interval_ms: 2000,
      start_period_ms: 120_000,
    });
    // tcp: true is the service's own port; a number or a template names another.
    expect(parse({ tcp: true })).toMatchObject({ tcp: "{{port}}" });
    expect(parse({ tcp: 5432 })).toMatchObject({ tcp: "5432" });
    expect(parse({ tcp: "{{db.port}}" })).toMatchObject({ tcp: "{{db.port}}" });
    expect(parse({ command: "pg_isready -p {{port}}" })).toMatchObject({ command: "pg_isready -p {{port}}" });
  });

  test("refuses what isn't one check, naming the service and the fix", () => {
    const refusal = (raw: unknown) => {
      try {
        parse(raw);
      } catch (err) {
        return { message: (err as Error).message, code: (err as { code?: string }).code };
      }
      return null;
    };
    expect(refusal({})).toEqual({ message: "services.web.health names no check: give http, tcp or command.", code: "CONFIG_INVALID" });
    expect(refusal({ http: "/a", tcp: true })?.message).toBe("services.web.health names http and tcp: give one.");
    expect(refusal("/healthz")?.message).toContain("must be a mapping");
    expect(refusal({ http: "healthz" })?.message).toContain("a path on the service's port");
    expect(refusal({ http: "/a", timeout: "soon" })?.message).toContain('timeout must be a duration such as 2s or 500ms, not "soon"');
    expect(refusal({ http: "/a", every: "1s" })?.message).toContain("unknown key: every");
    expect(refusal({ tcp: ["x"] })?.message).toContain("tcp must be true");
    expect(refusal({ command: " " })?.message).toContain("command must be a shell command");
  });

  test("tcp refuses what is neither a port nor a template, so a typo isn't found at the first probe", () => {
    expect(() => parse({ tcp: "typo" })).toThrow('services.web.health tcp must be true (the service\'s port), a port from 1 to 65535, or a template such as "{{db.port}}", not "typo".');
    expect(() => parse({ tcp: 0 })).toThrow("not 0.");
    expect(() => parse({ tcp: 70000 })).toThrow("not 70000.");
    expect(() => parse({ tcp: 54.5 })).toThrow("not 54.5.");
    expect(parse({ tcp: " 5432 " })).toMatchObject({ tcp: "5432" });
  });
});

describe("parseDuration", () => {
  test("units, or seconds when bare; null for anything else", () => {
    expect([parseDuration("500ms"), parseDuration("2s"), parseDuration("10m"), parseDuration("1h"), parseDuration("1d")]).toEqual([
      500, 2000, 600_000, 3_600_000, 86_400_000,
    ]);
    expect([parseDuration(5), parseDuration("1.5"), parseDuration("2 s")]).toEqual([5000, 1500, 2000]);
    expect([parseDuration("soon"), parseDuration("-1s"), parseDuration("")]).toEqual([null, null, null]);
  });
});

describe("healthOf: what a running service's last probe makes it", () => {
  const now = 1_000_000;
  test("a passing check is healthy; a failing one is starting within the start period, then unhealthy", () => {
    expect(healthOf({ probe: { ok: true, detail: "" }, startedAt: now, startPeriodMs: 60_000, now })).toBe("healthy");
    expect(healthOf({ probe: { ok: false, detail: "" }, startedAt: now - 59_000, startPeriodMs: 60_000, now })).toBe("starting");
    expect(healthOf({ probe: { ok: false, detail: "" }, startedAt: now - 60_000, startPeriodMs: 60_000, now })).toBe("unhealthy");
  });

  test("no check is unknown, never healthy; no start time means it has had its time", () => {
    expect(healthOf({ probe: null, startedAt: now, startPeriodMs: 60_000, now })).toBe("unknown");
    expect(healthOf({ probe: { ok: false, detail: "" }, startedAt: null, startPeriodMs: 60_000, now })).toBe("unhealthy");
  });
});

describe("probe, against real sockets and commands", () => {
  test("http: 2xx and 3xx are healthy, the rest are not, and nothing there is said plainly", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        if (path === "/slow") return new Promise((r) => setTimeout(() => r(new Response("late")), 1000));
        if (path === "/moved") return Response.redirect("/login", 302);
        return new Response("", { status: path === "/up" ? 200 : 503 });
      },
    });
    try {
      const at = (path: string) => ({ kind: "http" as const, url: `http://127.0.0.1:${server.port}${path}`, label: path });
      expect(await probe(at("/up"), 1000)).toEqual({ ok: true, detail: "GET /up → 200" });
      expect(await probe(at("/moved"), 1000)).toEqual({ ok: true, detail: "GET /moved → 302" });
      expect(await probe(at("/down"), 1000)).toEqual({ ok: false, detail: "GET /down → 503" });
      expect(await probe(at("/slow"), 100)).toEqual({ ok: false, detail: "GET /slow: no answer in 0.1s" });
    } finally {
      server.stop(true);
    }
    const nothing = freePort();
    expect(await probe({ kind: "http", url: `http://127.0.0.1:${nothing}/up`, label: "/up" }, 1000)).toEqual({
      ok: false,
      detail: "GET /up: connection refused",
    });
  });

  test("tcp: a connection, or nothing listening", async () => {
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try {
      expect(await probe({ kind: "tcp", port: server.port, label: String(server.port) }, 1000)).toEqual({ ok: true, detail: `:${server.port} accepts connections` });
    } finally {
      server.stop(true);
    }
    const nothing = freePort();
    expect(await probe({ kind: "tcp", port: nothing, label: String(nothing) }, 1000)).toEqual({ ok: false, detail: `nothing listens on :${nothing}` });
  });

  test("tcp: a template that fills to no port is a failed probe, never a throw", async () => {
    // `{{$DB_PORT}}` with DB_PORT unset fills to "".
    expect(await probe({ kind: "tcp", port: NaN, label: "" }, 1000)).toEqual({ ok: false, detail: 'health tcp fills to "", not a port' });
    expect(await probe({ kind: "tcp", port: 70000, label: "70000" }, 1000)).toEqual({ ok: false, detail: 'health tcp fills to "70000", not a port' });
  });

  test("command: exit 0 is healthy, another code says it with its first line, a hang is cut off", async () => {
    const cwd = tmpDir();
    const cmd = (command: string) => ({ kind: "command" as const, command, cwd, env: { WHO: "db" } });
    expect(await probe(cmd("test $WHO = db"), 1000)).toEqual({ ok: true, detail: "`test $WHO = db` exited 0" });
    expect(await probe(cmd("echo not ready >&2; exit 2"), 1000)).toEqual({ ok: false, detail: "`echo not ready >&2; exit 2` exited 2: not ready" });
    const started = Date.now();
    expect(await probe(cmd("sleep 5"), 200)).toEqual({ ok: false, detail: "`sleep 5` didn't finish in 0.2s" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test.skipIf(process.platform !== "linux")("command: a timeout ends everything the check started, at its timeout, though a child holds its output", async () => {
    const cwd = tmpDir();
    const cmd = (command: string) => ({ kind: "command" as const, command, cwd, env: {} });
    for (const command of [`sleep ${uniqueSleep()}; echo ok`, `sleep ${uniqueSleep()} & wait`]) {
      const started = Date.now();
      expect(await probe(cmd(command), 200)).toEqual({ ok: false, detail: `\`${command}\` didn't finish in 0.2s` });
      expect(Date.now() - started).toBeLessThan(1000);
      expect(pidsRunning("sleep", command.split(" ")[1])).toEqual([]);
    }
  });

  test.skipIf(process.platform !== "linux")("command: one that exits leaves nothing running, and isn't held up by output a leaver keeps open", async () => {
    const cwd = tmpDir();
    const cmd = (command: string) => ({ kind: "command" as const, command, cwd, env: {} });
    const child = uniqueSleep();
    let started = Date.now();
    expect(await probe(cmd(`sleep ${child} & echo up`), 2000)).toEqual({ ok: true, detail: `\`sleep ${child} & echo up\` exited 0` });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(pidsRunning("sleep", child)).toEqual([]);

    // One that left the probe's group (its own session) can't be ended with it; the probe still answers at once.
    const leaver = uniqueSleep();
    started = Date.now();
    try {
      expect(await probe(cmd(`setsid sleep ${leaver} & exit 3`), 2000)).toEqual({ ok: false, detail: `\`setsid sleep ${leaver} & exit 3\` exited 3` });
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      for (const pid of pidsRunning("sleep", leaver)) process.kill(pid, "SIGKILL");
    }
  });
});
