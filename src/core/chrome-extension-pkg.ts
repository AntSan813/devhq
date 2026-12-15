/**
 * Packaging, deterministic ID calculation, and build-fingerprint helpers for
 * devhq's Manifest V3 Chrome extension (`extension/`). Zero external deps.
 */
import { createHash } from "crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "fs";
import { join, posix, resolve } from "path";
import { deflateRawSync } from "zlib";

const REPO_ROOT = resolve(import.meta.dir, "../..");
export const DEFAULT_EXT_DIST = resolve(REPO_ROOT, "extension/dist");

export interface ExtensionBuildInfo {
  buildId: string;
  version: string;
  versionName: string;
  extensionId: string | null;
}

/**
 * Compute Chrome's exact extension ID from a manifest `"key"` (Base64 DER SPKI
 * public key): SHA-256 of the DER bytes, first 16 bytes mapped `0..f -> a..p`.
 */
export function computeChromeExtensionId(base64SpkiKey: string): string {
  const der = Buffer.from(base64SpkiKey.replace(/\s+/g, ""), "base64");
  const hex = createHash("sha256").update(der).digest("hex").slice(0, 32);
  let id = "";
  for (let i = 0; i < hex.length; i++) {
    id += String.fromCharCode(97 + parseInt(hex[i], 16));
  }
  return id;
}

/** Third-party npm packages bundled into `extension/dist/` (must carry full license notices). */
export const EXTENSION_BUNDLED_PACKAGES = [
  "@xterm/xterm",
  "@xterm/addon-fit",
  "@xterm/addon-unicode11",
] as const;

/** Shared repository files outside `extension/src/` that affect the built extension artifact. */
export const EXTENSION_SHARED_INPUTS = [
  "extension/manifest.json",
  "extension/build.ts",
  "LICENSE",
  "bun.lock",
  "src/core/chrome-actions.ts",
  "src/core/chrome-diagnostics.ts",
  "src/core/chrome-protocol.ts",
  "src/core/harness-id.ts",
  "src/core/machine-icon.ts",
  "src/core/markdown.ts",
  "src/core/state-words.ts",
  "src/core/when.ts",
  "src/web/html.ts",
  "src/web/marks.ts",
  "src/web/assets/mark.png",
  "node_modules/@xterm/xterm/css/xterm.css",
  ...EXTENSION_BUNDLED_PACKAGES.map((pkg) => `node_modules/${pkg}/LICENSE`),
] as const;

/** Deterministic 12-hex build fingerprint over all extension source inputs. */
export function computeExtensionBuildId(repoRoot = REPO_ROOT): string {
  const extDir = resolve(repoRoot, "extension");
  const files: string[] = EXTENSION_SHARED_INPUTS.map((rel) => resolve(repoRoot, rel));
  const srcDir = resolve(extDir, "src");
  if (existsSync(srcDir)) {
    for (const entry of readdirSync(srcDir).sort()) {
      if (entry.startsWith(".")) continue;
      const full = join(srcDir, entry);
      if (lstatSync(full).isFile()) files.push(full);
    }
  }
  const hash = createHash("sha256");
  for (const fp of files) {
    if (!existsSync(fp)) continue;
    hash.update(fp.slice(repoRoot.length));
    hash.update("\0");
    hash.update(readFileSync(fp));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

/** Read `extension/dist/build-info.json` written by `extension/build.ts`, or null if unbuilt. */
export function readExtensionBuildInfo(distDir = DEFAULT_EXT_DIST): ExtensionBuildInfo | null {
  const p = join(distDir, "build-info.json");
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<ExtensionBuildInfo>;
    if (typeof raw.buildId !== "string" || !raw.buildId) return null;
    const version = typeof raw.version === "string" && raw.version ? raw.version : "0.2.0";
    return {
      buildId: raw.buildId,
      version,
      versionName: typeof raw.versionName === "string" && raw.versionName ? raw.versionName : version,
      extensionId: typeof raw.extensionId === "string" ? raw.extensionId : null,
    };
  } catch {
    return null;
  }
}

// ── Standards-compliant PKZIP builder (works on macOS unzip, Linux unzip, Windows Expand-Archive) ──

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntryInput {
  name: string;
  data: Uint8Array;
}

/** Pack flat or nested file entries into a deterministic PKZIP buffer (UTF-8 filenames, deflate). */
export function buildZipBuffer(entries: readonly ZipEntryInput[]): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  // Fixed DOS timestamp (2026-01-01 00:00:00) for reproducible builds.
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const flags = 0x0800; // UTF-8 filename encoding

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name.replace(/\\/g, "/"), "utf8");
    const raw = Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
    const deflated = deflateRawSync(raw);
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);

    const localHeader = Buffer.alloc(30 + nameBytes.length);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header sig
    localHeader.writeUInt16LE(20, 4); // version needed (2.0)
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len
    nameBytes.copy(localHeader, 30);

    const centralHeader = Buffer.alloc(46 + nameBytes.length);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central dir sig
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // local header offset
    nameBytes.copy(centralHeader, 46);

    localParts.push(localHeader, payload);
    centralParts.push(centralHeader);
    offset += localHeader.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD sig
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function walkDistEntries(dir: string, prefix = ""): ZipEntryInput[] {
  const out: ZipEntryInput[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith(".")) continue;
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    const rel = prefix ? posix.join(prefix, name) : name;
    if (st.isDirectory()) {
      out.push(...walkDistEntries(full, rel));
    } else if (st.isFile()) {
      out.push({ name: rel, data: readFileSync(full) });
    }
  }
  return out;
}

let cachedZip: { distDir: string; buildId: string; zip: Uint8Array } | null = null;

/** Package `extension/dist/` as a cached ZIP buffer keyed by its `buildId`, or null if unbuilt. */
export function packExtensionDistZip(distDir = DEFAULT_EXT_DIST): { buildId: string; zip: Uint8Array } | null {
  if (!existsSync(join(distDir, "manifest.json"))) return null;
  const info = readExtensionBuildInfo(distDir);
  const buildId = info?.buildId ?? "dev";
  if (cachedZip && cachedZip.distDir === distDir && cachedZip.buildId === buildId) {
    return { buildId, zip: cachedZip.zip };
  }
  const entries = walkDistEntries(distDir);
  if (entries.length === 0) return null;
  const zip = buildZipBuffer(entries);
  cachedZip = { distDir, buildId, zip };
  return { buildId, zip };
}
