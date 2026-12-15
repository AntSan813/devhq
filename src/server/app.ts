import {
  changeRight,
  checkRequest,
  checkUpgrade,
  currentPairingMode,
  currentServedHosts,
  DEVICE_COOKIE,
  deviceCookie,
  isLoopbackRequest,
  PAIR_PATH,
  requestDevice,
  type GuardContext,
} from "./guard";
import { confirmPage, guessDeviceName, noCodePage, pairedPage, problemPage } from "./pair-page";
import {
  checkPairingCode,
  cleanDeviceName,
  findDevice,
  markDeviceSeen,
  redeemPairingCode,
  type CodeProblem,
  type Device,
} from "../core/devices";
import { logError, logInfo, logWarn, toErrorPayload } from "../core/logger";
import { httpArgs, matchRoute } from "../core/verbs";
import { DevhqError } from "../ui";
import type { WebContext } from "../web/context";
import { changed, sharedWebContext, verbContext, webRoute } from "../web/routes";
import { holdable, TERMINAL_PATH } from "../web/terminal-socket";
import { handleChromeRequest, type ServerUpgrade } from "./chrome";

/** Upgrades the request being answered to a WebSocket carrying `data` (Bun's server.upgrade); false when it can't. */
export type Upgrade = ServerUpgrade;

/** The guard's view of this machine, its devices and whether they must pair, as of now. */
export function currentGuardContext(): GuardContext {
  return { served: currentServedHosts(), requirePairing: currentPairingMode().required, findDevice };
}

/**
 * The dashboard's HTTP entry point. `peer` is the address the request came
 * from (Bun's `server.requestIP`). Every request passes the guard first.
 * `web` is what v2's pages run with; a server makes its own (devhq serve),
 * else one is made the first time a page is asked for. `upgrade` is how a
 * request becomes Peek's terminal socket; nothing when it did.
 */
export async function handleRequest(
  req: Request,
  peer: string,
  ctx: GuardContext = currentGuardContext(),
  web: () => WebContext = sharedWebContext,
  upgrade: Upgrade | null = null,
  chromeOpts: { allowLan?: boolean } = {},
): Promise<Response | undefined> {
  // Chrome bridge endpoints enforce their own loopback / private-LAN + token + pinned-origin guard.
  const chromeResponse = await handleChromeRequest(req, peer, web, upgrade, { allowLan: chromeOpts.allowLan, served: ctx.served });
  if (chromeResponse !== null) return chromeResponse;

  const verdict = checkRequest(req, peer, ctx);
  if (!verdict.allowed) {
    logWarn("ui", "request_rejected", { method: req.method, url: req.url, peer, reason: verdict.reason });
    return jsonResponse({ reason: verdict.reason, message: verdict.message }, 403);
  }
  if (verdict.device) markDeviceSeen(verdict.device.id);
  const terminal = req.method === "GET" ? TERMINAL_PATH.exec(new URL(req.url).pathname) : null;
  if (terminal) {
    const target = decodedOrNull(terminal[1]);
    return target === null ? malformed() : terminalUpgrade(req, peer, ctx, web, upgrade, target);
  }
  return route(req, peer, ctx, verdict.device, web);
}

/** A path part decoded, or null when its % escapes don't decode (a malformed address, which is his to fix: a 400). */
function decodedOrNull(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

const malformed = () => new Response("That address isn't well formed: a % in it starts no escape.", { status: 400 });

/**
 * Peek's terminal socket (web/terminal-socket.ts): the upgrade passes the
 * guard's own check for it, then names a session devhq can type into, and
 * only then upgrades.
 */
async function terminalUpgrade(req: Request, peer: string, ctx: GuardContext, web: () => WebContext, upgrade: Upgrade | null, target: string): Promise<Response | undefined> {
  const verdict = checkUpgrade(req, peer, ctx);
  if (!verdict.allowed) {
    logWarn("ui", "terminal_refused", { url: req.url, peer, reason: verdict.reason });
    return jsonResponse({ reason: verdict.reason, message: verdict.message }, 403);
  }
  if (!upgrade || (req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") {
    return new Response("Peek's terminal is a WebSocket: open it from Peek's Type here.", { status: 426 });
  }
  const h = await holdable(web(), target);
  if (!h.ok) return new Response(h.why, { status: h.status });
  if (verdict.device) markDeviceSeen(verdict.device.id);
  const deviceToken = verdict.device ? (new Bun.CookieMap(req.headers.get("cookie") ?? "").get(DEVICE_COOKIE) ?? null) : null;
  const checkDevice = verdict.device
    ? () => deviceToken !== null && ctx.findDevice(deviceToken)?.id === verdict.device!.id
    : undefined;
  const opened = upgrade({
    kind: "terminal",
    web: web(),
    target,
    backend: h.backend,
    ref: h.ref,
    who: h.who,
    device: verdict.device,
    checkDevice,
    attachment: null,
    holding: false,
    closed: false,
  });
  return opened ? undefined : new Response("Expected a WebSocket upgrade.", { status: 426 });
}

async function route(req: Request, peer: string, ctx: GuardContext, device: Device | null, web: () => WebContext): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const startedAt = Date.now();
  // Not logged when missing: the event stream, regions and assets are asked for all the time.
  const noisy =
    path === "/api/events" ||
    path.startsWith("/region/") ||
    path.startsWith("/assets/");

  try {
    // v1's board is gone (decision #37): its old addresses land on the Chart.
    if ((req.method === "GET" || req.method === "HEAD") && (path === "/classic" || path === "/index.html")) {
      return new Response(null, { status: 303, headers: { location: "/chart" } });
    }

    // v2's pages: the Deck at /, its regions, its event stream, its actions.
    const known = device ?? requestDevice(req, ctx);
    const canChange = changeRight(isLoopbackRequest(req, peer), known, ctx) !== null;
    const page = await webRoute({ req, url, canChange, device: known, machine: ctx.served.machine, web });
    if (page) return page;

    // ── Pairing ─────────────────────────────────────────────────────────
    if (path === PAIR_PATH) {
      if (req.method === "GET") return pairPage(req, url, ctx);
      if (req.method === "POST") return redeem(req, peer, ctx);
      return new Response("Method not allowed", { status: 405 });
    }

    // The verb table's HTTP projection (design §3): /api/home, /api/runs/…, /api/views, …
    const verb = matchRoute(req.method, path);
    if (verb) return await verbResponse(req, url, verb, web, known);

    if (!noisy) {
      logInfo("ui", "request", {
        method: req.method,
        path,
        status: 404,
        durationMs: Date.now() - startedAt,
      });
    }
    return new Response("Not found", { status: 404 });
  } catch (err) {
    // A path part whose % escapes don't decode: every route decodes its own, and this is where any of them lands.
    if (err instanceof URIError) return malformed();
    if (err instanceof DevhqError) {
      logWarn("ui", "request_error", {
        method: req.method,
        path,
        status: 400,
        ...toErrorPayload(err),
        durationMs: Date.now() - startedAt,
      });
      return new Response(err.message, { status: 400 });
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[devhq ui] request error:", msg);
    logError("ui", "request_crash", {
      method: req.method,
      path,
      status: 500,
      ...toErrorPayload(err),
      durationMs: Date.now() - startedAt,
    });
    return new Response(msg, { status: 500 });
  }
}

// ── Pairing ─────────────────────────────────────────────────────────────────

const PROBLEM_STATUS: Record<CodeProblem, number> = { unknown: 404, expired: 410, used: 410 };

/** GET /pair?code=…: a page that asks before pairing. Opening it changes nothing. */
function pairPage(req: Request, url: URL, ctx: GuardContext): Response {
  const machine = ctx.served.machine;
  const code = url.searchParams.get("code");
  if (!code) return htmlResponse(noCodePage(machine));
  const check = checkPairingCode(code);
  if (!check.ok) return htmlResponse(problemPage(check.problem, machine), PROBLEM_STATUS[check.problem]);
  const name = check.name ?? guessDeviceName(req.headers.get("user-agent"));
  return htmlResponse(confirmPage(code, name, machine));
}

/** POST /pair: use the code once and give this browser its device token. */
async function redeem(req: Request, peer: string, ctx: GuardContext): Promise<Response> {
  const machine = ctx.served.machine;
  const form = await req.formData().catch(() => null);
  const code = form?.get("code");
  if (typeof code !== "string" || code === "") return htmlResponse(noCodePage(machine), 400);
  const typed = form?.get("name");
  const name =
    cleanDeviceName(typeof typed === "string" ? typed : null) ?? guessDeviceName(req.headers.get("user-agent"));
  const result = redeemPairingCode(code, name);
  if (!result.ok) return htmlResponse(problemPage(result.problem, machine), PROBLEM_STATUS[result.problem]);
  logInfo("ui", "device_paired", { device: result.device.id, name: result.device.name, peer });
  return htmlResponse(pairedPage(result.device, machine), 200, { "set-cookie": deviceCookie(result.token) });
}

// ── The verb table over HTTP ────────────────────────────────────────────────

/** A verb's answer as `{ok: true, …}`, or `{ok: false, error}`: the shape `--json` prints. */
async function verbResponse(
  req: Request,
  url: URL,
  match: NonNullable<ReturnType<typeof matchRoute>>,
  web: () => WebContext,
  device: Device | null,
): Promise<Response> {
  try {
    const body = req.method === "POST" ? await safeJson<Record<string, unknown>>(req) : null;
    const args = httpArgs(match.verb, { params: match.params, query: Object.fromEntries(url.searchParams), body });
    const result = await match.verb.handler(args, verbContext(web(), device));
    if (req.method !== "GET") changed(web());
    return jsonResponse({ ok: true, ...result });
  } catch (err) {
    if (!(err instanceof DevhqError)) throw err;
    const status = err.code === "USAGE" ? 400 : err.code.endsWith("NOT_FOUND") ? 404 : 409;
    return jsonResponse({ ok: false, error: { code: err.code, message: err.message } }, status);
  }
}

// ── Responses ───────────────────────────────────────────────────────────────

/**
 * A request body that must be a JSON object; anything else is a 400. Its
 * fields are the handler's to check, so the caller names the shape.
 */
async function safeJson<T extends object>(req: Request): Promise<T> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new DevhqError("The body isn't JSON.", "USAGE");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new DevhqError("The JSON body must be an object.", "USAGE");
  }
  return body as T;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * The /pair pages. The URL holds a code, so they're never cached, and no
 * other site gets it in a Referer. Not `no-referrer`: with it, browsers send
 * `Origin: null` on the page's own form, which the guard refuses.
 */
function htmlResponse(html: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "same-origin",
      ...headers,
    },
  });
}
