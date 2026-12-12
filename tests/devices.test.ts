import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { getDb, setDbPath, resetDbPath } from "../src/core/db";
import {
  checkPairingCode,
  cleanDeviceName,
  createPairingCode,
  findDevice,
  hashSecret,
  listDevices,
  markDeviceSeen,
  PAIRING_CODE_TTL_MS,
  redeemPairingCode,
  revokeDevice,
} from "../src/core/devices";
import { DevhqError } from "../src/ui";

beforeEach(() => {
  setDbPath(join(tmpDir(), "test.db"));
});

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

const T0 = Date.UTC(2026, 10, 24, 12, 0, 0);

describe("pairing codes", () => {
  test("a new code is valid for 10 minutes and carries the --name", () => {
    const { code, expiresAt } = createPairingCode({ name: "  Developer's   iPhone ", now: T0 });
    expect(expiresAt).toBe(T0 + PAIRING_CODE_TTL_MS);
    expect(checkPairingCode(code, T0)).toEqual({ ok: true, name: "Developer's iPhone", expiresAt });
    expect(checkPairingCode(code, expiresAt - 1).ok).toBe(true);
  });

  test("an expired code can't be checked or redeemed", () => {
    const { code, expiresAt } = createPairingCode({ now: T0 });
    expect(checkPairingCode(code, expiresAt)).toEqual({ ok: false, problem: "expired" });
    expect(redeemPairingCode(code, "phone", expiresAt)).toEqual({ ok: false, problem: "expired" });
    expect(listDevices()).toEqual([]);
  });

  test("a code pairs one device, once", () => {
    const { code } = createPairingCode({ now: T0 });
    const first = redeemPairingCode(code, "phone", T0 + 1000);
    expect(first.ok).toBe(true);
    expect(redeemPairingCode(code, "laptop", T0 + 2000)).toEqual({ ok: false, problem: "used" });
    expect(checkPairingCode(code, T0 + 2000)).toEqual({ ok: false, problem: "used" });
    expect(listDevices().map((d) => d.name)).toEqual(["phone"]);
  });

  test("a code devhq never made is unknown", () => {
    expect(checkPairingCode("not-a-code", T0)).toEqual({ ok: false, problem: "unknown" });
    expect(redeemPairingCode("not-a-code", "phone", T0)).toEqual({ ok: false, problem: "unknown" });
  });

  test("checking a code changes nothing", () => {
    const { code } = createPairingCode({ now: T0 });
    checkPairingCode(code, T0);
    checkPairingCode(code, T0);
    expect(redeemPairingCode(code, "phone", T0).ok).toBe(true);
  });

  test("a device needs a name", () => {
    const { code } = createPairingCode({ now: T0 });
    expect(() => redeemPairingCode(code, " \u0000 ", T0)).toThrow(DevhqError);
    expect(checkPairingCode(code, T0).ok).toBe(true);
  });

  test("codes and tokens are stored only as hashes", () => {
    const { code } = createPairingCode({ name: "phone", now: T0 });
    const redeemed = redeemPairingCode(code, "phone", T0);
    if (!redeemed.ok) throw new Error("expected a device");
    const dump = JSON.stringify([
      getDb().query("SELECT * FROM pairing_codes").all(),
      getDb().query("SELECT * FROM devices").all(),
    ]);
    expect(dump).not.toContain(code);
    expect(dump).not.toContain(redeemed.token);
    expect(dump).toContain(hashSecret(code));
    expect(dump).toContain(hashSecret(redeemed.token));
  });
});

describe("devices", () => {
  function pairOne(name = "phone") {
    const { code } = createPairingCode({ now: T0 });
    const r = redeemPairingCode(code, name, T0);
    if (!r.ok) throw new Error("expected a device");
    return r;
  }

  test("a device is found by its token, and only by it", () => {
    const { device, token } = pairOne();
    expect(device).toEqual({ id: device.id, name: "phone", paired_at: T0, last_seen_at: null, revoked_at: null });
    expect(findDevice(token)).toEqual(device);
    expect(findDevice(token + "x")).toBeNull();
    expect(findDevice("")).toBeNull();
  });

  test("each pairing gets its own token", () => {
    const a = pairOne("a");
    const b = pairOne("b");
    expect(a.token).not.toBe(b.token);
    expect(a.token.length).toBeGreaterThanOrEqual(43);
  });

  test("markDeviceSeen records the last change", () => {
    const { device, token } = pairOne();
    markDeviceSeen(device.id, T0 + 5000);
    expect(findDevice(token)?.last_seen_at).toBe(T0 + 5000);
  });

  test("a revoked device's token stops working, and revoking again keeps the first time", () => {
    const { device, token } = pairOne();
    expect(revokeDevice(device.id, T0 + 10)).toEqual({
      device: { ...device, revoked_at: T0 + 10 },
      alreadyRevoked: false,
    });
    expect(findDevice(token)).toBeNull();
    expect(revokeDevice(device.id, T0 + 99)).toEqual({
      device: { ...device, revoked_at: T0 + 10 },
      alreadyRevoked: true,
    });
    expect(listDevices()).toEqual([{ ...device, revoked_at: T0 + 10 }]);
  });

  test("revoking a device that doesn't exist says how to list them", () => {
    try {
      revokeDevice(42);
      throw new Error("expected a throw");
    } catch (err) {
      expect(err).toBeInstanceOf(DevhqError);
      expect((err as DevhqError).code).toBe("DEVICE_NOT_FOUND");
      expect((err as DevhqError).detail?.hint).toContain("devhq pair --list");
    }
  });
});

describe("cleanDeviceName", () => {
  test("drops control characters, collapses spaces, caps at 60", () => {
    expect(cleanDeviceName("  my\tphone\n")).toBe("my phone");
    expect(cleanDeviceName("a‮b")).toBe("a b");
    expect(cleanDeviceName("x".repeat(80))).toBe("x".repeat(60));
    expect(cleanDeviceName("   ")).toBeNull();
    expect(cleanDeviceName(undefined)).toBeNull();
  });
});
