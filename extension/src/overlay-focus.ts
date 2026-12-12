/**
 * Keeps the annotation overlay usable over a page's own modal: a Radix
 * Dialog or Sheet, a focus-trap library, or a native `<dialog>` opened with
 * `showModal()`. Without it the developer clicks into the comment box and
 * the page's focus trap pulls focus straight back, or the page reads the
 * click as "outside" and closes its Sheet.
 *
 * Every overlay event is retargeted to the shadow host by the time a page
 * listener sees it, so to the page a click in the comment box is a click
 * outside its modal. The capture-phase window listeners here run before
 * any document-level listener (Radix's FocusScope listens on `document`;
 * focus-trap on `document` in capture), and the element-level ones stop
 * the overlay's own events from bubbling out to the page at all.
 */

/** Overlay events the page must never see bubble out of the shadow root. */
export const OVERLAY_ISOLATED_EVENTS = [
  "pointerdown",
  "pointerup",
  "mousedown",
  "mouseup",
  "click",
  "dblclick",
  "contextmenu",
  "focusin",
  "focusout",
  "keydown",
  "keyup",
  "keypress",
  "input",
  "beforeinput",
  "selectstart",
  "wheel",
] as const;

/** The focus events a page's focus trap acts on. */
const FOCUS_TRAP_EVENTS = ["focusin", "focusout", "blur"] as const;

/**
 * Whether a page's focus listeners must not see this focus event. Focus
 * arriving in the overlay (`focusin`) is hidden. So is focus leaving the
 * page for the overlay (`focusout`/`blur` whose `relatedTarget` is the
 * overlay): Radix's FocusScope reads that `relatedTarget` and, finding it
 * outside its Sheet, refocuses the Sheet. Focus leaving the overlay for
 * the page is hidden too, so the page never learns the overlay held it.
 */
export function isOverlayFocusEvent(type: string, fromOverlay: boolean, relatedInOverlay: boolean): boolean {
  if (type === "focusin") return fromOverlay;
  if (type === "focusout" || type === "blur") return fromOverlay || relatedInOverlay;
  return false;
}

/**
 * Whether the page holds a native modal `<dialog>`: then everything outside
 * it is inert, the overlay included, and only another top-layer modal (the
 * overlay's own `<dialog>`) can take typing.
 */
export function hasNativeModalDialog(doc: Pick<Document, "querySelector">): boolean {
  try {
    return doc.querySelector("dialog:modal") !== null;
  } catch {
    // A browser without the :modal pseudo-class has no way to tell, and no top-layer conflict worth risking a throw.
    return false;
  }
}

/** Open the overlay's dialog above a page's modal dialog when there is one, else in place (where it is no modal at all). */
export function openOverlayDialog(dialog: HTMLDialogElement, doc: Pick<Document, "querySelector">): void {
  if (dialog.open) dialog.close();
  if (hasNativeModalDialog(doc)) {
    try {
      dialog.showModal();
      return;
    } catch {
      // Not connected, or the page's modal is mid-transition: open in place rather than not at all.
    }
  }
  dialog.show();
}

export interface OverlayScope {
  /** The overlay's shadow host. */
  host: Element;
  /** The host's shadow root (closed: only the overlay holds this reference). */
  shadow: ShadowRoot;
}

/** Whether a node is the overlay's host or inside its shadow tree. */
export function isOverlayNode(scope: OverlayScope, node: EventTarget | null): boolean {
  return node instanceof Node && (node === scope.host || scope.host.contains(node) || scope.shadow.contains(node));
}

/**
 * Hide the overlay's focus changes from the page's focus traps, until
 * `signal` aborts. Capture on `window`, so it runs ahead of every
 * `document` listener; `stopImmediatePropagation` also stops page
 * listeners registered on `window` after this one.
 */
export function installFocusIsolation(win: Window, scope: OverlayScope, signal: AbortSignal): void {
  for (const type of FOCUS_TRAP_EVENTS) {
    win.addEventListener(
      type,
      (e) => {
        const fromOverlay = e.composedPath().includes(scope.host);
        const relatedInOverlay = isOverlayNode(scope, (e as FocusEvent).relatedTarget);
        if (isOverlayFocusEvent(type, fromOverlay, relatedInOverlay)) e.stopImmediatePropagation();
      },
      { capture: true, signal },
    );
  }
}

/**
 * Stop the overlay's own trusted events at `root` (the top of the shadow
 * tree) on their way out, so page listeners on `document` and `window`
 * (outside-click dismissal, scroll locks, hotkeys) never see them. Listeners
 * inside the overlay, and the overlay's capture-phase window listeners, run
 * first and are unaffected.
 */
export function isolateOverlayEvents(root: Element, signal: AbortSignal): void {
  for (const type of OVERLAY_ISOLATED_EVENTS) {
    root.addEventListener(
      type,
      (e) => {
        if (e.isTrusted) e.stopPropagation();
      },
      { signal },
    );
  }
}
