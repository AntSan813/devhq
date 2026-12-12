/**
 * The Side Panel annotating itself: a developer switch in
 * Settings turns on an inspector over the panel's own document. Hovering
 * outlines an element and names it; clicking opens a comment box beside it;
 * sending files a real tracked thread with the element's selector, bounds,
 * styles and HTML (dom-extract.ts, the same extraction the page picker uses),
 * routed to an agent session through the background's feedback path.
 *
 * The pure helpers at the top are shared with the background worker; the
 * controller below them touches only the document it is given.
 */
import type { ChromeSessionSummary, ElementRect } from "../../src/core/chrome-protocol";
import { extractElementTarget, rectOfElement } from "./dom-extract";
import type { AnnotationSendResponse, PanelAnnotationDraft } from "./messages";
import { isPlainShellSession, sessionTitle } from "./session-format";

/** The project whose agents panel annotations go to first: the panel is devhq's own UI. */
export const PANEL_HOME_PROJECT = "devhq";

/** Where a panel annotation's thread lives: a local hub path no real page shares, so its pin never lands on the Deck. */
export const PANEL_PAGE_PATH = "/devhq-sidepanel/";

export function panelPageUrl(hubOrigin: string, view: string): string {
  const slug = view.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "panel";
  return `${hubOrigin.replace(/\/+$/, "")}${PANEL_PAGE_PATH}${slug}`;
}

/** The comment as the agent reads it: his words, then where they came from and why there's no screenshot. */
export function panelAnnotationMessage(note: string, view: string): string {
  return `${note.trim()}\n\n(Annotated inside the devhq Chrome Side Panel, ${view} view. No screenshot: Chrome's captureVisibleTab can't capture an extension's side panel, so work from the element's selector, bounds, computed styles and HTML in the brief; the panel's source is extension/src/.)`;
}

/** Sessions a panel annotation can go to: AI agents whose terminal takes prompts. */
export function panelAnnotationTargets(sessions: readonly ChromeSessionSummary[]): ChromeSessionSummary[] {
  return sessions.filter((s) => s.controllable && !isPlainShellSession(s) && s.role !== "host-auth");
}

/**
 * Who a panel annotation goes to unless he picks another: the chosen
 * session when it works on devhq, else devhq's orchestrator, else any devhq
 * agent, else the chosen session, else the first agent; null when none.
 */
export function pickPanelAnnotationTarget(sessions: readonly ChromeSessionSummary[], chosenKey: string | null): string | null {
  const targets = panelAnnotationTargets(sessions);
  const onHome = targets.filter((s) => s.project === PANEL_HOME_PROJECT);
  const chosen = targets.find((s) => s.key === chosenKey) ?? null;
  return (
    (chosen && chosen.project === PANEL_HOME_PROJECT ? chosen : null) ??
    onHome.find((s) => s.role === "orchestrator") ??
    onHome[0] ??
    chosen ??
    targets[0] ??
    null
  )?.key ?? null;
}

/** Where the comment box sits: below the element when it fits, else above, always inside the viewport. */
export function placePanelPopover(
  target: ElementRect,
  box: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
): { x: number; y: number } {
  const maxX = Math.max(margin, viewport.width - box.width - margin);
  const maxY = Math.max(margin, viewport.height - box.height - margin);
  const x = Math.min(Math.max(margin, target.x), maxX);
  const below = target.y + target.height + margin;
  const above = target.y - box.height - margin;
  const y = below + box.height <= viewport.height - margin ? below : above >= margin ? above : maxY;
  return { x, y: Math.min(Math.max(margin, y), maxY) };
}

// ── The inspector ───────────────────────────────────────────────────────────

/** Marks the annotator's own nodes, which it never outlines or lets through. */
const OWN_ATTR = "data-devhq-pa";

export interface PanelAnnotatorDeps {
  doc: Document;
  /** The panel view showing now ("terminal", "threads", "sea", "settings"). */
  currentView: () => string;
  sessions: () => readonly ChromeSessionSummary[];
  chosenSessionKey: () => string | null;
  send: (sessionKey: string, draft: PanelAnnotationDraft) => Promise<AnnotationSendResponse>;
  toast: (tone: "info" | "warn" | "error", message: string) => void;
  /** Told whenever the inspector turns on or off, so the panel can show it. */
  onActiveChange?: (active: boolean) => void;
}

export interface PanelAnnotator {
  start(): void;
  stop(): void;
  isActive(): boolean;
}

const tagLabel = (el: Element): string => {
  const tag = el.tagName.toLowerCase();
  const cls = Array.from(el.classList).find((c) => !c.startsWith("__devhq"));
  return cls ? `${tag}.${cls}` : tag;
};

export function createPanelAnnotator(deps: PanelAnnotatorDeps): PanelAnnotator {
  const { doc } = deps;
  const win = doc.defaultView ?? window;
  let active = false;
  let picked: Element | null = null;
  let sending = false;

  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] => {
    const el = doc.createElement(tag);
    el.className = className;
    el.setAttribute(OWN_ATTR, "");
    return el;
  };

  const DEFAULT_BANNER = "Annotating the panel · click an element · Esc to exit";
  const layer = make("div", "__devhq-pa-layer");
  const box = make("div", "__devhq-pa-box");
  const banner = make("div", "__devhq-pa-banner");
  banner.textContent = DEFAULT_BANNER;
  layer.append(box, banner);

  const pop = make("form", "__devhq-pa-pop");
  pop.setAttribute("aria-label", "Annotate this panel element");
  const popHead = make("div", "__devhq-pa-pop-head");
  const popTag = make("span", "__devhq-pa-pop-tag");
  const popSel = make("span", "__devhq-pa-pop-sel");
  popHead.append(popTag, popSel);
  const popText = make("textarea", "__devhq-pa-pop-text");
  popText.rows = 3;
  popText.placeholder = "What should change here?";
  const popRow = make("div", "__devhq-pa-pop-row");
  const popTo = make("select", "__devhq-pa-pop-to");
  popTo.setAttribute("aria-label", "Send to session");
  const popCancel = make("button", "__devhq-pa-pop-cancel");
  popCancel.type = "button";
  popCancel.textContent = "Cancel";
  const popSend = make("button", "__devhq-pa-pop-send");
  popSend.type = "submit";
  popSend.textContent = "Send";
  popRow.append(popTo, popCancel, popSend);
  const popHint = make("div", "__devhq-pa-pop-hint");
  popHint.textContent = "⌘/Ctrl+Enter to send · Esc to exit";
  const popErr = make("div", "__devhq-pa-pop-err");
  popErr.hidden = true;
  pop.append(popHead, popText, popRow, popErr, popHint);

  const isOwn = (node: EventTarget | null): boolean => node instanceof win.Element && node.closest(`[${OWN_ATTR}]`) !== null;

  const outline = (el: Element | null) => {
    if (!el) {
      box.hidden = true;
      banner.textContent = DEFAULT_BANNER;
      return;
    }
    const r = rectOfElement(el);
    box.hidden = false;
    Object.assign(box.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px` });
    banner.textContent = `${tagLabel(el)} · ${r.width}×${r.height} · click to comment · Esc to exit`;
  };

  const fillTargets = () => {
    const targets = panelAnnotationTargets(deps.sessions());
    const preferred = pickPanelAnnotationTarget(deps.sessions(), deps.chosenSessionKey());
    popTo.innerHTML = "";
    for (const s of targets) {
      const opt = doc.createElement("option");
      opt.value = s.key;
      opt.textContent = `→ ${sessionTitle(s)}${s.project ? ` · ${s.project}` : ""}`;
      opt.selected = s.key === preferred;
      popTo.appendChild(opt);
    }
    if (targets.length === 0) {
      const opt = doc.createElement("option");
      opt.value = "";
      opt.textContent = "No agent session to send to";
      popTo.appendChild(opt);
    }
    popSend.disabled = targets.length === 0;
  };

  const openPopover = (el: Element) => {
    picked = el;
    outline(el);
    popTag.textContent = tagLabel(el);
    const target = extractElementTarget(el, win);
    popSel.textContent = target.selector;
    popSel.title = target.selector;
    popErr.hidden = true;
    popText.value = "";
    fillTargets();
    pop.hidden = false;
    const at = placePanelPopover(target.rect, { width: pop.offsetWidth, height: pop.offsetHeight }, { width: win.innerWidth, height: win.innerHeight });
    Object.assign(pop.style, { left: `${at.x}px`, top: `${at.y}px` });
    popText.focus();
  };

  const closePopover = () => {
    picked = null;
    pop.hidden = true;
    sending = false;
    popSend.disabled = false;
    popSend.textContent = "Send";
  };

  const submit = async () => {
    if (!picked || sending) return;
    const note = popText.value.trim();
    const sessionKey = popTo.value;
    if (!note) {
      popErr.hidden = false;
      popErr.textContent = "Write a comment before sending.";
      popText.focus();
      return;
    }
    if (!sessionKey) return;
    sending = true;
    popSend.disabled = true;
    popSend.textContent = "Sending…";
    const draft: PanelAnnotationDraft = {
      view: deps.currentView(),
      note,
      element: extractElementTarget(picked, win),
      viewport: { width: win.innerWidth, height: win.innerHeight, dpr: win.devicePixelRatio || 1 },
    };
    const res = await deps.send(sessionKey, draft);
    if (!active) return;
    if (res.ok) {
      const thread = res.threadIds?.[0];
      if (res.status === "queued") deps.toast("warn", res.message ?? "Panel note saved & queued behind a prompt.");
      else deps.toast("info", `Panel note sent${thread ? ` · thread ${thread}` : ""}.`);
      stop();
      return;
    }
    sending = false;
    popSend.disabled = false;
    popSend.textContent = "Send";
    popErr.hidden = false;
    popErr.textContent = res.message ?? "Couldn't send the note.";
  };

  const onMove = (e: MouseEvent) => {
    if (picked || isOwn(e.target)) return;
    outline(e.target instanceof win.Element ? e.target : null);
  };

  // While inspecting, the panel's own controls stay still: presses on them pick instead of acting.
  const onPress = (e: Event) => {
    if (isOwn(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
  };

  const onClick = (e: MouseEvent) => {
    if (isOwn(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.isTrusted || !(e.target instanceof win.Element)) return;
    openPopover(e.target);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      stop();
      return;
    }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && picked && e.isTrusted) {
      e.preventDefault();
      void submit();
    }
  };

  const onScroll = () => {
    if (picked) outline(picked);
    else outline(null);
  };

  pop.addEventListener("submit", (e) => {
    e.preventDefault();
    if (e.isTrusted) void submit();
  });
  popCancel.addEventListener("click", () => {
    closePopover();
    outline(null);
  });

  const LISTENERS: [string, EventListener][] = [
    ["mousemove", onMove as EventListener],
    ["mousedown", onPress],
    ["pointerdown", onPress],
    ["mouseup", onPress],
    ["dblclick", onPress],
    ["contextmenu", onPress],
    ["click", onClick as EventListener],
    ["keydown", onKey as EventListener],
    ["scroll", onScroll],
  ];

  function start(): void {
    if (active) return;
    active = true;
    closePopover();
    outline(null);
    doc.body.append(layer, pop);
    doc.documentElement.classList.add("__devhq-pa-on");
    for (const [type, fn] of LISTENERS) doc.addEventListener(type, fn, true);
    deps.onActiveChange?.(true);
  }

  function stop(): void {
    if (!active) return;
    active = false;
    closePopover();
    for (const [type, fn] of LISTENERS) doc.removeEventListener(type, fn, true);
    layer.remove();
    pop.remove();
    doc.documentElement.classList.remove("__devhq-pa-on");
    deps.onActiveChange?.(false);
  }

  return { start, stop, isActive: () => active };
}
