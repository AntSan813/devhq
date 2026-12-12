import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { setupE2E, makeRepoFixture, stripAnsi, MINIMAL_YAML } from "./e2e-helpers";
import { setDbPath, resetDbPath } from "../src/core/db";
import { setUserConfigPath, resetUserConfigPath } from "../src/core/user-config";
import { descriptionFrom, parseArgs, readTextFile } from "../src/core/args";
import { argvArgs } from "../src/cli/verbs";
import { VERBS } from "../src/core/verbs";
import { DevhqError } from "../src/ui";

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "user-config.yaml"));
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

const USAGE = "Usage: devhq thing <x> [--name <n>] [--all] [-y]";
const SPEC = { name: "string", all: "boolean", yes: { kind: "boolean", alias: "y" }, w: "string" } as const;

function usageError(fn: () => unknown): DevhqError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(DevhqError);
    expect((err as DevhqError).code).toBe("USAGE");
    expect((err as DevhqError).message).toContain(USAGE);
    return err as DevhqError;
  }
  throw new Error("expected a usage error");
}

describe("parseArgs", () => {
  test("reads values, switches, aliases and one-letter flags, in any order", () => {
    expect(parseArgs(["a", "--name", "n", "--all", "-y", "-w", "feat", "b"], SPEC, USAGE)).toEqual({
      flags: { name: "n", all: true, yes: true, w: "feat" },
      positionals: ["a", "b"],
    });
    expect(parseArgs(["--name=x=y", "--yes"], SPEC, USAGE).flags).toEqual({ name: "x=y", yes: true });
  });

  test("a positional after a switch stays a positional (v1's parsers dropped it)", () => {
    expect(parseArgs(["--all", "feat"], SPEC, USAGE).positionals).toEqual(["feat"]);
  });

  test("an unknown flag names itself and shows the usage", () => {
    expect(usageError(() => parseArgs(["a", "--nmae", "n"], SPEC, USAGE)).message).toStartWith("Unknown flag: --nmae");
    expect(usageError(() => parseArgs(["-x"], SPEC, USAGE)).message).toStartWith("Unknown flag: -x");
    expect(usageError(() => parseArgs(["--nmae=n"], SPEC, USAGE)).message).toStartWith("Unknown flag: --nmae");
  });

  test("a value-taking flag without its value is refused, also when the next word is a flag", () => {
    expect(usageError(() => parseArgs(["--name"], SPEC, USAGE)).message).toStartWith("--name needs a value.");
    expect(usageError(() => parseArgs(["--name", "--all"], SPEC, USAGE)).message).toContain("--name=--all");
    // The way to pass a value that starts with "-":
    expect(parseArgs(["--name=-dash"], SPEC, USAGE).flags.name).toBe("-dash");
  });

  test("a switch given a value, and a flag given twice, are refused", () => {
    expect(usageError(() => parseArgs(["--all=yes"], SPEC, USAGE)).message).toStartWith("--all takes no value.");
    expect(usageError(() => parseArgs(["--name", "a", "--name", "b"], SPEC, USAGE)).message).toStartWith("--name is given twice.");
    expect(usageError(() => parseArgs(["-y", "--yes"], SPEC, USAGE)).message).toStartWith("--yes is given twice.");
  });

  test("-- ends the flags; a lone - is a value", () => {
    expect(parseArgs(["--", "--all", "-y"], SPEC, USAGE)).toEqual({ flags: {}, positionals: ["--all", "-y"] });
    expect(parseArgs(["--name", "-", "-"], SPEC, USAGE)).toEqual({ flags: { name: "-" }, positionals: ["-"] });
  });

  test('a "strings" flag takes a value each time it is given, in order, and still needs one', () => {
    const spec = { attach: "strings", name: "string" } as const;
    expect(parseArgs(["--attach", "a.png", "--name", "n", "--attach=b c.gif#Alt text"], spec, USAGE).flags).toEqual({ attach: ["a.png", "b c.gif#Alt text"], name: "n" });
    expect(parseArgs([], spec, USAGE).flags.attach).toBeUndefined();
    expect(usageError(() => parseArgs(["--attach"], spec, USAGE)).message).toStartWith("--attach needs a value.");
  });

  test("more positionals than the command takes is refused", () => {
    expect(parseArgs(["a"], SPEC, USAGE, 1).positionals).toEqual(["a"]);
    expect(usageError(() => parseArgs(["a", "b"], SPEC, USAGE, 1)).message).toStartWith("Unexpected argument: b");
  });
});

describe("descriptionFrom / readTextFile", () => {
  test("--description, --description-file, neither; never both", async () => {
    const file = join(tmpDir(), "d.md");
    writeFileSync(file, "line one\n'quoted' `ticks` $HOME\n");
    expect(await descriptionFrom({ description: "inline" }, USAGE)).toBe("inline");
    expect(await descriptionFrom({ "description-file": file }, USAGE)).toBe("line one\n'quoted' `ticks` $HOME\n");
    expect(await descriptionFrom({}, USAGE)).toBeUndefined();
    await expect(descriptionFrom({ description: "a", "description-file": file }, USAGE)).rejects.toThrow(/can't both be given/);
  });

  test("a file that can't be read is a usage error naming it", async () => {
    await expect(readTextFile("/no/such/file.md", "--description-file")).rejects.toThrow(
      /Can't read --description-file \/no\/such\/file\.md/,
    );
  });
});

// ── Every command refuses what it doesn't take ──────────────────────────────

/** [module, args] for each command, its subcommands spelled out. */
const COMMANDS: Array<[string, string[]]> = [
  ["agent", ["stop", "t"]], ["agent", ["list"]], ["agent", ["status", "t"]],
  ["agent", ["attach", "t"]], ["agent", ["logs", "t"]], ["agent", ["hook", "1", "stop"]],
  // ticket new, edit and status are the verb table's (below); dep add and rm come here by v1's words too.
  ["ticket", ["list"]], ["ticket", ["view", "t"]], ["ticket", ["dep", "add", "t", "--on", "u"]], ["ticket", ["dep", "rm", "t", "--on", "u"]],
  ["ticket", ["dep", "list", "t"]], ["ticket", ["rm", "t"]], ["ticket", ["export", "/tmp/x"]],
  ["workspace", ["create", "b"]], ["workspace", ["cd", "b"]], ["workspace", ["cleanup", "b"]], ["workspace", ["list"]],
  ["workspace", ["status"]], ["workspace", ["sync"]], ["workspace", ["convert", "b"]], ["workspace", ["add-repo", "b", "p"]], ["workspace", ["ls"]],
  ["service", ["start"]], ["service", ["stop"]], ["service", ["restart"]], ["service", ["ps"]], ["service", ["logs", "api"]],
  ["service", ["env"]], ["service", ["urls"]], ["service", ["open", "api"]],
  ["claude", []], ["projects", ["add", "/tmp/x"]], ["projects", ["list"]], ["projects", ["rm", "x"]], ["projects", ["unarchive", "x"]],
  ["pr", ["sync"]], ["pr", ["list"]], ["pr", ["reviews", "t"]], ["pr", ["ack", "t"]],
  ["db", ["backup"]], ["db", ["rehearse"]], ["doctor", []], ["daemon", ["status"]], ["ui", []], ["pair", []], ["upgrade", []],
  ["completion", ["zsh"]], ["init", []], ["template", ["list"]], ["template", ["show", "x"]],
];

describe("every command refuses an unknown flag, before doing anything", () => {
  // From an empty folder, so a command that failed to refuse acts on nothing real.
  const here = process.cwd();
  beforeEach(() => process.chdir(tmpDir()));
  afterEach(() => process.chdir(here));

  for (const [command, args] of COMMANDS) {
    test(`devhq ${command} ${args.join(" ")} --bogus`, async () => {
      const mod = (await import(`../src/commands/${command}.ts`)) as { run: (a: string[]) => Promise<void> };
      let caught: unknown;
      try {
        await mod.run([...args, "--bogus"]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DevhqError);
      expect((caught as DevhqError).code).toBe("USAGE");
      expect((caught as DevhqError).message).toStartWith("Unknown flag: --bogus");
      expect((caught as DevhqError).message).toContain("Usage: devhq ");
    });
  }
});

describe("every verb the command line names refuses an unknown flag, before its handler runs", () => {
  for (const verb of VERBS.filter((v) => v.cli)) {
    const words = verb.args.filter((a) => a.positional && a.required).map((a) => (a.kind === "number" ? "1" : "x"));
    test(`devhq ${[...verb.cli!, ...words].join(" ")} --bogus`, () => {
      const err = (() => {
        try {
          argvArgs(verb, [...words, "--bogus"]);
        } catch (e) {
          return e as DevhqError;
        }
      })();
      expect(err).toBeInstanceOf(DevhqError);
      expect([err!.code, err!.message.split("\n")[0]]).toEqual(["USAGE", "Unknown flag: --bogus"]);
      expect(err!.message).toContain(`Usage: devhq ${verb.cli!.join(" ")}`);
    });
  }
});

describe("workspace cleanup's flags", () => {
  test("workspace cleanup <branch> -y gets past parsing; --dry-run without --stale doesn't", async () => {
    const { run } = await import("../src/commands/workspace.ts");
    // Parsing passes, so it fails on the lookup instead.
    await expect(run(["cleanup", "no-such-branch", "-y"])).rejects.toMatchObject({ code: "WORKSPACE_NOT_FOUND" });
    await expect(run(["cleanup", "no-such-branch", "--dry-run"])).rejects.toMatchObject({ code: "USAGE" });
  });
});

describe("through the CLI", () => {
  test("a missing value names the flag and the command's usage, and exits non-zero", () => {
    const e = setupE2E();
    const r = e.run(["ticket", "new", "a title", "--project"]);
    expect(r.status).not.toBe(0);
    const out = stripAnsi(r.stdout + r.stderr);
    expect(out).toContain("--project needs a value.");
    expect(out).toContain("Usage: devhq ticket new");
  });

  test("ticket new --description-file reads a file, or stdin for -", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: MINIMAL_YAML });
    const file = join(e.home, "desc.md");
    const text = "First line with 'quotes', \"doubles\", `ticks` and $VARS.\n\n- a list\n";
    writeFileSync(file, text);
    expect(e.run(["ticket", "new", "from file", "--description-file", file], { cwd: repo }).status).toBe(0);
    expect(e.run(["ticket", "new", "from stdin", "--description-file", "-"], { cwd: repo, input: text }).status).toBe(0);
    for (const slug of ["devhq-1", "devhq-2"]) {
      const view = e.run(["ticket", "view", slug, "--json"], { cwd: repo });
      expect(JSON.parse(view.stdout).description).toBe(text);
    }
  });
});
