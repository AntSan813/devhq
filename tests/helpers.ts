import { spawnSync } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import type { TmuxRunner } from "../src/core/tmux";

/**
 * Track temp dirs for cleanup.
 */
const _dirs: string[] = [];

export function tmpDir(): string {
  const dir = join(
    tmpdir(),
    `ws-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  const real = realpathSync(dir);
  _dirs.push(real);
  return real;
}

export function cleanupTmpDirs(): void {
  for (const d of _dirs) {
    rmSync(d, { recursive: true, force: true });
  }
  _dirs.length = 0;
}

export interface FileState {
  size: number;
  mtimeMs: number;
  sha1: string;
}

/**
 * Every regular file directly in `dir`, with what would show a write: for
 * proving a read-only command changed nothing and created nothing there.
 */
export function filesIn(dir: string): Record<string, FileState> {
  const out: Record<string, FileState> = {};
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = statSync(p);
    if (!st.isFile()) continue;
    out[name] = {
      size: st.size,
      mtimeMs: st.mtimeMs,
      sha1: createHash("sha1").update(readFileSync(p)).digest("hex"),
    };
  }
  return out;
}

// ── A database another program has open, or died holding ───────────────────

/** A bun script that opens $DEVHQ_TEST_DB, runs $DEVHQ_TEST_SQL leaving its commits in the -wal, then runs `then`. */
const writerScript = (then: string) => `
  import { Database } from "bun:sqlite";
  const db = new Database(process.env.DEVHQ_TEST_DB);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA wal_autocheckpoint = 0");
  db.exec(process.env.DEVHQ_TEST_SQL);
  ${then}
`;

/**
 * Run `sql` on the database at `path` in another process that then dies
 * without checkpointing: the commits stay only in the -wal, with the -shm
 * beside it. A devhq or Conn killed leaves that, and so did every v1 run on
 * bun 1.3.9, whose close() of a connection with an unfinalized statement
 * never closed it. bun 1.4 closes every connection when the process exits,
 * checkpointing, so the process kills itself.
 */
export function writeAndDie(path: string, sql: string): void {
  const r = spawnSync(process.execPath, ["-e", writerScript('process.kill(process.pid, "SIGKILL");')], {
    encoding: "utf8",
    env: { ...process.env, DEVHQ_TEST_DB: path, DEVHQ_TEST_SQL: sql },
  });
  if (r.signal !== "SIGKILL") throw new Error(`the writer ended otherwise than killed (${r.status}): ${r.stderr}`);
}

/**
 * Run `sql` on the database at `path` in another process that keeps its
 * connection open, as a live devhq or Conn does, until `release()`: the
 * commits stay only in the -wal, with the -shm the connection shares. Not
 * a connection of the test's own: that would share this process's locks
 * on the file with the code under test.
 */
export async function writeAndHold(path: string, sql: string): Promise<{ release(): Promise<void> }> {
  const child = Bun.spawn([process.execPath, "-e", writerScript('console.log("held"); for await (const _ of Bun.stdin.stream()) {}')], {
    env: { ...process.env, DEVHQ_TEST_DB: path, DEVHQ_TEST_SQL: sql },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const release = async () => {
    child.stdin.end();
    await child.exited;
  };
  const reader = child.stdout.getReader();
  let heard = "";
  while (!heard.includes("held\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the writer ended before it held the database: ${await new Response(child.stderr).text()}`);
    heard += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return { release };
}

/**
 * Capture all stdout output (console.log + process.stdout.write) during fn().
 * Returns the raw string. Use stripAnsi() to compare visible text.
 */
export function captureOutput(fn: () => void): string {
  const chunks: string[] = [];
  const origLog = console.log;
  const origError = console.error;
  const origWrite = process.stdout.write.bind(process.stdout);

  console.log = (...args: unknown[]) => {
    chunks.push(args.map(String).join(" ") + "\n");
  };
  console.error = (...args: unknown[]) => {
    chunks.push(args.map(String).join(" ") + "\n");
  };
  process.stdout.write = ((data: string | Uint8Array) => {
    chunks.push(String(data));
    return true;
  }) as typeof process.stdout.write;

  try {
    fn();
  } finally {
    console.log = origLog;
    console.error = origError;
    process.stdout.write = origWrite;
  }
  return chunks.join("");
}

// ── Real services on real ports ─────────────────────────────────────────────

/** `bun tests/port-server.ts <port>`: a tiny HTTP server that reports its env. */
export const PORT_SERVER = join(import.meta.dir, "port-server.ts");

/** A TCP port that was free a moment ago (the OS picks it). */
export function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port!;
  server.stop(true);
  return port;
}

/**
 * `count` ports in a row that were free a moment ago, as a range to
 * allocate from (ports.ts setPortRange): a test that starts real services
 * on its workspace's ports takes these, so two suites run at once don't
 * both bind the default range's first ports.
 */
export function freePortRange(count: number): { from: number; to: number } {
  const bindable = (port: number) => {
    try {
      Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() }).stop(true);
      return true;
    } catch {
      return false;
    }
  };
  for (let tries = 0; tries < 50; tries++) {
    // Below the kernel's ephemeral ports, where the OS hands out none of its own.
    const from = 20_000 + Math.floor(Math.random() * 10_000);
    const range = Array.from({ length: count }, (_, i) => from + i);
    if (range.every(bindable)) return { from, to: from + count - 1 };
  }
  throw new Error(`no ${count} free ports in a row found`);
}

/** What the port-server on `port` answers, or null if nothing answers. */
export async function askPortServer(port: number): Promise<Record<string, unknown> | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) });
    return (await r.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Poll until the port-server on `port` answers (or `timeoutMs` passes). */
export async function waitForPortServer(
  port: number,
  timeoutMs = 5000,
): Promise<Record<string, unknown> | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answer = await askPortServer(port);
    if (answer || Date.now() > deadline) return answer;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Process `pid`'s session ID (POSIX getsid(2)), portable across Linux and macOS. */
export function sessionOf(pid: number): number | null {
  const r = spawnSync("python3", ["-c", "import os, sys; print(os.getsid(int(sys.argv[1])))", String(pid)], { encoding: "utf8" });
  if (r.status !== 0) return null;
  const n = Number(r.stdout.trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * The pids of live processes whose command line is exactly `argv`: for
 * finding what a test's command left running, by an argument no other
 * process has (`sleep 37.5124`, say). Reads /proc on Linux, `ps` on macOS.
 */
export function pidsRunning(...argv: string[]): number[] {
  if (existsSync("/proc")) {
    const want = argv.join("\0") + "\0";
    return readdirSync("/proc")
      .filter((e) => /^\d+$/.test(e))
      .filter((e) => {
        try {
          return readFileSync(`/proc/${e}/cmdline`, "utf8") === want && !readFileSync(`/proc/${e}/stat`, "utf8").includes(") Z ");
        } catch {
          return false; // Gone since the listing.
        }
      })
      .map(Number);
  }
  const want = argv.join(" ");
  const r = spawnSync("ps", ["-w", "-w", "-a", "-x", "-o", "pid=,state=,args="], { encoding: "utf8" });
  if (r.status !== 0) return [];
  const pids: number[] = [];
  for (const line of r.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!m || m[2].startsWith("Z")) continue;
    if (m[3].trim() === want) pids.push(Number(m[1]));
  }
  return pids;
}

/** A sleep's length no other process will have, to find it by (pidsRunning). */
export const uniqueSleep = (): string => `${30 + Math.floor(Math.random() * 1000)}.${Math.floor(Math.random() * 100_000)}`;

// ── A tmux that only answers what exists ────────────────────────────────────

/**
 * A TmuxRunner whose server holds `windows` ("session:window" each): it
 * answers which sessions and windows exist, kills them, and accepts every
 * other command, recording them all. For tests of code that asks tmux what's
 * live and stops it (core/agents.ts) without driving whole sessions.
 */
export function fakeTmux(windows: string[] = []): { runner: TmuxRunner; calls: string[][]; windows: () => string[] } {
  const calls: string[][] = [];
  let held = [...windows];
  const answer = (stdout = "", status = 0) =>
    ({ status, stdout, stderr: "", signal: null, pid: 0, output: [] }) as unknown as ReturnType<TmuxRunner>;
  const target = (args: string[]) => (args[args.indexOf("-t") + 1] ?? "").replace(/(^|:)=/g, "$1");
  const sessionOf = (w: string) => w.slice(0, w.indexOf(":"));
  const runner: TmuxRunner = (args) => {
    calls.push(args);
    const [verb] = args;
    if (verb === "list-windows" && args.includes("-a")) return answer(held.map((w) => w.replace(":", "\t") + "\n").join(""));
    if (verb === "list-windows") return answer(held.filter((w) => sessionOf(w) === target(args)).map((w) => w.slice(w.indexOf(":") + 1) + "\n").join(""));
    if (verb === "has-session") return answer("", held.some((w) => sessionOf(w) === target(args)) ? 0 : 1);
    if (verb === "kill-session") held = held.filter((w) => sessionOf(w) !== target(args));
    if (verb === "kill-window") held = held.filter((w) => w !== target(args));
    return answer();
  };
  return { runner, calls, windows: () => [...held] };
}

/**
 * Y9: every sentence on a page says Herdr, and `hc` is only ever inside a
 * command, in the typed face. The page's text with each command taken out
 * (typed spans, command boxes, the screen's reading), and the "hc" left in
 * what remains, each with a little of its context.
 */
export function hcInSentences(page: string): string[] {
  const text = page
    .replace(/<(script|style|svg)\b[\s\S]*?<\/\1>/g, " ")
    .replace(/<span class="typed(?: [^"]*)?">[^<]*<\/span>/g, " ")
    .replace(/<(code|pre)\b[^>]*>[\s\S]*?<\/\1>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ");
  return [...text.matchAll(/(?<![\w.\/-])hc(?![\w-])/g)].map((m) => text.slice(Math.max(0, m.index! - 40), m.index! + 40));
}
