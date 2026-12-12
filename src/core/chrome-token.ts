/**
 * Localhost-only shared secret (`~/.devhq/chrome-token`) and pinned extension
 * origin (`~/.devhq/chrome-origin`) for devhq's Chrome bridge.
 *
 * The 0600 bearer secret and pinned `chrome-extension://<id>` origin stop
 * browser webpages and unrelated Chrome extensions from reaching `/chrome/*`.
 * Any local process running under your OS user account can read these files
 * (just as it can run `hc send` directly), so the bridge is as strong as your
 * local user account.
 */
import { randomBytes, timingSafeEqual } from "crypto";
import { closeSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { DevhqError } from "../ui";
import { devhqDir } from "./paths";

const TOKEN_FILE = "chrome-token";
const ORIGIN_FILE = "chrome-origin";
const TOKEN_BYTES = 32;
const CHROME_EXT_ORIGIN = /^chrome-extension:\/\/[a-z0-9_-]+$/i;

export function chromeTokenPath(): string {
  return join(devhqDir(), TOKEN_FILE);
}

export function chromeOriginPath(): string {
  return join(devhqDir(), ORIGIN_FILE);
}

/** Constant-time token comparison that safely handles mismatched lengths. */
export function tokensEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function readChromeToken(): string | null {
  try {
    const raw = readFileSync(chromeTokenPath(), "utf8").trim();
    return raw.length > 0 ? raw : null;
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return null;
    throw err;
  }
}

/** Atomically write `content` to `path` with strict owner-only permissions (0600). */
function writePrivateAtomically(path: string, tag: string, content: string): void {
  const folder = dirname(path);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const tmp = join(folder, `.${tag}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(fd, `${content}\n`);
      fchmodSync(fd, 0o600);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function ensureChromeToken(): string {
  const existing = readChromeToken();
  if (existing) return existing;
  return rotateChromeToken();
}

export function rotateChromeToken(): string {
  const token = randomBytes(TOKEN_BYTES).toString("hex");
  writePrivateAtomically(chromeTokenPath(), TOKEN_FILE, token);
  // Rotating the secret also clears any previously pinned extension ID so reloading works cleanly.
  clearPinnedChromeOrigin();
  return token;
}

/** Read the pinned `chrome-extension://<id>` origin, or null if not yet pinned. */
export function readPinnedChromeOrigin(): string | null {
  try {
    const raw = readFileSync(chromeOriginPath(), "utf8").trim().toLowerCase();
    return CHROME_EXT_ORIGIN.test(raw) ? raw : null;
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Identity stamp of the current `~/.devhq/chrome-origin` file (inode + mtime),
 * or null when absent. Changes whenever the origin is reset and re-pinned even
 * to the same extension ID, so live sockets cannot survive `--reset-origin`.
 */
export function readPinnedChromeOriginStamp(): string | null {
  try {
    const st = statSync(chromeOriginPath());
    return `${st.dev}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return null;
    throw err;
  }
}

/** Pin the exact `chrome-extension://<id>` origin (mode 0600). Refuses any other scheme. */
export function pinChromeOrigin(origin: string): string {
  const normalized = origin.trim().toLowerCase();
  if (!CHROME_EXT_ORIGIN.test(normalized)) {
    throw new DevhqError(`Refusing to pin non-extension origin "${origin}".`, "INVALID_ORIGIN");
  }
  writePrivateAtomically(chromeOriginPath(), ORIGIN_FILE, normalized);
  return normalized;
}

export function clearPinnedChromeOrigin(): void {
  rmSync(chromeOriginPath(), { force: true });
}
