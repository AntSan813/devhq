/**
 * Shadow DOM Figma-Comment-style visual annotation overlay injected into
 * localhost, private-LAN and preview-domain tabs. Isolated inside `#__devhq-canvas-root`
 * (closed Shadow DOM) so target page styles never leak in and page scripts
 * cannot access or drive the overlay.
 *
 * Interactions while Annotate mode is active:
 * - Move mouse        → highlights hovered element with bounding box + tag pill
 * - Click element     → opens autofocused inline comment popover (Enter sends
 *                       immediately, Shift+Enter newline, Esc cancels)
 * - Shift + Click     → toggles elements in a multi-element selection group;
 *                       press Enter or click "Annotate group" to comment together
 * - Click & drag box  → selects a freeform region (and elements inside it)
 * - Esc               → closes popover, clears group, or exits annotate mode
 */
import { isAgentHardBlockedUrl } from "../../src/core/chrome-actions";
import { recentPageErrors, type PageErrorDigest } from "../../src/core/chrome-diagnostics";
import {
  isLocalOrLanUrl,
  normalizePageKey,
  type AnnotationThread,
  type ChromeWorkspaceEntry,
  type ElementRect,
  type ElementTarget,
} from "../../src/core/chrome-protocol";
import { renderMarkdownDom } from "../../src/core/markdown";
import { DEVHQ_UI_MARKER, extractElementTarget, rectOfElement, rectsIntersect, resolvePinMarkerPosition, unionRect, visibleRectOf } from "./dom-extract";
import type { AnnotationSendResponse, BgToContentMessage, ContentToBgMessage, PinDraft, SavedAnnotationDraft } from "./messages";
import { installFocusIsolation, isolateOverlayEvents, openOverlayDialog } from "./overlay-focus";
import { readPageDiagnostics } from "./page-diagnostics";
import { createRecentIds, mayRestoreDraft, newDraftId } from "./resilience";
import { tabRouteLabel } from "./session-format";
import {
  clampFloatingCard,
  declusterMarkerPositions,
  formatRelativeTime,
  formatThreadMessageAuthor,
  isQueuedThread,
  orbitSpinnerSize,
  pageThreadIndexMap,
  QUEUED_HINT,
  resolveActivityTagPlacement,
  threadStatusLabel,
  threadTargetLabel,
} from "./thread-format";

declare global {
  interface Window {
    __devhqCanvasLoaded?: boolean;
  }
}

const HOST_ID = "__devhq-canvas-root";
const DRAG_THRESHOLD_PX = 12;
const THREAD_CARD_WIDTH = 360;
const DEFAULT_HUD_HINT = "Click to comment · Shift+Click group · Drag region · Esc exit";

/** Answers one of the annotation overlay's messages; true when it answers later. */
type CanvasHandler = (msg: BgToContentMessage, sendResponse: (response?: unknown) => void) => boolean;

/** The messages the annotation overlay answers. */
const CANVAS_MESSAGE_TYPES: ReadonlySet<BgToContentMessage["type"]> = new Set<BgToContentMessage["type"]>([
  "PICKER_SET",
  "PICKER_CONTEXT",
  "THREADS_SYNC",
  "ANNOTATION_CAPTURE_DONE",
  "THREAD_FOCUS",
  "THREAD_SELECTED",
  "THREAD_HOVER",
  "THREAD_RECT",
  "TAB_HIGHLIGHT",
]);

let canvasHandler: CanvasHandler | null = null;

/**
 * Sent on `document` as this script starts in a page: an annotation overlay
 * left there by an extension build since reloaded hears it and retires
 * (retireOrphanedOverlay). The page's DOM is the one thing an old and a new
 * copy of this script surely share.
 */
const OVERLAY_RETIRE_EVENT = "__devhq-canvas-retire";

/** False once the extension this script came from has been reloaded, updated or removed. */
function extensionContextAlive(): boolean {
  try {
    return Boolean(chrome.runtime?.id);
  } catch {
    return false;
  }
}

// The background injects this script only into the workspace tabs annotations use (localhost, private LAN, the hub's
// preview domains). Agents drive tabs through the debugger (`agent-control.ts`), never through this script.
if (!window.__devhqCanvasLoaded && !isAgentHardBlockedUrl(window.location.href)) {
  window.__devhqCanvasLoaded = true;
  document.dispatchEvent(new CustomEvent(OVERLAY_RETIRE_EVENT));
  installCanvasMessages();
  if (isLocalOrLanUrl(window.location.href)) {
    ensureCanvasOverlay();
    installWorkspaceTabLinks();
  }
}

/**
 * Mount the annotation overlay once, and say what answers its messages. On a
 * localhost or private-LAN page it mounts at load. A preview-domain page
 * can't be told from any other site in here (the hub's preview domains are
 * the background's to know), so it mounts there when the background first
 * sends it an overlay message: the background sends those only to tabs it
 * counts as workspace tabs, so a site merely opened to agents never gets it.
 */
function ensureCanvasOverlay(): CanvasHandler {
  canvasHandler ??= initCanvasOverlay();
  return canvasHandler;
}

function installCanvasMessages(): void {
  chrome.runtime.onMessage.addListener((msg: BgToContentMessage, _sender, sendResponse) =>
    CANVAS_MESSAGE_TYPES.has(msg.type) ? ensureCanvasOverlay()(msg, sendResponse) : false,
  );
}

function postToBg(msg: ContentToBgMessage): void {
  try {
    chrome.runtime.sendMessage(msg);
  } catch {
    // Extension reloaded or unloaded: nothing more can act here.
  }
}

/**
 * A Ticket page's "Open workspace in Chrome" (`a[data-open-workspace-tab]`,
 * web/ticket.ts): his click goes to the background at once, which opens
 * devhq's panel in the click's gesture, then opens or brings forward the
 * workspace's tab bound to its agent. A synthetic click, a modified one, or
 * a link anywhere but loopback or the LAN opens as the plain link it is.
 */
function installWorkspaceTabLinks(): void {
  document.addEventListener(
    "click",
    (e) => {
      if (!e.isTrusted) return;
      if (!isLocalOrLanUrl(window.location.href)) return;
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const link = e.target instanceof Element ? e.target.closest("a[data-open-workspace-tab]") : null;
      if (!(link instanceof HTMLAnchorElement)) return;
      const url = link.dataset.workspaceUrl || link.href;
      // A reloaded extension leaves this script without a runtime: the link must still open.
      if (!url || !isLocalOrLanUrl(url) || !chrome.runtime?.id) return;
      e.preventDefault();
      postToBg({
        type: "OPEN_WORKSPACE_TAB",
        url,
        workspaceSlug: link.dataset.workspaceSlug ?? "",
        ticketSlug: link.dataset.ticketSlug ?? "",
        sessionId: link.dataset.sessionId ?? "",
      });
    },
    true,
  );
}

/** The page's recent console errors and failed requests, for an annotation to carry; never in the way of sending it. */
function recentPageErrorsNow(): PageErrorDigest | null {
  try {
    return recentPageErrors(readPageDiagnostics(window), Date.now());
  } catch {
    return null;
  }
}

function initCanvasOverlay(): CanvasHandler {
  let active = false;
  let hoveredEl: Element | null = null;
  let groupedEls: Element[] = [];

  // Annotate context synced from background
  let targetSessionLabel: string | null = null;
  /** The workspace this tab is on: its pins are tasks of its ticket. Null on any other tab. */
  let routeWorkspace: ChromeWorkspaceEntry | null = null;
  let includeShotPref = true;
  let sendingAnnotation = false;
  let hudFlashTimer: ReturnType<typeof setTimeout> | null = null;

  // Persistent annotation threads state
  let pageThreads: AnnotationThread[] = [];
  let openThreadId: string | null = null;
  let selectedThreadId: string | null = null;
  let hoveredThreadId: string | null = null;
  let panelHoveredThreadId: string | null = null;
  let currentPageKey = normalizePageKey(window.location.href);
  let threadLayoutRaf: number | null = null;
  let threadFocusTimer: ReturnType<typeof setTimeout> | null = null;
  let selectSettleTimer1: ReturnType<typeof setTimeout> | null = null;
  let selectSettleTimer2: ReturnType<typeof setTimeout> | null = null;
  let selectPulseTimer: ReturnType<typeof setTimeout> | null = null;
  const renderedThreadPositions = new Map<string, { x: number; y: number }>();

  // Drag-select state
  let dragStart: { x: number; y: number } | null = null;
  let dragRect: ElementRect | null = null;
  let isDragging = false;
  let suppressNextClick = false;

  // Popover draft target
  let pendingDraft: {
    draftId: string;
    kind: "element" | "group" | "region";
    elements: ElementTarget[];
    regionRect: ElementRect;
  } | null = null;
  /** Drafts this page already sent: a sync that raced the send must not reopen one. */
  const sentDraftIds = createRecentIds();
  let draftSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let agentPillTimer: ReturnType<typeof setTimeout> | null = null;

  /** Every page listener below goes with this: aborting it is how an orphaned overlay retires (retireOrphanedOverlay). */
  const lifetime = new AbortController();
  const { signal } = lifetime;

  // ── Mount isolated closed Shadow DOM (inaccessible to page scripts) ─────
  const host = document.createElement("div");
  host.id = HOST_ID;
  host.style.cssText =
    "position:fixed!important;inset:0!important;z-index:2147483646!important;pointer-events:none!important;margin:0!important;padding:0!important;border:0!important;transform:none!important;";
  const shadow = host.attachShadow({ mode: "closed" });

  const style = document.createElement("style");
  // Where a page can't reach it: an agent's snapshot leaves out whatever sits beside it (agent-page.ts).
  style.setAttribute(DEVHQ_UI_MARKER, "");
  style.textContent = `
    :host {
      all: initial;
      font-family: "Libre Franklin", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; }
    button, textarea, input { font-family: inherit; }
    .layer { position: fixed; inset: 0; pointer-events: none; }
    .hud {
      position: fixed; top: 12px; left: 50%; transform: translateX(-50%);
      display: flex; align-items: center; gap: 10px;
      padding: 6px 12px;
      background: #fdfdf8; color: #0c0c0c;
      border: 1.5px solid #0c0c0c;
      box-shadow: 3px 3px 0 #6f97ab;
      font-size: 12px; line-height: 1.3;
      pointer-events: auto; user-select: none;
      max-width: calc(100vw - 24px);
    }
    .hud[hidden] { display: none; }
    .hud-dot { width: 8px; height: 8px; border-radius: 50%; background: #a3238e; flex: none; }
    .hud[data-sent="true"] .hud-dot { background: #0f766e; }
    .hud[data-warn="true"] .hud-dot { background: #d97706; }
    .hud-title { font-weight: 700; letter-spacing: .06em; text-transform: uppercase; font-size: 11px; flex: none; }
    .hud-hint { color: #56646c; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .hud[data-sent="true"] .hud-hint { color: #115e59; font-weight: 600; }
    .hud[data-warn="true"] .hud-hint { color: #92400e; font-weight: 600; }
    .hud-hover {
      display: none; font: 600 11.5px/1.35 "Courier Prime", ui-monospace, Menlo, monospace;
      color: #0c0c0c; white-space: nowrap; max-width: 420px; overflow: hidden; text-overflow: ellipsis;
    }
    .hud[data-hover="true"]:not([data-sent="true"]):not([data-warn="true"]) .hud-hint { display: none; }
    .hud[data-hover="true"]:not([data-sent="true"]):not([data-warn="true"]) .hud-hover { display: inline; }
    .hud-btn {
      padding: 3px 9px; border: 1.5px solid #0c0c0c; background: #0c0c0c; color: #fdfdf8;
      font-weight: 700; font-size: 10.5px; line-height: 1.4; letter-spacing: .06em; text-transform: uppercase;
      cursor: pointer; flex: none;
    }
    .hud-btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .hud-btn.ghost { background: #fdfdf8; color: #0c0c0c; }
    .hover-box {
      position: fixed; pointer-events: none;
      border: 2px solid #a3238e; background: rgba(163, 35, 142, 0.09);
      transition: top 25ms linear, left 25ms linear, width 25ms linear, height 25ms linear;
    }
    .hover-box[hidden] { display: none; }
    .marquee {
      position: fixed; pointer-events: none;
      border: 2px dashed #a3238e; background: rgba(163, 35, 142, 0.12);
    }
    .marquee[hidden] { display: none; }
    .group-box {
      position: fixed; pointer-events: none;
      border: 2px dashed #a3238e; background: rgba(163, 35, 142, 0.14);
    }
    .popover {
      position: fixed; width: 320px; max-width: calc(100vw - 24px);
      background: #fdfdf8; color: #0c0c0c;
      border: 1.5px solid #0c0c0c;
      box-shadow: 4px 4px 0 #6f97ab;
      padding: 10px;
      pointer-events: auto;
      display: flex; flex-direction: column; gap: 7px;
    }
    .popover[hidden] { display: none; }
    /* The popover's dialog: a click-through full-viewport frame that only exists to reach the top layer (overlay-focus.ts). */
    .pop-dlg {
      position: fixed; inset: 0; width: 100vw; height: 100vh; max-width: none; max-height: none;
      margin: 0; padding: 0; border: 0; background: transparent; color: inherit;
      overflow: visible; pointer-events: none;
    }
    .pop-dlg::backdrop { background: transparent; pointer-events: none; }
    .pop-head {
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
      font: 700 11px/1.3 "Courier Prime", ui-monospace, Menlo, monospace;
      color: #2f4550;
    }
    .pop-tag { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pop-route {
      flex: none; max-width: 60%; margin-left: auto; padding: 1px 6px;
      border: 1px solid #b9c7cd; border-radius: 999px; background: #f3f6f4;
      font: 600 10px/1.4 "Libre Franklin", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: #56646c; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .pop-route[data-kind="workspace"] { border-color: #6f97ab; background: #e3f0f5; color: #1d4558; }
    .pop-close {
      border: 1px solid #6f97ab; background: #fdfdf8; color: #0c0c0c;
      width: 22px; height: 22px; padding: 0; cursor: pointer; font-weight: 700; flex: none;
    }
    .pop-close:hover { background: #cde4ee; }
    .pop-input {
      width: 100%; min-height: 64px; resize: vertical;
      padding: 7px 8px;
      border: 1.5px solid #0c0c0c; background: #f5e8b4; color: #0c0c0c;
      font-weight: 400; font-size: 13px; line-height: 1.4; outline: none;
    }
    .pop-input:focus { border-color: #a3238e; }
    .pop-error {
      padding: 5px 7px;
      border: 1px solid #a3238e;
      background: #f8dceb;
      color: #0c0c0c;
      font-size: 11.5px;
      line-height: 1.35;
    }
    .pop-error[hidden] { display: none; }
    .pop-actions {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      min-width: 0;
    }
    .pop-left {
      display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1;
    }
    .pop-shot {
      display: inline-flex; align-items: center; gap: 4px; flex: none;
      font-size: 11px; font-weight: 600; color: #2f4550; cursor: pointer; user-select: none;
    }
    .pop-shot input { margin: 0; cursor: pointer; }
    .pop-target {
      min-width: 0; flex: 1;
      font: 400 10.5px/1.25 "Courier Prime", ui-monospace, Menlo, monospace;
      color: #56646c;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .pop-target[data-missing="true"] {
      color: #a3238e;
      font-family: "Libre Franklin", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-weight: 600;
    }
    .pop-btns { display: flex; gap: 6px; flex: none; }
    .agent-pill {
      position: fixed; right: 14px; bottom: 14px;
      display: flex; align-items: center; gap: 8px;
      padding: 7px 12px;
      background: #10181c; color: #eaf2f5;
      border: 1.5px solid #0c0c0c;
      box-shadow: 3px 3px 0 #6f97ab;
      font-size: 12px; pointer-events: auto;
    }
    .agent-pill[hidden] { display: none; }
    .agent-pill-dot { width: 8px; height: 8px; border-radius: 50%; background: #8fd19e; }
    .agent-pill button {
      border: 0; background: transparent; color: #eaf2f5; cursor: pointer; font-size: 14px; padding: 0 2px;
    }

    /* ── Persistent Google Docs-style annotation thread badges & comment card ── */
    .thread-hover-box {
      position: fixed; pointer-events: none;
      border: 2px solid #d97706; background: rgba(217, 119, 6, 0.11);
      border-radius: 2px;
      transition: top 40ms linear, left 40ms linear, width 40ms linear, height 40ms linear;
    }
    /* In Progress boxes drop their solid border: the orbiting beam in .thread-box-fx is the frame. */
    .thread-hover-box[data-status="acknowledged"],
    .thread-select-box[data-status="acknowledged"] {
      border: none;
      background: transparent;
      box-shadow: none;
      border-radius: 3px;
    }
    .thread-hover-box[data-status="done"] {
      border-color: #0f766e; background: rgba(15, 118, 110, 0.12);
    }
    .thread-hover-box[hidden] { display: none; }

    .thread-select-box {
      position: fixed; pointer-events: none;
      border: 2.5px solid #d97706;
      background: rgba(217, 119, 6, 0.14);
      border-radius: 3px;
      box-shadow: 0 0 0 4px rgba(217, 119, 6, 0.28), 0 4px 16px rgba(12, 12, 12, 0.16);
      transition: top 45ms linear, left 45ms linear, width 45ms linear, height 45ms linear;
    }
    .thread-select-box[data-status="done"] {
      border-color: #0f766e;
      background: rgba(15, 118, 110, 0.14);
      box-shadow: 0 0 0 4px rgba(15, 118, 110, 0.3), 0 4px 16px rgba(12, 12, 12, 0.16);
    }
    .thread-select-box[data-pulse="true"] {
      animation: devhq-select-pulse 680ms cubic-bezier(0.22, 1, 0.36, 1) 1;
    }
    .thread-select-box[hidden] { display: none; }

    /*
     * In Progress live-activity frame (status="acknowledged" only): a calm aurora wash inside,
     * a 2.5px beam orbiting the perimeter, and a blurred copy of that beam as an outer glow.
     * The beam rotates a square conic-gradient spinner with transform instead of animating a
     * registered @property angle, because @property is ignored inside this closed shadow root.
     * The spinner's side (--orbit-size) exceeds the box diagonal so it covers every corner.
     */
    .thread-box-fx,
    .thread-box-tag {
      display: none;
      pointer-events: none;
      user-select: none;
    }
    .thread-hover-box[data-status="acknowledged"] .thread-box-fx,
    .thread-select-box[data-status="acknowledged"] .thread-box-fx {
      display: block;
      position: absolute;
      inset: 0;
      border-radius: inherit;
    }
    .thread-hover-box[data-status="acknowledged"] .thread-box-fx {
      opacity: 0.8;
    }
    .thread-box-wash {
      position: absolute;
      inset: 2px;
      border-radius: inherit;
      background: linear-gradient(
        115deg,
        rgba(29, 78, 216, 0.025) 0%,
        rgba(56, 189, 248, 0.14) 28%,
        rgba(37, 99, 235, 0.055) 52%,
        rgba(34, 211, 238, 0.13) 76%,
        rgba(29, 78, 216, 0.025) 100%
      );
      background-size: 260% 260%;
      background-position: 0% 50%;
    }
    .thread-box-ring {
      position: absolute;
      inset: 0;
      border-radius: inherit;
      padding: 2.5px;
      overflow: hidden;
      background: #2563eb;
      -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      -webkit-mask-composite: xor;
      mask-composite: exclude;
    }
    /* The blur sits on an unmasked wrapper so it can spill outside the ring instead of being cut by the mask. */
    .thread-box-glow {
      position: absolute;
      inset: 0;
      border-radius: inherit;
      filter: blur(6px);
      opacity: 0.65;
    }
    .thread-box-glow > .thread-box-ring {
      inset: -2px;
      padding: 5px;
    }
    .thread-box-spinner {
      position: absolute;
      left: 50%;
      top: 50%;
      width: var(--orbit-size, 200vmax);
      height: var(--orbit-size, 200vmax);
      transform: translate(-50%, -50%) rotate(0deg);
      background: conic-gradient(
        rgba(29, 78, 216, 0.25) 0deg,
        rgba(37, 99, 235, 0.35) 200deg,
        #2563eb 275deg,
        #38bdf8 325deg,
        #e0f2fe 348deg,
        #38bdf8 356deg,
        rgba(29, 78, 216, 0.25) 360deg
      );
      will-change: transform;
    }
    .thread-hover-box[data-status="acknowledged"] .thread-box-tag,
    .thread-select-box[data-status="acknowledged"] .thread-box-tag {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      position: absolute;
      z-index: 2;
      width: max-content;
      left: -1px;
      right: auto;
      bottom: calc(100% + 5px);
      padding: 3px 7px;
      border-radius: 2px;
      background: #172554;
      color: #eff6ff;
      border: 1.5px solid #0c0c0c;
      box-shadow: 2px 2px 0 rgba(37, 99, 235, 0.48);
      font: 700 9.5px/1.1 "Libre Franklin", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      white-space: nowrap;
    }
    .thread-hover-box[data-status="acknowledged"] .thread-box-tag {
      opacity: 0.92;
      padding: 2px 6px;
      font-size: 9px;
      box-shadow: 1.5px 1.5px 0 rgba(37, 99, 235, 0.35);
    }
    .thread-hover-box[data-status="acknowledged"][data-tag-pos="bottom-left"] > .thread-box-tag,
    .thread-select-box[data-status="acknowledged"][data-tag-pos="bottom-left"] > .thread-box-tag {
      top: calc(100% + 6px);
      bottom: auto;
    }
    .thread-hover-box[data-status="acknowledged"][data-tag-pos="left-side"] > .thread-box-tag,
    .thread-select-box[data-status="acknowledged"][data-tag-pos="left-side"] > .thread-box-tag {
      left: auto;
      right: calc(100% + 6px);
      top: -1px;
      bottom: auto;
    }
    .thread-hover-box[data-status="acknowledged"][data-tag-pos="right-side"] > .thread-box-tag,
    .thread-select-box[data-status="acknowledged"][data-tag-pos="right-side"] > .thread-box-tag {
      left: calc(100% + 6px);
      top: -1px;
      bottom: auto;
    }
    .thread-box-tag-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #38bdf8;
      flex: none;
    }

    @keyframes devhq-select-pulse {
      0% { outline: 4px solid rgba(12, 12, 12, 0.72); outline-offset: 0; }
      55% { outline: 3px solid rgba(12, 12, 12, 0.35); outline-offset: 7px; }
      100% { outline: 2px solid rgba(12, 12, 12, 0); outline-offset: 12px; }
    }
    @keyframes devhq-work-orbit {
      to { transform: translate(-50%, -50%) rotate(360deg); }
    }
    @keyframes devhq-work-aurora {
      0% { background-position: 0% 50%; }
      50% { background-position: 100% 50%; }
      100% { background-position: 0% 50%; }
    }
    @keyframes devhq-work-dot-pulse {
      0% {
        box-shadow:
          0 0 0 0px rgba(125, 211, 252, 0.88),
          0 0 0 3px rgba(56, 189, 248, 0.44);
      }
      100% {
        box-shadow:
          0 0 0 3px rgba(56, 189, 248, 0.44),
          0 0 0 6px rgba(56, 189, 248, 0);
      }
    }
    @keyframes devhq-work-pin-radar {
      0% { transform: scale(1); opacity: 0; }
      14% { transform: scale(1.07); opacity: 0.84; }
      100% { transform: scale(1.52); opacity: 0; }
    }

    .thread-badge {
      position: fixed; pointer-events: auto;
      min-width: 24px; height: 24px; padding: 0 6px;
      /*
       * Figma-style comment pin: the pointed bottom-left tip sits on the target's top-right
       * corner (overlapping the highlight border by 1px so the two read as one stroke) and the
       * pill blooms up and to the right, off the target's content. Scaling from the tip keeps it
       * attached on hover/open/select.
       */
      margin: -23px 0 0 -1px;
      border-radius: 12px 12px 12px 3px;
      transform-origin: bottom left;
      background: #d97706; color: #fdfdf8;
      border: 1.5px solid #0c0c0c;
      box-shadow: 2px 2px 0 rgba(12, 12, 12, 0.28);
      display: inline-flex; align-items: center; justify-content: center; gap: 4px;
      font: 700 11px/1 "Libre Franklin", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      cursor: pointer; user-select: none;
      transition: transform 110ms ease, box-shadow 110ms ease;
    }
    .thread-badge:hover,
    .thread-badge[data-panel-hover="true"] {
      transform: scale(1.08);
      box-shadow: 3px 3px 0 rgba(12, 12, 12, 0.34);
    }
    .thread-badge[data-open="true"] {
      transform: scale(1.1);
      outline: 2px solid #0c0c0c;
      outline-offset: 1px;
    }
    .thread-badge[data-selected="true"] {
      transform: scale(1.16);
      outline: 2.5px solid #0c0c0c;
      outline-offset: 2px;
      box-shadow: 0 0 0 6px rgba(12, 12, 12, 0.22), 3px 3px 0 rgba(12, 12, 12, 0.36);
      z-index: 2;
    }
    .thread-badge[data-status="acknowledged"] {
      background: #2563eb;
      color: #fdfdf8;
    }
    .thread-badge[data-status="done"] {
      background: #0f766e;
      color: #fdfdf8;
    }
    .thread-badge-dot {
      width: 6px; height: 6px; border-radius: 50%;
      background: #fef3c7; flex: none;
    }
    .thread-badge[data-status="acknowledged"] .thread-badge-dot {
      background: #7dd3fc;
    }
    .thread-badge[data-status="done"] .thread-badge-dot {
      background: #5eead4;
      box-shadow: 0 0 0 0 rgba(94, 234, 212, 0.75);
    }
    @keyframes devhq-thread-pulse {
      0% { box-shadow: 0 0 0 0 rgba(94, 234, 212, 0.8); }
      70% { box-shadow: 0 0 0 6px rgba(94, 234, 212, 0); }
      100% { box-shadow: 0 0 0 0 rgba(94, 234, 212, 0); }
    }
    @media (prefers-reduced-motion: no-preference) {
      .thread-box-spinner {
        animation: devhq-work-orbit 2.4s linear infinite;
      }
      .thread-box-wash {
        animation: devhq-work-aurora 3.6s ease-in-out infinite;
      }
      .thread-hover-box[data-status="acknowledged"] .thread-box-tag-dot,
      .thread-select-box[data-status="acknowledged"] .thread-box-tag-dot {
        box-shadow: 0 0 0 0 rgba(56, 189, 248, 0.9);
        animation: devhq-work-dot-pulse 1.2s linear infinite;
      }
      .thread-badge[data-status="acknowledged"] .thread-badge-dot {
        box-shadow: 0 0 0 0 rgba(125, 211, 252, 0.92);
        animation: devhq-work-dot-pulse 1.2s linear infinite;
      }
      .thread-badge[data-status="acknowledged"]::before,
      .thread-badge[data-status="acknowledged"]::after {
        content: "";
        position: absolute;
        inset: -3px;
        border-radius: inherit;
        border: 1.5px solid rgba(56, 189, 248, 0.85);
        pointer-events: none;
        animation: devhq-work-pin-radar 2.4s cubic-bezier(0.22, 0.61, 0.36, 1) infinite;
      }
      .thread-badge[data-status="acknowledged"]::after {
        animation-delay: -1.2s;
      }
      .thread-badge[data-status="done"] .thread-badge-dot {
        animation: devhq-thread-pulse 2.1s infinite;
      }
      .tc-status[data-status="acknowledged"]::before {
        animation: devhq-work-dot-pulse 1.2s linear infinite;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .thread-hover-box,
      .thread-select-box,
      .thread-badge,
      .hover-box,
      .thread-box-wash,
      .thread-box-spinner,
      .thread-box-tag-dot,
      .thread-badge::before,
      .thread-badge::after,
      .thread-badge-dot,
      .tc-status::before {
        transition: none !important;
        animation: none !important;
      }
      /* Without the spinner the ring shows its solid cobalt fill: a static border, glow and wash. */
      .thread-box-spinner,
      .thread-badge[data-status="acknowledged"]::before,
      .thread-badge[data-status="acknowledged"]::after {
        display: none !important;
      }
    }

    .thread-card {
      position: fixed; width: 360px; max-width: calc(100vw - 24px);
      background: #fdfdf8; color: #0c0c0c;
      border: 1.5px solid #0c0c0c;
      box-shadow: 4px 4px 0 #6f97ab;
      pointer-events: auto;
      display: flex; flex-direction: column;
      overflow: hidden;
    }
    .thread-card[hidden] { display: none; }
    .tc-head {
      display: flex; flex-direction: column; gap: 6px;
      padding: 8px 10px;
      background: #e7f1f4;
      border-bottom: 1.5px solid #0c0c0c;
      min-width: 0;
    }
    .tc-head-top {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      min-width: 0;
    }
    .tc-head-left {
      display: flex; align-items: center; gap: 6px;
      min-width: 0; flex: 1;
    }
    .tc-head-sub {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      min-width: 0;
    }
    .tc-pin {
      flex: none;
      min-width: 22px; height: 20px; padding: 0 6px;
      border-radius: 10px 10px 10px 3px;
      border: 1.5px solid #0c0c0c;
      background: #d97706; color: #fdfdf8;
      display: inline-flex; align-items: center; justify-content: center;
      font: 700 10px/1 "Libre Franklin", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    .tc-pin[data-status="acknowledged"] { background: #2563eb; }
    .tc-pin[data-status="done"] { background: #0f766e; }
    .tc-status {
      flex: none;
      padding: 2px 6px;
      border: 1px solid #0c0c0c;
      font-weight: 700; font-size: 9.5px; line-height: 1.25;
      letter-spacing: .05em; text-transform: uppercase;
      white-space: nowrap;
      background: #fef3c7; color: #92400e;
    }
    .tc-status[data-status="acknowledged"] {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      background: #dbeafe;
      color: #1e3a8a;
      border-color: #2563eb;
    }
    .tc-status[data-status="acknowledged"]::before {
      content: "";
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: #2563eb;
      flex: none;
    }
    .tc-status[data-status="done"] {
      background: #ccfbf1; color: #115e59; border-color: #0f766e;
    }
    /* Saved while its session waits on a prompt: sent only by his Send in the Side Panel. */
    .queued-pill {
      flex: none;
      padding: 1px 4px;
      border: 1px solid #0c0c0c;
      background: #fef3c7; color: #92400e;
      font: 700 8.5px/1.2 "Libre Franklin", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      letter-spacing: .05em; text-transform: uppercase;
      white-space: nowrap;
    }
    .tc-target {
      flex: 1 1 auto; min-width: 0;
      font: 700 11px/1.3 "Courier Prime", ui-monospace, Menlo, monospace;
      color: #0c0c0c;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .tc-id {
      flex: none;
      font: 400 10px/1.2 "Courier Prime", ui-monospace, Menlo, monospace;
      color: #56646c;
      white-space: nowrap;
    }
    .tc-ticket {
      flex: 0 1 auto; min-width: 0;
      padding: 1px 6px;
      border: 1px solid #0c0c0c;
      background: #cde4ee;
      color: #0c0c0c;
      font: 700 10px/1.4 "Courier Prime", ui-monospace, Menlo, monospace;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      cursor: pointer;
    }
    .tc-ticket:hover {
      background: #0c0c0c;
      color: #fdfdf8;
    }
    .tc-head-btns {
      display: flex; align-items: center; gap: 5px; flex: none;
    }
    .tc-resolve {
      height: 22px; padding: 0 8px;
      border: 1.5px solid #0f766e; background: #fdfdf8; color: #0f766e;
      font-weight: 700; font-size: 10.5px; line-height: 1; cursor: pointer;
      display: inline-flex; align-items: center; gap: 3px;
      white-space: nowrap;
    }
    .tc-resolve:hover { background: #0f766e; color: #fdfdf8; }
    .tc-close {
      width: 22px; height: 22px; padding: 0;
      border: 1px solid #6f97ab; background: #fdfdf8; color: #0c0c0c;
      font-weight: 700; font-size: 13px; line-height: 1; cursor: pointer;
      flex: none;
    }
    .tc-close:hover { background: #cde4ee; }
    .tc-msgs {
      display: flex; flex-direction: column; gap: 8px;
      padding: 10px;
      max-height: 280px; overflow-y: auto;
      background: #fdfdf8;
      color-scheme: light;
      scrollbar-width: thin;
      scrollbar-color: rgba(47, 69, 80, 0.35) transparent;
    }
    .tc-msgs::-webkit-scrollbar { width: 6px; height: 6px; }
    .tc-msgs::-webkit-scrollbar-track { background: transparent; }
    .tc-msgs::-webkit-scrollbar-thumb {
      background: rgba(47, 69, 80, 0.35);
      border-radius: 3px;
    }
    .tc-msgs::-webkit-scrollbar-thumb:hover {
      background: rgba(47, 69, 80, 0.55);
    }
    .tc-msg {
      padding: 6px 8px;
      border: 1px solid #cde4ee;
      border-left: 3px solid #d97706;
      background: #fbf5de;
      display: flex; flex-direction: column; gap: 3px;
    }
    .tc-msg[data-author="agent"] {
      border-color: #99d5cc;
      border-left-color: #0f766e;
      background: #ebf7f5;
    }
    .tc-msg-head {
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
      font-size: 10.5px; color: #2f4550;
    }
    .tc-msg-author { font-weight: 700; }
    .tc-msg-time { color: #56646c; font-family: "Courier Prime", ui-monospace, Menlo, monospace; font-size: 10px; }
    .tc-msg-body {
      font-size: 12.5px; line-height: 1.42; color: #0c0c0c;
      word-break: break-word;
    }
    .md-body { white-space: normal; overflow-wrap: anywhere; min-width: 0; }
    .md-body * { margin: 0; }
    .md-body > * + *, .md-body li > * + *, .md-body blockquote > * + * { margin-top: 5px; }
    .md-body li + li { margin-top: 2px; }
    .md-body ul, .md-body ol { padding-left: 18px; }
    .md-body .md-h { font-weight: 700; line-height: 1.3; }
    .md-body .md-h1 { font-size: 14px; }
    .md-body .md-h2 { font-size: 13.5px; }
    .md-body .md-h3, .md-body .md-h4, .md-body .md-h5, .md-body .md-h6 { font-size: 12.5px; }
    .md-body code {
      padding: 0 3px; background: #cde4ee;
      font: 400 11.5px/1.5 "Courier Prime", ui-monospace, Menlo, monospace;
    }
    .md-body pre.md-code {
      padding: 6px 8px; background: #10181c; color: #eaf2f5;
      overflow-x: auto; white-space: pre; overflow-wrap: normal;
      font: 400 11.5px/1.45 "Courier Prime", ui-monospace, Menlo, monospace;
      scrollbar-width: thin;
    }
    .md-body pre.md-code code { padding: 0; background: none; color: inherit; font: inherit; }
    .md-body blockquote { padding-left: 8px; border-left: 2px solid #6f97ab; color: #2f4550; }
    .md-body hr { border: 0; border-top: 1px solid #6f97ab; }
    .md-body a { color: #0c0c0c; text-decoration: underline; text-underline-offset: 2px; }
    .md-body .md-table { overflow-x: auto; }
    .md-body table { border-collapse: collapse; font-size: 11.5px; }
    .md-body th, .md-body td { padding: 2px 6px; border: 1px solid #6f97ab; text-align: left; vertical-align: top; }
    .md-body th { background: #cde4ee; font-weight: 700; }
    .md-body .md-ac { text-align: center; }
    .md-body .md-ar { text-align: right; }
    .tc-foot {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 7px 9px;
      background: #f4f8fa;
      border-top: 1px solid #6f97ab;
    }
    .tc-foot-hint { font-size: 10.5px; color: #56646c; }
    .tc-reply-btn {
      padding: 4px 9px;
      border: 1.5px solid #0c0c0c; background: #0c0c0c; color: #fdfdf8;
      font-weight: 700; font-size: 10.5px; line-height: 1.3; letter-spacing: .04em; text-transform: uppercase;
      cursor: pointer;
    }
    .tc-reply-btn:hover { background: #2f4550; }
  `;

  const layer = document.createElement("div");
  layer.className = "layer";

  const hud = document.createElement("div");
  hud.className = "hud";
  hud.hidden = true;
  hud.innerHTML = `
    <span class="hud-dot"></span>
    <span class="hud-title">Annotate</span>
    <span class="hud-hint" data-hud-hint>${DEFAULT_HUD_HINT}</span>
    <span class="hud-hover" data-hud-hover></span>
    <button type="button" class="hud-btn" data-hud-group hidden>Annotate group (0)</button>
    <button type="button" class="hud-btn ghost" data-hud-exit>Done</button>
  `;

  const hoverBox = document.createElement("div");
  hoverBox.className = "hover-box";
  hoverBox.hidden = true;

  const marquee = document.createElement("div");
  marquee.className = "marquee";
  marquee.hidden = true;

  const groupLayer = document.createElement("div");
  groupLayer.className = "layer";

  function buildOrbitRing(): HTMLSpanElement {
    const ring = document.createElement("span");
    ring.className = "thread-box-ring";
    const spinner = document.createElement("span");
    spinner.className = "thread-box-spinner";
    ring.appendChild(spinner);
    return ring;
  }

  function buildThreadHighlightBox(className: string): HTMLDivElement {
    const box = document.createElement("div");
    box.className = className;
    box.hidden = true;

    const fx = document.createElement("span");
    fx.className = "thread-box-fx";
    fx.setAttribute("aria-hidden", "true");
    const wash = document.createElement("span");
    wash.className = "thread-box-wash";
    const glow = document.createElement("span");
    glow.className = "thread-box-glow";
    glow.appendChild(buildOrbitRing());
    fx.append(wash, glow, buildOrbitRing());

    const tag = document.createElement("span");
    tag.className = "thread-box-tag";
    tag.setAttribute("aria-hidden", "true");
    const tagDot = document.createElement("span");
    tagDot.className = "thread-box-tag-dot";
    const tagLabel = document.createElement("span");
    tagLabel.textContent = "Working";
    tag.append(tagDot, tagLabel);

    box.append(fx, tag);
    return box;
  }

  const threadHoverBox = buildThreadHighlightBox("thread-hover-box");
  const threadSelectBox = buildThreadHighlightBox("thread-select-box");

  const threadLayer = document.createElement("div");
  threadLayer.className = "layer";

  const threadCard = document.createElement("div");
  threadCard.className = "thread-card";
  threadCard.hidden = true;

  const popover = document.createElement("div");
  popover.className = "popover";
  popover.hidden = true;
  popover.innerHTML = `
    <div class="pop-head">
      <span class="pop-tag" data-pop-tag></span>
      <button type="button" class="pop-close" data-pop-close aria-label="Cancel">×</button>
    </div>
    <textarea class="pop-input" data-pop-input autofocus placeholder="Add a comment… (Enter to send, Shift+Enter for newline)"></textarea>
    <div class="pop-error" data-pop-error hidden role="alert"></div>
    <div class="pop-actions">
      <div class="pop-left">
        <label class="pop-shot" title="Attach annotated screenshot">
          <input type="checkbox" checked data-pop-shot />
          <span>Shot</span>
        </label>
        <span class="pop-target" data-pop-target></span>
      </div>
      <div class="pop-btns">
        <button type="button" class="hud-btn" data-pop-send>Send ↵</button>
      </div>
    </div>
  `;

  const agentPill = document.createElement("div");
  agentPill.className = "agent-pill";
  agentPill.hidden = true;
  agentPill.innerHTML = `<span class="agent-pill-dot"></span><span data-agent-label></span><button type="button" aria-label="Dismiss">×</button>`;

  // The popover lives in a <dialog> so it can be lifted into the top layer, above a page's own modal dialog.
  const popoverDialog = document.createElement("dialog");
  popoverDialog.className = "pop-dlg";
  popoverDialog.append(popover);

  layer.append(groupLayer, threadSelectBox, threadHoverBox, threadLayer, hoverBox, marquee, hud, popoverDialog, threadCard, agentPill);
  shadow.append(style, layer);
  (document.documentElement || document.body).appendChild(host);

  const hudHintEl = hud.querySelector("[data-hud-hint]") as HTMLSpanElement;
  const hudHoverEl = hud.querySelector("[data-hud-hover]") as HTMLSpanElement;
  const hudGroupBtn = hud.querySelector("[data-hud-group]") as HTMLButtonElement;
  const hudExitBtn = hud.querySelector("[data-hud-exit]") as HTMLButtonElement;
  const popTag = popover.querySelector("[data-pop-tag]") as HTMLSpanElement;
  const popInput = popover.querySelector("[data-pop-input]") as HTMLTextAreaElement;
  const popError = popover.querySelector("[data-pop-error]") as HTMLDivElement;
  const popShot = popover.querySelector("[data-pop-shot]") as HTMLInputElement;
  const popTarget = popover.querySelector("[data-pop-target]") as HTMLSpanElement;
  // Where the comment is filed: a task of this workspace's ticket, or the orchestrator's on any other tab.
  const popRoute = document.createElement("span");
  popRoute.className = "pop-route";
  popTag.after(popRoute);
  const popClose = popover.querySelector("[data-pop-close]") as HTMLButtonElement;
  const popSendBtn = popover.querySelector("[data-pop-send]") as HTMLButtonElement;
  const agentLabel = agentPill.querySelector("[data-agent-label]") as HTMLSpanElement;
  const agentDismiss = agentPill.querySelector("button") as HTMLButtonElement;

  agentDismiss.addEventListener("click", (e) => {
    if (!e.isTrusted) return;
    agentPill.hidden = true;
  });

  // ── Helpers ─────────────────────────────────────────────────────────────

  function ensureHostAttached(): void {
    // Retired: a layout pass already queued (pagereveal's 260 ms one) must not bring the orphan back.
    if (signal.aborted) return;
    const root = document.documentElement || document.body;
    if (root && !host.isConnected) {
      root.appendChild(host);
    }
  }

  /** `popover.hidden` stays the one record of whether the composer shows; its dialog opens and closes with it. */
  function showPopoverLayer(): void {
    popover.hidden = false;
    openOverlayDialog(popoverDialog, document);
  }

  function hidePopoverLayer(): void {
    popover.hidden = true;
    if (popoverDialog.open) popoverDialog.close();
  }

  function buildSavedDraft(pageKeyOverride?: string): SavedAnnotationDraft | null {
    if (!pendingDraft) return null;
    const pageKey = pageKeyOverride ?? normalizePageKey(window.location.href);
    if (!pageKey) return null;
    return {
      draftId: pendingDraft.draftId,
      pageKey,
      kind: pendingDraft.kind,
      elements: pendingDraft.elements,
      regionRect: pendingDraft.regionRect,
      note: popInput.value,
      includeScreenshot: popShot.checked,
      updatedAt: Date.now(),
    };
  }

  function saveDraftNow(pageKeyOverride?: string): void {
    if (draftSaveTimer) {
      clearTimeout(draftSaveTimer);
      draftSaveTimer = null;
    }
    const draft = buildSavedDraft(pageKeyOverride);
    if (!draft) return;
    postToBg({ type: "DRAFT_SAVE", draft });
  }

  function scheduleDraftSave(): void {
    if (!pendingDraft) return;
    if (draftSaveTimer) clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => {
      draftSaveTimer = null;
      saveDraftNow();
    }, 100);
  }

  function clearSavedDraft(pageKeyOverride?: string): void {
    if (draftSaveTimer) {
      clearTimeout(draftSaveTimer);
      draftSaveTimer = null;
    }
    postToBg({ type: "DRAFT_CLEAR", pageKey: pageKeyOverride ?? normalizePageKey(window.location.href) });
  }

  function updatePopoverContextUi(syncShotCheckbox = true): void {
    if (syncShotCheckbox) {
      popShot.checked = includeShotPref;
    }
    if (targetSessionLabel) {
      popTarget.textContent = `→ ${targetSessionLabel}`;
      popTarget.title = `Sends immediately to ${targetSessionLabel}`;
      popTarget.dataset.missing = "false";
    } else {
      popTarget.textContent = "No session bound";
      popTarget.title = "Select a Herdr session in the devhq Side Panel";
      popTarget.dataset.missing = "true";
    }
    popRoute.textContent = tabRouteLabel(routeWorkspace);
    popRoute.dataset.kind = routeWorkspace ? "workspace" : "main";
    popRoute.title = routeWorkspace?.ticketSlug
      ? `Filed as a task of ${routeWorkspace.ticketSlug}${routeWorkspace.ticketTitle ? ` (${routeWorkspace.ticketTitle})` : ""}`
      : routeWorkspace
        ? `This tab is workspace ${routeWorkspace.branch}, on no ticket`
        : "Not a workspace's tab: sent to the session above";
  }

  function flashHudSent(res: AnnotationSendResponse): void {
    if (hudFlashTimer) clearTimeout(hudFlashTimer);
    const queued = res.status === "queued";
    if (queued || res.screenshotWarning) {
      delete hud.dataset.sent;
      hud.dataset.warn = "true";
      hudHintEl.textContent = queued ? QUEUED_HINT : "Sent without screenshot — enable screenshots in devhq Settings";
    } else {
      delete hud.dataset.warn;
      hud.dataset.sent = "true";
      hudHintEl.textContent = "Sent ✓ · click another element or Esc to exit";
    }
    hudFlashTimer = setTimeout(() => {
      hudFlashTimer = null;
      delete hud.dataset.sent;
      delete hud.dataset.warn;
      hudHintEl.textContent = DEFAULT_HUD_HINT;
    }, queued || res.screenshotWarning ? 5_500 : 4_000);
  }

  function resetHudHint(): void {
    if (hudFlashTimer) {
      clearTimeout(hudFlashTimer);
      hudFlashTimer = null;
    }
    delete hud.dataset.sent;
    delete hud.dataset.warn;
    hudHintEl.textContent = DEFAULT_HUD_HINT;
  }

  function requestThreadsFromBg(): void {
    try {
      chrome.runtime.sendMessage(
        { type: "THREADS_REQUEST" } satisfies ContentToBgMessage,
        (
          res:
            | {
                ok?: boolean;
                threads?: AnnotationThread[];
                pageKey?: string;
                targetSessionLabel?: string | null;
                workspace?: ChromeWorkspaceEntry | null;
                includeScreenshot?: boolean;
                pickerActive?: boolean;
                draft?: SavedAnnotationDraft | null;
              }
            | undefined,
        ) => {
          if (!res || !res.ok) return;
          ensureHostAttached();
          currentPageKey = normalizePageKey(window.location.href);
          if (res.pageKey && res.pageKey !== currentPageKey) return;
          if (Array.isArray(res.threads)) {
            pageThreads = res.threads.filter((t) => t.kind !== "note" && t.pageKey === currentPageKey);
          }
          if (res.targetSessionLabel !== undefined) {
            targetSessionLabel = res.targetSessionLabel;
          }
          if (res.workspace !== undefined) routeWorkspace = res.workspace;
          if (typeof res.includeScreenshot === "boolean" && !pendingDraft) {
            includeShotPref = res.includeScreenshot;
          }
          updatePopoverContextUi(!pendingDraft);
          renderThreadBadges();
          renderThreadSelection(false);
          if (res.draft && !pendingDraft) {
            restoreDraftInPopover(res.draft);
          }
          if (document.readyState !== "complete") {
            scheduleThreadLayout();
          }
        },
      );
    } catch {
      // Extension reloaded or unloaded.
    }
  }

  function isOwnEvent(e: Event): boolean {
    return e.composedPath().includes(host);
  }

  function elementAtPoint(x: number, y: number): Element | null {
    const stack = document.elementsFromPoint(x, y);
    for (const el of stack) {
      if (el === host || host.contains(el)) continue;
      if (el === document.documentElement || el === document.body) continue;
      return el;
    }
    return null;
  }

  function positionBox(box: HTMLElement, r: ElementRect): void {
    box.style.left = `${r.x}px`;
    box.style.top = `${r.y}px`;
    box.style.width = `${Math.max(2, r.width)}px`;
    box.style.height = `${Math.max(2, r.height)}px`;
  }

  function clearHudHover(): void {
    delete hud.dataset.hover;
    hudHoverEl.textContent = "";
  }

  function renderHover(el: Element | null): void {
    if (!active || !el || pendingDraft || isDragging || sendingAnnotation) {
      hoverBox.hidden = true;
      clearHudHover();
      return;
    }
    const r = rectOfElement(el);
    if (r.width === 0 && r.height === 0) {
      hoverBox.hidden = true;
      clearHudHover();
      return;
    }
    positionBox(hoverBox, r);
    hoverBox.hidden = false;

    const target = extractElementTarget(el);
    const comp = target.reactComponents?.length ? `<${target.reactComponents[target.reactComponents.length - 1]}> ` : "";
    const cls = target.classes.slice(0, 2).map((c) => `.${c}`).join("");
    hudHoverEl.textContent = `${comp}${target.tag}${target.id ? `#${target.id}` : cls} · ${r.width}×${r.height}`;
    hud.dataset.hover = "true";
  }

  function renderGroupHighlights(): void {
    groupLayer.innerHTML = "";
    if (!active || groupedEls.length === 0) {
      hudGroupBtn.hidden = true;
      return;
    }
    hudGroupBtn.hidden = false;
    hudGroupBtn.textContent = `Annotate group (${groupedEls.length})`;
    for (const el of groupedEls) {
      const box = document.createElement("div");
      box.className = "group-box";
      positionBox(box, rectOfElement(el));
      groupLayer.appendChild(box);
    }
  }

  // ── Persistent annotation thread badges & comment card ──────────────────

  function resolveThreadAnchorElement(t: AnnotationThread): Element | null {
    if (!t.selector) return null;
    try {
      const el = document.querySelector(t.selector);
      if (el && el !== host && !host.contains(el)) return el;
    } catch {
      // Invalid or dynamic selector — fall back to document coordinates.
    }
    return null;
  }

  function resolveThreadPosition(t: AnnotationThread): { pos: { x: number; y: number } | null; liveRect: ElementRect | null } {
    const scroll = { x: window.scrollX, y: window.scrollY };
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const el = resolveThreadAnchorElement(t);
    const liveRect = el ? rectOfElement(el) : null;
    const pos = resolvePinMarkerPosition(
      { docX: t.anchor.docX, docY: t.anchor.docY, width: t.anchor.rect.width },
      scroll,
      viewport,
      liveRect,
    );
    return { pos, liveRect };
  }

  function resolveThreadAnchorRect(t: AnnotationThread): ElementRect | null {
    const el = resolveThreadAnchorElement(t);
    const liveRect = el ? rectOfElement(el) : null;
    const hasLive = Boolean(liveRect && liveRect.width > 0 && liveRect.height > 0);
    const rect: ElementRect = hasLive
      ? liveRect!
      : {
          x: Math.round(t.anchor.docX - window.scrollX),
          y: Math.round(t.anchor.docY - window.scrollY),
          width: Math.max(24, Math.round(t.anchor.rect.width)),
          height: Math.max(24, Math.round(t.anchor.rect.height)),
        };
    if (rect.width === 0 || rect.height === 0) return null;
    return rect;
  }

  function syncHighlightBoxStatus(box: HTMLElement, status: AnnotationThread["status"], rect: ElementRect): void {
    box.dataset.status = status;
    if (status === "acknowledged") {
      box.style.setProperty("--orbit-size", `${orbitSpinnerSize(rect)}px`);
      box.dataset.tagPos = resolveActivityTagPlacement(rect, {
        width: window.innerWidth,
        height: window.innerHeight,
      });
    } else {
      box.style.removeProperty("--orbit-size");
      delete box.dataset.tagPos;
    }
  }

  function renderThreadHover(threadId: string | null): void {
    // Don't double-draw hover over the already-selected persistent highlight box.
    if (!threadId || (threadId === selectedThreadId && !openThreadId)) {
      threadHoverBox.hidden = true;
      return;
    }
    const t = pageThreads.find((x) => x.id === threadId && x.status !== "resolved" && x.pageKey === currentPageKey);
    if (!t) {
      threadHoverBox.hidden = true;
      return;
    }
    const rect = resolveThreadAnchorRect(t);
    if (!rect) {
      threadHoverBox.hidden = true;
      return;
    }
    syncHighlightBoxStatus(threadHoverBox, t.status, rect);
    positionBox(threadHoverBox, rect);
    threadHoverBox.hidden = false;
  }

  function renderThreadSelection(pulse = false): void {
    if (!selectedThreadId) {
      threadSelectBox.hidden = true;
      delete threadSelectBox.dataset.pulse;
      return;
    }
    const t = pageThreads.find(
      (x) => x.id === selectedThreadId && x.status !== "resolved" && x.pageKey === currentPageKey,
    );
    if (!t) {
      threadSelectBox.hidden = true;
      delete threadSelectBox.dataset.pulse;
      return;
    }
    const rect = resolveThreadAnchorRect(t);
    if (!rect) {
      threadSelectBox.hidden = true;
      return;
    }
    syncHighlightBoxStatus(threadSelectBox, t.status, rect);
    positionBox(threadSelectBox, rect);
    threadSelectBox.hidden = false;
    if (pulse) {
      delete threadSelectBox.dataset.pulse;
      void threadSelectBox.offsetWidth;
      threadSelectBox.dataset.pulse = "true";
      if (selectPulseTimer) clearTimeout(selectPulseTimer);
      selectPulseTimer = setTimeout(() => {
        selectPulseTimer = null;
        delete threadSelectBox.dataset.pulse;
      }, 720);
    }
  }

  function updateBadgePanelHoverAttr(): void {
    for (const child of Array.from(threadLayer.children)) {
      const el = child as HTMLElement;
      const tid = el.dataset.threadId;
      if (!tid) continue;
      el.dataset.panelHover = String(tid === panelHoveredThreadId);
    }
  }

  function selectThreadOnPage(threadId: string | null): void {
    if (selectSettleTimer1) {
      clearTimeout(selectSettleTimer1);
      selectSettleTimer1 = null;
    }
    if (selectSettleTimer2) {
      clearTimeout(selectSettleTimer2);
      selectSettleTimer2 = null;
    }
    selectedThreadId = threadId;
    if (!threadId) {
      renderThreadSelection(false);
      renderThreadBadges();
      renderThreadHover(hoveredThreadId ?? panelHoveredThreadId ?? openThreadId);
      return;
    }

    // Keep the selected element completely unobstructed — Side Panel already shows the expanded thread.
    if (openThreadId) {
      openThreadId = null;
      threadCard.hidden = true;
      threadCard.innerHTML = "";
    }

    const t = pageThreads.find((x) => x.id === threadId && x.status !== "resolved" && x.pageKey === currentPageKey);
    if (!t) {
      renderThreadSelection(false);
      renderThreadBadges();
      return;
    }

    const prefersReduced =
      typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const behavior: ScrollBehavior = prefersReduced ? "auto" : "smooth";
    const el = resolveThreadAnchorElement(t);
    const liveRect = el ? rectOfElement(el) : null;
    if (el && liveRect && liveRect.width > 0 && liveRect.height > 0) {
      try {
        el.scrollIntoView({ behavior, block: "center", inline: "center" });
      } catch {
        // Ignore scrollIntoView failures on detached elements.
      }
    } else {
      const targetLeft = Math.max(0, Math.round(t.anchor.docX + t.anchor.rect.width / 2 - window.innerWidth / 2));
      const targetTop = Math.max(0, Math.round(t.anchor.docY + t.anchor.rect.height / 2 - window.innerHeight / 2));
      try {
        window.scrollTo({ left: targetLeft, top: targetTop, behavior });
      } catch {
        window.scrollTo(targetLeft, targetTop);
      }
    }

    renderThreadBadges();
    renderThreadSelection(true);
    renderThreadHover(hoveredThreadId ?? panelHoveredThreadId);

    // Re-lock highlight & pin badge once smooth scroll settles.
    selectSettleTimer1 = setTimeout(() => {
      selectSettleTimer1 = null;
      renderThreadBadges();
      renderThreadSelection(false);
    }, 160);
    selectSettleTimer2 = setTimeout(() => {
      selectSettleTimer2 = null;
      renderThreadBadges();
      renderThreadSelection(false);
    }, 440);
  }

  function positionThreadCard(t: AnnotationThread): void {
    const pos = renderedThreadPositions.get(t.id) ?? resolveThreadPosition(t).pos;
    if (!pos) {
      threadCard.hidden = true;
      return;
    }
    threadCard.hidden = false;
    const measuredH = threadCard.offsetHeight || 220;
    const badge = threadLayer.querySelector<HTMLElement>(`.thread-badge[data-thread-id="${CSS.escape(t.id)}"]`);
    const badgeRect = badge?.getBoundingClientRect();
    // Before the badge is rendered, assume a one-digit pill blooming up-right from its tip.
    const pinRect = badgeRect && badgeRect.width > 0
      ? { x: badgeRect.left, y: badgeRect.top, width: badgeRect.width, height: badgeRect.height }
      : { x: pos.x, y: pos.y - 24, width: 34, height: 24 };
    const placed = clampFloatingCard(
      pinRect,
      { width: THREAD_CARD_WIDTH, height: measuredH },
      { width: window.innerWidth, height: window.innerHeight },
    );
    threadCard.style.left = `${placed.left}px`;
    threadCard.style.top = `${placed.top}px`;
  }

  function closeThreadCard(): void {
    if (openThreadId === null && threadCard.hidden) return;
    openThreadId = null;
    threadCard.hidden = true;
    threadCard.innerHTML = "";
    renderThreadHover(hoveredThreadId ?? panelHoveredThreadId);
    renderThreadBadges();
  }

  function resolveThreadFromCard(threadId: string): void {
    pageThreads = pageThreads.filter((x) => x.id !== threadId);
    if (hoveredThreadId === threadId) hoveredThreadId = null;
    if (panelHoveredThreadId === threadId) panelHoveredThreadId = null;
    if (selectedThreadId === threadId) selectedThreadId = null;
    if (openThreadId === threadId) {
      openThreadId = null;
      threadCard.hidden = true;
      threadCard.innerHTML = "";
    }
    renderThreadSelection(false);
    renderThreadHover(hoveredThreadId ?? panelHoveredThreadId);
    renderThreadBadges();
    postToBg({ type: "THREAD_RESOLVE", threadId });
  }

  function openThreadCard(threadId: string): void {
    const t = pageThreads.find((x) => x.id === threadId && x.status !== "resolved" && x.pageKey === currentPageKey);
    if (!t) {
      closeThreadCard();
      return;
    }
    openThreadId = t.id;
    threadCard.innerHTML = "";

    const pinIndices = pageThreadIndexMap(pageThreads, window.location.href);
    const pinNum = pinIndices.get(t.id);

    const head = document.createElement("div");
    head.className = "tc-head";

    // Row 1: #N pin badge + status pill + clickable ticket chip on left; Resolve + Close on right.
    const headTop = document.createElement("div");
    headTop.className = "tc-head-top";

    const headLeft = document.createElement("div");
    headLeft.className = "tc-head-left";

    if (pinNum !== undefined) {
      const pinBadge = document.createElement("span");
      pinBadge.className = "tc-pin";
      pinBadge.dataset.status = t.status;
      pinBadge.textContent = `#${pinNum}`;
      headLeft.appendChild(pinBadge);
    }

    const statusBadge = document.createElement("span");
    statusBadge.className = "tc-status";
    statusBadge.dataset.status = t.status;
    statusBadge.textContent = threadStatusLabel(t.status);
    headLeft.appendChild(statusBadge);

    if (isQueuedThread(t)) {
      const queuedPill = document.createElement("span");
      queuedPill.className = "queued-pill";
      queuedPill.textContent = "Queued";
      queuedPill.title = "Saved, not sent: its session is waiting on a prompt. Approve it and Send from the devhq Side Panel.";
      headLeft.appendChild(queuedPill);
    }

    if (t.ticketSlug) {
      const ticketSlug = t.ticketSlug;
      const ticketBtn = document.createElement("button");
      ticketBtn.type = "button";
      ticketBtn.className = "tc-ticket";
      ticketBtn.dataset.ticketSlug = ticketSlug;
      ticketBtn.textContent = ticketSlug;
      ticketBtn.title = `Open ticket ${ticketSlug} in devhq`;
      ticketBtn.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        e.preventDefault();
        e.stopPropagation();
        postToBg({ type: "OPEN_TICKET", ticketSlug });
      });
      headLeft.appendChild(ticketBtn);
    }

    const headBtns = document.createElement("div");
    headBtns.className = "tc-head-btns";

    const resolveBtn = document.createElement("button");
    resolveBtn.type = "button";
    resolveBtn.className = "tc-resolve";
    resolveBtn.dataset.threadResolve = t.id;
    resolveBtn.title = "Resolve thread";
    resolveBtn.textContent = "✓ Resolve";
    resolveBtn.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      e.preventDefault();
      e.stopPropagation();
      resolveThreadFromCard(t.id);
    });

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "tc-close";
    closeBtn.setAttribute("aria-label", "Close thread card");
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      e.preventDefault();
      e.stopPropagation();
      closeThreadCard();
    });

    headBtns.append(resolveBtn, closeBtn);
    headTop.append(headLeft, headBtns);

    // Row 2: Full-width readable target selector on left + quiet thread ID on right.
    const headSub = document.createElement("div");
    headSub.className = "tc-head-sub";

    const targetEl = document.createElement("span");
    targetEl.className = "tc-target";
    const targetText = threadTargetLabel(t);
    targetEl.textContent = targetText;
    targetEl.title = targetText;

    const idEl = document.createElement("span");
    idEl.className = "tc-id";
    idEl.textContent = t.id;

    headSub.append(targetEl, idEl);
    head.append(headTop, headSub);

    const msgsWrap = document.createElement("div");
    msgsWrap.className = "tc-msgs";
    for (const m of t.messages) {
      const row = document.createElement("div");
      row.className = "tc-msg";
      row.dataset.author = m.author;

      const mHead = document.createElement("div");
      mHead.className = "tc-msg-head";

      const author = document.createElement("span");
      author.className = "tc-msg-author";
      author.textContent = formatThreadMessageAuthor(m);

      const when = document.createElement("span");
      when.className = "tc-msg-time";
      when.textContent = formatRelativeTime(m.createdAt);

      mHead.append(author, when);

      const body = document.createElement("div");
      body.className = "tc-msg-body md-body";
      body.append(...renderMarkdownDom(document, m.body));

      row.append(mHead, body);
      msgsWrap.appendChild(row);
    }

    const foot = document.createElement("div");
    foot.className = "tc-foot";

    const hint = document.createElement("span");
    hint.className = "tc-foot-hint";
    hint.textContent = `${t.messages.length} message${t.messages.length === 1 ? "" : "s"}`;

    const replyBtn = document.createElement("button");
    replyBtn.type = "button";
    replyBtn.className = "tc-reply-btn";
    replyBtn.dataset.threadReplyPanel = t.id;
    replyBtn.textContent = "Reply in panel →";
    replyBtn.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      e.preventDefault();
      e.stopPropagation();
      postToBg({ type: "THREAD_OPEN_PANEL", threadId: t.id });
    });

    foot.append(hint, replyBtn);
    threadCard.append(head, msgsWrap, foot);
    threadCard.hidden = false;
    msgsWrap.scrollTop = msgsWrap.scrollHeight;
    requestAnimationFrame(() => {
      msgsWrap.scrollTop = msgsWrap.scrollHeight;
    });

    positionThreadCard(t);
    renderThreadHover(t.id);
    renderThreadBadges();
  }

  function renderThreadBadges(): void {
    currentPageKey = normalizePageKey(window.location.href);
    threadLayer.innerHTML = "";
    renderedThreadPositions.clear();
    const visibleThreads = pageThreads.filter((t) => t.kind !== "note" && t.status !== "resolved" && t.pageKey === currentPageKey);
    const pinIndices = pageThreadIndexMap(visibleThreads, window.location.href);
    const positioned: { thread: AnnotationThread; x: number; y: number }[] = [];
    for (const t of visibleThreads) {
      const { pos } = resolveThreadPosition(t);
      if (!pos) continue;
      positioned.push({ thread: t, x: pos.x, y: pos.y });
    }

    for (const item of declusterMarkerPositions(positioned, window.innerWidth)) {
      const t = item.thread;
      const pinNum = pinIndices.get(t.id) ?? 1;
      renderedThreadPositions.set(t.id, { x: item.x, y: item.y });
      const badge = document.createElement("button");
      badge.type = "button";
      badge.className = "thread-badge";
      badge.dataset.threadId = t.id;
      badge.dataset.pinIndex = String(pinNum);
      badge.dataset.status = t.status;
      badge.dataset.open = String(t.id === openThreadId);
      badge.dataset.selected = String(t.id === selectedThreadId);
      badge.dataset.panelHover = String(t.id === panelHoveredThreadId);
      const label = threadTargetLabel(t);
      const msgLabel = `${t.messages.length} msg${t.messages.length === 1 ? "" : "s"}`;
      const queued = isQueuedThread(t);
      badge.title = `#${pinNum} · ${threadStatusLabel(t.status)}${queued ? " · queued" : ""} thread (${t.id}${t.ticketSlug ? ` · ${t.ticketSlug}` : ""}) · ${msgLabel} · ${label}`;
      badge.setAttribute("aria-label", badge.title);
      badge.style.left = `${item.x}px`;
      badge.style.top = `${item.y}px`;

      const dot = document.createElement("span");
      dot.className = "thread-badge-dot";
      const num = document.createElement("span");
      num.className = "thread-badge-num";
      num.textContent = String(pinNum);
      badge.append(dot, num);
      if (queued) {
        const queuedPill = document.createElement("span");
        queuedPill.className = "queued-pill";
        queuedPill.textContent = "Queued";
        badge.appendChild(queuedPill);
      }

      badge.addEventListener("mouseenter", (e) => {
        if (!e.isTrusted) return;
        hoveredThreadId = t.id;
        renderThreadHover(t.id);
      });
      badge.addEventListener("mouseleave", (e) => {
        if (!e.isTrusted) return;
        if (hoveredThreadId === t.id) {
          hoveredThreadId = null;
          renderThreadHover(panelHoveredThreadId ?? openThreadId);
        }
      });
      badge.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        e.preventDefault();
        e.stopPropagation();
        if (openThreadId === t.id) closeThreadCard();
        else openThreadCard(t.id);
      });

      threadLayer.appendChild(badge);
    }

    if (openThreadId) {
      const current = visibleThreads.find((t) => t.id === openThreadId);
      if (!current) {
        openThreadId = null;
        threadCard.hidden = true;
        threadCard.innerHTML = "";
        renderThreadHover(hoveredThreadId ?? panelHoveredThreadId);
      } else {
        positionThreadCard(current);
      }
    }
  }

  function scheduleThreadLayout(): void {
    if (threadLayoutRaf !== null) return;
    threadLayoutRaf = requestAnimationFrame(() => {
      threadLayoutRaf = null;
      ensureHostAttached();
      renderThreadBadges();
      renderThreadSelection(false);
      if (hoveredThreadId || panelHoveredThreadId || openThreadId) {
        renderThreadHover(hoveredThreadId ?? panelHoveredThreadId ?? openThreadId);
      }
      repositionOpenPopover();
    });
  }

  function checkSpaNavigation(): void {
    const nextKey = normalizePageKey(window.location.href);
    if (nextKey === currentPageKey) return;
    // Flush any active draft for the departing route without clearing it (so Back restores it cleanly).
    if (pendingDraft) {
      saveDraftNow(currentPageKey);
      pendingDraft = null;
      hidePopoverLayer();
      hoverBox.hidden = true;
      clearHudHover();
    }
    currentPageKey = nextKey;
    openThreadId = null;
    selectedThreadId = null;
    hoveredThreadId = null;
    panelHoveredThreadId = null;
    threadCard.hidden = true;
    threadCard.innerHTML = "";
    threadHoverBox.hidden = true;
    threadSelectBox.hidden = true;
    pageThreads = pageThreads.filter((t) => t.kind !== "note" && t.pageKey === currentPageKey);
    renderThreadBadges();
    requestThreadsFromBg();
  }

  function focusThreadOnPage(threadId: string): void {
    const t = pageThreads.find((x) => x.id === threadId && x.status !== "resolved" && x.pageKey === currentPageKey);
    if (!t) return;
    const el = resolveThreadAnchorElement(t);
    if (el) {
      try {
        el.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
      } catch {
        // Ignore scrollIntoView failures on detached elements.
      }
    }
    if (threadFocusTimer) clearTimeout(threadFocusTimer);
    threadFocusTimer = setTimeout(() => {
      threadFocusTimer = null;
      openThreadCard(threadId);
    }, el ? 180 : 0);
  }

  // ── Immediate-send comment popover ──────────────────────────────────────

  function positionPopover(regionRect: ElementRect): void {
    const popW = 320;
    const popH = Math.max(170, popover.offsetHeight || 170);
    let left = regionRect.x;
    if (left + popW > window.innerWidth - 12) left = window.innerWidth - popW - 12;
    if (left < 12) left = 12;
    let top = regionRect.y + regionRect.height + 10;
    if (top + popH > window.innerHeight - 12) {
      top = Math.max(54, regionRect.y - popH - 10);
    }
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
  }

  function resolveDraftRectFromDom(
    kind: "element" | "group" | "region",
    elements: ElementTarget[],
    fallbackRect: ElementRect,
  ): ElementRect {
    if (kind === "region" || elements.length === 0) return fallbackRect;
    const liveRects: ElementRect[] = [];
    for (const target of elements) {
      if (!target.selector) continue;
      try {
        const el = document.querySelector(target.selector);
        if (el && el !== host && !host.contains(el)) {
          const r = rectOfElement(el);
          if (r.width > 0 && r.height > 0) liveRects.push(r);
        }
      } catch {
        // Invalid selector — fall back to saved rect.
      }
    }
    if (liveRects.length === 0) return fallbackRect;
    return liveRects.length === 1 ? liveRects[0] : unionRect(liveRects);
  }

  function repositionOpenPopover(): void {
    if (!pendingDraft || popover.hidden || sendingAnnotation) return;
    const rect = resolveDraftRectFromDom(pendingDraft.kind, pendingDraft.elements, pendingDraft.regionRect);
    pendingDraft = { ...pendingDraft, regionRect: rect };
    positionBox(hoverBox, rect);
    hoverBox.hidden = false;
    positionPopover(rect);
  }

  function openPopover(
    kind: "element" | "group" | "region",
    elements: ElementTarget[],
    regionRect: ElementRect,
    opts?: { draftId?: string; initialNote?: string; includeScreenshot?: boolean; skipSave?: boolean },
  ): void {
    ensureHostAttached();
    pendingDraft = { draftId: opts?.draftId ?? newDraftId(), kind, elements, regionRect };
    // Keep the target highlighted while typing the comment so the user sees what it attaches to.
    positionBox(hoverBox, regionRect);
    hoverBox.hidden = false;
    clearHudHover();

    if (kind === "group") {
      popTag.textContent = `Group of ${elements.length} elements`;
    } else if (kind === "region") {
      popTag.textContent = `Region (${regionRect.width}×${regionRect.height})${elements.length ? ` · ${elements.length} els` : ""}`;
    } else {
      const el = elements[0];
      const comp = el.reactComponents?.length ? `<${el.reactComponents[el.reactComponents.length - 1]}> ` : "";
      popTag.textContent = `${comp}${el.selector}`;
    }

    if (typeof opts?.includeScreenshot === "boolean") {
      includeShotPref = opts.includeScreenshot;
    }
    popInput.value = opts?.initialNote ?? "";
    popError.textContent = "";
    popError.hidden = true;
    popSendBtn.disabled = false;
    popSendBtn.textContent = "Send ↵";
    updatePopoverContextUi(true);
    showPopoverLayer();
    positionPopover(regionRect);
    if (!opts?.skipSave) {
      saveDraftNow();
    }
    popInput.focus();
    requestAnimationFrame(() => {
      // Again a frame later: a page focus trap that pulled focus back meanwhile would leave the developer typing into the page.
      if (shadow.activeElement !== popInput) popInput.focus();
      const len = popInput.value.length;
      if (len > 0) {
        try {
          popInput.setSelectionRange(len, len);
        } catch {
          // Ignore selection race.
        }
      }
    });
  }

  function restoreDraftInPopover(draft: SavedAnnotationDraft): void {
    currentPageKey = normalizePageKey(window.location.href);
    if (draft.pageKey !== currentPageKey) return;
    // During a send the popover is only hidden for the screenshot: reopening it there re-arms Send on a draft already going out.
    if (!mayRestoreDraft(draft, { sending: sendingAnnotation, popoverOpen: Boolean(pendingDraft) && !popover.hidden, sentDraftIds })) return;
    const anchoredRect = resolveDraftRectFromDom(draft.kind, draft.elements, draft.regionRect);
    setPickerActive(true);
    openPopover(draft.kind, draft.elements, anchoredRect, {
      draftId: draft.draftId,
      initialNote: draft.note,
      includeScreenshot: draft.includeScreenshot,
      skipSave: true,
    });
  }

  function closePopover(): void {
    if (sendingAnnotation) return;
    pendingDraft = null;
    clearSavedDraft();
    hidePopoverLayer();
    popError.hidden = true;
    renderHover(hoveredEl);
  }

  /** The screenshot is taken: the pins come back while the comment is still on its way to the hub. */
  function revealAfterCapture(): void {
    if (!sendingAnnotation) return;
    threadLayer.hidden = false;
    if (active) {
      hudHintEl.textContent = "Sending comment…";
      hud.hidden = false;
    }
  }

  function restoreChromeAfterSend(): void {
    threadLayer.hidden = false;
    groupLayer.hidden = false;
    if (openThreadId) openThreadCard(openThreadId);
    else renderThreadBadges();
    renderThreadSelection(false);
    if (active) {
      hud.hidden = false;
    }
  }

  function sendAnnotationFromPopover(): void {
    if (!pendingDraft || sendingAnnotation) return;
    const note = popInput.value.trim();
    if (!note) {
      popInput.focus();
      return;
    }

    const activeDraft = pendingDraft;
    const includeScreenshot = popShot.checked;
    includeShotPref = includeScreenshot;

    const draft: PinDraft = {
      draftId: activeDraft.draftId,
      kind: activeDraft.kind,
      url: window.location.href,
      title: document.title,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        dpr: window.devicePixelRatio || 1,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
      },
      note,
      elements: activeDraft.elements,
      regionRect: activeDraft.regionRect,
    };

    // Persist the final text now, ahead of the send, so no debounced save can land after it.
    saveDraftNow();
    sendingAnnotation = true;
    popError.hidden = true;
    popSendBtn.disabled = true;
    popSendBtn.textContent = "Sending…";

    const finishSend = (res: AnnotationSendResponse | undefined) => {
      sendingAnnotation = false;
      restoreChromeAfterSend();

      if (res && res.ok) {
        sentDraftIds.add(activeDraft.draftId);
        pendingDraft = null;
        clearSavedDraft();
        groupedEls = [];
        renderGroupHighlights();
        popInput.value = "";
        hidePopoverLayer();
        hoverBox.hidden = true;
        clearHudHover();
        // "queued" is saved too, so the composer closes like a send; the HUD says it waits on a prompt.
        if (active) flashHudSent(res);
        return;
      }

      // Preserve the user's draft & text and surface the exact error inline so comments are never dropped.
      pendingDraft = activeDraft;
      positionBox(hoverBox, activeDraft.regionRect);
      hoverBox.hidden = false;
      clearHudHover();
      popSendBtn.disabled = false;
      popSendBtn.textContent = "Send ↵";
      popError.textContent = res?.message ?? "Couldn't send comment — check the devhq Side Panel.";
      popError.hidden = false;
      showPopoverLayer();
      positionPopover(activeDraft.regionRect);
      requestAnimationFrame(() => popInput.focus());
    };

    const pageErrors = recentPageErrorsNow();
    const dispatchNow = () => {
      try {
        chrome.runtime.sendMessage(
          { type: "ANNOTATION_SEND", draft, includeScreenshot, pageErrors } satisfies ContentToBgMessage,
          (res: AnnotationSendResponse | undefined) => {
            finishSend(res);
          },
        );
      } catch {
        finishSend({ ok: false, status: "error", message: "Extension disconnected — reload this tab." });
      }
    };

    if (includeScreenshot) {
      // Hide overlay chrome until the background says the pixels are taken (ANNOTATION_CAPTURE_DONE) or the send
      // ends. Not a timer: the background may first wait seconds for its hub socket, and the pins must not be in the shot.
      hidePopoverLayer();
      hoverBox.hidden = true;
      clearHudHover();
      hud.hidden = true;
      groupLayer.hidden = true;
      threadLayer.hidden = true;
      threadCard.hidden = true;
      threadHoverBox.hidden = true;
      threadSelectBox.hidden = true;

      // Two frames, so the hidden chrome is painted before the background captures.
      requestAnimationFrame(() => requestAnimationFrame(dispatchNow));
    } else {
      dispatchNow();
    }
  }

  function setPickerActive(next: boolean, opts?: { clearDraft?: boolean }): void {
    ensureHostAttached();
    active = next;
    hud.hidden = !next;
    if (!next) {
      hoveredEl = null;
      groupedEls = [];
      if (opts?.clearDraft) {
        clearSavedDraft();
      }
      pendingDraft = null;
      dragStart = null;
      dragRect = null;
      isDragging = false;
      // sendingAnnotation stays: only the send's own reply may clear it, or a racing restore would reopen its draft.
      resetHudHint();
      hoverBox.hidden = true;
      clearHudHover();
      marquee.hidden = true;
      hidePopoverLayer();
      groupLayer.innerHTML = "";
      document.documentElement.style.removeProperty("cursor");
    } else {
      resetHudHint();
      document.documentElement.style.cursor = "crosshair";
    }
  }

  function commitGroup(): void {
    if (groupedEls.length === 0) return;
    const targets = groupedEls.map((el) => extractElementTarget(el));
    const rect = unionRect(targets.map((t) => t.rect));
    openPopover(targets.length > 1 ? "group" : "element", targets, rect);
  }

  // ── DOM event listeners (capture phase + isTrusted so page JS cannot drive overlay) ──

  hudGroupBtn.addEventListener("click", (e) => {
    if (!e.isTrusted) return;
    commitGroup();
  });
  hudExitBtn.addEventListener("click", (e) => {
    if (!e.isTrusted) return;
    setPickerActive(false, { clearDraft: true });
    postToBg({ type: "PICKER_EXITED" });
  });
  popClose.addEventListener("click", (e) => {
    if (!e.isTrusted) return;
    closePopover();
  });
  popShot.addEventListener("change", (e) => {
    if (!e.isTrusted) return;
    includeShotPref = popShot.checked;
    postToBg({ type: "SHOT_PREF_SET", includeScreenshot: includeShotPref });
    if (pendingDraft) saveDraftNow();
  });
  popInput.addEventListener("input", (e) => {
    if (!e.isTrusted) return;
    if (pendingDraft && !sendingAnnotation) scheduleDraftSave();
  });
  popSendBtn.addEventListener("click", (e) => {
    if (!e.isTrusted) return;
    sendAnnotationFromPopover();
  });

  // The page never sees the overlay's own events: its hotkeys (e.g. devhq's `o`, `j`, `k`, `/`) can't steal
  // typing, its outside-click handlers can't close a Sheet under the overlay, and its focus trap can't pull
  // focus back out of the comment box (overlay-focus.ts).
  isolateOverlayEvents(layer, signal);
  installFocusIsolation(window, { host, shadow }, signal);
  // Escape on a modal dialog cancels it; the composer closes the way its own Escape closes it.
  popoverDialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    closePopover();
  });

  popInput.addEventListener("keydown", (e) => {
    if (!e.isTrusted) return;
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      closePopover();
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendAnnotationFromPopover();
    }
  });

  window.addEventListener(
    "mousemove",
    (e) => {
      if (!active || !e.isTrusted) return;
      if (dragStart) {
        const dx = e.clientX - dragStart.x;
        const dy = e.clientY - dragStart.y;
        if (!isDragging && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
          isDragging = true;
          hoverBox.hidden = true;
          clearHudHover();
        }
        if (isDragging) {
          dragRect = {
            x: Math.min(dragStart.x, e.clientX),
            y: Math.min(dragStart.y, e.clientY),
            width: Math.abs(dx),
            height: Math.abs(dy),
          };
          positionBox(marquee, dragRect);
          marquee.hidden = false;
        }
        return;
      }
      if (pendingDraft || sendingAnnotation || isOwnEvent(e)) return;
      hoveredEl = elementAtPoint(e.clientX, e.clientY);
      renderHover(hoveredEl);
    },
    { capture: true, signal },
  );

  window.addEventListener(
    "mousedown",
    (e) => {
      if (!e.isTrusted) return;
      if (openThreadId && !isOwnEvent(e)) {
        closeThreadCard();
      }
      if (!active || e.button !== 0 || pendingDraft || sendingAnnotation || isOwnEvent(e)) return;
      e.preventDefault();
      e.stopPropagation();
      dragStart = { x: e.clientX, y: e.clientY };
      dragRect = null;
      isDragging = false;
    },
    { capture: true, signal },
  );

  window.addEventListener(
    "mouseup",
    (e) => {
      if (!active || !e.isTrusted || !dragStart) return;
      const wasDragging = isDragging;
      const finalRect = dragRect;
      dragStart = null;
      dragRect = null;
      isDragging = false;
      marquee.hidden = true;

      if (wasDragging) {
        suppressNextClick = true;
        setTimeout(() => {
          suppressNextClick = false;
        }, 60);
      }

      if (wasDragging && finalRect && finalRect.width >= 10 && finalRect.height >= 10) {
        e.preventDefault();
        e.stopPropagation();
        // Gather notable elements intersecting the marquee box (capped at 8).
        const candidates = Array.from(
          document.querySelectorAll("a, button, input, select, textarea, h1, h2, h3, h4, article, section, li, [role='button']"),
        ).filter((el) => {
          if (el === host || host.contains(el)) return false;
          const r = visibleRectOf(el);
          return r !== null && rectsIntersect(r, finalRect);
        });
        // Drop ancestors when a tighter descendant is already captured.
        const leafish = candidates.filter((el) => !candidates.some((other) => other !== el && el.contains(other))).slice(0, 8);
        openPopover("region", leafish.map((el) => extractElementTarget(el)), finalRect);
      }
    },
    { capture: true, signal },
  );

  window.addEventListener(
    "click",
    (e) => {
      if (!active || !e.isTrusted || isOwnEvent(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (suppressNextClick) {
        suppressNextClick = false;
        return;
      }
      if (pendingDraft || sendingAnnotation) return;
      const target = elementAtPoint(e.clientX, e.clientY);
      if (!target) return;

      if (e.shiftKey) {
        const idx = groupedEls.indexOf(target);
        if (idx === -1) groupedEls.push(target);
        else groupedEls.splice(idx, 1);
        renderGroupHighlights();
        return;
      }

      if (groupedEls.length > 0) {
        if (!groupedEls.includes(target)) groupedEls.push(target);
        commitGroup();
        return;
      }

      const info = extractElementTarget(target);
      openPopover("element", [info], info.rect);
    },
    { capture: true, signal },
  );

  window.addEventListener(
    "keydown",
    (e) => {
      if (!e.isTrusted) return;
      if (e.key === "Escape" && openThreadId && !pendingDraft) {
        e.preventDefault();
        e.stopPropagation();
        closeThreadCard();
        return;
      }
      if (!active || isOwnEvent(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (pendingDraft) {
          closePopover();
        } else if (groupedEls.length > 0) {
          groupedEls = [];
          renderGroupHighlights();
        } else {
          setPickerActive(false, { clearDraft: true });
          postToBg({ type: "PICKER_EXITED" });
        }
      } else if (e.key === "Enter" && !pendingDraft && groupedEls.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        commitGroup();
      }
    },
    { capture: true, signal },
  );

  const hasVisibleOverlayMarkers = () =>
    pageThreads.length > 0 ||
    openThreadId !== null ||
    selectedThreadId !== null ||
    panelHoveredThreadId !== null ||
    pendingDraft !== null;

  window.addEventListener("scroll", () => {
    if (active) {
      renderHover(hoveredEl);
      renderGroupHighlights();
      repositionOpenPopover();
    }
    if (hasVisibleOverlayMarkers()) {
      scheduleThreadLayout();
    }
  }, { passive: true, capture: true, signal });

  window.addEventListener("resize", () => {
    if (active) {
      renderHover(hoveredEl);
      renderGroupHighlights();
      repositionOpenPopover();
    }
    if (hasVisibleOverlayMarkers()) {
      scheduleThreadLayout();
    }
  }, { passive: true, signal });

  window.addEventListener("pagehide", () => {
    if (pendingDraft) saveDraftNow();
  }, { signal });
  window.addEventListener("beforeunload", () => {
    if (pendingDraft) saveDraftNow();
  }, { signal });
  window.addEventListener("popstate", () => checkSpaNavigation(), { signal });
  window.addEventListener("hashchange", () => checkSpaNavigation(), { signal });
  window.addEventListener("pageshow", () => {
    ensureHostAttached();
    currentPageKey = normalizePageKey(window.location.href);
    requestThreadsFromBg();
    scheduleThreadLayout();
  }, { signal });
  window.addEventListener("load", () => {
    ensureHostAttached();
    if (hasVisibleOverlayMarkers()) scheduleThreadLayout();
  }, { signal });
  window.addEventListener("pagereveal", (e: Event) => {
    ensureHostAttached();
    scheduleThreadLayout();
    const vt = (e as Event & { viewTransition?: { finished?: Promise<unknown> } }).viewTransition;
    if (vt?.finished && typeof vt.finished.then === "function") {
      vt.finished.then(() => scheduleThreadLayout(), () => scheduleThreadLayout());
    } else {
      setTimeout(() => scheduleThreadLayout(), 260);
    }
  }, { signal });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    ensureHostAttached();
    currentPageKey = normalizePageKey(window.location.href);
    requestThreadsFromBg();
    scheduleThreadLayout();
  }, { signal });
  if (document.fonts && typeof document.fonts.ready?.then === "function") {
    void document.fonts.ready.then(() => {
      if (!signal.aborted && hasVisibleOverlayMarkers()) scheduleThreadLayout();
    });
  }

  if (typeof MutationObserver !== "undefined" && document.documentElement) {
    const domObserver = new MutationObserver((records) => {
      ensureHostAttached();
      checkSpaNavigation();
      if (!hasVisibleOverlayMarkers()) return;
      const relevant = records.some((r) => r.target !== host && !host.contains(r.target));
      if (relevant) scheduleThreadLayout();
    });
    domObserver.observe(document, { childList: true, subtree: true });
    signal.addEventListener("abort", () => domObserver.disconnect());
  }

  if (typeof ResizeObserver !== "undefined") {
    const layoutObserver = new ResizeObserver(() => {
      if (hasVisibleOverlayMarkers()) scheduleThreadLayout();
    });
    if (document.documentElement) layoutObserver.observe(document.documentElement);
    if (document.body) layoutObserver.observe(document.body);
    signal.addEventListener("abort", () => layoutObserver.disconnect());
  }

  /**
   * The overlay of an extension build since reloaded or updated: its page
   * listeners would keep drawing stale pins and catching keys beside the new
   * overlay, and its MutationObserver would re-attach its host the moment
   * anything removed it. Only a dead extension context retires: a page can
   * send the event too, and a live overlay ignores it.
   */
  function retireOrphanedOverlay(): void {
    if (extensionContextAlive()) return;
    lifetime.abort();
    for (const timer of [hudFlashTimer, threadFocusTimer, selectSettleTimer1, selectSettleTimer2, selectPulseTimer, draftSaveTimer, agentPillTimer]) {
      if (timer) clearTimeout(timer);
    }
    if (threadLayoutRaf !== null) cancelAnimationFrame(threadLayoutRaf);
    if (popoverDialog.open) popoverDialog.close();
    if (active) document.documentElement.style.removeProperty("cursor");
    host.remove();
  }
  document.addEventListener(OVERLAY_RETIRE_EVENT, retireOrphanedOverlay, { signal });

  // ── Messages from background service worker (installCanvasMessages) ─────
  const handleMessage: CanvasHandler = (msg, sendResponse) => {
    if (msg.type === "PICKER_SET") {
      ensureHostAttached();
      currentPageKey = normalizePageKey(window.location.href);
      if (msg.targetSessionLabel !== undefined) {
        targetSessionLabel = msg.targetSessionLabel;
      }
      if (msg.workspace !== undefined) routeWorkspace = msg.workspace;
      if (typeof msg.includeScreenshot === "boolean" && !pendingDraft) {
        includeShotPref = msg.includeScreenshot;
      }
      updatePopoverContextUi(!pendingDraft);
      setPickerActive(msg.active, { clearDraft: !msg.active });
      if (msg.active && msg.restoreDraft) {
        restoreDraftInPopover(msg.restoreDraft);
      }
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === "ANNOTATION_CAPTURE_DONE") {
      revealAfterCapture();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === "PICKER_CONTEXT") {
      targetSessionLabel = msg.targetSessionLabel;
      routeWorkspace = msg.workspace ?? null;
      if (!pendingDraft) {
        includeShotPref = msg.includeScreenshot;
      }
      updatePopoverContextUi(!pendingDraft);
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === "THREADS_SYNC") {
      ensureHostAttached();
      currentPageKey = normalizePageKey(window.location.href);
      if (msg.pageKey && msg.pageKey !== currentPageKey) {
        sendResponse({ ok: true });
        return false;
      }
      pageThreads = msg.threads.filter((t) => t.kind !== "note" && t.pageKey === currentPageKey);
      if (openThreadId) {
        openThreadCard(openThreadId);
      } else {
        renderThreadBadges();
      }
      renderThreadSelection(false);
      if (hoveredThreadId || panelHoveredThreadId) {
        renderThreadHover(hoveredThreadId ?? panelHoveredThreadId);
      }
      if (document.readyState !== "complete") scheduleThreadLayout();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === "THREAD_FOCUS") {
      ensureHostAttached();
      focusThreadOnPage(msg.threadId);
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === "THREAD_SELECTED") {
      ensureHostAttached();
      selectThreadOnPage(msg.threadId);
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === "THREAD_HOVER") {
      ensureHostAttached();
      panelHoveredThreadId = msg.threadId;
      updateBadgePanelHoverAttr();
      renderThreadHover(hoveredThreadId ?? panelHoveredThreadId ?? openThreadId);
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === "THREAD_RECT") {
      sendResponse({ ok: true, rect: resolveThreadAnchorRect(msg.thread), dpr: window.devicePixelRatio || 1 });
      return false;
    }
    if (msg.type === "TAB_HIGHLIGHT") {
      agentLabel.textContent = `devhq connected: ${msg.label}`;
      agentPill.hidden = false;
      if (agentPillTimer) clearTimeout(agentPillTimer);
      agentPillTimer = setTimeout(() => {
        agentPill.hidden = true;
      }, 6_000);
      sendResponse({ ok: true });
      return false;
    }
    return false;
  };

  requestThreadsFromBg();
  return handleMessage;
}
