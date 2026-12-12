/**
 * shell-line.ts: an argv as the line a person would type (the Codex
 * reader's commands). Pure.
 */
import { describe, expect, test } from "bun:test";
import { lineOfArgv } from "../src/core/shell-line";

describe("an argv's line", () => {
  test("an argv is its shell's script, or its words quoted", () => {
    expect(lineOfArgv(["/bin/bash", "-lc", "bun test && ls"])).toBe("bun test && ls");
    expect(lineOfArgv(["zsh", "-c", "ls"])).toBe("ls");
    expect(lineOfArgv(["git", "commit", "-m", "it's done"])).toBe("git commit -m 'it'\\''s done'");
  });
});
