/**
 * What a person sees while an agent drives their tab: a soft cobalt glow
 * around the page's edge, the agent's own pointer gliding to each target with
 * a ripple on every click, and a pill naming the agent with a Stop button.
 * Lives in its own closed Shadow DOM host (`#__devhq-agent-root`), apart from
 * the annotation canvas, inside the isolated world the CDP driver runs it in
 * (`agent-page.ts`), so it works on any page the agent may use and the page's
 * scripts can't reach it. Only the pill takes pointer events; everything else
 * lets the page through. It fades by itself `AGENT_IDLE_FADE_MS` after the
 * agent's last move, so it never outlives a debugger that went away.
 *
 * The kill switches are a real click on Stop and a real Escape. CDP's key
 * events are as trusted as the person's, so the driver brackets the agent's
 * own Escape with `agentKey`, and only then is Escape not a kill switch. The
 * agent never clicks Stop: its snapshots leave the overlay out, and its
 * clicks are aimed off the pill (`blockedArea`).
 */
import type { ElementRect } from "../../src/core/chrome-protocol";
import { DEVHQ_UI_MARKER } from "./dom-extract";

export const AGENT_HOST_ID = "__devhq-agent-root";

/** How long the glow and Stop pill linger after the agent's last move, covering its think time between steps. */
export const AGENT_IDLE_FADE_MS = 10_000;

export interface Point {
  x: number;
  y: number;
}

export interface AgentOverlay {
  /** Show the glow and the Stop pill for `label`, fading in if hidden. */
  activate(label: string): void;
  /** Glide the agent's pointer to `point`; resolves when it arrives. */
  glideTo(point: Point): Promise<void>;
  ripple(point: Point): void;
  /** The agent is pressing Escape itself (true), or has finished (false). */
  agentKey(on: boolean): void;
  /** Where the Stop pill takes clicks while it shows (a margin around it included); null when hidden. */
  blockedArea(): ElementRect | null;
  /** Fade everything out; the next `activate` brings it back. */
  deactivate(): void;
  /** Take the overlay off the page for good, its key listener with it. */
  remove(): void;
  readonly active: boolean;
  /** The element it lives in: the person's, never the page's, so a snapshot leaves it out. */
  readonly host: HTMLElement;
}

/** Whether a keydown is the person's kill switch: a real Escape that isn't the agent's own. */
export function isKillKey(event: Pick<KeyboardEvent, "key" | "isTrusted">, agentPressing: boolean): boolean {
  return event.isTrusted && event.key === "Escape" && !agentPressing;
}

/** Room kept around the pill: it slides 12px into place as it appears. */
const PILL_MARGIN_PX = 16;

/** How long the pointer takes to cross `distance` pixels: quick for hops, unhurried across the page. */
export function glideDurationMs(distance: number): number {
  return Math.round(Math.min(560, Math.max(200, 150 + distance * 0.45)));
}

const CURSOR_SVG = `<svg class="cursor-arrow" width="24" height="28" viewBox="0 0 24 28" aria-hidden="true">
  <path d="M3 2.5 L3 22 L8.4 17.2 L12 25.2 L15.6 23.6 L12.1 15.8 L19.6 15.8 Z"
    fill="#1d4ed8" stroke="#f8fbff" stroke-width="1.7" stroke-linejoin="round"/>
</svg>`;

const STYLE = `
  :host { all: initial; }
  * { box-sizing: border-box; }
  .root {
    position: fixed; inset: 0; pointer-events: none;
    font-family: "Libre Franklin", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  .vignette {
    position: fixed; inset: 0; pointer-events: none;
    opacity: 0; transition: opacity 320ms ease;
  }
  .glow {
    position: absolute; inset: 0;
    box-shadow:
      inset 0 0 0 2px rgba(56, 189, 248, 0.9),
      inset 0 0 16px 3px rgba(37, 99, 235, 0.6),
      inset 0 0 56px 12px rgba(34, 211, 238, 0.28),
      inset 0 0 120px 24px rgba(37, 99, 235, 0.11);
  }
  .root[data-active="true"] .vignette { opacity: 1; }
  .root[data-active="true"] .glow { animation: breathe 2.8s ease-in-out infinite; }
  @keyframes breathe { 0%, 100% { opacity: 0.72; } 50% { opacity: 1; } }

  .cursor {
    position: fixed; left: 0; top: 0; pointer-events: none;
    transform: translate3d(var(--x, 50vw), var(--y, 60vh), 0);
    transition-property: transform, opacity;
    transition-timing-function: cubic-bezier(0.22, 0.61, 0.36, 1), ease;
    transition-duration: var(--glide, 320ms), 220ms;
    opacity: 0; will-change: transform;
  }
  .root[data-active="true"] .cursor[data-shown="true"] { opacity: 1; }
  .cursor-arrow {
    position: absolute; left: -3px; top: -2.5px; display: block;
    filter: drop-shadow(0 0 6px rgba(34, 211, 238, 0.75)) drop-shadow(0 2px 3px rgba(2, 6, 23, 0.45));
  }
  .cursor-chip {
    position: absolute; left: 17px; top: 22px;
    padding: 3px 8px 3px 7px; border-radius: 999px;
    background: #1d4ed8; color: #f8fbff;
    border: 1px solid rgba(186, 230, 253, 0.9);
    box-shadow: 0 2px 10px rgba(29, 78, 216, 0.45);
    font-size: 11px; font-weight: 700; line-height: 1.25; letter-spacing: 0.01em;
    white-space: nowrap; max-width: 260px; overflow: hidden; text-overflow: ellipsis;
  }
  /* Near the right or bottom edge the chip swaps sides so it is never clipped. */
  .cursor[data-flip-x="true"] .cursor-chip { left: auto; right: 8px; }
  .cursor[data-flip-y="true"] .cursor-chip { top: auto; bottom: 6px; }

  .ripple {
    position: fixed; width: 46px; height: 46px; margin: -23px 0 0 -23px;
    border-radius: 50%; pointer-events: none;
    border: 2.5px solid rgba(37, 99, 235, 0.95);
    box-shadow: 0 0 14px rgba(34, 211, 238, 0.85), inset 0 0 10px rgba(34, 211, 238, 0.55);
    animation: ripple 560ms cubic-bezier(0.2, 0.7, 0.3, 1) forwards;
  }
  .ripple-dot {
    position: fixed; width: 10px; height: 10px; margin: -5px 0 0 -5px; border-radius: 50%;
    background: #22d3ee; pointer-events: none; box-shadow: 0 0 10px #22d3ee;
    animation: dot 420ms ease-out forwards;
  }
  @keyframes ripple { from { transform: scale(0.25); opacity: 1; } to { transform: scale(1.7); opacity: 0; } }
  @keyframes dot { from { transform: scale(1); opacity: 1; } to { transform: scale(0.4); opacity: 0; } }

  .pill {
    position: fixed; left: 50%; bottom: 20px;
    transform: translate(-50%, 12px); opacity: 0;
    transition: transform 260ms cubic-bezier(0.22, 0.61, 0.36, 1), opacity 220ms ease;
    display: flex; align-items: center; gap: 10px;
    max-width: calc(100vw - 32px);
    padding: 6px 6px 6px 14px; border-radius: 999px;
    background: #0b1220; color: #e6f4ff;
    border: 1px solid rgba(56, 189, 248, 0.55);
    box-shadow: 0 8px 28px rgba(2, 6, 23, 0.45), 0 0 0 4px rgba(37, 99, 235, 0.16);
    font-size: 12.5px; line-height: 1.3; pointer-events: none;
  }
  .root[data-active="true"] .pill { transform: translate(-50%, 0); opacity: 1; pointer-events: auto; }
  .pill-dot {
    flex: none; width: 8px; height: 8px; border-radius: 50%;
    background: #22d3ee; box-shadow: 0 0 0 3px rgba(34, 211, 238, 0.22), 0 0 10px #22d3ee;
    animation: blink 1.6s ease-in-out infinite;
  }
  @keyframes blink { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }
  .pill-text { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pill-brand {
    flex: none; padding: 2px 7px; border-radius: 999px;
    background: rgba(56, 189, 248, 0.16); color: #7dd3fc;
    font-size: 10.5px; font-weight: 800; letter-spacing: 0.04em;
  }
  .pill-text strong { font-weight: 700; color: #ffffff; }
  .stop {
    flex: none; display: inline-flex; align-items: center; gap: 7px;
    padding: 6px 8px 6px 12px; border-radius: 999px; border: 0;
    background: #f8fbff; color: #0b1220; cursor: pointer;
    font: inherit; font-size: 12px; font-weight: 800; letter-spacing: 0.01em;
  }
  .stop:hover { background: #ffffff; box-shadow: 0 0 0 2px rgba(248, 113, 113, 0.55); }
  .stop:focus-visible { outline: 2px solid #38bdf8; outline-offset: 2px; }
  .stop-square { width: 9px; height: 9px; border-radius: 2px; background: #dc2626; }
  .stop kbd {
    font: 700 10.5px/1 ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
    padding: 3px 5px; border-radius: 5px; background: #e2e8f0; color: #334155;
  }

  @media (prefers-reduced-motion: reduce) {
    .root[data-active="true"] .glow, .pill-dot { animation: none; }
    .cursor { transition-duration: 0ms, 120ms; }
    .ripple { animation: fade 420ms ease forwards; transform: scale(1); }
    .ripple-dot { display: none; }
    .pill { transition: opacity 120ms ease; transform: translate(-50%, 0); }
  }
  @keyframes fade { from { opacity: 1; } to { opacity: 0; } }
`;

function prefersReducedMotion(win: Window): boolean {
  return typeof win.matchMedia === "function" && win.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Mount the overlay in `doc`. `onStop` runs on a real click of Stop, or a real
 * Escape while the overlay shows (the agent's own Escape excepted); synthetic
 * ones from the page's own script are ignored.
 */
export function createAgentOverlay(doc: Document, win: Window, onStop: () => void): AgentOverlay {
  const host = doc.createElement("div");
  host.id = AGENT_HOST_ID;
  host.style.cssText =
    "position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;margin:0!important;padding:0!important;border:0!important;transform:none!important;";
  const shadow = host.attachShadow({ mode: "closed" });
  shadow.innerHTML = `<style ${DEVHQ_UI_MARKER}>${STYLE}</style>
    <div class="root" data-active="false">
      <div class="vignette"><div class="glow"></div></div>
      <div class="ripples"></div>
      <div class="cursor" data-shown="false">${CURSOR_SVG}<span class="cursor-chip"></span></div>
      <div class="pill" role="status" aria-live="polite">
        <span class="pill-dot"></span>
        <span class="pill-brand">devhq</span>
        <span class="pill-text"><strong class="pill-label"></strong> controlling this tab</span>
        <button type="button" class="stop" title="Stop the agent and revoke its control of this tab"><span class="stop-square"></span>Stop <kbd>Esc</kbd></button>
      </div>
    </div>`;
  const root = shadow.querySelector(".root") as HTMLDivElement;
  const cursor = shadow.querySelector(".cursor") as HTMLDivElement;
  const chip = shadow.querySelector(".cursor-chip") as HTMLSpanElement;
  const pill = shadow.querySelector(".pill") as HTMLDivElement;
  const pillLabel = shadow.querySelector(".pill-label") as HTMLElement;
  const ripples = shadow.querySelector(".ripples") as HTMLDivElement;
  const stopBtn = shadow.querySelector(".stop") as HTMLButtonElement;

  let active = false;
  let position: Point | null = null;
  let agentPressing = 0;
  let idleTimer: number | null = null;

  stopBtn.addEventListener("click", (e) => {
    if (!e.isTrusted) return;
    e.preventDefault();
    e.stopPropagation();
    onStop();
  });
  // Capture, on the window: heard before the page's handlers and the annotation canvas's own Esc. Off the page
  // (taken down from outside after the debugger went), the overlay is no kill switch and leaves Escape to the page.
  const onKey = (e: KeyboardEvent) => {
    if (!active || !host.isConnected || !isKillKey(e, agentPressing > 0)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    onStop();
  };
  win.addEventListener("keydown", onKey, true);

  /** Into the page, again whenever a page that rebuilt its body dropped it. */
  const attach = () => {
    const parent = doc.body ?? doc.documentElement;
    if (parent && !host.isConnected) parent.appendChild(host);
  };
  const place = (p: Point, durationMs: number) => {
    const chipWidth = chip.offsetWidth || 180;
    cursor.dataset.flipX = String(p.x + 17 + chipWidth + 8 > win.innerWidth);
    cursor.dataset.flipY = String(p.y + 22 + 26 > win.innerHeight);
    cursor.style.setProperty("--glide", `${durationMs}ms`);
    cursor.style.setProperty("--x", `${p.x}px`);
    cursor.style.setProperty("--y", `${p.y}px`);
  };
  const fade = () => {
    if (idleTimer) win.clearTimeout(idleTimer);
    idleTimer = null;
    active = false;
    root.dataset.active = "false";
    cursor.dataset.shown = "false";
    position = null;
  };
  /** The agent moved: the overlay stays up until it has been still for `AGENT_IDLE_FADE_MS`. */
  const keepAlive = () => {
    if (idleTimer) win.clearTimeout(idleTimer);
    idleTimer = active ? win.setTimeout(fade, AGENT_IDLE_FADE_MS) : null;
  };

  return {
    get active() {
      return active;
    },
    host,
    activate(label) {
      attach();
      chip.textContent = label;
      pillLabel.textContent = label;
      active = true;
      root.dataset.active = "true";
      keepAlive();
    },
    async glideTo(point) {
      attach();
      keepAlive();
      if (!position) {
        // Enter from just above the pill, so the first move reads as the agent arriving.
        position = { x: Math.round(win.innerWidth / 2), y: Math.max(0, win.innerHeight - 90) };
        place(position, 0);
        cursor.dataset.shown = "true";
        // Commit the start position before transitioning away from it.
        void cursor.getBoundingClientRect();
      }
      const duration = prefersReducedMotion(win) ? 0 : glideDurationMs(Math.hypot(point.x - position.x, point.y - position.y));
      position = point;
      place(point, duration);
      if (duration > 0) await new Promise((resolve) => win.setTimeout(resolve, duration + 16));
    },
    ripple(point) {
      attach();
      keepAlive();
      for (const cls of ["ripple", "ripple-dot"]) {
        const el = doc.createElement("span");
        el.className = cls;
        el.style.left = `${point.x}px`;
        el.style.top = `${point.y}px`;
        ripples.appendChild(el);
        win.setTimeout(() => el.remove(), 700);
      }
    },
    agentKey(on) {
      agentPressing = Math.max(0, agentPressing + (on ? 1 : -1));
      keepAlive();
    },
    blockedArea() {
      if (!active || !host.isConnected) return null;
      const r = pill.getBoundingClientRect();
      return { x: r.left - PILL_MARGIN_PX, y: r.top - PILL_MARGIN_PX, width: r.width + 2 * PILL_MARGIN_PX, height: r.height + 2 * PILL_MARGIN_PX };
    },
    deactivate: fade,
    remove() {
      fade();
      agentPressing = 0;
      win.removeEventListener("keydown", onKey, true);
      host.remove();
    },
  };
}
