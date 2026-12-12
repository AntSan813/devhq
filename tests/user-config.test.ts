import { describe, expect, test, afterEach, spyOn } from "bun:test";
import * as fs from "fs";
import { chmodSync, readdirSync, statSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { readFileSync } from "fs";
import { takeFileLock } from "../src/core/file-lock";
import {
  DEFAULT_BASE_DOMAIN,
  DEFAULT_MIN_FREE_MEMORY_MB,
  DEFAULT_SERVE_HOST,
  EDITABLE_SETTINGS,
  loadUserConfig,
  resetUserConfigPath,
  retiredSettings,
  sanitizeBaseDomain,
  sanitizeOrg,
  sanitizeServeHost,
  saveUserConfig,
  setUserConfigPath,
} from "../src/core/user-config";
import { readArgs, verbNamed } from "../src/core/verbs";

afterEach(() => {
  resetUserConfigPath();
  cleanupTmpDirs();
});

describe("loadUserConfig", () => {
  test("defaults to org=devhq when no config file exists", () => {
    setUserConfigPath(join(tmpDir(), "missing.yaml"));
    expect(loadUserConfig().org).toBe("devhq");
  });

  test("reads org from file", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "org: acme\n");
    setUserConfigPath(path);
    expect(loadUserConfig().org).toBe("acme");
  });

  test("falls back to devhq for empty/whitespace org", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "org: '   '\n");
    setUserConfigPath(path);
    expect(loadUserConfig().org).toBe("devhq");
  });

  test("falls back to devhq for malformed yaml", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "this is: : not: valid yaml: :\nthing");
    setUserConfigPath(path);
    expect(loadUserConfig().org).toBe("devhq");
  });

  test("caches the loaded value", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "org: first\n");
    setUserConfigPath(path);
    expect(loadUserConfig().org).toBe("first");

    // Change the file but don't reset path → cached value wins
    writeFileSync(path, "org: second\n");
    expect(loadUserConfig().org).toBe("first");
  });
});

describe("rules: and schedules:, which an older devhq read (#44)", () => {
  test("a file that still has them is read without error, the keys ignored, and doctor told which it has", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "org: acme\nrules:\n  merged-cleanup:\n    enabled: false\nschedules:\n  docs:\n    every: sunday 08:00\n");
    setUserConfigPath(path);
    expect(loadUserConfig()).toMatchObject({ org: "acme" });
    expect(Object.keys(loadUserConfig())).not.toContain("rules");
    expect(retiredSettings()).toEqual(["rules", "schedules"]);
    writeFileSync(path, "org: acme\n");
    expect(retiredSettings()).toEqual([]);
    setUserConfigPath(join(tmpDir(), "missing.yaml"));
    expect(retiredSettings()).toEqual([]);
  });
});

describe("sanitizeOrg", () => {
  test("lowercases and strips invalid chars", () => {
    expect(sanitizeOrg("Acme_Corp!")).toBe("acmecorp");
  });

  test("preserves dashes and digits", () => {
    expect(sanitizeOrg("foo-123")).toBe("foo-123");
  });

  test("falls back to devhq when fully stripped", () => {
    expect(sanitizeOrg("!@#$")).toBe("devhq");
    expect(sanitizeOrg("")).toBe("devhq");
  });
});

describe("loadUserConfig: base_domain", () => {
  test("defaults to dev.localhost when no config file exists", () => {
    setUserConfigPath(join(tmpDir(), "missing.yaml"));
    expect(loadUserConfig().base_domain).toBe(DEFAULT_BASE_DOMAIN);
  });

  test("reads base_domain from file", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "base_domain: dev.acme.example\n");
    setUserConfigPath(path);
    expect(loadUserConfig().base_domain).toBe("dev.acme.example");
  });

  test("lowercases mixed-case domains", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "base_domain: Dev.Example.COM\n");
    setUserConfigPath(path);
    expect(loadUserConfig().base_domain).toBe("dev.example.com");
  });

  test("falls back to default for empty/whitespace base_domain", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "base_domain: '   '\n");
    setUserConfigPath(path);
    expect(loadUserConfig().base_domain).toBe(DEFAULT_BASE_DOMAIN);
  });

  test("org and base_domain coexist", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "org: acme\nbase_domain: dev.test\n");
    setUserConfigPath(path);
    const cfg = loadUserConfig();
    expect(cfg.org).toBe("acme");
    expect(cfg.base_domain).toBe("dev.test");
  });
});

describe("sanitizeBaseDomain", () => {
  test("lowercases and trims", () => {
    expect(sanitizeBaseDomain("  Dev.Example.com  ")).toBe("dev.example.com");
  });

  test("strips invalid chars", () => {
    expect(sanitizeBaseDomain("dev_example.com!")).toBe("devexample.com");
  });

  test("preserves dots, dashes, digits", () => {
    expect(sanitizeBaseDomain("dev-1.example-2.test")).toBe("dev-1.example-2.test");
  });

  test("falls back to default when fully stripped", () => {
    expect(sanitizeBaseDomain("!@#$")).toBe(DEFAULT_BASE_DOMAIN);
    expect(sanitizeBaseDomain("")).toBe(DEFAULT_BASE_DOMAIN);
  });
});

describe("loadUserConfig: quiet_nudges", () => {
  test("defaults: nudges enabled", () => {
    setUserConfigPath(join(tmpDir(), "missing.yaml"));
    expect(loadUserConfig().quiet_nudges).toBe(false);
  });

  test("reads quiet_nudges from file; v1's devhq_bin, which nothing runs any more, is no setting", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "devhq_bin: bun run /tmp/devhq/src/index.ts\nquiet_nudges: true\n");
    setUserConfigPath(path);
    const c = loadUserConfig();
    expect(c.quiet_nudges).toBe(true);
    expect("devhq_bin" in c).toBe(false);
  });

  test("require_pairing is off unless the file says true", () => {
    const path = join(tmpDir(), "config.yaml");
    setUserConfigPath(path);
    expect(loadUserConfig().require_pairing).toBe(false);
    for (const [line, want] of [["require_pairing: true", true], ["require_pairing: false", false], ["require_pairing: 'yes'", false]] as const) {
      writeFileSync(path, `${line}\n`);
      setUserConfigPath(path);
      expect(loadUserConfig().require_pairing).toBe(want);
    }
  });

  test("non-boolean quiet_nudges treated as false", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "quiet_nudges: 'yes'\n");
    setUserConfigPath(path);
    expect(loadUserConfig().quiet_nudges).toBe(false);
  });
});

describe("saveUserConfig", () => {
  test("writes new file with only non-default fields", () => {
    const path = join(tmpDir(), "config.yaml");
    setUserConfigPath(path);
    saveUserConfig({ org: "acme", quiet_nudges: true });
    const onDisk = readFileSync(path, "utf8");
    expect(onDisk).toContain("org: acme");
    expect(onDisk).toContain("quiet_nudges: true");
    // Defaults shouldn't be emitted to keep the file lean
    expect(onDisk).not.toContain("base_domain:");
  });

  test("merges with existing fields without losing them, v1's devhq_bin line among them", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "org: keep-me\ndevhq_bin: bun run x\n");
    setUserConfigPath(path);
    saveUserConfig({ base_domain: "dev.test" });
    const cfg = loadUserConfig();
    expect(cfg.org).toBe("keep-me");
    expect(cfg.base_domain).toBe("dev.test");
    expect(readFileSync(path, "utf8")).toBe("org: keep-me\ndevhq_bin: bun run x\nbase_domain: dev.test\n");
  });

  test("a field written with its key in quotes is set back to its default, never left as it was; one it can't find is refused, changing nothing", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, '"org": acme\n');
    setUserConfigPath(path);
    expect(saveUserConfig({ org: "devhq" }).org).toBe("devhq");
    expect(readFileSync(path, "utf8")).toBe("");
    writeFileSync(path, '"\\x6Frg": acme\n');
    expect(() => saveUserConfig({ org: "devhq" })).toThrow(expect.objectContaining({ code: "CONFIG_NOT_EDITABLE" }));
    expect(readFileSync(path, "utf8")).toBe('"\\x6Frg": acme\n');
  });

  test("returns the resolved (sanitized) config", () => {
    const path = join(tmpDir(), "config.yaml");
    setUserConfigPath(path);
    const result = saveUserConfig({ org: "Foo Bar!" });
    expect(result.org).toBe("foobar"); // sanitizeOrg ran
  });

  test("a save of other fields keeps require_pairing; turning it off drops the line", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "require_pairing: true\n");
    setUserConfigPath(path);
    expect(saveUserConfig({ org: "acme", quiet_nudges: true }).require_pairing).toBe(true);
    expect(readFileSync(path, "utf8")).toContain("require_pairing: true");
    saveUserConfig({ require_pairing: false });
    expect(readFileSync(path, "utf8")).not.toContain("require_pairing");
    expect(readFileSync(path, "utf8")).toContain("org: acme");
  });

  test("removes a field when set back to default", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "org: acme\nquiet_nudges: true\n");
    setUserConfigPath(path);
    saveUserConfig({ quiet_nudges: false });
    const onDisk = readFileSync(path, "utf8");
    expect(onDisk).toContain("org: acme");
    expect(onDisk).not.toContain("quiet_nudges");
  });
});

describe("saveUserConfig keeps the rest of the file", () => {
  test("keys devhq doesn't read (an older devhq's rules: and schedules: among them) and his comments stay as he wrote them; only the setting's line changes", () => {
    const path = join(tmpDir(), "config.yaml");
    const text = `# my devhq
org: acme  # slugs

rules:
  # switched off until the poller settles
  merged-cleanup:
    enabled: false
schedules:
  docs-check:
    every: sunday 08:00
    do:
      - { verb: agent.start, args: { ticket: devhq-42 } }
`;
    writeFileSync(path, text);
    setUserConfigPath(path);
    saveUserConfig({ org: "acme", quiet_nudges: true });
    // A setting the file lacked goes at its end.
    expect(readFileSync(path, "utf8")).toBe(`${text.replace("org: acme  # slugs", "org: acme  # slugs")}quiet_nudges: true\n`);
    saveUserConfig({ org: "devhq", quiet_nudges: false });
    expect(readFileSync(path, "utf8")).toBe(text.replace("org: acme  # slugs\n", ""));
  });

  test("a file that doesn't parse is refused and kept as it is", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "org: [\n");
    setUserConfigPath(path);
    expect(() => saveUserConfig({ org: "acme" })).toThrow("isn't a mapping of settings devhq can read");
    expect(readFileSync(path, "utf8")).toBe("org: [\n");
  });
});

describe("saveUserConfig: whole or not at all, one at a time (review s2f #2)", () => {
  const enospc = (what: string) => Object.assign(new Error(`ENOSPC: no space left on device, ${what}`), { code: "ENOSPC" });
  const BEFORE = "org: acme\nrequire_pairing: true\nmin_free_memory_mb: 2048\n";

  /** A config.yaml he wrote, readable by him alone. */
  function written(): string {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, BEFORE);
    chmodSync(path, 0o600);
    setUserConfigPath(path);
    return path;
  }

  /** The disk filling partway through a save: at its write, at the flush after it, or at the rename into place. */
  const faults: Record<string, (path: string) => { mockRestore(): void }> = {
    write: (path) => {
      const write = fs.writeFileSync as (...a: unknown[]) => void;
      return spyOn(fs, "writeFileSync").mockImplementation(((target: unknown, ...rest: unknown[]) => {
        // The file itself, or a file written through its descriptor: what a write of config.yaml writes to.
        if (target !== path && typeof target !== "number") return write(target, ...rest);
        write(target, "");
        throw enospc(`write '${String(target)}'`);
      }) as typeof fs.writeFileSync);
    },
    flush: () =>
      spyOn(fs, "fsyncSync").mockImplementation(() => {
        throw enospc("fsync");
      }),
    rename: () =>
      spyOn(fs, "renameSync").mockImplementation(() => {
        throw enospc("rename");
      }),
  };

  for (const [at, fault] of Object.entries(faults)) {
    test(`a full disk at its ${at} leaves config.yaml as it was, require_pairing and its mode with it, and no file of its own behind`, () => {
      const path = written();
      const spy = fault(path);
      try {
        expect(() => saveUserConfig({ org: "someone-else", min_free_memory_mb: 4096 })).toThrow("ENOSPC");
      } finally {
        spy.mockRestore();
      }
      expect(readFileSync(path, "utf8")).toBe(BEFORE);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readdirSync(dirname(path)).filter((n) => n !== "locks")).toEqual(["config.yaml"]);
      setUserConfigPath(path);
      expect(loadUserConfig()).toMatchObject({ org: "acme", require_pairing: true, min_free_memory_mb: 2048 });
    });
  }

  test("a save keeps the file's mode, and every key it doesn't know, as written", () => {
    const path = written();
    writeFileSync(path, `${BEFORE}notes:\n  - name: mine\n    kept: true\n`);
    saveUserConfig({ min_free_memory_mb: 4096 });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).toBe("org: acme\nrequire_pairing: true\nmin_free_memory_mb: 4096\nnotes:\n  - name: mine\n    kept: true\n");
  });

  test("a file it can't read as settings is refused, never written over with defaults", () => {
    const path = written();
    writeFileSync(path, "org: acme\nnotes: [unclosed\n");
    expect(() => saveUserConfig({ min_free_memory_mb: 4096 })).toThrow(`${path} isn't a mapping of settings devhq can read`);
    expect(readFileSync(path, "utf8")).toBe("org: acme\nnotes: [unclosed\n");
  });

  test("the check it is given sees the file as it is under the lock, and one that throws changes nothing", () => {
    const path = written();
    // Changed by another devhq since this process last read it.
    loadUserConfig();
    writeFileSync(path, "min_free_memory_mb: 512\n");
    const seen: number[] = [];
    expect(() =>
      saveUserConfig({ org: "someone-else" }, (current) => {
        seen.push(current.min_free_memory_mb);
        throw new Error("refused");
      }),
    ).toThrow("refused");
    expect(seen).toEqual([512]);
    expect(readFileSync(path, "utf8")).toBe("min_free_memory_mb: 512\n");
  });

  test("one that waits longer than a moment for another save is refused, saying who holds it, and writes nothing", () => {
    const path = written();
    const held = takeFileLock(join(dirname(path), "locks", "config.yaml.lock"), { what: "devhq config set --org x" });
    if (!("held" in held)) throw new Error("the lock should be free");
    try {
      expect(() => saveUserConfig({ org: "someone-else" })).toThrow(`Another devhq is changing ${path} (\`devhq config set --org x\`, pid ${process.pid})`);
    } finally {
      held.held.release();
    }
    expect(readFileSync(path, "utf8")).toBe(BEFORE);
    expect(saveUserConfig({ org: "someone-else" }).org).toBe("someone-else");
  }, 30_000);

  test("devhq config set run several at once: each reads the file afresh in its turn, so every change is kept", async () => {
    const home = tmpDir();
    const entry = resolve(import.meta.dir, "..", "src", "index.ts");
    const sets = [["--org", "acme"], ["--base_domain", "dev.test"], ["--quiet_nudges"], ["--min_free_memory_mb", "2048"]];
    const runs = sets.map((flags) =>
      Bun.spawn([process.execPath, "run", entry, "config", "set", ...flags, "--json"], { env: { ...process.env, HOME: home, DEVHQ_HOME: home }, stdout: "pipe", stderr: "pipe" }),
    );
    expect(await Promise.all(runs.map((p) => p.exited))).toEqual(sets.map(() => 0));
    setUserConfigPath(join(home, ".devhq", "config.yaml"));
    expect(loadUserConfig()).toMatchObject({ org: "acme", base_domain: "dev.test", quiet_nudges: true, min_free_memory_mb: 2048 });
  }, 60_000);
});

describe("min_free_memory_mb: the memory gate's threshold", () => {
  test("1024 by default; a whole number of MB from the file, 0 turning it off; anything else is the default", () => {
    setUserConfigPath(join(tmpDir(), "missing.yaml"));
    expect(loadUserConfig().min_free_memory_mb).toBe(DEFAULT_MIN_FREE_MEMORY_MB);
    expect(DEFAULT_MIN_FREE_MEMORY_MB).toBe(1024);
    for (const [text, read] of [["2048", 2048], ["0", 0], ["-5", 1024], ["'lots'", 1024], ["1.5", 1024]] as const) {
      const path = join(tmpDir(), "config.yaml");
      writeFileSync(path, `min_free_memory_mb: ${text}\n`);
      setUserConfigPath(path);
      expect(loadUserConfig().min_free_memory_mb).toBe(read);
    }
  });

  test("a save of another setting keeps it; set back to the default, it leaves the file", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "min_free_memory_mb: 4096\n");
    setUserConfigPath(path);
    saveUserConfig({ org: "acme" });
    expect(readFileSync(path, "utf8")).toContain("min_free_memory_mb: 4096");
    saveUserConfig({ min_free_memory_mb: DEFAULT_MIN_FREE_MEMORY_MB });
    expect(readFileSync(path, "utf8")).not.toContain("min_free_memory_mb");
  });
});

describe("fuel_warn_pct and fuel_refuse_pct, retired with the fuel check devhq start made (acme-169)", () => {
  test("a file that still has them reads as before, the keys ignored and doctor told; a save of another setting leaves their lines as written", () => {
    const path = join(tmpDir(), "config.yaml");
    const before = "org: acme\nfuel_warn_pct: 60\nfuel_refuse_pct: 90\nmin_free_memory_mb: 2048\n";
    writeFileSync(path, before);
    setUserConfigPath(path);
    expect(loadUserConfig()).toMatchObject({ org: "acme", min_free_memory_mb: 2048 });
    expect(Object.keys(loadUserConfig()).filter((k) => k.startsWith("fuel_"))).toEqual([]);
    expect(retiredSettings()).toEqual(["fuel_warn_pct", "fuel_refuse_pct"]);
    saveUserConfig({ org: "acme" });
    expect(readFileSync(path, "utf8")).toBe(before.replace("org: acme", "org: acme"));
    // Unusable values, as an old devhq would have refused, break nothing either.
    writeFileSync(path, "org: acme\nfuel_warn_pct: lots\nfuel_refuse_pct: [1, 2]\n");
    setUserConfigPath(path);
    expect(loadUserConfig().org).toBe("acme");
  });

  test("nothing changes them any more: config.set refuses each by name, and neither is a setting the pages edit", () => {
    expect(EDITABLE_SETTINGS).toEqual(["org", "base_domain", "quiet_nudges", "min_free_memory_mb"]);
    const verb = verbNamed("config.set");
    for (const key of ["fuel_warn_pct", "fuel_refuse_pct"]) {
      expect(() => readArgs(verb, { [key]: 70 }, () => "")).toThrow(`config.set takes no argument "${key}".`);
    }
  });
});

describe("serve_host: default bind address for devhq serve / ui", () => {
  test("defaults to 127.0.0.1, accepts valid bind addresses, falls back on invalid values, and is file-only", () => {
    setUserConfigPath(join(tmpDir(), "missing.yaml"));
    expect(loadUserConfig().serve_host).toBe(DEFAULT_SERVE_HOST);
    expect(DEFAULT_SERVE_HOST).toBe("127.0.0.1");
    expect((EDITABLE_SETTINGS as readonly string[]).includes("serve_host")).toBe(false);

    for (const [raw, want] of [
      ["0.0.0.0", "0.0.0.0"],
      ["192.168.0.10", "192.168.0.10"],
      ["localhost", "localhost"],
      ["::1", "::1"],
      ["::", "::"],
      ["fd00::1", "fd00::1"],
      ["example.com", "127.0.0.1"],
      ["999.1.1.1", "127.0.0.1"],
      ["   ", "127.0.0.1"],
    ] as const) {
      expect(sanitizeServeHost(raw)).toBe(want);
      const path = join(tmpDir(), "config.yaml");
      writeFileSync(path, `serve_host: "${raw}"\n`);
      setUserConfigPath(path);
      expect(loadUserConfig().serve_host).toBe(want);
    }
  });

  test("saving another setting preserves serve_host in config.yaml", () => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, "serve_host: 0.0.0.0\n");
    setUserConfigPath(path);
    saveUserConfig({ org: "acme" });
    expect(readFileSync(path, "utf8")).toContain("serve_host: 0.0.0.0");
    expect(loadUserConfig().serve_host).toBe("0.0.0.0");
  });
});

describe("preview_domains: domains another tool serves workspaces under (file-only)", () => {
  const load = (yamlText: string) => {
    const path = join(tmpDir(), "config.yaml");
    writeFileSync(path, yamlText);
    setUserConfigPath(path);
    return loadUserConfig();
  };

  test("defaults to none, with no file and with a file that doesn't set it", () => {
    setUserConfigPath(join(tmpDir(), "missing.yaml"));
    expect(loadUserConfig().preview_domains).toEqual([]);
    expect(load("org: acme\n").preview_domains).toEqual([]);
  });

  test("normalizes each entry: trimmed, lowercase, without a leading *. or . or a trailing dot; first spelling wins", () => {
    expect(load('preview_domains:\n  - "*.Dev.Example.COM"\n  - " box.dev.example.com "\n  - .dev.example.com\n  - dev.example.com.\n  - preview.example.org\n').preview_domains).toEqual([
      "dev.example.com",
      "box.dev.example.com",
      "preview.example.org",
    ]);
  });

  test("drops what isn't a domain of two or more labels, and never stops the rest of the file from reading", () => {
    const cfg = load(
      [
        "org: acme",
        "preview_domains:",
        "  - com", // a bare TLD
        "  - '*.com'",
        "  - '*'",
        "  - 'dev.*.example.com'", // a wildcard left inside
        "  - 'dev.example.com:8443'", // a port
        "  - 'dev.example.com/path'",
        "  - 'dev example.com'",
        "  - '-dev.example.com'", // a label starting with a dash
        "  - 'dev-.example.com'",
        "  - 'dev..example.com'", // an empty label
        "  - '10.0.0.5'", // an IP literal
        "  - ''",
        "  - 42",
        "  - [nested]",
        "  - box.dev.example.com",
        "",
      ].join("\n"),
    );
    expect(cfg.org).toBe("acme");
    expect(cfg.preview_domains).toEqual(["box.dev.example.com"]);
  });

  test("a value that isn't a list is none", () => {
    expect(load("preview_domains: dev.example.com\n").preview_domains).toEqual([]);
    expect(load("preview_domains: {a: b}\n").preview_domains).toEqual([]);
    expect(load("preview_domains:\n").preview_domains).toEqual([]);
  });

  test("is file-only: not a setting devhq's pages or config.set change, and saving another setting keeps it as written", () => {
    expect((EDITABLE_SETTINGS as readonly string[]).includes("preview_domains")).toBe(false);
    expect(() => readArgs(verbNamed("config.set"), { preview_domains: ["dev.example.com"] }, () => "")).toThrow('config.set takes no argument "preview_domains".');
    const path = join(tmpDir(), "config.yaml");
    const before = "# mine\npreview_domains:\n  - '*.dev.example.com'\norg: acme\n";
    writeFileSync(path, before);
    setUserConfigPath(path);
    saveUserConfig({ org: "acme" });
    expect(readFileSync(path, "utf8")).toBe(before.replace("org: acme", "org: acme"));
    expect(loadUserConfig().preview_domains).toEqual(["dev.example.com"]);
  });

  test("each read is its own list: changing one config's never changes the defaults", () => {
    setUserConfigPath(join(tmpDir(), "missing.yaml"));
    loadUserConfig().preview_domains.push("dev.example.com");
    setUserConfigPath(join(tmpDir(), "missing-too.yaml"));
    expect(loadUserConfig().preview_domains).toEqual([]);
  });
});
