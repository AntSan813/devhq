/**
 * acme-211: one Send files one comment. The page never reopens a draft
 * that is going out or already went, the background joins a repeat Send of a
 * draft in flight and withholds it from restores, and a region drag skips
 * elements the user can't see. The hub's own `batch.id` idempotency is tested
 * in chrome-bridge.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import { visibleRectOf } from "../extension/src/dom-extract";
import type { AnnotationSendResponse, SavedAnnotationDraft } from "../extension/src/messages";
import {
  createAnnotationSendLedger,
  createRecentIds,
  mayRestoreDraft,
  normalizeAnnotationDraft,
  restorableDraft,
  upsertAnnotationDraft,
} from "../extension/src/resilience";

const EXT = resolve(import.meta.dir, "..", "extension", "src");
const source = (name: string) => readFileSync(resolve(EXT, name), "utf8");

const draft = (draftId: string): SavedAnnotationDraft => ({
  draftId,
  pageKey: "http://localhost:8558/chart",
  kind: "region",
  elements: [],
  regionRect: { x: 0, y: 0, width: 50, height: 50 },
  note: "Title field overlaps the board",
  includeScreenshot: true,
  updatedAt: Date.now(),
});

const deferred = <T>() => {
  let resolveIt!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolveIt = r));
  return { promise, resolve: resolveIt };
};

describe("the page never reopens a draft that is sending or sent", () => {
  const none = createRecentIds();

  test("a restore is refused mid-send, for a sent draft, and over an open popover", () => {
    expect(mayRestoreDraft(draft("d1"), { sending: false, popoverOpen: false, sentDraftIds: none })).toBe(true);
    // The popover is hidden only for the screenshot while sending: that is not an invitation to reopen it.
    expect(mayRestoreDraft(draft("d1"), { sending: true, popoverOpen: false, sentDraftIds: none })).toBe(false);
    expect(mayRestoreDraft(draft("d1"), { sending: false, popoverOpen: true, sentDraftIds: none })).toBe(false);
    const sent = createRecentIds();
    sent.add("d1");
    expect(mayRestoreDraft(draft("d1"), { sending: false, popoverOpen: false, sentDraftIds: sent })).toBe(false);
    expect(mayRestoreDraft(draft("d2"), { sending: false, popoverOpen: false, sentDraftIds: sent })).toBe(true);
  });

  test("recent ids are bounded, forgetting the oldest", () => {
    const ids = createRecentIds(2);
    ids.add("a");
    ids.add("b");
    ids.add("c");
    expect([ids.has("a"), ids.has("b"), ids.has("c")]).toEqual([false, true, true]);
  });

  test("a stored draft keeps its id, and one saved before ids existed gets one", () => {
    const stored = upsertAnnotationDraft({}, 4, draft("d-keep"));
    expect(Object.values(stored)[0].draftId).toBe("d-keep");
    const { draftId: _drop, ...legacy } = draft("unused");
    expect(normalizeAnnotationDraft(legacy)?.draftId).toMatch(/^draft-\d+-[a-z0-9]+$/);
  });

  test("content.ts wires the guard into restore, send, and picker exit", () => {
    const content = source("content.ts");
    const restore = content.slice(content.indexOf("function restoreDraftInPopover"), content.indexOf("function closePopover"));
    expect(restore).toContain("mayRestoreDraft(draft, { sending: sendingAnnotation,");
    expect(restore).toContain("draftId: draft.draftId,");
    const send = content.slice(content.indexOf("function sendAnnotationFromPopover"), content.indexOf("function setPickerActive"));
    // The final text is saved (and the debounce cancelled) before the send starts, so no save lands after it.
    expect(send.indexOf("saveDraftNow();")).toBeGreaterThan(-1);
    expect(send.indexOf("saveDraftNow();")).toBeLessThan(send.indexOf("sendingAnnotation = true;"));
    expect(send).toContain("draftId: activeDraft.draftId,");
    expect(send).toContain("sentDraftIds.add(activeDraft.draftId);");
    const picker = content.slice(content.indexOf("function setPickerActive"), content.indexOf("function commitGroup"));
    expect(picker).not.toContain("sendingAnnotation = false");
    expect(content).toContain("if (pendingDraft && !sendingAnnotation) scheduleDraftSave();");
  });
});

describe("the background sends a draft once and withholds it from restores", () => {
  const ok: AnnotationSendResponse = { ok: true, status: "sent", threadIds: ["th-1"] };

  test("a second Send of a draft in flight joins the first: one send, one answer", async () => {
    const ledger = createAnnotationSendLedger();
    const gate = deferred<AnnotationSendResponse>();
    let starts = 0;
    const start = () => {
      starts++;
      return gate.promise;
    };
    const first = ledger.send("d1", start);
    const second = ledger.send("d1", start);
    expect(starts).toBe(1);
    expect(ledger.withheld("d1")).toBe(true);
    expect(ledger.wasSent("d1")).toBe(false);
    gate.resolve(ok);
    expect(await first).toEqual(ok);
    expect(await second).toEqual(ok);
    expect(ledger.wasSent("d1")).toBe(true);
    expect(ledger.withheld("d1")).toBe(true);
    expect(ledger.withheld("d2")).toBe(false);
  });

  test("a failed send is neither withheld nor remembered, so its retry goes", async () => {
    const ledger = createAnnotationSendLedger();
    let starts = 0;
    const failing = async (): Promise<AnnotationSendResponse> => {
      starts++;
      return { ok: false, status: "error", message: "Timed out" };
    };
    await ledger.send("d1", failing);
    expect(ledger.withheld("d1")).toBe(false);
    await ledger.send("d1", async () => {
      starts++;
      return ok;
    });
    expect(starts).toBe(2);
    expect(ledger.wasSent("d1")).toBe(true);
  });

  test("restorableDraft hides a withheld draft and passes the rest", () => {
    const ledger = createAnnotationSendLedger();
    void ledger.send("d1", () => new Promise(() => {}));
    expect(restorableDraft(draft("d1"), ledger.withheld)).toBeNull();
    expect(restorableDraft(draft("d2"), ledger.withheld)?.draftId).toBe("d2");
    expect(restorableDraft(null, ledger.withheld)).toBeNull();
  });

  test("background.ts routes every restore, save and send through the ledger, and the batch id is the draft id", () => {
    const bg = source("background.ts");
    expect(bg.match(/restorableDraft\((?:shouldRestoreDraftOnComplete|getAnnotationDraft)\([^)]*\), annotationSends\.withheld\)/g)?.length).toBe(3);
    expect(bg).toContain("msg.draft && !annotationSends.wasSent(msg.draft.draftId)");
    expect(bg).toContain("annotationSends.send(msg.draft.draftId, () => handleAnnotationSend(");
    expect(bg).toMatch(/const batch: FeedbackBatch = \{\s*\/\/[^\n]*\n\s*id: draft\.draftId,/);
  });
});

describe("a region drag skips elements the user can't see", () => {
  type Style = Partial<Record<"display" | "visibility" | "opacity" | "overflowX" | "overflowY" | "position", string>>;
  interface FakeEl {
    tagName: string;
    parentElement: FakeEl | null;
    attrs: Set<string>;
    rect: { left: number; top: number; width: number; height: number };
    style: Style;
    hasAttribute(name: string): boolean;
    getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  }
  const el = (tagName: string, parent: FakeEl | null, opts: { attrs?: string[]; rect?: [number, number, number, number]; style?: Style } = {}): FakeEl => {
    const [left, top, width, height] = opts.rect ?? [0, 0, 1000, 1000];
    const node: FakeEl = {
      tagName,
      parentElement: parent,
      attrs: new Set(opts.attrs ?? []),
      rect: { left, top, width, height },
      style: opts.style ?? {},
      hasAttribute: (n) => node.attrs.has(n),
      getBoundingClientRect: () => node.rect,
    };
    return node;
  };
  const win = {
    getComputedStyle: (n: FakeEl) => ({
      display: "block",
      visibility: "visible",
      opacity: "1",
      overflowX: "visible",
      overflowY: "visible",
      position: "static",
      ...n.style,
    }),
  } as unknown as Window;
  const rectOf = (n: FakeEl) => visibleRectOf(n as unknown as Element, win);
  const page = () => {
    const html = el("HTML", null);
    const body = el("BODY", html, { style: { overflowX: "hidden", overflowY: "hidden" }, rect: [0, 0, 1000, 100] });
    return { html, body };
  };

  test("a plain visible field keeps its rect, even below a short body with overflow hidden", () => {
    const { body } = page();
    expect(rectOf(el("INPUT", body, { rect: [10, 400, 200, 30] }))).toEqual({ x: 10, y: 400, width: 200, height: 30 });
  });

  test("display none, visibility hidden or collapse, and opacity 0 (on it or an ancestor) are skipped", () => {
    const { body } = page();
    const at: [number, number, number, number] = [10, 10, 200, 30];
    expect(rectOf(el("INPUT", el("DIV", body, { style: { display: "none" } }), { rect: at }))).toBeNull();
    expect(rectOf(el("INPUT", body, { rect: at, style: { visibility: "hidden" } }))).toBeNull();
    expect(rectOf(el("INPUT", body, { rect: at, style: { visibility: "collapse" } }))).toBeNull();
    expect(rectOf(el("BUTTON", el("DIV", body, { style: { opacity: "0" } }), { rect: at }))).toBeNull();
    expect(rectOf(el("INPUT", el("DIV", body, { attrs: ["hidden"] }), { rect: at }))).toBeNull();
  });

  test("fields in a closed <details> are skipped, its <summary> is not, and an open one shows all", () => {
    const { body } = page();
    const closed = el("DETAILS", body, { rect: [0, 0, 300, 40] });
    const form = el("FORM", closed);
    expect(rectOf(el("INPUT", form, { rect: [10, 50, 200, 30] }))).toBeNull();
    expect(rectOf(el("SELECT", form, { rect: [10, 90, 200, 30] }))).toBeNull();
    expect(rectOf(el("SUMMARY", closed, { rect: [10, 5, 80, 30] }))).toEqual({ x: 10, y: 5, width: 80, height: 30 });
    const open = el("DETAILS", body, { attrs: ["open"] });
    expect(rectOf(el("INPUT", el("FORM", open), { rect: [10, 50, 200, 30] }))).not.toBeNull();
  });

  test("an overflow ancestor clips the rect, to nothing when the element sits outside it; fixed escapes the clip", () => {
    const { body } = page();
    const box = el("DIV", body, { rect: [0, 0, 100, 100], style: { overflowY: "auto" } });
    expect(rectOf(el("LI", box, { rect: [0, 80, 100, 40] }))).toEqual({ x: 0, y: 80, width: 100, height: 20 });
    expect(rectOf(el("LI", box, { rect: [0, 300, 100, 40] }))).toBeNull();
    const collapsed = el("DIV", body, { rect: [50, 50, 0, 0], style: { overflowX: "hidden", overflowY: "hidden" } });
    expect(rectOf(el("BUTTON", collapsed, { rect: [50, 50, 80, 30] }))).toBeNull();
    expect(rectOf(el("BUTTON", box, { rect: [0, 300, 80, 30], style: { position: "fixed" } }))).toEqual({ x: 0, y: 300, width: 80, height: 30 });
  });

  test("content.ts filters region-drag candidates through visibleRectOf", () => {
    const content = source("content.ts");
    const drag = content.slice(content.indexOf("Gather notable elements intersecting the marquee"), content.indexOf("Drop ancestors when a tighter"));
    expect(drag).toContain("const r = visibleRectOf(el);");
    expect(drag).toContain("r !== null && rectsIntersect(r, finalRect)");
  });
});
