import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { openTranscriptCache, type CacheOptions, type TranscriptCache } from "../src/core/transcripts/cache";
import { claudeReader } from "../src/core/transcripts/readers/claude";
import { codexReader } from "../src/core/transcripts/readers/codex";
import type { TranscriptReader } from "../src/core/transcripts/reader";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import {
  CLAUDE_FIXTURE,
  CLAUDE_SESSION,
  CODEX_SESSION,
  claudePath,
  codexIndexPath,
  line,
  putClaudeSession,
  putCodexSession,
} from "./transcripts/home";

const open: TranscriptCache[] = [];
const locked: string[] = [];
afterEach(() => {
  for (const cache of open.splice(0)) cache.close();
  for (const folder of locked.splice(0)) chmodSync(folder, 0o755);
  cleanupTmpDirs();
});

/** Takes away a folder's permissions until the test ends: 0 to list it, 0o444 to stat what's in it. */
function lock(folder: string, mode: number): string {
  chmodSync(folder, mode);
  locked.push(folder);
  return folder;
}

// Permissions don't stop root.
const asRoot = process.getuid?.() === 0;

const at = (iso: string) => Date.parse(iso);

/** A cache over `home`'s transcripts, kept in `<home>/.devhq/cache`, reading every file however old. */
function cacheFor(home: string, options: CacheOptions = {}): TranscriptCache {
  const cache = openTranscriptCache({
    home,
    file: join(home, ".devhq", "cache", "transcripts.db"),
    unseenNewerThan: 0,
    ...options,
  });
  open.push(cache);
  return cache;
}

const prompt = (text: string, timestamp: string, cwd = "/work/shop") =>
  line({ type: "user", promptSource: "typed", origin: { kind: "human" }, message: { content: text }, timestamp, cwd });

/** A Claude transcript holding `text`, under `home`, in the folder Claude names `folderName`. */
function claudeIn(home: string, folderName: string, text: string, id = CLAUDE_SESSION): string {
  const file = claudePath(home, folderName, id);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

/** A Claude transcript for `/work/shop` holding `text`, under `home`. */
const claudeTranscript = (home: string, text: string, id = CLAUDE_SESSION): string => claudeIn(home, "-work-shop", text, id);

/** Counts each reader's reads, to tell what a refresh read again. */
function counting(reader: TranscriptReader, version = reader.version) {
  const reads: { file: string; from: number }[] = [];
  const counted: TranscriptReader = {
    ...reader,
    version,
    read: (file, prior, rules) => {
      reads.push({ file, from: prior?.offset ?? 0 });
      return reader.read(file, prior, rules);
    },
  };
  return { reader: counted, reads };
}

describe("the transcript cache", () => {
  test("reads every harness's transcripts, then answers by folder and by session", async () => {
    const home = tmpDir();
    const claudeFile = putClaudeSession(home);
    putCodexSession(home);
    const cache = cacheFor(home);

    const result = await cache.refresh();
    expect(result).toMatchObject({ files: 2, read: 2, dropped: 0, failed: [] });
    expect(result.bytesRead).toBe(statSync(claudeFile).size + statSync(putCodexSession(tmpDir())).size);

    const chats = cache.chatsForFolder("/work/shop");
    // Codex's was active last.
    expect(chats.map((chat) => [chat.harness, chat.sessionId])).toEqual([
      ["codex", CODEX_SESSION],
      ["claude", CLAUDE_SESSION],
    ]);
    expect(cache.chatBySession("claude", CLAUDE_SESSION)).toEqual(chats[1]!);
    expect(cache.chatBySession("codex", CODEX_SESSION)?.title).toBe("Basket tax");
    expect(cache.chatBySession("codex", CLAUDE_SESSION)).toBeNull();
    expect(cache.chatsForFolder("/work")).toEqual([]);
  });

  test("reads nothing again until a transcript changes, then only what was added", async () => {
    const home = tmpDir();
    const first = prompt("build it", "2026-11-20T10:00:00.000Z");
    const file = claudeTranscript(home, first);
    const cache = cacheFor(home);
    await cache.refresh();

    expect(await cache.refresh()).toMatchObject({ files: 1, read: 0, bytesRead: 0 });

    const second = prompt("now test it", "2026-11-20T11:00:00.000Z");
    appendFileSync(file, second);
    expect(await cache.refresh()).toMatchObject({ read: 1, bytesRead: Buffer.byteLength(second) });
    expect(cache.chatBySession("claude", CLAUDE_SESSION)).toMatchObject({
      startedAt: at("2026-11-20T10:00:00.000Z"),
      lastHumanAt: at("2026-11-20T11:00:00.000Z"),
    });
  });

  test("waits for a half-written line to be finished", async () => {
    const home = tmpDir();
    const whole = prompt("build it", "2026-11-20T10:00:00.000Z");
    const half = prompt("now test it", "2026-11-20T11:00:00.000Z");
    const file = claudeTranscript(home, whole + half.slice(0, 40));
    const cache = cacheFor(home);

    expect(await cache.refresh()).toMatchObject({ bytesRead: Buffer.byteLength(whole) });
    expect(cache.chatBySession("claude", CLAUDE_SESSION)?.lastHumanAt).toBe(at("2026-11-20T10:00:00.000Z"));

    appendFileSync(file, half.slice(40));
    expect(await cache.refresh()).toMatchObject({ bytesRead: Buffer.byteLength(half) });
    expect(cache.chatBySession("claude", CLAUDE_SESSION)?.lastHumanAt).toBe(at("2026-11-20T11:00:00.000Z"));
  });

  test("reads a truncated transcript again from its start", async () => {
    const home = tmpDir();
    const file = claudeTranscript(home, prompt("one", "2026-11-20T10:00:00.000Z") + prompt("two", "2026-11-20T11:00:00.000Z"));
    const cache = cacheFor(home);
    await cache.refresh();

    writeFileSync(file, prompt("only", "2026-11-20T12:00:00.000Z"));
    const result = await cache.refresh();
    expect(result).toMatchObject({ read: 1, bytesRead: statSync(file).size });
    expect(cache.chatBySession("claude", CLAUDE_SESSION)).toMatchObject({
      startedAt: at("2026-11-20T12:00:00.000Z"),
      lastHumanAt: at("2026-11-20T12:00:00.000Z"),
    });
  });

  test("reads a replaced transcript again from its start, even when the new one is longer", async () => {
    const home = tmpDir();
    const file = claudeTranscript(home, prompt("old", "2026-11-20T10:00:00.000Z"));
    const { reader, reads } = counting(claudeReader);
    const cache = cacheFor(home, { readers: [reader] });
    await cache.refresh();

    // Rotated: moved away, and a new file written in its place whose first
    // line is as long as the old one, so only its inode tells them apart.
    renameSync(file, `${file}.1`);
    writeFileSync(file, prompt("new", "2026-11-20T12:00:00.000Z") + prompt("more", "2026-11-20T12:30:00.000Z"));
    await cache.refresh();
    expect(reads.at(-1)).toEqual({ file, from: 0 });
    expect(cache.chatBySession("claude", CLAUDE_SESSION)?.startedAt).toBe(at("2026-11-20T12:00:00.000Z"));

    // Rewritten in place: the same file, but its old offset no longer ends a line.
    const before = statSync(file).size;
    writeFileSync(file, prompt("rewritten, longer than before", "2026-11-20T13:00:00.000Z") + prompt("x".repeat(before), "2026-11-20T13:30:00.000Z"));
    await cache.refresh();
    expect(reads.at(-1)).toEqual({ file, from: 0 });
    expect(cache.chatBySession("claude", CLAUDE_SESSION)?.startedAt).toBe(at("2026-11-20T13:00:00.000Z"));
  });

  test("reads a file rewritten in place from its start, though a line still ends at the old offset", async () => {
    const home = tmpDir();
    const before = prompt("one", "2026-11-20T10:00:00.000Z");
    const file = claudeTranscript(home, before);
    const { reader, reads } = counting(claudeReader);
    const cache = cacheFor(home, { readers: [reader] });
    await cache.refresh();

    // The same inode, and a first line as long as the old one.
    const first = prompt("two", "2026-11-20T12:00:00.000Z");
    expect(Buffer.byteLength(first)).toBe(Buffer.byteLength(before));
    writeFileSync(file, first + prompt("three", "2026-11-20T12:30:00.000Z"));
    expect(await cache.refresh()).toMatchObject({ read: 1, bytesRead: statSync(file).size });
    expect(reads.at(-1)).toEqual({ file, from: 0 });
    expect(cache.chatBySession("claude", CLAUDE_SESSION)?.startedAt).toBe(at("2026-11-20T12:00:00.000Z"));
  });

  test("reads a transcript from its start when the state it stored can't be parsed", async () => {
    const home = tmpDir();
    const file = claudeTranscript(home, prompt("one", "2026-11-20T10:00:00.000Z"));
    const { reader, reads } = counting(claudeReader);
    const cache = cacheFor(home, { readers: [reader] });
    await cache.refresh();
    const db = new Database(join(home, ".devhq", "cache", "transcripts.db"));
    db.run("UPDATE transcripts SET carry = '{\"pending\":'");
    db.close();

    appendFileSync(file, prompt("two", "2026-11-20T11:00:00.000Z"));
    expect(await cache.refresh()).toMatchObject({ read: 1, failed: [] });
    expect(reads.at(-1)).toEqual({ file, from: 0 });
    expect(cache.chatBySession("claude", CLAUDE_SESSION)).toMatchObject({
      startedAt: at("2026-11-20T10:00:00.000Z"),
      lastHumanAt: at("2026-11-20T11:00:00.000Z"),
    });
  });

  test("rebuilds one harness's records when its reader's version changes, and only that harness's", async () => {
    const home = tmpDir();
    const claudeFile = putClaudeSession(home);
    putCodexSession(home);
    await cacheFor(home).refresh();

    const claude = counting(claudeReader, claudeReader.version + 1);
    const codex = counting(codexReader);
    const bumped = cacheFor(home, { readers: [claude.reader, codex.reader] });
    await bumped.refresh();
    expect(claude.reads).toEqual([{ file: claudeFile, from: 0 }]);
    expect(codex.reads).toEqual([]);
    expect(bumped.chatBySession("claude", CLAUDE_SESSION)?.todo).toMatchObject({ done: 1, total: 2, current: "Add tax to the total" });

    await bumped.refresh();
    expect(claude.reads).toHaveLength(1);
  });

  test("rebuilds its records when the rules change", async () => {
    const home = tmpDir();
    claudeTranscript(home, prompt("Start services and begin.", "2026-11-20T10:00:00.000Z") + prompt("do it this way", "2026-11-20T11:00:00.000Z"));
    await cacheFor(home).refresh();
    const strict = cacheFor(home, { rules: { machineLinePrefix: "do it" } });
    await strict.refresh();
    expect(strict.chatBySession("claude", CLAUDE_SESSION)?.lastHumanAt).toBe(at("2026-11-20T10:00:00.000Z"));
  });

  test("rebuilds itself when its file is deleted, or isn't a database", async () => {
    const home = tmpDir();
    putClaudeSession(home);
    putCodexSession(home);
    const first = cacheFor(home);
    await first.refresh();
    const before = first.chatsForFolder("/work/shop");
    first.close();
    open.splice(open.indexOf(first), 1);

    const db = join(home, ".devhq", "cache", "transcripts.db");
    for (const part of [db, `${db}-wal`, `${db}-shm`]) rmSync(part, { force: true });
    const rebuilt = cacheFor(home);
    expect(rebuilt.chatsForFolder("/work/shop")).toEqual([]);
    expect(await rebuilt.refresh()).toMatchObject({ read: 2 });
    expect(rebuilt.chatsForFolder("/work/shop")).toEqual(before);
    rebuilt.close();
    open.splice(open.indexOf(rebuilt), 1);

    for (const part of [`${db}-wal`, `${db}-shm`]) rmSync(part, { force: true });
    writeFileSync(db, "not a database, ".repeat(100));
    const replaced = cacheFor(home);
    await replaced.refresh();
    expect(replaced.chatsForFolder("/work/shop")).toEqual(before);
  });

  test("rebuilds itself when a refresh finds it corrupt", async () => {
    const home = tmpDir();
    putClaudeSession(home);
    putCodexSession(home);
    const first = cacheFor(home);
    await first.refresh();
    const before = first.chatsForFolder("/work/shop");
    first.close();
    open.splice(open.indexOf(first), 1);

    const file = join(home, ".devhq", "cache", "transcripts.db");
    const raw = new Database(file);
    raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    raw.close();
    // Every page but the first, which holds the schema and the version, so it still opens.
    const bytes = readFileSync(file);
    const pageSize = bytes.readUInt16BE(16);
    expect(bytes.length).toBeGreaterThan(pageSize);
    bytes.fill(0xff, pageSize);
    writeFileSync(file, bytes);

    const cache = cacheFor(home);
    expect(await cache.refresh()).toMatchObject({ read: 2, failed: [] });
    expect(cache.chatsForFolder("/work/shop")).toEqual(before);
  });

  test("rebuilds a cache an older devhq made with another table", async () => {
    const home = tmpDir();
    putClaudeSession(home);
    const file = join(home, ".devhq", "cache", "transcripts.db");
    mkdirSync(dirname(file), { recursive: true });
    const old = new Database(file, { create: true });
    old.exec("CREATE TABLE transcripts (file TEXT PRIMARY KEY, harness TEXT NOT NULL); PRAGMA user_version = 1");
    old.close();
    const cache = cacheFor(home);
    expect(await cache.refresh()).toMatchObject({ read: 1, failed: [] });
    expect(cache.chatBySession("claude", CLAUDE_SESSION)).not.toBeNull();
  });

  test("drops the record of a transcript that is gone", async () => {
    const home = tmpDir();
    const file = putClaudeSession(home);
    claudeTranscript(home, prompt("stays", "2026-11-20T10:00:00.000Z"), "00000000-0000-4000-8000-0000000000a1");
    const cache = cacheFor(home);
    await cache.refresh();
    rmSync(file);
    expect(await cache.refresh()).toMatchObject({ files: 1, dropped: 1 });
    expect(cache.chatBySession("claude", CLAUDE_SESSION)).toBeNull();
  });

  test("keeps the records under a root that is briefly gone, old ones too", async () => {
    const home = tmpDir();
    const lastYear = new Date("2025-11-20T00:00:00.000Z");
    const horizon = { unseenNewerThan: at("2026-01-01T00:00:00.000Z") };
    const ids = ["00000000-0000-4000-8000-0000000000a1", "00000000-0000-4000-8000-0000000000a2"];
    for (const id of ids) utimesSync(claudeTranscript(home, prompt("old work", "2025-11-20T10:00:00.000Z"), id), lastYear, lastYear);
    await cacheFor(home).refresh();

    const projects = join(home, ".claude", "projects");
    renameSync(projects, `${projects}.away`);
    const cache = cacheFor(home, horizon);
    expect(await cache.refresh()).toMatchObject({ files: 0, dropped: 0, failed: [] });
    renameSync(`${projects}.away`, projects);
    expect(await cache.refresh()).toMatchObject({ files: 2, dropped: 0 });
    expect(cache.chatsForFolder("/work/shop").map((chat) => chat.sessionId).sort()).toEqual(ids);
  });

  test.skipIf(asRoot)("keeps the records in a folder it can't list, and drops the others that are gone", async () => {
    const home = tmpDir();
    const gone = claudeIn(home, "-work-shop", prompt("a", "2026-11-20T10:00:00.000Z"), "00000000-0000-4000-8000-0000000000a1");
    const hidden = claudeIn(home, "-work-locked", prompt("b", "2026-11-20T10:00:00.000Z"), "00000000-0000-4000-8000-0000000000a2");
    claudeIn(home, "-work-shop", prompt("c", "2026-11-20T10:00:00.000Z"), "00000000-0000-4000-8000-0000000000a3");
    const cache = cacheFor(home);
    await cache.refresh();
    rmSync(gone);
    lock(dirname(hidden), 0);
    expect(await cache.refresh()).toMatchObject({ files: 1, dropped: 1, failed: [{ path: dirname(hidden) }] });
    expect(cache.chatBySession("claude", "00000000-0000-4000-8000-0000000000a1")).toBeNull();
    expect(cache.chatBySession("claude", "00000000-0000-4000-8000-0000000000a2")).not.toBeNull();
  });

  test("keeps every record when it finds no transcripts at all where it had some", async () => {
    const home = tmpDir();
    putClaudeSession(home);
    const cache = cacheFor(home);
    await cache.refresh();
    // The root is there, but empty, as while something replaces it.
    const projects = join(home, ".claude", "projects");
    renameSync(projects, `${projects}.away`);
    mkdirSync(projects);
    expect(await cache.refresh()).toMatchObject({ files: 0, dropped: 0 });
    expect(cache.chatBySession("claude", CLAUDE_SESSION)).not.toBeNull();
  });

  test("keeps the records of a root whose discovery throws partway", async () => {
    const home = tmpDir();
    const first = putClaudeSession(home);
    claudeTranscript(home, prompt("b", "2026-11-20T10:00:00.000Z"), "00000000-0000-4000-8000-0000000000a2");
    await cacheFor(home).refresh();
    const throwing: TranscriptReader = {
      ...claudeReader,
      discover: async function* (root) {
        for await (const found of claudeReader.discover(root)) if ("file" in found && found.file === first) yield found;
        throw new Error("cannot list the rest");
      },
    };
    const cache = cacheFor(home, { readers: [throwing] });
    expect(await cache.refresh()).toMatchObject({ files: 1, dropped: 0 });
    expect(cache.chatBySession("claude", "00000000-0000-4000-8000-0000000000a2")).not.toBeNull();
  });

  test("skips old transcripts it has never read, but keeps following ones it has", async () => {
    const home = tmpDir();
    const lastYear = new Date("2025-11-20T00:00:00.000Z");
    const horizon = { unseenNewerThan: at("2026-01-01T00:00:00.000Z") };
    const file = claudeTranscript(home, prompt("old work", "2025-11-20T10:00:00.000Z"));
    utimesSync(file, lastYear, lastYear);

    expect(await cacheFor(home, horizon).refresh()).toMatchObject({ files: 1, read: 0 });
    expect(cacheFor(home, horizon).chatBySession("claude", CLAUDE_SESSION)).toBeNull();

    await cacheFor(home).refresh();
    appendFileSync(file, prompt("picked back up", "2025-11-21T10:00:00.000Z"));
    utimesSync(file, lastYear, lastYear);
    const following = cacheFor(home, horizon);
    expect(await following.refresh()).toMatchObject({ read: 1 });
    expect(following.chatBySession("claude", CLAUDE_SESSION)?.lastHumanAt).toBe(at("2025-11-21T10:00:00.000Z"));
  });

  test("reports a transcript it can't read and carries on with the rest", async () => {
    const home = tmpDir();
    const broken = claudeTranscript(home, prompt("a", "2026-11-20T10:00:00.000Z"), "00000000-0000-4000-8000-00000000000b");
    putClaudeSession(home);
    const failing: TranscriptReader = {
      ...claudeReader,
      read: (file, prior, rules) => (file === broken ? Promise.reject(new Error("unreadable")) : claudeReader.read(file, prior, rules)),
    };
    const cache = cacheFor(home, { readers: [failing] });
    expect(await cache.refresh()).toMatchObject({ files: 2, read: 1, failed: [{ path: broken, message: "unreadable" }] });
    expect(cache.chatBySession("claude", CLAUDE_SESSION)).not.toBeNull();
  });

  test.skipIf(asRoot)("carries on past a folder or file it can't list, and still reads the next harness", async () => {
    const home = tmpDir();
    putClaudeSession(home);
    putCodexSession(home);
    const projects = join(home, ".claude", "projects");
    const [unlistable, unstattable] = ["-work-locked", "-work-unstattable"].map((name) => {
      mkdirSync(join(projects, name));
      writeFileSync(join(projects, name, `${CLAUDE_SESSION}.jsonl`), prompt("b", "2026-11-20T10:00:00.000Z"));
      return join(projects, name);
    });
    lock(unlistable!, 0);
    lock(unstattable!, 0o444);
    // A folder that is a link to itself.
    symlinkSync(join(home, "loop"), join(home, "loop"));
    const looping: TranscriptReader = { ...claudeReader, roots: () => [join(home, "loop"), projects] };

    const cache = cacheFor(home, { readers: [looping, codexReader] });
    const result = await cache.refresh();
    expect(result.failed.map((failure) => failure.path).sort()).toEqual(
      [join(home, "loop"), unlistable, join(unstattable!, `${CLAUDE_SESSION}.jsonl`)].sort(),
    );
    expect(result.failed.map((failure) => failure.message.split(":")[0]).sort()).toEqual(["EACCES", "EACCES", "ELOOP"]);
    expect(result).toMatchObject({ files: 2, read: 2 });
    expect(cache.chatBySession("claude", CLAUDE_SESSION)?.folder).toBe("/work/shop");
    expect(cache.chatBySession("codex", CODEX_SESSION)).not.toBeNull();
  });

  test("reads the next harness when one's discovery throws", async () => {
    const home = tmpDir();
    putClaudeSession(home);
    putCodexSession(home);
    const throwing: TranscriptReader = {
      ...claudeReader,
      discover: async function* () {
        throw new Error("cannot list");
      },
    };
    const cache = cacheFor(home, { readers: [throwing, codexReader] });
    const result = await cache.refresh();
    expect(result).toMatchObject({ read: 1, failed: [{ path: join(home, ".claude", "projects"), message: "cannot list" }] });
    expect(cache.chatBySession("codex", CODEX_SESSION)).not.toBeNull();
  });

  test("lists a folder's chats most recently active first, leaving out files with no session yet", async () => {
    const home = tmpDir();
    claudeTranscript(home, prompt("earlier", "2026-11-20T09:00:00.000Z"), "00000000-0000-4000-8000-0000000000a1");
    claudeTranscript(home, prompt("later", "2026-11-20T12:00:00.000Z"), "00000000-0000-4000-8000-0000000000a2");
    claudeTranscript(home, line({ type: "custom-title", customTitle: "not started" }), "00000000-0000-4000-8000-0000000000a3");
    const cache = cacheFor(home);
    expect(await cache.refresh()).toMatchObject({ files: 3, read: 3 });
    expect(cache.chatsForFolder("/work/shop").map((chat) => chat.sessionId)).toEqual([
      "00000000-0000-4000-8000-0000000000a2",
      "00000000-0000-4000-8000-0000000000a1",
    ]);
  });

  test("lists the chats active since a time by the time index, which a cache built before it gains on opening, keeping every record", async () => {
    const home = tmpDir();
    claudeTranscript(home, prompt("earlier", "2026-11-20T09:00:00.000Z"), "00000000-0000-4000-8000-0000000000b1");
    claudeTranscript(home, prompt("later", "2026-11-20T12:00:00.000Z"), "00000000-0000-4000-8000-0000000000b2");
    const file = join(home, ".devhq", "cache", "transcripts.db");
    const first = cacheFor(home);
    await first.refresh();
    first.close();
    // As a cache from before the index left it.
    const raw = new Database(file);
    raw.exec("DROP INDEX transcripts_activity");
    raw.close();

    // chatsActiveSince names the index (INDEXED BY), so it would fail without it.
    const cache = cacheFor(home);
    expect(cache.chatsActiveSince(at("2026-11-20T10:00:00.000Z")).map((c) => c.sessionId)).toEqual(["00000000-0000-4000-8000-0000000000b2"]);
    expect(cache.chatsActiveSince(0).map((c) => c.sessionId)).toEqual(["00000000-0000-4000-8000-0000000000b2", "00000000-0000-4000-8000-0000000000b1"]);
    // Nothing was rebuilt: a refresh finds nothing to read.
    expect(await cache.refresh()).toMatchObject({ read: 0 });
  });

  test("lists a session once while Codex has it both plain and compressed", async () => {
    const home = tmpDir();
    const plain = putCodexSession(home);
    writeFileSync(`${plain}.zst`, Bun.zstdCompressSync(readFileSync(plain)));
    const cache = cacheFor(home);
    expect(await cache.refresh()).toMatchObject({ files: 2, read: 2 });
    expect(cache.chatsForFolder("/work/shop").map((chat) => chat.sessionId)).toEqual([CODEX_SESSION]);
  });

  test("names a Codex thread as Codex's index does now, though its rollout hasn't changed", async () => {
    const home = tmpDir();
    putCodexSession(home);
    const index = codexIndexPath(home);
    const renamed = (name: string) => line({ id: CODEX_SESSION, thread_name: name, updated_at: "2026-11-21T09:00:00.000000000Z" });
    const first = cacheFor(home);
    await first.refresh();
    expect(first.chatBySession("codex", CODEX_SESSION)?.title).toBe("Basket tax");

    appendFileSync(index, renamed("Basket tax and receipts"));
    expect(await first.refresh()).toMatchObject({ read: 0 });
    expect(first.chatsForFolder("/work/shop")[0]?.title).toBe("Basket tax and receipts");
    first.close();
    open.splice(open.indexOf(first), 1);

    // Renamed while no devhq was running.
    appendFileSync(index, renamed("Receipts"));
    const next = cacheFor(home);
    expect(await next.refresh()).toMatchObject({ read: 0 });
    expect(next.chatBySession("codex", CODEX_SESSION)?.title).toBe("Receipts");

    rmSync(index);
    await next.refresh();
    expect(next.chatBySession("codex", CODEX_SESSION)?.title).toBeNull();
  });

  test("reads a compressed rollout whole whenever it changes, counting the bytes on disk", async () => {
    const home = tmpDir();
    const plain = putCodexSession(home);
    const packed = `${plain}.zst`;
    const whole = Bun.zstdCompressSync(readFileSync(plain));
    rmSync(plain);
    // Still being compressed, and cut just after a compressed byte that happens to be a newline's.
    const half = whole.indexOf(10, whole.length >> 2) + 1;
    expect(half).toBeGreaterThan(0);
    writeFileSync(packed, whole.subarray(0, half));
    const { reader, reads } = counting(codexReader);
    const cache = cacheFor(home, { readers: [reader] });
    expect(await cache.refresh()).toMatchObject({ read: 1, bytesRead: half });

    appendFileSync(packed, whole.subarray(half));
    expect(await cache.refresh()).toMatchObject({ read: 1, bytesRead: whole.length });
    expect(reads).toEqual([
      { file: packed, from: 0 },
      { file: packed, from: 0 },
    ]);
    expect(cache.chatBySession("codex", CODEX_SESSION)?.lastHumanAt).toBe(at("2026-11-20T11:10:00.000Z"));
  });

  test("refreshFolders reads only the folders asked about: what Claude files under them, and what is stored there that changed", async () => {
    const home = tmpDir();
    const A = "00000000-0000-4000-8000-0000000000a1";
    const B = "00000000-0000-4000-8000-0000000000b1";
    const shop = claudeTranscript(home, prompt("shop", "2026-11-20T10:00:00.000Z"), A);
    const other = claudeIn(home, "-work-other", prompt("other", "2026-11-20T10:00:00.000Z", "/work/other"), B);
    const rollout = putCodexSession(home);
    const claude = counting(claudeReader);
    const codex = counting(codexReader);
    const cache = cacheFor(home, { readers: [claude.reader, codex.reader] });

    // A cold cache: Claude's transcripts of /work/shop only. Codex files rollouts by day, not
    // by folder, so its wait for a full refresh, the daemon's.
    expect(await cache.refreshFolders(["/work/shop"])).toMatchObject({ files: 1, read: 1, dropped: 0, failed: [] });
    expect([claude.reads.map((r) => r.file), codex.reads]).toEqual([[shop], []]);
    expect(cache.chatsForFolder("/work/shop").map((c) => c.harness)).toEqual(["claude"]);
    expect(cache.chatsForFolder("/work/other")).toEqual([]);
    expect(await cache.refreshFolders([])).toMatchObject({ files: 0, read: 0 });

    await cache.refresh();
    claude.reads.length = 0;
    codex.reads.length = 0;
    // Once stored, a folder's Codex rollout that changed is read again; another folder's transcript isn't.
    appendFileSync(rollout, line({ timestamp: "2026-11-20T12:00:00.000Z", type: "event_msg", payload: { type: "token_count" } }));
    appendFileSync(other, prompt("more", "2026-11-20T12:00:00.000Z", "/work/other"));
    expect(await cache.refreshFolders(["/work/shop"])).toMatchObject({ files: 2, read: 1 });
    expect([claude.reads, codex.reads.map((r) => r.file)]).toEqual([[], [rollout]]);
  });

  test("refreshFolders drops nothing: it doesn't look everywhere, so a full refresh drops what is gone", async () => {
    const home = tmpDir();
    const file = putClaudeSession(home);
    claudeIn(home, "-work-other", prompt("stays", "2026-11-20T10:00:00.000Z", "/work/other"), "00000000-0000-4000-8000-0000000000b1");
    const cache = cacheFor(home);
    await cache.refresh();
    rmSync(file);
    expect(await cache.refreshFolders(["/work/shop"])).toMatchObject({ files: 0, read: 0, dropped: 0, failed: [] });
    expect(cache.chatBySession("claude", CLAUDE_SESSION)).not.toBeNull();
    expect(await cache.refresh()).toMatchObject({ dropped: 1 });
  });

  test("by default keeps its file in devhq's data folder and reads the transcripts of devhq's home", () => {
    const script = `
      import { openTranscriptCache } from ${JSON.stringify(join(import.meta.dir, "..", "src", "core", "transcripts", "cache.ts"))};
      const cache = openTranscriptCache();
      const result = await cache.refresh();
      console.log(JSON.stringify({ read: result.read, chats: cache.chatsForFolder("/work/shop").length }));
      cache.close();
    `;
    const run = (env: Record<string, string | undefined>) => {
      const child = spawnSync("bun", ["-e", script], { encoding: "utf8", env: { ...process.env, ...env } });
      if (child.status !== 0) throw new Error(child.stderr);
      return JSON.parse(child.stdout);
    };
    const withFixtures = () => {
      const home = tmpDir();
      putClaudeSession(home);
      putCodexSession(home);
      return home;
    };

    const home = withFixtures();
    expect(run({ HOME: home, DEVHQ_HOME: undefined })).toEqual({ read: 2, chats: 2 });
    expect(existsSync(join(home, ".devhq", "cache", "transcripts.db"))).toBe(true);

    // DEVHQ_HOME wins over HOME, as everywhere in devhq.
    const pinned = withFixtures();
    const other = tmpDir();
    expect(run({ HOME: other, DEVHQ_HOME: pinned })).toEqual({ read: 2, chats: 2 });
    expect(existsSync(join(pinned, ".devhq", "cache", "transcripts.db"))).toBe(true);
    expect(existsSync(join(other, ".devhq"))).toBe(false);
    // Reading never writes to a transcript.
    expect(readFileSync(claudePath(pinned), "utf8")).toBe(readFileSync(CLAUDE_FIXTURE, "utf8"));
  });
});
