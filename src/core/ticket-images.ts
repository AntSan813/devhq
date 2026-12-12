/**
 * A ticket's images (ruling 8): files, kept under
 * `~/.devhq/tickets/<id>/images/` and copied into each of its workspaces'
 * `.devhq/ticket-images/`, so an agent reads them from disk in its own
 * folder; `ticket_view` lists their paths. There is no table and no agent
 * tool for them, and devhq sends them nowhere (#23).
 *
 * Only images a browser shows safely: PNG, JPEG, GIF and WebP, each checked
 * by its first bytes as well as its name, up to 10 MB. SVG is refused: it
 * can carry script, and devhq's pages serve these files (ruling 7).
 *
 * A workspace's copy mirrors the store: written when it is made, when an
 * agent starts in it, and when an image is added or removed while it
 * exists. Its folder is devhq's own (inside the workspace's state folder),
 * so whatever in it the store doesn't hold is taken out; but an agent can
 * write in its workspace, so `.devhq` and `.devhq/ticket-images` are each
 * checked to be a real folder first, and nothing is written or taken out
 * through a link (ownImagesDir). A copy that fails is logged and never
 * fails what asked for it: the image is in the store, and ticket_view lists
 * the store's file when the agent's workspace has no current copy. A
 * ticket deleted takes its images with it (ticketImagesForgetter).
 *
 * After an image is added or removed, the caller writes the ticket's
 * primers again (primer.ts refreshPrimers), as after a title edit: the
 * primer names the copy when the ticket has images.
 */
import { randomBytes } from "crypto";
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync, type Stats } from "fs";
import { basename, dirname, extname, join } from "path";
import type { Step } from "./all-or-nothing";
import { dbPath } from "./db";
import { stateDir } from "./layout";
import { logWarn, toErrorPayload } from "./logger";
import type { Ticket } from "./tickets";
import { getWorkspaceByDir, listWorkspaces, type Workspace } from "./workspaces";
import { DevhqError } from "../ui";

export const MAX_TICKET_IMAGE_BYTES = 10 * 1024 * 1024;

/** The kinds kept, each by its file extensions and its first bytes. */
const KINDS: readonly { name: string; type: string; exts: readonly string[]; is: (b: Uint8Array) => boolean }[] = [
  { name: "PNG", type: "image/png", exts: [".png"], is: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { name: "JPEG", type: "image/jpeg", exts: [".jpg", ".jpeg"], is: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  { name: "GIF", type: "image/gif", exts: [".gif"], is: (b) => ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a" },
  { name: "WebP", type: "image/webp", exts: [".webp"], is: (b) => ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP" },
];

const startsWith = (b: Uint8Array, prefix: readonly number[]) => prefix.every((byte, i) => b[i] === byte);
const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

export const ACCEPTED_IMAGES = "PNG, JPEG, GIF or WebP";

/** What a kept image's name says it is: its content type, or null for a name no kind has. */
export function imageTypeOf(name: string): string | null {
  const ext = extname(name).toLowerCase();
  return KINDS.find((k) => k.exts.includes(ext))?.type ?? null;
}

/**
 * Why `bytes` named `name` can't be a ticket's image, or null when it can.
 * `size` is the file's, which `bytes` holds all of unless it is too big to
 * be kept: what is past the limit is never read. Pure.
 */
export function imageRefusal(name: string, bytes: Uint8Array, size = bytes.length): string | null {
  const ext = extname(name).toLowerCase();
  if (ext === ".svg") return `${basename(name)} is an SVG, which devhq refuses: one can carry script, and devhq's pages show these images. Save it as a PNG.`;
  const kind = KINDS.find((k) => k.exts.includes(ext));
  if (!kind) return `${basename(name)} isn't an image devhq keeps: it takes ${ACCEPTED_IMAGES}.`;
  if (size === 0) return `${basename(name)} is empty.`;
  if (size > MAX_TICKET_IMAGE_BYTES) return `${basename(name)} is ${(size / 1024 / 1024).toFixed(1)} MB, over the 10 MB devhq keeps.`;
  if (!kind.is(bytes)) {
    const actually = KINDS.find((k) => k.is(bytes));
    return `${basename(name)} isn't a ${kind.name}: ${actually ? `its bytes are a ${actually.name}'s. Name it ${basename(name, extname(name))}${actually.exts[0]}.` : `its bytes are no ${ACCEPTED_IMAGES}.`}`;
  }
  return null;
}

/** Throw imageRefusal's reason, when there is one, as the refusal devhq gives. */
export function refuseUnkeepable(name: string, bytes: Uint8Array, size = bytes.length): void {
  const refused = imageRefusal(name, bytes, size);
  if (refused) throw new DevhqError(refused, "IMAGE_REFUSED", { hint: `devhq keeps a ticket's ${ACCEPTED_IMAGES} images, up to 10 MB each.` });
}

/**
 * The name a file is kept under: its own, with anything that could leave
 * the folder or trouble a shell made a hyphen, at most 100 characters with
 * its extension kept. Pure.
 */
export function safeImageName(name: string): string {
  const ext = extname(basename(name)).replace(/[^A-Za-z0-9.]/g, "");
  const stem = basename(name, extname(name))
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[.-]+/, "")
    .slice(0, 100 - ext.length);
  return `${stem || "image"}${ext}`;
}

/**
 * `wanted`, or `<stem>-2<ext>` and so on when a kept image has that name.
 * Compared without case, since `shot.png` and `SHOT.png` are one file on a
 * typical macOS volume. Pure.
 */
export function freeName(wanted: string, taken: readonly string[]): string {
  const used = new Set(taken.map((t) => t.toLowerCase()));
  if (!used.has(wanted.toLowerCase())) return wanted;
  const ext = extname(wanted);
  const stem = wanted.slice(0, wanted.length - ext.length);
  for (let n = 2; ; n++) {
    const candidate = `${stem}-${n}${ext}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

// ── The store ───────────────────────────────────────────────────────────────

/** How long a file being written is taken to be in flight: a copy of 10 MB takes far less. */
const IN_FLIGHT_MS = 60_000;

/** A hidden name in `dir` for a file being written, which no listing or mirror counts. */
const tmpBeside = (dir: string, what: string): string => join(dir, `.${what}.${randomBytes(6).toString("hex")}.tmp`);
const isTmp = (name: string): boolean => name.startsWith(".") && name.endsWith(".tmp");

/** Where devhq keeps a ticket's images: beside the ledger whose ticket it is (`~/.devhq/tickets/<id>/images/`). */
export const ticketImagesDir = (ticketId: number): string => join(dirname(dbPath()), "tickets", String(ticketId), "images");

/** Where a workspace holds its copy: inside its state folder, so in no repo and in every layout. */
export const workspaceImagesDir = (wsDir: string): string => join(stateDir(wsDir), "ticket-images");

export interface TicketImage {
  name: string;
  /** Its file: the store's, or, where ticketImagesFor says, its workspace's copy. */
  path: string;
  bytes: number;
  type: string;
}

/** A ticket's images, by name. */
export function listTicketImages(ticketId: number): TicketImage[] {
  const dir = ticketImagesDir(ticketId);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => !name.startsWith(".") && imageTypeOf(name) !== null)
    .sort()
    .flatMap((name) => {
      const path = join(dir, name);
      const stat = statSync(path, { throwIfNoEntry: false });
      return stat?.isFile() ? [{ name, path, bytes: stat.size, type: imageTypeOf(name)! }] : [];
    });
}

/** The live workspaces on this machine that hold `ticketId`, whose copies devhq writes. */
const localWorkspacesOf = (ticketId: number): Workspace[] => listWorkspaces().filter((w) => w.ticket_id === ticketId && w.machine === null);

const lstatOrNull = (path: string): Stats | null => lstatSync(path, { throwIfNoEntry: false }) ?? null;

/**
 * A copy that is the store's image as it is now: a file (never a link),
 * its size, written since the image was (a name taken off and added again
 * is a new image). Cheap: what ticket_view lists is never read whole.
 */
function isCurrentCopy(image: TicketImage, copy: string): boolean {
  const kept = lstatOrNull(image.path);
  const there = lstatOrNull(copy);
  return !!kept && !!there && there.isFile() && there.size === kept.size && there.mtimeMs >= kept.mtimeMs;
}

/**
 * A ticket's images as an agent reads them: each the copy in the agent's
 * own workspace (`here`) when it is that ticket's, on this machine, and the
 * copy is current; else the store's file. Never another workspace's copy,
 * which is outside the agent's folder. With no workspace asking (`here`
 * left out: the command line outside one), the copy in the ticket's one
 * workspace here, when it has exactly one. An agent reads inside its own
 * folder without asking; a harness may ask before it reads from ~/.devhq.
 */
export function ticketImagesFor(ticketId: number, here?: Pick<Workspace, "dir" | "ticket_id" | "machine"> | null): TicketImage[] {
  const holding = here === undefined ? localWorkspacesOf(ticketId) : here !== null && here.ticket_id === ticketId && here.machine === null ? [here] : [];
  const copies = holding.length === 1 ? ownImagesDirOrNull(holding[0]!.dir) : null;
  return listTicketImages(ticketId).map((image) => {
    const copy = copies && join(copies, image.name);
    return copy && isCurrentCopy(image, copy) ? { ...image, path: copy } : image;
  });
}

/**
 * Keep `bytes` as an image of `ticket`, under its own name made safe (and
 * free: `shot-2.png` beside a `shot.png`), refusing what imageRefusal
 * refuses; then copy it into each of its workspaces. Never replaces a kept
 * image, even one added at the same moment under the same name.
 */
export function addTicketImage(ticket: Ticket, file: { name: string; bytes: Uint8Array }): { image: TicketImage; copiedTo: string[] } {
  refuseUnkeepable(file.name, file.bytes);
  const dir = ticketImagesDir(ticket.id);
  mkdirSync(dir, { recursive: true });
  // Written whole beside its place, then linked in under a free name: a link
  // never replaces what is there, so a second add that picked the same name
  // takes the next one instead.
  const tmp = tmpBeside(dir, "image");
  writeFileSync(tmp, file.bytes, { flag: "wx" });
  let name = safeImageName(file.name);
  try {
    for (;;) {
      name = freeName(name, readdirSync(dir));
      try {
        linkSync(tmp, join(dir, name));
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
  } finally {
    rmSync(tmp, { force: true });
  }
  const image = listTicketImages(ticket.id).find((i) => i.name === name)!;
  return { image, copiedTo: copyIntoWorkspaces(ticket.id) };
}

/** Take the image `name` off `ticket`, and out of its workspaces' copies. */
export function removeTicketImage(ticket: Ticket, name: string): { removed: TicketImage; removedFrom: string[] } {
  const images = listTicketImages(ticket.id);
  const removed = images.find((i) => i.name === name);
  if (!removed) {
    throw new DevhqError(`${ticket.slug} has no image named ${name}.`, "IMAGE_NOT_FOUND", {
      hint: images.length === 0 ? `It has no images.` : `Its images: ${images.map((i) => i.name).join(", ")}.`,
    });
  }
  rmSync(removed.path, { force: true });
  try {
    // Only once it is empty: an image added meanwhile is there to stay.
    rmdirSync(ticketImagesDir(ticket.id));
  } catch {
    // Not empty, or gone already.
  }
  return { removed, removedFrom: copyIntoWorkspaces(ticket.id) };
}

// ── A workspace's copy ──────────────────────────────────────────────────────

/**
 * The workspace's copy folder, when it is devhq's own to write in and take
 * out of: its `.devhq` and `.devhq/ticket-images` each a real folder, or
 * not there yet (`exists` false), never a link, whose target would get the
 * writes and the deletes, and never a file. Throws naming what is in the
 * way instead.
 */
function ownImagesDir(wsDir: string): { dir: string; exists: boolean } {
  const dir = workspaceImagesDir(wsDir);
  for (const path of [stateDir(wsDir), dir]) {
    const stat = lstatOrNull(path);
    if (stat === null) return { dir, exists: false };
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new DevhqError(`${path} isn't a folder of devhq's own (it is ${stat.isSymbolicLink() ? `a link to ${readlinkSync(path)}` : "a file"}), so devhq copies no ticket images into it and takes nothing out of it.`, "IMAGES_FOLDER_IN_THE_WAY", {
        hint: `Move it aside; devhq writes the copy again at the next start, or image added.`,
      });
    }
  }
  return { dir, exists: true };
}

/** The copy folder when it is there and devhq's own, else null. Reads only. */
function ownImagesDirOrNull(wsDir: string): string | null {
  try {
    const own = ownImagesDir(wsDir);
    return own.exists ? own.dir : null;
  } catch {
    return null;
  }
}

/** The copy holds the image's bytes already: a file, not a link. */
const sameFile = (image: string, copy: string): boolean => {
  const kept = lstatOrNull(image);
  const there = lstatOrNull(copy);
  return !!kept && !!there && there.isFile() && kept.size === there.size && readFileSync(image).equals(readFileSync(copy));
};

/**
 * Make the workspace at `wsDir`'s copy of `ticketId`'s images match the
 * store: each written whole when it is missing or different, anything else
 * in the folder taken out, and the folder gone when there are none.
 * Returns whether it changed anything. Throws what the file system does,
 * and when the folder isn't devhq's own (ownImagesDir).
 */
export function mirrorTicketImages(ticketId: number, wsDir: string): boolean {
  const images = listTicketImages(ticketId);
  const { dir, exists } = ownImagesDir(wsDir);
  if (images.length === 0) {
    if (!exists) return false;
    // A real folder: a link inside it is taken out as a link, never followed.
    rmSync(dir, { recursive: true, force: true });
    return true;
  }
  let changed = false;
  mkdirSync(dir, { recursive: true });
  for (const image of images) {
    const copy = join(dir, image.name);
    if (sameFile(image.path, copy)) continue;
    // Whatever else has its name (a folder, a link) goes first: rename can't replace a folder.
    const there = lstatOrNull(copy);
    if (there !== null && !there.isFile()) rmSync(copy, { recursive: true, force: true });
    // Copied beside it and renamed into place, so an agent reading it never sees half.
    const tmp = tmpBeside(dir, image.name);
    try {
      copyFileSync(image.path, tmp);
      renameSync(tmp, copy);
    } finally {
      rmSync(tmp, { force: true });
    }
    changed = true;
  }
  const kept = new Set(images.map((i) => i.name));
  // Another mirror's file in flight aside; one older than that was left by a mirror that died.
  const inFlight = (name: string) => isTmp(name) && Date.now() - (lstatOrNull(join(dir, name))?.mtimeMs ?? 0) < IN_FLIGHT_MS;
  for (const name of readdirSync(dir).filter((n) => !kept.has(n) && !inFlight(n))) {
    rmSync(join(dir, name), { recursive: true, force: true });
    changed = true;
  }
  return changed;
}

/** mirrorTicketImages, logged and never thrown: whatever asked has already happened. */
function mirrorQuietly(ticketId: number, wsDir: string): boolean {
  try {
    return mirrorTicketImages(ticketId, wsDir);
  } catch (err) {
    logWarn("core", "ticket_images_copy_failed", { ticket: ticketId, dir: wsDir, ...toErrorPayload(err) });
    return false;
  }
}

/** Mirror into every live workspace of the ticket on this machine; the folders whose copy changed. */
function copyIntoWorkspaces(ticketId: number): string[] {
  return localWorkspacesOf(ticketId).filter((ws) => existsSync(ws.dir) && mirrorQuietly(ticketId, ws.dir)).map((ws) => ws.dir);
}

/** The images of the workspace `ws`'s ticket, mirrored into it (at a start, under its lock). Never throws. */
export function copyTicketImagesInto(ws: Pick<Workspace, "dir" | "ticket_id" | "machine">): void {
  if (ws.ticket_id === null || ws.machine !== null) return;
  mirrorQuietly(ws.ticket_id, ws.dir);
}

/**
 * What deleting the ticket `ticketId` takes with it, to call once its row
 * is gone: its store, and the copy in each of its workspaces here (asked
 * now, while the ledger still says which: the delete leaves them holding
 * no ticket). Logged, never thrown.
 */
export function ticketImagesForgetter(ticketId: number): () => void {
  const dirs = localWorkspacesOf(ticketId).map((ws) => ws.dir);
  return () => {
    try {
      rmSync(dirname(ticketImagesDir(ticketId)), { recursive: true, force: true });
    } catch (err) {
      logWarn("core", "ticket_images_forget_failed", { ticket: ticketId, ...toErrorPayload(err) });
    }
    for (const dir of dirs.filter((d) => existsSync(d))) mirrorQuietly(ticketId, dir);
  };
}

/**
 * The all-or-nothing step of a workspace's create that copies its ticket's
 * images in, as the ledger has the workspace by then; its undo takes the
 * copy out again.
 */
export function ticketImagesStep(dir: string): Step {
  return {
    name: "copy the ticket's images",
    run: () => {
      const ws = getWorkspaceByDir(dir);
      if (ws) copyTicketImagesInto(ws);
    },
    undo: () => {
      const own = ownImagesDirOrNull(dir);
      if (own !== null) rmSync(own, { recursive: true, force: true });
    },
  };
}
