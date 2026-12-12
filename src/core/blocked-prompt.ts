/**
 * A blocked agent's prompt as answers he can press (pure, no I/O): read from
 * the bottom of its screen, else from hc's status message, else the two
 * keys every prompt takes (Enter and Esc).
 *
 * The answers amend ui-spec W24 ("a question's choices, shown as text, never
 * as controls"): he asked to approve plans from the interface. They stay
 * exact: a numbered menu's labels are the screen's, never a paraphrase, and
 * each answer is the keys a person at the terminal would press.
 *
 * The menu shapes are Claude Code's (its plan-approval and permission
 * dialogs: "❯ 1. Yes", boxed in "│"), Codex's and Antigravity's ("› 1. …"),
 * and any `[y/N]` line. A menu is read from its cursor (❯ › > ●) so its keys
 * move from where the cursor is now: a response names the status message it
 * was drawn for (blocked-respond.ts), so it isn't pressed into a prompt that
 * changed since.
 */
import { HARNESS } from "./agents/harness";
import type { BlockedKind } from "./agents/terminal";
import type { BlockedPromptOption, BlockedPromptSnapshot } from "./chrome-protocol";
import type { HarnessId } from "./harness-id";

export type { BlockedPromptOption, BlockedPromptSnapshot } from "./chrome-protocol";

export interface BlockedPromptInput {
  /** Whose prompt it is: its harness reads hc's question message (describeBlocked); "shell" or null reads none. */
  harness: HarnessId | "shell" | null;
  blockedKind: BlockedKind | null;
  message: string | null;
  /** The terminal's screen as hc read it; "" when it couldn't be read. */
  screenText: string;
}

const EXCERPT_LINES = 18;
const EXCERPT_CHARS = 1_200;
/** How far up the screen a prompt is looked for: the dialog sits at its bottom. */
const TAIL_LINES = 30;
const MAX_OPTIONS = 9;
const MAX_LABEL = 160;

// CSI (colours, cursor moves), OSC (titles, links; ended by BEL or ST), one with intermediates (ESC ( B picks a
// character set), then any other two-byte escape.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]+[0-~]|\x1b[@-Z\\-_]/g;
// Every control character but newline and tab, a carriage return among them.
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g;

/** A screen's text without colour codes, cursor moves or other control characters. */
export function stripTerminalCodes(text: string): string {
  return text.replace(ANSI, "").replace(CONTROL, "");
}

// A dialog's frame: box-drawing borders either side of its line.
const FRAME = /^[\s│┃║|]+|[\s│┃║|]+$/g;
const CURSORS = new Set(["❯", "›", ">", "●"]);
const OPTION_LINE = /^([❯›>●•*])?\s*(\d)[.)]\s+(\S.*)$/;

const POSITIVE = /^(yes|approve|allow|accept|proceed|continue)\b/i;
const NEGATIVE = /^(no|deny|reject|cancel|decline|abort)\b/i;
// The option that opens a box to type in ("Type here to tell Claude what to change", "Tell Codex what to do differently", "Other").
const FREE_TEXT = /^type here|^tell\b.*\bwhat to\b|^other\b/i;
const YES_NO = /\[(?:y\/n|Y\/n|y\/N)\]|\((?:y\/n|Y\/n|y\/N)\)/;

interface MenuLine {
  /** Its line in the tail. */
  at: number;
  index: number;
  label: string;
  cursor: boolean;
}

function menuLine(raw: string, at: number): MenuLine | null {
  const m = OPTION_LINE.exec(raw.replace(FRAME, ""));
  if (!m) return null;
  const label = m[3].trim().slice(0, MAX_LABEL);
  return { at, index: Number(m[2]), label, cursor: m[1] !== undefined && CURSORS.has(m[1]) };
}

/** At most this many lines with text may follow a menu's last option (its hints, a dialog's border): further up, a numbered list is the plan's, not its answers. */
const MENU_FOOT_LINES = 6;

/**
 * The numbered menu at the bottom of `tail`: an option 1, then 2, 3… in
 * order below it (a description or wrapped line may sit between two), at
 * least two, with little after it.
 */
function lastMenu(tail: readonly string[]): MenuLine[] | null {
  const lines = tail.flatMap((l, i) => menuLine(l, i) ?? []);
  for (let start = lines.length - 1; start >= 0; start--) {
    if (lines[start].index !== 1) continue;
    const menu = [lines[start]];
    for (const l of lines.slice(start + 1)) {
      if (l.index !== menu.length + 1 || menu.length === MAX_OPTIONS) break;
      menu.push(l);
    }
    if (menu.length < 2) continue;
    const after = tail.slice(menu[menu.length - 1].at + 1).filter((l) => l.replace(FRAME, "").replace(/[─━═╰╯╭╮┄-]/g, "") !== "");
    return after.length <= MENU_FOOT_LINES ? menu : null;
  }
  return null;
}

/** What moving from option `from` to option `to` and choosing it presses. */
export function menuKeys(from: number, to: number, choose = true): string[] {
  const moves = Array<string>(Math.abs(to - from)).fill(to > from ? "down" : "up");
  return choose ? [...moves, "enter"] : moves;
}

const cancel = (label = "Cancel (Esc)"): BlockedPromptOption => ({ id: "cancel", index: 0, label, selected: false, keys: ["esc"], tone: "danger" });

/** Tones: the first yes-like answer is the primary one (option 1 when none reads as yes, unless it reads as no); a no-like one is danger. */
function toned(options: Omit<BlockedPromptOption, "tone">[]): BlockedPromptOption[] {
  const danger = (o: { label: string }) => NEGATIVE.test(o.label);
  const primary = options.find((o) => POSITIVE.test(o.label)) ?? options.find((o) => o.index === 1 && !danger(o));
  return options.map((o) => ({ ...o, tone: o === primary ? "primary" : danger(o) ? "danger" : "default" }));
}

/** With Cancel (Esc) added when no answer already says no. */
const withCancel = (options: BlockedPromptOption[]): BlockedPromptOption[] => (options.some((o) => o.tone === "danger") ? options : [...options, cancel()]);

/** The screen's lines up to `end` (exclusive), blank edges trimmed, at most 18 lines and 1200 characters, its last kept. */
function excerptOf(lines: readonly string[], end: number): string {
  const kept = lines.slice(0, end);
  while (kept.length > 0 && kept[kept.length - 1].trim() === "") kept.pop();
  const last = kept.slice(-EXCERPT_LINES);
  while (last.length > 0 && last[0].trim() === "") last.shift();
  const text = last.join("\n");
  return text.length <= EXCERPT_CHARS ? text : text.slice(text.length - EXCERPT_CHARS);
}

export function parseBlockedPrompt(input: BlockedPromptInput): BlockedPromptSnapshot {
  const { blockedKind: kind, message } = input;
  const lines = stripTerminalCodes(input.screenText).split("\n").map((l) => l.replace(/\s+$/, ""));
  const tailStart = Math.max(0, lines.length - TAIL_LINES);
  const tail = lines.slice(tailStart);
  const base = { kind, message, title: message ? `Blocked: ${message}` : "Blocked" };

  const menu = lastMenu(tail);
  if (menu) {
    const from = menu.find((o) => o.cursor)?.index ?? 1;
    const freeText = menu.find((o) => FREE_TEXT.test(o.label)) ?? null;
    const options = toned(
      menu
        .filter((o) => o !== freeText)
        .map((o) => ({ id: `opt-${o.index}`, index: o.index, label: o.label, selected: o.index === from, keys: menuKeys(from, o.index) })),
    );
    return {
      ...base,
      excerpt: excerptOf(lines, tailStart + menu[menu.length - 1].at + 1),
      options: withCancel(options),
      allowsFreeText: freeText !== null,
      freeTextKeys: freeText ? menuKeys(from, freeText.index, false) : [],
    };
  }

  const excerpt = excerptOf(lines, lines.length);
  const lastLines = tail.filter((l) => l.trim() !== "").slice(-5);
  if (lastLines.some((l) => YES_NO.test(l))) {
    return {
      ...base,
      excerpt,
      options: [
        { id: "yes", index: 0, label: "Approve (y)", selected: false, keys: ["y", "enter"], tone: "primary" },
        { id: "no", index: 0, label: "Deny (n)", selected: false, keys: ["n", "enter"], tone: "danger" },
      ],
      allowsFreeText: false,
      freeTextKeys: [],
    };
  }

  const harness = input.harness && input.harness !== "shell" ? HARNESS[input.harness] : null;
  const view = kind === "question" && message !== null ? (harness?.describeBlocked?.(kind, message) ?? null) : null;
  if (view?.options && view.options.length >= 2) {
    const options = toned(view.options.map((label, i) => ({ id: `opt-${i + 1}`, index: i + 1, label, selected: i === 0, keys: menuKeys(1, i + 1) })));
    return { ...base, excerpt, options: withCancel(options), allowsFreeText: true, freeTextKeys: [] };
  }

  const approving = kind === "permission" || /^approve\b/i.test(message ?? "");
  return {
    ...base,
    excerpt,
    options: [
      { id: "enter", index: 0, label: approving ? "Approve (Enter)" : "Confirm (Enter)", selected: false, keys: ["enter"], tone: "primary" },
      cancel(approving ? "Deny (Esc)" : "Cancel (Esc)"),
    ],
    allowsFreeText: true,
    freeTextKeys: [],
  };
}
