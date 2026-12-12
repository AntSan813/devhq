/**
 * Which rows of a redrawn list arrived and which left, so the Tasks list can
 * slide new threads in and fold removed ones away even though every redraw
 * builds the list afresh. Pure: the side panel keeps the snapshot between
 * drawings and does the DOM work.
 */

/** As long as `.thread-item[data-entering]`'s longest animation (its glow) in sidepanel.css. */
export const THREAD_ENTER_MS = 900;
/** As long as `.thread-item[data-leaving]`'s transition in sidepanel.css. */
export const THREAD_EXIT_MS = 200;

/** One drawing of a list: which view it was (filter, scope, page, hub) and the rows in it. */
export interface ListSnapshot {
  readonly view: string;
  readonly ids: readonly string[];
}

export interface ListMotion {
  /** Rows still sliding in, each with the time its slide began, so a redraw meanwhile resumes it rather than replaying it. */
  readonly entering: ReadonlyMap<string, number>;
  /** Rows the last drawing had and this one does not. */
  readonly leaving: readonly string[];
}

const STILL: ListMotion = { entering: new Map(), leaving: [] };

/**
 * Compares a drawing with the last one. The first drawing, or one of another
 * view, moves nothing: those rows did not arrive or leave, the developer
 * switched to them.
 */
export function diffListRows(
  prev: ListSnapshot | null,
  next: ListSnapshot,
  entering: ReadonlyMap<string, number>,
  now: number,
): ListMotion {
  if (!prev || prev.view !== next.view) return STILL;
  const before = new Set(prev.ids);
  const after = new Set(next.ids);
  const stillEntering = new Map<string, number>();
  for (const id of next.ids) {
    const since = before.has(id) ? entering.get(id) : now;
    if (since !== undefined && now - since < THREAD_ENTER_MS) stillEntering.set(id, since);
  }
  return { entering: stillEntering, leaving: prev.ids.filter((id) => !after.has(id)) };
}
