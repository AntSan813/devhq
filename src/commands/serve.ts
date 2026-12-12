import { parseArgs } from "../core/args";
import { hcTerminal } from "../core/agents/terminal-hc";
import { ensureChromeToken } from "../core/chrome-token";
import type { EventRow } from "../core/ledger/events";
import { clearServeInfo, writeServeInfo } from "../core/serve-info";
import { loadUserConfig } from "../core/user-config";
import { takeWatcherLock, watcherLockFile, watcherLockWhenFree, type WatcherLock } from "../daemon/lock";
import { runWatcher, WATCHED } from "../daemon/watcher";
import { DEFAULT_PORT, lanAddress } from "../server/network";
import { currentPairingMode, isLoopbackAddress } from "../server/guard";
import { bold, cyan, dim, DevhqError, info, log, success } from "../ui";
import { webContext } from "../web/context";
import { teeEvents } from "../web/live";
import { regionsNow } from "../web/routes";
import { otherDevicesLines, startServer } from "./ui";
import { describeEvent } from "./watch";
import * as unit from "./watch-unit";

const USAGE = `Usage: devhq serve [--port <n>] [--host <addr>]
       devhq serve install|uninstall|status [--json]

  The devhq service: the pages, the Chrome Canvas bridge, and the watcher in
  one process. It serves the Deck on http://127.0.0.1:${DEFAULT_PORT} (--port to
  change it; --host 0.0.0.0 puts it on your home network, for your phone),
  records what happens to the runs devhq tracks and to the workspaces' pull
  requests while you are away, as devhq watch does. No page asks GitHub
  anything. Pages update live. It runs until Ctrl-C.

  The devhq user unit runs this automatically in the background:
    devhq serve install      Write ~/.config/systemd/user/devhq.service (alias for devhq watch install)
    devhq serve status       Check whether the unit is installed, current, and enabled
    devhq serve uninstall    Remove the user unit once disabled

  One watcher runs per data folder: if another (devhq watch, or another serve)
  has it, serve says whose it is and serves the pages without recording
  anything itself, trying for it again every few seconds, and starts watching
  once that one has stopped.

  Any device on the network can read the pages and make changes from them.
  A change is accepted only from devhq's own page. With require_pairing:
  true in ~/.devhq/config.yaml, it is accepted only from this machine or a
  device paired with \`devhq pair\`. devhq ui still serves the pages alone,
  with no watcher.`;


export async function run(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "install") return unit.install(rest);
  if (sub === "uninstall") return unit.uninstall(rest);
  if (sub === "status") return unit.status(rest);

  const { flags } = parseArgs(args, { port: "string", host: "string", help: { kind: "boolean", alias: "h" } }, USAGE, 0);
  if (flags.help) {
    log(USAGE);
    return;
  }
  const port = flags.port !== undefined ? Number(flags.port) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DevhqError(`Invalid port: ${flags.port}.`, "USAGE", { hint: `Pass --port <integer 1..65535>, or omit it for ${DEFAULT_PORT}.` });
  }
  const hostname = flags.host ?? loadUserConfig().serve_host;

  // One watcher per data folder: a serve that can't take the lock serves the pages and leaves the recording to the one that has it, until it stops.
  const file = watcherLockFile();
  const first = takeWatcherLock(file);
  let held: WatcherLock | null = "held" in first ? first.held : null;
  // One hc events stream for the supervisor and the live pages both; a serve that starts without the lock lets the pages follow their own.
  const { terminal, feed } = teeEvents(hcTerminal());
  const web = webContext({ supervising: held !== null, feed: held ? feed : undefined, regions: regionsNow });
  const server = startServer(port, hostname, () => web);
  ensureChromeToken();
  const localClientHost =
    isLoopbackAddress(hostname) || hostname === "localhost" || hostname === "0.0.0.0" || hostname === "::"
      ? "127.0.0.1"
      : hostname;
  writeServeInfo({
    pid: process.pid,
    host: localClientHost,
    bindHost: hostname,
    port: server.port ?? port,
    startedAt: Date.now(),
  });
  // The first transcript read can take a minute on a full home: start it now, behind the pages.
  web.keeper.start();

  log(bold("devhq serve"));
  success(`Serving the Deck on http://${hostname}:${server.port}`);
  if (!isLoopbackAddress(hostname) && hostname !== "localhost") {
    const lan = await lanAddress();
    if (lan) info(`On your network: ${cyan(`http://${lan}:${server.port}`)}`);
    for (const line of otherDevicesLines(server.port ?? port, currentPairingMode().required)) log(line);
  }
  const other = "heldBy" in first ? first.heldBy : null;
  if (held) log(dim(`Watching ${WATCHED}. Ctrl-C stops.`));
  else log(`Another watcher is running (pid ${other ?? "unknown"}) and records what happens: serving the pages without one of my own, and watching once it stops. Ctrl-C stops.`);

  const ac = new AbortController();
  const stop = () => ac.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const print = (e: EventRow) => log(describeEvent(e));
  const note = (line: string) => log(dim(line));
  try {
    if (!held) {
      held = await watcherLockWhenFree(file, ac.signal);
      if (held) log(`The other watcher stopped: watching ${WATCHED} now.`);
    }
    if (held) await runWatcher({ terminal, signal: ac.signal, onWrite: print, onNote: note });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    clearServeInfo(process.pid);
    server.stop(true);
    web.stop();
    held?.release();
  }
  log(dim("Stopped."));
}
