/**
 * Reading a service's log (`.devhq/logs/<service>.log`) back: its last lines,
 * the lines since a moment (from the times file its wrapper keeps beside it,
 * core/process.ts), as plain text for anything that isn't a terminal, and
 * following it as it grows.
 */
import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "fs";
import { runFiles } from "./process";

/**
 * Terminal control sequences: CSI (colours, cursor moves, erasing), OSC
 * (titles, links) and the two-character escapes. A service writes them into
 * its log when it thinks it has a terminal, or is told to colour anyway.
 */
const CONTROL = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/**
 * A log line as plain text: no control sequences, and of a line redrawn
 * with carriage returns (a progress bar), what was left showing.
 */
export function plainLine(line: string): string {
  const text = line.replace(CONTROL, "").replace(/\r+$/, "");
  const shown = text.split("\r").filter((part) => part !== "");
  return shown.length > 0 ? shown[shown.length - 1] : "";
}

/** How much of a log's end to read at a time for its last lines: enough for most, without reading a large log whole. */
const TAIL_CHUNK = 64 * 1024;

/**
 * The lines in the first `size` bytes of `fd`: every one, or, given `n`,
 * enough of the end for its last `n` (and the piece before them, so the
 * caller can tell whether there are more).
 */
function linesOf(fd: number, size: number, n: number | null): string[] {
  let start = size;
  const chunks: Buffer[] = [];
  let newlines = 0;
  // Read back a chunk at a time until the last n lines are whole (n + 1 newlines: the first piece may be cut), or the start.
  // Decoded once at the end, so a character a chunk boundary splits is read whole.
  while (start > 0 && (n === null || newlines <= n)) {
    const from = n === null ? 0 : Math.max(0, start - TAIL_CHUNK);
    const buf = Buffer.alloc(start - from);
    readSync(fd, buf, 0, buf.length, from);
    chunks.unshift(buf);
    for (const byte of buf) if (byte === 0x0a) newlines++;
    start = from;
  }
  const lines = Buffer.concat(chunks).toString("utf8").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** The last `n` lines of a file, as written; [] when it is missing or empty. */
export function lastLines(path: string, n: number): string[] {
  return n <= 0 ? [] : (readLog(path, { lines: n })?.lines ?? []);
}

/** The last `n` lines of a service's log as plain text, for a reason to print beside a failure. */
export function logTail(logFile: string, n = 20): string[] {
  return lastLines(logFile, n).map(plainLine);
}

// ── Since a moment ──────────────────────────────────────────────────────────

/**
 * The index of the first line of `logFile` written at or after `sinceMs`, to
 * the second, from its times file (`<epoch s> <first line that second>` per
 * line); null when the log has no times (its service was started before
 * devhq kept them). Past the last line when none was.
 */
export function firstLineSince(logFile: string, sinceMs: number): number | null {
  let text: string;
  try {
    text = readFileSync(runFiles(logFile).times, "utf8");
  } catch {
    return null;
  }
  const marks = text
    .split("\n")
    .map((l) => l.split(" ").map(Number))
    .filter(([sec, line]) => Number.isInteger(sec) && Number.isInteger(line));
  if (marks.length === 0) return null;
  // Whole seconds: a line in the second `sinceMs` falls in is kept.
  const since = Math.floor(sinceMs / 1000);
  return marks.find(([sec]) => sec >= since)?.[1] ?? Infinity;
}

/** What `svc logs` reads. */
export interface LogRead {
  /** The lines, as written. */
  lines: string[];
  /** Whether earlier lines (in the window, with a since) were left out. */
  truncated: boolean;
  /** How many, when counted: in a since window. A plain tail reads only the log's end, so doesn't count. */
  omitted: number | null;
  /** A since was asked, but the log has no line times, so the window is the whole log. */
  sinceUnknown: boolean;
  /** The bytes read: where a follow picks up. */
  size: number;
  /** The inode of the file read: a follow can tell a log a restart replaced from the one it read. */
  ino: number;
}

/**
 * The last `lines` lines of `logFile`, of those written since `sinceMs` when
 * given. Null when there is no log.
 */
export function readLog(logFile: string, o: { sinceMs?: number | null; lines: number }): LogRead | null {
  let fd: number;
  try {
    fd = openSync(logFile, "r");
  } catch {
    return null;
  }
  try {
    const { size, ino } = fstatSync(fd);
    if (o.sinceMs === undefined || o.sinceMs === null) {
      // Without a since only the end is read: a log can be large.
      const end = linesOf(fd, size, o.lines);
      const lines = end.slice(-o.lines);
      return { lines, truncated: end.length > lines.length, omitted: null, sinceUnknown: false, size, ino };
    }
    const from = firstLineSince(logFile, o.sinceMs);
    const all = linesOf(fd, size, null);
    const window = all.slice(from ?? 0);
    const lines = window.slice(-o.lines);
    const omitted = window.length - lines.length;
    return { lines, truncated: omitted > 0, omitted, sinceUnknown: from === null && all.length > 0, size, ino };
  } finally {
    closeSync(fd);
  }
}

// ── Following ───────────────────────────────────────────────────────────────

/** How often a follow looks for more. */
const FOLLOW_MS = 200;

/**
 * Write what `logFile` gains after where `from` (readLog's answer) left it,
 * as it comes, until `signal` aborts. A restart replaces the log with a new
 * file (spawnService), so a log whose inode is no longer the one being read
 * is a restart however fast it came, and however long the new log already
 * is: the rest of the old one is written, `onRestart` is told, and the
 * follow goes on from the new one's start. The file being read is held
 * open, so the new one can't be given its inode. A log cut short in place
 * is started over the same way.
 */
export async function followLog(
  logFile: string,
  from: Pick<LogRead, "size" | "ino">,
  o: { write(chunk: Buffer): void; onRestart(): void; signal: AbortSignal; everyMs?: number },
): Promise<void> {
  const open = (): { fd: number; ino: number } | null => {
    try {
      const fd = openSync(logFile, "r");
      return { fd, ino: fstatSync(fd).ino };
    } catch {
      return null; // Gone: a restart is about to make it again.
    }
  };
  /** Write what the file open as `fd` has gained past `offset`; the new offset. */
  const drain = (fd: number, offset: number): number => {
    const size = fstatSync(fd).size;
    if (size <= offset) return offset;
    const buf = Buffer.alloc(size - offset);
    const read = readSync(fd, buf, 0, buf.length, offset);
    o.write(buf.subarray(0, read));
    return offset + read;
  };

  let file = open();
  let offset = from.size;
  const restart = () => {
    o.onRestart();
    offset = 0;
  };
  // Replaced between its reading and this follow.
  if (file && file.ino !== from.ino) restart();
  try {
    while (!o.signal.aborted) {
      let ino: number | null;
      try {
        ino = statSync(logFile).ino;
      } catch {
        ino = null;
      }
      if (ino !== null && ino !== file?.ino) {
        if (file) {
          drain(file.fd, offset);
          closeSync(file.fd);
        }
        file = open();
        restart();
      }
      if (file) {
        if (fstatSync(file.fd).size < offset) restart();
        offset = drain(file.fd, offset);
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          o.signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, o.everyMs ?? FOLLOW_MS);
        o.signal.addEventListener("abort", done);
      });
    }
  } finally {
    if (file) closeSync(file.fd);
  }
}
