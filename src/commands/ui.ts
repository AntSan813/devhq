import type { ServerWebSocket, WebSocketHandler } from "bun";
import { loadUserConfig } from "../core/user-config";
import { handleRequest } from "../server/app";
import { chromeControlSocketHandler, type ChromeControlSocket, type ServerSocket } from "../server/chrome";
import { terminalSocketHandler, type TerminalSocket } from "../web/terminal-socket";
import { currentPairingMode, isLoopbackAddress } from "../server/guard";
import type { WebContext } from "../web/context";
import { sharedWebContext } from "../web/routes";
import { DEFAULT_PORT, lanAddress } from "../server/network";
import { bold, cyan, dim, info, log, success, DevhqError } from "../ui";
import { parseArgs } from "../core/args";

const USAGE = `Usage: devhq ui [--port <n>] [--host <addr>]

  Serves devhq's pages alone, with no watcher, on http://localhost:8558
  (--port to change it). The devhq service is devhq serve: the same pages
  and the watcher, which records what happens while you're away. This is
  for a second copy of the pages beside
  it, such as each branch's ui service in devhq's own devhq.yaml: it never
  takes the watcher, so a branch's code never records into your data.

  It listens on 127.0.0.1, this machine only, unless you pass --host:
  --host 0.0.0.0 puts it on your home network so your phone can reach it.
  Any device on the network can read the pages and make changes from them
  (moving a ticket, starting an agent). A change is accepted only from
  devhq's own page. With require_pairing: true in ~/.devhq/config.yaml, it
  is accepted only from this machine or a device paired with
  \`devhq pair\`. Pairing sets a cookie that travels over plain HTTP, so
  someone who can watch your Wi-Fi traffic could copy it; use a network you
  trust.`;

/** What serve and ui say about other devices once they listen on the network. */
export function otherDevicesLines(port: number, requirePairing: boolean): string[] {
  if (!requirePairing) return ["  Other devices on your network can use it and make changes from it."];
  const portFlag = port === DEFAULT_PORT ? "" : ` --port ${port}`;
  return [
    `  Other devices can read it. To make changes from one, pair it: ${bold(`devhq pair${portFlag}`)}`,
    dim("  Plain HTTP: the pairing cookie isn't encrypted on the network."),
  ];
}

/**
 * Serve the dashboard. Each request is judged by the address it really came
 * from. A page's event stream pings every 15 s, so connections may sit idle
 * longer than Bun's default 10 s. The WebSockets are Peek's terminal
 * (`web/terminal-socket.ts`, guarded by `checkUpgrade`) and the localhost-only
 * Chrome Canvas bridge (`server/chrome.ts`, guarded by `checkChromeUpgrade`).
 */
const MAX_TERMINAL_FRAME_BYTES = 1 << 20; // 1 MiB handles large clipboard pastes while staying bounded.

const serverSocketHandler: WebSocketHandler<ServerSocket> = {
  backpressureLimit: 4 << 20,
  // Bun shares one transport cap per server: 24 MiB fits multi-pin Chrome screenshot batches,
  // while terminal sockets enforce the 1 MiB per-frame cap immediately below.
  maxPayloadLength: 24 << 20,
  idleTimeout: 960,
  open(ws) {
    if (ws.data.kind === "chrome") chromeControlSocketHandler.open?.(ws as ServerWebSocket<ChromeControlSocket>);
    else terminalSocketHandler.open?.(ws as ServerWebSocket<TerminalSocket>);
  },
  message(ws, message) {
    if (ws.data.kind === "chrome") {
      chromeControlSocketHandler.message(ws as ServerWebSocket<ChromeControlSocket>, message);
    } else {
      const size = typeof message === "string" ? Buffer.byteLength(message, "utf8") : message.byteLength;
      if (size > MAX_TERMINAL_FRAME_BYTES) {
        ws.close(1009, "terminal frame too large");
        return;
      }
      terminalSocketHandler.message(ws as ServerWebSocket<TerminalSocket>, message);
    }
  },
  close(ws, code, reason) {
    if (ws.data.kind === "chrome") chromeControlSocketHandler.close?.(ws as ServerWebSocket<ChromeControlSocket>, code, reason);
    else terminalSocketHandler.close?.(ws as ServerWebSocket<TerminalSocket>, code, reason);
  },
};

export function startServer(port: number, hostname: string, web: () => WebContext = sharedWebContext) {
  const allowLan = !isLoopbackAddress(hostname) && hostname !== "localhost";
  return Bun.serve<ServerSocket>({
    port,
    hostname,
    idleTimeout: 60,
    fetch(req, server) {
      return handleRequest(req, server.requestIP(req)?.address ?? "", undefined, web, (data) => server.upgrade(req, { data }), { allowLan });
    },
    websocket: serverSocketHandler,
  });
}

export async function run(args: string[]): Promise<void> {
  const { flags } = parseArgs(
    args,
    { port: "string", host: "string", help: { kind: "boolean", alias: "h" } },
    USAGE,
    0,
  );
  if (flags.help) {
    log(USAGE);
    return;
  }

  const port = flags.port !== undefined ? Number(flags.port) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DevhqError(
      `Invalid port: ${flags.port}.`,
      "USAGE",
      { hint: "Pass --port <integer 1..65535>, or omit --port to use the default 8558." },
    );
  }

  const hostname = flags.host ?? loadUserConfig().serve_host;

  log(`${bold("devhq ui")}`);
  log();

  const server = startServer(port, hostname);

  success(`Serving the pages, with no watcher, on http://${hostname}:${server.port}`);
  info(`The devhq service, the pages and the watcher, is ${bold("devhq serve")}.`);
  log();
  if (isLoopbackAddress(hostname) || hostname === "localhost") {
    info(
      "Open " +
        cyan(`http://localhost:${server.port}`) +
        " in your browser (forward the port if you're SSHed into a remote dev box).",
    );
  } else {
    const lan = await lanAddress();
    if (lan) info(`On your network: ${cyan(`http://${lan}:${server.port}`)}`);
    for (const line of otherDevicesLines(server.port ?? port, currentPairingMode().required)) log(line);
  }
  log();
  log(dim("Ctrl-C to stop."));

  // Keep the process alive — Bun.serve doesn't block by itself.
  await new Promise<void>(() => {});
}
