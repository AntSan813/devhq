/**
 * Pure formatting, grouping, search-filtering, and terminal-zoom helpers for
 * the Chrome Side Panel. Kept DOM-free so unit tests verify every rule directly.
 */
import {
  isLocalOrLanHost,
  matchWorkspaceForUrl,
  type BlockedPromptOption,
  type BlockedRespondStatus,
  type ChromeBinding,
  type ChromeProjectSummary,
  type ChromeSessionSummary,
  type ChromeTab,
  type ChromeWorkspaceEntry,
} from "../../src/core/chrome-protocol";

export const TERM_FONT_MIN = 8;
export const TERM_FONT_MAX = 20;
export const TERM_FONT_DEFAULT = 12;
export const ORCHESTRATOR_GROUP_NAME = "Orchestrators";
export const SHELLS_GROUP_NAME = "Shells";
export const REMOTE_GROUP_PREFIX = "Machine · ";

export function isOrchestratorSession(s: Pick<ChromeSessionSummary, "role"> | null | undefined): boolean {
  return s?.role === "orchestrator";
}

export function isHostAuthSession(s: Pick<ChromeSessionSummary, "role"> | null | undefined): boolean {
  return s?.role === "host-auth";
}

export function isPlainShellSession(s: Pick<ChromeSessionSummary, "kind" | "harness"> | null | undefined): boolean {
  return s?.kind === "shell" || s?.harness === "shell";
}

export function isRemoteSession(
  s: Pick<ChromeSessionSummary, "isHome" | "terminalAddress" | "hcAddress"> | null | undefined,
): boolean {
  if (!s) return false;
  if (typeof s.isHome === "boolean") return !s.isHome;
  const addr = sessionAddress(s);
  return Boolean(addr && addr.includes("/"));
}

export function sessionBadgeKind(
  s: Pick<ChromeSessionSummary, "role" | "kind" | "harness"> | null | undefined,
): "orch" | "auth" | "shell" | null {
  if (!s) return null;
  if (isOrchestratorSession(s)) return "orch";
  if (isHostAuthSession(s)) return "auth";
  if (isPlainShellSession(s)) return "shell";
  return null;
}

// ── Blocked Prompt Banner ───────────────────────────────────────────────────

/** Which prompt a session waits on (its key and hc's message), or null when it isn't blocked: a new one is read again. */
export function blockedPromptSig(s: Pick<ChromeSessionSummary, "key" | "status" | "message"> | null | undefined): string | null {
  return s?.status === "blocked" ? `${s.key}\n${s.message ?? ""}` : null;
}

/** The banner's button classes for one of a prompt's answers. */
export function promptOptionClass(tone: BlockedPromptOption["tone"]): string {
  if (tone === "primary") return "btn sm blocked-option";
  if (tone === "danger") return "btn sm danger-ghost blocked-option";
  return "btn ghost sm blocked-option";
}

/** What the panel says once his answer to a prompt comes back; null: the background worker went away first. */
export function promptRespondNotice(
  res: { ok: boolean; status: BlockedRespondStatus; message?: string } | null,
): { tone: "info" | "warn" | "error"; text: string } {
  if (!res) return { tone: "error", text: "Lost the extension's background worker — try again." };
  if (res.ok) return { tone: "info", text: "Answered the prompt." };
  switch (res.status) {
    case "stale":
      return { tone: "warn", text: "The prompt changed before your answer landed — check the new one and answer again." };
    case "not_blocked":
      return { tone: "info", text: res.message ?? "Session is no longer waiting on a prompt." };
    default:
      return { tone: "error", text: res.message ?? `Couldn't answer the prompt (${res.status}).` };
  }
}

export function findProjectOrchestrator(
  sessions: readonly ChromeSessionSummary[],
  project: string | null | undefined,
): ChromeSessionSummary | null {
  const clean = project?.trim();
  if (!clean) return null;
  return sessions.find((s) => isOrchestratorSession(s) && s.project === clean) ?? null;
}

/** Pick the most likely registered project for a browser tab, falling back to the first project. */
export function guessProjectForTab(
  tab: Pick<ChromeTab, "url" | "title"> | null | undefined,
  projects: readonly ChromeProjectSummary[],
): string | null {
  if (projects.length === 0) return null;
  if (tab) {
    const titleLower = (tab.title ?? "").toLowerCase();
    let hostLower = "";
    try {
      hostLower = new URL(tab.url).hostname.toLowerCase();
    } catch {
      hostLower = "";
    }
    const matchesToken = (haystack: string, name: string): boolean => {
      if (!haystack) return false;
      const escaped = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i").test(haystack);
    };
    const byHost = projects.find((p) => matchesToken(hostLower, p.name));
    if (byHost) return byHost.name;
    const byTitle = projects.find((p) => matchesToken(titleLower, p.name));
    if (byTitle) return byTitle.name;
  }
  return projects[0].name;
}

export function clampTermFontSize(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return TERM_FONT_DEFAULT;
  return Math.max(TERM_FONT_MIN, Math.min(TERM_FONT_MAX, Math.round(n)));
}

export function shortFolder(folder: string): string {
  const cleaned = folder.replace(/^\/home\/[^/]+/, "~");
  const parts = cleaned.split("/").filter(Boolean);
  if (cleaned.startsWith("~") && parts.length <= 3) return cleaned;
  return parts.length <= 2 ? cleaned : `…/${parts.slice(-2).join("/")}`;
}

export function sessionSpace(s: ChromeSessionSummary): string {
  if (isOrchestratorSession(s)) return ORCHESTRATOR_GROUP_NAME;
  if (isRemoteSession(s)) return `${REMOTE_GROUP_PREFIX}${s.machine?.trim() || "remote"}`;
  if (isPlainShellSession(s)) return SHELLS_GROUP_NAME;
  const where = s.where?.trim();
  if (where) {
    const slash = where.indexOf(" / ");
    if (slash > 0) return where.slice(0, slash).trim();
  }
  if (s.ticketSlug) return "Tickets";
  return "Sessions";
}

export function sessionTitle(s: ChromeSessionSummary): string {
  const explicit = s.name?.trim();
  if (explicit) return explicit;
  const ticketTitle = s.ticketTitle?.trim();
  if (ticketTitle) return ticketTitle;
  return shortFolder(s.folder);
}

export function sessionAddress(s: Pick<ChromeSessionSummary, "terminalAddress" | "hcAddress">): string | null {
  return s.terminalAddress ?? s.hcAddress ?? null;
}

/** Machine label displayed on every session row in the Session Picker (e.g. `dev-server`, `workstation`). */
export function sessionMachineLabel(s: Pick<ChromeSessionSummary, "machine">): string {
  return s.machine?.trim() || "home";
}

export function sessionSubtitle(s: ChromeSessionSummary): string {
  const parts: string[] = [s.harness];
  const addr = sessionAddress(s);
  if (addr) parts.push(addr);
  if (s.folder) parts.push(shortFolder(s.folder));
  return parts.join(" · ");
}

export function shortSessionLabel(s: ChromeSessionSummary): string {
  const title = sessionTitle(s);
  const addr = sessionAddress(s);
  return addr ? `${title} [${addr}]` : title;
}

export function sessionSearchHaystack(s: ChromeSessionSummary): string {
  return [
    s.name ?? "",
    s.where ?? "",
    s.role ?? "",
    isOrchestratorSession(s) ? "orch orchestrator" : "",
    isPlainShellSession(s) ? "shell terminal" : "",
    isHostAuthSession(s) ? "auth login ssh host" : "",
    isRemoteSession(s) ? `remote machine ${s.machine}` : "",
    s.project ?? "",
    s.ticketSlug ?? "",
    s.ticketTitle ?? "",
    s.harness,
    sessionAddress(s) ?? "",
    s.folder,
    s.machine,
    s.status,
  ]
    .join(" ")
    .toLowerCase();
}

export type SessionGroupKind = "orchestrators" | "local" | "remote" | "shells";

export interface SessionGroup {
  space: string;
  kind: SessionGroupKind;
  machine?: string;
  items: ChromeSessionSummary[];
}

const GROUP_RANK: Readonly<Record<SessionGroupKind, number>> = {
  orchestrators: 0,
  local: 1,
  remote: 2,
  shells: 3,
};

function groupKindForSession(s: ChromeSessionSummary): SessionGroupKind {
  if (isOrchestratorSession(s)) return "orchestrators";
  if (isRemoteSession(s)) return "remote";
  if (isPlainShellSession(s)) return "shells";
  return "local";
}

export function groupAndFilterSessions(sessions: readonly ChromeSessionSummary[], rawQuery: string): SessionGroup[] {
  const tokens = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const filtered = tokens.length === 0
    ? [...sessions]
    : sessions.filter((s) => {
        const hay = sessionSearchHaystack(s);
        return tokens.every((tok) => hay.includes(tok));
      });

  filtered.sort(
    (a, b) =>
      Number(b.controllable) - Number(a.controllable) ||
      Number(isPlainShellSession(a)) - Number(isPlainShellSession(b)) ||
      sessionTitle(a).localeCompare(sessionTitle(b), undefined, { sensitivity: "base" }) ||
      a.key.localeCompare(b.key),
  );

  const groups = new Map<string, SessionGroup>();
  for (const s of filtered) {
    const space = sessionSpace(s);
    const existing = groups.get(space);
    if (existing) {
      existing.items.push(s);
    } else {
      const kind = groupKindForSession(s);
      groups.set(space, {
        space,
        kind,
        ...(kind === "remote" ? { machine: s.machine } : {}),
        items: [s],
      });
    }
  }

  return Array.from(groups.values()).sort(
    (a, b) =>
      GROUP_RANK[a.kind] - GROUP_RANK[b.kind] ||
      a.space.localeCompare(b.space, undefined, { sensitivity: "base" }),
  );
}

export const DEFAULT_EXT_DIR_POSIX = "~/devhq-extension";
export const DEFAULT_EXT_DIR_WINDOWS = "C:\\devhq-extension";

export interface ExtensionUpdateCommands {
  zipUrl: string;
  macLinux: string;
  windows: string;
}

export interface ExtensionUpdateCommandOptions {
  macLinuxDir?: string;
  windowsDir?: string;
}

function cleanDir(raw: string | undefined, fallback: string, isWindows: boolean): string {
  const trimmed = (raw ?? "").trim().replace(/[\\/]+$/, "");
  if (!trimmed) return fallback;
  // Never allow a root path (`/` or `C:` or `~`) to reach `rm -rf` / `Remove-Item`.
  if (trimmed === "~" || trimmed === "/" || /^[a-zA-Z]:$/.test(trimmed)) return fallback;
  if (isWindows && !trimmed.includes("\\") && trimmed.includes("/")) {
    return trimmed.replace(/\//g, "\\");
  }
  return trimmed;
}

function formatPosixDir(dir: string): { target: string; glob: string } {
  if (dir === DEFAULT_EXT_DIR_POSIX) {
    return { target: "~/devhq-extension", glob: "~/devhq-extension/*" };
  }
  if (dir.startsWith("~/")) {
    const rest = dir.slice(2).replace(/'/g, "'\\''");
    return { target: `"$HOME"/'${rest}'`, glob: `"$HOME"/'${rest}'/*` };
  }
  const escaped = dir.replace(/'/g, "'\\''");
  return { target: `'${escaped}'`, glob: `'${escaped}'/*` };
}

function formatPowerShellDir(dir: string): { target: string; glob: string } {
  // Expand only when the user explicitly wrote a PowerShell variable (`$HOME`, `$env:...`).
  if (dir.startsWith("$")) {
    const escaped = dir.replace(/"/g, '`"');
    return { target: `"${escaped}"`, glob: `"${escaped}\\*"` };
  }
  const escaped = dir.replace(/'/g, "''");
  return { target: `'${escaped}'`, glob: `'${escaped}\\*'` };
}

/** One-line in-place update commands for macOS/Linux and Windows PowerShell (preserves Host, token, and extension ID). */
export function extensionUpdateCommands(
  host: string,
  port: number,
  opts: ExtensionUpdateCommandOptions = {},
): ExtensionUpdateCommands {
  const cleanHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const zipUrl = `http://${cleanHost}:${port}/chrome/extension.zip`;
  const posixDir = formatPosixDir(cleanDir(opts.macLinuxDir, DEFAULT_EXT_DIR_POSIX, false));
  const winDir = formatPowerShellDir(cleanDir(opts.windowsDir, DEFAULT_EXT_DIR_WINDOWS, true));
  return {
    zipUrl,
    macLinux: `curl -fsSL ${zipUrl} -o /tmp/devhq-ext.zip && mkdir -p ${posixDir.target} && rm -rf ${posixDir.glob} && unzip -oq /tmp/devhq-ext.zip -d ${posixDir.target}`,
    windows: `curl.exe -fsSL ${zipUrl} -o "$env:TEMP\\devhq-ext.zip"; New-Item -ItemType Directory -Force ${winDir.target} | Out-Null; Remove-Item ${winDir.glob} -Recurse -Force -ErrorAction SilentlyContinue; Expand-Archive -LiteralPath "$env:TEMP\\devhq-ext.zip" -DestinationPath ${winDir.target} -Force`,
  };
}

function withV(version: string): string {
  const clean = version.trim();
  if (!clean || clean === "dev") return "dev";
  return clean.startsWith("v") ? clean : `v${clean}`;
}

/** Human-readable installed version + short build hash for Settings. */
export function formatInstalledVersion(version: string, buildId: string): string {
  const ver = withV(version);
  const shortBuild = buildId.trim().slice(0, 7);
  if (!shortBuild || shortBuild === "dev") return ver;
  return `${ver} · build ${shortBuild}`;
}

/** Compact before -> after range for the Update drawer header. */
export function formatUpdateRange(
  clientVersion: string,
  clientBuildId: string,
  serverVersion: string | null,
  serverBuildId: string | null,
): string {
  const fromBuild = clientBuildId.trim().slice(0, 7);
  const toBuild = serverBuildId?.trim().slice(0, 7) ?? "";
  if (serverVersion && serverVersion.trim() && serverVersion.trim() !== clientVersion.trim()) {
    return toBuild ? `${withV(clientVersion)} → ${withV(serverVersion)} (${toBuild})` : `${withV(clientVersion)} → ${withV(serverVersion)}`;
  }
  if (toBuild) {
    return `${withV(clientVersion)} (${fromBuild || "dev"} → ${toBuild})`;
  }
  return "";
}

/**
 * Resolve which live session belongs to a browser tab:
 * - When `opts.tab` is present (any tab, local or non-local):
 *   1. `tabSessions[tab.tabId]` if still live,
 *   2. If `tabAllowed`: user binding on `tab.tabId` (`boundBy === "user"`) if still live,
 *      then the live agent of the workspace `tab.url` is on (`workspaces`, matchWorkspaceForUrl),
 *      then `preferredSessions[origin]` for `tab.url`'s origin if still live, then `null`,
 *   3. If `!tabAllowed`: `null` (every tab is cleanly independent and never silently leaks
 *      another tab's terminal; user can bind any session right to this tab).
 * - Only when `opts.tab === null` (no active tab detected): preserve `currentSessionKey` if live.
 */
export function resolveTabSessionKey(opts: {
  tab: Pick<ChromeTab, "tabId" | "url"> | null;
  tabAllowed: boolean;
  tabSessions?: Readonly<Record<number, string>>;
  bindings: readonly Pick<ChromeBinding, "tabId" | "sessionKey" | "boundBy">[];
  /** The live workspaces: a tab on one's app belongs to its agent, with nothing picked by hand. */
  workspaces?: readonly ChromeWorkspaceEntry[];
  /** The hub's preview domains: a tab on one's subdomain matches a workspace by its host prefixes. */
  previewDomains?: readonly string[];
  preferredSessions: Readonly<Record<string, string>>;
  sessions: readonly Pick<ChromeSessionSummary, "key">[];
  currentSessionKey: string | null;
}): string | null {
  const isLive = (key: string | null | undefined): string | null =>
    key && opts.sessions.some((s) => s.key === key) ? key : null;

  if (!opts.tab) {
    return isLive(opts.currentSessionKey);
  }

  const fromTabSession = isLive(opts.tabSessions?.[opts.tab.tabId]);
  if (fromTabSession) return fromTabSession;

  if (!opts.tabAllowed) {
    return null;
  }

  const userBinding = opts.bindings.find(
    (b) => b.tabId === opts.tab!.tabId && b.boundBy === "user",
  );
  const fromBinding = isLive(userBinding?.sessionKey);
  if (fromBinding) return fromBinding;

  const fromWorkspace = isLive(matchWorkspaceForUrl(opts.tab.url, opts.workspaces ?? [], opts.previewDomains)?.sessionId);
  if (fromWorkspace) return fromWorkspace;

  try {
    const origin = new URL(opts.tab.url).origin;
    const fromOrigin = isLive(opts.preferredSessions[origin]);
    if (fromOrigin) return fromOrigin;
  } catch {
    // Ignore malformed URL.
  }

  return null;
}

/**
 * Where an annotation on a tab is filed, for the composer's pill (docs/VISION.md,
 * Annotation Routing Rule): a task of the ticket of the workspace the tab is on
 * (one on no ticket says its branch), or, on any other tab, the orchestrator's.
 */
export function tabRouteLabel(workspace: Pick<ChromeWorkspaceEntry, "ticketSlug" | "branch"> | null): string {
  if (!workspace) return "Main tab · Orchestrator";
  return workspace.ticketSlug ? `Workspace · ${workspace.ticketSlug} · adds Task` : `Workspace · ${workspace.branch}`;
}

/** Concise `host` (with port) for empty-state copy, e.g. `127.0.0.1:8169` or `github.com`, or `"this tab"` for chrome:// / blank pages. */
export function formatTabHost(rawUrl: string | null | undefined): string {
  if (!rawUrl) return "this tab";
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "this tab";
    return u.host || "this tab";
  } catch {
    return rawUrl;
  }
}

// ── Saved Hub profiles (stored locally in chrome.storage.local) ─────────────

export interface SavedHubProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  token: string;
  updatedAt: number;
}

function cleanHubHost(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^\[|\]$/g, "");
  if (!trimmed || !isLocalOrLanHost(trimmed)) return null;
  return trimmed;
}

function cleanHubPort(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

/** Sanitize and deduplicate stored hub profiles read from chrome.storage.local. */
export function normalizeSavedHubs(raw: unknown): SavedHubProfile[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SavedHubProfile[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Partial<SavedHubProfile>;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : null;
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : null;
    const host = cleanHubHost(rec.host);
    const port = cleanHubPort(rec.port);
    const token = typeof rec.token === "string" ? rec.token.trim() : "";
    if (!id || !name || !host || port === null || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name,
      host,
      port,
      token,
      updatedAt: typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
    });
  }
  return out;
}

/** Create or update a saved hub profile (matching by id, host+port, or case-insensitive name). */
export function upsertSavedHub(
  hubs: readonly SavedHubProfile[],
  input: { id?: string; name: string; host: string; port: number; token: string },
  now = Date.now(),
): SavedHubProfile[] {
  const host = cleanHubHost(input.host);
  const port = cleanHubPort(input.port);
  const name = input.name.trim() || (host ? `${host}:${port ?? 8558}` : "");
  if (!host || port === null || !name) return [...hubs];

  const token = input.token.trim();
  const nameLower = name.toLowerCase();
  const hostLower = host.toLowerCase();
  const existing = hubs.find(
    (h) =>
      (input.id && h.id === input.id) ||
      (h.host.toLowerCase() === hostLower && h.port === port) ||
      h.name.toLowerCase() === nameLower,
  );
  const id = existing?.id ?? input.id?.trim() ?? `hub-${hostLower.replace(/[^a-z0-9]+/g, "-")}-${port}-${now.toString(36)}`;
  const nextProfile: SavedHubProfile = { id, name, host, port, token, updatedAt: now };
  const rest = hubs.filter((h) => h.id !== id);
  return [nextProfile, ...rest];
}

export function removeSavedHub(hubs: readonly SavedHubProfile[], id: string): SavedHubProfile[] {
  return hubs.filter((h) => h.id !== id);
}

/** Find the saved hub profile matching the active connection settings (preferring exact token match). */
export function findMatchingSavedHub(
  hubs: readonly SavedHubProfile[],
  active: { host: string; port: number; token?: string },
): SavedHubProfile | null {
  const hostLower = active.host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const matches = hubs.filter((h) => h.host.toLowerCase() === hostLower && h.port === active.port);
  if (matches.length === 0) return null;
  if (active.token !== undefined) {
    const trimmed = active.token.trim();
    const exact = matches.find((h) => h.token === trimmed);
    if (exact) return exact;
  }
  return matches[0];
}
