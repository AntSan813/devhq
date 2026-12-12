/**
 * What only this server process can have written: a two-press token
 * (confirm.ts), what a Chart action's redirect said, and the saved view a
 * changed view came from (chart.ts). Each is signed with a secret the
 * process made when it started, so a page can tell what the server wrote
 * from what an address made by hand says, and nothing signed outlives the
 * server that signed it.
 */
import { createHmac, randomBytes, timingSafeEqual } from "crypto";

const SECRET = randomBytes(32);

/** The signature of `parts`: its first `length` characters of base64url, 43 in all. */
export const signature = (parts: readonly unknown[], length = 43): string =>
  createHmac("sha256", SECRET).update(JSON.stringify(parts)).digest("base64url").slice(0, length);

/** Whether `given` is the signature of `parts`, `length` characters long. */
export function signs(given: string | null | undefined, parts: readonly unknown[], length = 43): boolean {
  if (typeof given !== "string" || given.length !== length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(signature(parts, length)));
}
