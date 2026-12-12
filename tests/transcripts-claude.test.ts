import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from "fs";
import { dirname, join } from "path";
import { claudeReader, isHumanPrompt, parseRecord } from "../src/core/transcripts/readers/claude";
import { DEVHQ_RULES, type ChatRecord, type Reading } from "../src/core/transcripts/reader";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { CLAUDE_FIXTURE, CLAUDE_SESSION, claudePath, line, putClaudeSession } from "./transcripts/home";

afterEach(cleanupTmpDirs);

const at = (iso: string) => Date.parse(iso);

const read = (file: string, prior: Reading | null = null) => claudeReader.read(file, prior, DEVHQ_RULES);

/** A transcript in a fresh home holding `records`, filed under `/work/shop`. */
function transcript(records: readonly unknown[]): string {
  const file = claudePath(tmpDir());
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, records.map(line).join(""));
  return file;
}

const chatOf = async (records: readonly unknown[]): Promise<ChatRecord | null> => (await read(transcript(records))).chat;

const shop = { cwd: "/work/shop", sessionId: CLAUDE_SESSION };

const typed = (text: string, timestamp: string, extra: Record<string, unknown> = {}) => ({
  type: "user",
  promptSource: "typed",
  origin: { kind: "human" },
  message: { role: "user", content: text },
  timestamp,
  ...shop,
  ...extra,
});

const toolUse = (id: string, name: string, input: unknown, timestamp: string) => ({
  type: "assistant",
  message: { role: "assistant", content: [{ type: "tool_use", id, name, input }], stop_reason: "tool_use" },
  timestamp,
  ...shop,
});

const toolResult = (id: string, toolUseResult: unknown, timestamp: string, extra: Record<string, unknown> = {}) => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok", ...extra }] },
  toolUseResult,
  timestamp,
  ...shop,
});

const created = (id: string, taskId: string, subject: string, t: string) => [
  toolUse(id, "TaskCreate", { subject, description: "…" }, t),
  toolResult(id, { task: { id: taskId, subject } }, t),
];

const updated = (id: string, input: Record<string, unknown>, t: string) => [
  toolUse(id, "TaskUpdate", input, t),
  toolResult(id, { success: true, taskId: input.taskId, updatedFields: ["status"] }, t),
];

const remoteChange = (url: string | null, timestamp: string) => ({
  type: "attachment",
  attachment: { type: "remote_session_change", url, pr: null, commit: null },
  timestamp,
  ...shop,
});

const bridgeStatus = (url: string, timestamp: string) => ({
  type: "system",
  subtype: "bridge_status",
  content: "Remote Control connected",
  url,
  timestamp,
  ...shop,
});

describe("the Claude reader", () => {
  test("reads every field of a session", async () => {
    const file = putClaudeSession(tmpDir());
    const reading = await read(file);
    expect(reading.chat).toEqual({
      harness: "claude",
      sessionId: CLAUDE_SESSION,
      file,
      folder: "/work/shop",
      title: "shop (basket)",
      startedAt: at("2026-11-20T10:00:00.000Z"),
      // The sidechain record after it is a subagent's, not the session's.
      lastActivityAt: at("2026-11-20T10:41:00.000Z"),
      // Not the devhq: line, task notices, the peer's message or the compaction summary.
      lastHumanAt: at("2026-11-20T10:05:00.000Z"),
      // Turned off after the compaction, then on again.
      chatUrl: "https://claude.ai/code/session_fixture_c",
      // Three created, one completed, one in progress, one deleted.
      todo: {
        done: 1,
        total: 2,
        current: "Add tax to the total",
        items: [
          { text: "Find where the total is computed", state: "done" },
          { text: "Add tax to the total", state: "current" },
        ],
      },
      prUrls: ["https://github.com/acme/shop/pull/7"],
    });
    expect(reading.offset).toBe(readFileSync(CLAUDE_FIXTURE).length);
  });

  test("lists transcripts one folder deep, and subagents' files below them, which are no chat of their own", async () => {
    const home = tmpDir();
    const main = putClaudeSession(home);
    const subagent = join(dirname(main), CLAUDE_SESSION, "subagents", "agent-a1.jsonl");
    mkdirSync(dirname(subagent), { recursive: true });
    writeFileSync(subagent, line(typed("delegated", "2026-11-20T10:00:00.000Z")));
    // Claude keeps a session's large tool outputs beside its subagents: not transcripts.
    mkdirSync(join(dirname(main), CLAUDE_SESSION, "tool-results"), { recursive: true });
    writeFileSync(join(dirname(main), CLAUDE_SESSION, "tool-results", "out.jsonl"), "{}\n");
    const [root] = claudeReader.roots(home);
    expect(root).toBe(join(home, ".claude", "projects"));
    expect((await Array.fromAsync(claudeReader.discover(root!))).map((f) => ("file" in f ? f.file : f)).sort()).toEqual([main, subagent].sort());
    expect((await read(subagent)).chat).toBeNull();
    // A root that isn't there is unknown, not empty, and no failure.
    const nowhere = join(home, "nowhere");
    expect(await Array.fromAsync(claudeReader.discover(nowhere))).toEqual([{ unlisted: nowhere, error: null }]);
  });

  test("is no chat until a record carries a time", async () => {
    const file = transcript([{ type: "custom-title", customTitle: "named early", sessionId: CLAUDE_SESSION }]);
    const first = await read(file);
    expect(first.chat).toBeNull();
    appendFileSync(file, line(typed("start", "2026-11-20T10:00:00.000Z")));
    expect((await read(file, first)).chat).toMatchObject({ title: "named early", startedAt: at("2026-11-20T10:00:00.000Z") });
  });

  test("takes the folder Claude filed the session under, not wherever the agent happened to be", async () => {
    const chat = await chatOf([
      typed("resume", "2026-11-20T10:00:00.000Z", { cwd: "/tmp/scratch" }),
      { type: "assistant", timestamp: "2026-11-20T10:00:05.000Z", cwd: "/work/shop/app", message: {} },
      { type: "assistant", timestamp: "2026-11-20T10:00:09.000Z", cwd: "/work/shop", message: {} },
    ]);
    expect(chat?.folder).toBe("/work/shop");
  });

  test("gives Claude's own name for the folder while no record confirms its path", async () => {
    expect((await chatOf([typed("go", "2026-11-20T10:00:00.000Z", { cwd: "/elsewhere" })]))?.folder).toBe("-work-shop");
  });

  test("prefers the name he gave the session to Claude's title, whichever came first", async () => {
    const t = "2026-11-20T10:00:00.000Z";
    const ai = { type: "ai-title", aiTitle: "Claude's title" };
    const custom = { type: "custom-title", customTitle: "his name" };
    expect((await chatOf([typed("go", t), ai]))?.title).toBe("Claude's title");
    expect((await chatOf([typed("go", t), custom, ai]))?.title).toBe("his name");
    expect((await chatOf([typed("go", t), ai, custom]))?.title).toBe("his name");
    expect((await chatOf([typed("go", t)]))?.title).toBeNull();
  });

  test("lists each pull request once, in the order they were linked", async () => {
    const pr = (n: number, t: string) => ({ type: "pr-link", prUrl: `https://github.com/acme/shop/pull/${n}`, timestamp: t });
    const chat = await chatOf([
      pr(2, "2026-11-20T10:00:00.000Z"),
      pr(1, "2026-11-20T10:01:00.000Z"),
      pr(2, "2026-11-20T10:02:00.000Z"),
    ]);
    expect(chat?.prUrls).toEqual(["https://github.com/acme/shop/pull/2", "https://github.com/acme/shop/pull/1"]);
  });
});

describe("the chat link", () => {
  test("is the latest link either record gives", async () => {
    const chat = await chatOf([
      bridgeStatus("https://claude.ai/code/session_a", "2026-11-20T10:00:00.000Z"),
      remoteChange("https://claude.ai/code/session_b", "2026-11-20T10:01:00.000Z"),
    ]);
    expect(chat?.chatUrl).toBe("https://claude.ai/code/session_b");
    const later = await chatOf([
      remoteChange("https://claude.ai/code/session_b", "2026-11-20T10:01:00.000Z"),
      bridgeStatus("https://claude.ai/code/session_c", "2026-11-20T10:03:00.000Z"),
    ]);
    expect(later?.chatUrl).toBe("https://claude.ai/code/session_c");
  });

  test("is cleared when Remote Control is turned off, until it is turned on again", async () => {
    const off = await chatOf([
      bridgeStatus("https://claude.ai/code/session_a", "2026-11-20T10:00:00.000Z"),
      remoteChange("https://claude.ai/code/session_a", "2026-11-20T10:00:01.000Z"),
      remoteChange(null, "2026-11-20T10:02:00.000Z"),
    ]);
    expect(off?.chatUrl).toBeNull();
    const onAgain = await chatOf([
      remoteChange("https://claude.ai/code/session_a", "2026-11-20T10:00:01.000Z"),
      remoteChange(null, "2026-11-20T10:02:00.000Z"),
      bridgeStatus("https://claude.ai/code/session_b", "2026-11-20T10:03:00.000Z"),
    ]);
    expect(onAgain?.chatUrl).toBe("https://claude.ai/code/session_b");
  });

  test("is null for a session started without Remote Control", async () => {
    expect((await chatOf([remoteChange(null, "2026-11-20T10:00:00.000Z")]))?.chatUrl).toBeNull();
  });
});

describe("the to-do list", () => {
  const t = "2026-11-20T10:00:00.000Z";

  test("is null when the session never made a task", async () => {
    expect((await chatOf([typed("go", t)]))?.todo).toBeNull();
  });

  test("counts created, updated and deleted tasks", async () => {
    const chat = await chatOf([
      ...created("c1", "1", "First", t),
      ...created("c2", "2", "Second", t),
      ...created("c3", "3", "Third", t),
      ...updated("u1", { taskId: "1", status: "completed" }, t),
      ...updated("u2", { taskId: "2", status: "in_progress" }, t),
      ...updated("u3", { taskId: "3", status: "deleted" }, t),
    ]);
    expect(chat?.todo).toEqual({
      done: 1,
      total: 2,
      current: "Second",
      items: [
        { text: "First", state: "done" },
        { text: "Second", state: "current" },
      ],
    });
  });

  test("names the last listed task in progress, under its latest subject", async () => {
    const chat = await chatOf([
      ...created("c1", "1", "First", t),
      ...created("c2", "2", "Second", t),
      ...updated("u1", { taskId: "2", status: "in_progress" }, t),
      ...updated("u2", { taskId: "1", status: "in_progress" }, t),
      ...updated("u3", { taskId: "2", subject: "Second, renamed" }, t),
    ]);
    // The first is still in progress, but the agent has moved on from it: it waits.
    expect(chat?.todo).toEqual({
      done: 0,
      total: 2,
      current: "Second, renamed",
      items: [
        { text: "First", state: "waiting" },
        { text: "Second, renamed", state: "current" },
      ],
    });
  });

  test("keeps a task in its place when its id is created again", async () => {
    const chat = await chatOf([
      ...created("c1", "1", "First", t),
      ...created("c2", "2", "Second", t),
      ...created("c3", "1", "First, again", t),
      ...updated("u1", { taskId: "2", status: "in_progress" }, t),
      ...updated("u2", { taskId: "1", status: "in_progress" }, t),
    ]);
    // The last listed in progress is current: still the second.
    expect(chat?.todo).toEqual({
      done: 0,
      total: 2,
      current: "Second",
      items: [
        { text: "First, again", state: "waiting" },
        { text: "Second", state: "current" },
      ],
    });
  });

  test("ignores calls that failed and updates of tasks it never saw created", async () => {
    const chat = await chatOf([
      toolUse("bad", "TaskCreate", { subject: "Rejected" }, t),
      toolResult("bad", "InputValidationError", t, { is_error: true }),
      ...created("c1", "1", "Kept", t),
      toolUse("u1", "TaskUpdate", { taskId: "1", status: "completed" }, t),
      toolResult("u1", { success: false, taskId: "1" }, t),
      ...updated("u2", { taskId: "9", status: "completed" }, t),
      // A call with no result yet changes nothing.
      toolUse("u3", "TaskUpdate", { taskId: "1", status: "completed" }, t),
    ]);
    expect(chat?.todo).toEqual({ done: 0, total: 1, current: null, items: [{ text: "Kept", state: "waiting" }] });
  });

  test("takes no task id from a record that answers several calls, since it can't say whose it is", async () => {
    const calls = (...uses: [string, string, unknown][]) => ({
      type: "assistant",
      message: { role: "assistant", content: uses.map(([id, name, input]) => ({ type: "tool_use", id, name, input })) },
      timestamp: t,
      ...shop,
    });
    const answers = (ids: string[], toolUseResult: unknown) => ({
      type: "user",
      message: { role: "user", content: ids.map((id) => ({ type: "tool_result", tool_use_id: id, content: "ok" })) },
      toolUseResult,
      timestamp: t,
      ...shop,
    });
    const chat = await chatOf([
      calls(["c1", "TaskCreate", { subject: "First" }], ["c2", "TaskCreate", { subject: "Second" }]),
      answers(["c1", "c2"], { task: { id: "1", subject: "First" } }),
    ]);
    expect(chat?.todo).toBeNull();
    // An update needs nothing from the result, so it still counts.
    const updates = await chatOf([
      ...created("c1", "1", "First", t),
      ...created("c2", "2", "Second", t),
      calls(["u1", "TaskUpdate", { taskId: "1", status: "completed" }], ["u2", "TaskUpdate", { taskId: "2", status: "in_progress" }]),
      answers(["u1", "u2"], { success: false, taskId: "2" }),
    ]);
    expect(updates?.todo).toEqual({
      done: 1,
      total: 2,
      current: "Second",
      items: [
        { text: "First", state: "done" },
        { text: "Second", state: "current" },
      ],
    });
  });

  test("carries only the latest task calls still waiting for a result", async () => {
    const lost = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => toolUse(`lost${from + i}`, "TaskCreate", { subject: `Lost ${from + i}` }, t));
    const reading = await read(
      transcript([
        toolUse("c1", "TaskCreate", { subject: "Kept" }, t),
        // Calls whose results never came, as when a session is stopped mid-call.
        ...lost(0, 63),
        toolResult("c1", { task: { id: "1", subject: "Kept" } }, t),
        ...lost(63, 500),
      ]),
    );
    expect(reading.chat?.todo).toEqual({ done: 0, total: 1, current: null, items: [{ text: "Kept", state: "waiting" }] });
    expect(Object.keys((reading.carry as { pending: object }).pending)).toHaveLength(64);
  });

  test("stays a list, empty, once every task is deleted", async () => {
    const chat = await chatOf([...created("c1", "1", "Only", t), ...updated("u1", { taskId: "1", status: "deleted" }, t)]);
    expect(chat?.todo).toEqual({ done: 0, total: 0, current: null, items: [] });
  });
});

describe("isHumanPrompt", () => {
  const record = (fields: Record<string, unknown>) => {
    const parsed = parseRecord(JSON.stringify(fields));
    if (parsed === null) throw new Error(`not a record the reader uses: ${JSON.stringify(fields)}`);
    return parsed;
  };
  const human = (text: string, extra: Record<string, unknown> = {}) =>
    isHumanPrompt(record(typed(text, "2026-11-20T10:00:00.000Z", extra)), DEVHQ_RULES);

  test("a prompt a person typed, queued or accepted, with or without an image", () => {
    expect(human("fix the bug")).toBe(true);
    expect(human("and this", { promptSource: "queued" })).toBe(true);
    const content = [{ type: "text", text: "what is this?" }, { type: "image", source: {} }];
    expect(human("", { message: { content } })).toBe(true);
  });

  test("not a line devhq typed, even after leading space", () => {
    expect(human("devhq: follow your workspace instructions.")).toBe(false);
    expect(human("  devhq: carry on where you left off.")).toBe(false);
    expect(human("devhq is slow today")).toBe(true);
    const noRule = { machineLinePrefix: "" };
    expect(isHumanPrompt(record(typed("devhq: hi", "2026-11-20T10:00:00.000Z")), noRule)).toBe(true);
  });

  test("not a tool result, a compaction summary, or a record shown only in the transcript", () => {
    const content = [{ type: "tool_result", tool_use_id: "t1", content: "ok" }];
    expect(isHumanPrompt(record({ type: "user", message: { content } }), DEVHQ_RULES)).toBe(false);
    const summary = { origin: undefined, promptSource: undefined, isCompactSummary: true };
    expect(human("This session is being continued from a previous conversation.", summary)).toBe(false);
    expect(human("shown, not sent", { origin: undefined, promptSource: undefined, isVisibleInTranscriptOnly: true })).toBe(false);
  });

  test("not a background-task notice, scheduled prompt, headless run or message from another session", () => {
    expect(human("<task-notification>done", { promptSource: "system", origin: { kind: "task-notification" } })).toBe(false);
    expect(human("Refresh the note", { promptSource: "system", origin: null, isMeta: true })).toBe(false);
    expect(human("TODAY: write the digest", { promptSource: "sdk", origin: null })).toBe(false);
    expect(human("Another session sent a message", { promptSource: "system", origin: { kind: "peer" }, isMeta: true })).toBe(false);
  });

  test("not the record Claude Code writes when he interrupts it", () => {
    // As Claude Code writes them: a text block, with no sender.
    const interrupted = (text: string, extra: Record<string, unknown> = {}) =>
      isHumanPrompt(
        record({ type: "user", message: { role: "user", content: [{ type: "text", text }] }, timestamp: "2026-11-20T10:00:00.000Z", ...extra }),
        DEVHQ_RULES,
      );
    expect(interrupted("[Request interrupted by user]")).toBe(false);
    expect(interrupted("[Request interrupted by user for tool use]")).toBe(false);
    expect(interrupted("[Request interrupted by user]", { promptSource: "typed", origin: { kind: "human" } })).toBe(false);
    expect(human("[Request a review] of this")).toBe(true);
  });

  test("records from before the sender was tracked are judged by their text", () => {
    const old = (text: string) =>
      isHumanPrompt(record({ type: "user", message: { content: text }, timestamp: "2026-11-20T10:00:00.000Z" }), DEVHQ_RULES);
    expect(old("fix the bug")).toBe(true);
    expect(old("<command-name>/effort</command-name>")).toBe(false);
    expect(old("<local-command-stdout>ok</local-command-stdout>")).toBe(false);
  });
});

describe("parseRecord", () => {
  test("skips lines it doesn't read, including a marker nested in another record", () => {
    expect(parseRecord(JSON.stringify({ type: "api-request", params: { messages: [{ type: "user" }] } }))).toBeNull();
    expect(parseRecord('{"type":"user","message":{"content":"hel')).toBeNull();
    expect(parseRecord("[1,2]")).toBeNull();
    expect(parseRecord(JSON.stringify({ type: "ai-title", aiTitle: "T" }))?.type).toBe("ai-title");
  });
});

describe("reading in steps", () => {
  test("gives the same chat from any line it stopped at as from one read", async () => {
    const whole = readFileSync(CLAUDE_FIXTURE, "utf8");
    const file = putClaudeSession(tmpDir());
    const once = (await read(file)).chat;
    const ends = [...whole.matchAll(/\n/g)].map((m) => m.index! + 1);
    for (const end of ends) {
      writeFileSync(file, whole.slice(0, end));
      const first = await read(file);
      expect(first.offset).toBe(Buffer.byteLength(whole.slice(0, end)));
      writeFileSync(file, whole);
      // Through JSON, as the cache stores it.
      const prior = JSON.parse(JSON.stringify(first)) as Reading;
      expect((await read(file, prior)).chat).toEqual(once);
    }
  });

  test("leaves a half-written last line for the next read", async () => {
    const whole = line(typed("first", "2026-11-20T10:00:00.000Z"));
    const half = line(typed("second", "2026-11-20T11:00:00.000Z"));
    const file = transcript([]);
    writeFileSync(file, whole + half.slice(0, 40));
    const first = await read(file);
    expect(first.offset).toBe(Buffer.byteLength(whole));
    expect(first.chat?.lastHumanAt).toBe(at("2026-11-20T10:00:00.000Z"));
    appendFileSync(file, half.slice(40));
    expect((await read(file, first)).chat?.lastHumanAt).toBe(at("2026-11-20T11:00:00.000Z"));
  });
});

describe("a large transcript", () => {
  /** A transcript of about `mib` MiB, written a block at a time, its last prompt at a known time. */
  function bigTranscript(mib: number): string {
    const file = transcript([]);
    const t = "2026-11-20T10:00:00.000Z";
    const pair =
      line(typed("x".repeat(1000), t)) +
      line({ type: "assistant", message: { content: [{ type: "text", text: "y".repeat(1000) }] }, timestamp: t, ...shop });
    const block = pair.repeat(Math.ceil((1 << 20) / pair.length));
    const fd = openSync(file, "a");
    for (let i = 0; i < mib; i++) writeSync(fd, block);
    writeSync(fd, line(typed("the last one", "2026-11-20T12:00:00.000Z")));
    closeSync(fd);
    return file;
  }

  test("is read in memory that doesn't grow with the file", () => {
    // Each read runs in a fresh process, so its peak memory is its own.
    const peak = (mib: number): number => {
      const file = bigTranscript(mib);
      const run = spawnSync("bun", [join(import.meta.dir, "transcripts", "peak-rss.ts"), file], {
        encoding: "utf8",
        env: process.env,
      });
      if (run.status !== 0) throw new Error(run.stderr);
      const result = JSON.parse(run.stdout) as { peakMiB: number; offset: number; lastHumanAt: number };
      expect(result.offset).toBe(statSync(file).size);
      expect(result.lastHumanAt).toBe(at("2026-11-20T12:00:00.000Z"));
      return result.peakMiB;
    };
    const small = peak(32);
    const large = peak(160);
    // Holding the 160 MiB file, or its text, would take at least 128 MiB more than the 32 MiB one.
    expect(large - small).toBeLessThan(48);
  }, 60_000);
});
