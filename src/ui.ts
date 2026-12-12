// ── Terminal formatting ──────────────────────────────────────────────────────

const isColor = process.stdout.isTTY !== false;

const c = (code: number, text: string) =>
  isColor ? `\x1b[${code}m${text}\x1b[0m` : text;

export const dim = (s: string) => c(2, s);
export const bold = (s: string) => c(1, s);
export const green = (s: string) => c(32, s);
export const red = (s: string) => c(31, s);
export const yellow = (s: string) => c(33, s);
export const cyan = (s: string) => c(36, s);

export const icons = {
  check: green("✓"),
  cross: red("✗"),
  arrow: cyan("→"),
  dot: dim("·"),
  warn: yellow("!"),
} as const;

export function log(...args: unknown[]) {
  console.log(...args);
}

export function error(msg: string) {
  console.error(`${icons.cross} ${msg}`);
}

export function warn(msg: string) {
  console.log(`${icons.warn} ${yellow(msg)}`);
}

export function success(msg: string) {
  console.log(`${icons.check} ${msg}`);
}

export function info(msg: string) {
  console.log(`${icons.arrow} ${msg}`);
}

export function step(msg: string) {
  process.stdout.write(`${icons.dot} ${dim(msg)}...`);
  return {
    done: (result?: string) => {
      process.stdout.write(`\r${icons.check} ${msg}${result ? ` ${dim(result)}` : ""}\n`);
    },
    fail: (reason?: string) => {
      process.stdout.write(`\r${icons.cross} ${msg}${reason ? ` ${red(reason)}` : ""}\n`);
    },
  };
}

/**
 * A `step` line for each of a run of named steps (core/all-or-nothing.ts's
 * onStep): each line closes when the next step begins, and the last when
 * the run ends with `done` or `fail`. `say` writes a line (default: this
 * terminal's stdout).
 */
export function stepLines(prefix = "", say: (msg: string) => ReturnType<typeof step> = step) {
  let current: ReturnType<typeof step> | null = null;
  const close = (how: "done" | "fail") => {
    current?.[how]();
    current = null;
  };
  return {
    onStep: (name: string) => {
      close("done");
      current = say(prefix + name.charAt(0).toUpperCase() + name.slice(1));
    },
    done: () => close("done"),
    fail: () => close("fail"),
  };
}

/**
 * Pad a string to a visible width, accounting for ANSI escape codes.
 */
function padVisible(str: string, width: number): string {
  const visible = stripAnsi(str).length;
  return str + " ".repeat(Math.max(0, width - visible));
}

/** A table's lines: columns padded to their widest cell, under `headers` and a rule when given. */
export function tableLines(rows: string[][], headers?: string[]): string[] {
  const allRows = headers ? [headers, ...rows] : rows;
  const widths = allRows[0].map((_, col) =>
    Math.max(...allRows.map((row) => stripAnsi(row[col] || "").length))
  );
  return [
    ...(headers
      ? [headers.map((h, i) => bold(padVisible(h, widths[i]))).join("  "), widths.map((w) => dim("─".repeat(w))).join("  ")]
      : []),
    ...(headers ? rows : allRows).map((row) => row.map((cell, i) => padVisible(cell, widths[i])).join("  ")),
  ];
}

export function table(rows: string[][], headers?: string[]) {
  for (const line of tableLines(rows, headers)) log(line);
}

// ── Layout helpers ──────────────────────────────────────────────────────────

/** How long before `now` the moment `at` was (both epoch ms): "just now", "5m ago", "3h ago", "2d ago". */
export function timeSince(at: number, now = Date.now()): string {
  const seconds = Math.floor((now - at) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

/**
 * Strip ANSI escape codes for accurate length calculation.
 */
export function stripAnsi(str: string): string {
  return str.replace(/\x1b\[[0-9;]*m/g, "");
}

/**
 * Print a horizontal divider.
 */
export function divider(width = 44) {
  log(`  ${dim("─".repeat(width))}`);
}

/** Aligned key-value pairs with dimmed keys, as lines. */
export function keyValueLines(pairs: [string, string][]): string[] {
  const maxKey = Math.max(...pairs.map(([k]) => k.length));
  return pairs.map(([key, value]) => `  ${dim(key.padEnd(maxKey))}  ${value}`);
}

/**
 * Print aligned key-value pairs with dimmed keys.
 */
export function keyValue(pairs: [string, string][]) {
  for (const line of keyValueLines(pairs)) log(line);
}

/** Suggested next commands with descriptions, as lines, after a blank one. */
export function nextStepsLines(items: [string, string][]): string[] {
  const maxCmd = Math.max(...items.map(([cmd]) => cmd.length));
  return ["", ...items.map(([cmd, desc]) => `  ${dim("$")} ${cmd.padEnd(maxCmd)}  ${dim(desc)}`)];
}

/**
 * Print suggested next commands with descriptions.
 */
export function nextSteps(items: [string, string][]) {
  for (const line of nextStepsLines(items)) log(line);
}

/** A labeled header line between blank ones: → project [branch] offset +N */
export const headerLines = (label: string): string[] => ["", `${icons.arrow} ${label}`, ""];

/**
 * Print a labeled header line: → project [branch] offset +N
 */
export function header(label: string) {
  for (const line of headerLines(label)) log(line);
}

/**
 * Print a "What's next" narrative paragraph followed by a "Try it" block of
 * copy-pasteable commands. Each command is preceded by a `# description`
 * comment line and followed by a blank line group separator (except after the
 * last command). No `$` prompt prefix on commands, so triple-click yields a
 * clean copy.
 */
export function whatsNext(
  narrative: string,
  commands: Array<[cmd: string, desc: string]>,
): void {
  for (const line of whatsNextLines(narrative, commands)) log(line);
}

/** whatsNext's lines. */
export function whatsNextLines(narrative: string, commands: Array<[cmd: string, desc: string]>): string[] {
  return [
    "",
    bold("What's next:"),
    wrap(narrative, { width: 70, indent: 2 }),
    "",
    bold("Try it:"),
    ...commands.flatMap(([cmd, desc], i) => [`  ${dim("# " + desc)}`, `  ${cmd}`, ...(i < commands.length - 1 ? [""] : [])]),
  ];
}

/**
 * Word-wrap `text` to `width` visible columns, prefixing every line with
 * `indent` spaces. Greedy algorithm; words longer than the content width
 * are placed on their own line as-is (may exceed width).
 */
export function wrap(
  text: string,
  opts: { width: number; indent: number },
): string {
  const indent = " ".repeat(opts.indent);
  const max = Math.max(1, opts.width - opts.indent);
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (!line) {
      line = word;
    } else if (line.length + 1 + word.length <= max) {
      line += " " + word;
    } else {
      lines.push(indent + line);
      line = word;
    }
  }
  if (line) lines.push(indent + line);
  return lines.join("\n");
}

export class DevhqError extends Error {
  constructor(
    message: string,
    public code: string,
    /**
     * `field`: the argument or setting it is about, so a form can say it beside that field. `pageHint`: the fix as a
     * page says it, where `hint` names the command line's flags, which a page has none of. `pageMessage`: the refusal
     * as a page says it, one sentence of the fact, where the message is the command line's (a list of what it found).
     */
    public detail?: { why?: string; hint?: string; pageHint?: string; pageMessage?: string; field?: string },
  ) {
    super(message);
    this.name = "DevhqError";
  }
}

/**
 * Render a DevhqError to stdout in the standard error format:
 *   ✗ <message>
 *
 *     <why, wrapped at 70 cols, indented 2>
 *
 *     → <hint>
 * Sections appear only if their detail field is set.
 */
export function renderDevhqError(err: DevhqError): void {
  error(err.message);
  if (err.detail?.why) {
    log();
    log(wrap(err.detail.why, { width: 70, indent: 2 }));
  }
  if (err.detail?.hint) {
    log();
    log(`  ${icons.arrow} ${err.detail.hint}`);
  }
}
