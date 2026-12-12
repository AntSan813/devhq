/**
 * The Side Panel's file drawer: a slide-over above the Terminal / Threads
 * panes (which keep their scroll and state underneath) showing a file an
 * agent mentioned — code with a line gutter, scrolled to and highlighting
 * the target line or range; an image; or a plain note on why it can't be
 * shown (remote host, secret, missing, binary).
 *
 * Everything is fetched from the hub with the bearer token in a header,
 * never the URL; an image arrives as a blob shown through an object URL
 * (so an SVG's scripts never run) that is revoked when the drawer closes.
 */
import { renderMarkdownDom } from "../../src/core/markdown";
import { extractFileLinks, formatFileLocation, markdownFileTarget, segmentFileLinks, type FileLink } from "./file-links";
import type { ShotHub } from "./thread-shots";

/** What to open: a location, and the session or folder a relative path belongs to. */
export interface FileOpenRequest {
  path: string;
  line?: number;
  endLine?: number;
  session?: string | null;
  base?: string | null;
}

interface PreviewBase {
  ok: true;
  path: string;
  displayPath: string;
  sizeBytes: number;
}
type FilePreview =
  | (PreviewBase & { kind: "image"; mime: string })
  | (PreviewBase & { kind: "binary" })
  | (PreviewBase & {
      kind: "text";
      language: string | null;
      startLine: number;
      totalLines: number;
      truncated: boolean;
      content: string;
      line: number | null;
      endLine: number | null;
    });
interface PreviewError {
  ok: false;
  code?: string;
  error?: string;
  message?: string;
}

/** The size `full=1` still reads whole (core/file-preview.ts PREVIEW_FULL_MAX_BYTES). */
const FULL_MAX_BYTES = 1024 * 1024;

const NOTICE_TITLE: Record<string, string> = {
  REMOTE_HOST: "On another machine",
  SECRET: "Blocked: may hold secrets",
  OUTSIDE_ROOTS: "Outside devhq's folders",
  NOT_FOUND: "File not found",
  AMBIGUOUS: "More than one match",
  NOT_A_FILE: "That's a folder",
  unauthorized: "Not connected",
};

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** `L151–171`, `L151`, or "" when no line was asked for. */
export function formatLineRange(line?: number | null, endLine?: number | null): string {
  if (!line) return "";
  return endLine && endLine > line ? `L${line}–${endLine}` : `L${line}`;
}

/** `src/core/` and `sessions.ts` from `src/core/sessions.ts`. */
export function splitDisplayPath(p: string): { dir: string; name: string } {
  const cut = p.lastIndexOf("/");
  return cut === -1 ? { dir: "", name: p } : { dir: p.slice(0, cut + 1), name: p.slice(cut + 1) };
}

// ── Light syntax tint: one line at a time, by regex; never parsed, never innerHTML ──

export type TintKind = "com" | "str" | "kw" | "num" | null;
const KEYWORDS = new Set(
  (
    "import export from as default const let var function return if else for while do switch case break continue " +
    "new class extends implements interface type enum async await yield try catch finally throw typeof instanceof in of " +
    "void null undefined true false this super public private protected readonly static def elif pass lambda None True False " +
    "fn pub mut impl struct use mod match package func go defer select chan map"
  ).split(" "),
);
const HASH_COMMENT = new Set(["python", "ruby", "shell", "yaml", "toml"]);

/** A line split into tinted runs: comments, strings, keywords, numbers, and plain text. */
export function tintLine(text: string, language: string | null): { kind: TintKind; text: string }[] {
  if (language === null || language === "markdown") return [{ kind: null, text }];
  const comment = HASH_COMMENT.has(language) ? String.raw`#.*$` : String.raw`\/\/.*$|\/\*.*?(?:\*\/|$)|^\s*\*.*$|<!--.*?(?:-->|$)`;
  const re = new RegExp(
    String.raw`(${comment})|("(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|\`(?:[^\`\\]|\\.)*\`?)|\b(\d[\d_]*(?:\.\d+)?)\b|(?<![\w$-])([A-Za-z_]\w*)(?![\w$-])`,
    "g",
  );
  const out: { kind: TintKind; text: string }[] = [];
  let at = 0;
  const push = (kind: TintKind, t: string) => {
    if (!t) return;
    const prev = out[out.length - 1];
    if (prev && prev.kind === kind) prev.text += t;
    else out.push({ kind, text: t });
  };
  for (const m of text.matchAll(re)) {
    const kind: TintKind = m[1] ? "com" : m[2] ? "str" : m[3] ? "num" : KEYWORDS.has(m[4]) ? "kw" : null;
    push(null, text.slice(at, m.index));
    push(kind, m[0]);
    at = m.index + m[0].length;
  }
  push(null, text.slice(at));
  return out;
}

// ── Thread bodies: markdown with file chips ──

/** Where a chip points: a path and the lines to show. */
export type FileTarget = Pick<FileLink, "path" | "line" | "endLine">;

/** A button showing `label` that hands `target` to `open` on a real click. */
function fileChip(doc: Document, label: string, { path, line, endLine }: FileTarget, open: (target: FileTarget) => void): HTMLButtonElement {
  const target: FileTarget = { path, ...(line !== undefined && { line }), ...(endLine !== undefined && { endLine }) };
  const chip = doc.createElement("button");
  chip.type = "button";
  chip.className = "file-ref-chip";
  chip.textContent = label;
  chip.title = `Open ${formatFileLocation(target.path, target.line, target.endLine)}`;
  chip.addEventListener("click", (e) => {
    if (!e.isTrusted) return;
    e.preventDefault();
    e.stopPropagation();
    open(target);
  });
  return chip;
}

/**
 * `text` drawn as markdown (no HTML is parsed), each file location a chip
 * that calls `open`: a path in prose, a code span that is a path and
 * nothing else (`` `src/x.ts:12` ``), and a `[label](file://…)` link. Other
 * code spans stay code.
 */
export function renderThreadMarkdown(doc: Document, text: string, open: (target: FileTarget) => void): Node[] {
  return renderMarkdownDom(doc, text, {
    text: (run) => {
      const segs = segmentFileLinks(run);
      if (!segs.some((seg) => seg.kind === "file")) return null;
      return segs.map((seg) => (seg.kind === "text" ? doc.createTextNode(seg.text) : fileChip(doc, seg.text, seg.link, open)));
    },
    code: (code) => {
      const [link, more] = extractFileLinks(code);
      return link && !more && link.start === 0 && link.end === code.length ? fileChip(doc, code, link, open) : null;
    },
    fileLink: (label, target) => {
      const link = markdownFileTarget(label, target);
      return link ? fileChip(doc, label, link, open) : null;
    },
  });
}

// ── The drawer ──

export interface FileDrawer {
  open(req: FileOpenRequest): void;
  close(): void;
  isOpen(): boolean;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/**
 * Mount the drawer inside `host` (the panel's main area, so the header and
 * tabs stay visible). `hub` is read on each open so a reconnect or new
 * token is picked up.
 */
export function createFileDrawer(
  host: HTMLElement,
  opts: {
    hub: () => ShotHub | null;
    fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  },
): FileDrawer {
  const doFetch = opts.fetchImpl ?? ((url, init) => fetch(url, init));

  const root = el("section", "file-drawer");
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-label", "File viewer");
  root.setAttribute("aria-hidden", "true");
  root.inert = true;
  // The drawer itself takes focus on open, so Esc works at once without a focus ring on a button the mouse never touched.
  root.tabIndex = -1;

  const head = el("header", "fd-head");
  const back = el("button", "fd-btn fd-back", "← Back");
  back.type = "button";
  back.title = "Back (Esc)";
  const title = el("div", "fd-title");
  const nameEl = el("span", "fd-name");
  const dirEl = el("span", "fd-dir");
  title.append(nameEl, dirEl);
  const rangeEl = el("span", "fd-range");
  const copy = el("button", "fd-btn fd-copy", "Copy path");
  copy.type = "button";
  const close = el("button", "fd-btn fd-close", "✕");
  close.type = "button";
  close.setAttribute("aria-label", "Close file viewer");
  head.append(back, title, rangeEl, copy, close);

  const bar = el("div", "fd-bar");
  bar.hidden = true;
  const body = el("div", "fd-body");
  root.append(head, bar, body);
  host.append(root);

  let current: FileOpenRequest | null = null;
  let copyText = "";
  let seq = 0;
  let abort: AbortController | null = null;
  let objectUrl: string | null = null;
  let returnFocus: HTMLElement | null = null;
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  const revoke = () => {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
  };

  const setHeader = (displayPath: string, line?: number | null, endLine?: number | null) => {
    const { dir, name } = splitDisplayPath(displayPath);
    nameEl.textContent = name;
    // Isolated so the right-to-left overflow (which keeps the folder nearest the file visible) can't reorder the slashes.
    dirEl.replaceChildren(el("bdi", undefined, dir));
    title.title = displayPath;
    const range = formatLineRange(line, endLine);
    rangeEl.textContent = range;
    rangeEl.hidden = range === "";
    copyText = formatFileLocation(displayPath, line ?? undefined, endLine ?? undefined);
  };

  const showNotice = (heading: string, detail: string, tone: "warn" | "info" = "warn") => {
    bar.hidden = true;
    body.replaceChildren();
    const box = el("div", "fd-notice");
    box.dataset.tone = tone;
    box.append(el("strong", "fd-notice-title", heading), el("p", "fd-notice-text", detail));
    body.append(box);
    root.dataset.view = "notice";
  };

  const renderText = (p: Extract<FilePreview, { kind: "text" }>, req: FileOpenRequest) => {
    const rows = p.content === "" && p.totalLines === 0 ? [] : p.content.split("\n");
    if (rows.length === 0) {
      showNotice("Empty file", `${p.displayPath} has no content.`, "info");
      return;
    }
    body.replaceChildren();
    root.dataset.view = "text";
    bar.hidden = !p.truncated;
    if (p.truncated) {
      const shown = `Lines ${p.startLine}–${p.startLine + rows.length - 1} of ${p.totalLines} · ${formatBytes(p.sizeBytes)}`;
      bar.replaceChildren(el("span", "fd-bar-text", shown));
      if (p.sizeBytes <= FULL_MAX_BYTES) {
        const full = el("button", "fd-btn fd-full", "Show full file");
        full.type = "button";
        full.addEventListener("click", (e) => {
          if (e.isTrusted) void load(req, true);
        });
        bar.append(full);
      } else {
        bar.append(el("span", "fd-bar-note", "Too large to show whole"));
      }
    }

    const code = el("div", "fd-code");
    code.dataset.language = p.language ?? "plain";
    const from = p.line ?? 0;
    const to = p.endLine ?? from;
    let target: HTMLElement | null = null;
    for (const [i, text] of rows.entries()) {
      const n = p.startLine + i;
      const row = el("div", "fd-line");
      if (from > 0 && n >= from && n <= to) {
        row.classList.add("is-target");
        if (n === from) row.classList.add("is-first");
        if (n === to) row.classList.add("is-last");
        target ??= row;
      }
      const src = el("span", "fd-src");
      if (text === "") src.textContent = " ";
      for (const run of tintLine(text, p.language)) {
        src.append(run.kind ? el("span", `tk-${run.kind}`, run.text) : document.createTextNode(run.text));
      }
      row.append(el("span", "fd-ln", String(n)), src);
      code.append(row);
    }
    body.append(code);
    body.scrollTop = 0;
    body.scrollLeft = 0;
    if (target) {
      const t = target;
      requestAnimationFrame(() => {
        const top = Math.max(0, t.getBoundingClientRect().top - body.getBoundingClientRect().top - Math.max(24, body.clientHeight / 3));
        // Jump most of a long way at once, then glide the last screen, so a far target is reached quickly yet visibly.
        if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
          body.scrollTop = top;
          return;
        }
        body.scrollTop = Math.max(0, top - body.clientHeight);
        body.scrollTo({ top, behavior: "smooth" });
      });
    }
  };

  const renderImage = async (p: Extract<FilePreview, { kind: "image" }>, req: FileOpenRequest, mine: number, hub: ShotHub) => {
    body.replaceChildren(el("div", "fd-loading", "Loading image…"));
    root.dataset.view = "image";
    bar.hidden = true;
    const res = await doFetch(`${hub.base}/chrome/file/raw?${query(req, false)}`, {
      headers: { Authorization: `Bearer ${hub.token}` },
      signal: abort?.signal,
    });
    if (mine !== seq) return;
    if (!res.ok) {
      const err = (await res.json().catch(() => null)) as PreviewError | null;
      showNotice(NOTICE_TITLE[err?.code ?? ""] ?? "Image unavailable", err?.error ?? `HTTP ${res.status}`);
      return;
    }
    const blob = await res.blob();
    if (mine !== seq) return;
    revoke();
    objectUrl = URL.createObjectURL(blob);
    const frame = el("figure", "fd-image");
    const img = el("img", "fd-img");
    img.alt = p.displayPath;
    const meta = el("figcaption", "fd-image-meta");
    const dims = el("span", "fd-dims", formatBytes(p.sizeBytes));
    const openTab = el("a", "fd-btn fd-open-tab", "Open in tab ↗");
    openTab.href = objectUrl;
    openTab.target = "_blank";
    openTab.rel = "noopener";
    meta.append(dims, openTab);
    img.addEventListener("load", () => {
      dims.textContent = `${img.naturalWidth} × ${img.naturalHeight} · ${formatBytes(p.sizeBytes)} · ${p.mime}`;
    });
    img.src = objectUrl;
    frame.append(img, meta);
    body.replaceChildren(frame);
  };

  const query = (req: FileOpenRequest, full: boolean) => {
    const q = new URLSearchParams({ path: req.path });
    if (req.session) q.set("session", req.session);
    if (req.base) q.set("base", req.base);
    if (req.line) q.set("line", String(req.line));
    if (req.endLine) q.set("endLine", String(req.endLine));
    if (full) q.set("full", "1");
    return q.toString();
  };

  async function load(req: FileOpenRequest, full = false): Promise<void> {
    const mine = ++seq;
    abort?.abort();
    abort = new AbortController();
    revoke();
    setHeader(req.path, req.line, req.endLine);
    const hub = opts.hub();
    if (!hub) {
      showNotice("Not connected", "Connect the Side Panel to devhq to open files.");
      return;
    }
    if (!full) body.replaceChildren(el("div", "fd-loading", "Loading…"));
    root.dataset.view = "loading";
    try {
      const res = await doFetch(`${hub.base}/chrome/file?${query(req, full)}`, {
        headers: { Authorization: `Bearer ${hub.token}` },
        signal: abort.signal,
      });
      const payload = (await res.json().catch(() => null)) as FilePreview | PreviewError | null;
      if (mine !== seq) return;
      if (!payload || !payload.ok) {
        const err = payload as PreviewError | null;
        const code = err?.code ?? (res.status === 401 ? "unauthorized" : "");
        showNotice(NOTICE_TITLE[code] ?? "Can't show this file", err?.error ?? err?.message ?? `HTTP ${res.status}`, code === "REMOTE_HOST" ? "info" : "warn");
        return;
      }
      const line = payload.kind === "text" ? payload.line : req.line;
      const endLine = payload.kind === "text" ? payload.endLine : req.endLine;
      setHeader(payload.displayPath, line, endLine);
      if (payload.kind === "text") renderText(payload, req);
      else if (payload.kind === "image") await renderImage(payload, req, mine, hub);
      else showNotice("Binary file", `${payload.displayPath} is binary (${formatBytes(payload.sizeBytes)}), so it isn't shown here.`, "info");
    } catch (err) {
      if (mine !== seq || (err instanceof DOMException && err.name === "AbortError")) return;
      showNotice("Couldn't reach devhq", err instanceof Error ? err.message : String(err));
    }
  }

  const hide = () => {
    if (!current) return;
    current = null;
    seq += 1;
    abort?.abort();
    abort = null;
    revoke();
    delete root.dataset.open;
    root.setAttribute("aria-hidden", "true");
    root.inert = true;
    body.replaceChildren();
    returnFocus?.focus();
    returnFocus = null;
  };

  back.addEventListener("click", (e) => {
    if (e.isTrusted) hide();
  });
  close.addEventListener("click", (e) => {
    if (e.isTrusted) hide();
  });
  copy.addEventListener("click", (e) => {
    if (!e.isTrusted || !copyText) return;
    void navigator.clipboard.writeText(copyText).then(
      () => {
        copy.textContent = "Copied";
        copy.dataset.done = "true";
        if (copyTimer) clearTimeout(copyTimer);
        copyTimer = setTimeout(() => {
          copy.textContent = "Copy path";
          delete copy.dataset.done;
        }, 1_200);
      },
      () => {
        copy.textContent = "Copy failed";
      },
    );
  });
  document.addEventListener(
    "keydown",
    (e) => {
      // The screenshot lightbox sits above the drawer and handles its own Esc first.
      if (!current || e.key !== "Escape" || !e.isTrusted || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      hide();
    },
    true,
  );

  return {
    open(req) {
      if (!current) returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      current = req;
      root.dataset.open = "true";
      root.setAttribute("aria-hidden", "false");
      root.inert = false;
      root.focus({ preventScroll: true });
      void load(req);
    },
    close: hide,
    isOpen: () => current !== null,
  };
}
