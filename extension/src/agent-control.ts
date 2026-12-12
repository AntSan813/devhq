/**
 * Agent control of tabs, as the background worker runs it: one CDP session
 * (`cdp-driver.ts`) per tab an agent reads or drives.
 *
 * The rules it keeps:
 *
 * - **Access before attaching.** `chrome.debugger` input is as trusted as the
 *   person's own, so attaching is acting: `attach` is called only right after
 *   `assertAllowed` has settled, on the tab's live URL, that agents may use
 *   it now (`agent-access.ts`).
 * - **One pair of hands.** A tab's work runs one item at a time, in arrival
 *   order, behind the attach itself, so nothing reaches a half-started tab.
 * - **Let go.** Control ends when the person stops the agent (Stop or Esc on
 *   the page, or the Side Panel), the tab closes, Chrome detaches it (its own
 *   "Cancel" on the debugging bar counts as Stop), the tab leaves for an
 *   origin agents may not use, or it sits idle for `IDLE_DETACH_MS`. Ending
 *   is immediate: the action in flight is aborted, everything queued is
 *   refused, and whatever a read was about to return is withheld. Then the
 *   overlay comes off (for at most `OVERLAY_REMOVAL_TIMEOUT_MS`) and the
 *   debugger detaches.
 *
 * Every Chrome call comes through `AgentControlDeps`, so the whole flow runs
 * in a test against fakes.
 */
import type { BrowserAction } from "../../src/core/chrome-actions";
import type { DiagnosticsBuffer, PageDiagnostics } from "../../src/core/chrome-diagnostics";
import { AgentActionError, CdpDriver, userStopped, type ActionOutcome, type CdpTransport, type DiagnosticsFloors, type PageSnapshot } from "./cdp-driver";

/** How long an untouched tab stays attached: Chrome shows its debugging bar for as long as it is. */
export const IDLE_DETACH_MS = 5 * 60_000;
/** A screenshot the page never paints (a hidden tab) gives up after this. */
export const SCREENSHOT_TIMEOUT_MS = 5_000;
/** Taking the overlay off waits no longer than this before detaching: a wedged page must never hold up a Stop. */
export const OVERLAY_REMOVAL_TIMEOUT_MS = 1_000;

export interface AgentControlDeps {
  /** Throws the agent's refusal unless agents may use the tab at its live URL right now. */
  assertAllowed(tabId: number): Promise<void>;
  attach(tabId: number): Promise<CdpTransport>;
  detach(tabId: number): Promise<void>;
  /** The isolated world's bundled script (`agent-world.js`). */
  worldSource(): Promise<string>;
  /** The person stopped the agent from the page itself (Stop, Esc, or Chrome's "Cancel"). */
  userStopped(tabId: number): void;
  /** Take devhq's overlay off a page Chrome already detached from, without the debugger. Best effort. */
  clearOverlay(tabId: number): Promise<void>;
  now?: () => number;
}

export interface AgentControl {
  snapshot(tabId: number, includeDom: boolean): Promise<PageSnapshot>;
  screenshot(tabId: number): Promise<string>;
  diagnostics(tabId: number, clear: DiagnosticsBuffer | null): Promise<PageDiagnostics>;
  act(tabId: number, action: BrowserAction, label: string): Promise<ActionOutcome>;
  /** End control of a tab (with `reason`, the person's Stop by default): see the rules above. */
  release(tabId: number, reason?: AgentActionError): Promise<void>;
  /** The person let the agent back on a tab: nothing from while it was off may reach it. */
  reopened(tabId: number): void;
  tabClosed(tabId: number): void;
  /** `chrome.debugger.onDetach`. */
  detached(tabId: number, reason: string): void;
  /** `chrome.debugger.onEvent`. */
  cdpEvent(tabId: number, method: string, params: unknown): void;
  /** Whether the tab has a session, attached or attaching. */
  isAttached(tabId: number): boolean;
}

interface Session {
  tabId: number;
  /** The debugger is attached and is devhq's to detach. */
  attached: boolean;
  driver: CdpDriver | null;
  /** Work runs behind this, the attach first. */
  queue: Promise<unknown>;
  inflight: AbortController | null;
  /** Why control ended, which everything still queued is refused with; null while it lasts. */
  ended: AgentActionError | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** The one teardown, once attached: overlay off, then detach. */
  letGo: Promise<void> | null;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const tabClosed = () => new AgentActionError("TAB_NOT_FOUND", "The tab closed before the action finished.");

function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export function createAgentControl(deps: AgentControlDeps): AgentControl {
  const now = deps.now ?? Date.now;
  const sessions = new Map<number, Session>();
  /** A tab's last session still detaching: the next attach waits for it, or Chrome would refuse a second debugger. */
  const leaving = new Map<number, Promise<void>>();
  const floors = new Map<number, DiagnosticsFloors>();

  /** End a session now: abort what's in flight, refuse what's queued. False when it had already ended. */
  const end = (s: Session, reason: AgentActionError): boolean => {
    if (s.ended) return false;
    s.ended = reason;
    if (sessions.get(s.tabId) === s) sessions.delete(s.tabId);
    s.inflight?.abort(reason);
    if (s.idleTimer) clearTimeout(s.idleTimer);
    s.idleTimer = null;
    return true;
  };

  /** Overlay off (bounded), then detach: once, and only once attached; an attach still landing lets go itself. */
  const letGo = (s: Session): Promise<void> => {
    if (!s.attached) return Promise.resolve();
    if (!s.letGo) {
      const done = (async () => {
        if (s.driver) await withTimeout(s.driver.stop(), OVERLAY_REMOVAL_TIMEOUT_MS, "overlay removal timed out").catch(() => {});
        await deps.detach(s.tabId).catch(() => {});
      })();
      s.letGo = done;
      leaving.set(s.tabId, done);
      void done.finally(() => {
        if (leaving.get(s.tabId) === done) leaving.delete(s.tabId);
      });
    }
    return s.letGo;
  };

  const stoppedByPerson = (s: Session) => {
    if (!end(s, userStopped())) return;
    deps.userStopped(s.tabId);
    void letGo(s);
  };

  const boot = async (s: Session): Promise<void> => {
    try {
      // Loaded before attaching, so a bundle that won't load never leaves a debugger attached.
      const source = await deps.worldSource();
      await leaving.get(s.tabId);
      if (s.ended) throw s.ended;
      // The check sits right before the attach, on the tab's live URL: nothing reaches `attach` without it.
      await deps.assertAllowed(s.tabId);
      if (s.ended) throw s.ended;
      const transport = await deps.attach(s.tabId).catch((err: unknown) => {
        throw new AgentActionError("ATTACH_FAILED", `Chrome wouldn't let devhq drive this tab (${errorText(err)}). Another debugger may be attached to it.`);
      });
      s.attached = true;
      if (s.ended) throw s.ended;
      s.driver = new CdpDriver(transport, { worldSource: source, onStop: () => stoppedByPerson(s), now });
      await s.driver.start();
      if (s.ended) throw s.ended;
    } catch (err) {
      end(s, err instanceof AgentActionError ? err : new AgentActionError("ATTACH_FAILED", `The tab wouldn't take control: ${errorText(err)}.`));
      await letGo(s);
      throw s.ended;
    }
  };

  const sessionFor = (tabId: number): Session => {
    const live = sessions.get(tabId);
    if (live) return live;
    const s: Session = { tabId, attached: false, driver: null, queue: Promise.resolve(), inflight: null, ended: null, idleTimer: null, letGo: null };
    sessions.set(tabId, s);
    s.queue = boot(s);
    return s;
  };

  const touch = (s: Session) => {
    if (s.idleTimer) clearTimeout(s.idleTimer);
    s.idleTimer = setTimeout(
      () => void release(s.tabId, new AgentActionError("ACTION_FAILED", "devhq let go of the tab after five idle minutes.")),
      IDLE_DETACH_MS,
    );
  };

  /** Run `work` on the tab's driver after whatever is ahead of it; refused, or withheld, once control has ended. */
  const serial = <T>(tabId: number, work: (s: Session, driver: CdpDriver) => Promise<T>): Promise<T> => {
    const s = sessionFor(tabId);
    const next = s.queue.then(async () => {
      if (s.ended || !s.driver) throw s.ended ?? userStopped();
      touch(s);
      const result = await work(s, s.driver);
      if (s.ended) throw s.ended;
      return result;
    });
    s.queue = next.catch(() => undefined);
    return next;
  };

  const release = async (tabId: number, reason: AgentActionError = userStopped()): Promise<void> => {
    const s = sessions.get(tabId);
    if (!s || !end(s, reason)) return;
    await letGo(s);
  };

  const floorsOf = (tabId: number): DiagnosticsFloors => floors.get(tabId) ?? { console: 0, network: 0 };

  return {
    snapshot: (tabId, includeDom) => serial(tabId, (_, driver) => driver.snapshot(tabId, includeDom)),
    screenshot: (tabId) =>
      serial(tabId, (_, driver) => withTimeout(driver.screenshot(), SCREENSHOT_TIMEOUT_MS, "Chrome didn't paint the tab in time for a screenshot.")),
    diagnostics: (tabId, clear) =>
      serial(tabId, async (_, driver) => {
        const view = await driver.diagnostics(clear, floorsOf(tabId));
        if (clear) floors.set(tabId, { ...floorsOf(tabId), [clear]: now() });
        return view;
      }),
    act: (tabId, action, label) =>
      serial(tabId, async (s, driver) => {
        const ctrl = new AbortController();
        s.inflight = ctrl;
        try {
          return await driver.act(action, label, ctrl.signal);
        } finally {
          if (s.inflight === ctrl) s.inflight = null;
        }
      }),
    release,
    reopened(tabId) {
      const at = now();
      floors.set(tabId, { console: at, network: at });
    },
    tabClosed(tabId) {
      floors.delete(tabId);
      void release(tabId, tabClosed());
    },
    detached(tabId, reason) {
      const s = sessions.get(tabId);
      if (!s) return;
      // Chrome has let go already: nothing to detach, and the overlay can only come off without the debugger.
      s.attached = false;
      const why =
        reason === "canceled_by_user"
          ? userStopped()
          : reason === "target_closed"
            ? tabClosed()
            : new AgentActionError("ACTION_FAILED", `Chrome detached devhq from the tab (${reason}).`);
      if (!end(s, why)) return;
      if (reason !== "target_closed") void deps.clearOverlay(tabId).catch(() => {});
      if (reason === "canceled_by_user") deps.userStopped(tabId);
    },
    cdpEvent(tabId, method, params) {
      sessions.get(tabId)?.driver?.handleEvent(method, params);
    },
    isAttached: (tabId) => sessions.has(tabId),
  };
}
