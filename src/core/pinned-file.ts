/**
 * A file read and written through the folder it was checked in, never
 * through its path looked up again. The page editors (project-files.ts)
 * write into his repos, where another process (an agent, git, an editor)
 * may change anything between devhq's check and its write; a path looked
 * up again after the check could by then lead through a link anywhere.
 *
 * So every folder from `/` down is opened without following a link, each
 * through the one above it: on Linux via `/proc/self/fd/<fd>/<name>`, and
 * on macOS via POSIX `openat`/`renameat`/`linkat`/`unlinkat` in
 * `libSystem.B.dylib`, whatever has been renamed or linked since. A link
 * put in place of any folder or of the file is refused (Unpinned), never
 * followed. The temp file is made in that same folder, readable by him
 * alone until it has the file's mode, and renamed over the file only after
 * the file is checked once more: the same file (device and inode) with the
 * same bytes. A file gone meanwhile is never made again. What remains is
 * the moment between that last check and the rename, which no process can
 * close for another that takes no lock: a change landing exactly there is
 * replaced.
 *
 * Where neither `/proc/self/fd` nor POSIX `*at` bindings are available,
 * nothing is read or written here (Unpinned "no-proc"), rather than looked
 * up by path.
 */
import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { randomBytes } from "crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { constants as osConstants } from "os";
import { sep } from "path";
import { writeTemp } from "./atomic-file";

/**
 * Why a file couldn't be reached as it was checked: a link where a folder
 * or the file was, the file gone, a different file or different bytes than
 * were read, something that isn't a regular file, or no folder-pinning backend.
 */
export class Unpinned extends Error {
  constructor(readonly why: "link" | "gone" | "changed" | "not-file" | "no-proc") {
    super(`unpinned: ${why}`);
  }
}

/** A folder held open: `at(name)` is a `/proc/self/fd` path on Linux. */
export interface PinnedFolder {
  fd: number;
  at(name: string): string;
}

/** A regular file as it was read: its bytes (at most what was asked for, and one more), its mode, and which file it is. */
export interface FileNow {
  bytes: Buffer;
  mode: number;
  dev: number;
  ino: number;
}

const FOLDER = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
// Non-blocking, so a FIFO put in a file's place can't hang the read: fstat refuses it.
const FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const CREATE_EXCL = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

const ERRNO_CODES = new Map<number, string>(Object.entries(osConstants.errno).map(([k, v]) => [v, k]));

interface DarwinAt {
  openat(dirfd: number, path: ReturnType<typeof ptr>, flags: number, mode: number): number;
  renameat(olddirfd: number, oldpath: ReturnType<typeof ptr>, newdirfd: number, newpath: ReturnType<typeof ptr>): number;
  linkat(fd1: number, path1: ReturnType<typeof ptr>, fd2: number, path2: ReturnType<typeof ptr>, flag: number): number;
  unlinkat(dirfd: number, path: ReturnType<typeof ptr>, flag: number): number;
  errno(): number;
}

let cachedDarwinAt: DarwinAt | null | undefined;

/** macOS POSIX `*at` syscalls from `libSystem.B.dylib`, or null outside macOS / if unavailable. */
function darwinAt(): DarwinAt | null {
  if (cachedDarwinAt !== undefined) return cachedDarwinAt;
  if (process.platform !== "darwin") {
    cachedDarwinAt = null;
    return null;
  }
  try {
    const lib = dlopen("libSystem.B.dylib", {
      // `__openat` is libsystem_kernel's non-variadic 4-arg syscall stub behind `openat(2)`.
      // Using it avoids Apple Silicon ARM64's stack-only variadic ABI when O_CREAT passes `mode`.
      __openat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      renameat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      linkat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      unlinkat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      __error: { args: [], returns: FFIType.ptr },
    });
    cachedDarwinAt = {
      openat: lib.symbols.__openat,
      renameat: lib.symbols.renameat,
      linkat: lib.symbols.linkat,
      unlinkat: lib.symbols.unlinkat,
      errno: () => {
        const p = lib.symbols.__error();
        return p ? read.i32(p, 0) : 0;
      },
    };
  } catch {
    cachedDarwinAt = null;
  }
  return cachedDarwinAt;
}

const hasProcSelfFd = (): boolean => existsSync("/proc/self/fd");

const cstr = (s: string): Buffer => Buffer.from(`${s}\0`);

function errnoError(op: string, num: number): NodeJS.ErrnoException {
  const code = ERRNO_CODES.get(num) ?? `ERRNO_${num}`;
  const err = new Error(`${op} failed: ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  err.errno = num;
  return err;
}

function openDirAt(dirfd: number, name: string): number {
  if (hasProcSelfFd()) return openSync(`/proc/self/fd/${dirfd}/${name}`, FOLDER);
  const sys = darwinAt();
  if (!sys) throw new Unpinned("no-proc");
  const buf = cstr(name);
  const fd = sys.openat(dirfd, ptr(buf), FOLDER, 0);
  if (fd < 0) throw errnoError("openat", sys.errno());
  return fd;
}

function openFileAt(dirfd: number, name: string): number {
  if (hasProcSelfFd()) return openSync(`/proc/self/fd/${dirfd}/${name}`, FILE);
  const sys = darwinAt();
  if (!sys) throw new Unpinned("no-proc");
  const buf = cstr(name);
  const fd = sys.openat(dirfd, ptr(buf), FILE, 0);
  if (fd < 0) throw errnoError("openat", sys.errno());
  return fd;
}

function writeTempIn(folder: PinnedFolder, tmpName: string, text: string, mode: number | null): void {
  if (hasProcSelfFd()) {
    writeTemp(folder.at(tmpName), text, mode);
    return;
  }
  const sys = darwinAt();
  if (!sys) throw new Unpinned("no-proc");
  const buf = cstr(tmpName);
  const fd = sys.openat(folder.fd, ptr(buf), CREATE_EXCL, mode === null ? 0o666 : 0o600);
  if (fd < 0) throw errnoError("openat", sys.errno());
  try {
    writeFileSync(fd, text);
    if (mode !== null) fchmodSync(fd, mode);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function renameInFolder(folder: PinnedFolder, from: string, to: string): void {
  if (hasProcSelfFd()) {
    renameSync(folder.at(from), folder.at(to));
    return;
  }
  const sys = darwinAt();
  if (!sys) throw new Unpinned("no-proc");
  const fromBuf = cstr(from);
  const toBuf = cstr(to);
  if (sys.renameat(folder.fd, ptr(fromBuf), folder.fd, ptr(toBuf)) < 0) throw errnoError("renameat", sys.errno());
}

function linkInFolder(folder: PinnedFolder, from: string, to: string): void {
  if (hasProcSelfFd()) {
    linkSync(folder.at(from), folder.at(to));
    return;
  }
  const sys = darwinAt();
  if (!sys) throw new Unpinned("no-proc");
  const fromBuf = cstr(from);
  const toBuf = cstr(to);
  if (sys.linkat(folder.fd, ptr(fromBuf), folder.fd, ptr(toBuf), 0) < 0) throw errnoError("linkat", sys.errno());
}

function unlinkInFolder(folder: PinnedFolder, name: string, ignoreMissing = false): void {
  if (hasProcSelfFd()) {
    if (ignoreMissing) rmSync(folder.at(name), { force: true });
    else unlinkSync(folder.at(name));
    return;
  }
  const sys = darwinAt();
  if (!sys) throw new Unpinned("no-proc");
  const buf = cstr(name);
  if (sys.unlinkat(folder.fd, ptr(buf), 0) < 0) {
    const num = sys.errno();
    if (ignoreMissing && num === osConstants.errno.ENOENT) return;
    throw errnoError("unlinkat", num);
  }
}

type Step = "opening" | "pinned" | "written";
let race: ((step: Step) => void) | null = null;

/**
 * Test seam: `fn` runs at each step a save takes (before the folders are
 * opened, once they are, and once the temp file is written), where a test
 * puts another process's change.
 */
export function setRaceSeam(fn: ((step: Step) => void) | null): void {
  race = fn;
}

export const canPin = (): boolean => hasProcSelfFd() || darwinAt() !== null;

const unpinnedBy = (err: unknown): Unpinned | null => {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" ? new Unpinned("gone") : code === "ELOOP" || code === "ENOTDIR" ? new Unpinned("link") : null;
};

const plainName = (name: string): boolean => name !== "" && name !== "." && name !== ".." && !name.includes("/");

/**
 * Run `f` with the folder `rel` (its folders' names, in order) under `root`
 * held open. `root` is absolute and has no link in it (a realpath), so each
 * of its folders is opened without following one too.
 */
export function inPinnedFolder<T>(root: string, rel: readonly string[], f: (folder: PinnedFolder) => T): T {
  if (!canPin()) throw new Unpinned("no-proc");
  const names = [...root.split(sep).filter(Boolean), ...rel];
  if (!names.every(plainName)) throw new Unpinned("link");
  race?.("opening");
  let fd = openSync("/", FOLDER);
  try {
    for (const name of names) {
      let next: number;
      try {
        next = openDirAt(fd, name);
      } catch (err) {
        throw unpinnedBy(err) ?? err;
      }
      closeSync(fd);
      fd = next;
    }
    race?.("pinned");
    const held = fd;
    return f({ fd: held, at: (name) => `/proc/self/fd/${held}/${name}` });
  } finally {
    closeSync(fd);
  }
}

/**
 * Open a regular file at absolute `path` without following a symlink at any
 * folder or at the file itself. Returns its open descriptor, or null when
 * any component is a link, missing, not a folder, or pinning isn't available.
 */
export function openPinnedFile(path: string): number | null {
  if (!canPin() || !path.startsWith(sep)) return null;
  const parts = path.split(sep).filter(Boolean);
  const name = parts.pop();
  if (!name || !plainName(name) || !parts.every(plainName)) return null;
  let fd: number;
  try {
    fd = openSync(sep, FOLDER);
  } catch {
    return null;
  }
  try {
    for (const seg of parts) {
      const next = openDirAt(fd, seg);
      closeSync(fd);
      fd = next;
    }
    return openFileAt(fd, name);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Up to `max` bytes of what `fd` holds, from its start. */
function readUpTo(fd: number, max: number): Buffer {
  const buf = Buffer.alloc(max);
  let n = 0;
  while (n < max) {
    const got = readSync(fd, buf, n, max - n, n);
    if (got === 0) break;
    n += got;
  }
  return buf.subarray(0, n);
}

/**
 * The regular file `name` in `folder` as it is now, never through a link:
 * at most `max` bytes and one more, so a caller can tell it is larger.
 * Null when nothing is there.
 */
export function readNow(folder: PinnedFolder, name: string, max: number): FileNow | null {
  if (!plainName(name)) throw new Unpinned("link");
  let fd: number;
  try {
    fd = openFileAt(folder.fd, name);
  } catch (err) {
    const why = unpinnedBy(err);
    if (why?.why === "gone") return null;
    throw why ?? err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Unpinned("not-file");
    return { bytes: readUpTo(fd, max + 1), mode: st.mode & 0o7777, dev: st.dev, ino: st.ino };
  } finally {
    closeSync(fd);
  }
}

/** Whether `name` is still the file `was` read: the same file, holding the same bytes. */
function stillIs(folder: PinnedFolder, name: string, was: FileNow): boolean {
  let now: FileNow | null;
  try {
    now = readNow(folder, name, was.bytes.length);
  } catch (err) {
    if (err instanceof Unpinned) return false;
    throw err;
  }
  return now !== null && now.dev === was.dev && now.ino === was.ino && now.bytes.equals(was.bytes);
}

const tempName = (name: string): string => `.${name}.${randomBytes(6).toString("hex")}.tmp`;

/** Flush the folder, so a rename or a link outlives a power cut; a file system that can't costs only that. */
function syncFolder(folder: PinnedFolder): void {
  try {
    fsyncSync(folder.fd);
  } catch {
    // See above.
  }
}

/**
 * Replace `name` in `folder` with `text`, whole: a temp file beside it,
 * private until it has `was`'s mode, flushed, then renamed over it, but
 * only while `name` is still the file `was` read (Unpinned "changed").
 */
export function replaceIn(folder: PinnedFolder, name: string, text: string, was: FileNow): void {
  const tmp = tempName(name);
  try {
    writeTempIn(folder, tmp, text, was.mode);
    race?.("written");
    if (!stillIs(folder, name, was)) throw new Unpinned("changed");
    renameInFolder(folder, tmp, name);
  } finally {
    unlinkInFolder(folder, tmp, true);
  }
  syncFolder(folder);
}

/**
 * Make `name` in `folder`, holding `text`, with `mode`: written whole
 * beside it, then linked into place, which never replaces a file that
 * appeared meanwhile (Unpinned "changed").
 */
export function createIn(folder: PinnedFolder, name: string, text: string, mode: number): void {
  if (!plainName(name)) throw new Unpinned("link");
  const tmp = tempName(name);
  try {
    writeTempIn(folder, tmp, text, mode);
    race?.("written");
    try {
      linkInFolder(folder, tmp, name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Unpinned("changed");
      throw err;
    }
  } finally {
    unlinkInFolder(folder, tmp, true);
  }
  syncFolder(folder);
}

/** Remove `name` from `folder`, only while it is still the file `was` read (Unpinned "changed"). */
export function removeIn(folder: PinnedFolder, name: string, was: FileNow): void {
  if (!stillIs(folder, name, was)) throw new Unpinned("changed");
  unlinkInFolder(folder, name);
  syncFolder(folder);
}
