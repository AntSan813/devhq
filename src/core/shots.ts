/**
 * A folder workspace's `shots/` (layout.SHOTS_DIR): the pictures and clips
 * its agent saved to show its work, newest first, each captioned by its
 * name. Only a folder workspace has one (S4 ruling 6): a worktree-layout
 * workspace, or a session adopted in a checkout, has none.
 *
 * An agent wrote these files, and the dashboard's origin can type into
 * terminals (#33), so whatever devhq lists or serves from there is fenced
 * in (ruling 7): a plain name directly inside the folder, of a type below,
 * never SVG or anything else; the folder no link to elsewhere, and a file
 * no link that leads out of it.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readlinkSync, realpathSync, statSync } from "fs";
import { dirname, extname, join } from "path";
import { SHOTS_DIR, type Layout } from "./layout";
import { canPin, openPinnedFile } from "./pinned-file";

export type ShotKind = "still" | "clip";

/** What `shots/` may hold, by extension, and the type each is served as. */
export const SHOT_TYPES: Readonly<Record<string, { type: string; kind: ShotKind }>> = {
  ".png": { type: "image/png", kind: "still" },
  ".jpg": { type: "image/jpeg", kind: "still" },
  ".jpeg": { type: "image/jpeg", kind: "still" },
  ".gif": { type: "image/gif", kind: "still" },
  ".webp": { type: "image/webp", kind: "still" },
  ".mp4": { type: "video/mp4", kind: "clip" },
  ".webm": { type: "video/webm", kind: "clip" },
};

export interface Shot {
  /** Its file name in `shots/`. */
  name: string;
  /** Its name without the extension, separators read as spaces: `after-checkout.png` is "after checkout". */
  caption: string;
  kind: ShotKind;
  /** The type it is served as. */
  type: string;
  /** Last written, epoch ms. */
  at: number;
  size: number;
}

/** The file a shot is, once its name and where it leads are checked. */
export interface ShotFile extends Omit<Shot, "caption"> {
  /** Its real path, inside the real `shots/`. */
  path: string;
  ino: number;
}

interface Where {
  dir: string;
  layout: Layout;
  machine: string | null;
}

/** A name a shot may have: one plain file name, not hidden. */
export const isShotName = (name: string): boolean =>
  name.length > 0 && name.length <= 255 && !name.startsWith(".") && !/[/\\\0]/.test(name);

/** What a name says it is, by its extension; null for anything `shots/` may not hold. */
export const shotTypeOf = (name: string): (typeof SHOT_TYPES)[string] | null => SHOT_TYPES[extname(name).toLowerCase()] ?? null;

const captionOf = (name: string): string => name.slice(0, name.length - extname(name).length).replace(/[-_]+/g, " ").trim() || name;

/**
 * The workspace's `shots/` as its real path, or null when it has none: not
 * a folder workspace on this machine, no such folder yet, or one that is a
 * link (to elsewhere, or not a folder at all), which is read as none.
 */
export function shotsFolder(ws: Where): string | null {
  if (ws.layout !== "folder" || ws.machine !== null) return null;
  const dir = join(ws.dir, SHOTS_DIR);
  try {
    if (!lstatSync(dir).isDirectory()) return null;
    const real = realpathSync(dir);
    // The workspace's own folder may be reached through a link of his; its shots/ may not be one.
    return real === join(realpathSync(ws.dir), SHOTS_DIR) ? real : null;
  } catch {
    return null;
  }
}

/**
 * The shot `name` in the real `shots/` folder `folder`, or null when it
 * isn't one: a name that isn't plain, a type `shots/` may not hold, a link
 * that leads out of the folder or to another type, or no file there.
 */
export function shotFile(folder: string, name: string): ShotFile | null {
  const type = isShotName(name) ? shotTypeOf(name) : null;
  if (type === null) return null;
  try {
    const path = realpathSync(join(folder, name));
    if (dirname(path) !== folder || shotTypeOf(path) !== type) return null;
    const st = statSync(path);
    return st.isFile() ? { name, path, ino: st.ino, at: Math.trunc(st.mtimeMs), size: st.size, ...type } : null;
  } catch {
    return null;
  }
}

/**
 * Opens a file devhq checked (its real path `path`, its inode `ino`) and
 * checks the file it opened is that one: a link swapped in, at its last
 * step or at a folder above it, between the look and the open, is refused.
 * Walks every folder from `/` with O_NOFOLLOW (pinned-file.ts) on Linux and
 * macOS; elsewhere falls back to O_NOFOLLOW + inode check.
 * Shots, ticket images (web/) and memory notes (memory-view.ts) are opened
 * through it. The descriptor, or null.
 */
export function openFenced(path: string, ino: number): number | null {
  let fd: number;
  if (canPin() && path.startsWith("/")) {
    const pinned = openPinnedFile(path);
    if (pinned === null) return null;
    fd = pinned;
  } else {
    try {
      fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch {
      return null;
    }
  }
  try {
    const st = fstatSync(fd);
    let opened: string | null = null;
    try {
      opened = readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      opened = null;
    }
    if (st.isFile() && st.ino === ino && (opened === null || opened === path)) return fd;
  } catch {
    // Fall through to closing it.
  }
  closeSync(fd);
  return null;
}

/** The last listing of each `shots/`, by its real path: the folder's inode and mtime then, and when it was read. The latest FOLDERS_KEPT only. */
const listings = new Map<string, { key: string; mtimeMs: number; listedAt: number; shots: Shot[] }>();
const FOLDERS_KEPT = 256;

// A folder's mtime moves in the kernel's ticks, so two files saved in one
// tick leave it as the first made it. A listing read that soon after the
// folder changed may have missed the second, so it isn't kept.
const SETTLED_MS = 1_000;

/**
 * A workspace's shots, newest first; null when it has no `shots/` folder
 * by its layout, and none while
 * its folder is empty or not there yet. Read again only when the folder
 * changed (its mtime): otherwise a page pays a few stats for it.
 */
export function listShots(ws: Where, now = Date.now()): Shot[] | null {
  if (ws.layout !== "folder" || ws.machine !== null) return null;
  const folder = shotsFolder(ws);
  if (folder === null) return [];
  let key: string;
  let mtimeMs: number;
  try {
    const st = statSync(folder);
    key = `${st.ino}:${st.mtimeMs}`;
    mtimeMs = st.mtimeMs;
  } catch {
    return [];
  }
  const kept = listings.get(folder);
  if (kept?.key === key && kept.listedAt - kept.mtimeMs > SETTLED_MS) {
    // Used again: the last to go.
    listings.delete(folder);
    listings.set(folder, kept);
    return kept.shots;
  }
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  const shots = names
    .flatMap((name): Shot[] => {
      const file = shotFile(folder, name);
      return file === null ? [] : [{ name, caption: captionOf(name), kind: file.kind, type: file.type, at: file.at, size: file.size }];
    })
    .sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));
  listings.delete(folder);
  listings.set(folder, { key, mtimeMs, listedAt: now, shots });
  if (listings.size > FOLDERS_KEPT) listings.delete(listings.keys().next().value!);
  return shots;
}

/** Where a page fetches a shot: `GET /shots/<workspace uid>/<name>` (web/shots.ts). */
export const shotUrl = (workspaceUid: string, name: string): string =>
  `/shots/${encodeURIComponent(workspaceUid)}/${encodeURIComponent(name)}`;
