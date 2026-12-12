import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { setDbPath, resetDbPath } from "../src/core/db";
import { createPairingCode, redeemPairingCode } from "../src/core/devices";
import { resetUserConfigPath, setUserConfigPath, userConfigPath } from "../src/core/user-config";
import { pairingOffLines, parsePairArgs, reachLines, run } from "../src/commands/pair";
import { DevhqError, stripAnsi } from "../src/ui";

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "config.yaml"));
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

/** Turn require_pairing on in this test's config.yaml. */
function requirePairing(): void {
  writeFileSync(userConfigPath(), "require_pairing: true\n");
  setUserConfigPath(userConfigPath());
}

/** stdout and stderr of an async command, ANSI stripped. */
async function captured(fn: () => Promise<void>): Promise<{ out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const { log, error } = console;
  console.log = (...a: unknown[]) => void out.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => void err.push(a.map(String).join(" "));
  try {
    await fn();
  } finally {
    console.log = log;
    console.error = error;
  }
  return { out: stripAnsi(out.join("\n")), err: stripAnsi(err.join("\n")) };
}

function pairDevice(name: string) {
  const r = redeemPairingCode(createPairingCode().code, name);
  if (!r.ok) throw new Error("expected a device");
  return r.device;
}

describe("parsePairArgs", () => {
  test("pairing by default, on the dashboard's default port", () => {
    expect(parsePairArgs([])).toEqual({ mode: "pair", name: null, port: 8558, json: false });
    expect(parsePairArgs(["--name", " my phone ", "--port", "18558", "--json"])).toEqual({
      mode: "pair",
      name: "my phone",
      port: 18558,
      json: true,
    });
  });

  test("--list and --revoke", () => {
    expect(parsePairArgs(["--list"])).toEqual({ mode: "list", json: false });
    expect(parsePairArgs(["--revoke", "3", "--json"])).toEqual({ mode: "revoke", id: 3, json: true });
  });

  test("bad arguments are usage errors", () => {
    for (const args of [
      ["--nme", "x"],
      ["phone"],
      ["--name"],
      ["--port", "--json"],
      ["--port", "0"],
      ["--port", "70000"],
      ["--revoke", "abc"],
      ["--revoke", "0"],
      ["--list", "--revoke", "1"],
      ["--list", "--name", "x"],
    ]) {
      expect(() => parsePairArgs(args)).toThrow(DevhqError);
    }
  });
});

describe("reachLines", () => {
  const base = "http://192.168.0.10:8558";

  test("says when the device can reach the dashboard", () => {
    expect(stripAnsi(reachLines("network", base, 8558).join("\n"))).toContain(`answers at ${base}`);
  });

  test("a dashboard on this machine only gets the restart command", () => {
    const text = stripAnsi(reachLines("this_machine_only", base, 8558).join("\n"));
    expect(text).toContain("listens on this machine only");
    expect(text).toContain("devhq ui --host 0.0.0.0");
    expect(text).not.toContain("--port");
  });

  test("no dashboard gets the start command, with a non-default port", () => {
    const text = stripAnsi(reachLines("nowhere", "http://192.168.0.10:18558", 18558).join("\n"));
    expect(text).toContain("Nothing answers");
    expect(text).toContain("devhq ui --host 0.0.0.0 --port 18558");
  });
});

describe("pairingOffLines", () => {
  test("with pairing off: nothing needs it, and how to require it", () => {
    const text = stripAnsi(pairingOffLines({ required: false, config: "/h/.devhq/config.yaml" }).join("\n"));
    expect(text).toContain("Pairing isn't required: any device on your network can make changes, paired or not.");
    expect(text).toContain("set require_pairing: true in /h/.devhq/config.yaml and restart the dashboard");
  });

  test("with it on, nothing", () => {
    expect(pairingOffLines({ required: true, config: "/h/.devhq/config.yaml" })).toEqual([]);
  });
});

describe("devhq pair --list / --revoke, with require_pairing on", () => {
  beforeEach(requirePairing);

  test("--list with no devices says how to pair one", async () => {
    const { out } = await captured(() => run(["--list"]));
    expect(out).toBe("No devices are paired. Pair one with: devhq pair");
  });

  test("--list shows each device; --json prints one line", async () => {
    pairDevice("phone");
    pairDevice("tablet");
    const human = (await captured(() => run(["--list"]))).out;
    expect(human).toMatch(/1\s+phone/);
    expect(human).toMatch(/2\s+tablet/);
    expect(human).toContain("never");

    const { out } = await captured(() => run(["--list", "--json"]));
    expect(out.split("\n")).toHaveLength(1);
    expect(JSON.parse(out).devices.map((d: { name: string }) => d.name)).toEqual(["phone", "tablet"]);
    expect(out).not.toContain("token");
  });

  test("--revoke revokes, and says so again without changing anything", async () => {
    const device = pairDevice("phone");
    expect((await captured(() => run(["--revoke", String(device.id)]))).out).toBe(
      "✓ Revoked device 1 (phone). It can still read the dashboard but can no longer change anything.",
    );
    expect((await captured(() => run(["--revoke", String(device.id)]))).out).toContain("already revoked");
    expect((await captured(() => run(["--list"]))).out).toContain("revoked ");
  });

  test("--revoke of an unknown id fails; with --json the error is the one line", async () => {
    await expect(run(["--revoke", "9"])).rejects.toThrow("No device with id 9.");
    const { out } = await captured(() => run(["--revoke", "9", "--json"]).catch(() => {}));
    expect(JSON.parse(out)).toEqual({ ok: false, error: { code: "DEVICE_NOT_FOUND", message: "No device with id 9." } });
  });
});

describe("devhq pair --list / --revoke, with pairing off", () => {
  test("--list says no device is paired, that none needs to be, and how to require it", async () => {
    const { out } = await captured(() => run(["--list"]));
    expect(out).toStartWith("No devices are paired.\n");
    expect(out).not.toContain("Pair one with");
    expect(out).toContain("Pairing isn't required");
    expect(out).toContain(`set require_pairing: true in ${userConfigPath()}`);
  });

  test("--list --json keeps stdout to one line; the note goes to stderr", async () => {
    pairDevice("phone");
    const { out, err } = await captured(() => run(["--list", "--json"]));
    expect(out.split("\n")).toHaveLength(1);
    expect(JSON.parse(out).devices).toHaveLength(1);
    expect(err).toContain("Pairing isn't required");
  });

  test("--revoke says what revoking means once pairing is on", async () => {
    const device = pairDevice("phone");
    const { out } = await captured(() => run(["--revoke", String(device.id)]));
    expect(out).toStartWith("✓ Revoked device 1 (phone). Once pairing is on, it can only read the dashboard.\n");
    expect(out).not.toContain("can no longer change");
    expect(out).toContain("Pairing isn't required");
  });
});
