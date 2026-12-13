/**
 * Harness.available (design §5.2): the binary on the machine's login PATH,
 * and logged in where a file says so. The probe runs for real, here with a
 * login shell the test writes (so the login PATH is the test's), and on
 * "another machine" through the hc stand-in's exec.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "fs";
import { hostname } from "os";
import { join } from "path";
import { HARNESS } from "../src/core/agents/harness";
import { CLAUDE_PROBE } from "../src/core/agents/harness/claude";
import { CODEX_PROBE } from "../src/core/agents/harness/codex";
import { availability, checkAvailable, probeArgv, readProbe } from "../src/core/agents/harness/probe";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { makeStandins } from "./standins";

afterEach(cleanupTmpDirs);

const exe = (path: string) => {
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  chmodSync(path, 0o755);
};

/**
 * A home whose login shell puts `onLogin` on PATH, after printing a
 * greeting as a chatty profile does, with the binaries `installed` there.
 */
function machine(installed: string[], loginFiles: string[] = []) {
  const home = tmpDir();
  const loginBin = join(home, "login-bin");
  mkdirSync(loginBin);
  for (const b of installed) exe(join(loginBin, b));
  for (const f of loginFiles) {
    mkdirSync(join(home, f, ".."), { recursive: true });
    writeFileSync(join(home, f), "{}");
  }
  const shell = join(home, "login-shell");
  writeFileSync(shell, `#!/bin/sh\necho "Welcome back"\nPATH=${loginBin}:/usr/bin:/bin; export PATH\n[ "$1" = -lc ] && shift\nexec /bin/sh -c "$1"\n`);
  chmodSync(shell, 0o755);
  return { home, env: { ...process.env, HOME: home, SHELL: shell } };
}

describe("what the probe says", () => {
  test("its output read, and the verdicts", () => {
    const facts = readProbe("path=/a:/b\nbin=/a/claude\nos=Linux\nhas=.claude/.credentials.json\n");
    expect(facts).toEqual({ path: "/a:/b", bin: "/a/claude", os: "Linux", has: [".claude/.credentials.json"] });
    expect(availability(CLAUDE_PROBE, "devbox", facts)).toEqual({ ok: true });
    expect(availability(CLAUDE_PROBE, "devbox", { ...facts, bin: null })).toEqual({ ok: false, why: "claude isn't on the login PATH on devbox" });
    expect(availability(CLAUDE_PROBE, "devbox", { ...facts, has: [] })).toEqual({
      ok: false,
      why: "claude isn't logged in on devbox (no ~/.claude/.credentials.json)",
    });
    // On macOS Claude's login is in the Keychain: no file says, so no verdict on it.
    expect(availability(CLAUDE_PROBE, "mac", { ...facts, os: "Darwin", has: [] })).toEqual({ ok: true });
    expect(availability(CLAUDE_PROBE, "devbox", { ...facts, path: "" })).toEqual({ ok: false, why: "couldn't read the login PATH on devbox" });
  });

  test("the binary and the files are arguments, never part of the script", () => {
    const argv = probeArgv("pi; rm -rf ~", [".x"]);
    expect(argv.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(argv[2]).not.toContain("pi;");
    expect(argv.slice(3)).toEqual(["devhq-probe", "pi; rm -rf ~", ".x"]);
  });
});

describe("on this machine, through its login shell", () => {
  test("found on the login PATH and logged in", async () => {
    const m = machine(["claude"], [".claude/.credentials.json"]);
    expect(await checkAvailable(CLAUDE_PROBE, null, { env: m.env })).toEqual({ ok: true });
  });

  test("a binary missing from the login PATH isn't available, even when this process's PATH has it", async () => {
    const m = machine(["claude"]);
    const mine = tmpDir();
    exe(join(mine, "pi"));
    const env = { ...m.env, PATH: `${mine}:${process.env.PATH}` };
    expect(await checkAvailable({ binary: "pi" }, null, { env })).toEqual({ ok: false, why: `pi isn't on the login PATH on ${hostname()}` });
  });

  test("on the PATH but not logged in", async () => {
    const m = machine(["codex"]);
    // A login-file check covering this OS catches missing credentials via the live probe.
    const anyOsProbe = { binary: "codex", login: { files: [".codex/auth.json"], on: ["Linux", "Darwin"] } };
    expect(await checkAvailable(anyOsProbe, null, { env: m.env })).toEqual({
      ok: false,
      why: `codex isn't logged in on ${hostname()} (no ~/.codex/auth.json)`,
    });
    // CODEX_PROBE checks ~/.codex/auth.json on Linux only (macOS may use the Keychain).
    if (process.platform === "darwin") {
      expect(await checkAvailable(CODEX_PROBE, null, { env: m.env })).toEqual({ ok: true });
    } else {
      expect(await checkAvailable(CODEX_PROBE, null, { env: m.env })).toEqual({
        ok: false,
        why: `codex isn't logged in on ${hostname()} (no ~/.codex/auth.json)`,
      });
    }
  });

  test("a login shell that hangs is a check that couldn't finish, not a verdict", async () => {
    const m = machine([]);
    writeFileSync(m.env.SHELL, "#!/bin/sh\nexec sleep 30\n");
    expect(await checkAvailable({ binary: "pi" }, null, { env: m.env, timeoutMs: 500 })).toEqual({
      ok: false,
      unchecked: true,
      why: `couldn't check ${hostname()}: its login shell didn't answer within 0.5 s`,
    });
  });

  test("each harness's own available() asks its binary", async () => {
    const m = machine(["agy"]);
    const saved = { HOME: process.env.HOME, SHELL: process.env.SHELL };
    Object.assign(process.env, { HOME: m.home, SHELL: m.env.SHELL });
    try {
      expect(await HARNESS.agy.available(null)).toEqual({ ok: true });
      expect(await HARNESS.pi.available(null)).toEqual({ ok: false, why: `pi isn't on the login PATH on ${hostname()}` });
      expect((await HARNESS.claude.available(null)).why).toBe(`claude isn't on the login PATH on ${hostname()}`);
    } finally {
      Object.assign(process.env, saved);
    }
  });
});

describe("on another machine, through hc exec", () => {
  test("the same probe, in that machine's environment", async () => {
    const remote = machine(["codex"], [".codex/auth.json"]);
    const s = makeStandins({
      hc: { machines: [{ name: "thinkpad", state: "connected" }], exec: { thinkpad: { env: { HOME: remote.home, SHELL: remote.env.SHELL } } } },
    });
    const env = { ...process.env, ...s.env };
    expect(await checkAvailable(CODEX_PROBE, "thinkpad", { env })).toEqual({ ok: true });
    expect(await checkAvailable({ binary: "pi" }, "thinkpad", { env })).toEqual({ ok: false, why: "pi isn't on the login PATH on thinkpad" });
    const [call] = s.calls("hc");
    expect(call.argv.slice(0, 7)).toEqual(["exec", "--json", "--on", "thinkpad", "--timeout", "20", "--"]);
    expect(call.argv.slice(7, 9)).toEqual(["sh", "-c"]);
  });

  test("a machine hc doesn't know, or can't reach, is a check that couldn't run", async () => {
    const s = makeStandins({ hc: { machines: [{ name: "laptop", state: "unreachable" }] } });
    const env = { ...process.env, ...s.env };
    expect(await checkAvailable(CODEX_PROBE, "nowhere", { env })).toEqual({ ok: false, unchecked: true, why: 'couldn\'t check nowhere: unknown machine "nowhere"' });
    expect(await checkAvailable(CODEX_PROBE, "laptop", { env })).toEqual({ ok: false, unchecked: true, why: "couldn't check laptop: laptop is unreachable" });
  });

  test("no hc at all", async () => {
    expect(await checkAvailable(CODEX_PROBE, "thinkpad", { hcBin: "/nonexistent/hc" })).toMatchObject({
      ok: false,
      unchecked: true,
      why: expect.stringContaining("couldn't check thinkpad: Couldn't run /nonexistent/hc"),
    });
  });
});
