/**
 * The transcript cache, `~/.devhq/cache/transcripts.db`: each transcript's
 * ChatRecord and how far it was read, so a refresh reads only what was
 * appended since, and the commands and edits read from it so far. It is
 * separate from `devhq.db` and holds nothing that isn't in the harnesses'
 * own files: delete it and the next refresh rebuilds it.
 */
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { configureConnection } from "../db";
import { devhqDir, homeDir } from "../paths";
import { foundFile, isMissing, messageOf, versionOf } from "./fold";
import { isCompressed } from "./lines";
import { claudeReader } from "./readers/claude";
import { codexReader } from "./readers/codex";
import type { HarnessId } from "../harness-id";
import {
  DEVHQ_RULES,
  type ChatRecord,
  type FoundFile,
  type Reading,
  type ReadRules,
  type SessionAction,
  type TranscriptReader,
  type Unlisted,
} from "./reader";

/** Bumped when the tables change: the cache is then dropped and rebuilt, never migrated. */
const SCHEMA_VERSION = 3;

const DAY_MS = 24 * 60 * 60 * 1000;
// A transcript last written this long ago, and never read, is history no page shows.
const UNSEEN_HORIZON_DAYS = 45;

const READERS: readonly TranscriptReader[] = [claudeReader, codexReader];

const cacheFile = (): string => join(devhqDir(), "cache", "transcripts.db");

export interface CacheOptions {
  /** Whose transcripts: the readers' roots are under it. Default: devhq's home folder. */
  home?: string;
  /** The cache database. Default: `~/.devhq/cache/transcripts.db`. */
  file?: string;
  readers?: readonly TranscriptReader[];
  rules?: ReadRules;
  /** Epoch ms. A transcript never read before, and last written before this, is skipped. Default: 45 days ago. */
  unseenNewerThan?: number;
}

export interface RefreshResult {
  /** Transcripts found. */
  files: number;
  /** Transcripts read, in whole or from where the last read stopped. */
  read: number;
  /** Bytes read from disk: a compressed transcript's whole size, each time it is read. */
  bytesRead: number;
  /** Records dropped because their transcript is gone. */
  dropped: number;
  /** Transcripts, and folders of them, that couldn't be read or listed this time. */
  failed: { path: string; message: string }[];
}

export interface TranscriptCache {
  /**
   * Reads new and changed transcripts, and drops the records of deleted ones:
   * those not found where discovery could look, when it found any at all.
   */
  refresh(): Promise<RefreshResult>;
  /**
   * Reads the new and changed transcripts of these folders only: those a
   * reader can find by folder, those already stored under one (a
   * subagent's too), and, for a harness that files them by date, those
   * started lately, whichever folder they are of. Cheap enough for a page
   * to ask; it drops nothing, since it doesn't look everywhere, and finds
   * an older transcript devhq never read only once a full refresh has.
   */
  refreshFolders(folders: readonly string[]): Promise<RefreshResult>;
  /** The chats the harnesses filed under `folder`, most recently active first. */
  chatsForFolder(folder: string): ChatRecord[];
  /** Every chat with activity at or after `at` (epoch ms), most recently active first. */
  chatsActiveSince(at: number): ChatRecord[];
  chatBySession(harness: HarnessId, sessionId: string): ChatRecord | null;
  close(): void;
}

/** Historical cache schema for session command/edit summaries. */
export interface SessionActions {
  /**
   * The commands a session ran and the edits it made, its subagents' with
   * them, by time, each once. `mark` changes whenever one is read or
   * dropped, so a caller can tell nothing changed without comparing them.
   */
  actionsOf(harness: HarnessId, sessionId: string): { actions: SessionAction[]; mark: string };
  /** actionsOf's mark alone, counted without reading the actions. */
  actionsMark(harness: HarnessId, sessionId: string): string;
  /**
   * Whether the cache has read every transcript of the session it knows to
   * its end: each still the file it read (inode, size, mtime, as a refresh
   * tells a changed one), by a stat of each and no read. One deleted since
   * has nothing more to read, and a session it knows no transcript of has
   * nothing it could read yet (a receipt says devhq hasn't found one).
   */
  caughtUp(harness: HarnessId, sessionId: string): boolean;
}

/** The cache as a page or a verb reads it: its chats, and the sessions' actions. */
export type TranscriptStore = TranscriptCache & SessionActions;

/** An actions mark from how many actions there are and the newest's seq: a seq is never used again. */
const markOf = (count: number, last: number): string => `${count}.${last}`;

/** The mark of a session the cache has read no actions of. */
export const NO_ACTIONS = markOf(0, 0);

interface StoredFile {
  file: string;
  folded_with: string;
  size: number;
  mtime_ms: number;
  ino: number;
  byte_offset: number;
  tail_hash: string;
}

const SCHEMA = `
  CREATE TABLE transcripts (
    file             TEXT PRIMARY KEY,
    harness          TEXT NOT NULL,
    folded_with      TEXT NOT NULL,
    size             INTEGER NOT NULL,
    mtime_ms         INTEGER NOT NULL,
    ino              INTEGER NOT NULL,
    byte_offset      INTEGER NOT NULL,
    tail_hash        TEXT NOT NULL,
    carry            TEXT NOT NULL,
    session_id       TEXT,
    folder           TEXT,
    last_activity_at INTEGER,
    chat             TEXT
  );
  CREATE INDEX transcripts_folder ON transcripts (folder, last_activity_at);
  CREATE INDEX transcripts_session ON transcripts (harness, session_id);
  CREATE TABLE actions (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    file        TEXT NOT NULL,
    harness     TEXT NOT NULL,
    session_id  TEXT NOT NULL,
    ref         TEXT NOT NULL,
    kind        TEXT NOT NULL,
    at          INTEGER NOT NULL,
    what        TEXT NOT NULL,
    exit_code   INTEGER,
    duration_ms INTEGER,
    note        TEXT,
    UNIQUE (file, ref)
  );
  CREATE INDEX actions_session ON actions (harness, session_id);
`;

// Made on every open, so a cache built before it gains it without a rebuild:
// an index changes no record. chatsActiveSince reads through it.
const INDEXES = "CREATE INDEX IF NOT EXISTS transcripts_activity ON transcripts (last_activity_at)";

const isUnreadable = (err: unknown): boolean => {
  const code = (err as { code?: unknown }).code;
  return code === "SQLITE_NOTADB" || code === "SQLITE_CORRUPT";
};

function openOnce(file: string): Database {
  const db = new Database(file, { create: true });
  try {
    configureConnection(db);
    // A cache can lose its last writes in a crash without harm; it is rebuilt from the files.
    db.exec("PRAGMA synchronous = NORMAL");
    // Immediate, and checked again inside, so two devhqs opening a new cache at once build it once.
    db.transaction(() => {
      const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
      if (user_version !== SCHEMA_VERSION) {
        db.exec("DROP TABLE IF EXISTS transcripts");
        db.exec("DROP TABLE IF EXISTS actions");
        db.exec(SCHEMA);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
      db.exec(INDEXES);
    }).immediate();
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** A new, empty cache in place of one that can't be read. */
function startOver(file: string): Database {
  for (const part of [file, `${file}-wal`, `${file}-shm`]) rmSync(part, { force: true });
  return openOnce(file);
}

/** Opens the cache, starting a new one in place of a file that isn't a database. */
function openCache(file: string): Database {
  mkdirSync(dirname(file), { recursive: true });
  try {
    return openOnce(file);
  } catch (err) {
    if (!isUnreadable(err)) throw err;
    return startOver(file);
  }
}

// Enough bytes that a file rewritten in place almost never repeats them just before the old offset.
const TAIL_BYTES = 64;

/** A hash of the bytes just before `offset`: the end of what a read has seen. */
async function tailHash(file: string, offset: number): Promise<string> {
  const tail = await Bun.file(file).slice(Math.max(0, offset - TAIL_BYTES), offset).bytes();
  return Bun.hash(tail).toString(16);
}

/**
 * Whether a read can carry on from where the last one stopped: the same
 * fold, the same file (a rotated one has a new inode), still as long as the
 * offset (a truncated one isn't), and the bytes just before the offset as
 * they were (a file rewritten in place may still have a line end there).
 * Otherwise it is read from its start. A compressed file always is: it
 * can't be entered partway, so a reader reads it whole whatever it is given.
 */
async function canResume(row: StoredFile, found: FoundFile, foldedWith: string): Promise<boolean> {
  if (row.folded_with !== foldedWith || row.ino !== found.ino || found.size < row.byte_offset) return false;
  if (isCompressed(found.file)) return false;
  return (await tailHash(found.file, row.byte_offset)) === row.tail_hash;
}

const isWithin = (file: string, path: string): boolean => file === path || file.startsWith(path + sep);

/** Whether a stored record was read from this version of the file: same inode, size and mtime. */
const sameVersion = (row: Pick<StoredFile, "ino" | "size" | "mtime_ms">, found: Omit<FoundFile, "file">): boolean =>
  row.ino === found.ino && row.size === found.size && row.mtime_ms === found.mtimeMs;

/** Whether a stored record still stands for the file as found: same fold, and the same version of the file. */
const isUnchanged = (row: StoredFile | undefined, found: FoundFile, foldedWith: string): boolean =>
  row !== undefined && row.folded_with === foldedWith && sameVersion(row, found);

/** What tells that a file changed, as for a transcript: its inode, size and mtime. Null when it doesn't exist. */
async function statKey(file: string): Promise<string | null> {
  try {
    const { ino, size, mtimeMs } = await stat(file);
    return `${ino}:${size}:${mtimeMs}`;
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/** A reader's title index as last read. */
interface Titles {
  readonly key: string | null;
  readonly byId: ReadonlyMap<string, string>;
}

const titled = (chat: ChatRecord | null, titles: Titles | null): ChatRecord | null =>
  chat === null || titles === null ? chat : { ...chat, title: titles.byId.get(chat.sessionId) ?? null };

/** What one refresh of one reader works with. */
interface Pass {
  readonly reader: TranscriptReader;
  /** A record depends on the code and the rules that folded it; a change to either rebuilds it. */
  readonly foldedWith: string;
  readonly unseenNewerThan: number;
  /** Null when the reader has no title index, or none could be read yet. */
  readonly titles: Titles | null;
  readonly result: RefreshResult;
}

const parseChat = (json: string | null): ChatRecord | null =>
  json === null ? null : (JSON.parse(json) as ChatRecord);

export function openTranscriptCache(options: CacheOptions = {}): TranscriptStore {
  const home = options.home ?? homeDir();
  const readers = options.readers ?? READERS;
  const rules = options.rules ?? DEVHQ_RULES;
  const dbFile = options.file ?? cacheFile();
  let db = openCache(dbFile);

  const storedFiles = (harness: HarnessId): StoredFile[] =>
    db
      .query("SELECT file, folded_with, size, mtime_ms, ino, byte_offset, tail_hash FROM transcripts WHERE harness = ?")
      .all(harness) as StoredFile[];

  /** The stored transcripts a harness filed under any of `folders`. */
  const storedIn = (harness: HarnessId, folders: readonly string[]): string[] =>
    (
      db
        .query(`SELECT file FROM transcripts WHERE harness = ? AND folder IN (${folders.map(() => "?").join(", ")})`)
        .all(harness, ...folders) as { file: string }[]
    ).map((row) => row.file);

  /** Where a transcript's last read stopped; null when what it stored can't be parsed, so it is read again. */
  const storedReading = (file: string): Reading | null => {
    const row = db.query("SELECT chat, byte_offset, carry FROM transcripts WHERE file = ?").get(file) as {
      chat: string | null;
      byte_offset: number;
      carry: string;
    };
    try {
      return { chat: parseChat(row.chat), offset: row.byte_offset, carry: JSON.parse(row.carry), actions: [] };
    } catch {
      return null;
    }
  };

  /**
   * Stores a read: the file's record, and the actions it read. A read from
   * the file's start replaces the file's actions; one that carried on adds
   * to them, each once.
   */
  const save = (pass: Pass, found: FoundFile, reading: Reading, tail: string, fromStart: boolean): void => {
    const { chat } = reading;
    db.transaction(() => {
      db.run(
        `INSERT OR REPLACE INTO transcripts
           (file, harness, folded_with, size, mtime_ms, ino, byte_offset, tail_hash, carry,
            session_id, folder, last_activity_at, chat)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          found.file,
          pass.reader.harness,
          pass.foldedWith,
          found.size,
          found.mtimeMs,
          found.ino,
          reading.offset,
          tail,
          JSON.stringify(reading.carry),
          chat?.sessionId ?? null,
          chat?.folder ?? reading.folder ?? null,
          chat?.lastActivityAt ?? null,
          chat === null ? null : JSON.stringify(chat),
        ],
      );
      if (fromStart) db.run("DELETE FROM actions WHERE file = ?", [found.file]);
      const insert = db.query(
        `INSERT OR IGNORE INTO actions (file, harness, session_id, ref, kind, at, what, exit_code, duration_ms, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const a of reading.actions) {
        insert.run(found.file, pass.reader.harness, a.sessionId, a.ref, a.kind, a.at, a.what, a.exitCode, a.durationMs, a.note);
      }
    })();
  };

  const drop = (files: readonly string[]): void => {
    db.transaction(() => {
      for (const file of files) {
        db.run("DELETE FROM transcripts WHERE file = ?", [file]);
        db.run("DELETE FROM actions WHERE file = ?", [file]);
      }
    })();
  };

  /** Gives each of a harness's records its title from the index. */
  const retitle = (harness: HarnessId, titles: Titles): void => {
    const rows = db
      .query(
        `SELECT file, session_id, json_extract(chat, '$.title') AS title FROM transcripts
         WHERE harness = ? AND chat IS NOT NULL`,
      )
      .all(harness) as { file: string; session_id: string; title: string | null }[];
    db.transaction(() => {
      for (const row of rows) {
        const title = titles.byId.get(row.session_id) ?? null;
        if (title === row.title) continue;
        db.run("UPDATE transcripts SET chat = json_set(chat, '$.title', ?) WHERE file = ?", [title, row.file]);
      }
    })();
  };

  // Each reader's title index as this cache last read it. Kept in memory: a
  // new process reads each index once, and finds out then what changed.
  const lastTitles = new Map<HarnessId, Titles>();

  /** The reader's titles as its index holds them now, read again only when the index changed. */
  async function currentTitles(
    reader: TranscriptReader,
    result: RefreshResult,
  ): Promise<{ titles: Titles; changed: boolean } | null> {
    if (reader.titles === undefined) return null;
    const file = reader.titles.file(home);
    const last = lastTitles.get(reader.harness);
    try {
      const key = await statKey(file);
      if (last !== undefined && last.key === key) return { titles: last, changed: false };
      const titles: Titles = { key, byId: key === null ? new Map() : await reader.titles.read(file) };
      lastTitles.set(reader.harness, titles);
      return { titles, changed: true };
    } catch (err) {
      result.failed.push({ path: file, message: messageOf(err) });
      return last === undefined ? null : { titles: last, changed: false };
    }
  }

  /** Reads one transcript discovery found, if it is new or changed. A transcript it can't read keeps its record. */
  async function refreshFile(pass: Pass, row: StoredFile | undefined, found: FoundFile) {
    const { reader, foldedWith, result } = pass;
    if (row === undefined && found.mtimeMs < pass.unseenNewerThan) return;
    if (isUnchanged(row, found, foldedWith)) return;
    try {
      const prior = row !== undefined && (await canResume(row, found, foldedWith)) ? storedReading(found.file) : null;
      const reading = await reader.read(found.file, prior, rules);
      save(pass, found, { ...reading, chat: titled(reading.chat, pass.titles) }, await tailHash(found.file, reading.offset), prior === null);
      result.read += 1;
      result.bytesRead += reading.offset - (prior?.offset ?? 0);
    } catch (err) {
      if (isUnreadable(err)) throw err;
      result.failed.push({ path: found.file, message: messageOf(err) });
    }
  }

  async function refreshReader(reader: TranscriptReader, unseenNewerThan: number, result: RefreshResult) {
    const index = await currentTitles(reader, result);
    const pass: Pass = {
      reader,
      foldedWith: JSON.stringify({ version: reader.version, rules }),
      unseenNewerThan,
      titles: index?.titles ?? null,
      result,
    };
    const stored = new Map(storedFiles(reader.harness).map((row) => [row.file, row]));
    const seen = new Set<string>();
    // Where discovery couldn't look. A record there isn't known to be gone, and
    // once dropped, a transcript older than the horizon would never be read again.
    const unlisted: string[] = [];

    for (const root of reader.roots(home)) {
      // One root that can't be listed doesn't stop the others, nor the next reader's.
      try {
        for await (const found of reader.discover(root)) {
          if ("unlisted" in found) {
            unlisted.push(found.unlisted);
            if (found.error !== null) result.failed.push({ path: found.unlisted, message: found.error });
            continue;
          }
          result.files += 1;
          seen.add(found.file);
          await refreshFile(pass, stored.get(found.file), found);
        }
      } catch (err) {
        if (isUnreadable(err)) throw err;
        unlisted.push(root);
        result.failed.push({ path: root, message: messageOf(err) });
      }
    }

    // Finding none at all where it had some looks like a root being replaced, not every transcript deleted.
    const gone =
      seen.size === 0
        ? []
        : [...stored.keys()].filter((file) => !seen.has(file) && !unlisted.some((path) => isWithin(file, path)));
    drop(gone);
    result.dropped += gone.length;
    // A rename touches only the index: the records read this time are titled already, the rest are now.
    if (index?.changed === true) retitle(reader.harness, index.titles);
  }

  /** One reader's transcripts of `folders`: found there by its layout, or stored under one. */
  async function refreshReaderFolders(reader: TranscriptReader, folders: readonly string[], unseenNewerThan: number, result: RefreshResult) {
    const found = new Map<string, FoundFile>();
    const take = (f: FoundFile | Unlisted) => {
      // A stored transcript that is gone keeps its record: the full refresh drops it.
      if (!("unlisted" in f)) found.set(f.file, f);
      else if (f.error !== null) result.failed.push({ path: f.unlisted, message: f.error });
    };
    for (const folder of reader.discoverFolder ? folders : []) {
      for await (const f of reader.discoverFolder!(home, folder)) take(f);
    }
    for (const root of reader.discoverRecent ? reader.roots(home) : []) {
      for await (const f of reader.discoverRecent!(root, Date.now())) take(f);
    }
    for (const file of storedIn(reader.harness, folders)) if (!found.has(file)) take(await foundFile(file));
    result.files += found.size;
    const foldedWith = JSON.stringify({ version: reader.version, rules });
    const stored = new Map(storedFiles(reader.harness).map((row) => [row.file, row]));
    const changed = [...found.values()].filter((f) => !isUnchanged(stored.get(f.file), f, foldedWith));
    if (changed.length === 0) return;
    // The title index is read only when there is something to title.
    const index = await currentTitles(reader, result);
    const pass: Pass = { reader, foldedWith, unseenNewerThan, titles: index?.titles ?? null, result };
    for (const f of changed) await refreshFile(pass, stored.get(f.file), f);
  }

  const emptyResult = (): RefreshResult => ({ files: 0, read: 0, bytesRead: 0, dropped: 0, failed: [] });
  const horizon = (): number => options.unseenNewerThan ?? Date.now() - UNSEEN_HORIZON_DAYS * DAY_MS;

  async function refreshAll(): Promise<RefreshResult> {
    const result = emptyResult();
    const unseenNewerThan = horizon();
    for (const reader of readers) await refreshReader(reader, unseenNewerThan, result);
    return result;
  }

  async function refreshSome(folders: readonly string[]): Promise<RefreshResult> {
    const result = emptyResult();
    if (folders.length === 0) return result;
    const unseenNewerThan = horizon();
    for (const reader of readers) await refreshReaderFolders(reader, folders, unseenNewerThan, result);
    return result;
  }

  /** A refresh, started over once on a cache found corrupt: corruption can show on any read, not only on opening. */
  async function overCorruption(run: () => Promise<RefreshResult>): Promise<RefreshResult> {
    try {
      return await run();
    } catch (err) {
      if (!isUnreadable(err)) throw err;
      db.close();
      db = startOver(dbFile);
      return await run();
    }
  }

  return {
    refresh: () => overCorruption(refreshAll),
    refreshFolders: (folders) => overCorruption(() => refreshSome(folders)),

    // One chat per session: while Codex compresses a rollout, its .jsonl and
    // .jsonl.zst both exist. SQLite takes `chat` from the row with the MAX.
    chatsForFolder: (folder) =>
      (
        db
          .query(
            `SELECT chat, MAX(last_activity_at) AS latest FROM transcripts
             WHERE folder = ? AND chat IS NOT NULL
             GROUP BY harness, session_id ORDER BY latest DESC`,
          )
          .all(folder) as { chat: string }[]
      ).map((row) => parseChat(row.chat) as ChatRecord),

    // By the time index: left to itself, SQLite scans every transcript in session order to group them.
    chatsActiveSince: (at) =>
      (
        db
          .query(
            `SELECT chat, MAX(last_activity_at) AS latest FROM transcripts INDEXED BY transcripts_activity
             WHERE last_activity_at >= ? AND chat IS NOT NULL
             GROUP BY harness, session_id ORDER BY latest DESC`,
          )
          .all(at) as { chat: string }[]
      ).map((row) => parseChat(row.chat) as ChatRecord),

    chatBySession: (harness, sessionId) => {
      const row = db
        .query(
          `SELECT chat FROM transcripts WHERE harness = ? AND session_id = ? AND chat IS NOT NULL
           ORDER BY last_activity_at DESC LIMIT 1`,
        )
        .get(harness, sessionId) as { chat: string } | null;
      return row === null ? null : parseChat(row.chat);
    },

    actionsOf: (harness, sessionId) => {
      const rows = db
        .query(
          `SELECT seq, ref, kind, at, what, exit_code, duration_ms, note FROM actions
           WHERE harness = ? AND session_id = ? ORDER BY at, seq`,
        )
        .all(harness, sessionId) as { seq: number; ref: string; kind: SessionAction["kind"]; at: number; what: string; exit_code: number | null; duration_ms: number | null; note: SessionAction["note"] }[];
      // A Codex rollout being compressed is two files for a while, each with the same actions.
      const refs = new Set<string>();
      const actions = rows.flatMap((r): SessionAction[] => {
        if (refs.has(r.ref)) return [];
        refs.add(r.ref);
        return [{ sessionId, ref: r.ref, kind: r.kind, at: r.at, what: r.what, exitCode: r.exit_code, durationMs: r.duration_ms, note: r.note }];
      });
      // A seq is never used again, so a new one shows in its maximum, and a dropped one in the count.
      return { actions, mark: markOf(rows.length, rows.reduce((max, r) => Math.max(max, r.seq), 0)) };
    },

    actionsMark: (harness, sessionId) => {
      const { n, last } = db.query("SELECT COUNT(*) AS n, COALESCE(MAX(seq), 0) AS last FROM actions WHERE harness = ? AND session_id = ?").get(harness, sessionId) as { n: number; last: number };
      return markOf(n, last);
    },

    caughtUp: (harness, sessionId) => {
      const files = db.query("SELECT file, size, mtime_ms, ino FROM transcripts WHERE harness = ? AND session_id = ?").all(harness, sessionId) as Pick<StoredFile, "file" | "size" | "mtime_ms" | "ino">[];
      return files.every((f) => {
        const st = statSync(f.file, { throwIfNoEntry: false });
        return st === undefined || sameVersion(f, versionOf(st));
      });
    },

    close: () => db.close(),
  };
}
