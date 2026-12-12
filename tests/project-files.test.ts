/**
 * The files the pages edit (core/project-files.ts, decision #37): which a
 * project offers, how each resolves, and how a save is checked and written.
 * Every repo is a temp folder; nothing touches a real one, and devhq's own
 * primer template is a temp copy (setPrimerFolder).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { devhqDir } from "../src/core/paths";
import { PRIMER_TEMPLATE, primerTemplate, setPrimerOverrideFolder } from "../src/core/primer";
import { dropPrimerCopy, hasPrimerCopy, openFile, primerFence, projectFence, saveFile, sha256 } from "../src/core/project-files";
import { setRaceSeam } from "../src/core/pinned-file";
import { DevhqError } from "../src/ui";
import { cleanupTmpDirs, tmpDir } from "./helpers";

const YAML = `project:
  name: app
  workspaces_dir: ~/workspaces/app
services:
  web:
    path: .
    port: 3000
    start: bun run dev
`;

/** A repo as he keeps them: devhq.yaml, AGENTS.md with CLAUDE.md a link to it, and a template of its own. */
function repo(): string {
  const dir = tmpDir();
  writeFileSync(join(dir, "devhq.yaml"), YAML);
  writeFileSync(join(dir, "AGENTS.md"), "# app\nRun the tests.\n");
  symlinkSync("AGENTS.md", join(dir, "CLAUDE.md"));
  mkdirSync(join(dir, ".devhq", "templates", "default", ".claude"), { recursive: true });
  writeFileSync(join(dir, ".devhq", "templates", "default", "NOTES.md"), "{{branch}}\n");
  writeFileSync(join(dir, ".devhq", "templates", "default", ".claude", "README.md"), "hi\n");
  return dir;
}

const refusal = (f: () => unknown): DevhqError => {
  try {
    f();
  } catch (err) {
    if (err instanceof DevhqError) return err;
    throw err;
  }
  throw new Error("expected a refusal");
};

afterEach(() => {
  cleanupTmpDirs();
});

describe("what a project offers", () => {
  test("devhq.yaml, CLAUDE.md once (saying it writes AGENTS.md, its link's target), and its own templates' files", () => {
    const dir = repo();
    expect(projectFence(dir).files).toEqual([
      { rel: "devhq.yaml", kind: "config", writes: null, refused: null },
      { rel: "CLAUDE.md", kind: "instructions", writes: "AGENTS.md", refused: null },
      { rel: ".devhq/templates/default/.claude/README.md", kind: "template", writes: null, refused: null },
      { rel: ".devhq/templates/default/NOTES.md", kind: "template", writes: null, refused: null },
    ]);
  });

  test("CLAUDE.md and AGENTS.md as two files are both offered; a missing one, or a missing devhq.yaml, isn't", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, "CLAUDE.md"), "c\n");
    writeFileSync(join(dir, "AGENTS.md"), "a\n");
    expect(projectFence(dir).files.map((f) => f.rel)).toEqual(["CLAUDE.md", "AGENTS.md"]);
    const bare = tmpDir();
    writeFileSync(join(bare, "AGENTS.md"), "a\n");
    expect(projectFence(bare).files.map((f) => f.rel)).toEqual(["AGENTS.md"]);
  });

  test("a link out of the repo, or to nothing, is offered refused, saying why; a templates folder that is a link is said, and not walked", () => {
    const dir = tmpDir();
    const outside = tmpDir();
    writeFileSync(join(outside, "AGENTS.md"), "elsewhere\n");
    symlinkSync(join(outside, "AGENTS.md"), join(dir, "CLAUDE.md"));
    symlinkSync("gone.md", join(dir, "AGENTS.md"));
    mkdirSync(join(outside, "default"));
    writeFileSync(join(outside, "default", "x.md"), "x\n");
    mkdirSync(join(dir, ".devhq"));
    symlinkSync(outside, join(dir, ".devhq", "templates"));
    const files = projectFence(dir).files;
    expect(files.map((f) => [f.rel, f.writes])).toEqual([["CLAUDE.md", null], ["AGENTS.md", null], [".devhq/templates", null]]);
    expect(files[0]!.refused).toBe(`CLAUDE.md leads out of ${dir}, to ${join(outside, "AGENTS.md")}: devhq writes only inside it.`);
    expect(files[1]!.refused).toBe("AGENTS.md is a link to gone.md, which isn't there.");
    expect(files[2]!.refused).toBe(".devhq/templates is a link, so devhq doesn't edit what's in it.");
    expect(refusal(() => openFile(projectFence(dir), "CLAUDE.md")).code).toBe("FILE_REFUSED");
  });

  test("CLAUDE.md linking to AGENTS.md is followed to it; one linking anywhere else in the repo is refused", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, "AGENTS.md"), "top\n");
    symlinkSync("AGENTS.md", join(dir, "CLAUDE.md"));
    expect(projectFence(dir).files).toEqual([{ rel: "CLAUDE.md", kind: "instructions", writes: "AGENTS.md", refused: null }]);
    const deep = tmpDir();
    mkdirSync(join(deep, "docs"));
    writeFileSync(join(deep, "docs", "AGENTS.md"), "deep\n");
    symlinkSync("docs/AGENTS.md", join(deep, "AGENTS.md"));
    symlinkSync("AGENTS.md", join(deep, "CLAUDE.md"));
    expect(projectFence(deep).files).toEqual([
      { rel: "CLAUDE.md", kind: "instructions", writes: null, refused: "CLAUDE.md leads to docs/AGENTS.md: devhq edits it here only as CLAUDE.md or AGENTS.md at the repo's top." },
      { rel: "AGENTS.md", kind: "instructions", writes: null, refused: "AGENTS.md leads to docs/AGENTS.md: devhq edits it here only as CLAUDE.md or AGENTS.md at the repo's top." },
    ]);
  });
});

describe("no name leads past the files it may be (the S4-J review's 2)", () => {
  /** A repo with a .git folder, a tracked file and links in its templates to each, to devhq.yaml, and to the repo itself. */
  function laced(): string {
    const dir = repo();
    mkdirSync(join(dir, ".git", "hooks"), { recursive: true });
    writeFileSync(join(dir, ".git", "config"), "[core]\n");
    writeFileSync(join(dir, ".git", "hooks", "post-checkout"), "#!/bin/sh\n");
    writeFileSync(join(dir, ".env"), "SECRET=1\n");
    const t = join(dir, ".devhq", "templates");
    symlinkSync("../../.git/config", join(t, "git-config"));
    symlinkSync("../../.git/hooks/post-checkout", join(t, "hook"));
    symlinkSync("../../.env", join(t, "env"));
    symlinkSync("../../devhq.yaml", join(t, "cfg"));
    symlinkSync("../../AGENTS.md", join(t, "agents"));
    symlinkSync("../..", join(t, "root"));
    symlinkSync("../../.git", join(t, "git"));
    symlinkSync("default/NOTES.md", join(t, "notes"));
    return dir;
  }

  test("a link in .devhq/templates/ to .git/, a tracked file, devhq.yaml or the repo itself is refused; one to another template is followed", () => {
    const dir = laced();
    const files = projectFence(dir).files.filter((f) => f.kind === "template");
    const said = Object.fromEntries(files.map((f) => [f.rel, f.refused ?? `writes ${f.writes ?? f.rel}`]));
    const only = "devhq edits it here only as a file in .devhq/templates/.";
    expect(said).toEqual({
      ".devhq/templates/agents": `.devhq/templates/agents leads to AGENTS.md: ${only}`,
      ".devhq/templates/cfg": `.devhq/templates/cfg leads to devhq.yaml: ${only}`,
      ".devhq/templates/default/.claude/README.md": "writes .devhq/templates/default/.claude/README.md",
      ".devhq/templates/default/NOTES.md": "writes .devhq/templates/default/NOTES.md",
      ".devhq/templates/env": `.devhq/templates/env leads to .env: ${only}`,
      ".devhq/templates/git": `.devhq/templates/git leads to .git: ${only}`,
      ".devhq/templates/git-config": `.devhq/templates/git-config leads to .git/config: ${only}`,
      ".devhq/templates/hook": `.devhq/templates/hook leads to .git/hooks/post-checkout: ${only}`,
      ".devhq/templates/notes": "writes .devhq/templates/default/NOTES.md",
      ".devhq/templates/root": `.devhq/templates/root leads to ${dir} itself: ${only}`,
    });
  });

  test("none of them opens or saves, and nothing outside .devhq/templates/ changes; devhq.yaml is never written past its check", () => {
    const dir = laced();
    const fence = projectFence(dir);
    const before = ["devhq.yaml", "AGENTS.md", ".env", ".git/config", ".git/hooks/post-checkout"].map((f) => readFileSync(join(dir, f), "utf8"));
    for (const name of ["git-config", "hook", "env", "cfg", "agents", "root", "git"]) {
      const rel = `.devhq/templates/${name}`;
      expect([rel, refusal(() => openFile(fence, rel)).code]).toEqual([rel, "FILE_REFUSED"]);
      expect([rel, refusal(() => saveFile(fence, rel, { text: "not: [valid\n", was: sha256("") })).code]).toEqual([rel, "FILE_REFUSED"]);
    }
    // Nothing under a linked folder is walked: .git/ through `git` or `root` is never listed.
    expect(fence.files.some((f) => f.rel.includes(".git/") || f.rel.startsWith(".devhq/templates/root/"))).toBe(false);
    expect(["devhq.yaml", "AGENTS.md", ".env", ".git/config", ".git/hooks/post-checkout"].map((f) => readFileSync(join(dir, f), "utf8"))).toEqual(before);
  });

  test("CLAUDE.md or AGENTS.md linking to devhq.yaml, and devhq.yaml linking anywhere, are refused", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, "devhq.yaml"), YAML);
    symlinkSync("devhq.yaml", join(dir, "CLAUDE.md"));
    expect(projectFence(dir).files.find((f) => f.rel === "CLAUDE.md")!.refused).toBe("CLAUDE.md leads to devhq.yaml: devhq edits it here only as CLAUDE.md or AGENTS.md at the repo's top.");
    const aliased = tmpDir();
    mkdirSync(join(aliased, "config"));
    writeFileSync(join(aliased, "config", "devhq.yaml"), YAML);
    symlinkSync("config/devhq.yaml", join(aliased, "devhq.yaml"));
    expect(projectFence(aliased).files[0]).toEqual({ rel: "devhq.yaml", kind: "config", writes: null, refused: "devhq.yaml leads to config/devhq.yaml: devhq edits it here only as devhq.yaml itself." });
  });
});

describe("a swap between the check and the write (the S4-J review's 1 and 6)", () => {
  afterEach(() => setRaceSeam(null));
  /** Run `change` once, at `step` of the next save or open. */
  const at = (step: string, change: () => void) => {
    let done = false;
    setRaceSeam((s) => {
      if (s === step && !done) {
        done = true;
        change();
      }
    });
  };

  test("devhq.yaml made a link out of the repo after its check: refused, and the file outside untouched", () => {
    const dir = repo();
    const outside = tmpDir();
    writeFileSync(join(outside, "authorized_keys"), "KEY\n");
    const fence = projectFence(dir);
    const { was } = openFile(fence, "devhq.yaml");
    for (const step of ["opening", "pinned", "written"]) {
      writeFileSync(join(dir, "devhq.yaml"), YAML);
      at(step, () => {
        rmSync(join(dir, "devhq.yaml"));
        symlinkSync(join(outside, "authorized_keys"), join(dir, "devhq.yaml"));
      });
      const e = refusal(() => saveFile(fence, "devhq.yaml", { text: `${YAML}# mine\n`, was }));
      expect([step, e.code]).toEqual([step, step === "written" ? "FILE_CHANGED" : "FILE_REFUSED"]);
      expect(readFileSync(join(outside, "authorized_keys"), "utf8")).toBe("KEY\n");
      // The link is never replaced by a file either.
      expect(lstatSync(join(dir, "devhq.yaml")).isSymbolicLink()).toBe(true);
      rmSync(join(dir, "devhq.yaml"));
    }
  });

  test("a template's folder made a link out after the check: refused before the folder is held; once held, the write stays in the real folder", () => {
    const outside = tmpDir();
    const rel = ".devhq/templates/default/NOTES.md";
    const swap = (dir: string) => () => {
      renameSync(join(dir, ".devhq/templates/default"), join(dir, ".devhq/templates/default-real"));
      symlinkSync(outside, join(dir, ".devhq/templates/default"));
    };
    const early = repo();
    const fence = projectFence(early);
    const { was } = openFile(fence, rel);
    at("opening", swap(early));
    expect(refusal(() => saveFile(fence, rel, { text: "pwned\n", was })).code).toBe("FILE_REFUSED");
    expect(readdirSync(outside)).toEqual([]);
    const late = repo();
    const held = projectFence(late);
    const opened = openFile(held, rel);
    at("pinned", swap(late));
    expect(saveFile(held, rel, { text: "mine\n", was: opened.was }).changed).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
    expect(readFileSync(join(late, ".devhq/templates/default-real/NOTES.md"), "utf8")).toBe("mine\n");
  });

  test("a read swapped to a file outside after the check reads nothing from it", () => {
    const dir = repo();
    const outside = tmpDir();
    writeFileSync(join(outside, "id_rsa"), "PRIVATE\n");
    const fence = projectFence(dir);
    at("opening", () => {
      rmSync(join(dir, "AGENTS.md"));
      symlinkSync(join(outside, "id_rsa"), join(dir, "AGENTS.md"));
    });
    expect(refusal(() => openFile(fence, "CLAUDE.md")).code).toBe("FILE_REFUSED");
  });

  test("a file deleted, or changed, after it was read is refused, and never made again", () => {
    const dir = repo();
    const fence = projectFence(dir);
    const { was } = openFile(fence, "CLAUDE.md");
    at("written", () => rmSync(join(dir, "AGENTS.md")));
    expect(refusal(() => saveFile(fence, "CLAUDE.md", { text: "mine\n", was })).code).toBe("FILE_CHANGED");
    expect(existsSync(join(dir, "AGENTS.md"))).toBe(false);
    writeFileSync(join(dir, "AGENTS.md"), "# app\nRun the tests.\n");
    at("written", () => writeFileSync(join(dir, "AGENTS.md"), "someone else's\n"));
    expect(refusal(() => saveFile(fence, "CLAUDE.md", { text: "mine\n", was })).code).toBe("FILE_CHANGED");
    expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toBe("someone else's\n");
    // No temp file is left behind either way.
    expect(readdirSync(dir).sort()).toEqual([".devhq", "AGENTS.md", "CLAUDE.md", "devhq.yaml"]);
  });

  test("a 0600 file's new text is never in a file others can read: the temp file is 0600 while written, and the file keeps 0600", () => {
    const dir = repo();
    chmodSync(join(dir, "AGENTS.md"), 0o600);
    const fence = projectFence(dir);
    let temps: number[] = [];
    setRaceSeam((s) => {
      if (s === "written") temps = readdirSync(dir).filter((n) => n.endsWith(".tmp")).map((n) => statSync(join(dir, n)).mode & 0o777);
    });
    saveFile(fence, "CLAUDE.md", { text: "secret\n", was: openFile(fence, "CLAUDE.md").was });
    expect(temps).toEqual([0o600]);
    expect(statSync(join(dir, "AGENTS.md")).mode & 0o777).toBe(0o600);
  });
});

describe("opening a file", () => {
  test("its text and the hash of its bytes; a name it doesn't offer is refused, however it is spelled", () => {
    const dir = repo();
    const fence = projectFence(dir);
    const f = openFile(fence, "CLAUDE.md");
    expect(f).toMatchObject({ rel: "CLAUDE.md", kind: "instructions", writes: "AGENTS.md", link: true, text: "# app\nRun the tests.\n", was: sha256("# app\nRun the tests.\n") });
    expect(f.path).toBe(join(dir, "AGENTS.md"));
    for (const rel of ["README.md", "../etc/passwd", "./CLAUDE.md", join(dir, "devhq.yaml"), ".devhq/templates/default"]) {
      expect([rel, refusal(() => openFile(fence, rel)).code]).toEqual([rel, "FILE_NOT_OFFERED"]);
    }
  });

  test("a file that isn't UTF-8 text is refused, not mangled", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, "CLAUDE.md"), Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]));
    expect(refusal(() => openFile(projectFence(dir), "CLAUDE.md")).message).toBe("CLAUDE.md isn't UTF-8 text, so a page can't edit it.");
  });
});

describe("saving a file", () => {
  test("CLAUDE.md, a link: writes AGENTS.md whole, keeping its mode; the link stays the link it was; no temp file is left", () => {
    const dir = repo();
    chmodSync(join(dir, "AGENTS.md"), 0o640);
    const before = statSync(join(dir, "AGENTS.md")).ino;
    const fence = projectFence(dir);
    const { was } = openFile(fence, "CLAUDE.md");
    expect(saveFile(fence, "CLAUDE.md", { text: "# app\r\nRun every test.\r\n", was })).toEqual({ writes: "AGENTS.md", changed: true, was: sha256("# app\nRun every test.\n") });
    expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toBe("# app\nRun every test.\n");
    expect(lstatSync(join(dir, "CLAUDE.md")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(dir, "CLAUDE.md"))).toBe("AGENTS.md");
    expect(statSync(join(dir, "AGENTS.md")).mode & 0o777).toBe(0o640);
    // Renamed into place, never written over in place.
    expect(statSync(join(dir, "AGENTS.md")).ino).not.toBe(before);
    expect(readdirSync(dir).sort()).toEqual([".devhq", "AGENTS.md", "CLAUDE.md", "devhq.yaml"]);
  });

  test("a file changed since he opened it is refused, and left as the other change made it", () => {
    const dir = repo();
    const fence = projectFence(dir);
    const { was } = openFile(fence, "CLAUDE.md");
    writeFileSync(join(dir, "AGENTS.md"), "someone else's\n");
    const e = refusal(() => saveFile(fence, "CLAUDE.md", { text: "mine\n", was }));
    expect([e.code, e.message]).toEqual(["FILE_CHANGED", "CLAUDE.md changed since you opened it, so your text wasn't saved over it."]);
    expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toBe("someone else's\n");
  });

  test("devhq.yaml is saved only when devhq's own reader takes it; one it can't read is refused with its reason, the file untouched", () => {
    const dir = repo();
    const fence = projectFence(dir);
    const { was } = openFile(fence, "devhq.yaml");
    const cases: [string, string][] = [
      ["project:\n  name: app\n  workspaces_dir: ~/w\n", "devhq.yaml defines no services."],
      ["project: [\n", "It isn't YAML devhq can read:"],
      [YAML.replace("    port: 3000\n", ""), 'Service "web" is missing `port`.'],
    ];
    for (const [text, said] of cases) {
      const e = refusal(() => saveFile(fence, "devhq.yaml", { text, was }));
      expect([e.code, e.message.startsWith("devhq can't read that devhq.yaml, so it wasn't saved."), e.message.includes(said)]).toEqual(["CONFIG_INVALID", true, true]);
      expect(readFileSync(join(dir, "devhq.yaml"), "utf8")).toBe(YAML);
    }
    const added = YAML.replace("    start: bun run dev\n", "    start: bun run dev\n  api:\n    path: api\n    port: 4000\n    start: bun run api\n");
    expect(saveFile(fence, "devhq.yaml", { text: added, was }).changed).toBe(true);
    expect(readFileSync(join(dir, "devhq.yaml"), "utf8")).toBe(added);
  });

  test("what devhq can't run is refused before it is written, as devhq's reader refuses it (the S4-J review's 3 and 4)", () => {
    const dir = repo();
    const fence = projectFence(dir);
    const { was } = openFile(fence, "devhq.yaml");
    const web = (more: string) => YAML.replace("    start: bun run dev\n", `    start: bun run dev\n${more}`);
    const two = (a: string, b: string) => `project:\n  name: app\n  workspaces_dir: ~/w\nservices:\n  a:\n    path: .\n    port: 3000\n    start: x\n${a}  b:\n    path: .\n    port: 3001\n    start: y\n${b}`;
    const cases: [string, string][] = [
      [two("    depends_on: [b]\n", "    depends_on: [a]\n"), "Circular dependency in services: a → b → a."],
      [two("    depends_on: [a]\n", ""), "Circular dependency in services: a → a."],
      [web("    env:\n      PORT: 3000\n"), 'services.web.env.PORT must be text: quote it, as PORT: "3000".'],
      [web("    env:\n      DEBUG: true\n"), 'services.web.env.DEBUG must be text: quote it, as DEBUG: "true".'],
      [web("    env: [a]\n"), "services.web.env must be a mapping of names to values."],
      [YAML.replace("port: 3000", "port: abc"), 'Service "web"\'s `port` must be a whole number from 1 to 65535.'],
      [YAML.replace("port: 3000", "port: -1"), 'Service "web"\'s `port` must be a whole number from 1 to 65535.'],
      [YAML.replace("port: 3000", "port: 99999"), 'Service "web"\'s `port` must be a whole number from 1 to 65535.'],
      [YAML.replace("port: 3000", 'port: "3000"'), 'Service "web"\'s `port` must be a whole number from 1 to 65535.'],
      [YAML.replace("start: bun run dev", "start: 123"), 'Service "web"\'s `start` must be a command, as text.'],
      [YAML.replace("path: .", "path: 123"), 'Service "web"\'s `path` must be a folder, as text.'],
      [web("    depends_on: [toString]\n"), 'Service "web" depends on unknown service "toString".'],
      [two("    depends_on: b\n", ""), "services.a.depends_on must be a list of its services' names."],
      [web("    stop: [kill]\n"), "services.web.stop must be a shell command, as text."],
      ["project:\n  name: app\n  workspaces_dir: ~/w\nservices:\n  web:\n", 'services.web must be a mapping: its path, port, start and the rest.'],
      [YAML.replace("name: app", "name: 123"), "devhq.yaml `project.name` must be text."],
      [`---\n${YAML}---\nextra: 1\n`, "devhq.yaml holds more than one YAML document (a second --- starts another), and devhq reads one."],
    ];
    for (const [text, said] of cases) {
      const e = refusal(() => saveFile(fence, "devhq.yaml", { text, was }));
      expect([said, e.code, e.message.includes(said)]).toEqual([said, "CONFIG_INVALID", true]);
      expect(readFileSync(join(dir, "devhq.yaml"), "utf8")).toBe(YAML);
    }
  });

  test("CRLF from the form becomes the file's own line ending; a file in CRLF keeps it", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, "AGENTS.md"), "a\r\nb\r\n");
    const fence = projectFence(dir);
    saveFile(fence, "AGENTS.md", { text: "a\nb\nc\n", was: openFile(fence, "AGENTS.md").was });
    expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toBe("a\r\nb\r\nc\r\n");
  });

  test("the same text writes nothing", () => {
    const dir = repo();
    const fence = projectFence(dir);
    const before = statSync(join(dir, "AGENTS.md")).ino;
    const { was, text } = openFile(fence, "CLAUDE.md");
    expect(saveFile(fence, "CLAUDE.md", { text, was })).toEqual({ writes: "AGENTS.md", changed: false, was });
    expect(statSync(join(dir, "AGENTS.md")).ino).toBe(before);
  });

  test("a link pointed out of the repo after he opened it is refused at the save, and nothing outside is written", () => {
    const dir = repo();
    const outside = tmpDir();
    writeFileSync(join(outside, "AGENTS.md"), "# app\nRun the tests.\n");
    const fence = projectFence(dir);
    const { was } = openFile(fence, "CLAUDE.md");
    rmSync(join(dir, "CLAUDE.md"));
    symlinkSync(join(outside, "AGENTS.md"), join(dir, "CLAUDE.md"));
    expect(refusal(() => saveFile(fence, "CLAUDE.md", { text: "pwned\n", was })).code).toBe("FILE_REFUSED");
    expect(readFileSync(join(outside, "AGENTS.md"), "utf8")).toBe("# app\nRun the tests.\n");
  });

  test("a template file of its own saves the same way", () => {
    const dir = repo();
    const fence = projectFence(dir);
    const rel = ".devhq/templates/default/NOTES.md";
    saveFile(fence, rel, { text: "{{branch}} notes\n", was: openFile(fence, rel).was });
    expect(readFileSync(join(dir, rel), "utf8")).toBe("{{branch}} notes\n");
  });
});

describe("the agent primer template: his own copy, never devhq's checkout", () => {
  let folder: string;
  const checkout = () => readFileSync(PRIMER_TEMPLATE, "utf8");
  beforeEach(() => {
    folder = join(tmpDir(), "templates", "agents");
    setPrimerOverrideFolder(folder);
  });
  afterEach(() => setPrimerOverrideFolder(null));

  test("without a copy, AGENTS.md opens devhq's own text, saying so; his first save makes the copy, and devhq's own is untouched", () => {
    const before = checkout();
    const fence = primerFence();
    expect(fence).toEqual({ root: folder, files: [{ rel: "AGENTS.md", kind: "primer", writes: null, refused: null }] });
    expect(hasPrimerCopy(fence)).toBe(false);
    const own = openFile(fence, "AGENTS.md");
    expect(own).toMatchObject({ bundled: true, path: join(folder, "AGENTS.md"), writes: "AGENTS.md", text: before, was: `devhq:${sha256(before)}` });
    // The same text makes no copy.
    expect(saveFile(fence, "AGENTS.md", { text: before, was: own.was })).toEqual({ writes: "AGENTS.md", changed: false, was: own.was });
    expect(existsSync(folder)).toBe(false);
    const mine = `${before}\nBe brief.\n`;
    expect(saveFile(fence, "AGENTS.md", { text: mine, was: own.was })).toEqual({ writes: "AGENTS.md", changed: true, was: sha256(mine) });
    expect(readFileSync(join(folder, "AGENTS.md"), "utf8")).toBe(mine);
    expect(statSync(join(folder, "AGENTS.md")).mode & 0o777).toBe(0o644);
    expect(primerTemplate()).toBe(mine);
    expect(checkout()).toBe(before);
    // Now it is his copy that opens, and saves like any file.
    const copy = openFile(primerFence(), "AGENTS.md");
    expect(copy).toMatchObject({ bundled: false, text: mine, was: sha256(mine) });
    saveFile(primerFence(), "AGENTS.md", { text: "# Mine {{name}}\n", was: copy.was });
    expect(readFileSync(join(folder, "AGENTS.md"), "utf8")).toBe("# Mine {{name}}\n");
    expect(checkout()).toBe(before);
  });

  test("a copy made since he opened devhq's own (another tab) is never written over; a save of devhq's own after his copy went is refused too", () => {
    const fence = primerFence();
    const own = openFile(fence, "AGENTS.md");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "AGENTS.md"), "# Other tab\n");
    expect(refusal(() => saveFile(primerFence(), "AGENTS.md", { text: "# Mine\n", was: own.was })).code).toBe("FILE_CHANGED");
    expect(readFileSync(join(folder, "AGENTS.md"), "utf8")).toBe("# Other tab\n");
    const copy = openFile(primerFence(), "AGENTS.md");
    rmSync(join(folder, "AGENTS.md"));
    expect(refusal(() => saveFile(primerFence(), "AGENTS.md", { text: "# Mine\n", was: copy.was })).code).toBe("FILE_CHANGED");
    expect(existsSync(join(folder, "AGENTS.md"))).toBe(false);
    // One made between the check and the link is never replaced either.
    setRaceSeam((s) => s === "written" && writeFileSync(join(folder, "AGENTS.md"), "# Raced\n"));
    try {
      expect(refusal(() => saveFile(primerFence(), "AGENTS.md", { text: "# Mine\n", was: own.was })).code).toBe("FILE_CHANGED");
    } finally {
      setRaceSeam(null);
    }
    expect(readFileSync(join(folder, "AGENTS.md"), "utf8")).toBe("# Raced\n");
    expect(readdirSync(folder)).toEqual(["AGENTS.md"]);
  });

  test("back to devhq's own deletes his copy, only while it holds what he was shown; a copy that is a link out is refused", () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "AGENTS.md"), "# Mine\n");
    expect(refusal(() => dropPrimerCopy(primerFence(), sha256("# Older\n"))).code).toBe("FILE_CHANGED");
    expect(existsSync(join(folder, "AGENTS.md"))).toBe(true);
    expect(dropPrimerCopy(primerFence(), sha256("# Mine\n"))).toBe(true);
    expect(existsSync(join(folder, "AGENTS.md"))).toBe(false);
    expect(primerTemplate()).toBe(checkout());
    expect(dropPrimerCopy(primerFence(), sha256("# Mine\n"))).toBe(false);
    const outside = tmpDir();
    writeFileSync(join(outside, "AGENTS.md"), "# Elsewhere\n");
    symlinkSync(join(outside, "AGENTS.md"), join(folder, "AGENTS.md"));
    expect(primerFence().files[0]!.refused).toBe(`AGENTS.md leads out of ${folder}, to ${join(outside, "AGENTS.md")}: devhq writes only inside it.`);
    expect(refusal(() => dropPrimerCopy(primerFence(), sha256("# Elsewhere\n"))).code).toBe("FILE_REFUSED");
    expect(readFileSync(join(outside, "AGENTS.md"), "utf8")).toBe("# Elsewhere\n");
  });

  test("by default his copy's folder is ~/.devhq/templates/agents/", () => {
    setPrimerOverrideFolder(null);
    expect(primerFence().root).toBe(join(devhqDir(), "templates", "agents"));
  });
});
