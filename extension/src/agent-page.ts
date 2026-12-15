/**
 * devhq's half of agent control inside a controlled page: the overlay, and
 * the reads and small DOM steps the CDP driver (`cdp-driver.ts`) takes around
 * the trusted input it sends. The driver runs this in an isolated world of its
 * own (`AGENT_WORLD`, bundled from `agent-world.ts`), so the page's scripts
 * share its DOM but can neither reach these functions nor redefine what they
 * call. Free of `chrome.*`: that world has no extension APIs.
 *
 * Every handle method takes the element it acts on first (null when none):
 * that is how the driver hands over a DOM node it resolved from a ref. What
 * the page refuses comes back as a `PageRefusal` value, never a throw, so the
 * driver can read its code.
 */
import type { KeyModifier, ScrollDirection } from "../../src/core/chrome-actions";
import type { DiagnosticsClear, PageDiagnostics } from "../../src/core/chrome-diagnostics";
import type { DomInteractiveElement, DomSnapshot, ElementRect } from "../../src/core/chrome-protocol";
import { createAgentOverlay, type Point } from "./agent-overlay";
import {
  DEVHQ_HOST_IDS,
  DEVHQ_UI_MARKER,
  collectPageSummary,
  describeInteractive,
  elementLabel,
  isDevhqHost,
  isInteractiveElement,
  rectOfElement,
  sensitiveFieldKind,
} from "./dom-extract";
import { readPageDiagnostics } from "./page-diagnostics";

/** The isolated world's name, the handle it leaves on its global, and the CDP binding its Stop calls. */
export const AGENT_WORLD = "devhq-agent";
export const AGENT_HANDLE = "__devhqAgent";
export const AGENT_STOP_BINDING = "__devhqAgentStop";

export type { Point };

/** A step the page refused, with the code the agent sees. */
export interface PageRefusal {
  refused: { code: string; message: string };
}

export function isPageRefusal(v: unknown): v is PageRefusal {
  return typeof v === "object" && v !== null && "refused" in v;
}

const refuse = (code: string, message: string): PageRefusal => ({ refused: { code, message } });

/** An element as an action's result names it; the driver adds its ref. */
export interface TargetSummary {
  tag: string;
  label: string;
  rect: ElementRect;
}

export interface Approach {
  point: Point;
  target: TargetSummary;
  /** `<button#save.primary>`, for the agent's error messages. */
  described: string;
  disabled: boolean;
  /** What covers the target's center, so a real click lands there instead; null when nothing does. */
  coveredBy: string | null;
}

export interface ScrollState {
  x: number;
  y: number;
  moved: boolean;
}

// ── Pure decisions ──────────────────────────────────────────────────────────

/** Signed scroll offset for a direction: `amount`, or 80% of the visible extent like Page Down. */
export function scrollDelta(direction: ScrollDirection, amount: number | null, visible: { width: number; height: number }): { left: number; top: number } {
  const vertical = direction === "up" || direction === "down";
  const size = amount ?? Math.max(40, Math.round((vertical ? visible.height : visible.width) * 0.8));
  const sign = direction === "up" || direction === "left" ? -1 : 1;
  return vertical ? { left: 0, top: sign * size } : { left: sign * size, top: 0 };
}

/** The visible center of `rect` clipped to the viewport, where a pointer lands. */
export function visibleCenter(rect: ElementRect, viewport: { width: number; height: number }): Point {
  const left = Math.max(0, rect.x);
  const top = Math.max(0, rect.y);
  const right = Math.min(viewport.width, rect.x + rect.width);
  const bottom = Math.min(viewport.height, rect.y + rect.height);
  const x = right > left ? (left + right) / 2 : rect.x + rect.width / 2;
  const y = bottom > top ? (top + bottom) / 2 : rect.y + rect.height / 2;
  return { x: Math.round(x), y: Math.round(y) };
}

function contains(rect: ElementRect, p: Point): boolean {
  return p.x >= rect.x && p.x <= rect.x + rect.width && p.y >= rect.y && p.y <= rect.y + rect.height;
}

/**
 * Where a pointer lands on `rect`: its visible center, moved to the middle of
 * the largest visible part `blocked` leaves free when it covers the center;
 * null when it covers all of it.
 */
export function landingPoint(rect: ElementRect, blocked: ElementRect | null, viewport: { width: number; height: number }): Point | null {
  const center = visibleCenter(rect, viewport);
  if (!blocked || !contains(blocked, center)) return center;
  const left = Math.max(0, rect.x);
  const top = Math.max(0, rect.y);
  const right = Math.min(viewport.width, rect.x + rect.width);
  const bottom = Math.min(viewport.height, rect.y + rect.height);
  const [bLeft, bTop, bRight, bBottom] = [blocked.x, blocked.y, blocked.x + blocked.width, blocked.y + blocked.height];
  const free = [
    { x0: left, y0: top, x1: Math.min(right, bLeft), y1: bottom },
    { x0: Math.max(left, bRight), y0: top, x1: right, y1: bottom },
    { x0: left, y0: top, x1: right, y1: Math.min(bottom, bTop) },
    { x0: left, y0: Math.max(top, bBottom), x1: right, y1: bottom },
  ].filter((r) => r.x1 - r.x0 >= 1 && r.y1 - r.y0 >= 1);
  if (!free.length) return null;
  const area = (r: (typeof free)[number]) => (r.x1 - r.x0) * (r.y1 - r.y0);
  const best = free.reduce((a, b) => (area(b) > area(a) ? b : a));
  return { x: Math.round((best.x0 + best.x1) / 2), y: Math.round((best.y0 + best.y1) / 2) };
}

function onScreen(rect: ElementRect, viewport: { width: number; height: number }): boolean {
  return rect.x < viewport.width && rect.y < viewport.height && rect.x + rect.width > 0 && rect.y + rect.height > 0;
}

// ── DOM reads ───────────────────────────────────────────────────────────────

function viewportOf(win: Window): { width: number; height: number } {
  return { width: win.innerWidth, height: win.innerHeight };
}

export function describeElement(el: Element): string {
  const id = el.id ? `#${el.id}` : "";
  const cls = typeof el.className === "string" && el.className.trim() ? `.${el.className.trim().split(/\s+/)[0]}` : "";
  return `<${el.tagName.toLowerCase()}${id}${cls}>`;
}

/** The topmost page element at a viewport point, looking through devhq's own overlays. */
export function elementAtPoint(doc: Document, point: Point): Element | null {
  return doc.elementsFromPoint(point.x, point.y).find((el) => !isDevhqHost(el)) ?? null;
}

/** A selector's first match, `"bad-selector"` when it doesn't parse, null when nothing (or only devhq's own UI) matches. */
export function querySelectorTarget(doc: Document, selector: string): Element | "bad-selector" | null {
  let el: Element | null;
  try {
    el = doc.querySelector(selector);
  } catch {
    return "bad-selector";
  }
  return el && !isDevhqHost(el) ? el : null;
}

/** Bring `el` fully into view if any of it is off-screen; instant, so the pointer can glide to where it lands. */
export function revealElement(el: Element, win: Window): void {
  const r = el.getBoundingClientRect();
  const { width, height } = viewportOf(win);
  if (r.top >= 0 && r.left >= 0 && r.bottom <= height && r.right <= width) return;
  el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" as ScrollBehavior });
}

export function pointOn(el: Element, win: Window): Point {
  return visibleCenter(rectOfElement(el), viewportOf(win));
}

/** What a real pointer at `point` lands on when that isn't `el` or inside it; null when it lands on the target. */
export function coveringElement(doc: Document, el: Element, point: Point): Element | null {
  const hit = elementAtPoint(doc, point);
  return hit && hit !== el && !el.contains(hit) ? hit : null;
}

export type TextField = HTMLInputElement | HTMLTextAreaElement;

const TEXT_INPUT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "number", "password"]);

export function isTextField(el: Element): el is TextField {
  const tag = el.tagName.toLowerCase();
  return tag === "textarea" || (tag === "input" && TEXT_INPUT_TYPES.has((el.getAttribute("type") ?? "").toLowerCase()));
}

function isContentEditable(el: Element): el is HTMLElement {
  return (el as HTMLElement).isContentEditable === true;
}

/** Whether `el` sits inside one of devhq's own closed shadow roots, judged by the marker inside them, which a page can't remove. */
export function isInsideDevhqUi(el: Element): boolean {
  for (let node: Node = el; ; ) {
    const root = node.getRootNode() as Node & { host?: Element; querySelector?: (s: string) => Element | null };
    if (!root.host || typeof root.querySelector !== "function") return false;
    if (root.querySelector(`[${DEVHQ_UI_MARKER}]`)) return true;
    node = root.host;
  }
}

export function targetSummary(el: Element): TargetSummary {
  return { tag: el.tagName.toLowerCase(), label: elementLabel(el), rect: rectOfElement(el) };
}

/** A field's value as an action may report it: never a password or payment field's. */
export function reportableValue(el: Element): { value: string | null; redacted?: true } {
  if (sensitiveFieldKind(el)) return { value: null, redacted: true };
  if (isTextField(el)) return { value: el.value.slice(0, 200) };
  return { value: (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 200) };
}

/** The element whose scrolling moves `el` along an axis: `el` or its nearest scrollable ancestor, else the page. */
export function scrollContainerFor(el: Element | null, vertical: boolean, doc: Document, win: Window): Element {
  for (let cur = el; cur && cur !== doc.body && cur !== doc.documentElement; cur = cur.parentElement) {
    const overflow = vertical ? win.getComputedStyle(cur).overflowY : win.getComputedStyle(cur).overflowX;
    const room = vertical ? cur.scrollHeight > cur.clientHeight + 1 : cur.scrollWidth > cur.clientWidth + 1;
    if (room && /^(?:auto|scroll|overlay)$/.test(overflow)) return cur;
  }
  return doc.scrollingElement ?? doc.documentElement;
}

export function scrollOffsets(scroller: Element): { x: number; y: number } {
  return { x: Math.round(scroller.scrollLeft), y: Math.round(scroller.scrollTop) };
}

/** Resolve once `scrollers` come to rest: offsets unchanged across two checks (smooth scrolling moves them every frame), or a timeout. */
export function scrollSettled(scrollers: readonly Element[], win: Window, timeoutMs = 1_200): Promise<void> {
  const read = () => scrollers.map((s) => `${s.scrollLeft},${s.scrollTop}`).join(";");
  return new Promise((resolve) => {
    let last = read();
    let stillChecks = 0;
    const finish = () => {
      win.clearInterval(poll);
      win.clearTimeout(timer);
      resolve();
    };
    const poll = win.setInterval(() => {
      const now = read();
      stillChecks = now === last ? stillChecks + 1 : 0;
      last = now;
      if (stillChecks >= 2) finish();
    }, 70);
    const timer = win.setTimeout(finish, timeoutMs);
  });
}

/** Select an editable region's contents, or collapse the caret to its end. */
function selectContents(el: HTMLElement, collapseToEnd: boolean): void {
  const doc = el.ownerDocument;
  const selection = doc.getSelection();
  if (!selection) return;
  const range = doc.createRange();
  range.selectNodeContents(el);
  if (collapseToEnd) range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
}

function placeCaretAtEnd(el: TextField): void {
  try {
    el.setSelectionRange(el.value.length, el.value.length);
  } catch {
    // email and number inputs have no selection API.
  }
}

// ── The handle ──────────────────────────────────────────────────────────────

/**
 * What the driver calls in the page. The overlay mounts on the first
 * `activate`; until then nothing of devhq's is in the page.
 */
export interface AgentPage {
  activate(el: null, label: string): void;
  glideTo(el: null, x: number, y: number): Promise<void>;
  ripple(el: null, x: number, y: number): void;
  agentKey(el: null, on: boolean): void;
  remove(el: null): void;
  /** devhq's own UI in the page (this overlay, the annotation canvas), which a snapshot leaves out. */
  hosts(el: null): Element[];
  page(el: null, includeDom: boolean): Pick<DomSnapshot, "url" | "title" | "viewport" | "headings" | "textPreview">;
  /** Each element the accessibility tree picked, described; null for devhq's own UI, one with no box, or (with no telling role) one the DOM says isn't a control. */
  describe(el: null, roles: readonly (string | null)[], ...els: Element[]): (Omit<DomInteractiveElement, "ref"> | null)[];
  query(el: null, selector: string): Element | "bad-selector" | null;
  elementAt(el: null, x: number, y: number): Element | null;
  focused(el: null): Element | null;
  /** Bring a target on screen (unless the agent gave a point) and say where a pointer lands on it, off devhq's Stop pill when it is to click. */
  approach(el: Element, at: Point | null, name: string, click: boolean): Approach | PageRefusal;
  /** Focus a field to type into, selecting its contents when it is to be cleared. */
  prepareTyping(el: Element, clear: boolean): { clearing: boolean } | PageRefusal;
  /** Refuse payment-card input on `browser_press`, and focus an explicit target only once allowed. */
  preparePress(el: Element, shouldFocus: boolean, key: string, modifiers: readonly KeyModifier[]): true | PageRefusal;
  /** Fire `change` once typing ends, as a field the person typed into and left would. */
  commitTyping(el: Element): void;
  focus(el: Element): void;
  summary(el: Element): TargetSummary;
  /** Watch for the page's response to the input the driver sends next: a keydown, a wheel, a form submit. */
  watch(el: null): void;
  /** What the watched input did, and stop watching. */
  watched(el: null): { keyPrevented: boolean | null; wheelPrevented: boolean; submitted: boolean };
  value(el: Element): { value: string | null; redacted?: true };
  isEditable(el: Element): boolean;
  isPageRoot(el: Element): boolean;
  revealSmoothly(el: Element): Promise<{ point: Point; target: TargetSummary; scroll: ScrollState }>;
  wheelPlan(el: Element | null, direction: ScrollDirection, amount: number | null): { point: Point; delta: { left: number; top: number }; target: TargetSummary | null };
  wheelResult(el: null): Promise<ScrollState>;
  recorded(el: null, clear: DiagnosticsClear | null): PageDiagnostics;
}

export function createAgentPage(doc: Document, win: Window, onStop: () => void): AgentPage {
  const overlay = createAgentOverlay(doc, win, onStop);
  const reducedMotion = () => typeof win.matchMedia === "function" && win.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const pageScroller = () => doc.scrollingElement ?? doc.documentElement;
  let pendingScroll: { scroller: Element; before: { x: number; y: number } } | null = null;
  let watching: { stop(): void; key: KeyboardEvent | null; wheel: WheelEvent | null; submitted: boolean } | null = null;

  const stopWatching = () => {
    watching?.stop();
    watching = null;
  };

  return {
    activate: (_, label) => {
      const show = () => overlay.activate(label);
      // At document_start there is no body to mount into yet.
      if (doc.body) show();
      else doc.addEventListener("DOMContentLoaded", show, { once: true });
    },
    glideTo: (_, x, y) => overlay.glideTo({ x, y }),
    ripple: (_, x, y) => overlay.ripple({ x, y }),
    agentKey: (_, on) => overlay.agentKey(on),
    remove: () => {
      stopWatching();
      overlay.remove();
    },
    hosts: () => {
      const others = DEVHQ_HOST_IDS.flatMap((id) => Array.from(doc.querySelectorAll(`[id="${id}"]`)));
      return [overlay.host, ...others].filter((el, i, all) => el.isConnected && all.indexOf(el) === i);
    },
    page: (_, includeDom) => collectPageSummary(doc, win, includeDom),
    describe: (_, roles, ...els) =>
      els.map((el, i) => {
        const role = roles[i] ?? null;
        if (!el || isDevhqHost(el) || isInsideDevhqUi(el) || (role === null && !isInteractiveElement(el))) return null;
        return describeInteractive(el, role);
      }),
    query: (_, selector) => querySelectorTarget(doc, selector),
    elementAt: (_, x, y) => elementAtPoint(doc, { x, y }),
    focused: () => {
      const el = doc.activeElement;
      return el && el !== doc.body && el !== doc.documentElement ? el : null;
    },
    approach(el, at, name, click) {
      if (!el.isConnected) return refuse("STALE_REF", `${name} has left the page. Take a new browser_snapshot.`);
      if (!at) revealElement(el, win);
      // A real click on the pill would press Stop: aim beside it, or refuse when it covers the whole target.
      const blocked = overlay.blockedArea();
      const aimed = at ?? landingPoint(rectOfElement(el), blocked, viewportOf(win));
      if (click && (!aimed || (blocked && contains(blocked, aimed)))) {
        return refuse("TARGET_COVERED", `${at ? `The point (${at.x}, ${at.y})` : name} is under devhq's Stop pill. Scroll it up out from under the pill, then try again.`);
      }
      const point = aimed ?? pointOn(el, win);
      const cover = at ? null : coveringElement(doc, el, point);
      return {
        point,
        target: targetSummary(el),
        described: describeElement(el),
        disabled: el.matches(":disabled") || el.getAttribute("aria-disabled") === "true",
        coveredBy: cover ? describeElement(cover) : null,
      };
    },
    prepareTyping(el, clear) {
      if (!isTextField(el) && !isContentEditable(el)) {
        return refuse(
          "NOT_EDITABLE",
          `${describeElement(el)} doesn't take typed text. Target a text field, a textarea, or an editable region (browser_click handles checkboxes, buttons, and selects).`,
        );
      }
      if (el.matches(":disabled") || (isTextField(el) && el.readOnly)) return refuse("NOT_EDITABLE", `${describeElement(el)} is disabled or read-only.`);
      if (sensitiveFieldKind(el) === "payment") {
        return refuse("SENSITIVE_FIELD", "Refusing to type into a payment card field. Ask the user to enter card details themselves.");
      }
      const wasFocused = doc.activeElement === el;
      if (!wasFocused) (el as HTMLElement).focus({ preventScroll: true });
      const filled = isTextField(el) ? el.value !== "" : (el.textContent ?? "") !== "";
      if (clear && filled) {
        if (isTextField(el)) el.select();
        else selectContents(el, false);
        return { clearing: true };
      }
      // Typing into a field it just focused goes at the end, like clicking into it.
      if (!wasFocused) {
        if (isTextField(el)) placeCaretAtEnd(el);
        else selectContents(el, true);
      }
      return { clearing: false };
    },
    preparePress(el, shouldFocus, key, modifiers) {
      if (sensitiveFieldKind(el) === "payment") {
        const safeEscape = !shouldFocus && (key === "Escape" || key === "Tab") && modifiers.every((m) => m === "Shift");
        if (!safeEscape) {
          return refuse("SENSITIVE_FIELD", "Refusing to enter input into a payment card field. Ask the user to enter card details themselves.");
        }
      }
      if (shouldFocus && doc.activeElement !== el && typeof (el as HTMLElement).focus === "function") {
        (el as HTMLElement).focus({ preventScroll: true });
      }
      return true;
    },
    commitTyping(el) {
      if (isTextField(el)) el.dispatchEvent(new Event("change", { bubbles: true }));
    },
    focus(el) {
      if (doc.activeElement !== el && typeof (el as HTMLElement).focus === "function") (el as HTMLElement).focus({ preventScroll: true });
    },
    watch() {
      stopWatching();
      const seen: NonNullable<typeof watching> = {
        key: null,
        wheel: null,
        submitted: false,
        stop: () => {
          win.removeEventListener("keydown", onKey, true);
          win.removeEventListener("wheel", onWheel, true);
          win.removeEventListener("submit", onSubmit, true);
        },
      };
      // Listeners in this world see the page's events; `defaultPrevented` is read once the page has had its say.
      const onKey = (e: KeyboardEvent) => void (seen.key ??= e);
      const onWheel = (e: WheelEvent) => void (seen.wheel ??= e);
      const onSubmit = () => void (seen.submitted = true);
      win.addEventListener("keydown", onKey, true);
      win.addEventListener("wheel", onWheel, { capture: true, passive: true });
      win.addEventListener("submit", onSubmit, true);
      watching = seen;
    },
    watched() {
      const seen = watching;
      stopWatching();
      return {
        keyPrevented: seen?.key ? seen.key.defaultPrevented : null,
        wheelPrevented: seen?.wheel?.defaultPrevented === true,
        submitted: seen?.submitted === true,
      };
    },
    summary: (el) => targetSummary(el),
    value: (el) => reportableValue(el),
    isEditable: (el) => isTextField(el) || isContentEditable(el),
    isPageRoot: (el) => el === doc.body || el === doc.documentElement,
    async revealSmoothly(el) {
      const page = pageScroller();
      const container = scrollContainerFor(el.parentElement, true, doc, win);
      const watched = container === page ? [page] : [page, container];
      const before = watched.map(scrollOffsets);
      el.scrollIntoView({ block: "center", inline: "nearest", behavior: reducedMotion() ? ("instant" as ScrollBehavior) : "smooth" });
      await scrollSettled(watched, win);
      const after = watched.map(scrollOffsets);
      const moved = after.some((p, i) => p.x !== before[i].x || p.y !== before[i].y);
      return { point: pointOn(el, win), target: targetSummary(el), scroll: { ...after[after.length - 1], moved } };
    },
    wheelPlan(el, direction, amount) {
      const vertical = direction === "up" || direction === "down";
      const scroller = scrollContainerFor(el, vertical, doc, win);
      const isPage = scroller === pageScroller();
      const viewport = viewportOf(win);
      const visible = isPage ? viewport : { width: scroller.clientWidth, height: scroller.clientHeight };
      // A real wheel scrolls what is under the pointer, so it goes where the scroller shows.
      const point =
        el && onScreen(rectOfElement(el), viewport)
          ? pointOn(el, win)
          : isPage
            ? { x: Math.round(viewport.width / 2), y: Math.round(viewport.height / 2) }
            : pointOn(scroller, win);
      pendingScroll = { scroller, before: scrollOffsets(scroller) };
      return {
        point,
        delta: scrollDelta(direction, amount, visible),
        target: el || !isPage ? targetSummary(el ?? scroller) : null,
      };
    },
    async wheelResult() {
      const pending = pendingScroll;
      pendingScroll = null;
      if (!pending) return { ...scrollOffsets(pageScroller()), moved: false };
      await scrollSettled([pending.scroller], win);
      const after = scrollOffsets(pending.scroller);
      return { ...after, moved: after.x !== pending.before.x || after.y !== pending.before.y };
    },
    recorded: (_, clear) => readPageDiagnostics(win, clear),
  };
}

/**
 * Leave `AGENT_HANDLE` on devhq's world for this page, unless an earlier
 * attach left one still standing. The person's Stop reaches the extension one
 * way only: the `AGENT_STOP_BINDING` binding the driver added for this world,
 * heard there as `Runtime.bindingCalled`.
 */
export function installAgentPage(world: Record<string, unknown>, doc: Document, win: Window): void {
  if (world[AGENT_HANDLE]) return;
  const page = createAgentPage(doc, win, () => {
    const stop = world[AGENT_STOP_BINDING];
    if (typeof stop === "function") stop("stop");
  });
  const handle: AgentPage = {
    ...page,
    // Chrome reuses a named world on the same page: a later attach must find no handle, and so build a fresh
    // overlay with its Escape listener, rather than reuse the one this removal took apart.
    remove(el) {
      page.remove(el);
      if (world[AGENT_HANDLE] === handle) delete world[AGENT_HANDLE];
    },
  };
  world[AGENT_HANDLE] = handle;
}
