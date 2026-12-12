/**
 * What a Deck page is rendered from: the home verb's result and what the
 * request and the server know. Every region is a pure function of this.
 */
import type { BlockedPromptSnapshot } from "../core/blocked-prompt";
import { DEFAULT_RANGE, LOG_RANGES, type LogRange } from "../core/logbook";
import type { Deck } from "../core/needs";
import type { RouteThreadCounts } from "../core/sea-snapshot";
import type { Home } from "../core/verbs";
import type { ServiceState } from "./service";

/** What the `home` verb returns (verbs.ts). */
export type HomeData = Home;

/** What the page says after an action's redirect, from its query (F1: every action is a post and a redirect). */
export type Flash =
  | { kind: "seen"; event: number; ticket: string }
  | { kind: "unseen" }
  | { kind: "started"; ticket: string; harness: string; resumed: boolean }
  | { kind: "removed"; branch: string; missing: boolean }
  | { kind: "failed"; card: string | null; why: string };

/** What every page's frame shows, beside its own regions: the banners and the tab title (1.4, W14). */
export interface Frame {
  service: ServiceState;
  /** From this machine or a paired device, or pairing is off; otherwise the banner says so. */
  canChange: boolean;
  /** Where `devhq pair` is run. */
  machine: string;
  /** Every card waiting on him: the tab title's count. */
  waiting: number;
}

/** A Deck's count, the cards behind "more" too: what a page's frame signals (W14, W20). */
export const signalsOf = (d: Pick<Deck, "counts">): Pick<Frame, "waiting"> => ({ waiting: d.counts.waiting });

export interface DeckView {
  data: HomeData;
  range: LogRange;
  /** "?range=…" when the range isn't the default: actions carry it back. */
  query: string;
  /** From this machine or a paired device, or pairing is off; otherwise controls read "Pair this device". */
  canChange: boolean;
  /** Where `devhq pair` is run. */
  machine: string;
  service: ServiceState;
  flash: Flash | null;
  /**
   * Tidy's Remove of a merged workspace, its first press made without the
   * script (N3): the line's workspace.ready, the server's token for the
   * second press, how long it has left (the script disarms the button
   * then), and what else goes, said beneath the armed button. Null when
   * nothing is armed.
   */
  armed: { event: number; token: string; ms: number; also: string | null } | null;
  /** The live hub's generation when this was rendered: the stream says whether anything changed since. */
  gen: number;
  /** Active Chrome annotation thread counts per route key (omitted/empty when unavailable). */
  routeThreads?: Readonly<Record<string, RouteThreadCounts>>;
  /** The registered projects, sorted: what a chat on the sea may be mapped to. */
  projects?: readonly string[];
  /** Each Blocked card's prompt, by card key, for a session devhq can answer in Herdr: read from its screen, or hc's message alone when that read is slow. */
  prompts?: Readonly<Record<string, BlockedPromptSnapshot>>;
}

export const frameOf = (v: DeckView): Frame => ({
  service: v.service,
  canChange: v.canChange,
  machine: v.machine,
  ...signalsOf(v.data),
});

export function rangeOf(params: URLSearchParams): LogRange {
  const asked = params.get("range");
  return LOG_RANGES.find((r) => r.range === asked)?.range ?? DEFAULT_RANGE;
}

export const rangeQuery = (range: LogRange): string => (range === DEFAULT_RANGE ? "" : `?range=${range}`);

export function flashOf(params: URLSearchParams): Flash | null {
  const failed = params.get("why");
  if (failed !== null) return { kind: "failed", card: params.get("failed"), why: failed };
  switch (params.get("done")) {
    case "seen": {
      const event = Number(params.get("event"));
      const ticket = params.get("ticket");
      return Number.isSafeInteger(event) && ticket ? { kind: "seen", event, ticket } : null;
    }
    case "unseen":
      return { kind: "unseen" };
    case "removed": {
      const branch = params.get("branch");
      return branch ? { kind: "removed", branch, missing: params.get("missing") === "1" } : null;
    }
    case "started":
    case "resumed": {
      const [ticket, harness] = [params.get("ticket"), params.get("harness")];
      return ticket && harness ? { kind: "started", ticket, harness, resumed: params.get("done") === "resumed" } : null;
    }
    default:
      return null;
  }
}
