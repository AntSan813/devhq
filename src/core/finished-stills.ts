/**
 * The Deck's Finished cards' stills (design §11): each card's newest still
 * in its run's own workspace's shots/, read from the folder alone. The edge
 * that reads them for the pure Deck (needs.ts): the facts in, the facts
 * with each card's still out.
 */
import type { Facts } from "./facts";
import type { Run } from "./ledger/runs";
import { logWarn, toErrorPayload } from "./logger";
import { waitingList, type FinishedStill } from "./needs";
import { sessionsOf } from "./sessions";
import { listShots, shotUrl } from "./shots";
import { runWorkspace } from "./workspaces";

/** The newest still in the run's own workspace's shots/; null with none. */
function stillOf(run: Run): FinishedStill | null {
  const { ws } = runWorkspace(run);
  // Newest first, so the first still is the newest.
  const still = ws === null ? null : (listShots(ws)?.find((s) => s.kind === "still") ?? null);
  return still && ws && { url: shotUrl(ws.uid, still.name), caption: still.caption };
}

/**
 * The facts with each Finished card's newest still: read only for the
 * cards there are. One that can't be read is left out, and its card shows
 * its quote and move alone: a still never holds up the Deck.
 */
export function withFinishedStills(facts: Facts): Facts {
  const runs = waitingList(facts, sessionsOf(facts)).flatMap((c) => (c.kind === "finished" && c.move.kind === "seen" ? [c.move.run] : []));
  if (runs.length === 0) return facts;
  const read = runs.flatMap((id): [number, FinishedStill | null][] => {
    const run = facts.runs.find((r) => r.id === id);
    if (!run) return [];
    try {
      return [[id, stillOf(run)]];
    } catch (err) {
      logWarn("core", "finished_still_unread", { run: id, ...toErrorPayload(err) });
      return [];
    }
  });
  return { ...facts, finishedStills: Object.fromEntries(read) };
}
