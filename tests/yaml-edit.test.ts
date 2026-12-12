import { describe, expect, test } from "bun:test";
import yaml from "js-yaml";
import { setYamlValue, YamlEditError } from "../src/core/yaml-edit";

// ── setYamlValue: one value, the rest of the file as it was ─────────────────

const CONFIG = `# mine
org: acme   # slug prefix
quiet_nudges: true

notes:
  # mine too
  kept:
    as: written
`;

describe("setYamlValue", () => {
  test("changes one line, keeping its comment and every other line", () => {
    const out = setYamlValue(CONFIG, "org", "acme");
    expect(out).toBe(CONFIG.replace("org: acme   # slug prefix", "org: acme   # slug prefix"));
  });

  test("removes a line; a value already so changes nothing", () => {
    expect(setYamlValue(CONFIG, "quiet_nudges", undefined)).toBe(CONFIG.replace("quiet_nudges: true\n", ""));
    expect(setYamlValue(CONFIG, "org", "acme")).toBe(CONFIG);
    expect(setYamlValue(CONFIG, "base_domain", undefined)).toBe(CONFIG);
  });

  test("adds a key it hasn't after the file's last line that says something", () => {
    expect(setYamlValue(CONFIG, "base_domain", "dev.test")).toBe(`${CONFIG}base_domain: dev.test\n`);
    expect(setYamlValue("org: x\n\n# the end\n", "previews", true)).toBe("org: x\npreviews: true\n\n# the end\n");
    expect(setYamlValue("", "org", "x")).toBe("org: x\n");
  });

  test("a key written in quotes is found, to change or remove, as the same key written plain", () => {
    expect(setYamlValue('"org": acme  # who\nother: 1\n', "org", undefined)).toBe("other: 1\n");
    // As it was written: only the value changes.
    expect(setYamlValue("'org': acme  # who\n", "org", "acme")).toBe("'org': acme  # who\n");
    expect(setYamlValue("'it''s': false\n", "it's", true)).toBe("'it''s': true\n");
  });

  test("a key it can't find as written is refused, never left as it was as if set", () => {
    // Escaped inside its quotes: the same key to YAML, a spelling this edit doesn't read.
    expect(() => setYamlValue('"\\x6Frg": acme\n', "org", undefined)).toThrow(new YamlEditError("org couldn't be set in place: edit the file by hand."));
    expect(() => setYamlValue('"\\x6Frg": acme\n', "org", "other")).toThrow(YamlEditError);
  });

  test("an empty value's comment stays when it is given one", () => {
    expect(setYamlValue("quiet_nudges:   # why it's off\norg: x\n", "quiet_nudges", true)).toBe("quiet_nudges: true   # why it's off\norg: x\n");
    expect(setYamlValue("quiet_nudges: # why\n", "quiet_nudges", false)).toBe("quiet_nudges: false # why\n");
  });

  test("quotes a string that needs it", () => {
    const out = setYamlValue('start: "bun run x"  # how\n', "start", "bun run /y: z");
    expect(out).toBe("start: 'bun run /y: z'  # how\n");
    expect(yaml.load(out)).toEqual({ start: "bun run /y: z" });
    expect(yaml.load(setYamlValue("", "org", "true"))).toEqual({ org: "true" });
  });

  test("refuses, changing nothing, what isn't a one-line value, and a file that doesn't parse or isn't a mapping", () => {
    const refused = (text: string, key: string, value: string | boolean | undefined) => {
      try {
        setYamlValue(text, key, value);
        return null;
      } catch (err) {
        expect(err).toBeInstanceOf(YamlEditError);
        return (err as Error).message;
      }
    };
    expect(refused("org: >\n  foo\n", "org", "x")).toBe("org isn't a value on one line.");
    expect(refused(CONFIG, "notes", "x")).toBe("notes isn't a value on one line.");
    expect(refused("org: [\n", "org", "x")).toStartWith("It doesn't parse:");
    expect(refused("- a\n", "org", "x")).toBe("It isn't a mapping of keys to values.");
    expect(refused("", "org", "two\nlines")).toStartWith("A value on more than one line");
  });
});

// ── setYamlValue at a path: a key inside block mappings ─────────────────────

const PROJECT = `# devhq.yaml
project:
  # what devhq calls it
  name: app   # keep me
  base_branch: main

services:
  api:
    name: api
    port: 3000
`;

describe("setYamlValue at a path", () => {
  test("changes the nested key's line alone, its comment and every other line kept, a same-named key elsewhere untouched", () => {
    expect(setYamlValue(PROJECT, ["project", "name"], "shop")).toBe(PROJECT.replace("  name: app   # keep me", "  name: shop   # keep me"));
    expect(setYamlValue(PROJECT, ["services", "api", "port"], 3001)).toBe(PROJECT.replace("port: 3000", "port: 3001"));
    expect(setYamlValue(PROJECT, ["project", "name"], "app")).toBe(PROJECT);
  });

  test("adds a key its mapping hasn't after the mapping's last line that says something, and removes one", () => {
    expect(setYamlValue(PROJECT, ["project", "max_workspaces"], 5)).toBe(PROJECT.replace("  base_branch: main\n", "  base_branch: main\n  max_workspaces: 5\n"));
    expect(setYamlValue(PROJECT, ["project", "base_branch"], undefined)).toBe(PROJECT.replace("  base_branch: main\n", ""));
    expect(setYamlValue(PROJECT, ["nothing", "here"], undefined)).toBe(PROJECT);
  });

  test("refuses a mapping on the way it hasn't, one written on one line, and a value on the way that isn't a mapping", () => {
    expect(() => setYamlValue(PROJECT, ["voyage", "name"], "x")).toThrow(new YamlEditError("voyage.name couldn't be set in place: edit the file by hand."));
    expect(() => setYamlValue("project: { name: app }\n", ["project", "name"], "x")).toThrow(new YamlEditError("project.name couldn't be set in place: edit the file by hand."));
    expect(() => setYamlValue(PROJECT, ["project", "name", "first"], "x")).toThrow(new YamlEditError("name isn't a mapping of keys to values."));
  });
});
