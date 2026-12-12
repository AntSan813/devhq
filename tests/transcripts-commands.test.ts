/**
 * The commands and edits a session's transcript records (SessionAction),
 * read by the Claude and Codex readers in the pass that reads its chat,
 * and kept by the transcript cache: from fixtures that copy each harness's
 * shapes (verified-facts, 2026-11-30), with a failed command, a subagent's
 * file, a read that carries on, and a cache rebuilt from nothing.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { openTranscriptCache } from "../src/core/transcripts/cache";
import { claudeReader } from "../src/core/transcripts/readers/claude";
import { codexReader } from "../src/core/transcripts/readers/codex";
import { COMMAND_KEPT, DEVHQ_RULES, keptCommand, type SessionAction } from "../src/core/transcripts/reader";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import {
  CLAUDE_COMMANDS_SESSION as CLAUDE,
  CODEX_COMMANDS_SESSION as CODEX,
  CODEX_SUBAGENT_SESSION as CODEX_SUB,
  line,
  putClaudeCommands,
  putCodexCommands,
} from "./transcripts/home";

afterEach(cleanupTmpDirs);

const at = (iso: string) => Date.parse(iso);

const command = (sessionId: string, ref: string, when: string, what: string, exitCode: number | null, durationMs: number | null, note: SessionAction["note"] = null): SessionAction => ({
  sessionId,
  ref,
  kind: "command",
  at: at(when),
  what,
  exitCode,
  durationMs,
  note,
});

const edit = (sessionId: string, ref: string, when: string, what: string): SessionAction => ({
  sessionId,
  ref,
  kind: "edit",
  at: at(when),
  what,
  exitCode: null,
  durationMs: null,
  note: null,
});

const CLAUDE_MAIN: SessionAction[] = [
  edit(CLAUDE, "toolu_cmd_01", "2026-11-21T10:00:11.000Z", "/work/shop/src/cart.ts"),
  // Claude has no exit-code field: a failure is an error whose text starts "Exit code N".
  command(CLAUDE, "toolu_cmd_02", "2026-11-21T10:01:00.000Z", "cd /work/shop && bun test", 1, 12_500),
  edit(CLAUDE, "toolu_cmd_03", "2026-11-21T10:02:01.000Z", "/work/shop/src/cart.ts"),
  command(CLAUDE, "toolu_cmd_04", "2026-11-21T10:03:00.000Z", "bun test", 0, 9_000),
  command(CLAUDE, "toolu_cmd_05", "2026-11-21T10:04:00.000Z", "npx playwright test", null, 200, "background"),
  command(CLAUDE, "toolu_cmd_06", "2026-11-21T10:05:00.000Z", "grep -rn TODO src", null, 300, "unrecorded"),
  // toolu_cmd_07, refused by a hook of the repo's, never ran.
  command(CLAUDE, "toolu_cmd_08", "2026-11-21T10:07:00.000Z", "sleep 999", null, 30_000, "stopped"),
  command(CLAUDE, "toolu_cmd_09", "2026-11-21T10:08:00.000Z", "bun run e2e", null, 120_000, "timed out"),
  // toolu_cmd_10, a Write that failed, changed nothing. A sidechain record in the session's file is a subagent's work, in the session.
  command(CLAUDE, "toolu_side_01", "2026-11-21T10:12:00.000Z", "bun run lint", 0, 4_000),
  // toolu_cmd_11 is still running.
];

describe("the Claude reader's commands and edits", () => {
  test("each command with its exit code and duration, or why it has none; each edit that took effect", async () => {
    const { main } = putClaudeCommands(tmpDir());
    const reading = await claudeReader.read(main, null, DEVHQ_RULES);
    expect(reading.actions).toEqual(CLAUDE_MAIN);
    // The chat is read in the same pass, without the sidechain's record.
    expect(reading.chat).toMatchObject({ sessionId: CLAUDE, folder: "/work/shop", lastActivityAt: at("2026-11-21T10:13:00.000Z") });
  });

  test("a read that carries on reads only the command that ended since; the carry holds none of them", async () => {
    const { main } = putClaudeCommands(tmpDir());
    const first = await claudeReader.read(main, null, DEVHQ_RULES);
    expect(JSON.stringify(first.carry)).not.toContain("toolu_cmd_04");
    appendFileSync(
      main,
      line({
        type: "user",
        message: { role: "user", content: [{ tool_use_id: "toolu_cmd_11", type: "tool_result", content: "" }] },
        toolUseResult: { stdout: "", stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
        timestamp: "2026-11-21T10:13:04.000Z",
        cwd: "/work/shop",
        sessionId: CLAUDE,
      }),
    );
    const next = await claudeReader.read(main, first, DEVHQ_RULES);
    expect(next.actions).toEqual([command(CLAUDE, "toolu_cmd_11", "2026-11-21T10:13:00.000Z", "bun run typecheck", 0, 4_000)]);
    expect(next.chat?.todo ?? null).toBeNull();
  });

  test("a subagent's own file is no chat; its commands and edits are its session's, each ref after the subagent's", async () => {
    const { subagent } = putClaudeCommands(tmpDir());
    const reading = await claudeReader.read(subagent, null, DEVHQ_RULES);
    expect(reading.chat).toBeNull();
    expect(reading.actions).toEqual([
      command(CLAUDE, "agent-a1/toolu_sub_01", "2026-11-21T10:20:05.000Z", "npx tsc --noEmit", 0, 10_000),
      edit(CLAUDE, "agent-a1/toolu_sub_02", "2026-11-21T10:21:01.000Z", "/work/shop/src/types.ts"),
    ]);
  });
});

describe("how a Claude command ended, from its result's text (review A10, A11)", () => {
  const SESSION = "c1a0de00-0000-4000-8000-0000000000e1";
  /** Each Bash call with its result, a minute apart, in a transcript of its own. */
  async function read(calls: { command: string; content: string; result: unknown }[]) {
    const file = join(tmpDir(), "-work-shop", `${SESSION}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    const when = (n: number, s: number) => `2026-11-21T11:${String(n).padStart(2, "0")}:${String(s).padStart(2, "0")}.000Z`;
    writeFileSync(
      file,
      calls
        .map(
          (c, n) =>
            line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: `t${n}`, name: "Bash", input: { command: c.command } }] }, timestamp: when(n, 0), cwd: "/work/shop" }) +
            line({ type: "user", message: { role: "user", content: [{ tool_use_id: `t${n}`, type: "tool_result", content: c.content, is_error: true }] }, toolUseResult: c.result, timestamp: when(n, 5), cwd: "/work/shop" }),
        )
        .join(""),
    );
    return (await claudeReader.read(file, null, DEVHQ_RULES)).actions.map((a) => [a.what.slice(0, 40), a.exitCode, a.note]);
  }

  test("an error is never a pass: its exit code is the one its text starts with, and one with none or 0 is unrecorded", async () => {
    expect(
      await read([
        { command: "bun test", content: "Exit code 1\n 3 pass\n 1 fail", result: "Error: Exit code 1\n 3 pass\n 1 fail" },
        // A line in the output that says "Exit code 0" is the output's, not the command's.
        { command: "bun test", content: "running\nExit code 0\nthen it broke", result: "Error: running\nExit code 0\nthen it broke" },
        { command: "bun test", content: "Exit code 0", result: "Error: Exit code 0" },
        // An error with no code at all, and no object to say why: it ran, and how it ended isn't known.
        { command: "bun test", content: "Error: the shell went away", result: "Error: the shell went away" },
      ]),
    ).toEqual([
      ["bun test", 1, null],
      ["bun test", null, "unrecorded"],
      ["bun test", null, "unrecorded"],
      ["bun test", null, "unrecorded"],
    ]);
  });

  test("a command he said no to, or a rule or a hook refused, never ran", async () => {
    const refused = [
      "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).",
      "Permission to use Bash with command bun test has been denied.",
      "PreToolUse:Bash hook error: [./scripts/no-push.sh]: it pushes to a base branch.",
      "<tool_use_error>This command requires approval</tool_use_error>",
    ];
    expect(await read(refused.map((content) => ({ command: "bun test", content, result: `Error: ${content}` })))).toEqual([]);
  });

  test("a line longer than devhq keeps keeps its start and its end, and its exit code says nothing (cut short)", async () => {
    const SESSION_OK = "c1a0de00-0000-4000-8000-0000000000e2";
    const file = join(tmpDir(), "-work-shop", `${SESSION_OK}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    const long = `bun test ${"tests/a-very-long-name.test.ts ".repeat(80)}|| true`;
    writeFileSync(
      file,
      line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: long } }] }, timestamp: "2026-11-21T11:00:00.000Z", cwd: "/work/shop" }) +
        line({ type: "user", message: { role: "user", content: [{ tool_use_id: "t1", type: "tool_result", content: "" }] }, toolUseResult: { stdout: "", stderr: "", interrupted: false }, timestamp: "2026-11-21T11:00:09.000Z", cwd: "/work/shop" }),
    );
    const [action] = (await claudeReader.read(file, null, DEVHQ_RULES)).actions;
    expect(action!.what.length).toBeLessThanOrEqual(COMMAND_KEPT);
    expect(action!.what.startsWith("bun test tests/")).toBe(true);
    expect(action!.what.endsWith("|| true")).toBe(true);
    expect([action!.exitCode, action!.note]).toEqual([0, "cut short"]);
    expect(keptCommand("bun test")).toEqual({ text: "bun test", cut: false });
  });
});

describe("the Codex reader's commands and edits", () => {
  test("from its CommandExecution and FileChange items, not its code-mode scripts; one declined, or a change that failed, did nothing", async () => {
    const { rollout } = putCodexCommands(tmpDir());
    const reading = await codexReader.read(rollout, null, DEVHQ_RULES);
    expect(reading.actions).toEqual([
      command(CODEX, "item-c1", "2026-11-21T11:00:05.000Z", "bun test", 1, 12_500),
      edit(CODEX, "item-c2", "2026-11-21T11:01:00.400Z", "/work/shop/src/cart.ts"),
      command(CODEX, "item-c3", "2026-11-21T11:02:00.000Z", "cd /work/shop && bun test", 0, 9_000),
      command(CODEX, "item-c6", "2026-11-21T11:05:00.000Z", "bun run lint", null, 2_000, "unrecorded"),
    ]);
    expect(reading.chat).toMatchObject({ sessionId: CODEX, folder: "/work/shop" });
  });

  test("a line longer than devhq keeps is kept cut short, its exit code kept and read as telling nothing (review A10)", async () => {
    const rollout = join(tmpDir(), "rollout-2026-11-21T11-00-00-0c0dex00-0000-7000-8000-0000000000e3.jsonl");
    const long = `${"echo setting up the fixtures && ".repeat(70)}bun test | tail -5`;
    writeFileSync(
      rollout,
      line({ timestamp: "2026-11-21T11:00:00.000Z", type: "session_meta", payload: { id: "0c0dex00-0000-7000-8000-0000000000e3", cwd: "/work/shop", source: "cli" } }) +
        line({
          timestamp: "2026-11-21T11:00:09.000Z",
          type: "event_msg",
          payload: { type: "item_completed", item: { type: "CommandExecution", id: "item-l1", command: ["/bin/bash", "-lc", long], exit_code: 0, duration: { secs: 9, nanos: 0 }, status: "completed" } },
        }),
    );
    const [action] = (await codexReader.read(rollout, null, DEVHQ_RULES)).actions;
    expect(action!.what.endsWith("bun test | tail -5")).toBe(true);
    expect([action!.what.length <= COMMAND_KEPT, action!.exitCode, action!.note]).toEqual([true, 0, "cut short"]);
  });

  test("a subagent's rollout is no chat; its commands are the session's that spawned it", async () => {
    const { subagent } = putCodexCommands(tmpDir());
    const reading = await codexReader.read(subagent, null, DEVHQ_RULES);
    expect(reading.chat).toBeNull();
    expect(reading.actions).toEqual([command(CODEX, `${CODEX_SUB}/item-c1`, "2026-11-21T11:10:05.000Z", "npx playwright test", 0, 40_000)]);
  });
});

describe("the cache keeps them", () => {
  const cacheFile = (home: string) => join(home, ".devhq", "cache", "transcripts.db");
  const cacheOver = (home: string) => openTranscriptCache({ home, file: cacheFile(home), unseenNewerThan: 0 });

  test("a session's, its subagents' with them, by time; read again or rebuilt from nothing, the same ones once", async () => {
    const home = tmpDir();
    const { main } = putClaudeCommands(home);
    putCodexCommands(home);
    const cache = cacheOver(home);
    await cache.refresh();
    const claude = cache.actionsOf("claude", CLAUDE);
    expect(claude.actions.map((a) => a.ref)).toEqual([...CLAUDE_MAIN.map((a) => a.ref), "agent-a1/toolu_sub_01", "agent-a1/toolu_sub_02"]);
    expect(cache.actionsOf("codex", CODEX).actions.map((a) => a.ref)).toEqual(["item-c1", "item-c2", "item-c3", "item-c6", `${CODEX_SUB}/item-c1`]);

    // Nothing new: the mark stands, and actionsMark counts the same one without reading the actions. Read to its end.
    await cache.refresh();
    expect(cache.actionsOf("claude", CLAUDE).mark).toBe(claude.mark);
    expect(cache.actionsMark("claude", CLAUDE)).toBe(claude.mark);
    expect(cache.caughtUp("claude", CLAUDE)).toBe(true);
    // A session it knows no transcript of has nothing it could read yet.
    expect([cache.actionsMark("claude", "no-such-session"), cache.caughtUp("claude", "no-such-session")]).toEqual(["0.0", true]);
    appendFileSync(
      main,
      line({
        type: "user",
        message: { role: "user", content: [{ tool_use_id: "toolu_cmd_11", type: "tool_result", content: "Exit code 2\nerror TS2345", is_error: true }] },
        toolUseResult: "Error: Exit code 2\nerror TS2345",
        timestamp: "2026-11-21T10:13:20.000Z",
        cwd: "/work/shop",
      }),
    );
    // Written to since the cache read it: not read to its end until the next refresh.
    expect(cache.caughtUp("claude", CLAUDE)).toBe(false);
    await cache.refresh();
    expect(cache.caughtUp("claude", CLAUDE)).toBe(true);
    const after = cache.actionsOf("claude", CLAUDE);
    expect(after.mark).not.toBe(claude.mark);
    expect(cache.actionsMark("claude", CLAUDE)).toBe(after.mark);
    expect(after.actions.find((a) => a.ref === "toolu_cmd_11")).toEqual(command(CLAUDE, "toolu_cmd_11", "2026-11-21T10:13:00.000Z", "bun run typecheck", 2, 20_000));
    cache.close();

    // A rebuild reads every file again, and finds each action once.
    rmSync(join(home, ".devhq", "cache"), { recursive: true, force: true });
    const rebuilt = cacheOver(home);
    await rebuilt.refresh();
    expect(rebuilt.actionsOf("claude", CLAUDE).actions).toEqual(after.actions);
    rebuilt.close();
  });

  test("a transcript whose mtime has sub-millisecond digits is caught up once read (bun 1.4 reports them)", async () => {
    const home = tmpDir();
    const { main, subagent } = putClaudeCommands(home);
    // 123.45 ms past the second: the cache stores 123.
    for (const file of [main, subagent]) utimesSync(file, 1_795_000_000, 1_795_000_000.12345);
    const cache = cacheOver(home);
    await cache.refresh();
    expect(cache.caughtUp("claude", CLAUDE)).toBe(true);
    cache.close();
  });

  test("a transcript deleted since the cache read it has nothing more to read: still caught up, so an old run's receipt isn't left unknown", async () => {
    const home = tmpDir();
    const { main } = putClaudeCommands(home);
    const cache = cacheOver(home);
    await cache.refresh();
    rmSync(main);
    expect(cache.caughtUp("claude", CLAUDE)).toBe(true);
    cache.close();
  });

  test("a transcript read from its start again replaces its actions; one deleted takes them with it", async () => {
    const home = tmpDir();
    const { main, subagent } = putClaudeCommands(home);
    const cache = cacheOver(home);
    await cache.refresh();
    // Rewritten in place, shorter: read from its start.
    writeFileSync(main, readFileSync(main, "utf8").split("\n").slice(0, 6).join("\n") + "\n");
    await cache.refresh();
    expect(cache.actionsOf("claude", CLAUDE).actions.map((a) => a.ref)).toEqual(["toolu_cmd_01", "toolu_cmd_02", "agent-a1/toolu_sub_01", "agent-a1/toolu_sub_02"]);
    rmSync(subagent);
    await cache.refresh();
    expect(cache.actionsOf("claude", CLAUDE).actions.map((a) => a.ref)).toEqual(["toolu_cmd_01", "toolu_cmd_02"]);
    cache.close();
  });

  test("a rollout being compressed, there twice, gives each action once", async () => {
    const home = tmpDir();
    const { rollout } = putCodexCommands(home);
    writeFileSync(`${rollout}.zst`, Bun.zstdCompressSync(readFileSync(rollout)));
    const cache = cacheOver(home);
    await cache.refresh();
    expect(cache.actionsOf("codex", CODEX).actions.map((a) => a.ref)).toEqual(["item-c1", "item-c2", "item-c3", "item-c6", `${CODEX_SUB}/item-c1`]);
    cache.close();
  });
});
