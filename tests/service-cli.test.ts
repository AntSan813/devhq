/**
 * The `svc` commands as an agent drives them: --json is one line on stdout,
 * a failure exits non-zero, and nothing waits on a terminal.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { setupE2E, stripAnsi } from "./e2e-helpers";
import { cleanupTmpDirs, freePort, PORT_SERVER, tmpDir } from "./helpers";

const TIMEOUT = 30_000;

afterEach(() => cleanupTmpDirs());

/** A project folder (no workspace row) whose `web` is the port-server with an http check, and `worker` a sleep with none. */
function project(): { dir: string; port: number } {
  const dir = realpathSync(tmpDir());
  const port = freePort();
  mkdirSync(join(dir, "web"));
  writeFileSync(
    join(dir, "devhq.yaml"),
    `project:
  name: cli-svc
  workspaces_dir: ${dir}/..
services:
  web:
    path: ./web
    port: ${port}
    start: "${process.execPath} ${PORT_SERVER} {{port}}"
    health:
      http: /
      interval: 100ms
  worker:
    path: ./web
    port: ${freePort()}
    start: sleep 300
`,
  );
  return { dir, port };
}

const oneJsonLine = (stdout: string) => {
  const lines = stdout.trim().split("\n");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]);
};

describe("svc start, wait, ps and stop with --json", () => {
  test(
    "each prints one JSON line, and a wait that fails exits non-zero",
    () => {
      const e2e = setupE2E();
      const { dir } = project();
      const run = (...args: string[]) => e2e.run(args, { cwd: dir });
      try {
        // Not running: why says so (and exits 0: it explained), and a wait fails at once, in one line.
        const whyStopped = run("svc", "why", "web", "--json");
        expect(whyStopped.status).toBe(0);
        expect(oneJsonLine(whyStopped.stdout)).toMatchObject({ ok: false, state: "stopped", cause: "it hasn't been started in this workspace", fix: "devhq svc start web" });
        // Not running: a wait fails at once, saying so, in one line.
        const notYet = run("svc", "wait", "web", "--json");
        expect(notYet.status).toBe(1);
        expect(oneJsonLine(notYet.stdout)).toMatchObject({ ok: false, name: "web", state: "stopped", detail: "isn't running" });

        const started = run("svc", "start", "--wait", "--timeout", "15s", "--json");
        expect(started.status).toBe(0);
        const result = oneJsonLine(started.stdout);
        expect(result.ok).toBe(true);
        expect(result.started.map((s: { name: string }) => s.name)).toEqual(["web", "worker"]);
        expect(result.waited).toEqual([
          expect.objectContaining({ name: "web", ok: true, state: "healthy" }),
          expect.objectContaining({ name: "worker", ok: true, state: "unknown", note: expect.any(String) }),
        ]);
        // The narration went to stderr.
        expect(started.stderr).toContain("Starting");

        const waited = run("svc", "wait", "web");
        expect(waited.status).toBe(0);
        expect(stripAnsi(waited.stdout)).toContain("web is healthy (GET / → 200");

        const why = run("svc", "why", "web", "--json");
        expect(why.status).toBe(0);
        expect(oneJsonLine(why.stdout)).toMatchObject({ ok: true, name: "web", state: "healthy", cause: null });
        const whyText = run("svc", "why", "worker");
        expect(whyText.status).toBe(0);
        expect(stripAnsi(whyText.stdout)).toContain("worker is running, but none of its processes listens on");

        const ps = run("svc", "ps", "--json");
        expect(ps.status).toBe(0);
        expect(oneJsonLine(ps.stdout).services.map((s: { name: string; state: string }) => [s.name, s.state])).toEqual([
          ["web", "healthy"],
          ["worker", "unknown"],
        ]);
      } finally {
        const stopped = run("svc", "stop", "--json");
        expect(stopped.status).toBe(0);
        expect(oneJsonLine(stopped.stdout)).toEqual({ ok: true, stopped: ["worker", "web"], failed: [] });
      }
    },
    TIMEOUT,
  );

  test("a bad --timeout or an unknown service is refused, as one JSON line under --json", () => {
    const e2e = setupE2E();
    const { dir } = project();
    const badTimeout = e2e.run(["svc", "start", "--wait", "--timeout", "soon"], { cwd: dir });
    expect(badTimeout.status).toBe(1);
    expect(badTimeout.stderr + badTimeout.stdout).toContain('--timeout must be a duration such as 90s or 2m, not "soon"');

    const unknown = e2e.run(["svc", "wait", "nope", "--json"], { cwd: dir });
    expect(unknown.status).toBe(1);
    expect(oneJsonLine(unknown.stdout)).toEqual({ ok: false, error: { code: "SERVICE_NOT_FOUND", message: "Unknown service: nope." } });
  });
});

// ── svc logs ────────────────────────────────────────────────────────────────

/** A project whose one service, `talker`, prints a coloured line, then another two seconds later. */
function talker(): string {
  const dir = realpathSync(tmpDir());
  writeFileSync(
    join(dir, "devhq.yaml"),
    `project:
  name: cli-logs
  workspaces_dir: ${dir}/..
services:
  talker:
    path: .
    port: ${freePort()}
    start: "printf '\\\\033[31mfirst\\\\033[0m\\\\n'; sleep 2.2; echo second; sleep 300"
`,
  );
  return dir;
}

/** `at` as --since takes a local date and time to the second. */
const localStamp = (at: number) => {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};

describe("svc logs", () => {
  test(
    "piped: plain text; --since keeps what came after; -f prints and exits, saying why; --json is one line",
    async () => {
      const e2e = setupE2E();
      const dir = talker();
      const run = (...args: string[]) => e2e.run(args, { cwd: dir });
      try {
        expect(run("svc", "start").status).toBe(0);
        const since = Date.now() + 1000;
        await Bun.sleep(2500);

        const all = run("svc", "logs", "talker");
        expect(all.status).toBe(0);
        expect(all.stdout).toBe("first\nsecond\n");

        const later = run("svc", "logs", "talker", "--since", localStamp(since));
        expect(later.stdout).toBe("second\n");

        const followed = run("svc", "logs", "talker", "-f", "--lines", "1");
        expect(followed.status).toBe(0);
        expect(followed.stdout).toBe("second\n");
        expect(followed.stderr).toContain("Not following: stdout isn't a terminal");

        const json = JSON.parse(run("svc", "logs", "talker", "--json", "--since", "1h").stdout.trim());
        expect(json).toMatchObject({ ok: true, name: "talker", lines: ["first", "second"], truncated: false, omitted: 0, sinceUnknown: false });

        const bad = run("svc", "logs", "talker", "--since", "whenever");
        expect(bad.status).toBe(1);
        expect(bad.stdout + bad.stderr).toContain('--since takes a duration (10m, 2h), a time today (14:05) or a date and time (2026-11-25 14:05), not "whenever"');
        expect(run("svc", "logs", "talker", "--lines", "0").status).toBe(1);
      } finally {
        run("svc", "stop");
      }
    },
    TIMEOUT,
  );

  test.skipIf(!Bun.which("python3"))(
    "on a terminal: the service's colours are kept, and -f follows until it is interrupted",
    async () => {
      const e2e = setupE2E();
      const dir = talker();
      try {
        expect(e2e.run(["svc", "start"], { cwd: dir }).status).toBe(0);
        const entry = resolve(import.meta.dir, "..", "src", "index.ts");
        // Allocate a real PTY via Python's stdlib pty module so stdout is a TTY on both Linux and
        // macOS without BSD vs util-linux script(1) flag/buffering differences, forwarding SIGTERM.
        const ptyRunner = [
          "import os, pty, select, signal, subprocess, sys",
          "master, slave = pty.openpty()",
          "p = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, close_fds=True)",
          "os.close(slave)",
          "signal.signal(signal.SIGTERM, lambda *_: p.terminate())",
          "while True:",
          "  r, _, _ = select.select([master], [], [], 0.1)",
          "  if r:",
          "    try: data = os.read(master, 4096)",
          "    except OSError: break",
          "    if not data: break",
          "    os.write(1, data)",
          "  elif p.poll() is not None: break",
          "os.close(master)",
        ].join("\n");
        const tty = Bun.spawn(["python3", "-c", ptyRunner, process.execPath, "run", entry, "svc", "logs", "talker", "-f"], {
          cwd: dir,
          env: { ...process.env, HOME: e2e.home, DEVHQ_HOME: e2e.home },
          stdout: "pipe",
          stderr: "pipe",
          stdin: "pipe",
        });
        await Bun.sleep(3500);
        appendFileSync(join(dir, ".devhq", "logs", "talker.log"), "appended while following\n");
        await Bun.sleep(800);
        tty.kill("SIGTERM");
        const out = await new Response(tty.stdout).text();
        expect(out).toContain("\x1b[31mfirst\x1b[0m");
        expect(out).toContain("second");
        expect(out).toContain("appended while following");
      } finally {
        e2e.run(["svc", "stop"], { cwd: dir });
      }
    },
    TIMEOUT,
  );
});
