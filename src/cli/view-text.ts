/**
 * How the command line writes the view verbs' results (core/view-verbs.ts):
 * each view with its place, its count and its address, and what undoes a
 * change.
 */
import { bold, dim, icons } from "../ui";

type Lines = string[];

interface ViewOut {
  name: string;
  query: string;
  count?: number;
}

const address = (q: string): string => (q === "" ? "the Chart as it opens" : q);
const undoLine = (event: number | null): Lines => (event === null ? [] : [dim(`  Undo: devhq undo ${event}`)]);

export function viewListText(r: { views: ViewOut[] }): Lines {
  if (r.views.length === 0) return [`${icons.arrow} No saved views. devhq view save "<name>" --query "<address>" saves one.`];
  const name = Math.max(...r.views.map((v) => v.name.length));
  const count = Math.max(...r.views.map((v) => String(v.count ?? "").length));
  return r.views.map((v, i) => `  ${String(i + 1).padStart(2)}  ${v.name.padEnd(name)}  ${String(v.count ?? "").padStart(count)}  ${dim(address(v.query))}`);
}

export function viewSaveText(r: { view: ViewOut; made: boolean; changed: boolean; event: number | null }): Lines {
  if (!r.changed) return [`${icons.arrow} ${r.view.name} is that view already.`];
  return [`${icons.check} ${r.made ? "Saved the view" : "Saved over"} ${bold(r.view.name)}: ${address(r.view.query)}`, ...undoLine(r.event)];
}

export const viewRmText = (r: { view: ViewOut; event: number }): Lines => [`${icons.check} Removed the view ${bold(r.view.name)}.`, ...undoLine(r.event)];

export function viewMoveText(r: { view: ViewOut; to: number; changed: boolean; event: number | null }): Lines {
  if (!r.changed) return [`${icons.arrow} ${r.view.name} is number ${r.to} in the list already.`];
  return [`${icons.check} ${bold(r.view.name)} is number ${r.to} in the list now.`, ...undoLine(r.event)];
}

export const viewRestoreText = (r: { view: ViewOut & { position: number } }): Lines => [
  `${icons.check} The view ${bold(r.view.name)} is back, number ${r.view.position + 1} in the list.`,
];
