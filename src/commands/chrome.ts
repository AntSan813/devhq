/**
 * `devhq chrome`: manage the localhost-only Chrome extension bridge baked into
 * `devhq serve`.
 *
 *   devhq chrome token [--rotate] [--json]   print (or rotate) the localhost bearer secret + extension path
 *   devhq chrome status [--json]             show live extension connection, open localhost tabs, and bindings
 *   devhq chrome click|type|scroll|hover|press drive a tab, as the browser_* MCP tools do
 *   devhq chrome console|network             read a tab's recent console errors and failed requests
 */
import { existsSync } from "fs";
import { resolve } from "path";
import { parseArgs } from "../core/args";
import { parseBrowserAction, type BrowserActionMethod, type BrowserActionResult } from "../core/chrome-actions";
import { callChromeRpc, resolveChromeCaller } from "../core/chrome-client";
import { parseDiagnosticsQuery, type ConsoleView, type DiagnosticsMethod, type NetworkView } from "../core/chrome-diagnostics";
import { readExtensionBuildInfo } from "../core/chrome-extension-pkg";
import {
  normalizeThreadStatus,
  type AnnotationThread,
  type AnnotationThreadAuthor,
  type AnnotationThreadStatus,
  type ChromeBinding,
  type ChromeTab,
} from "../core/chrome-protocol";
import {
  chromeTokenPath,
  clearPinnedChromeOrigin,
  ensureChromeToken,
  pinChromeOrigin,
  readChromeToken,
  readPinnedChromeOrigin,
  rotateChromeToken,
} from "../core/chrome-token";
import { readServeInfo } from "../core/serve-info";
import { loadUserConfig } from "../core/user-config";
import { isLoopbackAddress } from "../server/guard";
import { DEFAULT_PORT, lanAddress } from "../server/network";
import { bold, cyan, dim, DevhqError, info, keyValue, log, red, success, warn, yellow } from "../ui";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const EXT_DIST = resolve(REPO_ROOT, "extension/dist");

const USAGE = `Usage: devhq chrome <subcommand> [options]

  Manage and query the localhost-only Chrome extension bridge served by \`devhq serve\`.

Subcommands:
  token [--rotate] [--pin <id>] [--reset-origin] [--json]  Print/rotate the bearer token or pin/clear the extension ID
  status [--json]                                          Check live Chrome extension connection, localhost tabs, and session bindings
  tabs [--json]                                            List open localhost Chrome tabs and this session's bound tab (CLI for browser_tabs)
  connect <tab_id> [--json]                                Bind this agent session to an open localhost tab (CLI for browser_connect)
  snapshot [<tab_id>] [--no-dom] [--json]                  Capture live DOM summary (with element refs e1, e2, ...) and PNG screenshot path (CLI for browser_snapshot)
  click [<ref>] [--selector <css>] [--at <x,y>] [--button left|middle|right] [--double] [--tab <id>] [--json]
                                                           Click an element by ref, selector, or viewport point (CLI for browser_click)
  type <text...> [--ref <ref>] [--selector <css>] [--at <x,y>] [--clear] [--submit] [--tab <id>] [--json]
                                                           Type into the target or focused field (use "-" for stdin; CLI for browser_type)
  scroll [up|down|left|right] [--amount <px>] [--ref <ref>] [--selector <css>] [--at <x,y>] [--tab <id>] [--json]
                                                           Scroll the page or a container, or bring a target into view (CLI for browser_scroll)
  hover [<ref>] [--selector <css>] [--at <x,y>] [--tab <id>] [--json]
                                                           Move the pointer onto an element (CLI for browser_hover)
  press <key> [--mod Shift|Control|Alt|Meta]... [--ref <ref>] [--selector <css>] [--at <x,y>] [--tab <id>] [--json]
                                                           Press a key on the focused element or a target (CLI for browser_press)
  console [<tab_id>] [--level all|error|warn] [--limit <n>] [--clear] [--json]
                                                           The page's recent console errors, warnings, exceptions, and rejections (CLI for browser_console)
  network [<tab_id>] [--all] [--limit <n>] [--clear] [--json]
                                                           The page's recent failed requests; --all adds successful ones (CLI for browser_network)
  threads [--url <url>] [--ticket <slug>] [--status open|acknowledged|done|resolved|active|all] [--json]
                                                           List persistent Chrome Canvas annotation threads (CLI for browser_threads)
  thread new [<body...>] [--message <text>] [--ticket <slug>] [--url <url>] [--session <key>] [--reply <ack>] [--status open|acknowledged|done] [--json]
                                                           Create a non-pinned note thread synced live to Canvas and /t/:slug (use "-" for stdin; CLI for browser_thread_create)
  reply <thread-id> [<message...>] [--message <text>] [--as user|agent] [--user-reply <text>] [--ticket <slug>] [--done] [--status open|acknowledged|done] [--json]
                                                           Attach an agent or terminal-user reply to a thread (use "-" for stdin; CLI for browser_reply)
  done <thread-id> [--json]                                Mark an annotation thread ready/done for user verification
  link <thread-id> [<ticket-slug>] [--unlink] [--json]     Link (or unlink) an annotation thread to a devhq ticket
  resolve <thread-id> [--reopen] [--json]                  Resolve (or reopen) an annotation thread`;

export async function run(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (!sub || sub === "--help" || sub === "-h") {
    log(USAGE);
    return;
  }
  if (sub === "token") {
    await runToken(rest);
    return;
  }
  if (sub === "status") {
    await runStatus(rest);
    return;
  }
  if (sub === "tabs") {
    await runTabs(rest);
    return;
  }
  if (sub === "connect") {
    await runConnect(rest);
    return;
  }
  if (sub === "snapshot") {
    await runSnapshot(rest);
    return;
  }
  if (sub in ACTION_SUBCOMMANDS) {
    await runAction(sub as keyof typeof ACTION_SUBCOMMANDS, rest);
    return;
  }
  if (sub in DIAGNOSTICS_SUBCOMMANDS) {
    await runDiagnostics(sub as keyof typeof DIAGNOSTICS_SUBCOMMANDS, rest);
    return;
  }
  if (sub === "threads") {
    await runThreads(rest);
    return;
  }
  if (sub === "thread") {
    await runThread(rest);
    return;
  }
  if (sub === "reply") {
    await runReply(rest);
    return;
  }
  if (sub === "done") {
    await runDone(rest);
    return;
  }
  if (sub === "link") {
    await runLink(rest);
    return;
  }
  if (sub === "resolve") {
    await runResolve(rest);
    return;
  }
  throw new DevhqError(`Unknown chrome subcommand: ${sub}`, "USAGE", { hint: USAGE });
}

async function runToken(args: string[]): Promise<void> {
  const { flags } = parseArgs(
    args,
    {
      rotate: { kind: "boolean" },
      pin: { kind: "string" },
      "reset-origin": { kind: "boolean" },
      json: { kind: "boolean" },
      help: { kind: "boolean", alias: "h" },
    },
    USAGE,
    0,
  );
  if (flags.help) {
    log(USAGE);
    return;
  }
  if (flags.pin && flags["reset-origin"]) {
    throw new DevhqError("Pass either --pin or --reset-origin, not both.", "USAGE");
  }
  const token = flags.rotate ? rotateChromeToken() : ensureChromeToken();
  if (flags["reset-origin"]) clearPinnedChromeOrigin();
  if (flags.pin) {
    const rawPin = flags.pin.trim();
    const origin = rawPin.includes("://") ? rawPin : `chrome-extension://${rawPin}`;
    pinChromeOrigin(origin);
  }
  const pinnedOrigin = readPinnedChromeOrigin();
  const serve = readServeInfo();
  const port = serve?.port ?? DEFAULT_PORT;
  const bindHost = serve?.bindHost ?? loadUserConfig().serve_host;
  const lanEnabled = !isLoopbackAddress(bindHost) && bindHost !== "localhost";
  const detectedLan = lanEnabled ? (bindHost === "0.0.0.0" || bindHost === "::" ? await lanAddress() : bindHost) : null;
  const connectHost = detectedLan ?? "127.0.0.1";
  const built = existsSync(resolve(EXT_DIST, "manifest.json"));
  const buildInfo = readExtensionBuildInfo(EXT_DIST);
  const extensionZipUrl = `http://${connectHost}:${port}/chrome/extension.zip`;

  if (flags.json) {
    log(
      JSON.stringify({
        ok: true,
        token,
        tokenPath: chromeTokenPath(),
        pinnedOrigin,
        host: connectHost,
        port,
        lanEnabled,
        url: `http://${connectHost}:${port}`,
        wsUrl: `ws://${connectHost}:${port}/chrome/ws`,
        extensionZipUrl,
        extensionId: buildInfo?.extensionId ?? null,
        extensionVersion: buildInfo?.versionName ?? null,
        extensionBuildId: buildInfo?.buildId ?? null,
        extensionPath: EXT_DIST,
        extensionBuilt: built,
        rotated: Boolean(flags.rotate),
        originReset: Boolean((flags["reset-origin"] || flags.rotate) && !flags.pin),
      }),
    );
    return;
  }

  if (flags.rotate && flags.pin) success(`Rotated devhq Chrome bridge token and pinned extension origin to ${pinnedOrigin}.`);
  else if (flags.rotate) success("Rotated devhq Chrome bridge token and cleared pinned extension origin.");
  else if (flags.pin) success(`Pinned devhq Chrome extension origin to ${pinnedOrigin}.`);
  else if (flags["reset-origin"]) success("Cleared pinned Chrome extension origin (the next authenticated connect will pin it).");
  else log(bold(lanEnabled ? "devhq Chrome bridge (private LAN + localhost)" : "devhq Chrome bridge (localhost only)"));
  log();
  const rows: [string, string][] = [
    ["Server URL", cyan(`http://${connectHost}:${port}`)],
    ["Host", bold(connectHost)],
    ["Token", bold(token)],
    ["Pinned origin", pinnedOrigin ? cyan(pinnedOrigin) : dim("(none yet — pinned on first connect)")],
    ["Extension ZIP", cyan(extensionZipUrl)],
  ];
  if (buildInfo) {
    rows.push(["Extension build", `${bold(`v${buildInfo.versionName}`)} ${dim(`(${buildInfo.buildId.slice(0, 7)})`)}`]);
  }
  rows.push(
    ["Token file", dim(chromeTokenPath())],
    ["Extension", built ? cyan(EXT_DIST) : `${EXT_DIST} ${dim("(run `bun run ext:build` first)")}`],
  );
  keyValue(rows);
  log();
  info("In Chrome: open chrome://extensions, enable Developer mode, Load unpacked from the Extension path (or download devhq-canvas-extension.zip from GitHub Releases), then enter the Host and Token in Side Panel settings.");
}

async function runStatus(args: string[]): Promise<void> {
  const { flags } = parseArgs(
    args,
    {
      json: { kind: "boolean" },
      help: { kind: "boolean", alias: "h" },
    },
    USAGE,
    0,
  );
  if (flags.help) {
    log(USAGE);
    return;
  }

  const serve = readServeInfo();
  if (!serve) {
    if (flags.json) {
      log(JSON.stringify({ ok: true, serveRunning: false, connected: false, pinnedOrigin: readPinnedChromeOrigin(), tabs: [], bindings: [] }));
      return;
    }
    warn("devhq serve is not running.");
    info("Start `devhq serve` first so the Chrome extension can connect on localhost.");
    return;
  }

  const token = readChromeToken();
  if (!token) {
    throw new DevhqError("Chrome token file is missing.", "CHROME_TOKEN_MISSING", {
      hint: "Run `devhq chrome token` or restart `devhq serve`.",
    });
  }

  let res: Response;
  try {
    res = await fetch(`http://${serve.host}:${serve.port}/chrome/status`, {
      headers: { authorization: `Bearer ${token}` },
    });
  } catch (err) {
    throw new DevhqError(
      `Couldn't reach devhq serve on http://${serve.host}:${serve.port}: ${err instanceof Error ? err.message : String(err)}`,
      "SERVE_UNREACHABLE",
    );
  }

  const data = (await res.json()) as {
    ok: boolean;
    connected: boolean;
    clientCount: number;
    pinnedOrigin: string | null;
    tabs: ChromeTab[];
    bindings: ChromeBinding[];
    message?: string;
  };
  if (!res.ok || !data.ok) {
    throw new DevhqError(data.message ?? `HTTP ${res.status}`, "CHROME_STATUS_FAILED");
  }

  const bindHost = serve.bindHost ?? loadUserConfig().serve_host;
  const lanEnabled = !isLoopbackAddress(bindHost) && bindHost !== "localhost";
  const detectedLan = lanEnabled ? (bindHost === "0.0.0.0" || bindHost === "::" ? await lanAddress() : bindHost) : null;
  const displayHost = detectedLan ?? serve.host;

  if (flags.json) {
    log(JSON.stringify({ serveRunning: true, host: displayHost, port: serve.port, lanEnabled, ...data }));
    return;
  }

  log(bold(`devhq Chrome bridge (${cyan(`http://${displayHost}:${serve.port}`)})`));
  keyValue([
    ["Extension", data.connected ? `connected (${data.clientCount})` : "not connected"],
    ["Pinned origin", data.pinnedOrigin ? cyan(data.pinnedOrigin) : dim("(none yet)")],
    ["Browser tabs", String(data.tabs.length)],
    ["Active bindings", String(data.bindings.length)],
  ]);
  if (data.bindings.length > 0) {
    log();
    for (const b of data.bindings) {
      log(`  tab #${b.tabId} ↔ ${bold(b.sessionKey)} ${dim(`(${b.boundBy}) ${b.url}`)}`);
    }
  }
}

function unwrapRpcError(payload: Record<string, unknown>): void {
  if (payload.ok === false && payload.error && typeof payload.error === "object") {
    const e = payload.error as { code?: string; message?: string; hint?: string };
    throw new DevhqError(e.message ?? "Chrome RPC failed.", e.code ?? "CHROME_RPC_FAILED", e.hint ? { hint: e.hint } : undefined);
  }
}

async function runTabs(args: string[]): Promise<void> {
  const { flags } = parseArgs(args, { json: { kind: "boolean" }, help: { kind: "boolean", alias: "h" } }, USAGE, 0);
  if (flags.help) {
    log(USAGE);
    return;
  }
  const payload = await callChromeRpc("browser_tabs", resolveChromeCaller(process.cwd()), {});
  unwrapRpcError(payload);
  if (flags.json) {
    log(JSON.stringify(payload));
    return;
  }
  const tabs = (payload.tabs as ChromeTab[]) ?? [];
  const boundTabId = (payload.boundTabId as number | null) ?? null;
  if (tabs.length === 0) {
    info("No open localhost tabs reported by Chrome.");
    return;
  }
  for (const t of tabs) {
    const mark = t.tabId === boundTabId ? bold(" [bound]") : t.active ? dim(" [active]") : "";
    log(`  #${t.tabId}${mark}  ${cyan(t.url)} ${dim(t.title)}`);
  }
}

async function runConnect(args: string[]): Promise<void> {
  const { flags, positionals } = parseArgs(args, { json: { kind: "boolean" }, help: { kind: "boolean", alias: "h" } }, USAGE, 1);
  if (flags.help) {
    log(USAGE);
    return;
  }
  const tabId = Number(positionals[0]);
  if (!Number.isInteger(tabId) || tabId < 0) {
    throw new DevhqError(`Invalid tab_id "${positionals[0] ?? ""}": expected a non-negative integer.`, "USAGE");
  }
  const payload = await callChromeRpc("browser_connect", resolveChromeCaller(process.cwd()), { tab_id: tabId });
  unwrapRpcError(payload);
  if (flags.json) {
    log(JSON.stringify(payload));
    return;
  }
  const binding = payload.binding as ChromeBinding;
  success(`Bound tab #${binding.tabId} ↔ ${binding.sessionKey} (${binding.url})`);
}

async function runSnapshot(args: string[]): Promise<void> {
  const { flags, positionals } = parseArgs(
    args,
    {
      json: { kind: "boolean" },
      "no-dom": { kind: "boolean" },
      help: { kind: "boolean", alias: "h" },
    },
    USAGE,
    1,
  );
  if (flags.help) {
    log(USAGE);
    return;
  }
  const rpcArgs: Record<string, unknown> = { include_dom: !flags["no-dom"] };
  if (positionals[0] !== undefined) {
    const tabId = Number(positionals[0]);
    if (!Number.isInteger(tabId) || tabId < 0) {
      throw new DevhqError(`Invalid tab_id "${positionals[0]}": expected a non-negative integer.`, "USAGE");
    }
    rpcArgs.tab_id = tabId;
  }
  const payload = await callChromeRpc("browser_snapshot", resolveChromeCaller(process.cwd()), rpcArgs);
  unwrapRpcError(payload);
  if (flags.json) {
    log(JSON.stringify(payload));
    return;
  }
  keyValue([
    ["Tab", `#${String(payload.tabId)} ${cyan(String(payload.url ?? ""))}`],
    ["Title", String(payload.title ?? "")],
    [
      "Screenshot",
      payload.screenshotPath
        ? cyan(String(payload.screenshotPath))
        : dim(payload.screenshotError ? `(unavailable: ${String(payload.screenshotError)})` : "(unavailable)"),
    ],
  ]);
}

const ACTION_SUBCOMMANDS = {
  click: "browser_click",
  type: "browser_type",
  scroll: "browser_scroll",
  hover: "browser_hover",
  press: "browser_press",
} as const satisfies Record<string, BrowserActionMethod>;

const ACTION_VERBS: Record<BrowserActionResult["action"], string> = {
  click: "Clicked",
  type: "Typed into",
  scroll: "Scrolled",
  hover: "Hovered over",
  press: "Pressed",
};

/** `devhq chrome click|type|scroll|hover|press`: the browser_* action tools' arguments, from flags. */
async function runAction(sub: keyof typeof ACTION_SUBCOMMANDS, args: string[]): Promise<void> {
  const method = ACTION_SUBCOMMANDS[sub];
  const { flags, positionals } = parseArgs(
    args,
    {
      ref: { kind: "string" },
      selector: { kind: "string" },
      at: { kind: "string" },
      tab: { kind: "string" },
      button: { kind: "string" },
      double: { kind: "boolean" },
      clear: { kind: "boolean" },
      submit: { kind: "boolean" },
      amount: { kind: "string" },
      mod: { kind: "strings" },
      json: { kind: "boolean" },
      help: { kind: "boolean", alias: "h" },
    },
    USAGE,
    sub === "type" ? Infinity : 1,
  );
  if (flags.help) {
    log(USAGE);
    return;
  }
  const only = (allowed: string[]) => {
    for (const name of ["button", "double", "clear", "submit", "amount", "mod"] as const) {
      if (flags[name] !== undefined && !allowed.includes(name)) {
        throw new DevhqError(`devhq chrome ${sub} takes no --${name}.`, "USAGE", { hint: USAGE });
      }
    }
  };
  const rpcArgs: Record<string, unknown> = {};
  if (flags.tab !== undefined) {
    const tabId = Number(flags.tab);
    if (!Number.isInteger(tabId) || tabId < 0) throw new DevhqError(`Invalid --tab "${flags.tab}": expected a non-negative integer.`, "USAGE");
    rpcArgs.tab_id = tabId;
  }
  if (flags.ref !== undefined) rpcArgs.ref = flags.ref;
  if (flags.selector !== undefined) rpcArgs.selector = flags.selector;
  if (flags.at !== undefined) {
    const point = /^\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*$/.exec(flags.at);
    if (!point) throw new DevhqError(`Invalid --at "${flags.at}": expected viewport x,y in CSS pixels, like --at 120,340.`, "USAGE");
    rpcArgs.x = Number(point[1]);
    rpcArgs.y = Number(point[2]);
  }
  const first = positionals[0];
  switch (sub) {
    case "click":
    case "hover":
      only(sub === "click" ? ["button", "double"] : []);
      if (first !== undefined) {
        if (flags.ref !== undefined) throw new DevhqError("Pass the ref either as an argument or with --ref, not both.", "USAGE");
        rpcArgs.ref = first;
      }
      if (flags.button !== undefined) rpcArgs.button = flags.button;
      if (flags.double) rpcArgs.double_click = true;
      break;
    case "type":
      only(["clear", "submit"]);
      rpcArgs.text =
        positionals.length === 1 && first === "-" ? (await new Response(Bun.stdin.stream()).text()).replace(/\r?\n$/, "") : positionals.join(" ");
      if (flags.clear) rpcArgs.clear = true;
      if (flags.submit) rpcArgs.submit = true;
      break;
    case "scroll":
      only(["amount"]);
      if (first !== undefined) rpcArgs.direction = first;
      if (flags.amount !== undefined) rpcArgs.amount = Number(flags.amount);
      break;
    case "press":
      only(["mod"]);
      if (first !== undefined) rpcArgs.key = first;
      if (flags.mod) rpcArgs.modifiers = flags.mod;
      break;
  }
  const parsed = parseBrowserAction(method, rpcArgs);
  if (!parsed.ok) throw new DevhqError(parsed.error, "USAGE", { hint: USAGE });

  const payload = await callChromeRpc(method, resolveChromeCaller(process.cwd()), rpcArgs);
  unwrapRpcError(payload);
  if (flags.json) {
    log(JSON.stringify(payload));
    return;
  }
  const r = payload as unknown as BrowserActionResult;
  const target = r.target
    ? `${r.target.ref ? `${r.target.ref} ` : ""}<${r.target.tag}>${r.target.label ? ` "${r.target.label}"` : ""}`
    : parsed.value.action.kind === "press"
      ? parsed.value.action.key
      : "";
  success(`${ACTION_VERBS[r.action]}${target ? ` ${target}` : ""}`);
  const rows: [string, string][] = [["Tab", `#${String(r.tabId)} ${cyan(String(r.url ?? ""))}`]];
  if (r.redacted) rows.push(["Value", dim("(hidden: sensitive field)")]);
  else if (typeof r.value === "string") rows.push(["Value", JSON.stringify(r.value)]);
  if (r.submitted !== undefined) rows.push(["Submitted", r.submitted ? "yes" : "no form to submit"]);
  if (r.scroll) rows.push(["Scroll", `${r.scroll.x},${r.scroll.y}${r.scroll.moved ? "" : dim(" (didn't move)")}`]);
  if (r.emulated) rows.push(["Default", r.emulated]);
  if (r.defaultPrevented) rows.push(["Page", "cancelled the key"]);
  keyValue(rows);
  if (r.warning) warn(r.warning);
}

const DIAGNOSTICS_SUBCOMMANDS = {
  console: "browser_console",
  network: "browser_network",
} as const satisfies Record<string, DiagnosticsMethod>;

const clockTime = (iso: string) => iso.slice(11, 19);
const counted = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const indented = (text: string) => text.split("\n").map((l) => dim(`      ${l}`));

/** `devhq chrome console|network`: browser_console and browser_network from flags. */
async function runDiagnostics(sub: keyof typeof DIAGNOSTICS_SUBCOMMANDS, args: string[]): Promise<void> {
  const method = DIAGNOSTICS_SUBCOMMANDS[sub];
  const { flags, positionals } = parseArgs(
    args,
    {
      level: { kind: "string" },
      all: { kind: "boolean" },
      limit: { kind: "string" },
      clear: { kind: "boolean" },
      json: { kind: "boolean" },
      help: { kind: "boolean", alias: "h" },
    },
    USAGE,
    1,
  );
  if (flags.help) {
    log(USAGE);
    return;
  }
  if (sub === "console" && flags.all) throw new DevhqError("devhq chrome console takes no --all (use --level all).", "USAGE", { hint: USAGE });
  if (sub === "network" && flags.level !== undefined) throw new DevhqError("devhq chrome network takes no --level.", "USAGE", { hint: USAGE });
  const rpcArgs: Record<string, unknown> = {};
  if (positionals[0] !== undefined) {
    const tabId = Number(positionals[0]);
    if (!Number.isInteger(tabId) || tabId < 0) {
      throw new DevhqError(`Invalid tab_id "${positionals[0]}": expected a non-negative integer.`, "USAGE");
    }
    rpcArgs.tab_id = tabId;
  }
  if (flags.level !== undefined) rpcArgs.level = flags.level;
  if (flags.all) rpcArgs.failed_only = false;
  if (flags.limit !== undefined) rpcArgs.limit = Number(flags.limit);
  if (flags.clear) rpcArgs.clear = true;
  const parsed = parseDiagnosticsQuery(method, rpcArgs);
  if (!parsed.ok) throw new DevhqError(parsed.error, "USAGE", { hint: USAGE });

  const payload = await callChromeRpc(method, resolveChromeCaller(process.cwd()), rpcArgs);
  unwrapRpcError(payload);
  if (flags.json) {
    log(JSON.stringify(payload));
    return;
  }
  const view = payload as unknown as (ConsoleView | NetworkView) & { tabId: number };
  keyValue([
    ["Tab", `#${view.tabId} ${cyan(view.url)}`],
    ["Watching since", view.capturingSince ? `${clockTime(view.capturingSince)} UTC` : dim("(not capturing)")],
  ]);
  if (view.note) warn(view.note);
  if (view.dropped > 0) info(`${view.dropped} older entr${view.dropped === 1 ? "y was" : "ies were"} dropped by the buffer's cap.`);
  log();
  if ("entries" in view) {
    if (view.entries.length === 0) info(view.capturing ? "Nothing logged that matches." : "Nothing recorded.");
    for (const e of view.entries) {
      const level = e.level === "warn" ? yellow(e.level) : red(e.level);
      log(`  ${dim(clockTime(e.at))}  ${level}${e.count ? dim(` ×${e.count}`) : ""}  ${e.message}`);
      if (e.stack) for (const line of indented(e.stack)) log(line);
    }
    log();
    log(dim(`${counted(view.counts.errors, "error")}, ${counted(view.counts.warnings, "warning")} recorded; showing ${view.counts.shown}.`));
  } else {
    if (view.requests.length === 0) info(view.capturing ? "No requests that match." : "Nothing recorded.");
    for (const r of view.requests) {
      const status = r.status ? String(r.status) : "---";
      const extra = [r.transport, r.error, r.durationMs ? `${r.durationMs} ms` : null].filter(Boolean).join(" · ");
      log(`  ${dim(clockTime(r.at))}  ${r.failed ? red(status) : status}  ${bold(r.method)} ${r.url}  ${dim(extra)}`);
      if (r.responseSnippet) for (const line of indented(r.responseSnippet)) log(line);
    }
    log();
    log(dim(`${view.counts.failed} failed of ${counted(view.counts.total, "request")} recorded; showing ${view.counts.shown}.`));
  }
  if (view.cleared) info("Buffer cleared: the next read shows only what happens from now on.");
}

const VALID_THREAD_STATUSES = new Set(["open", "acknowledged", "answered", "done", "resolved", "active", "all"]);

async function runThreads(args: string[]): Promise<void> {
  const { flags } = parseArgs(
    args,
    {
      url: { kind: "string" },
      ticket: { kind: "string" },
      status: { kind: "string" },
      json: { kind: "boolean" },
      help: { kind: "boolean", alias: "h" },
    },
    USAGE,
    0,
  );
  if (flags.help) {
    log(USAGE);
    return;
  }
  if (flags.status !== undefined && !VALID_THREAD_STATUSES.has(flags.status.trim().toLowerCase())) {
    throw new DevhqError(
      `Invalid --status "${flags.status}": expected open, acknowledged, done, resolved, active, or all.`,
      "USAGE",
    );
  }
  const rpcArgs: Record<string, unknown> = {};
  if (flags.url !== undefined) rpcArgs.url = flags.url;
  if (flags.ticket !== undefined) rpcArgs.ticketSlug = flags.ticket.trim();
  if (flags.status !== undefined) rpcArgs.status = flags.status;

  const payload = await callChromeRpc("browser_threads", resolveChromeCaller(process.cwd()), rpcArgs);
  unwrapRpcError(payload);
  if (flags.json) {
    log(JSON.stringify(payload));
    return;
  }
  const threads = (payload.threads as AnnotationThread[]) ?? [];
  if (threads.length === 0) {
    info("No matching Chrome annotation threads.");
    return;
  }
  for (const t of threads) {
    const latest = t.messages[t.messages.length - 1];
    const target = t.kind === "note" ? "note" : (t.selector ?? (t.kind === "region" ? "region" : "element"));
    const preview = latest ? latest.body.replace(/\s+/g, " ").trim().slice(0, 90) : "";
    const who = latest
      ? latest.author === "agent"
        ? "agent"
        : latest.authorLabel
          ? `you · ${latest.authorLabel}`
          : "you"
      : "";
    const ticketTag = t.ticketSlug ? ` ${bold(`[${t.ticketSlug}]`)}` : "";
    const scopeText = t.pageKey || "(global)";
    log(`  ${bold(t.id)} [${t.status}]${ticketTag} ${cyan(target)} ${dim(`${scopeText} (${t.messages.length} msg${t.messages.length === 1 ? "" : "s"})`)}`);
    if (preview) log(`    ${dim(`${who}:`)} ${preview}`);
  }
}

async function runThread(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  if (!action || action === "--help" || action === "-h") {
    log(USAGE);
    return;
  }
  if (action !== "new") {
    throw new DevhqError(`Unknown chrome thread action: ${action} (expected "new").`, "USAGE", { hint: USAGE });
  }
  const { flags, positionals } = parseArgs(
    rest,
    {
      message: { kind: "string", alias: "m" },
      ticket: { kind: "string" },
      url: { kind: "string" },
      session: { kind: "string" },
      reply: { kind: "string" },
      status: { kind: "string" },
      json: { kind: "boolean" },
      help: { kind: "boolean", alias: "h" },
    },
    USAGE,
    Infinity,
  );
  if (flags.help) {
    log(USAGE);
    return;
  }
  if (flags.message !== undefined && positionals.length > 0) {
    throw new DevhqError("Pass note body either as positional arguments or with --message, not both.", "USAGE");
  }

  let rawBody: string;
  if (flags.message === "-" || (positionals.length === 1 && positionals[0] === "-")) {
    rawBody = await new Response(Bun.stdin.stream()).text();
  } else if (flags.message !== undefined) {
    rawBody = flags.message;
  } else {
    rawBody = positionals.join(" ");
  }

  const body = rawBody.trim();
  if (!body) {
    throw new DevhqError(
      'Usage: devhq chrome thread new "<summary>" [--ticket <slug>] [--url <url>] [--session <key>] [--reply <ack>] [--status open|acknowledged|done] (or pass "-" for stdin).',
      "USAGE",
    );
  }

  let ticketSlug: string | undefined;
  if (flags.ticket !== undefined) {
    const trimmed = flags.ticket.trim();
    if (!trimmed) throw new DevhqError("--ticket requires a non-empty ticket slug.", "USAGE");
    ticketSlug = trimmed;
  }

  let sessionId: string | undefined;
  if (flags.session !== undefined) {
    const trimmed = flags.session.trim();
    if (!trimmed) throw new DevhqError("--session requires a non-empty session key.", "USAGE");
    sessionId = trimmed;
  }

  let reply: string | undefined;
  if (flags.reply !== undefined) {
    const trimmed = flags.reply.trim();
    if (!trimmed) throw new DevhqError("--reply requires non-empty text.", "USAGE");
    reply = trimmed;
  }

  let status: Exclude<AnnotationThreadStatus, "resolved"> | undefined;
  if (flags.status !== undefined) {
    const normalized = normalizeThreadStatus(flags.status);
    if (normalized !== "open" && normalized !== "acknowledged" && normalized !== "done") {
      throw new DevhqError(`Invalid --status "${flags.status}": expected open, acknowledged, or done.`, "USAGE");
    }
    status = normalized;
  }

  const caller = {
    ...resolveChromeCaller(process.cwd()),
    ...(sessionId !== undefined ? { sessionKey: sessionId } : {}),
  };
  const payload = await callChromeRpc("browser_thread_create", caller, {
    body,
    ...(flags.url !== undefined ? { page_url: flags.url } : {}),
    ...(ticketSlug !== undefined ? { ticket_slug: ticketSlug } : {}),
    ...(sessionId !== undefined ? { session_id: sessionId } : {}),
    ...(reply !== undefined ? { reply } : {}),
    ...(status !== undefined ? { status } : {}),
  });
  unwrapRpcError(payload);
  if (flags.json) {
    log(JSON.stringify(payload));
    return;
  }
  const thread = payload.thread as AnnotationThread;
  const synced = Boolean(payload.syncedToBrowser);
  const linkedBit = thread.ticketSlug ? ` · ${thread.ticketSlug}` : "";
  const scopeBit = thread.pageKey ? ` · ${thread.pageKey}` : " · global";
  success(
    `Created note thread ${thread.id} (${thread.status}${linkedBit}${scopeBit}) — ${synced ? "synced live to Chrome" : "saved; will appear when Chrome connects"}.`,
  );
}

async function runReply(args: string[]): Promise<void> {
  const { flags, positionals } = parseArgs(
    args,
    {
      message: { kind: "string", alias: "m" },
      as: { kind: "string" },
      "user-reply": { kind: "string" },
      ticket: { kind: "string" },
      done: { kind: "boolean" },
      status: { kind: "string" },
      json: { kind: "boolean" },
      help: { kind: "boolean", alias: "h" },
    },
    USAGE,
    Infinity,
  );
  if (flags.help) {
    log(USAGE);
    return;
  }
  const threadId = positionals[0]?.trim();
  if (!threadId) {
    throw new DevhqError(
      'Usage: devhq chrome reply <thread-id> "<message>" [--as user|agent] [--user-reply <text>] [--ticket <slug>] [--done] [--status open|acknowledged|done] (or pass "-" for stdin).',
      "USAGE",
    );
  }
  const trailing = positionals.slice(1);
  if (flags.message !== undefined && trailing.length > 0) {
    throw new DevhqError("Pass reply text either as positional arguments or with --message, not both.", "USAGE");
  }

  let rawMessage: string;
  if (flags.message === "-" || (trailing.length === 1 && trailing[0] === "-")) {
    rawMessage = await new Response(Bun.stdin.stream()).text();
  } else if (flags.message !== undefined) {
    rawMessage = flags.message;
  } else {
    rawMessage = trailing.join(" ");
  }

  const message = rawMessage.trim();
  if (!message) {
    throw new DevhqError("Reply message cannot be empty.", "USAGE");
  }

  let author: AnnotationThreadAuthor = "agent";
  if (flags.as !== undefined) {
    const a = flags.as.trim().toLowerCase();
    if (a !== "user" && a !== "agent") {
      throw new DevhqError(`Invalid --as "${flags.as}": expected user or agent.`, "USAGE");
    }
    author = a;
  }

  let userReply: string | undefined;
  if (flags["user-reply"] !== undefined) {
    const trimmed = flags["user-reply"].trim();
    if (!trimmed) {
      throw new DevhqError("--user-reply cannot be empty.", "USAGE");
    }
    if (author === "user") {
      throw new DevhqError("Cannot combine --as user with --user-reply.", "USAGE");
    }
    userReply = trimmed;
  }

  let ticketSlug: string | undefined;
  if (flags.ticket !== undefined) {
    const trimmed = flags.ticket.trim();
    if (!trimmed) {
      throw new DevhqError("--ticket requires a non-empty ticket slug.", "USAGE");
    }
    ticketSlug = trimmed;
  }

  let replyStatus: Exclude<AnnotationThreadStatus, "resolved"> | undefined;
  if (flags.status !== undefined) {
    const normalized = normalizeThreadStatus(flags.status);
    if (normalized === null || normalized === "resolved" || (author === "agent" && normalized === "open")) {
      throw new DevhqError(
        author === "user"
          ? `Invalid --status "${flags.status}": expected open, acknowledged, or done.`
          : `Invalid --status "${flags.status}": expected acknowledged or done.`,
        "USAGE",
      );
    }
    replyStatus = normalized;
  }
  if (flags.done) {
    if (author === "user") {
      throw new DevhqError("Cannot combine --as user with --done.", "USAGE");
    }
    if (replyStatus && replyStatus !== "done") {
      throw new DevhqError("Cannot pass both --done and --status acknowledged.", "USAGE");
    }
    replyStatus = "done";
  }

  const payload = await callChromeRpc("browser_reply", resolveChromeCaller(process.cwd()), {
    thread_id: threadId,
    message,
    ...(author !== "agent" ? { author } : {}),
    ...(userReply !== undefined ? { user_reply: userReply } : {}),
    ...(ticketSlug !== undefined ? { ticket_slug: ticketSlug } : {}),
    ...(replyStatus !== undefined ? { status: replyStatus } : {}),
  });
  unwrapRpcError(payload);
  if (flags.json) {
    log(JSON.stringify(payload));
    return;
  }
  const thread = payload.thread as AnnotationThread;
  const synced = Boolean(payload.syncedToBrowser);
  const linkedBit = thread.ticketSlug ? ` · ${thread.ticketSlug}` : "";
  success(
    `Replied to ${thread.id} (${thread.status}${linkedBit}) — ${synced ? "synced live to Chrome" : "saved; will appear when Chrome connects"}.`,
  );
}

async function runDone(args: string[]): Promise<void> {
  const { flags, positionals } = parseArgs(
    args,
    {
      json: { kind: "boolean" },
      help: { kind: "boolean", alias: "h" },
    },
    USAGE,
    1,
  );
  if (flags.help) {
    log(USAGE);
    return;
  }
  const threadId = positionals[0]?.trim();
  if (!threadId) {
    throw new DevhqError("Usage: devhq chrome done <thread-id> [--json]", "USAGE");
  }
  const payload = await callChromeRpc("browser_done", resolveChromeCaller(process.cwd()), {
    thread_id: threadId,
  });
  unwrapRpcError(payload);
  if (flags.json) {
    log(JSON.stringify(payload));
    return;
  }
  const thread = payload.thread as AnnotationThread;
  const synced = Boolean(payload.syncedToBrowser);
  success(
    `Marked ${thread.id} done (${synced ? "synced live to Chrome" : "saved; will appear when Chrome connects"}).`,
  );
}

async function runLink(args: string[]): Promise<void> {
  const { flags, positionals } = parseArgs(
    args,
    {
      unlink: { kind: "boolean" },
      json: { kind: "boolean" },
      help: { kind: "boolean", alias: "h" },
    },
    USAGE,
    2,
  );
  if (flags.help) {
    log(USAGE);
    return;
  }
  const threadId = positionals[0]?.trim();
  const slugArg = positionals[1]?.trim();
  if (!threadId) {
    throw new DevhqError("Usage: devhq chrome link <thread-id> <ticket-slug> (or --unlink)", "USAGE");
  }
  if (flags.unlink && slugArg) {
    throw new DevhqError("Pass either <ticket-slug> or --unlink, not both.", "USAGE");
  }
  if (!flags.unlink && !slugArg) {
    throw new DevhqError("Usage: devhq chrome link <thread-id> <ticket-slug> (or --unlink)", "USAGE");
  }
  const payload = await callChromeRpc("browser_link", resolveChromeCaller(process.cwd()), {
    thread_id: threadId,
    ticket_slug: flags.unlink ? null : slugArg!,
  });
  unwrapRpcError(payload);
  if (flags.json) {
    log(JSON.stringify(payload));
    return;
  }
  const thread = payload.thread as AnnotationThread;
  const synced = Boolean(payload.syncedToBrowser);
  const syncMsg = synced ? "synced live to Chrome" : "saved; will appear when Chrome connects";
  if (thread.ticketSlug) {
    success(`Linked ${thread.id} ↔ ${thread.ticketSlug} (${syncMsg}).`);
  } else {
    success(`Unlinked ${thread.id} from its ticket (${syncMsg}).`);
  }
}

async function runResolve(args: string[]): Promise<void> {
  const { flags, positionals } = parseArgs(
    args,
    {
      reopen: { kind: "boolean" },
      json: { kind: "boolean" },
      help: { kind: "boolean", alias: "h" },
    },
    USAGE,
    1,
  );
  if (flags.help) {
    log(USAGE);
    return;
  }
  const threadId = positionals[0]?.trim();
  if (!threadId) {
    throw new DevhqError("Usage: devhq chrome resolve <thread-id> [--reopen] [--json]", "USAGE");
  }
  const payload = await callChromeRpc("browser_resolve", resolveChromeCaller(process.cwd()), {
    thread_id: threadId,
    reopen: Boolean(flags.reopen),
  });
  unwrapRpcError(payload);
  if (flags.json) {
    log(JSON.stringify(payload));
    return;
  }
  const thread = payload.thread as AnnotationThread;
  success(flags.reopen ? `Reopened ${thread.id} (${thread.status}).` : `Resolved ${thread.id}.`);
}
