/**
 * Read-only file preview for the Side Panel's file drawer
 * (`GET /chrome/file`, `GET /chrome/file/raw`): a path an agent mentioned,
 * resolved, confined, and read for display.
 *
 * A file is served only when all of these hold:
 * - Its path, as asked and as resolved through every symlink, is inside an
 *   allowed root: a registered project's checkout, a home-machine
 *   workspace, a home-machine live session's folder, the Canvas feedback
 *   folder, or an opt-in directory listed in `preview_roots` in
 *   `~/.devhq/config.yaml`.
 * - Neither path names a secret (`.env*`, keys, credentials, `~/.ssh`…),
 *   whichever root it is in.
 * - The file opened is the one checked (no symlink swapped in between).
 *
 * Text comes back as a window of lines around the asked-for line when the
 * file is large, so a huge log opens at once; images are only described
 * here and their bytes served fenced by the raw route.
 */
import { closeSync, fstatSync, lstatSync, readSync, realpathSync, statSync } from "fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "path";
import type { ChromeSessionSummary } from "./chrome-protocol";
import { feedbackRootDir } from "./chrome-feedback";
import { pathsOf } from "./layout";
import { homeDir } from "./paths";
import { listProjects } from "./registry";
import { openFenced } from "./shots";
import { loadUserConfig } from "./user-config";
import { listWorkspaces } from "./workspaces";

/** Files up to this size come back whole. */
export const PREVIEW_WHOLE_BYTES = 250 * 1024;
/** `full=1` reads whole files up to this size; larger ones are always windowed. */
export const PREVIEW_FULL_MAX_BYTES = 1024 * 1024;
/** Lines shown either side of the target in a windowed file. */
export const PREVIEW_WINDOW_LINES = 250;
const SNIFF_BYTES = 8 * 1024;
const READ_CHUNK = 64 * 1024;

export const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

const LANGUAGE: Record<string, string> = {
  ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript",
  ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
  ".json": "json", ".jsonc": "json", ".md": "markdown", ".mdx": "markdown",
  ".yaml": "yaml", ".yml": "yaml", ".toml": "toml", ".css": "css", ".scss": "css",
  ".html": "html", ".htm": "html", ".xml": "xml", ".svg": "xml", ".py": "python", ".rb": "ruby",
  ".go": "go", ".rs": "rust", ".sh": "shell", ".bash": "shell", ".zsh": "shell", ".sql": "sql",
};

/** Secret files by base name: refused in every root. `.env.example`-style templates are fine. */
const SECRET_NAMES: RegExp[] = [
  /^\.env$/,
  /^\.env\.(?!(?:example|sample|template)$).+$/,
  /^chrome-token$/,
  /\.(?:pem|key|p12|pfx|kdbx)$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)/,
  /\.secret/i,
  /^credentials\.json$/,
  /^service-account.*\.json$/,
  /^\.(?:npmrc|netrc|pgpass|git-credentials|claude\.json)$/,
];
/** Secret folders (and the files `.git/config`, which can hold a token in a remote URL) by place in the path. */
const SECRET_PLACES = ["/.ssh/", "/.aws/", "/.gnupg/", "/.kube/", "/.config/gh/", "/.docker/config.json/", "/.git/config/"];

/** Whether `path` (as asked or resolved) names a file that is never previewed. */
export function isSecretPath(path: string): boolean {
  const probe = `${path}/`;
  return SECRET_NAMES.some((re) => re.test(basename(path))) || SECRET_PLACES.some((place) => probe.includes(place));
}

/** A session as the preview needs it. */
export type PreviewSession = Pick<ChromeSessionSummary, "key" | "folder" | "isHome" | "machine">;

export interface FilePreviewContext {
  home: string;
  /** Every allowed root, absolute (resolved through symlinks or not). */
  roots: string[];
  /** Checkouts a bare relative path may be found in, nearest-first is not implied. */
  repos: string[];
  sessions: readonly PreviewSession[];
  /** The hub's own working folder: tried first for a relative path with no session. */
  hubCwd: string;
  /** Opt-in preview_roots displayed relative to `~` instead of stripped to bare filenames. */
  homeRoots?: string[];
}

const expandConfiguredRoot = (entry: string, home: string): string => {
  if (entry === "~") return home;
  if (entry.startsWith("~/")) return join(home, entry.slice(2));
  return entry;
};

/** A folder at or above the home folder (`~`, `/home`, `/`): too broad to be a root. */
const coversHome = (dir: string, home: string) => dir === "/" || home === dir || home.startsWith(`${dir}/`);

const realOrNull = (p: string): string | null => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};

/**
 * Whether `dir` (and, when it exists on disk, its canonical symlink target) is
 * an absolute path narrower than both lexical and canonical `home`. Prevents a
 * symlink root like `~/link -> /` or `/proc/self/root` from widening preview scope.
 */
function isSafeRoot(dir: string, resolvedHome: string, realHome: string): boolean {
  if (!isAbsolute(dir)) return false;
  const resolved = resolve(dir);
  if (coversHome(resolved, resolvedHome) || coversHome(resolved, realHome)) return false;
  const real = realOrNull(resolved);
  if (real !== null && (coversHome(real, resolvedHome) || coversHome(real, realHome))) return false;
  return true;
}

/** The roots and checkouts the registry and live sessions allow right now. */
export function filePreviewContext(sessions: readonly PreviewSession[], hubCwd = process.cwd()): FilePreviewContext {
  const home = homeDir();
  const resolvedHome = resolve(home);
  const realHome = realOrNull(resolvedHome) ?? resolvedHome;
  const projectRepos = Object.values(listProjects()).map((p) => p.repo);
  const workspaces = listWorkspaces().filter((w) => w.machine === null);
  const wsPaths = workspaces.flatMap((w) => {
    try {
      return [pathsOf(w)];
    } catch {
      return [];
    }
  });
  const sessionFolders = sessions.filter((s) => s.isHome === true && s.folder).map((s) => s.folder);
  const configuredRoots = loadUserConfig()
    .preview_roots.map((entry) => expandConfiguredRoot(entry, home))
    .filter((d) => isSafeRoot(d, resolvedHome, realHome))
    .map((d) => resolve(d));
  const roots = [
    ...projectRepos,
    ...wsPaths.map((p) => p.root),
    ...sessionFolders,
    feedbackRootDir(),
    ...configuredRoots,
  ].filter((d) => isSafeRoot(d, resolvedHome, realHome));
  return {
    home,
    roots: [...new Set(roots.map((d) => resolve(d)))],
    repos: [...new Set([...projectRepos, ...wsPaths.flatMap((p) => p.repos)])],
    sessions,
    hubCwd,
    homeRoots: [...new Set(configuredRoots)],
  };
}

export interface FilePreviewRequest {
  path: string;
  /** Folder a relative path is resolved against; wins over `session`. */
  base?: string | null;
  /** Session key whose folder a relative path is resolved against. */
  session?: string | null;
  line?: number | null;
  endLine?: number | null;
  full?: boolean;
}

export type FilePreviewCode =
  | "USAGE"
  | "NOT_FOUND"
  | "OUTSIDE_ROOTS"
  | "SECRET"
  | "REMOTE_HOST"
  | "AMBIGUOUS"
  | "NOT_A_FILE"
  | "NOT_AN_IMAGE";

export interface FilePreviewError {
  ok: false;
  status: number;
  code: FilePreviewCode;
  error: string;
}

const fail = (status: number, code: FilePreviewCode, error: string): FilePreviewError => ({ ok: false, status, code, error });
const OUTSIDE = () => fail(403, "OUTSIDE_ROOTS", "Path is outside allowed workspace roots");
const SECRET = () => fail(403, "SECRET", "This file may hold secrets, so devhq never previews it.");

interface LocatedFile {
  ok: true;
  /** The file's real path. */
  real: string;
  ino: number;
  size: number;
  mtimeMs: number;
  displayPath: string;
}

const exists = (p: string): boolean => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/** `~/…` and `file://…` forms, and a stray `#L…`, reduced to a plain path. */
function plainPath(raw: string, home: string): string {
  let p = raw.trim();
  if (p.startsWith("file://")) {
    p = p.slice("file://".length);
    try {
      p = decodeURIComponent(p);
    } catch {
      // Keep it as written.
    }
  }
  p = p.replace(/#L\d+(?:-L?\d+)?$/, "");
  return /^~(?=$|\/)/.test(p) ? home + p.slice(1) : p;
}

/** The absolute path `req.path` names, or why it names none. */
function resolveTarget(req: FilePreviewRequest, ctx: FilePreviewContext): string | FilePreviewError {
  const p = plainPath(req.path, ctx.home);
  if (!p || p.includes("\0")) return fail(400, "USAGE", "No file path given.");

  const session = req.session ? (ctx.sessions.find((s) => s.key === req.session) ?? null) : null;
  const remote = session !== null && session.isHome === false;
  const remoteNote = () =>
    fail(
      422,
      "REMOTE_HOST",
      `Session runs on remote host ${session?.machine ?? "(unknown)"}; local file preview only reads this machine's files.`,
    );

  if (isAbsolute(p)) {
    if (remote && !exists(p)) return remoteNote();
    return resolve(p);
  }
  const base = req.base && isAbsolute(req.base) ? req.base : (session?.folder ?? null);
  if (base) {
    const full = resolve(base, p);
    if (remote && !exists(full)) return remoteNote();
    return full;
  }
  const cwdHit = resolve(ctx.hubCwd, p);
  if (exists(cwdHit) && ctx.roots.some((r) => within(cwdHit, r))) return cwdHit;
  const hits = [...new Set(ctx.repos.map((r) => resolve(r, p)).filter(exists))];
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) {
    return fail(409, "AMBIGUOUS", `${p} exists in ${hits.length} checkouts; open it from a session so devhq knows which one.`);
  }
  return fail(404, "NOT_FOUND", `${p} was not found in any registered project.`);
}

/** Show a path relative to the innermost checkout or workspace it is in, else under `~`, else absolute. */
function displayPathOf(real: string, ctx: FilePreviewContext): string {
  const sessionDirs = new Set(ctx.sessions.map((s) => s.folder));
  const homeOnly = new Set(
    ctx.homeRoots ?? ctx.roots.filter((r) => !ctx.repos.includes(r) && !sessionDirs.has(r)),
  );
  const owner = [...ctx.repos, ...ctx.roots.filter((r) => !homeOnly.has(r))]
    .map((r) => realOrNull(r) ?? r)
    .filter((r) => real !== r && within(real, r))
    .sort((a, b) => b.length - a.length)[0];
  if (owner) return relative(owner, real);
  const realHome = realOrNull(ctx.home) ?? ctx.home;
  return within(real, realHome) ? `~/${relative(realHome, real)}` : real;
}

/**
 * Find, confine, and vet the file `req` names. Checked before anything is
 * read: the asked-for path for secrets and roots (so a missing file outside
 * the roots answers 403, never revealing whether it exists), then the real
 * path for both again (so a symlink cannot lead out or to a secret).
 */
export function locatePreviewFile(req: FilePreviewRequest, ctx: FilePreviewContext): LocatedFile | FilePreviewError {
  const target = resolveTarget(req, ctx);
  if (typeof target !== "string") return target;
  if (isSecretPath(target)) return SECRET();
  const resolvedHome = resolve(ctx.home);
  const realHome = realOrNull(resolvedHome) ?? resolvedHome;
  const safeRoots = ctx.roots.filter((r) => isSafeRoot(r, resolvedHome, realHome)).map((r) => resolve(r));
  const realRoots = safeRoots
    .map(realOrNull)
    .filter((r): r is string => r !== null && !coversHome(r, resolvedHome) && !coversHome(r, realHome));
  if (![...safeRoots, ...realRoots].some((r) => within(target, r))) return OUTSIDE();

  const real = realOrNull(target);
  if (real === null) return fail(404, "NOT_FOUND", `${req.path} does not exist (it may have been moved or deleted).`);
  if (isSecretPath(real)) return SECRET();
  if (!realRoots.some((r) => within(real, r))) return OUTSIDE();

  let st;
  try {
    st = statSync(real);
  } catch {
    return fail(404, "NOT_FOUND", `${req.path} does not exist.`);
  }
  if (!st.isFile()) return fail(422, "NOT_A_FILE", `${req.path} is a folder, not a file.`);
  return { ok: true, real, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, displayPath: displayPathOf(real, ctx) };
}

interface PreviewBase {
  ok: true;
  path: string;
  displayPath: string;
  sizeBytes: number;
}

export interface ImagePreview extends PreviewBase {
  kind: "image";
  mime: string;
}

export interface BinaryPreview extends PreviewBase {
  kind: "binary";
}

export interface TextPreview extends PreviewBase {
  kind: "text";
  language: string | null;
  /** 1-based number of the first line in `content`. */
  startLine: number;
  totalLines: number;
  truncated: boolean;
  content: string;
  line: number | null;
  endLine: number | null;
}

export type FilePreview = ImagePreview | BinaryPreview | TextPreview;

const imageMimeOf = (p: string): string | null => IMAGE_MIME[extname(p).toLowerCase()] ?? null;

/**
 * Lines `from`..`to` (1-based, inclusive) of an open file, and how many
 * lines it has, read in chunks so a huge file is never held whole. A final
 * newline ends the last line rather than starting an empty one.
 */
function readLineWindow(fd: number, size: number, from: number, to: number): { lines: string[]; totalLines: number } {
  const decoder = new TextDecoder("utf-8");
  const kept: Uint8Array[][] = [];
  let current: Uint8Array[] = [];
  let lineNo = 1;
  let pos = 0;
  let lastByte = -1;
  const buf = new Uint8Array(READ_CHUNK);
  while (pos < size) {
    const got = readSync(fd, buf, 0, Math.min(READ_CHUNK, size - pos), pos);
    if (got <= 0) break;
    const chunk = buf.subarray(0, got);
    let at = 0;
    for (;;) {
      const nl = chunk.indexOf(10, at);
      const end = nl === -1 ? got : nl;
      if (lineNo >= from && lineNo <= to && end > at) current.push(chunk.slice(at, end));
      if (nl === -1) break;
      if (lineNo >= from && lineNo <= to) kept.push(current);
      current = [];
      lineNo += 1;
      at = nl + 1;
    }
    lastByte = chunk[got - 1];
    pos += got;
  }
  const endsWithNewline = lastByte === 10;
  if (!endsWithNewline && size > 0 && lineNo >= from && lineNo <= to) kept.push(current);
  const totalLines = size === 0 ? 0 : endsWithNewline ? lineNo - 1 : lineNo;
  const lines = kept.map((parts) => {
    const joined = parts.length === 1 ? parts[0] : Buffer.concat(parts);
    return decoder.decode(joined).replace(/\r$/, "");
  });
  return { lines, totalLines };
}

const posInt = (n: number | null | undefined): number | null => (n != null && Number.isSafeInteger(n) && n > 0 ? n : null);

/** What the drawer shows for `req`: text (whole or a window), an image's description, or a binary note. */
export function readFilePreview(req: FilePreviewRequest, ctx: FilePreviewContext): FilePreview | FilePreviewError {
  const found = locatePreviewFile(req, ctx);
  if (!found.ok) return found;
  const base = { ok: true as const, path: found.real, displayPath: found.displayPath, sizeBytes: found.size };
  const mime = imageMimeOf(found.real);
  if (mime) return { ...base, kind: "image", mime };

  const fd = openFenced(found.real, found.ino);
  if (fd === null) return fail(409, "NOT_FOUND", `${req.path} changed while it was being opened; try again.`);
  try {
    const size = fstatSync(fd).size;
    const sniff = new Uint8Array(Math.min(SNIFF_BYTES, size));
    const sniffed = size > 0 ? readSync(fd, sniff, 0, sniff.length, 0) : 0;
    if (sniff.subarray(0, sniffed).includes(0)) return { ...base, sizeBytes: size, kind: "binary" };

    const line = posInt(req.line);
    const askedEnd = posInt(req.endLine);
    const endLine = line !== null && askedEnd !== null && askedEnd > line ? askedEnd : null;
    const whole = size <= PREVIEW_WHOLE_BYTES || (req.full === true && size <= PREVIEW_FULL_MAX_BYTES);
    const from = whole ? 1 : Math.max(1, (line ?? 1) - PREVIEW_WINDOW_LINES);
    const to = whole ? Number.MAX_SAFE_INTEGER : (endLine ?? line ?? 1) + PREVIEW_WINDOW_LINES;
    const { lines, totalLines } = readLineWindow(fd, size, from, to);
    return {
      ...base,
      sizeBytes: size,
      kind: "text",
      language: LANGUAGE[extname(found.real).toLowerCase()] ?? null,
      startLine: from,
      totalLines,
      truncated: !whole && (from > 1 || from + lines.length - 1 < totalLines),
      content: lines.join("\n"),
      line,
      endLine,
    };
  } finally {
    closeSync(fd);
  }
}

/** The vetted image `req` names, for the fenced raw route; any other file is refused. */
export function locatePreviewImage(
  req: FilePreviewRequest,
  ctx: FilePreviewContext,
): { ok: true; path: string; ino: number; type: string; at: number } | FilePreviewError {
  const found = locatePreviewFile(req, ctx);
  if (!found.ok) return found;
  const type = imageMimeOf(found.real);
  if (!type) return fail(415, "NOT_AN_IMAGE", "Only images (png, jpg, webp, gif, svg) are served raw.");
  return { ok: true, path: found.real, ino: found.ino, type, at: Math.trunc(found.mtimeMs) };
}
