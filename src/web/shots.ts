/**
 * `GET /shots/<workspace uid>/<name>`: one picture or clip from a folder
 * workspace's `shots/` (core/shots.ts), for the Finished card.
 * An agent wrote it, so it is served fenced (S4 ruling 7): only a file
 * directly inside that `shots/`, its real path checked again on the file
 * devhq opened, of the types shots.ts allows and so never SVG; each
 * response sandboxed with no source of its own (`default-src 'none';
 * sandbox`) and never sniffed into another type. A clip answers byte
 * ranges, which a phone's player asks for.
 */
import { closeSync, fstatSync, readlinkSync, readSync } from "fs";
import { join } from "path";
import { isShotName, openFenced, shotFile, shotsFolder, shotTypeOf } from "../core/shots";
import { getWorkspaceByUid } from "../core/workspaces";

export const SHOT_CSP = "default-src 'none'; sandbox";

/** What a refused or missing shot answers with: the fence's headers, no body worth rendering. */
export const FENCE = { "content-security-policy": SHOT_CSP, "x-content-type-options": "nosniff", "cache-control": "no-store" };

const said = (status: number, text: string) => new Response(text, { status, headers: { ...FENCE, "content-type": "text/plain; charset=utf-8" } });
const notFound = () => said(404, "No such shot.");
const refused = () => said(403, "devhq serves only pictures and clips (png, jpg, gif, webp, mp4, webm) from inside a workspace's shots/.");

/** A single byte range of a file of `size` bytes, as `Range: bytes=…` asks: null for the whole file, "bad" for one it can't give. */
function rangeOf(header: string | null, size: number): { start: number; end: number } | null | "bad" {
  if (header === null) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  // Several ranges, or another unit: the whole file, as a server may answer.
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    return suffix === 0 || size === 0 ? "bad" : { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  return start >= size || end < start ? "bad" : { start, end };
}

const CHUNK = 256 * 1024;

/** The bytes from `start` to `end` of an open file, read as they are sent; the file is closed when they are, or the client goes. */
function bytesOf(fd: number, start: number, end: number): ReadableStream<Uint8Array> {
  let at = start;
  let open = true;
  const close = () => {
    if (open) closeSync(fd);
    open = false;
  };
  return new ReadableStream({
    pull(controller) {
      const want = Math.min(CHUNK, end + 1 - at);
      if (want <= 0) {
        close();
        controller.close();
        return;
      }
      const buf = new Uint8Array(want);
      const got = readSync(fd, buf, 0, want, at);
      if (got === 0) {
        close();
        controller.close();
        return;
      }
      at += got;
      controller.enqueue(got === want ? buf : buf.subarray(0, got));
    },
    cancel: close,
  });
}

/** The answer for a shot of the workspace `uid`, named `name` (both decoded). */
export function shotResponse(req: Request, uid: string, name: string): Response {
  if (!isShotName(name) || shotTypeOf(name) === null) return refused();
  const ws = getWorkspaceByUid(uid);
  if (!ws || ws.removed_at !== null) return notFound();
  const folder = shotsFolder(ws);
  if (folder === null) return notFound();
  const file = shotFile(folder, name);
  if (file === null) {
    // There, but a link that leads out, or to another type: refused, not missing.
    try {
      readlinkSync(join(folder, name));
      return refused();
    } catch {
      return notFound();
    }
  }
  return fencedFile(req, file) ?? refused();
}

/**
 * A file devhq checked is one it may serve (its real path inside its own
 * folder, of an allowed type), answered fenced: opened again and checked to
 * be that file, sandboxed with no source of its own, never sniffed, with
 * byte ranges. Null when the file opened isn't the one checked. Shots and
 * ticket images (web/ticket.ts) are served through it.
 */
export function fencedFile(req: Request, file: { path: string; ino: number; type: string; at: number }): Response | null {
  const fd = openFenced(file.path, file.ino);
  if (fd === null) return null;
  const size = fstatSync(fd).size;
  const etag = `"${file.ino.toString(36)}-${size.toString(36)}-${file.at.toString(36)}"`;
  const headers: Record<string, string> = {
    ...FENCE,
    "content-type": file.type,
    "cache-control": "private, no-cache",
    "cross-origin-resource-policy": "same-origin",
    "accept-ranges": "bytes",
    etag,
  };
  if (req.headers.get("if-none-match") === etag) {
    closeSync(fd);
    return new Response(null, { status: 304, headers });
  }
  const range = rangeOf(req.headers.get("range"), size);
  if (range === "bad") {
    closeSync(fd);
    return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${size}` } });
  }
  const { start, end } = range ?? { start: 0, end: size - 1 };
  const length = Math.max(0, end + 1 - start);
  const status = range === null ? 200 : 206;
  const sent = { ...headers, "content-length": String(length), ...(range === null ? {} : { "content-range": `bytes ${start}-${end}/${size}` }) };
  if (req.method === "HEAD" || length === 0) {
    closeSync(fd);
    return new Response(null, { status, headers: sent });
  }
  return new Response(bytesOf(fd, start, end), { status, headers: sent });
}

const SHOT_PATH = /^\/shots\/([^/]+)\/([^/]+)$/;

/** The route: a GET or HEAD of `/shots/<uid>/<name>`, or null for any other path. */
export function shotRoute(req: Request, path: string): Response | null {
  const m = SHOT_PATH.exec(path);
  if (!m) return null;
  let uid: string;
  let name: string;
  try {
    uid = decodeURIComponent(m[1]!);
    name = decodeURIComponent(m[2]!);
  } catch {
    return refused();
  }
  return shotResponse(req, uid, name);
}
