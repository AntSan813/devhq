/**
 * The Side Panel's per-tab agent switch, shown under the header only when it
 * matters (`agentAccessStripView`): on a non-local site (off by default:
 * "Allow agent on this site") and on a localhost tab whose agent the user
 * stopped. Turning it on for a site asks Chrome for that one origin's host
 * permission inside the click, never `<all_urls>`.
 */
import { httpOriginOf } from "../../src/core/chrome-actions";
import { agentAccessStripView, originPermissionPattern, type AgentAccessState } from "./agent-access";

/**
 * Render the strip into `el`, rebuilding only when what it shows changes so
 * frequent state pushes never nudge the layout. `onChange(allowed)` runs
 * after Chrome's permission prompt when one was needed.
 */
export function renderAgentAccessStrip(
  el: HTMLElement,
  access: AgentAccessState | null,
  tab: { tabId: number; url: string } | null,
  onChange: (tabId: number, url: string, allowed: boolean) => void,
): void {
  const view = agentAccessStripView(access, tab?.url ?? null);
  const sig = view && tab ? `${tab.tabId}|${view.host}|${view.tone}` : "hidden";
  if (el.dataset.sig === sig) return;
  el.dataset.sig = sig;
  el.replaceChildren();
  if (!view || !tab) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.dataset.tone = view.tone;

  const text = document.createElement("span");
  text.className = "agent-access-text";
  const host = document.createElement("strong");
  host.textContent = view.host;
  const status = document.createElement("span");
  status.className = "agent-access-status";
  status.textContent = view.status;
  text.append(host, status);

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "agent-switch";
  toggle.setAttribute("role", "switch");
  toggle.setAttribute("aria-checked", String(view.on));
  toggle.title = view.on
    ? "Turn the agent off for this site in this tab"
    : "Let devhq agents read and click on this site, in this tab only, until you close it, leave the site, or press Stop";
  toggle.innerHTML = '<span class="agent-switch-track" aria-hidden="true"><span class="agent-switch-thumb"></span></span>';
  const label = document.createElement("span");
  label.textContent = view.tone === "stopped" ? "Allow again" : "Allow agent on this site";
  toggle.append(label);

  const { tabId, url } = tab;
  toggle.addEventListener("click", () => {
    const allowed = !view.on;
    const origin = httpOriginOf(url);
    if (!allowed || view.tone === "stopped" || !origin || !chrome.permissions?.request) {
      onChange(tabId, url, allowed);
      return;
    }
    toggle.disabled = true;
    // Chrome only shows its prompt from inside the click, so ask before anything else is awaited.
    void chrome.permissions
      .request({ origins: [originPermissionPattern(origin)] })
      .then((granted) => {
        if (granted) onChange(tabId, url, true);
      })
      .catch(() => {})
      .finally(() => {
        toggle.disabled = false;
      });
  });
  el.append(text, toggle);
}
