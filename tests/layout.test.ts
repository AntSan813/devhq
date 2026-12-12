import { describe, expect, test } from "bun:test";
import {
  checkoutsHoldingState,
  DEFAULT_LAYOUT,
  NEW_WORKSPACE_LAYOUT,
  pathsOf,
  primaryCheckout,
  repoDirIn,
  stateDir,
  STATE_DIR_NAME,
} from "../src/core/layout";
import { DevhqError } from "../src/ui";

describe("pathsOf", () => {
  test("a worktree workspace is its own root and only checkout, with state in .devhq", () => {
    expect(pathsOf({ dir: "/ws/app/feat", layout: "worktree" })).toEqual({
      root: "/ws/app/feat",
      repos: ["/ws/app/feat"],
      state: "/ws/app/feat/.devhq",
    });
  });

  test("a folder workspace holds a worktree per project, its own first, with state beside them", () => {
    expect(pathsOf({ dir: "/ws/app/feat", layout: "folder", projects: ["app", "api"] })).toEqual({
      root: "/ws/app/feat",
      repos: ["/ws/app/feat/app", "/ws/app/feat/api"],
      state: "/ws/app/feat/.devhq",
    });
  });

  test("a folder location built without its repos is a programming error, not a guess", () => {
    expect(() => pathsOf({ dir: "/ws/app/feat", layout: "folder" })).toThrow(/came without its repos/);
  });

  test("a record with no layout is an error, not a silent guess", () => {
    expect(() => pathsOf({ dir: "/ws/x" } as never)).toThrow(/no known layout/);
  });

  test("primaryCheckout is the first repo", () => {
    expect(primaryCheckout({ dir: "/ws/app/feat", layout: "worktree" })).toBe("/ws/app/feat");
    expect(primaryCheckout({ dir: "/ws/app/feat", layout: "folder", projects: ["app", "api"] })).toBe("/ws/app/feat/app");
  });

  test("new workspaces get the folder layout; one nothing says otherwise about is a lone worktree", () => {
    expect(NEW_WORKSPACE_LAYOUT).toBe("folder");
    expect(DEFAULT_LAYOUT).toBe("worktree");
  });
});

describe("repoDirIn", () => {
  test("a project's worktree is the folder named after it", () => {
    expect(repoDirIn("/ws/app/feat", "api")).toBe("/ws/app/feat/api");
  });

  test("a name the root keeps for itself, or one that isn't a single folder name, is refused", () => {
    for (const name of [".devhq", "shots", "NOTES.md", "AGENTS.md", "CLAUDE.md", "a/b", "..", "."]) {
      let thrown: unknown;
      try {
        repoDirIn("/ws/app/feat", name);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(DevhqError);
      expect((thrown as DevhqError).code).toBe("PROJECT_NAME_UNUSABLE");
    }
  });
});

describe("checkoutsHoldingState", () => {
  test("only a lone worktree holds its own state folder, so must hide it from git", () => {
    expect(checkoutsHoldingState(pathsOf({ dir: "/ws/a", layout: "worktree" }))).toEqual(["/ws/a"]);
    expect(checkoutsHoldingState(pathsOf({ dir: "/ws/a", layout: "folder", projects: ["app"] }))).toEqual([]);
  });
});

describe("stateDir", () => {
  test("is <root>/.devhq, the same state pathsOf reports", () => {
    expect(stateDir("/ws/app/feat")).toBe("/ws/app/feat/.devhq");
    expect(STATE_DIR_NAME).toBe(".devhq");
    expect(stateDir("/ws/app/feat")).toBe(pathsOf({ dir: "/ws/app/feat", layout: DEFAULT_LAYOUT }).state);
    expect(stateDir("/ws/app/feat")).toBe(pathsOf({ dir: "/ws/app/feat", layout: "folder", projects: ["app"] }).state);
  });
});
