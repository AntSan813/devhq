/**
 * Phone previews (decision #38): a ticket's running service, reached from
 * his phone at `<ticket>--<service>.<domain>`, at home only.
 *
 * - With a domain of his (`preview_domain`), a wildcard DNS record points
 *   `*.<domain>` at this machine's LAN address, and Caddy serves real https
 *   with a wildcard certificate it gets through Cloudflare's DNS (the
 *   challenge never needs the machine to be reachable from outside).
 * - Without one, the hostname carries the LAN address itself, as sslip.io
 *   names do (`<ticket>--<service>.192-168-0-10.sslip.io` resolves to
 *   192.168.0.10), over plain http.
 *
 * Either way the address is a private one, so nothing outside the local
 * network reaches a preview, and a preview is always its own origin, never
 * devhq's: its scripts can't pass devhq's Origin check.
 *
 * devhq's Caddy is the single reverse-proxy listener (caddy.ts renders its
 * site): it handles the DNS challenge for wildcard certificates, serves each
 * workspace's routes from the generated Caddyfile, and upgrades WebSockets
 * and long-lived streams automatically. This module models which services
 * have a preview, at what address, and how a workspace's env points at them
 * so a frontend on another LAN device calls its API through the API's own
 * preview.
 *
 * A ticket's previews are its newest workspace's on this machine: one name
 * per ticket and service, so the address on his phone stays the same when
 * the ticket gets a new workspace.
 */
import { existsSync, readFileSync, statSync } from "fs";
import { networkInterfaces } from "os";
import { join } from "path";
import type { ServiceRoute } from "./caddy";
import { isPort } from "./caddy-values";
import { devhqDir } from "./paths";
import { CADDY_ADMIN_PORT, DEFAULT_PORT_RANGE } from "./ports";
import { listProjects } from "./registry";
import { getTicketById } from "./tickets";
import { loadUserConfig, type UserConfig } from "./user-config";
import { listWorkspaces } from "./workspaces";
import { DEFAULT_PORT } from "../server/network";
import { DevhqError } from "../ui";

// ── The setup ───────────────────────────────────────────────────────────────

export type PreviewMode = "domain" | "sslip";

/** Off, with why when something stops it; or on, with the domain its hosts end in and how they are served. */
export type PreviewSetup =
  | {
      on: false;
      /** null when previews are simply off in config.yaml. */
      why: string | null;
      /** What stops them: a setting of config.yaml's, or this machine's network. Null when they are simply off. */
      cause: PreviewCause | null;
      lan: string | null;
    }
  | {
      on: true;
      mode: PreviewMode;
      /** What every preview host ends in: his domain, or `<a-b-c-d>.sslip.io`. */
      domain: string;
      scheme: "https" | "http";
      /** The port Caddy serves previews on: 443 with a domain, one of their own without (preview_port). */
      port: number;
      /** This machine's private address on the home network: Caddy serves previews on it alone. */
      lan: string;
    };

export type PreviewsOn = Extract<PreviewSetup, { on: true }>;

/** What can stop previews that are on in config.yaml. */
export type PreviewCause = "preview_domain" | "preview_port" | "base_domain" | "lan";

/** Where the sslip.io-style hostnames resolve from: the address is in the name. */
export const SSLIP_DOMAIN = "sslip.io";

/**
 * The port previews are served on unless preview_port says: https's own
 * with a domain, so a URL carries none; without one, a dedicated high port
 * since port 80 is often already in use on a dev machine, and devhq's
 * Caddy never needs it.
 */
export const DEFAULT_PREVIEW_PORT = { domain: 443, sslip: 8580 } as const;

const DOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/** preview_domain as he may write it (`*.dev.example.com`, `Dev.Example.com.`) as the domain it names. */
export const normalDomain = (raw: string): string => raw.trim().toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");

/** 10/8, 172.16/12 and 192.168/16: addresses a home network has and the internet doesn't route. */
export function isPrivateIPv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Whether `name` is `domain` or a name under it, case, a leading `*.` and a trailing dot aside. Pure. */
export const isUnder = (name: string, domain: string): boolean => {
  const n = normalDomain(name);
  const d = normalDomain(domain);
  return d !== "" && (n === d || n.endsWith(`.${d}`));
};

/** What `host` is reached at with `setup`: its port written only when it isn't the scheme's own. Pure. */
export const previewOrigin = (setup: Pick<PreviewsOn, "scheme" | "port">, host: string): string =>
  `${setup.scheme}://${host}${setup.port === (setup.scheme === "https" ? 443 : 80) ? "" : `:${setup.port}`}`;

/**
 * The setup config.yaml and the LAN address make. Either way previews are
 * served on this machine's private LAN address alone (a public one, or none,
 * turns them off), so nothing outside the house reaches one. Previews whose
 * domain, his or the sslip.io name, is devhq's own base_domain or under it
 * are refused: devhq's dashboard answers to those names (server/guard.ts),
 * and a preview must never be one of them. So is a port of devhq's own, or
 * one it allocates services. Pure.
 */
export function previewSetupOf(cfg: Pick<UserConfig, "previews" | "preview_domain" | "preview_port" | "base_domain">, lan: string | null): PreviewSetup {
  if (!cfg.previews) return { on: false, why: null, cause: null, lan };
  const off = (cause: PreviewCause, why: string): PreviewSetup => ({ on: false, why, cause, lan });
  if (lan === null) {
    return off("lan", "devhq can't tell this machine's address on the home network (the one its default route leaves from), which previews are served on.");
  }
  if (!isPrivateIPv4(lan)) return off("lan", `This machine's address, ${lan}, isn't a home network's private one, and previews are for the home network only.`);
  const mode: PreviewMode = cfg.preview_domain.trim() !== "" ? "domain" : "sslip";
  const port = cfg.preview_port ?? DEFAULT_PREVIEW_PORT[mode];
  if (!isPort(port) || RESERVED_PORTS.has(port) || (port >= DEFAULT_PORT_RANGE.from && port <= DEFAULT_PORT_RANGE.to)) {
    return off(
      "preview_port",
      `preview_port in config.yaml${Number.isNaN(cfg.preview_port) ? "" : `, ${cfg.preview_port},`} isn't a port previews can have: a number from 1 to 65535, not one of devhq's own (${[...RESERVED_PORTS].join(", ")}) or one it gives services (${DEFAULT_PORT_RANGE.from}-${DEFAULT_PORT_RANGE.to}).`,
    );
  }
  const domain = mode === "sslip" ? `${lan.replaceAll(".", "-")}.${SSLIP_DOMAIN}` : normalDomain(cfg.preview_domain);
  if (mode === "domain" && !DOMAIN.test(domain)) return off("preview_domain", `preview_domain in config.yaml, "${cfg.preview_domain}", isn't a domain name like dev.example.com.`);
  if (isUnder(domain, cfg.base_domain)) {
    return off(
      mode === "domain" ? "preview_domain" : "base_domain",
      `${mode === "domain" ? "preview_domain in config.yaml" : "Their sslip.io name"}, ${domain}, is under base_domain (${normalDomain(cfg.base_domain)}), whose names devhq's own dashboard answers to: a preview must never be one of them.`,
    );
  }
  return mode === "sslip" ? { on: true, mode, domain, scheme: "http", port, lan } : { on: true, mode, domain, scheme: "https", port, lan };
}

/** The setup now, from config.yaml and, while previews are on, this machine's network. */
export function readPreviewSetup(): PreviewSetup {
  const cfg = loadUserConfig();
  return previewSetupOf(cfg, cfg.previews ? readLanAddress() : null);
}

/**
 * Refuse a base_domain the previews being served would be under, as `devhq
 * config set` or the Settings page would set it: the dashboard would answer
 * to their names at once, and Caddy go on serving them until reloaded.
 * `current` is config.yaml as the save found it.
 */
export function refuseBaseDomainOverPreviews(edit: { base_domain?: string }, current: UserConfig, lan: string | null = current.previews ? readLanAddress() : null): void {
  if (edit.base_domain === undefined) return;
  const now = previewSetupOf(current, lan);
  if (!now.on || !isUnder(now.domain, edit.base_domain)) return;
  throw new DevhqError(
    `base_domain ${edit.base_domain} would take in ${now.domain}, where the phone previews are: devhq's dashboard would answer to their names.`,
    "SETTING_INVALID",
    { field: "base_domain", hint: "Choose a base_domain the previews aren't under, or move them: preview_domain in ~/.devhq/config.yaml." },
  );
}

// ── This machine's LAN address ──────────────────────────────────────────────

/**
 * The interface the default route leaves from, in /proc/net/route's text:
 * the up route to 0.0.0.0/0 with the lowest metric. Pure.
 */
export function defaultRouteInterface(procNetRoute: string): string | null {
  const routes = procNetRoute
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((c) => c.length >= 8 && c[1] === "00000000" && c[7] === "00000000" && (parseInt(c[3]!, 16) & 1) === 1)
    .map((c) => ({ iface: c[0]!, metric: Number(c[6]) }))
    .sort((a, b) => a.metric - b.metric);
  return routes[0]?.iface ?? null;
}

type Interfaces = ReturnType<typeof networkInterfaces>;

/** That interface's IPv4 address. Pure. */
export function lanAddressOf(procNetRoute: string, interfaces: Interfaces): string | null {
  const iface = defaultRouteInterface(procNetRoute);
  return (iface && interfaces[iface]?.find((a) => a.family === "IPv4" && !a.internal)?.address) || null;
}

let lanOverride: { value: string | null } | null = null;

/** Answer `value` for this machine's LAN address until resetLanAddress: a test's stand-in network. */
export function setLanAddress(value: string | null): void {
  lanOverride = { value };
}

export function resetLanAddress(): void {
  lanOverride = null;
}

/**
 * This machine's address on the home network: the one its default route
 * leaves from, read from /proc/net/route. Not server/network.ts's
 * lanAddress, which asks a UDP socket and so can only answer later: the
 * Caddyfile is written synchronously, inside workspace create's steps.
 * Null off Linux, or with no default route.
 */
export function readLanAddress(): string | null {
  if (lanOverride) return lanOverride.value;
  try {
    return lanAddressOf(readFileSync("/proc/net/route", "utf8"), networkInterfaces());
  } catch {
    return null;
  }
}

// ── The Cloudflare token ────────────────────────────────────────────────────

/** The Caddy module a wildcard certificate's DNS challenge needs, with his domain on Cloudflare. */
export const CLOUDFLARE_MODULE = "dns.providers.cloudflare";

/** The variable Caddy reads the Cloudflare API token from: the Caddyfile names it, never the token. */
export const CLOUDFLARE_TOKEN_VAR = "CLOUDFLARE_API_TOKEN";

/**
 * The environment devhq's Caddy starts with (`caddy run --envfile`), where
 * the Cloudflare token lives: in devhq's own folder, readable by him alone,
 * never in a repo, the Caddyfile or a log.
 */
export const caddyEnvPath = (): string => join(devhqDir(), "caddy.env");

/** caddy.env as Caddy reads it: its variables, or the line it refuses and why (never the line itself, which may hold the token). */
export type CaddyEnv = { ok: true; env: Record<string, string> } | { ok: false; line: number; why: string };

/** Go's unicode.IsSpace, what strings.TrimSpace takes off. */
const GO_SPACE = "[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
const GO_TRIM = new RegExp(`^${GO_SPACE}+|${GO_SPACE}+$`, "g");

/** Lines as Go's bufio.ScanLines cuts them: at each \n, one \r before it dropped, no empty last line. */
function scanLines(text: string): string[] {
  const lines = text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * caddy.env read as Caddy v2.11 reads an --envfile (cmd/main.go
 * parseEnvFile), quirks and all: a name and its value are taken as they
 * stand around the first `=`, a space before the value or in the name is
 * an error, everything after a `#` is a comment, and a quoted value may run
 * over lines. devhq reads it this way so what doctor says of the token is
 * what Caddy finds; another reading (a .env's) once called a token set that
 * Caddy refused, and printed into its log. Pure.
 */
export function parseCaddyEnv(text: string): CaddyEnv {
  const lines = scanLines(text);
  const env: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!.replace(GO_TRIM, "");
    const n = i + 1;
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) return { ok: false, line: n, why: "isn't NAME=value" };
    const key = line.slice(0, eq).replace(/^export /, "");
    let value = line.slice(eq + 1);
    if (key === "") return { ok: false, line: n, why: "has no name before its =" };
    if (key.includes(" ")) return { ok: false, line: n, why: "has a space in its name" };
    if (value.startsWith(" ") || value.startsWith("\t")) return { ok: false, line: n, why: "has a space or tab after its =" };
    const hash = value.indexOf("#");
    if (hash !== -1) value = value.slice(0, hash).replace(/[ \t]+$/, "");
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0]!;
      while (!line.endsWith(quote) || line.endsWith(`\\${quote}`)) {
        value = value.replaceAll(`\\${quote}`, quote);
        if (i + 1 >= lines.length) break;
        i++;
        line = lines[i]!.replaceAll(`\\${quote}`, quote);
        value += `\n${line}`;
      }
      if (value.startsWith(quote)) value = value.slice(1);
      if (value.endsWith(quote)) value = value.slice(0, -1);
    }
    env[key] = value;
  }
  return { ok: true, env };
}

/** caddy.env: its mode bits and how Caddy reads it; null when there is no file. */
export type CaddyEnvFile = { mode: number; env: CaddyEnv } | null;

export function readCaddyEnvFile(path: string = caddyEnvPath()): CaddyEnvFile {
  if (!existsSync(path)) return null;
  return { mode: statSync(path).mode & 0o777, env: parseCaddyEnv(readFileSync(path, "utf8")) };
}

/**
 * Whether `token` is one Caddy's Cloudflare module takes (caddy-dns/cloudflare
 * validCloudflareToken): one it refuses, it writes into Caddy's log whole.
 */
export const looksLikeCloudflareToken = (token: string): boolean => /^cf(?:ut|at)_[A-Za-z0-9_-]{32,256}$/.test(token) || /^[A-Za-z0-9_-]{35,50}$/.test(token);

/** Why Caddy can't use the Cloudflare token caddy.env gives it, never saying the token; null when it can. Pure. */
export function cloudflareTokenProblem(file: CaddyEnvFile, path: string): string | null {
  if (file === null) return `${path} doesn't exist`;
  if (!file.env.ok) return `Caddy can't read ${path}: its line ${file.env.line} ${file.env.why}`;
  const token = file.env.env[CLOUDFLARE_TOKEN_VAR];
  if (token === undefined || token === "") return `${path} doesn't set ${CLOUDFLARE_TOKEN_VAR}`;
  if (!looksLikeCloudflareToken(token)) return `${CLOUDFLARE_TOKEN_VAR} in ${path} isn't shaped like a Cloudflare API token (letters, digits, _ and -, 35 to 50 of them, or cfut_/cfat_ and 32 or more), which Caddy's Cloudflare module refuses`;
  return null;
}

/** That, for the caddy.env devhq's Caddy starts with now. */
export const currentTokenProblem = (): string | null => cloudflareTokenProblem(readCaddyEnvFile(), caddyEnvPath());

// ── Which services have a preview, and where ────────────────────────────────

/** A workspace that may hold a ticket's previews: a live one on this machine, in an active project, for a ticket. */
export interface PreviewCandidate {
  uid: string;
  /** Its ticket's slug. */
  ticket: string;
  created_at: string;
  index: number;
  /** The ports devhq allocated its services (workspaces.ports_json): the only ones a preview reaches. */
  ports: Readonly<Record<string, number>>;
}

/** One service's preview. */
export interface PreviewRoute {
  /** The first label of its host, `<ticket>--<service hostname>`: what Caddy routes by. */
  label: string;
  host: string;
  /** What his phone opens: scheme, host and, when it isn't the scheme's own, the previews' port. */
  url: string;
  /** The service's port on this machine. */
  port: number;
  /** Its workspace's uid. */
  workspace: string;
  service: string;
  ticket: string;
}

/** A service of a ticket's workspace that has no preview, and why. */
export interface UnservedPreview {
  label: string;
  service: string;
  workspace: string;
  ticket: string;
  why: string;
}

/** A ticket's slug or a service's hostname as a part of a label: letters and digits, single dashes between them. */
const LABEL_PART = "[a-z0-9]+(?:-[a-z0-9]+)*";

/** A preview host's first label: the two parts, two dashes between, at most 63 in all. */
const PREVIEW_LABEL = new RegExp(`^(?=.{1,63}$)${LABEL_PART}--${LABEL_PART}$`);

/** Whether `label` may be a preview host's first label, and so a host matcher's name in the Caddyfile. */
export const isPreviewLabel = (label: unknown): label is string => typeof label === "string" && PREVIEW_LABEL.test(label);

/**
 * A preview host's first label: the ticket's slug and the service's
 * hostname, two dashes between. A slug (`<org>-<n>`) and a hostname may
 * each have dashes, but never two in a row (isPreviewLabel), so a label is
 * read one way: ticket devhq-1's service 2-api is devhq-1--2-api, and
 * ticket devhq-1-2's api is devhq-1-2--api.
 */
export const previewLabel = (ticket: string, hostLabel: string): string => `${ticket}--${hostLabel}`.toLowerCase();

/**
 * Ports a preview never reaches, though the allocation range already leaves
 * them out: devhq's dashboard's, so a preview never serves devhq under
 * another origin, and its Caddy's admin API's, which a request with that
 * Host could reconfigure.
 */
export const RESERVED_PORTS: ReadonlySet<number> = new Set([DEFAULT_PORT, CADDY_ADMIN_PORT]);

/**
 * The previews `routes` have under `setup`: each addressable service of each
 * ticket's newest candidate workspace, at `<ticket>--<hostname>.<domain>`,
 * on the port devhq allocated it in that workspace. A label that isn't a
 * hostname's, a port that isn't the allocated one (devhq.yaml's or a .env's,
 * which could be anything listening here), one of devhq's own, or a second
 * service with one label, has none, and says why; so does an older
 * workspace of a ticket. Routes of a workspace that isn't a candidate have
 * none. The served are sorted by host. Pure.
 */
export function previewRoutesOf(
  routes: readonly (ServiceRoute & { workspace: string })[],
  candidates: readonly PreviewCandidate[],
  setup: PreviewsOn,
  reserved: ReadonlySet<number> = RESERVED_PORTS,
): { served: PreviewRoute[]; unserved: UnservedPreview[] } {
  const oldestFirst = [...candidates].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.index - b.index || a.uid.localeCompare(b.uid));
  const newest = new Map(oldestFirst.map((c) => [c.ticket, c.uid]));
  const byUid = new Map(candidates.map((c) => [c.uid, c]));
  const served: PreviewRoute[] = [];
  const unserved: UnservedPreview[] = [];
  const taken = new Set<string>();
  for (const r of routes) {
    const c = byUid.get(r.workspace);
    if (c === undefined) continue;
    const ticket = c.ticket;
    const label = previewLabel(ticket, r.hostname);
    const not = (why: string) => unserved.push({ label, service: r.serviceName, workspace: r.workspace, ticket, why });
    if (newest.get(ticket) !== r.workspace) not(`${ticket} has a newer workspace, whose services have its previews.`);
    else if (!isPreviewLabel(label)) not("its ticket's slug and its hostname don't make a preview's label: each takes letters, digits and single dashes, no dash first or last, and the two with -- between them at most 63.");
    else if (!isPort(r.port)) not("its port isn't a number from 1 to 65535.");
    else if (c.ports[r.serviceName] !== r.port) not(`its port, ${r.port}, isn't the one devhq allocated it in this workspace, and a preview reaches only that one.`);
    else if (reserved.has(r.port)) not(`its port, ${r.port}, is devhq's own.`);
    else if (taken.has(label)) not(`another service already has ${label}.`);
    else {
      taken.add(label);
      const host = `${label}.${setup.domain}`;
      served.push({ label, host, url: previewOrigin(setup, host), port: r.port, workspace: r.workspace, service: r.serviceName, ticket });
    }
  }
  return { served: served.sort((a, b) => a.host.localeCompare(b.host)), unserved };
}

/**
 * The candidate workspaces now: live, on this machine, in an active project
 * (Caddy serves no archived project's), with a ticket; only `ticket`'s when
 * given.
 */
export function previewCandidates(o: { ticket?: number } = {}): PreviewCandidate[] {
  const active = new Set(Object.keys(listProjects()));
  const slugs = new Map<number, string | null>();
  const slugOf = (id: number): string | null => {
    if (!slugs.has(id)) slugs.set(id, getTicketById(id)?.slug ?? null);
    return slugs.get(id)!;
  };
  return listWorkspaces().flatMap((w) => {
    if (w.ticket_id === null || w.machine !== null || !active.has(w.project)) return [];
    if (o.ticket !== undefined && w.ticket_id !== o.ticket) return [];
    const ticket = slugOf(w.ticket_id);
    return ticket === null ? [] : [{ uid: w.uid, ticket, created_at: w.created_at, index: w.index, ports: w.ports ?? {} }];
  });
}

// ── The env, pointed at the previews ────────────────────────────────────────

/**
 * A URL to this machine's loopback on a port, as a service's env names
 * another: `http://localhost:30001`, a WebSocket's `ws://127.0.0.1:30001`,
 * `HTTP://[::1]:30001`. Schemes and names have no case.
 */
const LOOPBACK_ORIGIN = /\b(https?|wss?):\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})(?!\d)/gi;

/**
 * `value` with each loopback URL whose port has a preview made that
 * preview's, its path kept: a WebSocket's over the preview's own scheme
 * (ws:// to an http preview, wss:// to an https one). Pure.
 */
export const toPreviewUrls = (value: string, byPort: ReadonlyMap<number, string>): string =>
  value.replace(LOOPBACK_ORIGIN, (url, scheme: string, port: string) => {
    const preview = byPort.get(Number(port));
    if (preview === undefined) return url;
    return /^wss?$/i.test(scheme) ? preview.replace(/^http/, "ws") : preview;
  });

/**
 * A service's resolved env with the values of `keys` (its `browser_env`:
 * URLs as a browser sees them) pointed at the previews in `byPort`, so a
 * frontend on another LAN device calls its API through the API's own preview.
 * Only the listed keys are rewritten: server-to-server proxy targets stay on
 * loopback. Handles comma-separated origin lists as well. Pure.
 */
export function previewEnv(env: Record<string, string>, keys: readonly string[] | undefined, byPort: ReadonlyMap<number, string>): Record<string, string> {
  if (!keys || keys.length === 0 || byPort.size === 0) return env;
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, keys.includes(k) ? toPreviewUrls(v, byPort) : v]));
}
