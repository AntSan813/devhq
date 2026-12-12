import { parseArgs } from "../core/args";
import { humanOut, withJsonErrors } from "../core/cli-json";
import { hcTerminal } from "../core/agents/terminal-hc";
import type { EventRow } from "../core/ledger/events";
import { getTicketById } from "../core/tickets";
import { takeWatcherLock, watcherLockFile } from "../daemon/lock";
import { SERVICE_CHECK_MS } from "../daemon/services";
import { POLL_MS } from "../daemon/supervisor";
import { FAST_MS, SLOW_MS } from "../daemon/poller";
import { runWatcher, WATCHED, watchOnce } from "../daemon/watcher";
import { devhqDir } from "../core/paths";
import { DevhqError, dim, icons } from "../ui";
import { install, status, uninstall } from "./watch-unit";

/** How long `--once` waits for another watcher (another --once, usually) before it skips. */
const ONCE_WAIT_MS = 5_000;

const USAGE = `Usage: devhq watch [--once] [--json]
       devhq watch install|uninstall|status [--json]

  Follows Herdr and records what happens to the runs devhq tracks while you
  are away: blocked, unblocked, finished (once a turn) and ended (exited,
  failed, stopped or lost, which also ends the run), and services under a
  live run that die or come back. It polls GitHub, through gh, for each
  workspace's pull requests: opened, merged, a review or a failed check
  arrived, and a workspace ready (every commit of it merged, and removing
  it would lose nothing) or, with commits since or a pull request open on
  it again, no longer. It writes
  those as events. It never sends
  anything to a session, it records nothing for a session on no ticket,
  and no other command needs it running. One watcher runs per data folder (~/.devhq): a second exits 1,
  naming the first's pid.

  With no flags it runs in the foreground until Ctrl-C: Herdr's events
  stream, every live run checked again every ${POLL_MS / 1000} s, their services every
  ${SERVICE_CHECK_MS / 1000} s, and a
  workspace's pull requests every ${FAST_MS / 1000} s while a run is live in it or one
  is open, else every ${SLOW_MS / 60_000} min, within GitHub's rate limit. With gh missing
  or logged out the pull requests are unknown: it says so once and records
  nothing for them. devhq serve runs the same watcher beside the pages.

  --once      Do each of those once: check every live run and its services,
              ask GitHub about every workspace's pull requests, print what
              that wrote, and exit. It exits
              non-zero when hc couldn't be asked about a run (hc down, or
              its machine off-line); gh's troubles are said, and never fail
              it. With another watcher running it waits up to ${ONCE_WAIT_MS / 1000} s for
              it, then skips (exit 0): that one does it.
  --json      One JSON line per event written, human text on stderr. With
              --once, exactly one line: {"ok", "wrote", "unchecked"}, or
              {"ok", "wrote", "unchecked", "skipped"} (why) when it skipped.

  install     Write the devhq user unit, ~/.config/systemd/user/devhq.service,
              which runs this devhq's \`devhq serve\`, and print the systemctl
              line that starts it. This command never runs systemctl.
  uninstall   Remove that file; refused while systemd has the unit enabled.
  status      Whether the unit is installed, current and enabled, and when a
              watcher under this home last heard from Herdr.`;

/** The devhq user unit's subcommands: files written, removed and read, never systemctl. */
const UNIT: Record<string, (args: string[]) => Promise<void>> = { install, uninstall, status };

/** What a reviewer did, by the review's state. */
const REVIEWED: Readonly<Record<string, string>> = { APPROVED: "approved", CHANGES_REQUESTED: "requested changes", COMMENTED: "commented" };

/** An event as --json prints it: data and undo as objects. */
const shown = (e: EventRow) => ({ ...e, data: JSON.parse(e.data), undo: e.undo === null ? null : JSON.parse(e.undo) });

/** One line for an event: when, what, which run of which ticket, and its facts. */
export function describeEvent(e: EventRow): string {
  const time = new Date(e.at).toTimeString().slice(0, 8);
  const d = JSON.parse(e.data) as Record<string, unknown>;
  const facts = (() => {
    switch (e.kind) {
      case "run.blocked":
        return `${d.blockedKind ?? "blocked"}: ${d.message ?? "(Herdr gave no message)"}`;
      case "run.unblocked":
        return `now ${d.status}`;
      case "run.finished":
        return `turn ${d.turn}${d.message ? `: ${d.message}` : ""}`;
      case "run.ended":
        return `${d.reason}${d.exitCode === null ? "" : `, exit ${d.exitCode}`}${d.exitSignal === null ? "" : `, signal ${d.exitSignal}`}`;
      case "service.died":
      case "service.restarted":
        return `${d.service} (pid ${d.pid}) in ${d.dir}`;
      case "pr.opened":
      case "pr.merged":
        return `PR ${d.number}: ${d.title}`;
      case "review.arrived":
        return `PR ${d.number}: ${typeof d.check === "string" ? `${d.check} failed` : `${d.reviewer} ${REVIEWED[String(d.state)] ?? "reviewed"}`}`;
      case "workspace.ready":
        return `${d.branch}: PR ${(d.prs as number[]).join(", ")} merged, nothing unsaved`;
      case "workspace.unready":
        return `${d.branch}: ${d.why}`;
      default:
        return e.data;
    }
  })();
  const ticket = e.ticket_id === null ? null : getTicketById(e.ticket_id);
  const of = ticket ? ` on ${ticket.slug}` : "";
  const whose = e.run_id !== null ? `run #${e.run_id}${of}` : e.project !== null ? `${e.project}${of}` : of.trim();
  return `${time}  ${e.kind.padEnd(17)} ${whose}  ${facts}`;
}

export async function run(args: string[]): Promise<void> {
  const unit = UNIT[args[0]];
  if (unit) return unit(args.slice(1));
  const { flags } = parseArgs(args, { once: "boolean", json: "boolean", help: { kind: "boolean", alias: "h" } }, USAGE, 0);
  if (flags.help) {
    console.log(USAGE);
    return;
  }
  const json = flags.json === true;
  await withJsonErrors(json, () => (flags.once ? once(json) : follow(json)));
}

const anotherWatcher = (pid: number | null) => `another watcher is running (pid ${pid ?? "unknown"})`;
const capitalized = (s: string) => s[0].toUpperCase() + s.slice(1);

/** Run `fn` holding this data folder's watcher lock, or say who holds it. */
async function holdingLock<T>(waitMs: number, fn: () => Promise<T>): Promise<{ ran: T } | { heldBy: number | null }> {
  const got = takeWatcherLock(watcherLockFile(), { waitMs });
  if (!("held" in got)) return got;
  try {
    return { ran: await fn() };
  } finally {
    got.held.release();
  }
}

async function once(json: boolean): Promise<void> {
  const say = humanOut(json);
  const pass = await holdingLock(ONCE_WAIT_MS, () => watchOnce({ terminal: hcTerminal(), onNote: (line) => say(dim(line)) }));
  if (!("ran" in pass)) {
    const why = anotherWatcher(pass.heldBy);
    if (json) console.log(JSON.stringify({ ok: true, wrote: [], unchecked: [], skipped: why }));
    say(dim(`${capitalized(why)}, and it records what happens: this check is skipped.`));
    return;
  }
  const { wrote: all, unchecked } = pass.ran;
  if (json) console.log(JSON.stringify({ ok: unchecked.length === 0, wrote: all.map(shown), unchecked }));
  else for (const e of all) say(describeEvent(e));
  if (!json && all.length === 0 && unchecked.length === 0) say(dim("Nothing new to record."));
  for (const u of unchecked) say(`${icons.warn} Couldn't check run #${u.run}: ${u.why}`);
  if (unchecked.length === 0) return;
  const failed = `${unchecked.length} live run${unchecked.length === 1 ? "" : "s"} couldn't be checked.`;
  if (!json) throw new DevhqError(failed, "WATCH_UNCHECKED");
  // Its one line is printed, with ok false: a thrown error would print a second.
  console.error(`${icons.cross} ${failed}`);
  process.exitCode = 1;
}

async function follow(json: boolean): Promise<void> {
  const ac = new AbortController();
  const stop = () => ac.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const say = humanOut(json);
  const print = (e: EventRow) => (json ? console.log(JSON.stringify(shown(e))) : say(describeEvent(e)));
  const note = (line: string) => say(dim(line));
  try {
    const ran = await holdingLock(0, async () => {
      say(dim(`Watching ${WATCHED}. Ctrl-C stops.`));
      await runWatcher({ terminal: hcTerminal(), signal: ac.signal, onWrite: print, onNote: note });
    });
    if (!("ran" in ran)) {
      throw new DevhqError(`${capitalized(anotherWatcher(ran.heldBy))} for ${devhqDir()}.`, "WATCHER_RUNNING", {
        why: "One watcher runs per data folder: two would race each other's sightings of the same runs.",
        hint: "Stop that one first (the devhq user unit runs one: systemctl --user stop devhq).",
      });
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
  say(dim("Stopped watching."));
}
