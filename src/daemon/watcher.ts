/**
 * Everything the watcher does in the background, in one place, so devhq
 * watch, devhq serve and devhq watch --once can't drift apart: the
 * supervisor (runs, from hc), the services under live runs, and the
 * workspaces' pull requests (GitHub, through gh).
 * Whoever runs it holds the watcher lock (lock.ts): one watcher per data
 * folder.
 */
import type { Terminal } from "../core/agents/terminal";
import type { EventRow } from "../core/ledger/events";
import { prPoller } from "./poller";
import { checkServices, watchServices } from "./services";
import { supervisor, type ReconcileResult } from "./supervisor";

/** What the watcher watches, as its start line names it. */
export const WATCHED = "Herdr, the services under live runs, and the pull requests";

export interface WatcherOutput {
  onWrite?(event: EventRow): void;
  onNote?(line: string): void;
}

/** Every loop side by side, until `signal` aborts. */
export async function runWatcher(o: WatcherOutput & { terminal: Terminal; signal: AbortSignal }): Promise<void> {
  const out = { onWrite: o.onWrite, onNote: o.onNote };
  await Promise.all([
    supervisor({ terminal: o.terminal, ...out }).run(o.signal),
    watchServices({ signal: o.signal, ...out }),
    prPoller(out).run(o.signal),
  ]);
}

/** Each of them once: what `devhq watch --once` runs. Notes (gh's troubles) go to `onNote`. */
export async function watchOnce(o: { terminal: Terminal; onNote?(line: string): void }): Promise<ReconcileResult> {
  const { wrote, unchecked } = await supervisor({ terminal: o.terminal }).reconcile();
  const services = checkServices().wrote;
  const polled = await prPoller({ onNote: o.onNote }).pass();
  return { wrote: [...wrote, ...services, ...polled.wrote], unchecked };
}
