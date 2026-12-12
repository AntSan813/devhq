/**
 * A file read and written through the folder it was checked in, never
 * through its path looked up again. The page editors (project-files.ts)
 * write into his repos, where another process (an agent, git, an editor)
 * may change anything between devhq's check and its write; a path looked
 * up again after the check could by then lead through a link anywhere.
 *
 * So every folder from `/` down is opened without following a link, each
 * through the one above it: Linux's `/proc/self/fd/<fd>/<name>` looks a
 * name up in the folder the descriptor holds, as `openat` does, whatever
 * has been renamed or linked since. A link put in place of any folder or
 * of the file is refused (Unpinned), never followed. The temp file is made
 * in that same folder, readable by him alone until it has the file's mode,
 * and renamed over the file only after the file is checked once more: the
 * same file (device and inode) with the same bytes. A file gone meanwhile
 * is never made again. What remains is the moment between that last check
 * and the rename, which no process can close for another that takes no
 * lock: a change landing exactly there is replaced.
 *
 * Linux only. Where `/proc/self/fd` isn't there, nothing is read or
 * written here (Unpinned "no-proc"), rather than looked up by path.
 */
import { randomBytes } from "crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, openSync, readSync, renameSync, rmSync, unlinkSync } from "fs";
import { sep } from "path";
import { writeTemp } from "./atomic-file";

/**
 * Why a file couldn't be reached as it was checked: a link where a folder
 * or the file was, the file gone, a different file or different bytes than
 * were read, something that isn't a regular file, or no /proc/self/fd.
 */
export class Unpinned extends Error {
  constructor(readonly why: "link" | "gone" | "changed" | "not-file" | "no-proc") {
    super(`unpinned: ${why}`);
  }
}

/** A folder held open: `at(name)` is a path that looks `name` up in it and nowhere else. */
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

export const canPin = (): boolean => existsSync("/proc/self/fd");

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
        next = openSync(`/proc/self/fd/${fd}/${name}`, FOLDER);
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
    fd = openSync(folder.at(name), FILE);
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
  const tmp = folder.at(tempName(name));
  try {
    writeTemp(tmp, text, was.mode);
    race?.("written");
    if (!stillIs(folder, name, was)) throw new Unpinned("changed");
    renameSync(tmp, folder.at(name));
  } finally {
    rmSync(tmp, { force: true });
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
  const tmp = folder.at(tempName(name));
  try {
    writeTemp(tmp, text, mode);
    race?.("written");
    try {
      linkSync(tmp, folder.at(name));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Unpinned("changed");
      throw err;
    }
  } finally {
    rmSync(tmp, { force: true });
  }
  syncFolder(folder);
}

/** Remove `name` from `folder`, only while it is still the file `was` read (Unpinned "changed"). */
export function removeIn(folder: PinnedFolder, name: string, was: FileNow): void {
  if (!stillIs(folder, name, was)) throw new Unpinned("changed");
  unlinkSync(folder.at(name));
  syncFolder(folder);
}
