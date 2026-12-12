/**
 * Pure helpers for clipboard image paste and drag-and-drop into the Canvas
 * Side Panel's live xterm.js terminal. Zero DOM or Chrome globals so every
 * edge case can be unit-tested directly.
 */

export const MAX_PASTE_IMAGE_BYTES = 8 << 20; // 8 MB — matches Herdr Core `terminal.put` cap.

export const MIME_TO_IMAGE_EXT: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

const EXT_TO_IMAGE_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export const SUPPORTED_PASTE_IMAGE_TYPES: ReadonlySet<string> = new Set(Object.keys(MIME_TO_IMAGE_EXT));

export interface ClipboardItemLike {
  kind: string;
  type: string;
  getAsFile(): File | null;
}

export interface ClipboardDataLike {
  items?: ArrayLike<ClipboardItemLike> | null;
  files?: ArrayLike<File> | null;
  getData?(format: string): string;
}

export interface DragDataLike {
  items?: ArrayLike<ClipboardItemLike> | null;
  files?: ArrayLike<File> | null;
  types?: ArrayLike<string> | null;
}

export type PasteImageMetaResult =
  | { ok: true; mimeType: string; filename: string }
  | { ok: false; reason: "unsupported_type" | "empty" | "too_large"; message: string };

function normalizeMime(raw: string | undefined): string {
  const clean = (raw ?? "").split(";", 1)[0].trim().toLowerCase();
  if (clean === "image/jpg") return "image/jpeg";
  return clean;
}

function fileExtension(name: string | undefined): string {
  if (!name) return "";
  const base = name.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot).toLowerCase();
}

/** Infer a normalized image MIME type from `file.type`, falling back to filename extension when the OS omits MIME. */
export function inferImageMimeType(file: { type?: string; name?: string } | null | undefined): string | null {
  if (!file) return null;
  const declared = normalizeMime(file.type);
  if (declared.startsWith("image/")) return declared;
  if (!declared || declared === "application/octet-stream") {
    const ext = fileExtension(file.name);
    if (ext && ext in EXT_TO_IMAGE_MIME) return EXT_TO_IMAGE_MIME[ext];
  }
  return null;
}

function findImageInFileList(files: ArrayLike<File> | null | undefined): File | null {
  if (!files) return null;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (f && inferImageMimeType(f) !== null) return f;
  }
  return null;
}

function findImageInItems(items: ArrayLike<ClipboardItemLike> | null | undefined): File | null {
  if (!items) return null;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || item.kind !== "file") continue;
    const type = normalizeMime(item.type);
    if (type.startsWith("image/") || type === "") {
      const f = item.getAsFile();
      if (f && inferImageMimeType(f) !== null) return f;
    }
  }
  return null;
}

/**
 * Extract an image `File` from a `paste` event's `clipboardData`, returning
 * `null` for text-only pastes so normal xterm text paste runs untouched.
 *
 * Treats the paste as an image when an image file is present AND either
 * `text/plain` is empty (OS screenshots, Chrome "Copy image") OR the browser
 * explicitly placed an image in `clipboardData.files` (e.g. file copy in
 * Finder/Explorer or webpage image copy alongside an image URL/alt).
 */
export function extractClipboardImage(data: ClipboardDataLike | null | undefined): File | null {
  if (!data) return null;
  const fromFiles = findImageInFileList(data.files);
  const fromItems = findImageInItems(data.items);
  const candidate = fromItems ?? fromFiles;
  if (!candidate) return null;

  const plain = (data.getData?.("text/plain") ?? "").trim();
  if (plain === "" || fromFiles !== null) {
    return candidate;
  }
  return null;
}

/** Lightweight `dragenter`/`dragover` check for whether the drag carries a file/image. */
export function hasDraggedImageFile(data: DragDataLike | null | undefined): boolean {
  if (!data) return false;
  if (data.items && data.items.length > 0) {
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      if (!item || item.kind !== "file") continue;
      const type = normalizeMime(item.type);
      if (type === "" || type.startsWith("image/")) return true;
    }
    return false;
  }
  if (findImageInFileList(data.files) !== null) return true;
  if (data.types) {
    for (let i = 0; i < data.types.length; i++) {
      if (data.types[i] === "Files") return true;
    }
  }
  return false;
}

/** Extract the first image `File` from a `drop` event's `dataTransfer`. */
export function extractDroppedImage(data: DragDataLike | null | undefined): File | null {
  if (!data) return null;
  return findImageInFileList(data.files) ?? findImageInItems(data.items);
}

/** Validate an image file's MIME type and size, and normalize its upload filename. */
export function resolvePasteImageMeta(
  file: { name?: string; type?: string; size?: number },
  now = Date.now(),
): PasteImageMetaResult {
  const mimeType = inferImageMimeType(file);
  if (!mimeType || !SUPPORTED_PASTE_IMAGE_TYPES.has(mimeType)) {
    return {
      ok: false,
      reason: "unsupported_type",
      message: `Unsupported image type${mimeType ? ` (${mimeType})` : ""}. Supported: PNG, JPEG, WebP, GIF.`,
    };
  }
  if (typeof file.size === "number") {
    if (file.size <= 0) {
      return { ok: false, reason: "empty", message: "Image is empty." };
    }
    if (file.size > MAX_PASTE_IMAGE_BYTES) {
      const mb = (file.size / (1 << 20)).toFixed(1);
      return {
        ok: false,
        reason: "too_large",
        message: `Image is too large (${mb} MB — max 8 MB).`,
      };
    }
  }
  const ext = MIME_TO_IMAGE_EXT[mimeType] ?? ".png";
  const rawName = (file.name ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  const base = rawName.split(/[\\/]/).pop() ?? "";
  const existingExt = fileExtension(base);
  let filename: string;
  if (base && existingExt in EXT_TO_IMAGE_MIME) {
    filename = base;
  } else if (base) {
    const stem = existingExt ? base.slice(0, -existingExt.length) : base;
    filename = `${stem || `pasted-${now}`}${ext}`;
  } else {
    filename = `pasted-${now}${ext}`;
  }
  return { ok: true, mimeType, filename };
}

const SAFE_BARE_PATH_RE = /^[A-Za-z0-9._/@:+-]+$/;

/**
 * Format a landed file path for pasting into a live terminal:
 * - Strips ASCII control characters (so a path can never inject newlines/Enter).
 * - Leaves clean paths bare (`/home/.../pasted-123.png`), quoting only when
 *   spaces or shell metacharacters are present (`'/tmp/my shot.png'`).
 * - Appends a trailing space by default so the user can keep typing immediately.
 */
export function formatPastedFilePath(rawPath: string, opts?: { trailingSpace?: boolean }): string {
  const clean = rawPath.replace(/[\u0000-\u001f\u007f]/g, "");
  if (!clean) return "";
  const quoted = SAFE_BARE_PATH_RE.test(clean) ? clean : `'${clean.replace(/'/g, `'\\''`)}'`;
  return opts?.trailingSpace === false ? quoted : `${quoted} `;
}

/** Wrap pasted text in xterm bracketed-paste sequences when the active PTY enabled bracketed paste mode. */
export function encodeTerminalPaste(text: string, bracketedPasteMode: boolean): string {
  if (!text) return "";
  return bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text;
}
