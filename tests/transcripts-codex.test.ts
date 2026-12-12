import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { codexReader } from "../src/core/transcripts/readers/codex";
import { DEVHQ_RULES, type ChatRecord, type Reading } from "../src/core/transcripts/reader";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { CODEX_FIXTURE, CODEX_SESSION, codexIndexPath, codexPath, line, putCodexSession } from "./transcripts/home";

afterEach(cleanupTmpDirs);

const at = (iso: string) => Date.parse(iso);

const read = (file: string, prior: Reading | null = null) => codexReader.read(file, prior, DEVHQ_RULES);

const meta = (source: unknown, extra: Record<string, unknown> = {}) => ({
  timestamp: "2026-11-20T11:00:00.000Z",
  ordinal: 0,
  type: "session_meta",
  payload: { id: CODEX_SESSION, session_id: CODEX_SESSION, timestamp: "2026-11-20T11:00:00.000Z", cwd: "/work/shop", source, ...extra },
});

const item = (timestamp: string, value: Record<string, unknown>) => ({
  timestamp,
  ordinal: 1,
  type: "event_msg",
  payload: { type: "item_completed", thread_id: CODEX_SESSION, turn_id: "turn-1", item: value },
});

const said = (timestamp: string, text: string) =>
  item(timestamp, { type: "UserMessage", id: "i", content: [{ type: "text", text, text_elements: [] }] });

const ran = (timestamp: string, command: string, output: string, exitCode: number) =>
  item(timestamp, { type: "CommandExecution", id: "c", command: ["/bin/bash", "-lc", command], aggregated_output: output, exit_code: exitCode });

const plan = (timestamp: string, steps: unknown) => ({
  timestamp,
  ordinal: 2,
  type: "response_item",
  payload: { type: "function_call", name: "update_plan", call_id: "p", arguments: JSON.stringify({ plan: steps }) },
});

/** A rollout in a fresh home holding `records`, with no thread-name index. */
function rollout(records: readonly unknown[]): string {
  const file = codexPath(tmpDir());
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, records.map(line).join(""));
  return file;
}

const chatOf = async (records: readonly unknown[]): Promise<ChatRecord | null> => (await read(rollout(records))).chat;

describe("the Codex reader", () => {
  test("reads every field Codex has, and leaves the chat link null", async () => {
    const file = putCodexSession(tmpDir());
    const reading = await read(file);
    expect(reading.chat).toEqual({
      harness: "codex",
      sessionId: CODEX_SESSION,
      file,
      folder: "/work/shop",
      // Codex names threads in its index, which the cache reads (see `titles`).
      title: null,
      startedAt: at("2026-11-20T11:00:00.000Z"),
      lastActivityAt: at("2026-11-20T11:15:00.000Z"),
      // Not the devhq: line or his answer to the agent's question.
      lastHumanAt: at("2026-11-20T11:10:00.000Z"),
      chatUrl: null,
      todo: {
        done: 1,
        total: 3,
        current: "Add tax",
        items: [
          { text: "Read the basket code", state: "done" },
          { text: "Add tax", state: "current" },
          { text: "Open a pull request", state: "waiting" },
        ],
      },
      // Not the one it only viewed, nor the one gh refused to create again.
      prUrls: ["https://github.com/acme/shop/pull/8"],
    });
    expect(reading.offset).toBe(readFileSync(CODEX_FIXTURE).length);
  });

  test("finds plain and compressed rollouts by day, and nothing else", async () => {
    const home = tmpDir();
    const plain = putCodexSession(home);
    const packed = codexPath(home, "0c0dex00-0000-7000-8000-000000000003", "2026/11/01", ".jsonl.zst");
    mkdirSync(dirname(packed), { recursive: true });
    writeFileSync(packed, Bun.zstdCompressSync(readFileSync(CODEX_FIXTURE)));
    writeFileSync(join(dirname(plain), "notes.jsonl"), "");
    const [root] = codexReader.roots(home);
    expect(root).toBe(join(home, ".codex", "sessions"));
    const found = (await Array.fromAsync(codexReader.discover(root!))).map((f) => ("file" in f ? f.file : f)).sort();
    expect(found).toEqual([packed, plain].sort());
  });

  test("reads a compressed rollout whole, its offset its size", async () => {
    const home = tmpDir();
    const plain = putCodexSession(home);
    const packed = `${plain}.zst`;
    writeFileSync(packed, Bun.zstdCompressSync(readFileSync(plain)));
    rmSync(plain);
    const reading = await read(packed);
    expect(reading.offset).toBe(statSync(packed).size);
    expect(reading.chat).toEqual({ ...(await read(putCodexSession(tmpDir()))).chat!, file: packed });
  });

  test("names threads by their latest entry in Codex's index", async () => {
    const home = tmpDir();
    putCodexSession(home);
    const index = codexReader.titles!.file(home);
    expect(index).toBe(codexIndexPath(home));
    appendFileSync(index, "not json\n" + line({ id: "unnamed", thread_name: "" }) + line({ id: "half", thread_name: "cut" }).slice(0, 10));
    expect(await codexReader.titles!.read(index)).toEqual(
      new Map([
        [CODEX_SESSION, "Basket tax"],
        ["0c0dex00-0000-7000-8000-000000000099", "Another thread"],
      ]),
    );
  });

  test("shows no chat for a subagent's or reviewer's rollout", async () => {
    expect(await chatOf([meta({ subagent: { other: "guardian" } })])).toBeNull();
    expect(await chatOf([meta({ subagent: { thread_spawn: { parent_thread_id: "p" } } })])).toBeNull();
    expect(await chatOf([said("2026-11-20T11:00:00.000Z", "no meta yet")])).toBeNull();
  });

  test("takes a forked rollout's own meta, not its parent's after it", async () => {
    const chat = await chatOf([meta("cli"), meta("exec", { id: "parent", cwd: "/elsewhere" })]);
    expect(chat).toMatchObject({ sessionId: CODEX_SESSION, folder: "/work/shop" });
  });

  test("has no last-typed time for `codex exec`, which nobody types into", async () => {
    const t = "2026-11-20T11:01:00.000Z";
    expect((await chatOf([meta("exec"), said(t, "review this diff")]))?.lastHumanAt).toBeNull();
    expect((await chatOf([meta("vscode"), said(t, "review this diff")]))?.lastHumanAt).toBe(at(t));
    expect((await chatOf([meta("cli"), said(t, "  devhq: carry on where you left off.")]))?.lastHumanAt).toBeNull();
  });

  test("counts time from every line, whatever order its keys are in", async () => {
    const chat = await chatOf([meta("cli"), { type: "event_msg", payload: { type: "token_count" }, timestamp: "2026-11-20T12:00:00.000Z" }]);
    expect(chat?.lastActivityAt).toBe(at("2026-11-20T12:00:00.000Z"));
  });
});

describe("the plan", () => {
  const t = "2026-11-20T11:01:00.000Z";

  test("is null until the agent sets one", async () => {
    expect((await chatOf([meta("cli")]))?.todo).toBeNull();
  });

  test("is the latest plan, whole, skipping steps it can't read", async () => {
    const chat = await chatOf([
      meta("cli"),
      plan(t, [{ step: "One", status: "in_progress" }, { step: "Two", status: "pending" }]),
      plan(t, [
        { step: "One", status: "completed" },
        { step: "Two", status: "in_progress" },
        { step: "", status: "pending" },
        { step: "Odd", status: "blocked" },
      ]),
    ]);
    expect(chat?.todo).toEqual({
      done: 1,
      total: 2,
      current: "Two",
      items: [
        { text: "One", state: "done" },
        { text: "Two", state: "current" },
      ],
    });
  });

  test("keeps the last plan when a call's arguments aren't a plan", async () => {
    const chat = await chatOf([
      meta("cli"),
      plan(t, [{ step: "One", status: "pending" }]),
      { ...plan(t, []), payload: { type: "function_call", name: "update_plan", arguments: "not json" } },
    ]);
    expect(chat?.todo).toEqual({ done: 0, total: 1, current: null, items: [{ text: "One", state: "waiting" }] });
  });
});

describe("pull requests", () => {
  test("come from `gh pr create` runs that succeeded, each once", async () => {
    const t = "2026-11-20T11:01:00.000Z";
    const chat = await chatOf([
      meta("cli"),
      ran(t, "gh pr create --fill", "https://github.com/acme/shop/pull/1\n", 0),
      ran(t, "gh pr create --fill", "https://github.com/acme/shop/pull/1\n", 0),
      ran(t, "gh pr create --fill", "already exists: https://github.com/acme/shop/pull/2\n", 1),
      ran(t, "gh pr list", "https://github.com/acme/shop/pull/3\n", 0),
    ]);
    expect(chat?.prUrls).toEqual(["https://github.com/acme/shop/pull/1"]);
  });
});

describe("reading in steps", () => {
  test("gives the same chat from any line it stopped at as from one read", async () => {
    const whole = readFileSync(CODEX_FIXTURE, "utf8");
    const file = putCodexSession(tmpDir());
    const once = (await read(file)).chat;
    for (const end of [...whole.matchAll(/\n/g)].map((m) => m.index! + 1)) {
      writeFileSync(file, whole.slice(0, end));
      const first = await read(file);
      writeFileSync(file, whole);
      const prior = JSON.parse(JSON.stringify(first)) as Reading;
      expect((await read(file, prior)).chat).toEqual(once);
    }
  });

  test("leaves a half-written last line for the next read", async () => {
    const half = line(said("2026-11-20T11:30:00.000Z", "and the receipt"));
    const file = rollout([meta("cli")]);
    appendFileSync(file, half.slice(0, 30));
    const first = await read(file);
    expect(first.chat?.lastHumanAt).toBeNull();
    appendFileSync(file, half.slice(30));
    expect((await read(file, first)).chat?.lastHumanAt).toBe(at("2026-11-20T11:30:00.000Z"));
  });
});
