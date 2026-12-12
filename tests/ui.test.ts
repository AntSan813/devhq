import { describe, expect, test } from "bun:test";
import { captureOutput } from "./helpers";
import {
  stripAnsi,
  bold,
  dim,
  green,
  red,
  yellow,
  cyan,
  log,
  error,
  warn,
  success,
  info,
  step,
  table,
  divider,
  keyValue,
  nextSteps,
  header,
  wrap,
  whatsNext,
  timeSince,
  renderDevhqError,
  DevhqError,
} from "../src/ui";

// ── stripAnsi ───────────────────────────────────────────────────────────────

describe("stripAnsi", () => {
  test("strips bold codes", () => {
    expect(stripAnsi("\x1b[1mhello\x1b[0m")).toBe("hello");
  });

  test("strips color codes", () => {
    expect(stripAnsi("\x1b[32mgreen\x1b[0m")).toBe("green");
    expect(stripAnsi("\x1b[31mred\x1b[0m")).toBe("red");
  });

  test("strips dim codes", () => {
    expect(stripAnsi("\x1b[2mdim\x1b[0m")).toBe("dim");
  });

  test("strips mixed codes", () => {
    expect(stripAnsi("\x1b[1mbold\x1b[0m and \x1b[32mgreen\x1b[0m")).toBe(
      "bold and green",
    );
  });

  test("returns plain text unchanged", () => {
    expect(stripAnsi("no codes here")).toBe("no codes here");
  });

  test("handles empty string", () => {
    expect(stripAnsi("")).toBe("");
  });

  test("handles nested/sequential codes", () => {
    expect(stripAnsi("\x1b[1m\x1b[32mbold green\x1b[0m")).toBe("bold green");
  });

  test("handles multi-digit codes", () => {
    expect(stripAnsi("\x1b[38;5;196mred\x1b[0m")).toBe("red");
  });
});

// ── Color functions ─────────────────────────────────────────────────────────

describe("color functions", () => {
  // When running in test (TTY may or may not be true), just verify the
  // visible text is preserved after stripping
  test("bold preserves visible text", () => {
    expect(stripAnsi(bold("text"))).toBe("text");
  });

  test("dim preserves visible text", () => {
    expect(stripAnsi(dim("text"))).toBe("text");
  });

  test("green preserves visible text", () => {
    expect(stripAnsi(green("text"))).toBe("text");
  });

  test("red preserves visible text", () => {
    expect(stripAnsi(red("text"))).toBe("text");
  });

  test("yellow preserves visible text", () => {
    expect(stripAnsi(yellow("text"))).toBe("text");
  });

  test("cyan preserves visible text", () => {
    expect(stripAnsi(cyan("text"))).toBe("text");
  });
});

// ── Output functions ────────────────────────────────────────────────────────

describe("log", () => {
  test("prints to stdout", () => {
    const out = captureOutput(() => log("hello world"));
    expect(out).toContain("hello world");
  });

  test("accepts multiple arguments", () => {
    const out = captureOutput(() => log("a", "b", "c"));
    expect(out).toContain("a b c");
  });
});

describe("error", () => {
  test("prefixes with cross icon", () => {
    const out = captureOutput(() => error("bad thing"));
    const plain = stripAnsi(out);
    expect(plain).toContain("\u2717"); // ✗
    expect(plain).toContain("bad thing");
  });
});

describe("warn", () => {
  test("prefixes with warn icon", () => {
    const out = captureOutput(() => warn("careful"));
    const plain = stripAnsi(out);
    expect(plain).toContain("!");
    expect(plain).toContain("careful");
  });
});

describe("success", () => {
  test("prefixes with check icon", () => {
    const out = captureOutput(() => success("done"));
    const plain = stripAnsi(out);
    expect(plain).toContain("\u2713"); // ✓
    expect(plain).toContain("done");
  });
});

describe("info", () => {
  test("prefixes with arrow icon", () => {
    const out = captureOutput(() => info("note"));
    const plain = stripAnsi(out);
    expect(plain).toContain("\u2192"); // →
    expect(plain).toContain("note");
  });
});

// ── step ────────────────────────────────────────────────────────────────────

describe("step", () => {
  test("done() replaces spinner with check", () => {
    const out = captureOutput(() => {
      const s = step("Installing");
      s.done();
    });
    const plain = stripAnsi(out);
    expect(plain).toContain("\u2713"); // ✓
    expect(plain).toContain("Installing");
  });

  test("done() includes result text", () => {
    const out = captureOutput(() => {
      const s = step("Fetching");
      s.done("3 files");
    });
    const plain = stripAnsi(out);
    expect(plain).toContain("Fetching");
    expect(plain).toContain("3 files");
  });

  test("fail() replaces spinner with cross", () => {
    const out = captureOutput(() => {
      const s = step("Building");
      s.fail("compile error");
    });
    const plain = stripAnsi(out);
    expect(plain).toContain("\u2717"); // ✗
    expect(plain).toContain("Building");
    expect(plain).toContain("compile error");
  });
});

// ── table ───────────────────────────────────────────────────────────────────

describe("table", () => {
  test("renders rows without headers", () => {
    const out = captureOutput(() => {
      table([
        ["Alice", "30"],
        ["Bob", "25"],
      ]);
    });
    expect(out).toContain("Alice");
    expect(out).toContain("Bob");
  });

  test("renders with headers and separator", () => {
    const out = captureOutput(() => {
      table(
        [
          ["Alice", "30"],
          ["Bob", "25"],
        ],
        ["Name", "Age"],
      );
    });
    const plain = stripAnsi(out);
    expect(plain).toContain("Name");
    expect(plain).toContain("Age");
    expect(plain).toContain("\u2500"); // ─ separator
  });

  test("aligns columns with ANSI-styled content", () => {
    const out = captureOutput(() => {
      table(
        [
          [green("running"), bold("api"), "3000"],
          [red("stopped"), bold("worker"), "3001"],
        ],
        ["Status", "Service", "Port"],
      );
    });
    const lines = out.trim().split("\n");
    // Header, separator, two rows = 4 lines
    expect(lines.length).toBe(4);

    // Check column alignment: "Port" column should start at the same position
    // on all rows (header + data rows)
    const headerPortPos = stripAnsi(lines[0]).indexOf("Port");
    const row1PortPos = stripAnsi(lines[2]).indexOf("3000");
    const row2PortPos = stripAnsi(lines[3]).indexOf("3001");
    expect(row1PortPos).toBe(headerPortPos);
    expect(row2PortPos).toBe(headerPortPos);
  });

  test("pads short cells to match longest", () => {
    const out = captureOutput(() => {
      table([
        ["a", "short"],
        ["longer-name", "x"],
      ]);
    });
    const lines = out.trim().split("\n");
    // Second column should start at the same position
    const pos0 = stripAnsi(lines[0]).indexOf("short");
    const pos1 = stripAnsi(lines[1]).indexOf("x");
    expect(pos0).toBe(pos1);
  });
});

// ── divider ─────────────────────────────────────────────────────────────────

describe("divider", () => {
  test("renders horizontal line", () => {
    const out = captureOutput(() => divider());
    const plain = stripAnsi(out);
    expect(plain).toContain("\u2500".repeat(10)); // at least some ─ chars
  });

  test("respects custom width", () => {
    const out = captureOutput(() => divider(20));
    const plain = stripAnsi(out);
    expect(plain).toContain("\u2500".repeat(20));
  });
});

// ── keyValue ────────────────────────────────────────────────────────────────

describe("keyValue", () => {
  test("renders aligned pairs", () => {
    const out = captureOutput(() => {
      keyValue([
        ["Branch", "feature/auth"],
        ["Path", "/tmp/workspace"],
      ]);
    });
    const plain = stripAnsi(out);
    expect(plain).toContain("Branch");
    expect(plain).toContain("feature/auth");
    expect(plain).toContain("Path");
    expect(plain).toContain("/tmp/workspace");
  });

  test("aligns keys by longest", () => {
    const out = captureOutput(() => {
      keyValue([
        ["A", "val1"],
        ["Longer Key", "val2"],
      ]);
    });
    const lines = stripAnsi(out).split("\n").filter((l) => l.length > 0);
    // val1 and val2 should start at the same column
    const pos1 = lines[0].indexOf("val1");
    const pos2 = lines[1].indexOf("val2");
    expect(pos1).toBe(pos2);
  });
});

// ── nextSteps ───────────────────────────────────────────────────────────────

describe("nextSteps", () => {
  test("renders command suggestions with $ prefix", () => {
    const out = captureOutput(() => {
      nextSteps([
        ["devhq ps", "service status"],
        ["devhq logs api -f", "follow logs"],
      ]);
    });
    const plain = stripAnsi(out);
    expect(plain).toContain("$");
    expect(plain).toContain("devhq ps");
    expect(plain).toContain("service status");
    expect(plain).toContain("devhq logs api -f");
  });

  test("aligns descriptions", () => {
    const out = captureOutput(() => {
      nextSteps([
        ["short", "desc1"],
        ["much longer cmd", "desc2"],
      ]);
    });
    const lines = stripAnsi(out).split("\n").filter((l) => l.length > 0);
    const pos1 = lines[0].indexOf("desc1");
    const pos2 = lines[1].indexOf("desc2");
    expect(pos1).toBe(pos2);
  });
});

// ── header ──────────────────────────────────────────────────────────────────

describe("header", () => {
  test("renders with arrow icon", () => {
    const out = captureOutput(() => header("my label"));
    const plain = stripAnsi(out);
    expect(plain).toContain("\u2192"); // →
    expect(plain).toContain("my label");
  });
});

// ── wrap ────────────────────────────────────────────────────────────────────

describe("wrap", () => {
  test("wraps long text at the given width and indents every line", () => {
    const text =
      "The quick brown fox jumps over the lazy dog. The quick brown fox jumps over the lazy dog.";
    const out = wrap(text, { width: 30, indent: 2 });
    const lines = out.split("\n");
    for (const line of lines) {
      expect(line.startsWith("  ")).toBe(true);
    }
    for (const line of lines) {
      expect(stripAnsi(line).length).toBeLessThanOrEqual(30);
    }
    expect(lines.length).toBeGreaterThan(1);
  });

  test("leaves short text on a single line", () => {
    const out = wrap("short text", { width: 70, indent: 2 });
    expect(out).toBe("  short text");
    expect(out.split("\n").length).toBe(1);
  });

  test("preserves words (no mid-word breaks)", () => {
    const out = wrap("supercalifragilisticexpialidocious is a long word", {
      width: 20,
      indent: 0,
    });
    // The first long word should appear intact on its own line, even though
    // it exceeds width.
    expect(out.split("\n")[0]).toBe("supercalifragilisticexpialidocious");
  });

  test("returns empty string for empty input", () => {
    expect(wrap("", { width: 70, indent: 2 })).toBe("");
  });
});

// ── whatsNext ───────────────────────────────────────────────────────────────

describe("whatsNext", () => {
  test("prints both headers, narrative, and copy-friendly commands", () => {
    const out = captureOutput(() => {
      whatsNext("Drop into the workspace and start work.", [
        ["devhq workspace cd feature-x", "jump in"],
        ["devhq svc start", "bring services up"],
      ]);
    });
    const plain = stripAnsi(out);

    expect(plain).toContain("What's next:");
    expect(plain).toContain("Try it:");
    expect(plain).toContain("Drop into the workspace");

    // Each description appears on a `# ...` line
    expect(plain).toContain("# jump in");
    expect(plain).toContain("# bring services up");

    // Commands appear, but never with a "$ " shell prompt prefix
    expect(plain).toContain("devhq workspace cd feature-x");
    expect(plain).toContain("devhq svc start");
    expect(plain).not.toContain("$ devhq workspace cd");
    expect(plain).not.toContain("$ devhq svc start");
  });

  test("places description on the line above its command", () => {
    const out = captureOutput(() => {
      whatsNext("Narrative.", [["devhq workspace cd feature-x", "jump in"]]);
    });
    const lines = stripAnsi(out).split("\n");
    const descIdx = lines.findIndex((l) => l.includes("# jump in"));
    const cmdIdx = lines.findIndex((l) => l.includes("devhq workspace cd feature-x"));
    expect(descIdx).toBeGreaterThanOrEqual(0);
    expect(cmdIdx).toBe(descIdx + 1);
  });

  test("separates command groups with a blank line", () => {
    const out = captureOutput(() => {
      whatsNext("Narrative.", [
        ["devhq workspace cd feature-x", "jump in"],
        ["devhq svc start", "bring services up"],
      ]);
    });
    const lines = stripAnsi(out).split("\n");
    const firstCmdIdx = lines.findIndex((l) => l.includes("devhq workspace cd"));
    // The line right after the first command line is empty (the group separator)
    expect(lines[firstCmdIdx + 1]).toBe("");
  });
});

// ── DevhqError ─────────────────────────────────────────────────────────────────

describe("timeSince", () => {
  const now = Date.parse("2026-11-25T12:00:00Z");
  test("rounds down to the largest whole unit", () => {
    expect(timeSince(now - 59_000, now)).toBe("just now");
    expect(timeSince(now - 60_000, now)).toBe("1m ago");
    expect(timeSince(now - 3_599_000, now)).toBe("59m ago");
    expect(timeSince(now - 3_600_000, now)).toBe("1h ago");
    expect(timeSince(now - 86_399_000, now)).toBe("23h ago");
    expect(timeSince(now - 2 * 86_400_000, now)).toBe("2d ago");
  });
});

describe("DevhqError", () => {
  test("extends Error", () => {
    const err = new DevhqError("test error", "TEST_CODE");
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("test error");
  });

  test("has code field", () => {
    const err = new DevhqError("msg", "MY_CODE");
    expect(err.code).toBe("MY_CODE");
  });

  test("has correct name", () => {
    const err = new DevhqError("msg", "CODE");
    expect(err.name).toBe("DevhqError");
  });

  test("detail is undefined when omitted (backwards compatible)", () => {
    const err = new DevhqError("msg", "CODE");
    expect(err.detail).toBeUndefined();
  });

  test("accepts and exposes detail.why and detail.hint", () => {
    const err = new DevhqError("msg", "CODE", {
      why: "the underlying reason",
      hint: "do this to fix it",
    });
    expect(err.detail?.why).toBe("the underlying reason");
    expect(err.detail?.hint).toBe("do this to fix it");
  });
});

// ── renderDevhqError ────────────────────────────────────────────────────────

describe("renderDevhqError", () => {
  test("with no detail, prints only the cross-prefixed message", () => {
    const out = captureOutput(() =>
      renderDevhqError(new DevhqError("Something broke.", "CODE")),
    );
    const plain = stripAnsi(out);
    expect(plain).toContain("✗"); // ✗
    expect(plain).toContain("Something broke.");
    expect(plain).not.toContain("→"); // → (no hint)
  });

  test("with why only, prints wrapped indented why under the message", () => {
    const out = captureOutput(() =>
      renderDevhqError(
        new DevhqError("Broke.", "CODE", {
          why: "Because the thing depends on the other thing.",
        }),
      ),
    );
    const plain = stripAnsi(out);
    expect(plain).toContain("Broke.");
    expect(plain).toContain("Because the thing depends on the other thing.");
    expect(plain).not.toContain("→"); // no hint arrow
  });

  test("with hint only, prints arrow-prefixed hint", () => {
    const out = captureOutput(() =>
      renderDevhqError(
        new DevhqError("Broke.", "CODE", { hint: "Run `devhq init`." }),
      ),
    );
    const plain = stripAnsi(out);
    expect(plain).toContain("Broke.");
    expect(plain).toContain("→"); // →
    expect(plain).toContain("Run `devhq init`.");
  });

  test("with both why and hint, includes all three blocks", () => {
    const out = captureOutput(() =>
      renderDevhqError(
        new DevhqError("No devhq.yaml.", "CONFIG_NOT_FOUND", {
          why: "devhq.yaml tells devhq about your services.",
          hint: "Run `devhq init` here.",
        }),
      ),
    );
    const plain = stripAnsi(out);
    expect(plain).toContain("✗"); // ✗
    expect(plain).toContain("No devhq.yaml.");
    expect(plain).toContain("devhq.yaml tells devhq about your services.");
    expect(plain).toContain("→"); // →
    expect(plain).toContain("Run `devhq init` here.");
  });
});
