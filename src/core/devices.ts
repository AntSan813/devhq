import { createHash, randomBytes } from "crypto";
import { getDb } from "./db";
import { DevhqError } from "../ui";

/**
 * Paired devices and the one-time codes that pair them (migration 0012).
 *
 * `devhq pair` stores a code; the phone opens the link it prints and
 * redeems the code, which creates a device and hands its browser a random
 * token in a cookie. Only hashes of codes and tokens are stored, so a copy
 * of the database can't be used to act as a device.
 */

export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
const DEVICE_NAME_MAX = 60;

export interface Device {
  id: number;
  name: string;
  paired_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
}

export type CodeProblem = "unknown" | "expired" | "used";

export type CodeCheck =
  | { ok: true; name: string | null; expiresAt: number }
  | { ok: false; problem: CodeProblem };

export type Redemption =
  | { ok: true; device: Device; token: string }
  | { ok: false; problem: CodeProblem };

interface CodeRow {
  name: string | null;
  expires_at: number;
  redeemed_at: number | null;
}

const DEVICE_COLUMNS = "id, name, paired_at, last_seen_at, revoked_at";

/** SHA-256 hex. Codes and tokens are long random strings, so a plain hash suffices. */
export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

const newSecret = (bytes: number) => randomBytes(bytes).toString("base64url");

/**
 * A device name as typed: control characters dropped, whitespace collapsed,
 * at most 60 characters. Null when nothing is left.
 */
export function cleanDeviceName(raw: string | null | undefined): string | null {
  const name = (raw ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();
  return name === "" ? null : name.slice(0, DEVICE_NAME_MAX).trim();
}

/** Store a new one-time code, valid for 10 minutes. Returns the code in clear, once. */
export function createPairingCode(opts: { name?: string | null; now?: number } = {}): {
  code: string;
  expiresAt: number;
} {
  const now = opts.now ?? Date.now();
  const code = newSecret(16);
  const expiresAt = now + PAIRING_CODE_TTL_MS;
  getDb().run(
    "INSERT INTO pairing_codes (code_hash, name, created_at, expires_at) VALUES (?, ?, ?, ?)",
    [hashSecret(code), cleanDeviceName(opts.name), now, expiresAt],
  );
  return { code, expiresAt };
}

function codeProblem(row: CodeRow | null, now: number): CodeProblem | null {
  if (!row) return "unknown";
  if (row.redeemed_at !== null) return "used";
  if (row.expires_at <= now) return "expired";
  return null;
}

function codeRow(code: string): CodeRow | null {
  return getDb()
    .query("SELECT name, expires_at, redeemed_at FROM pairing_codes WHERE code_hash = ?")
    .get(hashSecret(code)) as CodeRow | null;
}

/** Whether `code` could pair a device right now. Changes nothing. */
export function checkPairingCode(code: string, now = Date.now()): CodeCheck {
  const row = codeRow(code);
  const problem = codeProblem(row, now);
  return problem ? { ok: false, problem } : { ok: true, name: row!.name, expiresAt: row!.expires_at };
}

/**
 * Use `code` to pair a device called `name`. A code pairs at most one device:
 * the check and the write happen under the write lock, so two redemptions
 * racing (two tabs, two processes) can't both succeed. Returns the device's
 * token in clear, once.
 */
export function redeemPairingCode(code: string, name: string, now = Date.now()): Redemption {
  const db = getDb();
  const deviceName = cleanDeviceName(name);
  if (!deviceName) throw new DevhqError("A device needs a name.", "DEVICE_NAME_REQUIRED");
  return db.transaction((): Redemption => {
    const problem = codeProblem(codeRow(code), now);
    if (problem) return { ok: false, problem };
    const token = newSecret(32);
    const device = db
      .query(`INSERT INTO devices (name, token_hash, paired_at) VALUES (?, ?, ?) RETURNING ${DEVICE_COLUMNS}`)
      .get(deviceName, hashSecret(token), now) as Device;
    db.run("UPDATE pairing_codes SET redeemed_at = ?, device_id = ? WHERE code_hash = ?", [
      now,
      device.id,
      hashSecret(code),
    ]);
    return { ok: true, device, token };
  }).immediate();
}

/** The unrevoked device holding `token`, or null. Changes nothing. */
export function findDevice(token: string): Device | null {
  return getDb()
    .query(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE token_hash = ? AND revoked_at IS NULL`)
    .get(hashSecret(token)) as Device | null;
}

/** The unrevoked device with `id`, or null. Changes nothing. */
export function findActiveDeviceById(id: number): Device | null {
  return getDb()
    .query(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE id = ? AND revoked_at IS NULL`)
    .get(id) as Device | null;
}

type DeviceRevokedListener = (deviceId: number) => void;
const revokedListeners = new Set<DeviceRevokedListener>();

/** Subscribe to in-process device revocations (returns an unsubscribe function). */
export function onDeviceRevoked(listener: DeviceRevokedListener): () => void {
  revokedListeners.add(listener);
  return () => {
    revokedListeners.delete(listener);
  };
}

/** Record that a device just made a change. */
export function markDeviceSeen(id: number, now = Date.now()): void {
  getDb().run("UPDATE devices SET last_seen_at = ? WHERE id = ?", [now, id]);
}

/** Every device ever paired, revoked ones included, oldest first. */
export function listDevices(): Device[] {
  return getDb().query(`SELECT ${DEVICE_COLUMNS} FROM devices ORDER BY id`).all() as Device[];
}

/**
 * Revoke a device: its token stops working at once. Revoking a revoked
 * device changes nothing and says so.
 */
export function revokeDevice(id: number, now = Date.now()): { device: Device; alreadyRevoked: boolean } {
  const db = getDb();
  const result = db.transaction(() => {
    const before = db.query(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE id = ?`).get(id) as Device | null;
    if (!before) {
      throw new DevhqError(`No device with id ${id}.`, "DEVICE_NOT_FOUND", {
        hint: "List them with: devhq pair --list",
      });
    }
    if (before.revoked_at !== null) return { device: before, alreadyRevoked: true };
    const device = db
      .query(`UPDATE devices SET revoked_at = ? WHERE id = ? RETURNING ${DEVICE_COLUMNS}`)
      .get(now, id) as Device;
    return { device, alreadyRevoked: false };
  }).immediate();
  if (!result.alreadyRevoked) {
    for (const listener of [...revokedListeners]) {
      try {
        listener(result.device.id);
      } catch {
        // One listener failing must not prevent disconnecting other active sockets.
      }
    }
  }
  return result;
}
