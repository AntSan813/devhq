/**
 * "Open the chat" (design §7, ui-spec W21): where a session's chat is, in
 * this order. Its Remote Control link from the transcript; otherwise its
 * place in Herdr, from the terminal's `where` label and machine, with the
 * attach line; otherwise "No chat to open" and why. Pure: devhq never opens
 * or types into anything here, and the chat is the only place he talks to
 * an agent.
 */
import type { ChatRecord } from "../transcripts/reader";
import type { Harness } from "./harness";
import type { TerminalFacts } from "./terminal";

export type ChatDestination =
  | {
      kind: "remote";
      url: string;
      /** The destination line beneath the control: "Remote Control · <chat title>". */
      line: string;
    }
  | {
      kind: "herdr";
      machine: string;
      /** The terminal's place in the Herdr window: its space, then its tab. */
      place: string[];
      /** What to run at a desk, as text. */
      attach: string[];
      /** "Herdr · devbox › Projects › devhq". */
      line: string;
      /** Why there is no link to open instead. */
      why: string;
    }
  | {
      kind: "none";
      line: "No chat to open";
      why: string;
      attach: string[] | null;
    };

/**
 * The one shape of address devhq opens or redirects to as a chat: a Remote
 * Control session on claude.ai. The link comes from a transcript, a file
 * any agent with file access could write, so it is checked, never trusted.
 */
const CHAT_URL = /^https:\/\/claude\.ai\/code\/session_[A-Za-z0-9_-]+$/;
export const isChatUrl = (url: string): boolean => CHAT_URL.test(url);

/** hc's label for where a terminal sits in the Herdr window: "<space> / <tab>". */
export const WHERE_LABEL = "where";

export interface ChatFacts {
  harness: Pick<Harness, "id" | "can" | "transcripts">;
  chat: ChatRecord | null;
  /** Its live terminal; null when it was lost, or its machine is out of reach. */
  terminal: TerminalFacts | null;
  attach: string[] | null;
  /** The machine's name as he knows it (home's too). */
  machine: string;
  reach: "reachable" | "out-of-reach";
}

/** Why a session has no link devhq can open, in the voice of ui-spec 9.5. */
function noLinkWhy(f: ChatFacts): string {
  if (!f.harness.can.remoteChat || f.harness.transcripts() === null) return `${f.harness.id} has no link devhq can open`;
  if (f.chat === null) return "devhq found no chat link for this session";
  if (f.chat.chatUrl) return "its chat link isn't a Remote Control address devhq opens";
  return `${f.harness.id} wasn't started with Remote Control`;
}

export function chatDestination(f: ChatFacts): ChatDestination {
  if (f.chat?.chatUrl && isChatUrl(f.chat.chatUrl)) {
    return { kind: "remote", url: f.chat.chatUrl, line: f.chat.title ? `Remote Control · ${f.chat.title}` : "Remote Control" };
  }
  const why = noLinkWhy(f);
  if (f.reach === "out-of-reach") return noChat(`${why}, and ${f.machine} is out of reach`, f.attach);
  if (f.terminal === null) return noChat(`${why}, and its terminal is gone`, null);
  const where = f.terminal.labels[WHERE_LABEL]?.trim();
  if (!where) return noChat(`${why}, and it isn't in a Herdr tab`, f.attach);
  const place = where.split(" / ").map((p) => p.trim()).filter((p) => p !== "");
  return {
    kind: "herdr",
    machine: f.machine,
    place,
    attach: f.attach ?? [],
    line: `Herdr · ${[f.machine, ...place].join(" › ")}`,
    why,
  };
}

export function noChat(why: string, attach: string[] | null = null): ChatDestination {
  return { kind: "none", line: "No chat to open", why, attach };
}
