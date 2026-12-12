/**
 * Markdown as agents and people write it in messages, read into a small
 * tree that holds only text and a fixed set of formatting, then drawn as
 * HTML (the web pages) or as DOM nodes (the Chrome extension). Both draw the
 * same tree, so a message looks the same everywhere it is shown.
 *
 * Safety comes from the shape of the tree, not from cleaning HTML after the
 * fact: raw HTML in the source is never parsed, so `<script>` or
 * `<img onerror=…>` stays literal text; every text value is escaped when
 * drawn as HTML and set as a text node when drawn as DOM; and the only `href`
 * that can come out is an `http:` or `https:` URL that `URL` parsed. A link to
 * any other scheme (`javascript:`, `data:`, `vbscript:`) stays literal text.
 * A link to a `file:` URL or a bare path becomes a file link, which each
 * surface draws its own way (a drawer chip in the Side Panel, a code pill
 * elsewhere), never an anchor.
 *
 * No imports, Node or DOM: the server and the extension bundle both load it.
 */

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong" | "em" | "del"; children: Inline[] }
  | { kind: "link"; href: string; children: Inline[] }
  | { kind: "fileLink"; label: string; target: string }
  | { kind: "break" };

export type Align = "left" | "center" | "right" | null;

export type Block =
  | { kind: "paragraph"; children: Inline[] }
  | { kind: "heading"; level: number; children: Inline[] }
  | { kind: "code"; lang: string | null; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: Block[][] }
  | { kind: "quote"; children: Block[] }
  | { kind: "rule" }
  | { kind: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] };

// ── Blocks ──────────────────────────────────────────────────────────────────

const FENCE = /^( {0,3})(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])(?:([ \t]+)|$)/;
const DELIMITER_ROW = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

const blank = (line: string) => line.trim() === "";
const indentOf = (line: string) => line.length - line.trimStart().length;

/** A list item's marker that may end a paragraph: any bullet, or a numbered item counting from 1 ("2024. was a year" stays text). */
function interruptingItem(line: string): boolean {
  const m = ITEM.exec(line);
  if (!m || m[3] === undefined) return false;
  return !/^\d/.test(m[2]) || /^0*1[.)]$/.test(m[2]);
}

/** Splits a table row on its unescaped pipes outside code spans. */
function tableCells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && s[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (c === "`") {
      const run = runLength(s, i, "`");
      const close = s.indexOf("`".repeat(run), i + run);
      const end = close < 0 ? i + run : close + run;
      cell += s.slice(i, end);
      i = end - 1;
    } else if (c === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += c;
  }
  cells.push(cell.trim());
  return cells;
}

function tableAt(lines: readonly string[], i: number): { columns: number } | null {
  const head = lines[i];
  const delim = lines[i + 1];
  if (delim === undefined || !head.includes("|") || !DELIMITER_ROW.test(delim) || !delim.includes("-")) return null;
  const columns = tableCells(head).length;
  return columns === tableCells(delim).length ? { columns } : null;
}

/** Whether `line` (with `next` after it) begins a block that ends the paragraph before it. */
function startsBlock(lines: readonly string[], i: number): boolean {
  const line = lines[i];
  return (
    FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || interruptingItem(line) || tableAt(lines, i) !== null
  );
}

function alignOf(cell: string): Align {
  const left = cell.startsWith(":");
  const right = cell.endsWith(":");
  return left && right ? "center" : right ? "right" : left ? "left" : null;
}

function parseList(lines: readonly string[], from: number): { block: Block; next: number } {
  const first = ITEM.exec(lines[from]) as RegExpExecArray;
  const ordered = /^\d/.test(first[2]);
  const mark = first[2].slice(-1);
  const sameList = (m: RegExpExecArray | null) =>
    m !== null && /^\d/.test(m[2]) === ordered && m[2].slice(-1) === mark;
  const items: Block[][] = [];
  let i = from;
  while (i < lines.length) {
    const m = ITEM.exec(lines[i]);
    if (!sameList(m) || RULE.test(lines[i])) break;
    const at = (m as RegExpExecArray)[1].length;
    const markerEnd = at + (m as RegExpExecArray)[2].length;
    const gap = (m as RegExpExecArray)[3]?.length ?? 0;
    // A marker followed by five or more spaces starts its text after one: the rest is the text's own indent.
    const contentIndent = markerEnd + (gap === 0 || gap > 4 ? 1 : gap);
    const body = [lines[i].slice(Math.min(contentIndent, lines[i].length))];
    i++;
    while (i < lines.length) {
      const line = lines[i];
      if (blank(line)) {
        let j = i;
        while (j < lines.length && blank(lines[j])) j++;
        if (j < lines.length && indentOf(lines[j]) > at) {
          body.push(...lines.slice(i, j).map(() => ""));
          i = j;
          continue;
        }
        break;
      }
      // Lines indented past the marker belong to the item; nested lists are read leniently, two spaces deep or more.
      if (indentOf(line) > at) {
        body.push(line.slice(Math.min(indentOf(line), contentIndent)));
        i++;
        continue;
      }
      // A lazy continuation: the item's paragraph wrapped onto an unindented line. Any marker starts the next item instead.
      if (!blank(body[body.length - 1]) && !startsBlock(lines, i) && !ITEM.test(line)) {
        body.push(line);
        i++;
        continue;
      }
      break;
    }
    items.push(parseLines(body));
    // Blank lines between two items of the same list keep the list going.
    let j = i;
    while (j < lines.length && blank(lines[j])) j++;
    if (j > i && j < lines.length && sameList(ITEM.exec(lines[j]))) i = j;
  }
  const start = ordered ? Math.min(Number.parseInt(first[2], 10), 1e9) : 1;
  return { block: { kind: "list", ordered, start, items }, next: i };
}

function parseLines(lines: readonly string[]): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const [, pad, open, lang] = fence;
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[i]);
        if (close && close[1][0] === open[0] && close[1].length >= open.length) {
          i++;
          break;
        }
        // Content indented like its fence loses that indent.
        body.push(lines[i].slice(Math.min(pad.length, indentOf(lines[i]))));
        i++;
      }
      out.push({ kind: "code", lang: lang === "" ? null : lang, text: body.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      out.push({ kind: "heading", level: heading[1].length, children: parseInline(heading[2] ?? "") });
      i++;
      continue;
    }

    if (RULE.test(line)) {
      out.push({ kind: "rule" });
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length) {
        if (QUOTE.test(lines[i])) body.push(lines[i].replace(QUOTE, ""));
        else if (!blank(lines[i]) && !blank(body[body.length - 1]) && !startsBlock(lines, i)) body.push(lines[i]);
        else break;
        i++;
      }
      out.push({ kind: "quote", children: parseLines(body) });
      continue;
    }

    if (ITEM.test(line)) {
      const { block, next } = parseList(lines, i);
      out.push(block);
      i = next;
      continue;
    }

    const table = tableAt(lines, i);
    if (table) {
      const fit = (cells: string[]) => Array.from({ length: table.columns }, (_, k) => parseInline(cells[k] ?? ""));
      const align = tableCells(lines[i + 1]).map(alignOf);
      const head = fit(tableCells(line));
      const rows: Inline[][][] = [];
      i += 2;
      while (i < lines.length && !blank(lines[i]) && lines[i].includes("|")) {
        rows.push(fit(tableCells(lines[i])));
        i++;
      }
      out.push({ kind: "table", align, head, rows });
      continue;
    }

    const para = [line.trim()];
    i++;
    while (i < lines.length && !blank(lines[i]) && !startsBlock(lines, i)) {
      para.push(lines[i].trim());
      i++;
    }
    out.push({ kind: "paragraph", children: parseInline(para.join("\n")) });
  }
  return out;
}

/** `text` read as markdown blocks. Pure: the same text always gives the same tree. */
export function parseMarkdownBlocks(text: string): Block[] {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .replace(/\0/g, "�")
    .split("\n")
    .map((l) => l.replace(/^\t+/, (t) => "    ".repeat(t.length)));
  return parseLines(lines);
}

// ── Inlines ─────────────────────────────────────────────────────────────────

const ASCII_PUNCT = /[!-/:-@[-`{-~]/;
const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);
const isPunct = (c: string | undefined) => c !== undefined && /[\p{P}\p{S}]/u.test(c);
/** Deeper nesting than any real message: past it, delimiters stay text. */
const MAX_DEPTH = 12;

function runLength(s: string, i: number, c: string): number {
  let n = 0;
  while (s[i + n] === c) n++;
  return n;
}

const leftFlanking = (before: string | undefined, after: string | undefined) =>
  !isSpace(after) && (!isPunct(after) || isSpace(before) || isPunct(before));
const rightFlanking = (before: string | undefined, after: string | undefined) =>
  !isSpace(before) && (!isPunct(before) || isSpace(after) || isPunct(after));

/**
 * Whether a delimiter run can open. `_` opens only after a space or an
 * opening bracket or quote, never mid-word or mid-path, so
 * `snake_case_names` and `src/__tests__/x.ts` stay as written.
 */
function canOpen(ch: string, before: string | undefined, after: string | undefined): boolean {
  if (!leftFlanking(before, after)) return false;
  return ch !== "_" || isSpace(before) || /[([{"'“‘*~]/.test(before as string);
}

function canClose(ch: string, before: string | undefined, after: string | undefined): boolean {
  if (!rightFlanking(before, after)) return false;
  return ch !== "_" || isSpace(after) || (isPunct(after) && after !== "_" && after !== "/");
}

/** Where the code span opened by a run of `run` backticks before `from` closes, or -1. */
type CodeClose = (from: number, run: number) => number;

/** `s`'s code-span closer search, remembering where a run length found none, so many unclosed runs stay linear. */
function codeCloser(s: string): CodeClose {
  const failedFrom = new Map<number, number>();
  return (from, run) => {
    const failed = failedFrom.get(run);
    if (failed !== undefined && from >= failed) return -1;
    let j = s.indexOf("`", from);
    while (j >= 0) {
      const n = runLength(s, j, "`");
      if (n === run) return j;
      j = s.indexOf("`", j + n);
    }
    failedFrom.set(run, from);
    return -1;
  };
}

/** Each `[` in `s` mapped to the `]` that closes it, minding escapes and code spans, in one pass. */
function bracketPairs(s: string, codeClose: CodeClose): Map<number, number> {
  const pairs = new Map<number, number>();
  const open: number[] = [];
  for (let j = 0; j < s.length; j++) {
    const c = s[j];
    if (c === "\\") j++;
    else if (c === "`") {
      const run = runLength(s, j, "`");
      const close = codeClose(j + run, run);
      j = (close < 0 ? j + run : close + run) - 1;
    } else if (c === "[") open.push(j);
    else if (c === "]" && open.length > 0) pairs.set(open.pop() as number, j);
  }
  return pairs;
}

/** Where a `len`-long closing run of `ch` begins, skipping escapes and code spans, or -1. */
function delimiterClose(s: string, from: number, ch: string, len: number, codeClose: CodeClose): number {
  let j = from;
  while (j < s.length) {
    const c = s[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "`") {
      const run = runLength(s, j, "`");
      const close = codeClose(j + run, run);
      j = close < 0 ? j + run : close + run;
      continue;
    }
    if (c === ch) {
      const run = runLength(s, j, ch);
      // The closer is the run's last `len` characters, so `***both***` closes strong around em.
      if (run >= len && j > from && canClose(ch, s[j - 1], s[j + run])) return j + run - len;
      j += run;
      continue;
    }
    j++;
  }
  return -1;
}

/** The `(destination "title")` at `at`: the destination and where it ends, or null. */
function linkTail(s: string, at: number): { dest: string; end: number } | null {
  if (s[at] !== "(") return null;
  let j = at + 1;
  while (s[j] === " " || s[j] === "\t") j++;
  let dest: string;
  if (s[j] === "<") {
    const close = s.indexOf(">", j);
    if (close < 0 || s.slice(j, close).includes("\n")) return null;
    dest = s.slice(j + 1, close);
    j = close + 1;
  } else {
    const begin = j;
    let parens = 0;
    for (; j < s.length; j++) {
      const c = s[j];
      if (c === "\\") j++;
      else if (/\s/.test(c)) break;
      else if (c === "(") parens++;
      else if (c === ")") {
        if (parens === 0) break;
        parens--;
      }
    }
    dest = s.slice(begin, j);
  }
  while (/[ \t\n]/.test(s[j] ?? "")) j++;
  const quote = s[j];
  if (quote === '"' || quote === "'" || quote === "(") {
    const close = s.indexOf(quote === "(" ? ")" : quote, j + 1);
    if (close < 0) return null;
    j = close + 1;
    while (s[j] === " " || s[j] === "\t") j++;
  }
  if (s[j] !== ")") return null;
  return { dest: dest.replace(/\\([!-/:-@[-`{-~])/g, "$1"), end: j + 1 };
}

const WEB_SCHEMES = new Set(["http:", "https:"]);

/** `href` as a link may carry it: a parsed http(s) URL with a host, or null. */
export function safeHref(href: string): string | null {
  if (!/^https?:\/\//i.test(href.trim())) return null;
  try {
    const u = new URL(href.trim());
    // A host is letters, digits, dots and dashes once `URL` has punycoded it, or an IPv6 literal; anything else is a trick.
    const host = /^(?:[a-z0-9-]+\.)*[a-z0-9-]+\.?$|^\[[0-9a-f:.]+\]$/i.test(u.hostname);
    return WEB_SCHEMES.has(u.protocol) && host ? u.href : null;
  } catch {
    return null;
  }
}

/** A bare `http(s)://…` at `at`: its URL, trailing punctuation and unbalanced closers left out, or null. */
function autolinkAt(s: string, at: number): { href: string; text: string; end: number } | null {
  if (!/^https?:\/\//i.test(s.slice(at, at + 8)) || /[\w@./:-]/.test(s[at - 1] ?? "")) return null;
  const m = /^https?:\/\/[^\s<>"'`]+/i.exec(s.slice(at, at + 2048));
  if (!m) return null;
  let text = m[0];
  for (;;) {
    const last = text[text.length - 1];
    const count = (c: string) => text.split(c).length - 1;
    if (/[.,:;!?*_~]/.test(last)) text = text.slice(0, -1);
    else if (last === ")" && count(")") > count("(")) text = text.slice(0, -1);
    else if (last === "]" && count("]") > count("[")) text = text.slice(0, -1);
    else break;
  }
  const href = safeHref(text);
  return href === null ? null : { href, text, end: at + text.length };
}

/** A URL scheme. No dots, so `README.md:12` reads as a path with a line, not a scheme. */
const SCHEME = /^([a-z][a-z0-9+-]*):/i;

/**
 * `s` read as inline markdown. `inLink` keeps links out of a link's label;
 * `depth` bounds nesting so a pathological run of delimiters stays cheap.
 */
function parseInline(s: string, depth = 0, inLink = false): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const flush = () => {
    if (buf !== "") out.push({ kind: "text", text: buf });
    buf = "";
  };
  const codeClose = codeCloser(s);
  let brackets: Map<number, number> | null = null;
  // Where a search for a closer already failed: no later opener of that kind can close either.
  const noCloser = new Map<string, number>();
  const closeFrom = (key: string, from: number, find: () => number): number => {
    const failedAt = noCloser.get(key);
    if (failedAt !== undefined && from >= failedAt) return -1;
    const found = find();
    if (found < 0) noCloser.set(key, from);
    return found;
  };

  let i = 0;
  while (i < s.length) {
    const c = s[i];

    if (c === "\\" && i + 1 < s.length) {
      if (s[i + 1] === "\n") {
        flush();
        out.push({ kind: "break" });
        i += 2;
        continue;
      }
      if (ASCII_PUNCT.test(s[i + 1])) {
        buf += s[i + 1];
        i += 2;
        continue;
      }
    }

    if (c === "\n") {
      buf = buf.replace(/[ \t]+$/, "");
      flush();
      out.push({ kind: "break" });
      i++;
      while (s[i] === " " || s[i] === "\t") i++;
      continue;
    }

    if (c === "`") {
      const run = runLength(s, i, "`");
      const close = codeClose(i + run, run);
      if (close >= 0) {
        flush();
        let code = s.slice(i + run, close).replace(/\n/g, " ");
        if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "") code = code.slice(1, -1);
        out.push({ kind: "code", text: code });
        i = close + run;
      } else {
        buf += s.slice(i, i + run);
        i += run;
      }
      continue;
    }

    if (c === "[" && !inLink) {
      brackets ??= bracketPairs(s, codeClose);
      const close = brackets.get(i) ?? -1;
      const tail = close < 0 ? null : linkTail(s, close + 1);
      if (tail) {
        const label = s.slice(i + 1, close);
        const scheme = SCHEME.exec(tail.dest)?.[1].toLowerCase();
        const href = scheme === "http" || scheme === "https" ? safeHref(tail.dest) : null;
        if (href !== null) {
          flush();
          out.push({ kind: "link", href, children: parseInline(label, depth + 1, true) });
          i = tail.end;
          continue;
        }
        if ((scheme === undefined || scheme === "file") && tail.dest !== "") {
          flush();
          out.push({ kind: "fileLink", label: plainText(parseInline(label, depth + 1, true)), target: tail.dest });
          i = tail.end;
          continue;
        }
        // Any other scheme (`javascript:`, `data:`, `vbscript:`) is not a link: the source stays text.
      }
    }

    if ((c === "h" || c === "H") && !inLink) {
      const auto = autolinkAt(s, i);
      if (auto) {
        flush();
        out.push({ kind: "link", href: auto.href, children: [{ kind: "text", text: auto.text }] });
        i = auto.end;
        continue;
      }
    }

    if ((c === "*" || c === "_" || c === "~") && depth < MAX_DEPTH) {
      const run = runLength(s, i, c);
      const tries: { len: number; kind: "strong" | "em" | "del" }[] =
        c === "~" ? (run === 2 ? [{ len: 2, kind: "del" }] : []) : [
          ...(run >= 2 ? [{ len: 2, kind: "strong" as const }] : []),
          { len: 1, kind: "em" as const },
        ];
      let matched = false;
      if (canOpen(c, s[i - 1], s[i + run])) {
        for (const t of tries) {
          const close = closeFrom(`${c}${t.len}`, i + t.len, () => delimiterClose(s, i + t.len, c, t.len, codeClose));
          if (close < 0) continue;
          flush();
          out.push({ kind: t.kind, children: parseInline(s.slice(i + t.len, close), depth + 1, inLink) });
          i = close + t.len;
          matched = true;
          break;
        }
      }
      if (!matched) {
        buf += s.slice(i, i + run);
        i += run;
      }
      continue;
    }

    buf += c;
    i++;
  }
  flush();
  return out;
}

// ── Plain text ──────────────────────────────────────────────────────────────

function plainText(nodes: readonly Inline[]): string {
  return nodes
    .map((n) => {
      switch (n.kind) {
        case "text":
        case "code":
          return n.text;
        case "fileLink":
          return n.label;
        case "break":
          return " ";
        default:
          return plainText(n.children);
      }
    })
    .join("");
}

function blockText(b: Block): string {
  switch (b.kind) {
    case "paragraph":
    case "heading":
      return plainText(b.children);
    case "code":
      return b.text;
    case "list":
      return b.items.map((item) => item.map(blockText).join(" ")).join(" ");
    case "quote":
      return b.children.map(blockText).join(" ");
    case "rule":
      return "";
    case "table":
      return [b.head, ...b.rows].map((row) => row.map(plainText).join(" ")).join(" ");
  }
}

/**
 * `text` as one plain line for a clipped preview: what a reader sees once
 * the markdown is drawn (`**done**` reads `done`, `[docs](https://…)` reads
 * `docs`, a `# heading`, `- item` or `> quote` loses its marker), with every
 * run of white space one space.
 */
export function stripMarkdownInline(text: string): string {
  return parseMarkdownBlocks(text).map(blockText).join(" ").replace(/\s+/g, " ").trim();
}

// ── Drawing ─────────────────────────────────────────────────────────────────

/** An element to draw: text, a tag with attributes and children, or a node a surface made itself. */
type El = string | { tag: string; attrs?: Readonly<Record<string, string>>; children?: readonly El[] } | { node: Node };

/** How the extension draws what only it can: file chips in text, in code spans, and for file links. Each returns null to draw the default. */
export interface MarkdownDomHooks {
  /** A run of plain text: the nodes to show instead (text and file chips), or null. */
  text?: (text: string) => Node[] | null;
  /** An inline code span: a node to show instead of `<code>`, or null. */
  code?: (code: string) => Node | null;
  /** A `[label](file://…)` or `[label](path)` link: a node to show instead of `<code>label</code>`, or null. */
  fileLink?: (label: string, target: string) => Node | null;
}

const ALIGN_CLASS: Readonly<Record<Exclude<Align, null>, string>> = { left: "md-al", center: "md-ac", right: "md-ar" };

function inlineEls(nodes: readonly Inline[], hooks: MarkdownDomHooks): El[] {
  return nodes.flatMap((n): El[] => {
    switch (n.kind) {
      case "text": {
        const made = hooks.text?.(n.text);
        return made ? made.map((node) => ({ node })) : [n.text];
      }
      case "code": {
        const made = hooks.code?.(n.text);
        return [made ? { node: made } : { tag: "code", children: [n.text] }];
      }
      case "strong":
      case "em":
      case "del":
        return [{ tag: n.kind, children: inlineEls(n.children, hooks) }];
      case "link":
        return [
          { tag: "a", attrs: { href: n.href, target: "_blank", rel: "noopener noreferrer" }, children: inlineEls(n.children, hooks) },
        ];
      case "fileLink": {
        const made = hooks.fileLink?.(n.label, n.target);
        return [made ? { node: made } : { tag: "code", attrs: { class: "md-file" }, children: [n.label] }];
      }
      case "break":
        return [{ tag: "br" }];
    }
  });
}

function blockEls(blocks: readonly Block[], hooks: MarkdownDomHooks): El[] {
  return blocks.map((b): El => {
    switch (b.kind) {
      case "paragraph":
        return { tag: "p", children: inlineEls(b.children, hooks) };
      case "heading":
        // Styled as a heading but not one: a `#` in a message must not join the page's outline or outgrow its card.
        return { tag: "p", attrs: { class: `md-h md-h${b.level}` }, children: inlineEls(b.children, hooks) };
      case "code":
        return { tag: "pre", attrs: { class: "md-code" }, children: [{ tag: "code", children: [b.text] }] };
      case "list":
        return {
          tag: b.ordered ? "ol" : "ul",
          attrs: b.ordered && b.start !== 1 ? { start: String(b.start) } : undefined,
          children: b.items.map((item) => ({ tag: "li", children: blockEls(item, hooks) })),
        };
      case "quote":
        return { tag: "blockquote", children: blockEls(b.children, hooks) };
      case "rule":
        return { tag: "hr" };
      case "table": {
        const cell = (tag: "th" | "td", k: number, content: readonly Inline[]): El => {
          const a = b.align[k];
          return { tag, attrs: a ? { class: ALIGN_CLASS[a] } : undefined, children: inlineEls(content, hooks) };
        };
        return {
          tag: "div",
          attrs: { class: "md-table" },
          children: [
            {
              tag: "table",
              children: [
                { tag: "thead", children: [{ tag: "tr", children: b.head.map((c, k) => cell("th", k, c)) }] },
                ...(b.rows.length > 0
                  ? [{ tag: "tbody", children: b.rows.map((r) => ({ tag: "tr", children: r.map((c, k) => cell("td", k, c)) })) }]
                  : []),
              ],
            },
          ],
        };
      }
    }
  });
}

const VOID = new Set(["br", "hr"]);
const ENTITIES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ENTITIES[c]);

function htmlOf(el: El): string {
  if (typeof el === "string") return escape(el);
  if ("node" in el) return "";
  const attrs = Object.entries(el.attrs ?? {})
    .map(([k, v]) => ` ${k}="${escape(v)}"`)
    .join("");
  return VOID.has(el.tag) ? `<${el.tag}${attrs}>` : `<${el.tag}${attrs}>${(el.children ?? []).map(htmlOf).join("")}</${el.tag}>`;
}

function domOf(doc: Document, el: El): Node {
  if (typeof el === "string") return doc.createTextNode(el);
  if ("node" in el) return el.node;
  const node = doc.createElement(el.tag);
  for (const [k, v] of Object.entries(el.attrs ?? {})) node.setAttribute(k, v);
  for (const child of el.children ?? []) node.append(domOf(doc, child));
  return node;
}

/** `text` drawn as HTML, every value escaped. The caller's container carries the `md-body` class. */
export function renderMarkdownHtml(text: string): string {
  return blockEls(parseMarkdownBlocks(text), {}).map(htmlOf).join("");
}

/** `text` drawn as DOM nodes (no HTML is parsed), for the caller to append to its `md-body` container. */
export function renderMarkdownDom(doc: Document, text: string, hooks: MarkdownDomHooks = {}): Node[] {
  return blockEls(parseMarkdownBlocks(text), hooks).map((el) => domOf(doc, el));
}
