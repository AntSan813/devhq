/**
 * The view.* verbs (design §7): his saved views of the Chart, listed with
 * the count each holds now, saved from a page's address (C2: nothing is
 * saved silently, so only this saves one), removed and moved in the list,
 * each change with its undo (ledger/views.ts). core/views.ts says what a
 * view is and does.
 */
import { chartRows, readChartLedger } from "./chart";
import { readFacts } from "./facts";
import { findViewOrThrow, listViews, moveView, removeView, restoreView, saveView, type Who } from "./ledger/views";
import { sessionsOf } from "./sessions";
import { countView, parseViewQuery, viewQuery, type View } from "./views";
import type { Args, VerbContext, VerbResult, Written } from "./verbs";

const who = (ctx: VerbContext): Who => ({ actor: ctx.actor, actor_ref: ctx.actorRef });

/** A view as the verbs answer with it: its fields and its address. */
const withQuery = (v: View) => ({ ...v, query: viewQuery(v) });

/** Every saved view, in the list's order, with its address and how many tickets it holds now. */
export async function viewList(_args: Args, ctx: VerbContext): Promise<VerbResult> {
  const facts = await readFacts({ terminals: ctx.backends, transcripts: ctx.transcripts, fuel: ctx.fuel, now: ctx.now() });
  const rows = chartRows(facts, sessionsOf(facts), readChartLedger());
  return { views: listViews().map((v) => ({ ...withQuery(v), count: countView(v, rows) })) };
}

/** Save the view an address names (a page's query, or the whole address), as a new view, or over the one `view` names. */
export function viewSave(args: Args, ctx: VerbContext): Written {
  const spec = parseViewQuery((args.query as string | undefined) ?? "");
  const over = args.view === undefined ? undefined : findViewOrThrow(args.view as string).id;
  const saved = saveView({ name: args.name as string, spec, over, by: who(ctx), at: ctx.now() });
  return { result: { view: withQuery(saved.view), made: over === undefined, changed: saved.event !== null, event: saved.event?.id ?? null, undo: saved.undo } };
}

export function viewRm(args: Args, ctx: VerbContext): Written {
  const gone = removeView(findViewOrThrow(args.view as string).id, who(ctx), ctx.now());
  return { result: { view: withQuery(gone.view), event: gone.event.id, undo: gone.undo } };
}

export function viewMove(args: Args, ctx: VerbContext): Written {
  const moved = moveView(findViewOrThrow(args.view as string).id, args.to as number, who(ctx), ctx.now());
  return { result: { view: withQuery(moved.view), from: moved.from, to: moved.to, changed: moved.event !== null, event: moved.event?.id ?? null, undo: moved.undo } };
}

/** view.rm's undo: the removed view back, with its id, fields and place. */
export function viewRestore(args: Args, ctx: VerbContext): Written {
  const back = restoreView(args.event as number, who(ctx), ctx.now());
  return { result: { view: withQuery(back.view), event: back.event?.id ?? null, undo: back.undo } };
}
