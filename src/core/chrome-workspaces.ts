/**
 * The live workspaces as the Chrome extension matches a tab's URL to them
 * (chrome-protocol.ts matchWorkspaceForUrl): each with the ports and Caddy
 * hostnames of its addressable services, its ticket, and the live Herdr
 * session working in it. So a tab on a workspace's app knows, with nothing
 * picked by hand, which ticket its pins are tasks of and which agent they go
 * to (docs/VISION.md, Browser Tab + Side Panel Auto-Binding). Pure.
 *
 * With preview domains configured, a live session in a folder devhq doesn't
 * manage is one too: another tool may serve that folder at a preview
 * subdomain named after it, so the entry carries the names such a host may
 * start with (workspaceHostPrefixes), and nothing devhq would run or change.
 */
import { basename } from "path";
import type { ChromeWorkspaceEntry } from "./chrome-protocol";
import type { TicketFact, WorkspaceFact } from "./facts";
import type { ServiceState } from "./fleet-read";
import { holdOf, workspaceAt, workspaceTicket, type Session } from "./sessions";

export interface ChromeWorkspaceInputs {
  workspaces: readonly WorkspaceFact[];
  tickets: readonly TicketFact[];
  sessions: readonly Session[];
  /** The services home's workspaces declare (fleet-read.ts serviceStates). */
  services: readonly Pick<ServiceState, "workspace" | "url" | "port" | "addressable">[];
  /** Each workspace's Caddy slug, by uid. */
  slugs: ReadonlyMap<string, string | null>;
  /** config.yaml's preview_domains, normalized; none (the default) adds no session's folder. */
  previewDomains?: readonly string[];
}

const hostnamesOf = (url: string | null): string[] => {
  if (url === null) return [];
  try {
    return [new URL(url).hostname.toLowerCase()];
  } catch {
    return [];
  }
};

const unique = <T>(xs: readonly T[]): T[] => [...new Set(xs)];

/** The live Herdr agent sessions a tab may send to: never an orchestrator (a project's, on its main checkout), never one devhq can't type into. */
const liveAgentSessions = (sessions: readonly Session[]): Session[] => sessions.filter((s) => holdOf(s) === "herdr" && s.role !== "orchestrator");

/**
 * The live Herdr agent session a workspace's tab sends to: one whose run is
 * in it, else one whose folder it holds, else one on its ticket.
 */
function workspaceSession(i: ChromeWorkspaceInputs, ws: WorkspaceFact, ticket: TicketFact | null): Session | null {
  const live = liveAgentSessions(i.sessions);
  return (
    live.find((s) => s.run?.workspace_uid === ws.uid) ??
    live.find((s) => workspaceAt(i, s.folder, s.machine)?.uid === ws.uid) ??
    (ticket ? live.find((s) => s.ticket?.id === ticket.id) : undefined) ??
    null
  );
}

/** Folders that name where workspaces live, not which one: never a host prefix. */
const LOCATION_SEGMENTS = new Set(["home", "users", "root", "tmp", "var", "srv", "opt", "mnt", "data", "projects", "workspaces", "worktrees", "src", "repos", "~"]);
const CONTAINER_SUFFIX = /-(?:workspaces|worktrees|repos|projects)$/;

/** Words too generic to name one workspace (the last four are what terminals get called): never a host prefix on their own. */
const GENERIC_WORDS = new Set([
  "src", "app", "web", "api", "dev", "tmp", "fix", "feat", "main", "home", "work", "test", "docs", "repo", "code", "dist", "node", "user", "users",
  "shell", "terminal", "agent", "session",
]);

/** The shortest prefix kept: `v2` or `ab` would name half the hosts on a domain. */
const MIN_PREFIX_LENGTH = 3;

/** A name as a DNS label: lowercase, every run of other characters one dash, none at either end; "" for nothing left. */
const dnsSlug = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/, "");

/**
 * The host prefixes one folder or terminal name gives: its whole slug, then
 * the issue key it starts with (`acme1444`, `proj-42` and `proj42`), else its
 * first word when that is specific enough (`alpha` of `alpha-research`; a
 * first word beside an issue key would name every issue in that tracker).
 */
function prefixesOfName(name: string): string[] {
  const slug = dnsSlug(name);
  if (slug === "" || GENERIC_WORDS.has(slug)) return [];
  const glued = /^([a-z]+[0-9]+)(?:-|$)/.exec(slug);
  const dashed = /^([a-z]+)-([0-9]+)(?:-|$)/.exec(slug);
  const issue = glued ? [glued[1]!] : dashed ? [`${dashed[1]}-${dashed[2]}`, `${dashed[1]}${dashed[2]}`] : [];
  const first = slug.split("-")[0]!;
  const word = issue.length === 0 && slug.includes("-") && !/^\d+$/.test(first) && !GENERIC_WORDS.has(first) ? [first] : [];
  return [slug, ...issue, ...word].filter((p) => p.length >= MIN_PREFIX_LENGTH);
}

/**
 * The lowercase names a preview host's first label may start with when it
 * serves `folder` (chrome-protocol.ts matchWorkspaceForUrl): from its last
 * three segments that say which workspace it is, deepest first, then
 * `terminalName`'s. Segments that only say where workspaces live (`home` and
 * the user's folder in it, `workspaces`, `repos`, ...) and hidden folders give
 * none. The first is its primary slug.
 */
export function workspaceHostPrefixes(folder: string, terminalName?: string | null): string[] {
  const segments = folder.split(/[\\/]+/).filter((s) => s !== "");
  const named = segments.filter((s, at) => {
    const lower = s.toLowerCase();
    const afterHome = at > 0 && ["home", "users"].includes(segments[at - 1]!.toLowerCase());
    return !LOCATION_SEGMENTS.has(lower) && !CONTAINER_SUFFIX.test(lower) && !afterHome && !s.startsWith(".");
  });
  const names = [...named.slice(-3).reverse(), ...(terminalName?.trim() ? [terminalName] : [])];
  return unique(names.flatMap(prefixesOfName));
}

/** Sailing or waiting on him (state-words.ts) outranks anchored: the session a tab on their shared folder is most likely for. */
const isActive = (s: Session): boolean => ["working", "blocked", "error"].includes(s.terminal?.status ?? "");

/**
 * One read-only entry per folder (on its machine) a live Herdr session works
 * in that no devhq workspace holds, for a tab on a preview domain to bind to;
 * two sessions in one folder give the active one. Only folders that give a
 * host prefix.
 */
function externalSessionEntries(i: ChromeWorkspaceInputs): ChromeWorkspaceEntry[] {
  const unmanaged = liveAgentSessions(i.sessions).filter((s) => !s.run?.workspace_uid && workspaceAt(i, s.folder, s.machine) === null);
  const byFolder = new Map<string, Session>();
  for (const s of unmanaged) {
    const at = `${s.machine ?? ""}\u0000${s.folder}`;
    const held = byFolder.get(at);
    if (!held || (isActive(s) && !isActive(held))) byFolder.set(at, s);
  }
  return [...byFolder.values()].flatMap((s): ChromeWorkspaceEntry[] => {
    const prefixes = workspaceHostPrefixes(s.folder, s.terminal?.name);
    if (prefixes.length === 0) return [];
    return [
      {
        uid: `ext:${s.key}`,
        slug: prefixes[0]!,
        project: s.project ?? "",
        branch: basename(s.folder),
        dir: s.folder,
        ticketSlug: s.ticket?.slug ?? null,
        ticketTitle: s.ticket?.title ?? null,
        sessionId: s.key,
        ports: [],
        hosts: [],
        hostPrefixes: prefixes,
      },
    ];
  });
}

/**
 * Every live workspace a page can be on: one with an addressable service
 * devhq knows a port or Caddy hostname of, then, with preview domains
 * configured, each live session's folder devhq doesn't manage.
 */
export function chromeWorkspaceEntries(i: ChromeWorkspaceInputs): ChromeWorkspaceEntry[] {
  const managed = i.workspaces.flatMap((ws): ChromeWorkspaceEntry[] => {
    const served = i.services.filter((s) => s.workspace === ws.uid && s.addressable);
    const ports = unique(served.flatMap((s) => (s.port === null ? [] : [s.port])));
    const hosts = unique(served.flatMap((s) => hostnamesOf(s.url)));
    if (ports.length === 0 && hosts.length === 0) return [];
    const ticket = workspaceTicket(ws, i.tickets);
    return [
      {
        uid: ws.uid,
        slug: i.slugs.get(ws.uid) ?? "",
        project: ws.project,
        branch: ws.branch,
        dir: ws.dir,
        ticketSlug: ticket?.slug ?? null,
        ticketTitle: ticket?.title ?? null,
        sessionId: workspaceSession(i, ws, ticket)?.key ?? null,
        ports,
        hosts,
      },
    ];
  });
  return (i.previewDomains?.length ?? 0) > 0 ? [...managed, ...externalSessionEntries(i)] : managed;
}
