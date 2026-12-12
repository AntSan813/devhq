import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { HARNESS, blockedView, harnessOf } from "../src/core/agents/harness";
import { PARENT_SESSION_VARS } from "../src/core/agents/harness/shared";
import { describeClaudeBlocked } from "../src/core/agents/harness/claude";
import { HARNESSES } from "../src/core/harness-id";
import { claudeReader } from "../src/core/transcripts/readers/claude";
import { codexReader } from "../src/core/transcripts/readers/codex";

describe("Claude's blocked shapes (design §5.2, ui-spec W23–W25)", () => {
  test("a permission for Bash wants to run the command, exactly as hc gave it", () => {
    // hc 0.1.21, claude 2.1.331 (impl/verified-facts.md).
    expect(describeClaudeBlocked("permission", "approve Bash: touch probe-file.txt")).toEqual({
      says: "wants-to-run",
      tool: "Bash",
      text: "touch probe-file.txt",
    });
  });

  test("W23: the command is never trimmed, reworded or cut at a colon", () => {
    const command = "psql $DEV_DATABASE_URL -f migrations/0042_claims_aging.sql  && echo 'done: ok'\n  | tee log";
    expect(describeClaudeBlocked("permission", `approve Bash: ${command}`)).toEqual({
      says: "wants-to-run",
      tool: "Bash",
      text: command,
    });
  });

  test("W24: a permission for another tool wants to use it, with what follows", () => {
    expect(describeClaudeBlocked("permission", "approve Edit: src/app.ts")).toEqual({
      says: "wants-to-use",
      tool: "Edit",
      text: "src/app.ts",
    });
    expect(describeClaudeBlocked("permission", "approve mcp__devhq__ticket_view: acme-126")).toMatchObject({
      says: "wants-to-use",
      tool: "mcp__devhq__ticket_view",
    });
  });

  test("a question asks you, with its options as text", () => {
    expect(describeClaudeBlocked("question", "answer: Swap or replace? (Swap · Replace)")).toEqual({
      says: "asks",
      text: "Swap or replace?",
      options: ["Swap", "Replace"],
    });
    expect(
      describeClaudeBlocked(
        "question",
        "answer: Dropping a recipe on a day (one that already has one): swap or replace? (Swap · Replace · Neither)",
      ),
    ).toEqual({
      says: "asks",
      text: "Dropping a recipe on a day (one that already has one): swap or replace?",
      options: ["Swap", "Replace", "Neither"],
    });
  });

  test("W25: any other shape is null, so the card quotes hc verbatim", () => {
    const off: [Parameters<typeof describeClaudeBlocked>[0], string][] = [
      ["permission", "Claude needs your permission to use Bash"],
      ["permission", "approve Bash:"],
      ["permission", "approve Bash touch x"],
      ["permission", " approve Bash: touch x"],
      // The right words under the wrong kind.
      ["question", "approve Bash: touch x"],
      ["permission", "answer: Swap or replace? (Swap · Replace)"],
      ["question", "answer: Swap or replace?"],
      ["question", "answer: Keep it? (Yes)"],
      ["question", "answer: Pick one (A ·  · B)"],
      ["question", "answer: Pick one (A · B) and then"],
      ["question", "Swap or replace? (Swap · Replace)"],
      ["auth", "approve Bash: touch x"],
      [null, "approve Bash: touch x"],
    ];
    for (const [kind, message] of off) expect([kind, message, describeClaudeBlocked(kind, message)]).toEqual([kind, message, null]);
  });
});

describe("the harness table", () => {
  test("has every harness, each named for itself", () => {
    expect(Object.keys(HARNESS).sort()).toEqual([...HARNESSES].sort());
    for (const id of HARNESSES) expect(HARNESS[id].id).toBe(id);
  });

  test("Codex, agy and pi have no blocked shapes yet: their messages show verbatim (design §16)", () => {
    for (const id of ["codex", "agy", "pi"] as const) {
      expect(blockedView(HARNESS[id], "permission", "approve Bash: touch x")).toBeNull();
      expect(blockedView(HARNESS[id], "question", "answer: Swap or replace? (Swap · Replace)")).toBeNull();
    }
    expect(blockedView(HARNESS.claude, "permission", "approve Bash: touch x")).toMatchObject({ says: "wants-to-run" });
    expect(blockedView(HARNESS.claude, "permission", null)).toBeNull();
  });

  test("hc's app names find the harness; an app devhq doesn't know finds none", () => {
    const by = (app: string | null) => harnessOf({ app, foreground: null })?.id ?? null;
    expect(by("claude-code")).toBe("claude");
    expect(by("antigravity")).toBe("agy");
    expect(by("bash")).toBeNull();
    expect(by(null)).toBeNull();
  });

  test("with no app, the foreground program names it: codex, pi and agy report no status, so hc names no app", () => {
    const by = (name: string, argv: string[]) => harnessOf({ app: null, foreground: { name, argv } })?.id ?? null;
    expect(by("codex", ["codex", "--no-daemon"])).toBe("codex");
    expect(by("agy", ["/home/me/.local/bin/agy"])).toBe("agy");
    expect(by("claude", ["claude"])).toBe("claude");
    // The OS names it after its file, argv[0] after how it was run.
    expect(by("2.1.332", ["/home/me/.local/bin/claude", "--resume"])).toBe("claude");
    // pi is a node script: node is the process, the script names the program.
    expect(by("node", ["node", "/home/me/.local/share/pi-node/bin/pi", "--model", "x"])).toBe("pi");
    expect(by("codex.exe", ["C:\\Tools\\codex.exe"])).toBe("codex");
    expect(by("zsh", ["-zsh"])).toBeNull();
    expect(by("node", ["node", "server.js"])).toBeNull();
    expect(by("vim", ["vim", "claude"])).toBeNull();
    // hc's app wins over the program: a claude-code app in a shell's foreground is claude.
    expect(harnessOf({ app: "claude-code", foreground: { name: "zsh", argv: ["zsh"] } })?.id).toBe("claude");
  });

  test("a session devhq starts unsets every harness's session variable, so it never inherits another's", () => {
    for (const v of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "PI_SESSION_ID", "ANTIGRAVITY_CONVERSATION_ID"] as const) expect(PARENT_SESSION_VARS).toContain(v);
  });

  test("each names its transcript reader, or none", () => {
    expect(HARNESS.claude.transcripts()).toBe(claudeReader);
    expect(HARNESS.codex.transcripts()).toBe(codexReader);
    expect(HARNESS.pi.transcripts()).toBeNull();
    expect(HARNESS.agy.transcripts()).toBeNull();
  });
});

describe("module boundaries (design §4)", () => {
  test("nothing under transcripts imports from agents", () => {
    const root = join(import.meta.dir, "..", "src", "core", "transcripts");
    const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const imports = [...readFileSync(join(root, file), "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
      expect([file, imports.filter((i) => /(^|\/)agents(\/|$)/.test(i))]).toEqual([file, []]);
    }
  });
});
