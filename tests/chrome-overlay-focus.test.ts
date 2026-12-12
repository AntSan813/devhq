/**
 * The annotation overlay over a page's own modal (overlay-focus.ts): which
 * focus events a page's focus trap must never see, the top-layer dialog for
 * a native modal page, and the listeners that hide the overlay's events.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import {
  hasNativeModalDialog,
  installFocusIsolation,
  isOverlayFocusEvent,
  isOverlayNode,
  isolateOverlayEvents,
  OVERLAY_ISOLATED_EVENTS,
  openOverlayDialog,
} from "../extension/src/overlay-focus";

const EXT = resolve(import.meta.dir, "..", "extension", "src");

/** Just enough of a DOM node: a tree that answers `contains`, as the browser's does. */
class StubNode {
  children: StubNode[] = [];
  constructor(readonly name: string) {}
  add(child: StubNode): StubNode {
    this.children.push(child);
    return child;
  }
  contains(other: StubNode): boolean {
    return other === this || this.children.some((c) => c.contains(other));
  }
}

type Listener = (e: Event) => void;

/** Records listeners the way an EventTarget would, honoring `signal` and `capture`. */
class StubTarget {
  readonly listeners: { type: string; fn: Listener; capture: boolean; signal?: AbortSignal }[] = [];
  addEventListener(type: string, fn: Listener, opts?: { capture?: boolean; signal?: AbortSignal }): void {
    this.listeners.push({ type, fn, capture: opts?.capture === true, signal: opts?.signal });
  }
  fire(type: string, e: Event): void {
    for (const l of this.listeners) if (l.type === type && !l.signal?.aborted) l.fn(e);
  }
}

function focusEvent(type: string, path: unknown[], relatedTarget: unknown, isTrusted = true) {
  let stoppedImmediate = false;
  let stopped = false;
  const e = {
    type,
    isTrusted,
    relatedTarget,
    composedPath: () => path,
    stopImmediatePropagation: () => {
      stoppedImmediate = true;
    },
    stopPropagation: () => {
      stopped = true;
    },
  };
  return { e: e as unknown as Event, stoppedImmediate: () => stoppedImmediate, stopped: () => stopped };
}

const realNode = (globalThis as { Node?: unknown }).Node;
beforeAll(() => {
  (globalThis as { Node?: unknown }).Node = StubNode;
});
afterAll(() => {
  (globalThis as { Node?: unknown }).Node = realNode;
});

describe("isOverlayFocusEvent", () => {
  test("focus arriving in the overlay is hidden; focus arriving in the page is not", () => {
    expect(isOverlayFocusEvent("focusin", true, false)).toBe(true);
    expect(isOverlayFocusEvent("focusin", false, true)).toBe(false);
    expect(isOverlayFocusEvent("focusin", false, false)).toBe(false);
  });

  test("focus leaving a Sheet for the overlay is hidden, so Radix's FocusScope never pulls it back", () => {
    for (const type of ["focusout", "blur"]) {
      expect(isOverlayFocusEvent(type, false, true)).toBe(true);
      expect(isOverlayFocusEvent(type, true, false)).toBe(true);
      expect(isOverlayFocusEvent(type, false, false)).toBe(false);
    }
  });

  test("any other event type is never a focus event to hide", () => {
    expect(isOverlayFocusEvent("click", true, true)).toBe(false);
    expect(isOverlayFocusEvent("focus", true, true)).toBe(false);
  });
});

describe("hasNativeModalDialog", () => {
  test("asks for an open modal dialog, and reads a browser without :modal as none", () => {
    const asked: string[] = [];
    expect(hasNativeModalDialog({ querySelector: (s: string) => (asked.push(s), {} as Element) } as Pick<Document, "querySelector">)).toBe(true);
    expect(asked).toEqual(["dialog:modal"]);
    expect(hasNativeModalDialog({ querySelector: () => null } as Pick<Document, "querySelector">)).toBe(false);
    const throwing = {
      querySelector: () => {
        throw new SyntaxError("':modal' is not a valid selector");
      },
    } as Pick<Document, "querySelector">;
    expect(hasNativeModalDialog(throwing)).toBe(false);
  });
});

describe("openOverlayDialog", () => {
  function stubDialog(opts: { open?: boolean; modalThrows?: boolean } = {}) {
    const calls: string[] = [];
    const dialog = {
      open: opts.open ?? false,
      close() {
        calls.push("close");
        this.open = false;
      },
      show() {
        calls.push("show");
        this.open = true;
      },
      showModal() {
        calls.push("showModal");
        if (opts.modalThrows) throw new DOMException("not connected", "InvalidStateError");
        this.open = true;
      },
    };
    return { dialog: dialog as unknown as HTMLDialogElement, calls };
  }
  const withModal = { querySelector: () => ({}) as Element } as Pick<Document, "querySelector">;
  const noModal = { querySelector: () => null } as Pick<Document, "querySelector">;

  test("lifts the composer into the top layer only over a page's modal dialog", () => {
    const over = stubDialog();
    openOverlayDialog(over.dialog, withModal);
    expect(over.calls).toEqual(["showModal"]);
    const plain = stubDialog();
    openOverlayDialog(plain.dialog, noModal);
    expect(plain.calls).toEqual(["show"]);
  });

  test("closes an open dialog first, since showModal throws on one already open", () => {
    const reopened = stubDialog({ open: true });
    openOverlayDialog(reopened.dialog, withModal);
    expect(reopened.calls).toEqual(["close", "showModal"]);
  });

  test("opens in place when the top layer refuses, rather than not at all", () => {
    const refused = stubDialog({ modalThrows: true });
    openOverlayDialog(refused.dialog, withModal);
    expect(refused.calls).toEqual(["showModal", "show"]);
    expect(refused.dialog.open).toBe(true);
  });
});

describe("installFocusIsolation", () => {
  const page = new StubNode("page");
  const sheetInput = page.add(new StubNode("sheet-input"));
  const host = page.add(new StubNode("host"));
  const shadow = new StubNode("shadow-root");
  const note = shadow.add(new StubNode("note"));
  const scope = { host: host as unknown as Element, shadow: shadow as unknown as ShadowRoot };

  function installed() {
    const win = new StubTarget();
    const life = new AbortController();
    installFocusIsolation(win as unknown as Window, scope, life.signal);
    return { win, life };
  }

  test("listens on window in the capture phase, ahead of every document listener", () => {
    const { win } = installed();
    expect(win.listeners.map((l) => [l.type, l.capture])).toEqual([
      ["focusin", true],
      ["focusout", true],
      ["blur", true],
    ]);
  });

  test("hides focus moving from a page's Sheet into the comment box, and nothing the page does on its own", () => {
    const { win } = installed();
    const leavingSheet = focusEvent("focusout", [sheetInput, page], host);
    win.fire("focusout", leavingSheet.e);
    expect(leavingSheet.stoppedImmediate()).toBe(true);
    const intoNote = focusEvent("focusin", [host, page], sheetInput);
    win.fire("focusin", intoNote.e);
    expect(intoNote.stoppedImmediate()).toBe(true);
    const withinPage = focusEvent("focusin", [sheetInput, page], null);
    win.fire("focusin", withinPage.e);
    expect(withinPage.stoppedImmediate()).toBe(false);
    const backToPage = focusEvent("focusin", [sheetInput, page], host);
    win.fire("focusin", backToPage.e);
    expect(backToPage.stoppedImmediate()).toBe(false);
  });

  test("a relatedTarget that is no node (a window) is not the overlay", () => {
    expect(isOverlayNode(scope, {} as EventTarget)).toBe(false);
    expect(isOverlayNode(scope, null)).toBe(false);
    expect(isOverlayNode(scope, note as unknown as EventTarget)).toBe(true);
    expect(isOverlayNode(scope, host as unknown as EventTarget)).toBe(true);
    expect(isOverlayNode(scope, sheetInput as unknown as EventTarget)).toBe(false);
  });

  test("stops listening once the overlay retires", () => {
    const { win, life } = installed();
    life.abort();
    const leavingSheet = focusEvent("focusout", [sheetInput, page], host);
    win.fire("focusout", leavingSheet.e);
    expect(leavingSheet.stoppedImmediate()).toBe(false);
  });
});

describe("isolateOverlayEvents", () => {
  test("stops the overlay's trusted pointer, key, focus and wheel events from bubbling out, and leaves synthetic ones alone", () => {
    const root = new StubTarget();
    isolateOverlayEvents(root as unknown as Element, new AbortController().signal);
    expect(root.listeners.map((l) => l.type)).toEqual([...OVERLAY_ISOLATED_EVENTS]);
    expect(root.listeners.every((l) => !l.capture)).toBe(true);
    for (const type of ["pointerdown", "mousedown", "click", "keydown", "focusin", "focusout", "wheel"]) {
      expect(OVERLAY_ISOLATED_EVENTS as readonly string[]).toContain(type);
    }
    const trusted = focusEvent("pointerdown", [], null, true);
    root.fire("pointerdown", trusted.e);
    expect(trusted.stopped()).toBe(true);
    const synthetic = focusEvent("pointerdown", [], null, false);
    root.fire("pointerdown", synthetic.e);
    expect(synthetic.stopped()).toBe(false);
  });
});

describe("content.ts wiring", () => {
  const content = readFileSync(resolve(EXT, "content.ts"), "utf8");

  test("the composer sits in its own dialog, opened through openOverlayDialog and closed with it", () => {
    expect(content).toContain('popoverDialog = document.createElement("dialog")');
    expect(content).toContain("popoverDialog.append(popover)");
    expect(content).toContain("openOverlayDialog(popoverDialog, document)");
    // Every show and hide of the composer goes through the pair, so the dialog never outlives it.
    expect(content.match(/popover\.hidden = (true|false);/g)).toEqual(["popover.hidden = true;", "popover.hidden = false;", "popover.hidden = true;"]);
    expect(content).toMatch(/popoverDialog\.addEventListener\("cancel", \(e\) => \{\s*e\.preventDefault\(\);\s*closePopover\(\);/);
  });

  test("focus isolation and event isolation are installed for the overlay's lifetime", () => {
    expect(content).toContain("isolateOverlayEvents(layer, signal)");
    expect(content).toContain("installFocusIsolation(window, { host, shadow }, signal)");
    // The comment box is retried a frame later, when a page focus trap pulled focus back meanwhile.
    expect(content).toContain("if (shadow.activeElement !== popInput) popInput.focus();");
  });

  test("every page listener of the overlay goes with its lifetime, and only a dead extension context retires it", () => {
    const overlay = content.slice(content.indexOf("function initCanvasOverlay"));
    const pageListeners = overlay.match(/(window|document)\.addEventListener\(/g) ?? [];
    // Lazy up to the first options object naming the signal: a listener without one would swallow the next and come up short.
    const scoped = overlay.match(/(window|document)\.addEventListener\([\s\S]*?\{[^{}]*\bsignal\b[^{}]*\}\s*,?\s*\);/g) ?? [];
    expect(pageListeners.length).toBeGreaterThanOrEqual(15);
    expect(scoped.length).toBe(pageListeners.length);
    expect(overlay).toContain('signal.addEventListener("abort", () => domObserver.disconnect())');
    expect(overlay).toContain('signal.addEventListener("abort", () => layoutObserver.disconnect())');
    expect(overlay).toMatch(/function retireOrphanedOverlay\(\): void \{\s*if \(extensionContextAlive\(\)\) return;\s*lifetime\.abort\(\);/);
    expect(overlay).toContain("document.addEventListener(OVERLAY_RETIRE_EVENT, retireOrphanedOverlay, { signal })");
    // A new copy of the script announces itself before it mounts anything.
    const boot = content.slice(0, content.indexOf("function ensureCanvasOverlay"));
    expect(boot.indexOf("document.dispatchEvent(new CustomEvent(OVERLAY_RETIRE_EVENT))")).toBeLessThan(boot.indexOf("ensureCanvasOverlay();"));
  });
});
