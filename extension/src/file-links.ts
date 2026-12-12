/**
 * File locations mentioned in agent output — terminal lines and thread
 * message bodies — found so the Side Panel can turn each into a link that
 * opens the file drawer at that line.
 *
 * Recognised forms, each with an optional `:line`, `:line-end`,
 * `:line:col`, or GitHub-style `#Lline-Lend` suffix:
 * - relative repo paths (`src/core/x.ts:12`, `./a/b.md`, `package.json`)
 * - absolute and home paths (`/home/me/repo/x.ts`, `~/notes/n.md`)
 * - `file://` URLs (`file:///home/me/repo/x.ts#L10-L25`)
 * - markdown links whose target is one of the above (`[x.ts:12](file:///…)`)
 *
 * A bare word only counts as a path when it ends in a known file extension
 * (or is a well-known extensionless name like `Makefile`), so prose,
 * versions (`v0.2.0`), timestamps (`19:50:29`), domains and `foo:bar`
 * tokens stay plain text. Text inside non-file URLs is never matched.
 */
import type { IBuffer, ILink, ILinkProvider } from "@xterm/xterm";

export interface FileLink {
  /** Index of the first character of the match in the scanned text. */
  start: number;
  /** Index one past the last character of the match. */
  end: number;
  /** The matched text, `text.slice(start, end)`. */
  raw: string;
  /** The file path, without its line suffix: relative, absolute, or `~/…`. */
  path: string;
  line?: number;
  endLine?: number;
  col?: number;
}

const EXTENSIONS = [
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json", "jsonc", "json5",
  "md", "mdx", "markdown", "txt", "log", "csv", "tsv",
  "yaml", "yml", "toml", "ini", "cfg", "conf", "lock", "xml", "plist",
  "html", "htm", "css", "scss", "sass", "less", "vue", "svelte", "astro",
  "svg", "png", "jpg", "jpeg", "gif", "webp",
  "py", "rb", "go", "rs", "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "hpp", "cs", "php", "lua",
  "sh", "bash", "zsh", "fish", "sql", "graphql", "gql", "proto", "tf", "nix", "patch", "diff",
];
/** Extensionless names worth linking on their own. */
const BARE_NAMES = ["Makefile", "Dockerfile", "Containerfile", "Justfile", "Procfile", "Gemfile", "LICENSE"];

// Longest alternatives first so `tsx` is tried before `ts`, `json5` before `json`.
const byLengthDesc = (xs: string[]) => [...xs].sort((a, b) => b.length - a.length);
const EXT = byLengthDesc(EXTENSIONS).join("|");
const BARE = BARE_NAMES.join("|");

/** A path's characters: word chars plus `.@+-` (`node_modules/@xterm/x.d.ts`, `v1.2-beta/`). */
const SEG = String.raw`[\w.@+-]+`;
const FILE_NAME = String.raw`(?:${SEG}\.(?:${EXT})|(?:${BARE}))`;
/** The file name ends here: not mid-word, and not `x.ts.bak`. */
const NAME_END = String.raw`(?![\w@/-]|\.\w)`;
const SUFFIX = String.raw`(?:#L(\d+)(?:-L?(\d+))?|:(\d+)(?:[-–](\d+)|:(\d+))?)?(?!\d)`;

/** Text that must not start immediately before a path (it would be the tail of something longer). */
const LEFT_EDGE = String.raw`(?<![\w.@+~/:-])`;

const RELATIVE = new RegExp(String.raw`${LEFT_EDGE}((?:\.{1,2}/)?(?:${SEG}/)*${FILE_NAME})${NAME_END}${SUFFIX}`, "g");
const ABSOLUTE = new RegExp(String.raw`${LEFT_EDGE}((?:~|)/(?:${SEG}/)*${FILE_NAME})${NAME_END}${SUFFIX}`, "g");
const FILE_URL = /\bfile:\/\/(\/[^\s#)\]>"'`]+)(#L(\d+)(?:-L?(\d+))?)?/g;
const MARKDOWN = /\[([^\]\n]+)\]\(([^)\s]+)\)/g;
/** Any URL with a scheme other than `file:` — nothing inside one is a file link. */
const OTHER_URL = /\b(?!file:)[a-z][\w+.-]*:\/\/[^\s<>"'`]*/gi;

interface LineRef {
  line?: number;
  endLine?: number;
  col?: number;
}

const num = (s: string | undefined): number | undefined => {
  if (s === undefined) return undefined;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
};

/** A line reference from the suffix groups, dropping an end line that precedes the start. */
function lineRef(line?: string, endLine?: string, col?: string): LineRef {
  const l = num(line);
  if (l === undefined) return {};
  const e = num(endLine);
  return {
    line: l,
    ...(e !== undefined && e > l ? { endLine: e } : {}),
    ...(num(col) !== undefined ? { col: num(col) } : {}),
  };
}

function decodePath(p: string): string {
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
}

/** A bare file name with no folder and no line counts only when it is unlikely to be prose (`Node.js`). */
function plausibleBareName(path: string, ref: LineRef): boolean {
  if (path.includes("/")) return true;
  if (ref.line !== undefined) return true;
  return BARE_NAMES.includes(path) || /\.(?:json|jsonc|md|mdx|ya?ml|toml|lock)$/i.test(path);
}

/** A whole `path[:suffix]` (or `file://…`) string read as one link, or null when it is not one. */
export function parseFileTarget(target: string): Omit<FileLink, "start" | "end" | "raw"> | null {
  const t = target.trim();
  const url = /^file:\/\/(\/[^#]*)(?:#L(\d+)(?:-L?(\d+))?)?$/.exec(t);
  if (url) return { path: decodePath(url[1]), ...lineRef(url[2], url[3]) };
  const re = new RegExp(String.raw`^((?:~|\.{1,2}|)/?(?:${SEG}/)*${FILE_NAME})${NAME_END}${SUFFIX}$`);
  const m = re.exec(t);
  if (!m) return null;
  return { path: m[1], ...lineRef(m[2] ?? m[4], m[3] ?? m[5], m[6]) };
}

/**
 * The file a markdown link `[label](target)` points at, or null when the
 * target is not a file. `[x.ts:151](file:///…/x.ts)`: the label can carry
 * the line the target lacks.
 */
export function markdownFileTarget(label: string, target: string): Omit<FileLink, "start" | "end" | "raw"> | null {
  const file = parseFileTarget(target.replace(/^<|>$/g, ""));
  if (!file) return null;
  const labelRef = file.line === undefined ? parseFileTarget(label) : null;
  const ref = labelRef?.line !== undefined ? { line: labelRef.line, endLine: labelRef.endLine, col: labelRef.col } : {};
  return { ...file, ...stripUndefined(ref) };
}

interface Span {
  start: number;
  end: number;
}

const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;

/**
 * Every file location in `text`, in order and non-overlapping. Markdown
 * links win over the URLs and paths inside them; `file://` URLs over the
 * paths inside them; non-file URLs mask everything they contain.
 */
export function extractFileLinks(text: string): FileLink[] {
  const taken: Span[] = [];
  const found: FileLink[] = [];
  const free = (s: Span) => !taken.some((t) => overlaps(t, s));
  const take = (link: FileLink) => {
    taken.push(link);
    found.push(link);
  };

  for (const m of text.matchAll(MARKDOWN)) {
    const span = { start: m.index, end: m.index + m[0].length };
    const target = markdownFileTarget(m[1], m[2]);
    if (!target) {
      // A link to a web page: neither its label nor its URL is a file link.
      if (/^[a-z][\w+.-]*:/i.test(m[2])) taken.push(span);
      continue;
    }
    take({ ...span, raw: m[0], ...target });
  }

  for (const m of text.matchAll(OTHER_URL)) {
    taken.push({ start: m.index, end: m.index + m[0].length });
  }

  for (const m of text.matchAll(FILE_URL)) {
    const span = { start: m.index, end: m.index + m[0].length };
    if (!free(span)) continue;
    take({ ...span, raw: m[0], path: decodePath(m[1]), ...lineRef(m[3], m[4]) });
  }

  for (const re of [ABSOLUTE, RELATIVE]) {
    for (const m of text.matchAll(re)) {
      const span = { start: m.index, end: m.index + m[0].length };
      if (!free(span)) continue;
      const ref = lineRef(m[2] ?? m[4], m[3] ?? m[5], m[6]);
      if (!plausibleBareName(m[1], ref)) continue;
      take({ ...span, raw: m[0], path: m[1], ...ref });
    }
  }

  return found.sort((a, b) => a.start - b.start);
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** `path:line`, `path:line-end`, or `path`: how a location is shown and copied. */
export function formatFileLocation(path: string, line?: number, endLine?: number): string {
  if (line === undefined) return path;
  return endLine !== undefined && endLine > line ? `${path}:${line}-${endLine}` : `${path}:${line}`;
}

/** One run of a message body: plain text, or a file location to render as a chip. */
export type FileLinkSegment = { kind: "text"; text: string } | { kind: "file"; text: string; link: FileLink };

/** `text` split into plain runs and file-location runs, for rendering without innerHTML. */
export function segmentFileLinks(text: string): FileLinkSegment[] {
  const out: FileLinkSegment[] = [];
  let at = 0;
  for (const link of extractFileLinks(text)) {
    if (link.start > at) out.push({ kind: "text", text: text.slice(at, link.start) });
    out.push({ kind: "file", text: markdownLabel(link.raw) ?? link.raw, link });
    at = link.end;
  }
  if (at < text.length) out.push({ kind: "text", text: text.slice(at) });
  return out;
}

const markdownLabel = (raw: string): string | null => /^\[([^\]\n]+)\]\(/.exec(raw)?.[1] ?? null;

/** A buffer position as xterm counts it: 1-based column and row. */
export interface CellPos {
  x: number;
  y: number;
}

/** Most rows one wrapped terminal line is read across when looking for links. */
const MAX_WRAPPED_ROWS = 32;

/**
 * The logical line row `y` (1-based) belongs to — the rows a long line was
 * soft-wrapped across, joined — and each character's cell. A wide
 * character's spacer cell adds no character, so a path after CJK text or an
 * emoji still lines up with its cells.
 */
export function logicalLineAt(buffer: Pick<IBuffer, "getLine" | "length">, y: number, cols: number): { text: string; cells: CellPos[] } {
  let first = y - 1;
  while (first > 0 && y - 1 - first < MAX_WRAPPED_ROWS && buffer.getLine(first)?.isWrapped) first -= 1;
  let last = y - 1;
  while (last + 1 < buffer.length && last - first < MAX_WRAPPED_ROWS && buffer.getLine(last + 1)?.isWrapped) last += 1;
  let text = "";
  const cells: CellPos[] = [];
  for (let row = first; row <= last; row++) {
    const line = buffer.getLine(row);
    if (!line) break;
    for (let x = 0; x < cols; x++) {
      const cell = line.getCell(x);
      if (!cell) break;
      if (cell.getWidth() === 0) continue;
      const chars = cell.getChars() || " ";
      for (let i = 0; i < chars.length; i++) cells.push({ x: x + 1, y: row + 1 });
      text += chars;
    }
  }
  return { text, cells };
}

/** The file locations on row `y`'s logical line that touch row `y`, as xterm buffer ranges. */
export function terminalFileLinksAt(
  buffer: Pick<IBuffer, "getLine" | "length">,
  y: number,
  cols: number,
): { link: FileLink; range: { start: CellPos; end: CellPos } }[] {
  const { text, cells } = logicalLineAt(buffer, y, cols);
  return extractFileLinks(text)
    .map((link) => ({ link, range: { start: cells[link.start], end: cells[link.end - 1] } }))
    .filter(({ range }) => range.start && range.end && range.start.y <= y && range.end.y >= y);
}

/** An xterm link provider that underlines file locations and hands a clicked one to `open`. */
export function fileLinkProvider(
  term: { readonly buffer: { readonly active: IBuffer }; readonly cols: number },
  open: (link: FileLink) => void,
): ILinkProvider {
  return {
    provideLinks(y, callback) {
      const found = terminalFileLinksAt(term.buffer.active, y, term.cols);
      callback(
        found.length === 0
          ? undefined
          : found.map(
              ({ link, range }): ILink => ({
                range,
                text: link.raw,
                decorations: { pointerCursor: true, underline: true },
                activate: (event) => {
                  if (event.isTrusted) open(link);
                },
              }),
            ),
      );
    },
  };
}
