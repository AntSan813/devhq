import { hostname, networkInterfaces } from "os";
import { isPrivateLanIp } from "../core/chrome-protocol";
import { tokensEqual } from "../core/chrome-token";
import type { Device } from "../core/devices";
import { loadUserConfig, userConfigPath } from "../core/user-config";

/**
 * Who may ask the dashboard for what. Every request passes through
 * checkRequest before the router sees it.
 *
 * - Host: only names devhq serves, which is what stops DNS rebinding (a page
 *   on evil.com whose name is re-pointed at this machine).
 * - Origin: a change must come from devhq's own page. Browsers send Origin
 *   on every request that isn't a GET or HEAD, so its absence means a
 *   non-browser client, which is allowed only on this machine.
 * - Pairing: with require_pairing on (config.yaml), a change from anything
 *   but this machine needs a paired device. It's off by default, and then
 *   any device on the network may change things. Reads stay open either way.
 * - Peek's terminal socket asks more (checkUpgrade): its upgrade is a GET,
 *   and a browser applies no same-origin rule to a WebSocket.
 */

export const DEVICE_COOKIE = "devhq_device";

/** The path that redeems a pairing code, which an unpaired device must reach. */
export const PAIR_PATH = "/pair";

export type RejectReason = "host_not_allowed" | "cross_origin" | "origin_missing" | "not_paired";

/** The names this devhq answers to. */
export interface ServedHosts {
  /** Exact hostnames, lowercase: loopback, this machine's addresses and its hostname. */
  names: ReadonlySet<string>;
  /** Caddy's base domain, lowercase. Every `<name>.<domain>` is served. */
  domain: string;
  /** This machine's hostname, where `devhq pair` is to be run. */
  machine: string;
}

export interface GuardContext {
  served: ServedHosts;
  /** require_pairing from config.yaml: a change from another device needs a paired one. */
  requirePairing: boolean;
  findDevice: (token: string) => Device | null;
}

export type Verdict =
  | { allowed: true; device: Device | null }
  | { allowed: false; reason: RejectReason; message: string };

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Headers a reverse proxy adds. Caddy proxies its names to 127.0.0.1, so a
 * phone's request through Caddy arrives from loopback; these headers are how
 * it's told apart from a process on this machine.
 */
const PROXY_HEADERS = ["forwarded", "via", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"];

export function isLoopbackAddress(address: string): boolean {
  const a = address.toLowerCase().replace(/^::ffff:/, "");
  return a === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}

export function isProxied(headers: Headers): boolean {
  return PROXY_HEADERS.some((h) => headers.has(h));
}

/** A request from a process on this machine, not relayed by a proxy. */
export function isLoopbackRequest(req: Request, peer: string): boolean {
  return isLoopbackAddress(peer) && !isProxied(req.headers);
}

/** A direct request from loopback or a private RFC 1918 / IPv6 ULA LAN peer, never relayed by a proxy. */
export function isPrivateLanRequest(req: Request, peer: string): boolean {
  return isPrivateLanIp(peer) && !isProxied(req.headers);
}

/** The hostname in a Host header (`name[:port]`), lowercase. Null when absent or malformed. */
export function hostnameOf(host: string | null): string | null {
  if (!host || !/^(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/.test(host)) return null;
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return null;
  }
}

export function isServedHost(name: string, served: ServedHosts): boolean {
  return served.names.has(name) || (served.domain !== "" && name.endsWith(`.${served.domain}`));
}

/** Whether `origin` is the page at `host` (compared by hostname and port). */
export function originMatchesHost(origin: string, host: string): boolean {
  try {
    const o = new URL(origin);
    return (o.protocol === "http:" || o.protocol === "https:") && o.host === new URL(`http://${host}`).host;
  } catch {
    return false; // includes the literal "null" a sandboxed or file:// page sends
  }
}

/**
 * The Set-Cookie value that makes a browser a paired device. Plain HTTP on
 * the home network, so no `Secure`. 400 days is the longest a browser keeps
 * a cookie; after that the device pairs again.
 */
export function deviceCookie(token: string): string {
  return new Bun.Cookie(DEVICE_COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",
    path: "/",
    maxAge: 400 * 24 * 60 * 60,
  }).serialize();
}

/** The unrevoked device whose token is in the request's cookie, or null. */
export function requestDevice(req: Request, ctx: GuardContext): Device | null {
  const token = new Bun.CookieMap(req.headers.get("cookie") ?? "").get(DEVICE_COOKIE);
  return token ? ctx.findDevice(token) : null;
}

export function pairHint(served: ServedHosts): string {
  return `Pair this device: run \`devhq pair\` on ${served.machine}.`;
}

/** Whether a change from another device needs a paired one, and the config.yaml that says so. */
export interface PairingMode {
  required: boolean;
  config: string;
}

/** require_pairing as this process read it. A running dashboard reads config.yaml once. */
export function currentPairingMode(): PairingMode {
  return { required: loadUserConfig().require_pairing, config: userConfigPath() };
}

/** How to turn pairing on, said wherever devhq says it's off. */
export function requirePairingHint(mode: PairingMode): string {
  return `To require pairing, set require_pairing: true in ${mode.config} and restart the dashboard.`;
}

const MESSAGES: Record<RejectReason, (served: ServedHosts) => string> = {
  host_not_allowed: () => "That host name isn't one this devhq serves.",
  cross_origin: () => "Only devhq's own page can make changes; this request came from another site.",
  origin_missing: () => "A change from another device must come from devhq's page.",
  not_paired: pairHint,
};

function reject(reason: RejectReason, served: ServedHosts): Verdict {
  return { allowed: false, reason, message: MESSAGES[reason](served) };
}

export type ChangeRight = "loopback" | "device" | "pairing_off";

/**
 * What lets a request that passed Host and Origin change things: it's from
 * this machine, it carries a paired device, or pairing is off. Null: it
 * needs a paired device. The guard enforces this and the pages draw their
 * controls by it, so the two always agree.
 */
export function changeRight(loopback: boolean, device: Device | null, ctx: GuardContext): ChangeRight | null {
  if (loopback) return "loopback";
  if (device) return "device";
  return ctx.requirePairing ? null : "pairing_off";
}

/**
 * Decide whether `req`, which arrived from the address `peer`, may reach
 * the router. Writes nothing. An allowed change from a paired device
 * carries that device.
 */
export function checkRequest(req: Request, peer: string, ctx: GuardContext): Verdict {
  const host = req.headers.get("host");
  const name = hostnameOf(host);
  if (name === null || !isServedHost(name, ctx.served)) return reject("host_not_allowed", ctx.served);
  if (SAFE_METHODS.has(req.method)) return { allowed: true, device: null };

  const loopback = isLoopbackRequest(req, peer);
  const origin = req.headers.get("origin");
  if (origin !== null && !originMatchesHost(origin, host!)) return reject("cross_origin", ctx.served);
  if (origin === null && !loopback) return reject("origin_missing", ctx.served);
  if (new URL(req.url, `http://${host}`).pathname === PAIR_PATH) return { allowed: true, device: null };

  // A paired device is still named with pairing off, so its changes stay its own.
  const device = loopback ? null : requestDevice(req, ctx);
  return changeRight(loopback, device, ctx) ? { allowed: true, device } : reject("not_paired", ctx.served);
}

/**
 * The scheme the request came over, which its page's was too: https when
 * it came over TLS, or through a proxy on this machine that says so in
 * X-Forwarded-Proto (the first, when proxies chained); http otherwise.
 * devhq is served directly today, so that is http.
 */
export function requestScheme(req: Request, peer: string): "http" | "https" {
  if (new URL(req.url).protocol === "https:") return "https";
  const forwarded = req.headers.get("x-forwarded-proto")?.split(",")[0].trim().toLowerCase();
  return isLoopbackAddress(peer) && forwarded === "https" ? "https" : "http";
}

/**
 * The page at `host` itself, exactly: over `scheme`, the same name and
 * port, compared as text, so no default port or trailing slash is read
 * into it. An http page is another origin than the https one at the same
 * name, as a browser has it.
 */
export function isOwnOrigin(origin: string, host: string, scheme: "http" | "https"): boolean {
  return origin.toLowerCase() === `${scheme}://${host.toLowerCase()}`;
}

/**
 * Whether Peek's terminal socket may be opened (ui-spec 2.6.1, T10). The
 * upgrade is a GET, which checkRequest lets through on its Host alone, and
 * a browser applies no same-origin rule to a WebSocket: any page on any
 * site could open one to this machine. So: Host first (DNS rebinding);
 * then an Origin that is this page's own, over the request's own scheme,
 * required even from this machine, since only a page opens one; then the right every change needs, from
 * this machine, a paired device, or with pairing off any device on the
 * network (decision #34). Writes nothing.
 */
export function checkUpgrade(req: Request, peer: string, ctx: GuardContext): Verdict {
  const host = req.headers.get("host");
  const name = hostnameOf(host);
  if (name === null || !isServedHost(name, ctx.served)) return reject("host_not_allowed", ctx.served);
  const origin = req.headers.get("origin");
  if (origin === null) return reject("origin_missing", ctx.served);
  if (!isOwnOrigin(origin, host!, requestScheme(req, peer))) return reject("cross_origin", ctx.served);
  const loopback = isLoopbackRequest(req, peer);
  const device = loopback ? null : requestDevice(req, ctx);
  return changeRight(loopback, device, ctx) ? { allowed: true, device } : reject("not_paired", ctx.served);
}

/** The names this machine answers to right now. Addresses are read on every call, so a new DHCP lease just works. */
export function currentServedHosts(): ServedHosts {
  const machine = hostname();
  const addresses = Object.values(networkInterfaces())
    .flat()
    .flatMap((i) => (i ? [i.family === "IPv6" ? `[${i.address.split("%")[0]}]` : i.address] : []));
  return {
    names: new Set(["localhost", "127.0.0.1", "[::1]", machine, ...addresses].map((n) => n.toLowerCase())),
    domain: loadUserConfig().base_domain.toLowerCase(),
    machine,
  };
}

// ── Chrome bridge guard (loopback-only by default; private-LAN when serve binds LAN) ──

export type ChromeRejectReason = "not_loopback" | "not_private_network" | "host_not_allowed" | "cross_origin" | "origin_not_pinned" | "unauthorized";

export type ChromeVerdict =
  | { allowed: true }
  | { allowed: false; status: 401 | 403; reason: ChromeRejectReason; message: string };

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const CHROME_EXT_ORIGIN = /^chrome-extension:\/\/[a-z0-9_-]+$/i;

export function isLoopbackHostName(name: string): boolean {
  return LOOPBACK_HOSTS.has(name.toLowerCase());
}

export function isChromeExtensionOrigin(origin: string): boolean {
  return CHROME_EXT_ORIGIN.test(origin);
}

export interface ChromeOriginPolicy {
  /** Pinned `chrome-extension://<id>` origin from `~/.devhq/chrome-origin`, or null before first auth. */
  pinnedOrigin?: string | null;
  /** When true, missing Origin headers are also refused (used for WebSocket upgrades). */
  requireExtensionOrigin?: boolean;
  /** When true, browser Origin headers are refused until `/chrome/ws` has pinned an extension ID. */
  requirePinnedOrigin?: boolean;
  /**
   * When true (because `devhq serve` is bound to a LAN address like `0.0.0.0`),
   * accept direct private-LAN peers (RFC 1918 / IPv6 ULA / loopback, zero proxy
   * headers) and Host headers in `served`. Default false = strictly loopback only.
   */
  allowLan?: boolean;
  /** Served hostnames for this machine when `allowLan` is true (defaults to `currentServedHosts()`). */
  served?: ServedHosts;
}

/**
 * Guard for `/chrome/ws` and `/chrome/terminal/*` WebSocket upgrades:
 * - Strictly loopback peer (or direct private-LAN peer when `allowLan` is enabled)
 *   with zero reverse-proxy headers (never public internet, never Caddy).
 * - Loopback Host header (or this machine's served host when `allowLan` is enabled),
 *   stopping DNS rebinding.
 * - Browser Origin must be `chrome-extension://<id>` AND match the pinned
 *   extension ID once pinned (blocks regular web pages and unrelated browser
 *   extensions before upgrade).
 * Token authentication happens in the first WebSocket frame so the secret
 * never travels in URLs or logs.
 */
export function checkChromeUpgrade(req: Request, peer: string, policy: ChromeOriginPolicy = {}): ChromeVerdict {
  if (policy.allowLan) {
    if (!isPrivateLanRequest(req, peer)) {
      return {
        allowed: false,
        status: 403,
        reason: "not_private_network",
        message: "devhq's Chrome bridge accepts loopback and direct private-LAN connections only.",
      };
    }
  } else if (!isLoopbackRequest(req, peer)) {
    return {
      allowed: false,
      status: 403,
      reason: "not_loopback",
      message: "devhq's Chrome bridge accepts localhost connections only.",
    };
  }
  const name = hostnameOf(req.headers.get("host"));
  if (policy.allowLan) {
    const served = policy.served ?? currentServedHosts();
    if (name === null || !isServedHost(name, served)) {
      return {
        allowed: false,
        status: 403,
        reason: "host_not_allowed",
        message: "devhq's Chrome bridge only accepts Host headers served by this machine.",
      };
    }
  } else if (name === null || !isLoopbackHostName(name)) {
    return {
      allowed: false,
      status: 403,
      reason: "host_not_allowed",
      message: "devhq's Chrome bridge accepts loopback Host headers only.",
    };
  }
  const origin = req.headers.get("origin");
  if (origin === null) {
    if (policy.requireExtensionOrigin) {
      return {
        allowed: false,
        status: 403,
        reason: "cross_origin",
        message: "Only the devhq Chrome extension may open this socket.",
      };
    }
    return { allowed: true };
  }
  if (!isChromeExtensionOrigin(origin)) {
    return {
      allowed: false,
      status: 403,
      reason: "cross_origin",
      message: "Only the devhq Chrome extension may open this socket.",
    };
  }
  const pinned = policy.pinnedOrigin?.toLowerCase() ?? null;
  if (pinned !== null && origin.toLowerCase() !== pinned) {
    return {
      allowed: false,
      status: 403,
      reason: "origin_not_pinned",
      message: "This Chrome extension ID does not match the pinned devhq extension (`devhq chrome token --reset-origin` to re-pin).",
    };
  }
  if (pinned === null && policy.requirePinnedOrigin) {
    return {
      allowed: false,
      status: 403,
      reason: "origin_not_pinned",
      message: "Connect the devhq extension over /chrome/ws first to pin its extension ID.",
    };
  }
  return { allowed: true };
}

/**
 * Guard for `/chrome/status` and `/chrome/rpc` HTTP endpoints: same strict
 * loopback + Host + Origin rules as `checkChromeUpgrade`, plus a constant-time
 * `Authorization: Bearer <token>` check.
 */
export function checkChromeHttp(
  req: Request,
  peer: string,
  expectedToken: string,
  pinnedOrigin: string | null = null,
  policy: Pick<ChromeOriginPolicy, "allowLan" | "served"> = {},
): ChromeVerdict {
  const base = checkChromeUpgrade(req, peer, { pinnedOrigin, ...policy });
  if (!base.allowed) return base;
  const auth = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match || !tokensEqual(match[1].trim(), expectedToken)) {
    return {
      allowed: false,
      status: 401,
      reason: "unauthorized",
      message: "Missing or invalid devhq Chrome bearer token.",
    };
  }
  return { allowed: true };
}
