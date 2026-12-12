/**
 * Shared types and localhost invariants for devhq's Chrome bridge: spoken
 * between `devhq serve`, `devhq mcp`, and the Manifest V3 Chrome extension
 * (`extension/`). Pure TypeScript with no Node or Bun imports so both sides
 * share one contract.
 */
import type { PageErrorDigest } from "./chrome-diagnostics";
import type { HarnessId } from "./harness-id";
import type { MachineIconKind } from "./machine-icon";
import type { StateWord } from "./state-words";
import type { TicketStatus } from "./tickets";

export const CHROME_PROTOCOL_VERSION = 1;

/** Strictly loopback HTTP(S) URLs (`localhost`, `127.0.0.1`, `[::1]`). */
export function isLocalhostUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
  } catch {
    return false;
  }
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  const parts = host.split(".").map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts as [number, number, number, number];
}

/** True for RFC 1918 private IPv4 (`10/8`, `172.16/12`, `192.168/16`), loopback (`127/8`, `::1`), or IPv6 ULA (`fc00::/7`). Excludes link-local `169.254/16`. */
export function isPrivateLanIp(raw: string): boolean {
  const addr = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/^::ffff:/, "");
  if (addr === "::1") return true;
  const ipv4 = parseIpv4Octets(addr);
  if (ipv4) {
    const [a, b] = ipv4;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  // IPv6 Unique Local Address (fc00::/7 -> fc.. or fd..), valid hex/colon characters only.
  if (/^f[cd][0-9a-f]{2}:[0-9a-f:]+$/i.test(addr) && !addr.includes(":::")) return true;
  return false;
}

/**
 * True for hostnames pointing strictly to loopback or a private home LAN:
 * - `localhost`, `*.localhost` (e.g. `app.feat.dev.localhost`)
 * - loopback or RFC 1918 / IPv6 ULA IP literals (`127.0.0.1`, `192.168.0.10`, `10.x.x.x`, `172.16-31.x.x`, `[::1]`)
 * - `*.local` (mDNS)
 * - `*.sslip.io` ONLY when the embedded IPv4 address is itself RFC 1918 / loopback (devhq phone previews)
 */
export function isLocalOrLanHost(rawHost: string): boolean {
  const h = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (isPrivateLanIp(h)) return true;
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.local$/.test(h)) return true;
  if (h.endsWith(".sslip.io")) {
    const base = h.slice(0, -".sslip.io".length);
    const dashMatch = /(?:^|\.)(\d{1,3})-(\d{1,3})-(\d{1,3})-(\d{1,3})$/.exec(base);
    if (dashMatch) {
      return isPrivateLanIp(`${dashMatch[1]}.${dashMatch[2]}.${dashMatch[3]}.${dashMatch[4]}`);
    }
    const dotMatch = /(?:^|\.)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(base);
    if (dotMatch) {
      return isPrivateLanIp(dotMatch[1]);
    }
  }
  return false;
}

/** An http(s) URL's hostname, lowercase; null for any other URL or none. */
function httpHostnameOf(raw: string): string | null {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Loopback or private-LAN HTTP(S) URLs: the hub's own pages, and where agents may read and drive by default. */
export function isLocalOrLanUrl(raw: string): boolean {
  const host = httpHostnameOf(raw);
  return host !== null && isLocalOrLanHost(host);
}

/** Two or more DNS labels, none starting or ending with a dash, the last not all digits (so never an IP literal). */
function isMultiLabelDnsName(name: string): boolean {
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(name)) return false;
  const labels = name.split(".");
  return labels.every((l) => l.length <= 63 && !l.startsWith("-") && !l.endsWith("-")) && !/^\d+$/.test(labels[labels.length - 1]!);
}

/**
 * config.yaml's `preview_domains` as devhq uses them: each lowercase, without
 * a leading `*.` or `.` or a trailing dot, and kept only when it is a domain
 * of two or more labels (`dev.example.com`; never a bare `com`, a wildcard
 * left inside, a port, a path, or whitespace); first spelling wins. Anything
 * else is dropped, never an error: a typo must not stop devhq reading its config.
 */
export function normalizePreviewDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = raw
    .filter((d): d is string => typeof d === "string")
    .map((d) => d.trim().toLowerCase().replace(/^\*?\./, "").replace(/\.$/, ""))
    .filter(isMultiLabelDnsName);
  return [...new Set(out)];
}

/**
 * The configured preview domain `rawHost` is a subdomain of (the longest, when
 * one holds another), or null. Never the bare domain itself, never a host that
 * merely ends in the same letters (`evil-dev.example.com`). `previewDomains`
 * are normalized (normalizePreviewDomains); `rawHost` may carry a port or a
 * trailing dot, and anything that isn't then a DNS name matches nothing.
 */
export function matchPreviewDomain(rawHost: string, previewDomains: readonly string[]): string | null {
  const host = rawHost.trim().toLowerCase().replace(/:\d{1,5}$/, "").replace(/\.$/, "");
  if (!isMultiLabelDnsName(host)) return null;
  return previewDomains.filter((d) => d !== "" && host.endsWith(`.${d}`)).sort((a, b) => b.length - a.length)[0] ?? null;
}

/** Whether `rawHost` is a subdomain of a configured preview domain (matchPreviewDomain). */
export function isPreviewDomainHost(rawHost: string, previewDomains: readonly string[]): boolean {
  return matchPreviewDomain(rawHost, previewDomains) !== null;
}

/**
 * Hosts a tab may be bound to a session and annotated on: loopback and the
 * private LAN, plus subdomains of the preview domains he configured for
 * workspaces another tool serves. Wider than isLocalOrLanHost on purpose;
 * the hub connection, and where agents read and drive by default, stay on that.
 */
export function isWorkspaceTabHost(rawHost: string, previewDomains?: readonly string[]): boolean {
  return isLocalOrLanHost(rawHost) || isPreviewDomainHost(rawHost, previewDomains ?? []);
}

/** An http(s) URL on a workspace tab host (isWorkspaceTabHost). */
export function isWorkspaceTabUrl(raw: string, previewDomains?: readonly string[]): boolean {
  const host = httpHostnameOf(raw);
  return host !== null && isWorkspaceTabHost(host, previewDomains);
}

/** The Chrome match patterns covering every subdomain of a preview domain, https first. */
export function previewDomainPatterns(domain: string): string[] {
  return [`https://*.${domain}/*`, `http://*.${domain}/*`];
}

/**
 * The normalized `http(s)` URL of any web page, or null: the only pages a text
 * selection may be sent from. Chrome hands the selection to the extension on an
 * explicit right-click, so this is wider than `isLocalOrLanUrl` by design.
 */
export function webPageUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * Normalize a page URL to its stable `origin + pathname` key for anchoring
 * persistent annotation threads across reloads, `#hash` navigation, and
 * volatile query parameters. Drops trailing slashes except for root `/`.
 * Handles invalid URLs gracefully without throwing.
 */
export function normalizePageKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    const pathname = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.origin}${pathname}`;
  } catch {
    const noHash = trimmed.split("#", 1)[0] ?? trimmed;
    const noQuery = noHash.split("?", 1)[0] ?? noHash;
    const stripped = noQuery.replace(/\/+$/, "");
    return stripped || (noQuery.startsWith("/") ? "/" : "");
  }
}

/**
 * A live workspace as the extension matches a tab's URL to it: the ports its
 * addressable services run on (or are allocated), the hostnames Caddy serves
 * them at, its ticket, and the live Herdr session working in it (its key).
 */
export interface ChromeWorkspaceEntry {
  uid: string;
  /** Its Caddy slug; "" when it has none. */
  slug: string;
  project: string;
  branch: string;
  dir: string;
  ticketSlug: string | null;
  ticketTitle: string | null;
  /** The key of the live Herdr agent session in it (or on its ticket): what a tab on it sends to. */
  sessionId: string | null;
  ports: number[];
  /** Lowercase. */
  hosts: string[];
  /**
   * Lowercase names a preview-domain host's first label starts with when it
   * serves this workspace (`proj123` for `proj123-ui.box.dev.example.com`);
   * set only on a live session's folder another tool serves (chrome-workspaces.ts).
   */
  hostPrefixes?: string[];
}

/**
 * The workspace whose host prefix names `label` most specifically: equal to
 * it, or it followed by a dash (`proj123` names `proj123-ui`, never
 * `proj1234`). Null when none does, or when two workspaces tie for the
 * longest: a tab is never bound to a guess between two agents.
 */
function workspaceByHostPrefix(label: string, workspaces: readonly ChromeWorkspaceEntry[]): ChromeWorkspaceEntry | null {
  const scored = workspaces.map((ws) => ({
    ws,
    length: Math.max(-1, ...(ws.hostPrefixes ?? []).filter((p) => p !== "" && (label === p || label.startsWith(`${p}-`))).map((p) => p.length)),
  }));
  const best = Math.max(-1, ...scored.map((s) => s.length));
  const top = scored.filter((s) => s.length === best);
  return best >= 0 && top.length === 1 ? top[0]!.ws : null;
}

/**
 * The live workspace a page belongs to, or null: only an http(s) page on a
 * workspace tab host (isWorkspaceTabHost). First a workspace's exact
 * hostname (a Caddy host, or an explicit preview host); then, on loopback or
 * the LAN, an explicit port one of its services has (a hostname names one
 * workspace's service, a port only says which); on a preview domain, the
 * host's first label by the workspaces' host prefixes, longest first.
 */
export function matchWorkspaceForUrl(url: string, workspaces: readonly ChromeWorkspaceEntry[], previewDomains?: readonly string[]): ChromeWorkspaceEntry | null {
  const hostname = httpHostnameOf(url);
  if (hostname === null) return null;
  const local = isLocalOrLanHost(hostname);
  if (!local && !isPreviewDomainHost(hostname, previewDomains ?? [])) return null;
  const host = local ? hostname : hostname.replace(/\.$/, "");
  const byHost = workspaces.find((ws) => ws.hosts.some((h) => h.toLowerCase() === host));
  if (byHost) return byHost;
  if (!local) return workspaceByHostPrefix(host.split(".")[0]!, workspaces);
  const rawPort = new URL(url).port;
  const port = rawPort ? Number(rawPort) : null;
  return port === null ? null : (workspaces.find((ws) => ws.ports.includes(port)) ?? null);
}

export interface ChromeTab {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  updatedAt: number;
  /** Set only on a non-local tab the user allowed agents on, from the Side Panel: the one origin that grant covers. */
  agentGrantOrigin?: string;
}

export type SessionStateWord = "working" | "idle" | "done" | "blocked" | "error" | "unknown";

export type ChromeTerminalBackendId = "hc" | "herdr" | "tmux";

export interface ChromeTerminalCapabilities {
  status: boolean;
  machines: boolean;
  events: boolean;
  attach: boolean;
  manageHosts: boolean;
  daemonControl: boolean;
}

export interface ChromeDaemonStatus {
  running: boolean;
  version: string | null;
  homeHost: string | null;
  detail?: string | null;
}

export interface ChromeMachineDetail {
  name: string;
  state: "connected" | "connecting" | "needs_login" | "unreachable";
  host?: string | null;
  target?: string | null;
  version?: string | null;
  home?: boolean;
}

export interface ChromeTerminalBackendInfo {
  id: ChromeTerminalBackendId;
  label: string;
  version: string | null;
  capabilities: ChromeTerminalCapabilities;
  daemon: ChromeDaemonStatus | null;
  machines: ChromeMachineDetail[];
}

export interface ChromeProjectSummary {
  name: string;
  path: string;
}

export interface ChromeTicketSummary {
  slug: string;
  title: string;
  status: string;
  project: string;
}

export type ChromeSessionKind = "agent" | "shell";
export type ChromeSessionHarness = HarnessId | "shell";

export interface ChromeSessionSummary {
  /** Canonical devhq session key: "run:<id>" or "<backend>:<address>". */
  key: string;
  /** Target string accepted by Peek / terminal attach (run id, ticket slug, or terminal address). */
  target: string;
  /** Terminal backend hosting this session ("hc" | "herdr" | "tmux"). */
  backend: ChromeTerminalBackendId;
  /** Whether this session is an AI coding agent/orchestrator or a plain shell terminal (defaults to `"agent"`). */
  kind?: ChromeSessionKind;
  /** Whether this session runs on the hub's home machine (`true`) or a remote connected machine (`false`). */
  isHome?: boolean;
  /** Backend-neutral terminal address (e.g. "t7" or "machine/t7"), or null when unavailable. */
  terminalAddress: string | null;
  /** Herdr Core address ("t7" or "machine/t7"), kept alongside `terminalAddress` for backwards compatibility. */
  hcAddress: string | null;
  /** Human-readable session name resolved from ticket, Herdr tab/name/title, or chat transcript. */
  name?: string | null;
  /** Herdr space / tab location from `labels.where` (e.g. `"Projects / devhq v2"`), or null. */
  where?: string | null;
  /** Role from Herdr `devhq.role` label (e.g. `"orchestrator"` or `"host-auth"`), or null. */
  role?: "orchestrator" | "host-auth" | null;
  /** Project from Herdr `devhq.project` label (or run/ticket project), or null. */
  project?: string | null;
  harness: ChromeSessionHarness;
  machine: string;
  folder: string;
  ticketSlug: string | null;
  ticketTitle: string | null;
  status: SessionStateWord;
  blockedKind: "question" | "permission" | "auth" | null;
  message: string | null;
  /** Whether devhq can send prompts and attach a live terminal via Herdr Core. */
  controllable: boolean;
  reachable: boolean;
}

// ── The sea, for the Side Panel's Sea tab ─────────────────────────────────

/** One chat at sea: a Live Now row, or a Harbor row. */
export interface ChromeSeaSession {
  /** Canonical devhq session key: "run:<id>" or "hc:<address>". */
  key: string;
  /** Its terminal's address when it has one ("t3", "workstation/t3"), else the word that names it to a verb. */
  target: string;
  /** What the Deck calls it: its ticket's title, else its own name, else its folder's. */
  name: string;
  project: string | null;
  harness: HarnessId;
  /** The hull's letter: C claude, X codex, P pi, A agy. */
  letter: string;
  machine: string;
  machineIconKind: MachineIconKind;
  /** "workstation (Linux machine over SSH)": the icon's hover text. */
  machineTitle: string;
  isHome: boolean;
  status: StateWord;
  /** Whether attention is asked of him: blocked, or it died. */
  attention: boolean;
  role: "orchestrator" | null;
  ticketSlug: string | null;
  ticketTitle: string | null;
  turns: number | null;
  /** How long it has been in its state, compact ("<1m", "4m", "2h", "3d"); null when no source says. */
  ageLabel: string | null;
  message: string | null;
  outOfReach: boolean;
  /** Whether its project can be changed (session.setProject): a live Herdr chat on no ticket, not an orchestrator. */
  canMapProject: boolean;
}

/** A sailing boat drawn on a project card's route, at the stage its ticket is in (null: on no ticket). */
export interface ChromeSeaBoat {
  key: string;
  name: string;
  status: StateWord;
  stage: "todo" | "ready" | "in_progress" | "in_review" | "done" | "blocked" | null;
  harness: HarnessId;
  letter: string;
}

export interface ChromeSeaTicket {
  slug: string;
  title: string;
  /** blocked, in_progress or in_review: the active ones. */
  status: TicketStatus;
  /** Things waiting on it with no agent on it (a buoy). */
  waiting: number;
}

/** One project card: a project's route. */
export interface ChromeSeaProject {
  /** The route's key: "project:<name>". */
  key: string;
  /** The project it names. */
  slug: string;
  name: string;
  /** Where the Chart shows its tickets. */
  chartHref: string;
  counts: { todo: number; ready: number; inProgress: number; inReview: number; blocked: number; doneToday: number };
  /** Blocked, then in progress, then in review; newest first within each. */
  activeTickets: ChromeSeaTicket[];
  /** Live sessions sailing on it now (sailing or quiet), in urgency order. */
  activeBoats: ChromeSeaBoat[];
  threadCount: number;
  readyThreadCount: number;
}

/** The Deck's sea in one payload: the same tiers the Deck draws, so the Side Panel needs no logic of its own. */
export interface ChromeSeaSnapshot {
  at: number;
  summary: { waiting: number; sailing: number; anchored: number; shippedToday: number };
  liveNow: ChromeSeaSession[];
  projects: ChromeSeaProject[];
  harbor: ChromeSeaSession[];
  /** The projects a chat may be mapped to (session.setProject), sorted. */
  availableProjects: string[];
}

export interface ChromeBinding {
  tabId: number;
  sessionKey: string;
  boundBy: "user" | "agent";
  boundAt: number;
  url: string;
  title: string;
}

export interface ElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ElementTarget {
  selector: string;
  tag: string;
  id: string | null;
  classes: string[];
  role: string | null;
  ariaLabel: string | null;
  text: string;
  outerHtml: string;
  rect: ElementRect;
  computedStyles: Record<string, string>;
  reactComponents?: string[];
}

export interface ViewportInfo {
  width: number;
  height: number;
  dpr: number;
  scrollX?: number;
  scrollY?: number;
}

export interface FeedbackPin {
  id: string;
  index: number;
  kind: "element" | "group" | "region";
  url: string;
  title: string;
  viewport: ViewportInfo;
  note: string;
  elements: ElementTarget[];
  regionRect: ElementRect;
  cropPngBase64?: string | null;
  createdAt: number;
}

export interface FeedbackBatch {
  id: string;
  sessionKey: string;
  tabId: number | null;
  url: string;
  title: string;
  viewport: ViewportInfo;
  message: string;
  pins: FeedbackPin[];
  viewportPngBase64?: string | null;
  ticketSlug?: string | null;
  /** The page's recent console errors and failed requests when the user annotated it; absent when it had none. */
  pageErrors?: PageErrorDigest | null;
}

/** Text the user selected on any web page and sent to a session from Chrome's right-click menu. */
export interface SelectionSend {
  sessionKey: string;
  /** Chrome's `info.selectionText`: untrusted page text, clamped by the hub. */
  text: string;
  pageUrl: string;
  pageTitle: string;
}

export interface DomHeading {
  level: number;
  text: string;
  selector: string;
}

export interface DomInteractiveElement {
  /** Handle for agent actions (`e1`, `e2`, ... in document order), valid until the next snapshot of the tab. */
  ref?: string;
  tag: string;
  role: string | null;
  label: string;
  /** An `<input>`'s type. */
  type?: string;
  /** An editable control's current value; never a password or payment field's, which say `redacted` instead. */
  value?: string;
  redacted?: true;
  scrollable?: true;
  disabled?: true;
  selector: string;
  rect: ElementRect;
}

export interface DomSnapshot {
  tabId: number;
  url: string;
  title: string;
  viewport: ViewportInfo;
  headings: DomHeading[];
  interactive: DomInteractiveElement[];
  textPreview: string;
  screenshotPngBase64?: string | null;
  screenshotError?: string | null;
}

export type AnnotationThreadStatus = "open" | "acknowledged" | "done" | "resolved";
export type AnnotationThreadKind = "element" | "region" | "note";
export type AnnotationThreadAuthor = "user" | "agent";

/** Normalize external or legacy thread status strings (`"answered"` -> `"acknowledged"`). */
export function normalizeThreadStatus(raw: string): AnnotationThreadStatus | null {
  const s = raw.trim().toLowerCase();
  if (s === "open" || s === "acknowledged" || s === "done" || s === "resolved") return s;
  if (s === "answered") return "acknowledged";
  return null;
}

export interface AnnotationThreadAnchor {
  selector: string | null;
  tag: string | null;
  textSnippet: string | null;
  pinKind?: "element" | "group" | "region";
  docX: number;
  docY: number;
  rect: ElementRect;
  viewport: ViewportInfo;
  reactComponents?: string[];
}

/** A screenshot saved with a thread message: the element crop or the annotated viewport. */
export type ThreadAttachmentKind = "crop" | "viewport";

export interface AnnotationThreadAttachment {
  kind: ThreadAttachmentKind;
  /** Relative to `~/.devhq/tmp/chrome-feedback/` (`<capture-dir>/pin-1.png`); served only by its message position, never as a client-supplied path. */
  relPath: string;
}

export interface AnnotationThreadMessage {
  id: string;
  threadId: string;
  author: AnnotationThreadAuthor;
  body: string;
  authorLabel: string | null;
  createdAt: number;
  /** Screenshots captured with this message (crop first, then viewport); absent when none. */
  attachments?: AnnotationThreadAttachment[];
}

/**
 * A thread's id and its messages' ids, as attachment routes match them: a
 * task's (`tsk-`, `tmsg-`), or one imported from chrome-threads.db (`th-`,
 * `msg-`). Each is 6 or 8 hex digits, 4 more when the first draw was taken.
 */
export const THREAD_ID_PATTERN = "(?:tsk|th)-[0-9a-f]{6,10}";
export const THREAD_MESSAGE_ID_PATTERN = "(?:tmsg|msg)-[0-9a-f]{8,12}";

/** Token-authed hub path serving a message's `index`th attachment to the Side Panel. */
export function chromeAttachmentPath(threadId: string, messageId: string, index: number): string {
  return `/chrome/attachments/${encodeURIComponent(threadId)}/${encodeURIComponent(messageId)}/${index}`;
}

export interface AnnotationThread {
  id: string;
  pageUrl: string;
  pageKey: string;
  pageTitle: string;
  kind: AnnotationThreadKind;
  selector: string | null;
  targetText: string | null;
  anchor: AnnotationThreadAnchor;
  sessionId: string | null;
  ticketSlug: string | null;
  status: AnnotationThreadStatus;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
  messages: AnnotationThreadMessage[];
  /**
   * "queued" while what it says waits for its session to stop waiting on a
   * prompt: saved, but not yet sent, and sent only by his explicit Send (#48).
   * Left out once sent (or for a thread that never waited).
   */
  deliveryState?: "sent" | "queued";
}

export type ChromeTaskSource = "human" | "agent";
/** `task` for a plain task; a Chrome annotation keeps its kind. */
export type ChromeTaskKind = "task" | AnnotationThreadKind;
export type ChromeTaskStatus = "todo" | "doing" | "review" | "done";
/** What the Side Panel's task.status may do to a task (core/tasks.ts, as the user). */
export type ChromeTaskAction = "start" | "done" | "resolve" | "reopen" | "unblock";
export const CHROME_TASK_ACTIONS: readonly ChromeTaskAction[] = ["start", "done", "resolve", "reopen", "unblock"];

/**
 * A task in devhq.db as the Side Panel lists it (core/tasks.ts): his pins
 * and tasks (`human`) and a workspace agent's plan (`agent`). A pin is also
 * an AnnotationThread, by the same id; its messages here are the thread's.
 */
export interface ChromeTaskSummary {
  id: string;
  ticketSlug: string | null;
  title: string;
  source: ChromeTaskSource;
  kind: ChromeTaskKind;
  status: ChromeTaskStatus;
  /** Why it is blocked; null when it isn't. */
  blockedReason: string | null;
  /** Its place among its ticket's tasks. */
  position: number;
  sessionId: string | null;
  pageUrl: string | null;
  pageTitle: string;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
  /** Oldest first; `threadId` is the task's id. */
  messages: AnnotationThreadMessage[];
}

/** One answer a blocked agent's prompt offers, as a button (blocked-prompt.ts). */
export interface BlockedPromptOption {
  id: string;
  /** 1-based, as the prompt numbers it; 0 for an answer devhq adds (Cancel). */
  index: number;
  label: string;
  /** Where the prompt's cursor is now. */
  selected: boolean;
  /** What answering it presses, in hc's key names: ["enter"], ["down", "enter"], ["esc"]. */
  keys: string[];
  tone: "primary" | "default" | "danger";
}

/** A blocked agent's prompt, as its screen and hc's status say it: what it asks, and the answers it takes. */
export interface BlockedPromptSnapshot {
  kind: "question" | "permission" | "auth" | null;
  /** hc's status message, verbatim: a response names it, so a prompt that changed since isn't answered blind. */
  message: string | null;
  title: string;
  /** The screen's lines around the prompt, without colour codes: at most 18 lines, 1200 characters. */
  excerpt: string;
  options: BlockedPromptOption[];
  /** Whether a typed answer fits: the prompt has a box to tell it what to change, or asks an open question. */
  allowsFreeText: boolean;
  /** The keys that move to the prompt's own typing box before a typed answer, when it has one (never Enter). */
  freeTextKeys: string[];
}

/** How a response to a blocked prompt went: sent, or why nothing was. */
export type BlockedRespondStatus = "sent" | "not_blocked" | "stale" | "gone" | "error";

/**
 * Typed RPC methods `devhq serve` (on behalf of `devhq mcp` / walkthroughs)
 * can invoke on the connected Chrome extension. Phase 2 walkthrough / UI
 * driving primitives extend this union over the exact same WebSocket.
 */
export type ExtensionRpcMethod = "tabs.list" | "tab.snapshot" | "tab.highlight" | "tab.act" | "tab.diagnostics";

export type BackendActionKind =
  | "daemon"
  | "machine.add"
  | "machine.login"
  | "machine.update"
  | "machine.rename"
  | "machine.remove";

export type ClientMessage =
  | { type: "hello"; token: string; version: number; extensionId?: string }
  | { type: "ping" }
  | { type: "backend.refresh" }
  | { type: "backend.daemon"; requestId: string; action: "start" | "restart" }
  | { type: "backend.machine.add"; requestId: string; target: string; name?: string; interactive?: boolean }
  | { type: "backend.machine.login"; requestId: string; name: string }
  | { type: "backend.machine.update"; requestId: string; name: string }
  | { type: "backend.machine.rename"; requestId: string; name: string; nextName: string }
  | { type: "backend.machine.remove"; requestId: string; name: string }
  | {
      type: "terminal.launch";
      requestId: string;
      machine: string | null;
      mode: "shell" | "agent";
      cwd?: string;
      harness?: HarnessId;
      name?: string;
      tabId?: number;
      url?: string;
      title?: string;
    }
  | { type: "tabs.sync"; tabs: ChromeTab[] }
  | { type: "session.bind"; tabId: number; sessionKey: string; url: string; title: string }
  | { type: "session.unbind"; tabId: number }
  | { type: "session.read"; requestId: string; sessionKey: string; lines?: number }
  /** A blocked session's prompt, read from its screen. */
  | { type: "session.prompt.read"; requestId: string; sessionKey: string }
  /** His answer to a blocked session's prompt: keys pressed, or text typed (after `keys`, when given). Refused when the prompt's message isn't `expectedMessage` any more. */
  | {
      type: "session.prompt.respond";
      requestId: string;
      sessionKey: string;
      action: "keys" | "text";
      keys?: string[];
      text?: string;
      expectedMessage?: string | null;
    }
  /** Send a queued thread's saved prompt now: his explicit click, refused while its session is still blocked. */
  | { type: "thread.deliver"; requestId: string; threadId: string }
  /** Map a chat to a project (its terminal's address as `target`), or take it off one with `project: null`. */
  | { type: "session.setProject"; requestId: string; target: string; project: string | null }
  | { type: "orchestrator.start"; requestId: string; project: string; tabId?: number; url?: string; title?: string }
  | { type: "feedback.send"; requestId: string; batch: FeedbackBatch }
  /** Answered with `feedback.result`, like `feedback.send`. */
  | { type: "selection.send"; requestId: string; selection: SelectionSend }
  | {
      type: "threads.list";
      requestId: string;
      pageUrl?: string;
      ticketSlug?: string;
      status?: AnnotationThreadStatus | "active" | "all";
      includeResolved?: boolean;
      limit?: number;
    }
  | {
      type: "thread.reply";
      requestId: string;
      threadId: string;
      body: string;
      sessionId?: string | null;
      /** Fresh best-effort captures of the thread's page, taken as the user replied. */
      viewportPngBase64?: string | null;
      cropPngBase64?: string | null;
    }
  | { type: "thread.link"; requestId: string; threadId: string; ticketSlug: string | null }
  | { type: "thread.split"; requestId: string; threadId: string; title?: string; project?: string }
  | { type: "thread.resolve"; requestId: string; threadId: string }
  | { type: "thread.reopen"; requestId: string; threadId: string }
  | { type: "thread.delete"; requestId: string; threadId: string }
  /** Tasks in devhq.db, all tickets' unless `ticketSlug` says one; done ones only with `includeDone`. */
  | { type: "tasks.list"; requestId: string; ticketSlug?: string; includeDone?: boolean }
  /** A task he adds under a ticket. Like task.status and task.reply, it writes devhq.db and types into no terminal (#48). */
  | { type: "task.create"; requestId: string; ticketSlug: string; title: string; body?: string }
  | { type: "task.status"; requestId: string; taskId: string; action: ChromeTaskAction }
  | { type: "task.reply"; requestId: string; taskId: string; body: string }
  | { type: "rpc.response"; id: string; ok: true; result: unknown }
  | { type: "rpc.response"; id: string; ok: false; error: { code: string; message: string } };

export type ServerMessage =
  | {
      type: "welcome";
      protocolVersion: number;
      serverVersion: string;
      extensionBuildId?: string | null;
      extensionVersion?: string | null;
      terminalBackend?: ChromeTerminalBackendInfo;
      sessions: ChromeSessionSummary[];
      /** The Deck's sea, when the first read of it answered. */
      sea?: ChromeSeaSnapshot;
      projects?: ChromeProjectSummary[];
      bindings: ChromeBinding[];
      threads: AnnotationThread[];
      tickets?: ChromeTicketSummary[];
      /** Every task, done ones included. */
      tasks: ChromeTaskSummary[];
      /** The live workspaces a tab's URL is matched to (matchWorkspaceForUrl). */
      workspaces: ChromeWorkspaceEntry[];
      /** config.yaml's preview_domains, normalized: tabs on their subdomains are workspace tabs too (isWorkspaceTabUrl). Absent from an older hub: none. */
      previewDomains?: string[];
    }
  | { type: "pong" }
  | { type: "backend.updated"; terminalBackend: ChromeTerminalBackendInfo }
  | {
      type: "backend.action.result";
      requestId: string;
      action: BackendActionKind;
      ok: boolean;
      detail?: string;
      hint?: string;
      needsInteractiveAuth?: boolean;
      authSessionKey?: string | null;
      authSession?: ChromeSessionSummary | null;
      terminalBackend?: ChromeTerminalBackendInfo;
      error?: string;
    }
  | {
      type: "terminal.launch.result";
      requestId: string;
      ok: boolean;
      session?: ChromeSessionSummary | null;
      error?: string;
    }
  | { type: "error"; code: string; message: string }
  | { type: "sessions.updated"; sessions: ChromeSessionSummary[]; projects?: ChromeProjectSummary[] }
  | { type: "bindings.updated"; bindings: ChromeBinding[] }
  | { type: "threads.updated"; threads: AnnotationThread[]; tickets?: ChromeTicketSummary[]; tasks: ChromeTaskSummary[] }
  | { type: "session.read.result"; requestId: string; ok: boolean; text?: string; complete?: boolean; error?: string }
  | { type: "session.prompt.result"; requestId: string; ok: boolean; sessionKey: string; prompt?: BlockedPromptSnapshot; error?: string }
  | { type: "session.prompt.respond.result"; requestId: string; ok: boolean; status: BlockedRespondStatus; message?: string }
  | {
      type: "thread.deliver.result";
      requestId: string;
      ok: boolean;
      status: "sent" | "blocked" | "gone" | "error";
      thread?: AnnotationThread;
      message?: string;
    }
  | { type: "session.setProject.result"; requestId: string; ok: boolean; target?: string; project?: string | null; error?: string }
  | { type: "sea.updated"; sea: ChromeSeaSnapshot; workspaces: ChromeWorkspaceEntry[]; previewDomains?: string[] }
  | {
      type: "orchestrator.start.result";
      requestId: string;
      ok: boolean;
      created?: boolean;
      session?: ChromeSessionSummary | null;
      error?: string;
    }
  | {
      type: "feedback.result";
      requestId: string;
      status: "sent" | "queued" | "blocked" | "gone" | "error";
      briefPath?: string | null;
      threadIds?: string[];
      message?: string;
    }
  | { type: "threads.list.result"; requestId: string; ok: boolean; threads?: AnnotationThread[]; error?: string }
  | {
      type: "thread.reply.result";
      requestId: string;
      status: "sent" | "queued" | "blocked" | "gone" | "error";
      thread?: AnnotationThread | null;
      briefPath?: string | null;
      message?: string;
    }
  | {
      type: "thread.mutation.result";
      requestId: string;
      ok: boolean;
      thread?: AnnotationThread | null;
      ticket?: ChromeTicketSummary | null;
      deletedId?: string;
      error?: string;
    }
  | { type: "tasks.list.result"; requestId: string; ok: boolean; tasks?: ChromeTaskSummary[]; error?: string }
  /** Answers task.create, task.status and task.reply. */
  | { type: "task.mutation.result"; requestId: string; ok: boolean; task?: ChromeTaskSummary; error?: string }
  | { type: "rpc.request"; id: string; method: ExtensionRpcMethod; params: Record<string, unknown> };
