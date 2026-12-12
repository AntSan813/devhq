/**
 * Which tabs devhq's agent tools may read or drive, as the extension decides
 * it. Localhost and private-LAN tabs are open by default; any other http(s)
 * page is closed until the user turns on "Allow agent on this site" for that
 * tab in the Side Panel. A user's Stop (or turning access off) closes a tab
 * again. Every such choice is keyed by `(tabId, origin)`: closing the tab or
 * navigating it to another origin forgets it. Pure and immutable so the
 * background worker's wiring stays thin and every rule is unit-tested.
 */
import { isLocalOrLanUrl } from "../../src/core/chrome-protocol";
import { httpOriginOf, isAgentHardBlockedUrl } from "../../src/core/chrome-actions";

/** A user's choice for one tab that departs from its default: open a non-local origin, or close a local one. */
export interface AgentTabOverride {
  origin: string;
  allowed: boolean;
}

export type AgentAccessPolicy = Readonly<Record<number, AgentTabOverride>>;

/**
 * - `local`: localhost/LAN, open (the default)
 * - `granted`: non-local, opened by the user for this tab and origin
 * - `stopped`: localhost/LAN, closed by the user's Stop
 * - `off`: non-local, closed (the default)
 * - `unavailable`: never open (`chrome://`, `file://`, the Web Store, ...)
 */
export type AgentAccessState = "local" | "granted" | "stopped" | "off" | "unavailable";

export function agentAccessState(policy: AgentAccessPolicy, tabId: number, url: string): AgentAccessState {
  if (isAgentHardBlockedUrl(url)) return "unavailable";
  const entry = policy[tabId];
  const override = entry && entry.origin === httpOriginOf(url) ? entry : null;
  if (isLocalOrLanUrl(url)) return override && !override.allowed ? "stopped" : "local";
  return override?.allowed ? "granted" : "off";
}

export function isAgentOpen(state: AgentAccessState): boolean {
  return state === "local" || state === "granted";
}

/** Why an agent can't use a tab, worded for the agent that asked. */
export function agentAccessDeniedMessage(state: AgentAccessState): string {
  switch (state) {
    case "stopped":
      return "User stopped agent control on this tab. Ask them to allow the agent again from the devhq Side Panel.";
    case "off":
      return 'This site is not open to agents. Ask the user to turn on "Allow agent on this site" for this tab in the devhq Side Panel.';
    case "unavailable":
      return "Agents never read or drive browser-internal pages, local files, or the Chrome Web Store.";
    default:
      return "Agent access is open on this tab.";
  }
}

/** Open or close a tab to agents for the origin it shows now. Unchanged for pages that are never open. */
export function setAgentAccess(policy: AgentAccessPolicy, tabId: number, url: string, allowed: boolean): AgentAccessPolicy {
  const origin = httpOriginOf(url);
  if (!origin || isAgentHardBlockedUrl(url)) return policy;
  const { [tabId]: _dropped, ...rest } = policy;
  // Store only departures from the default, so a reverted choice leaves nothing behind.
  const isDefault = allowed === isLocalOrLanUrl(url);
  return isDefault ? rest : { ...rest, [tabId]: { origin, allowed } };
}

/** Forget a closed tab's choice. Same object back when there was none. */
export function forgetAgentTab(policy: AgentAccessPolicy, tabId: number): AgentAccessPolicy {
  if (!(tabId in policy)) return policy;
  const { [tabId]: _dropped, ...rest } = policy;
  return rest;
}

/** Forget a tab's choice once the tab shows another origin. Same object back when nothing changed. */
export function followAgentNavigation(policy: AgentAccessPolicy, tabId: number, url: string): AgentAccessPolicy {
  const entry = policy[tabId];
  return !entry || entry.origin === httpOriginOf(url) ? policy : forgetAgentTab(policy, tabId);
}

/** Forget choices for tabs that are no longer open. Same object back when nothing changed. */
export function pruneAgentPolicy(policy: AgentAccessPolicy, openTabIds: ReadonlySet<number>): AgentAccessPolicy {
  const ids = Object.keys(policy).map(Number);
  if (ids.every((id) => openTabIds.has(id))) return policy;
  return Object.fromEntries(ids.filter((id) => openTabIds.has(id)).map((id) => [id, policy[id]]));
}

/** Read a stored policy defensively: drop anything that isn't a well-formed `(tabId, origin)` choice. */
export function normalizeAgentPolicy(raw: unknown): AgentAccessPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<number, AgentTabOverride> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const tabId = Number(key);
    if (!Number.isInteger(tabId) || tabId < 0 || !value || typeof value !== "object") continue;
    const { origin, allowed } = value as { origin?: unknown; allowed?: unknown };
    if (typeof origin !== "string" || typeof allowed !== "boolean" || httpOriginOf(origin) !== origin) continue;
    out[tabId] = { origin, allowed };
  }
  return out;
}

/** The single-origin host permission pattern to ask Chrome for (`https://example.com/*`), never `<all_urls>`. */
export function originPermissionPattern(origin: string): string {
  return `${origin}/*`;
}

export interface AgentAccessStripView {
  on: boolean;
  tone: "off" | "on" | "stopped";
  host: string;
  status: string;
}

/** What the strip says for the active tab, or null when it stays hidden (localhost default, browser pages, no tab). */
export function agentAccessStripView(access: AgentAccessState | null, url: string | null): AgentAccessStripView | null {
  if (!url || (access !== "off" && access !== "granted" && access !== "stopped")) return null;
  let host: string;
  try {
    host = new URL(url).host;
  } catch {
    return null;
  }
  if (access === "granted") return { on: true, tone: "on", host, status: "agent on in this tab" };
  if (access === "stopped") return { on: false, tone: "stopped", host, status: "you stopped the agent" };
  return { on: false, tone: "off", host, status: "agent off" };
}
