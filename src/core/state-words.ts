/**
 * The one word devhq gives a session's state (ui-spec 9.3), from facts:
 * what hc reports, whether its terminal was lost, whether a Finished card
 * stands for it, and when its transcript last moved. A session has one
 * status, hc's (V3); the transcript only says "quiet" while hc says working.
 */
import type { TerminalStatus } from "./agents/terminal";
import { MINUTE_MS } from "./when";

export type StateWord = "sailing" | "quiet" | "anchored" | "finished" | "blocked" | "error" | "lost" | "no-report";

export interface WordMeaning {
  /** How a row, a card or a boat's name writes it. */
  text: string;
  /** The Glance count it is counted in (ui-spec 2.1); null for none. */
  counted: "waiting" | "sailing" | "anchored" | null;
}

export const WORDS: Readonly<Record<StateWord, WordMeaning>> = {
  sailing: { text: "sailing", counted: "sailing" },
  quiet: { text: "quiet", counted: "sailing" },
  anchored: { text: "anchored", counted: "anchored" },
  finished: { text: "finished", counted: "waiting" },
  blocked: { text: "blocked on you", counted: "waiting" },
  error: { text: "hit an error", counted: "waiting" },
  lost: { text: "lost", counted: "waiting" },
  "no-report": { text: "no report", counted: null },
};

/** A working session whose transcript has been silent this long is quiet. */
export const QUIET_AFTER_MS = 10 * MINUTE_MS;

export interface WordFacts {
  /** What hc reports; null when there is no terminal to ask (lost, or its machine out of reach). */
  status: TerminalStatus | null;
  lost: boolean;
  /** It is done and he hasn't looked: a Finished card stands for it. */
  finishedUnseen: boolean;
  /** When its transcript last moved; null for a harness with no reader, or no chat matched. */
  transcriptAt: number | null;
  now: number;
}

/**
 * The word for a session. A done session he has looked at needs nothing,
 * so it is anchored, as one hc reports idle is: 9.3 gives "finished" only
 * while he hasn't looked. It counts in Anchored too, though ui-spec 2.1
 * says Anchored is "hc reports idle": the orchestrator ruled a seen done
 * session anchored, since nothing waits on it, and 2.1 is being amended to
 * say so (S1 fix review, 2026-11-25). Don't move it to "no report".
 */
export function stateWord(f: WordFacts): StateWord {
  if (f.lost) return "lost";
  switch (f.status) {
    case "working":
      return f.transcriptAt !== null && f.now - f.transcriptAt >= QUIET_AFTER_MS ? "quiet" : "sailing";
    case "idle":
      return "anchored";
    case "done":
      return f.finishedUnseen ? "finished" : "anchored";
    case "blocked":
      return "blocked";
    case "error":
      return "error";
    default:
      return "no-report";
  }
}
