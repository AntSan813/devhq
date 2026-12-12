/**
 * A blocked agent's prompt as answers (core/blocked-prompt.ts), and answering
 * it only while it is still the prompt he saw (core/blocked-respond.ts).
 */
import { describe, expect, test } from "bun:test";
import type { Terminal, TerminalFacts, TerminalRef } from "../src/core/agents/terminal";
import { menuKeys, parseBlockedPrompt, stripTerminalCodes } from "../src/core/blocked-prompt";
import { readBlockedPrompt, respondToBlockedTerminal } from "../src/core/blocked-respond";

const answers = (p: ReturnType<typeof parseBlockedPrompt>) => p.options.map((o) => [o.label, o.keys, o.tone]);

const PLAN = [
  "● I'll add the respond route and its tests.",
  "",
  "╭──────────────────────────────────────────────────╮",
  "│ Ready to code?                                   │",
  "│                                                  │",
  "│ Here is Claude's plan:                           │",
  "│ ╭──────────────────────────────────────────────╮ │",
  "│ │ 1. Add the route                             │ │",
  "│ │ 2. Write the tests                           │ │",
  "│ ╰──────────────────────────────────────────────╯ │",
  "│                                                  │",
  "│ Would you like to proceed?                       │",
  "│                                                  │",
  "│ ❯ 1. Yes, and auto-accept edits                  │",
  "│   2. Yes, and manually approve edits             │",
  "│   3. No, keep planning                           │",
  "╰──────────────────────────────────────────────────╯",
  "",
].join("\n");

describe("parseBlockedPrompt", () => {
  test("Claude Code's plan approval: the menu's own answers, from the cursor, the plan's numbered steps left alone", () => {
    const p = parseBlockedPrompt({ harness: "claude", blockedKind: null, message: "approve plan", screenText: PLAN });
    expect(p.title).toBe("Blocked: approve plan");
    expect(answers(p)).toEqual([
      ["Yes, and auto-accept edits", ["enter"], "primary"],
      ["Yes, and manually approve edits", ["down", "enter"], "default"],
      ["No, keep planning", ["down", "down", "enter"], "danger"],
    ]);
    expect(p.options[0].selected).toBe(true);
    // A "No" is among the answers: no Cancel is added beside it.
    expect(p.options.some((o) => o.id === "cancel")).toBe(false);
    expect(p.allowsFreeText).toBe(false);
    expect(p.excerpt.split("\n").at(-1)).toContain("3. No, keep planning");
    expect(p.excerpt).toContain("Would you like to proceed?");
  });

  test("a plan menu with a box to type in: the box is no button, typing reaches it by its keys first", () => {
    const screen = PLAN.replace("│   3. No, keep planning                           │", "│   3. Type here to tell Claude what to change     │");
    const p = parseBlockedPrompt({ harness: "claude", blockedKind: null, message: "approve plan", screenText: screen });
    expect(p.options.map((o) => o.label)).toEqual(["Yes, and auto-accept edits", "Yes, and manually approve edits", "Cancel (Esc)"]);
    expect(p.allowsFreeText).toBe(true);
    expect(p.freeTextKeys).toEqual(["down", "down"]);
  });

  test("Claude Code's Bash permission dialog, colour codes and all", () => {
    const screen = [
      "\x1b[2m╭─────────────────────────────────────╮\x1b[0m",
      "│ \x1b[1mBash command\x1b[0m                        │",
      "│   rm -rf build                      │",
      "│ Do you want to proceed?             │",
      "│ \x1b[36m❯\x1b[39m \x1b[36m1. Yes\x1b[39m                            │",
      "│   2. Yes, and don't ask again for rm commands in /repo │",
      "│   3. No, and tell Claude what to do differently (esc) │",
      "╰─────────────────────────────────────╯",
    ].join("\r\n");
    const p = parseBlockedPrompt({ harness: "claude", blockedKind: "permission", message: "approve Bash: rm -rf build", screenText: screen });
    expect(answers(p)).toEqual([
      ["Yes", ["enter"], "primary"],
      ["Yes, and don't ask again for rm commands in /repo", ["down", "enter"], "default"],
      ["No, and tell Claude what to do differently (esc)", ["down", "down", "enter"], "danger"],
    ]);
    expect(p.excerpt).not.toContain("\x1b");
    expect(p.excerpt).not.toContain("\r");
  });

  test("Antigravity's and Codex's menus (› cursor), with the cursor on option 2: up to go back, Enter where it is", () => {
    const agy = "Plan ready.\n  1. Approve plan\n› 2. Request changes\n  3. Reject\n";
    const p = parseBlockedPrompt({ harness: "agy", blockedKind: "permission", message: "approve plan", screenText: agy });
    expect(answers(p)).toEqual([
      ["Approve plan", ["up", "enter"], "primary"],
      ["Request changes", ["enter"], "default"],
      ["Reject", ["down", "enter"], "danger"],
    ]);
    expect(p.options.find((o) => o.selected)?.label).toBe("Request changes");
    const codex = "Allow command?\n› 1. Yes, proceed\n  2. No, and tell Codex what to do differently\n";
    expect(answers(parseBlockedPrompt({ harness: "codex", blockedKind: null, message: null, screenText: codex }))).toEqual([
      ["Yes, proceed", ["enter"], "primary"],
      ["No, and tell Codex what to do differently", ["down", "enter"], "danger"],
    ]);
  });

  test("a numbered list far above the bottom of the screen is the work, not a menu", () => {
    const screen = ["Steps:", "1. Build", "2. Test", ...Array.from({ length: 8 }, (_, i) => `log line ${i}`)].join("\n");
    const p = parseBlockedPrompt({ harness: "claude", blockedKind: "permission", message: "approve Bash: make", screenText: screen });
    expect(answers(p)).toEqual([
      ["Approve (Enter)", ["enter"], "primary"],
      ["Deny (Esc)", ["esc"], "danger"],
    ]);
  });

  test("a [y/N] question at the bottom", () => {
    const p = parseBlockedPrompt({ harness: "shell", blockedKind: "question", message: null, screenText: "Overwrite config.yaml? [y/N] " });
    expect(answers(p)).toEqual([
      ["Approve (y)", ["y", "enter"], "primary"],
      ["Deny (n)", ["n", "enter"], "danger"],
    ]);
    expect(p.title).toBe("Blocked");
    expect(p.allowsFreeText).toBe(false);
  });

  test("Claude's question, read from hc's message when the screen shows no menu", () => {
    const p = parseBlockedPrompt({ harness: "claude", blockedKind: "question", message: "answer: Swap or replace? (Swap · Replace)", screenText: "" });
    expect(answers(p)).toEqual([
      ["Swap", ["enter"], "primary"],
      ["Replace", ["down", "enter"], "default"],
      ["Cancel (Esc)", ["esc"], "danger"],
    ]);
    expect(p.allowsFreeText).toBe(true);
  });

  test("nothing on the screen: Enter and Esc, named for what the message asks", () => {
    expect(answers(parseBlockedPrompt({ harness: "claude", blockedKind: null, message: "approve plan", screenText: "" }))).toEqual([
      ["Approve (Enter)", ["enter"], "primary"],
      ["Deny (Esc)", ["esc"], "danger"],
    ]);
    const auth = parseBlockedPrompt({ harness: "claude", blockedKind: "auth", message: "log in", screenText: "" });
    expect(answers(auth)).toEqual([
      ["Confirm (Enter)", ["enter"], "primary"],
      ["Cancel (Esc)", ["esc"], "danger"],
    ]);
    expect(auth.allowsFreeText).toBe(true);
    expect(auth.excerpt).toBe("");
  });

  test("the excerpt is at most 18 lines and 1200 characters, its last kept", () => {
    const long = Array.from({ length: 40 }, (_, i) => `line ${i} ${"x".repeat(80)}`).join("\n");
    const p = parseBlockedPrompt({ harness: null, blockedKind: null, message: null, screenText: long });
    expect(p.excerpt.length).toBeLessThanOrEqual(1200);
    expect(p.excerpt.split("\n").length).toBeLessThanOrEqual(18);
    expect(p.excerpt.endsWith(`line 39 ${"x".repeat(80)}`)).toBe(true);
  });

  test("stripTerminalCodes and menuKeys", () => {
    expect(stripTerminalCodes("\x1b]0;title\x07\x1b[2J\x1b[1;31mred\x1b[0m\r\n\x1b(B")).toBe("red\n");
    expect(menuKeys(3, 1)).toEqual(["up", "up", "enter"]);
    expect(menuKeys(1, 3, false)).toEqual(["down", "down"]);
  });
});

// ── respondToBlockedTerminal ────────────────────────────────────────────────

const REF: TerminalRef = { machine: null, id: "t3" };

function facts(over: Partial<TerminalFacts> = {}): TerminalFacts {
  return {
    ref: REF, state: "live", status: "blocked", blockedKind: "permission", message: "approve plan", statusAt: 1, app: "claude-code", turn: 2,
    pid: 1, foregroundPid: 1, foreground: null, startedAt: 1, cwd: "/w", labels: {}, exitCode: null, exitReason: null, exitSignal: null, finishedAt: null,
    ...over,
  };
}

/** A terminal that records what it was asked to press and type. */
function fakeTerminal(now: TerminalFacts | null, o: { screen?: string | Error; gone?: boolean; noKeys?: boolean } = {}) {
  const pressed: string[][] = [];
  const typed: string[] = [];
  const terminal = {
    id: "hc",
    label: "Herdr Core",
    get: async () => now,
    read: async () => {
      if (o.screen instanceof Error) throw o.screen;
      return { text: o.screen ?? "", complete: true };
    },
    ...(o.noKeys ? {} : { pressKeys: async (_: TerminalRef, keys: readonly string[]) => (pressed.push([...keys]), o.gone ? "gone" : "sent") }),
    sendForce: async (_: TerminalRef, text: string) => (typed.push(text), o.gone ? "gone" : "sent"),
  } as unknown as Terminal;
  return { terminal, pressed, typed };
}

describe("respondToBlockedTerminal", () => {
  test("a live blocked terminal on the prompt he saw: its keys are pressed, or its text typed after the keys that reach its box", async () => {
    const t = fakeTerminal(facts());
    expect(await respondToBlockedTerminal(t.terminal, REF, { action: "keys", keys: ["down", "enter"], expectedMessage: "approve plan" })).toEqual({ ok: true, status: "sent" });
    expect(await respondToBlockedTerminal(t.terminal, REF, { action: "text", keys: ["down", "down"], text: "  add a test first  " })).toEqual({ ok: true, status: "sent" });
    expect(t.pressed).toEqual([["down", "enter"], ["down", "down"]]);
    expect(t.typed).toEqual(["add a test first"]);
  });

  test("refusals press nothing: no longer blocked, a changed prompt, a gone terminal, a bad key, empty text", async () => {
    const idle = fakeTerminal(facts({ status: "working", blockedKind: null, message: null }));
    expect(await respondToBlockedTerminal(idle.terminal, REF, { action: "keys", keys: ["enter"] })).toMatchObject({ ok: false, status: "not_blocked" });
    const changed = fakeTerminal(facts({ message: "approve Bash: rm -rf /" }));
    expect(await respondToBlockedTerminal(changed.terminal, REF, { action: "keys", keys: ["enter"], expectedMessage: "approve plan" })).toMatchObject({ ok: false, status: "stale" });
    // A page says no message as "": the same as hc's null.
    const silent = fakeTerminal(facts({ message: null }));
    expect(await respondToBlockedTerminal(silent.terminal, REF, { action: "keys", keys: ["enter"], expectedMessage: "" })).toMatchObject({ ok: true });
    const gone = fakeTerminal(null);
    expect(await respondToBlockedTerminal(gone.terminal, REF, { action: "keys", keys: ["enter"] })).toMatchObject({ ok: false, status: "gone" });
    const finished = fakeTerminal(facts({ state: "finished" }));
    expect(await respondToBlockedTerminal(finished.terminal, REF, { action: "keys", keys: ["enter"] })).toMatchObject({ ok: false, status: "gone" });
    const t = fakeTerminal(facts());
    for (const keys of [["rm -rf ~"], ["ctrl+d"], ["enter\n"], [], Array(17).fill("down")]) {
      expect(await respondToBlockedTerminal(t.terminal, REF, { action: "keys", keys })).toMatchObject({ ok: false, status: "error" });
    }
    expect(await respondToBlockedTerminal(t.terminal, REF, { action: "text", text: "   " })).toMatchObject({ ok: false, status: "error" });
    expect(await respondToBlockedTerminal(t.terminal, REF, { action: "text", text: "x".repeat(4_001) })).toMatchObject({ ok: false, status: "error" });
    expect(await respondToBlockedTerminal(t.terminal, REF, { action: "paste" as "keys", keys: ["enter"] })).toMatchObject({ ok: false, status: "error" });
    expect([...idle.pressed, ...changed.pressed, ...gone.pressed, ...finished.pressed, ...t.pressed, ...t.typed]).toEqual([]);
  });

  test("a terminal gone between the check and the press says gone; a backend with no keys can't answer", async () => {
    expect(await respondToBlockedTerminal(fakeTerminal(facts(), { gone: true }).terminal, REF, { action: "keys", keys: ["enter"] })).toMatchObject({ ok: false, status: "gone" });
    expect(await respondToBlockedTerminal(fakeTerminal(facts(), { noKeys: true }).terminal, REF, { action: "keys", keys: ["enter"] })).toMatchObject({ ok: false, status: "error" });
  });

  test("readBlockedPrompt reads the screen, and goes on hc's message alone when it can't", async () => {
    const read = await readBlockedPrompt(fakeTerminal(facts(), { screen: "Proceed? [y/n]" }).terminal, REF, facts(), "claude");
    expect(read.options.map((o) => o.label)).toEqual(["Approve (y)", "Deny (n)"]);
    const unread = await readBlockedPrompt(fakeTerminal(facts(), { screen: new Error("hc read failed") }).terminal, REF, facts(), "claude");
    expect(unread.options.map((o) => o.label)).toEqual(["Approve (Enter)", "Deny (Esc)"]);
  });
});
