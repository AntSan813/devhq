/**
 * A file written whole or not at all: a reader, or a write that fails
 * partway (a full disk, a crash), finds the old file or the new one, never
 * half of either. writeFileSync over the file truncates it first, so a write
 * that failed after that left it empty.
 */
import { closeSync, existsSync, fchmodSync, fsyncSync, openSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { randomBytes } from "crypto";
import { basename, dirname, join } from "path";

/**
 * Write `text` over `path` whole: into a new file beside it (so the rename
 * stays on one file system), flushed to disk, then renamed into place. It
 * keeps the file's mode; a new file gets the mode writeFileSync would give
 * it. A symlink is followed, so the link stays and its target changes.
 */
export function writeFileAtomically(path: string, text: string): void {
  const real = existsSync(path) ? realpathSync(path) : path;
  const mode = existsSync(real) ? statSync(real).mode & 0o7777 : null;
  const folder = dirname(real);
  // A name nobody could have planted a link at, which wx refuses to follow anyway.
  const tmp = join(folder, `.${basename(real)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeTemp(tmp, text, mode);
    renameSync(tmp, real);
  } finally {
    rmSync(tmp, { force: true });
  }
  syncFolder(folder);
}

/**
 * Make the temp file `tmp` (never one already there, nor through a link)
 * holding `text`, flushed, with `mode`. Until it has that mode only he can
 * read it, so a private file's new text is never readable by others on the
 * way. With no mode (a new file) it is made as writeFileSync would make it.
 */
export function writeTemp(tmp: string, text: string, mode: number | null): void {
  const fd = openSync(tmp, "wx", mode === null ? 0o666 : 0o600);
  try {
    writeFileSync(fd, text);
    if (mode !== null) fchmodSync(fd, mode);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Flush the folder, so the rename itself outlives a power cut. The file is
 * already in place: a file system that can't flush a folder (some refuse)
 * costs only that, so it is not an error.
 */
function syncFolder(folder: string): void {
  let fd: number;
  try {
    fd = openSync(folder, "r");
  } catch {
    return;
  }
  try {
    fsyncSync(fd);
  } catch {
    // See above.
  } finally {
    closeSync(fd);
  }
}
