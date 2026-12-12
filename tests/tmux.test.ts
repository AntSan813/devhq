import { describe, expect, test } from "bun:test";
import {
  allWindows,
  capturePane,
  captureWindow,
  ensureSession,
  isTmuxInstalled,
  killWindow,
  listWindows,
  newWindow,
  ticketSession,
  sendKeys,
  sessionExists,
  setWindowOption,
  tmuxSnapshot,
  windowExists,
  type TmuxRunner,
} from "../src/core/tmux";

// ── Fake runner ─────────────────────────────────────────────────────────────────
//
// Replaces the real tmux exec. Tracks each invocation so tests can assert
// what was called, and returns a canned exit/stdout/stderr triple.

interface FakeCall {
  args: string[];
}

function makeRunner(opts: {
  /** Map of arg-prefix → result. First match wins. */
  responses: Array<{ match: (args: string[]) => boolean; status: number; stdout?: string; stderr?: string }>;
}): { runner: TmuxRunner; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const runner: TmuxRunner = (args) => {
    calls.push({ args });
    for (const r of opts.responses) {
      if (r.match(args)) {
        return {
          status: r.status,
          stdout: r.stdout ?? "",
          stderr: r.stderr ?? "",
          signal: null,
          pid: 0,
          output: [],
        } as ReturnType<TmuxRunner>;
      }
    }
    // Default: success, empty output
    return {
      status: 0,
      stdout: "",
      stderr: "",
      signal: null,
      pid: 0,
      output: [],
    } as ReturnType<TmuxRunner>;
  };
  return { runner, calls };
}

const verb = (v: string) => (args: string[]) => args[0] === v;

// ── ticketSession ──────────────────────────────────────────────────────────────

describe("ticketSession", () => {
  test("prefixes with devhq-", () => {
    expect(ticketSession("myapp")).toBe("devhq-myapp");
  });

  test("strips disallowed characters", () => {
    expect(ticketSession("my app:foo.bar/baz")).toBe("devhq-my-app-foo-bar-baz");
  });

  test("preserves underscores and dashes", () => {
    expect(ticketSession("my_app-foo")).toBe("devhq-my_app-foo");
  });
});

// ── isTmuxInstalled ─────────────────────────────────────────────────────────────

describe("isTmuxInstalled", () => {
  test("true when tmux -V exits 0", () => {
    const { runner } = makeRunner({
      responses: [{ match: verb("-V"), status: 0, stdout: "tmux 3.2a" }],
    });
    expect(isTmuxInstalled(runner)).toBe(true);
  });

  test("false when tmux -V fails", () => {
    const { runner } = makeRunner({
      responses: [{ match: verb("-V"), status: 1 }],
    });
    expect(isTmuxInstalled(runner)).toBe(false);
  });
});

// ── sessionExists / ensureSession ─────────────────────────────────────────────────

describe("sessionExists", () => {
  test("true when has-session exits 0", () => {
    const { runner } = makeRunner({
      responses: [{ match: verb("has-session"), status: 0 }],
    });
    expect(sessionExists("devhq-foo", runner)).toBe(true);
  });

  test("false when has-session exits non-zero", () => {
    const { runner } = makeRunner({
      responses: [{ match: verb("has-session"), status: 1 }],
    });
    expect(sessionExists("devhq-foo", runner)).toBe(false);
  });
});

describe("ensureSession", () => {
  test("no-op when session exists", () => {
    const { runner, calls } = makeRunner({
      responses: [{ match: verb("has-session"), status: 0 }],
    });
    ensureSession("devhq-foo", runner);
    expect(calls.length).toBe(1);
    expect(calls[0].args[0]).toBe("has-session");
  });

  test("creates a detached session when missing", () => {
    const { runner, calls } = makeRunner({
      responses: [{ match: verb("has-session"), status: 1 }],
    });
    ensureSession("devhq-foo", runner);
    expect(calls.length).toBe(2);
    expect(calls[1].args).toEqual([
      "new-session",
      "-d",
      "-s",
      "devhq-foo",
      "-n",
      "_devhq",
    ]);
  });

  test("throws when new-session fails", () => {
    const { runner } = makeRunner({
      responses: [
        { match: verb("has-session"), status: 1 },
        { match: verb("new-session"), status: 1, stderr: "permission denied" },
      ],
    });
    expect(() => ensureSession("devhq-foo", runner)).toThrow(/permission denied/);
  });
});

// ── windowExists / newWindow / killWindow ───────────────────────────────────────────

describe("windowExists", () => {
  test("false when session is missing", () => {
    const { runner } = makeRunner({
      responses: [{ match: verb("has-session"), status: 1 }],
    });
    expect(windowExists("devhq-foo", "ant-1", runner)).toBe(false);
  });

  test("true when window name appears in list-windows", () => {
    const { runner } = makeRunner({
      responses: [
        { match: verb("has-session"), status: 0 },
        { match: verb("list-windows"), status: 0, stdout: "_devhq\nant-1\nant-2\n" },
      ],
    });
    expect(windowExists("devhq-foo", "ant-1", runner)).toBe(true);
  });

  test("false when window name absent", () => {
    const { runner } = makeRunner({
      responses: [
        { match: verb("has-session"), status: 0 },
        { match: verb("list-windows"), status: 0, stdout: "_devhq\nant-2\n" },
      ],
    });
    expect(windowExists("devhq-foo", "ant-1", runner)).toBe(false);
  });
});

describe("newWindow", () => {
  test("invokes tmux new-window with cwd and name", () => {
    const { runner, calls } = makeRunner({
      responses: [
        { match: verb("has-session"), status: 0 },
        { match: verb("list-windows"), status: 0, stdout: "_devhq\n" },
        { match: verb("new-window"), status: 0 },
      ],
    });
    newWindow(
      { session: "devhq-foo", windowName: "ant-1", cwd: "/tmp/ws/foo" },
      runner,
    );
    const newWindowCall = calls.find((c) => c.args[0] === "new-window");
    expect(newWindowCall).toBeDefined();
    expect(newWindowCall!.args).toEqual([
      "new-window",
      "-t",
      "=devhq-foo",
      "-n",
      "ant-1",
      "-c",
      "/tmp/ws/foo",
    ]);
  });

  test("throws when window already exists", () => {
    const { runner } = makeRunner({
      responses: [
        { match: verb("has-session"), status: 0 },
        { match: verb("list-windows"), status: 0, stdout: "_devhq\nant-1\n" },
      ],
    });
    expect(() =>
      newWindow(
        { session: "devhq-foo", windowName: "ant-1", cwd: "/tmp/x" },
        runner,
      ),
    ).toThrow(/already exists/);
  });
});

describe("sendKeys", () => {
  test("appends Enter automatically", () => {
    const { runner, calls } = makeRunner({
      responses: [{ match: verb("send-keys"), status: 0 }],
    });
    sendKeys(
      { session: "devhq-foo", windowName: "ant-1", line: 'echo "hi"' },
      runner,
    );
    expect(calls[0].args).toEqual([
      "send-keys",
      "-t",
      "=devhq-foo:=ant-1",
      'echo "hi"',
      "Enter",
    ]);
  });
});

describe("killWindow", () => {
  test("returns false when window doesn't exist", () => {
    const { runner } = makeRunner({
      responses: [
        { match: verb("has-session"), status: 0 },
        { match: verb("list-windows"), status: 0, stdout: "_devhq\n" },
      ],
    });
    expect(killWindow("devhq-foo", "ant-1", runner)).toBe(false);
  });

  test("invokes kill-window when present", () => {
    const { runner, calls } = makeRunner({
      responses: [
        { match: verb("has-session"), status: 0 },
        { match: verb("list-windows"), status: 0, stdout: "_devhq\nant-1\n" },
        { match: verb("kill-window"), status: 0 },
      ],
    });
    expect(killWindow("devhq-foo", "ant-1", runner)).toBe(true);
    expect(calls.find((c) => c.args[0] === "kill-window")?.args).toEqual([
      "kill-window",
      "-t",
      "=devhq-foo:=ant-1",
    ]);
  });
});

describe("capturePane", () => {
  test("returns empty string when window is gone", () => {
    const { runner } = makeRunner({
      responses: [
        { match: verb("has-session"), status: 0 },
        { match: verb("list-windows"), status: 0, stdout: "_devhq\n" },
      ],
    });
    expect(capturePane("devhq-foo", "ant-1", runner)).toBe("");
  });

  test("returns stdout of capture-pane -p -J when window exists", () => {
    const { runner } = makeRunner({
      responses: [
        { match: verb("has-session"), status: 0 },
        { match: verb("list-windows"), status: 0, stdout: "_devhq\nant-1\n" },
        {
          match: verb("capture-pane"),
          status: 0,
          stdout: "claude > working...\n",
        },
      ],
    });
    expect(capturePane("devhq-foo", "ant-1", runner)).toBe(
      "claude > working...\n",
    );
  });
});

describe("listWindows", () => {
  test("returns trimmed non-empty window names", () => {
    const { runner } = makeRunner({
      responses: [
        { match: verb("has-session"), status: 0 },
        { match: verb("list-windows"), status: 0, stdout: "_devhq\nant-1\nant-2\n" },
      ],
    });
    expect(listWindows("devhq-foo", runner)).toEqual(["_devhq", "ant-1", "ant-2"]);
  });

  test("returns [] when session is missing", () => {
    const { runner } = makeRunner({
      responses: [{ match: verb("has-session"), status: 1 }],
    });
    expect(listWindows("devhq-foo", runner)).toEqual([]);
  });
});

describe("allWindows / tmuxSnapshot", () => {
  test("one row per window, in the fields asked for; the last field takes the rest of its line", () => {
    const { runner, calls } = makeRunner({
      responses: [{ match: verb("list-windows"), status: 0, stdout: 'devhq-r1\tr1\t{"labels":{"a":"x\ty"}}\nwork\tvim\t\n' }],
    });
    expect(allWindows(["#{session_name}", "#{window_name}", "#{@devhq}"], runner)).toEqual([
      ["devhq-r1", "r1", '{"labels":{"a":"x\ty"}}'],
      ["work", "vim", ""],
    ]);
    expect(calls[0].args).toEqual(["list-windows", "-a", "-F", "#{session_name}\t#{window_name}\t#{@devhq}"]);
  });

  test("no server running is no windows; any other failure throws, since it couldn't tell", () => {
    const none = makeRunner({ responses: [{ match: verb("list-windows"), status: 1, stderr: "no server running on /tmp/tmux-1000/default" }] });
    expect(allWindows(["#{window_name}"], none.runner)).toEqual([]);
    expect(tmuxSnapshot(none.runner)).toEqual({ sessions: new Set(), windows: new Set() });
    // A server with no session left, as its last one's kill leaves it until it exits: tmux 3.6a's words, bare.
    const empty = makeRunner({ responses: [{ match: verb("list-windows"), status: 1, stderr: "no current target\n" }] });
    expect(allWindows(["#{window_name}"], empty.runner)).toEqual([]);
    // Only those words, the whole line: a message that merely holds them is no answer.
    const other = makeRunner({ responses: [{ match: verb("list-windows"), status: 1, stderr: "no current target client\n" }] });
    expect(() => allWindows(["#{window_name}"], other.runner)).toThrow("tmux list-windows failed");
    const broken = makeRunner({ responses: [{ match: verb("list-windows"), status: 1, stderr: "lost server" }] });
    expect(() => tmuxSnapshot(broken.runner)).toThrow("lost server");
  });

  test("a server that goes while answering is asked again, and the answer once it has gone decides", () => {
    const going = "server exited unexpectedly\n";
    /** Answers `first` to the first list-windows, then `then` to each after. */
    const askedTwice = (first: { status: number; stderr?: string }, then: { status: number; stdout?: string; stderr?: string }) => {
      let n = 0;
      return makeRunner({ responses: [{ match: (a) => verb("list-windows")(a) && ++n === 1, ...first }, { match: verb("list-windows"), ...then }] });
    };
    // As it exits once its last session has ended: then nothing is there.
    const exited = askedTwice({ status: 1, stderr: going }, { status: 1, stderr: "no server running on /tmp/tmux-1000/default\n" });
    expect(allWindows(["#{window_name}"], exited.runner)).toEqual([]);
    expect(exited.calls).toHaveLength(2);
    // A server answering the second time is read as it answers.
    const back = askedTwice({ status: 1, stderr: going }, { status: 0, stdout: "work\n" });
    expect(allWindows(["#{window_name}"], back.runner)).toEqual([["work"]]);
    // Going every time it is asked says nothing, a few times over: no answer.
    const always = makeRunner({ responses: [{ match: verb("list-windows"), status: 1, stderr: going }] });
    expect(() => allWindows(["#{window_name}"], always.runner)).toThrow("tmux list-windows failed: server exited unexpectedly");
    expect(always.calls).toHaveLength(6);
  });

  test("tmuxSnapshot: every session, and every window by session", () => {
    const { runner } = makeRunner({ responses: [{ match: verb("list-windows"), status: 0, stdout: "devhq-a\t_devhq\ndevhq-a\ta\nwork\tvim\n" }] });
    expect(tmuxSnapshot(runner)).toEqual({
      sessions: new Set(["devhq-a", "work"]),
      windows: new Set(["devhq-a:_devhq", "devhq-a:a", "work:vim"]),
    });
  });
});

describe("captureWindow", () => {
  test("the screen with that much history above it; a failure throws instead of reading as empty", () => {
    const { runner, calls } = makeRunner({ responses: [{ match: verb("capture-pane"), status: 0, stdout: "ok\n" }] });
    expect(captureWindow({ session: "devhq-r1", windowName: "r1", lines: 50 }, runner)).toBe("ok\n");
    expect(calls[0].args).toEqual(["capture-pane", "-t", "=devhq-r1:=r1", "-p", "-J", "-S", "-50"]);
    captureWindow({ session: "devhq-r1", windowName: "r1" }, runner);
    expect(calls[1].args).toEqual(["capture-pane", "-t", "=devhq-r1:=r1", "-p", "-J"]);
    const broken = makeRunner({ responses: [{ match: verb("capture-pane"), status: 1, stderr: "can't find window: r1" }] });
    expect(() => captureWindow({ session: "devhq-r1", windowName: "r1" }, broken.runner)).toThrow("can't find window");
  });
});

describe("setWindowOption", () => {
  test("sets one window's option, a user option holding any text included", () => {
    const { runner, calls } = makeRunner({ responses: [] });
    setWindowOption({ session: "devhq-r1", windowName: "r1", option: "@devhq", value: '{"cwd":"/w a"}' }, runner);
    expect(calls[0].args).toEqual(["set-option", "-w", "-t", "=devhq-r1:=r1", "@devhq", '{"cwd":"/w a"}']);
    const broken = makeRunner({ responses: [{ match: verb("set-option"), status: 1, stderr: "invalid option" }] });
    expect(() => setWindowOption({ session: "s", windowName: "w", option: "x", value: "y" }, broken.runner)).toThrow("invalid option");
  });
});
