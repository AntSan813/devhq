/**
 * The Chart's part of devhq's one script (src/web/assets/devhq.js), in the
 * fake browser of tests/fake-dom.ts, on the Chart's own markup: a form
 * posted in place with its toast and Undo (C3); a refusal beside its field
 * that keeps what he typed across live updates (A7); drag and drop as the
 * same moves as the rows' own forms, each with what the row showed; and the
 * region held while a drag or a post is out (F8).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { chart } from "../src/core/chart";
import type { TicketFact } from "../src/core/facts";
import { sessionsOf } from "../src/core/sessions";
import { CHART_SAID, chartAddress, chartSpecOf, rowsRegion } from "../src/web/chart";
import type { Frame } from "../src/web/view";
import { facts, ticket } from "./deck-fixtures";
import { loadPage, settle, type FakeElement, type Page } from "./fake-dom";

const FRAME: Frame = { service: { running: true }, canChange: true, machine: "devbox", waiting: 0 };
const SHELL = `<div class="toast" id="toast" role="status"></div><div class="sr" id="announce" aria-live="polite"></div><div class="banner stale" id="stale" role="status" hidden></div>`;

/** The Chart's region at `query`, as the server draws it: two projects, three tickets never moved, two in app and one in web; `over` changes a ticket, by id. */
function chartHtml(query: string, canChange = true, over: Record<number, Partial<TicketFact>> = {}): string {
  const f = facts({
    tickets: [
      ticket({ id: 1, project: "app", title: "One", status: "inbox", ...over[1] }),
      ticket({ id: 2, project: "app", title: "Two", status: "inbox", ...over[2] }),
      ticket({ id: 3, project: "web", title: "Three", status: "refined", ...over[3] }),
    ],
  });
  const spec = chartSpecOf(new URLSearchParams(query)).spec;
  return rowsRegion({
    chart: chart(f, sessionsOf(f), { prs: [], deps: [] }, { spec, views: [], projects: ["app", "web"] }),
    frame: { ...FRAME, canChange },
    now: f.now,
    gen: 1,
    savedId: null,
    from: null,
    here: chartAddress(spec),
    bad: null,
    gone: false,
    flash: null,
    refused: null,
  }).text;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const html = (body: string) => new Response(body, { status: 200, headers: { "content-type": "text/html" } });

function load(query: string, canChange = true): Page {
  return loadPage(`${SHELL}${chartHtml(query, canChange)}`, { search: query ? `?${query}` : "" });
}

const row = (page: Page, slug: string) => page.doc.querySelector(`[data-slug="${slug}"]`)!;
const region = (page: Page) => page.doc.querySelector(".chart-rows")!;
const posts = (page: Page) => page.fetches.filter((f) => f.init?.method === "POST");
const bodyOf = (f: Page["fetches"][number]) => Object.fromEntries(new URLSearchParams(String(f.init!.body)));

/** A drag of `item` dropped on `target`, at `y` against its box. */
function dragTo(page: Page, item: FakeElement, target: FakeElement, y = 0) {
  const dataTransfer = { setData: () => {}, effectAllowed: "", dropEffect: "" };
  page.doc.dispatch("dragstart", item, { dataTransfer } as never);
  const over = page.doc.dispatch("dragover", target, { dataTransfer, clientY: y } as never);
  const drop = page.doc.dispatch("drop", target, { dataTransfer, clientY: y } as never);
  page.doc.dispatch("dragend", item);
  return { over, drop };
}

describe("the Chart's forms, in place (C3, A7)", () => {
  test("the script marks the page, so Set and Apply go and the drag's words show; rows he can change can be dragged, their links not", () => {
    const page = load("");
    expect(page.doc.documentElement.classList.contains("js-on")).toBe(true);
    expect(row(page, "acme-1").getAttribute("draggable")).toBe("true");
    expect(row(page, "acme-1").querySelector("a.open")!.getAttribute("draggable")).toBe("false");
    const unpaired = load("", false);
    expect(row(unpaired, "acme-1").hasAttribute("draggable")).toBe(false);
  });

  test("a status chosen posts at once with what the row showed, toasts with Undo, and reads the Chart again", async () => {
    const page = load("");
    const select = row(page, "acme-1").querySelector('select[name="status"]')!;
    select.value = "done";
    page.doc.dispatch("change", select);
    const [sent] = posts(page);
    expect(sent.url).toBe("/chart/t/acme-1/status");
    expect(sent.init!.headers).toEqual({ accept: "application/json" });
    expect(bodyOf(sent)).toEqual({ was: "inbox", back: "/chart?group=project", status: "done" });
    sent.answer(json({ ok: true, toast: "Moved acme-1 to Done.", undo: "/chart/undo/9" }));
    await settle();
    const toast = page.doc.getElementById("toast")!;
    expect(toast.textContent).toContain("Moved acme-1 to Done.");
    expect(toast.querySelector("form[data-undo]")!.getAttribute("action")).toBe("/chart/undo/9");
    expect(page.fetches.at(-1)!.url).toBe("/region/chart.rows");
  });

  test("a refused title keeps what he typed with why beside the field, takes the title there now as its was, and keeps both through a live update", async () => {
    const page = load("");
    const form = row(page, "acme-1").querySelector('form[action="/chart/t/acme-1/title"]')!;
    form.querySelector('input[name="value"]')!.value = "My title";
    page.doc.dispatch("input", form.querySelector('input[name="value"]')!);
    page.doc.dispatch("submit", form);
    expect(bodyOf(posts(page)[0])).toMatchObject({ value: "My title", was: "One" });
    posts(page)[0].answer(json({ ok: false, error: { code: "TICKET_CHANGED", message: 'acme-1 changed since you looked: its title is "Other" now, not "One". Nothing was saved.', field: "value", was: "Other" } }, 409));
    await settle();
    const err = form.querySelector(".err")!;
    expect(err.textContent).toContain("changed since you looked");
    expect(form.querySelector('input[name="value"]')!.getAttribute("aria-describedby")).toBe(err.id);
    expect(form.closest("details")!.hasAttribute("open")).toBe(true);
    // The title there now, as the refusal says: the next press is made on it.
    expect(form.querySelector('input[name="was"]')!.value).toBe("Other");
    // A live update waits while he holds what he typed: the form, what he typed and why stay.
    page.stream.emit("region", "chart.rows");
    page.fetches.at(-1)!.answer(html(chartHtml("", true, { 1: { title: "Other" } })));
    await settle();
    page.advance(1);
    await settle();
    expect(page.doc.contains(form)).toBe(true);
    expect(form.querySelector('input[name="value"]')!.value).toBe("My title");
    expect(form.querySelector(".err")!.textContent).toContain("changed since you looked");
    page.doc.dispatch("submit", form);
    expect(bodyOf(posts(page)[1])).toMatchObject({ value: "My title", was: "Other" });
  });
  test("a status chosen with the keyboard posts once he stops on one, with the status the row showed; then the row shows the new one", async () => {
    const page = load("");
    const select = row(page, "acme-1").querySelector('select[name="status"]')!;
    for (const to of ["refined", "in_progress"]) {
      page.doc.dispatch("keydown", select);
      select.value = to;
      page.doc.dispatch("change", select);
    }
    expect(posts(page)).toEqual([]);
    page.advance(1000);
    expect(posts(page).map(bodyOf)).toEqual([{ was: "inbox", back: "/chart?group=project", status: "in_progress" }]);
    posts(page)[0].answer(json({ ok: true, toast: "Moved acme-1 to in progress.", undo: "/chart/undo/3" }));
    await settle();
    expect(select.closest("form")!.querySelector('input[name="was"]')!.value).toBe("in_progress");
  });

  test("a ticket made from an add row empties its field, so a second Enter doesn't make it again", async () => {
    const page = load("");
    const form = page.doc.querySelector('form.add-f')!;
    form.querySelector('input[name="title"]')!.value = "Pantry import";
    page.doc.dispatch("submit", form);
    // The add row of the first project's group: it starts in that project.
    expect(bodyOf(posts(page)[0])).toMatchObject({ title: "Pantry import", status: "inbox", project: "app" });
    expect(bodyOf(posts(page)[0])).not.toHaveProperty("voyage");
    posts(page)[0].answer(json({ ok: true, toast: "Made acme-4.", undo: "/chart/undo/5" }));
    await settle();
    expect(form.querySelector('input[name="title"]')!.value).toBe("");
  });
});

describe("a Chart address keeps its view (the r9a review's 1, C7)", () => {
  test("/chart?harness=… keeps every filter through the page load and the live update after it; only what an action said leaves the address", async () => {
    const query = "status=refined&harness=claude";
    const page = loadPage(`${SHELL}${chartHtml(query)}`, { pathname: "/chart", search: `?${query}&done=chart&event=4&sig=abcdefghijklmnop`, body: { "data-said": CHART_SAID.join(" ") } });
    expect(page.address()).toBe(`/chart?${query}`);
    page.stream.emit("region", "chart.rows");
    expect(page.fetches.at(-1)!.url).toBe(`/region/chart.rows?${query}`);
  });
});

describe("live updates (F8, M4)", () => {
  test("F8: while a field in the Chart has focus a live update waits, and goes in when it is left", async () => {
    const page = load("");
    const first = region(page);
    const input = row(page, "acme-2").querySelector('input[name="value"]')!;
    input.focus();
    page.stream.emit("region", "chart.rows");
    page.fetches.at(-1)!.answer(html(chartHtml("").replace(">Two</a>", ">Two, renamed</a>")));
    await settle();
    expect(page.doc.contains(first)).toBe(true);
    page.doc.body.focus();
    page.doc.dispatch("focusout", input);
    page.advance(1);
    await settle();
    expect(page.doc.contains(first)).toBe(false);
    expect(row(page, "acme-2").querySelector("a.open")!.textContent).toBe("Two, renamed");
  });

  test("for 5 s after a pointer comes over the rows a live update waits, then goes in; after his own change, nothing waits", async () => {
    const page = load("");
    const first = region(page);
    page.doc.dispatch("pointerover", row(page, "acme-1"));
    expect(first.hasAttribute("data-held")).toBe(true);
    page.stream.emit("region", "chart.rows");
    page.fetches.at(-1)!.answer(html(chartHtml("").replace(">One</a>", ">One, renamed</a>")));
    await settle();
    expect(page.doc.contains(first)).toBe(true);
    page.advance(5010);
    await settle();
    expect(page.doc.contains(first)).toBe(false);
    expect(row(page, "acme-1").querySelector("a.open")!.textContent).toBe("One, renamed");
    // His Undo: what it puts back isn't held, though the pointer comes over the rows again.
    page.doc.dispatch("pointerout", row(page, "acme-1"));
    const undo = page.doc.createElement("form");
    undo.setAttribute("data-undo", "");
    page.doc.dispatch("submit", undo);
    page.doc.dispatch("pointerover", row(page, "acme-2"));
    expect(region(page).hasAttribute("data-held")).toBe(false);
  });
});

describe("drag and drop (2.2, C3)", () => {
  test("across a table's status groups: ticket.status with the status it showed; the region is held until the answer, then read again", async () => {
    const page = load("group=status");
    const item = row(page, "acme-1");
    const ready = page.doc.querySelector('[data-group="status:refined"]')!;
    const dataTransfer = { setData: () => {}, effectAllowed: "", dropEffect: "" };
    page.doc.dispatch("dragstart", item, { dataTransfer } as never);
    expect(region(page).hasAttribute("data-held")).toBe(true);
    expect(page.doc.dispatch("dragover", ready, { dataTransfer } as never).defaultPrevented).toBe(true);
    page.doc.dispatch("drop", ready, { dataTransfer } as never);
    page.doc.dispatch("dragend", item);
    const [sent] = posts(page);
    expect(sent.url).toBe("/chart/t/acme-1/status");
    expect(bodyOf(sent)).toEqual({ status: "refined", was: "inbox" });
    // Moved at once, into the group it was dropped on; held while the post is out.
    expect(ready.contains(item)).toBe(true);
    expect(region(page).hasAttribute("data-held")).toBe(true);
    sent.answer(json({ ok: true, toast: "Moved acme-1 to Ready.", undo: "/chart/undo/4" }));
    await settle();
    expect(region(page).hasAttribute("data-held")).toBe(false);
    // Read again at the view's own address.
    expect(page.fetches.at(-1)!.url).toBe("/region/chart.rows?group=status");
  });

  test("within a group sorted by his order: ticket.rank before the row it lands on, with both places as they showed", async () => {
    const page = load("sort=rank");
    const one = row(page, "acme-1");
    const two = row(page, "acme-2");
    one.rect = { top: 0, height: 40 };
    two.rect = { top: 40, height: 40 };
    dragTo(page, two, one, 10);
    const [sent] = posts(page);
    expect(sent.url).toBe("/chart/t/acme-2/rank");
    expect(bodyOf(sent)).toEqual({ before: "acme-1", was: "none", "anchor-was": "none" });
    expect(two.nextElementSibling).toBe(one);
  });

  test("refused, the row goes back where it was with why beneath it, and says so again after the live update", async () => {
    const page = load("sort=rank");
    const one = row(page, "acme-1");
    const two = row(page, "acme-2");
    one.rect = { top: 0, height: 40 };
    dragTo(page, two, one, 10);
    posts(page)[0].answer(json({ ok: false, error: { code: "TICKET_CHANGED", message: "acme-1 was moved since you looked. Nothing was saved.", field: "before" } }, 409));
    await settle();
    expect(one.nextElementSibling).toBe(two);
    expect(two.querySelector(".err")!.textContent).toBe("acme-1 was moved since you looked. Nothing was saved.");
    page.fetches.at(-1)!.answer(html(chartHtml("sort=rank")));
    await settle();
    expect(row(page, "acme-2").querySelector(".err")!.textContent).toBe("acme-1 was moved since you looked. Nothing was saved.");
  });

  test("a move the view doesn't allow is no drop: within a group not sorted by his order, or across projects, sorted by his order or not", () => {
    const page = load("");
    const one = row(page, "acme-1");
    expect(dragTo(page, row(page, "acme-2"), one).over.defaultPrevented).toBe(false);
    // A ticket's project is fixed: web's row dropped on app's group is no move.
    expect(dragTo(page, row(page, "acme-3"), page.doc.querySelector('[data-group="project:app"]')!).over.defaultPrevented).toBe(false);
    const ranked = load("sort=rank");
    expect(dragTo(ranked, row(ranked, "acme-3"), row(ranked, "acme-1")).over.defaultPrevented).toBe(false);
    expect(posts(page).length + posts(ranked).length).toBe(0);
  });

  test("across a board's columns: ticket.status with the status it showed", () => {
    const page = load("kind=board");
    dragTo(page, row(page, "acme-3"), page.doc.querySelector('[data-group="status:in_review"]')!);
    expect(bodyOf(posts(page)[0])).toEqual({ status: "in_review", was: "refined" });
    expect(posts(page)[0].url).toBe("/chart/t/acme-3/status");
  });
});

describe("the S4-F review: what the script keeps and sends", () => {
  const CSS = readFileSync(join(import.meta.dir, "../src/web/assets/devhq.css"), "utf8");
  /** A live update brought by the stream, with `body` as the region; then whatever it waits for. */
  async function liveUpdate(page: Page, body = chartHtml("")) {
    page.stream.emit("region", "chart.rows");
    page.fetches.at(-1)!.answer(html(body));
    await settle();
    page.advance(1);
    await settle();
  }
  const titleForm = (page: Page, slug: string) => page.doc.querySelector(`form[action="/chart/t/${slug}/title"]`)!;
  const statusOf = (page: Page, slug: string) => row(page, slug).querySelector('select[name="status"]')!;
  const wasOf = (form: FakeElement) => form.querySelector('input[name="was"]')!.value;
  const changed = (message: string, field: string, was: string) => json({ ok: false, error: { code: "TICKET_CHANGED", message, field, was } }, 409);

  test("2: what he typed holds the Chart after focus leaves it for its button, until he posts it or puts it back", async () => {
    const page = load("");
    const first = region(page);
    const input = titleForm(page, "acme-1").querySelector('input[name="value"]')!;
    input.focus();
    input.value = "Fix billing race";
    page.doc.dispatch("input", input);
    titleForm(page, "acme-1").querySelector("button")!.focus();
    page.doc.dispatch("focusout", input);
    await liveUpdate(page, chartHtml("").replace(">Two</a>", ">Two, renamed</a>"));
    expect(page.doc.contains(first)).toBe(true);
    expect(input.value).toBe("Fix billing race");
    // Put back as the page drew it: nothing of his is left to lose, and the update goes in.
    input.value = "One";
    page.doc.dispatch("input", input);
    page.advance(1);
    await settle();
    expect(page.doc.contains(first)).toBe(false);
    expect(row(page, "acme-2").querySelector("a.open")!.textContent).toBe("Two, renamed");
  });

  test("2: boxes ticked in + Filter and a title in an add row hold it too; the add row's post lets it go", async () => {
    const page = load("");
    const first = region(page);
    const box = page.doc.querySelector('.vf input[name="status"][value="done"]')!;
    box.checked = true;
    page.doc.dispatch("change", box);
    await liveUpdate(page);
    expect(page.doc.contains(first)).toBe(true);
    expect(box.checked).toBe(true);
    box.checked = false;
    page.doc.dispatch("change", box);
    const add = page.doc.querySelector("form.add-f")!;
    add.querySelector('input[name="title"]')!.value = "Pantry import";
    page.doc.dispatch("input", add.querySelector('input[name="title"]')!);
    page.advance(1);
    await settle();
    expect(page.doc.contains(first)).toBe(true);
    page.doc.dispatch("submit", add);
    posts(page)[0].answer(json({ ok: true, toast: "Made acme-4.", undo: null }));
    await settle();
    page.fetches.at(-1)!.answer(html(chartHtml("")));
    await settle();
    page.advance(1);
    await settle();
    expect(page.doc.contains(first)).toBe(false);
  });

  test("12: a fold he shuts lets go of what it held: its refusal and what he typed go, and no live update opens it again", async () => {
    const page = load("");
    const form = titleForm(page, "acme-1");
    const input = form.querySelector('input[name="value"]')!;
    input.value = "Mine";
    page.doc.dispatch("input", input);
    page.doc.dispatch("submit", form);
    posts(page)[0].answer(changed('acme-1 changed since you looked: its title is "Other" now, not "One". Nothing was saved.', "value", "Other"));
    await settle();
    const fold = form.closest("details")!;
    expect(fold.hasAttribute("open")).toBe(true);
    fold.removeAttribute("open");
    page.doc.dispatch("toggle", fold);
    expect(form.querySelector(".err")).toBeNull();
    expect(input.value).toBe("One");
    await liveUpdate(page, chartHtml("", true, { 1: { title: "Other" } }));
    const again = page.doc.querySelector('[data-key="ed-acme-1"]')!;
    expect(again.hasAttribute("open")).toBe(false);
    expect(again.querySelector(".err")).toBeNull();
    expect(again.querySelector('input[name="value"]')!.value).toBe("Other");
  });

  test("3: a status chosen while the last one is posting goes once that lands, on the status it set", async () => {
    const page = load("");
    const select = statusOf(page, "acme-1");
    select.value = "in_progress";
    page.doc.dispatch("change", select);
    select.value = "done";
    page.doc.dispatch("change", select);
    expect(posts(page).map(bodyOf)).toEqual([{ was: "inbox", back: "/chart?group=project", status: "in_progress" }]);
    posts(page)[0].answer(json({ ok: true, toast: "Moved acme-1 to In progress.", undo: null }));
    await settle();
    expect(posts(page).map(bodyOf)[1]).toEqual({ was: "in_progress", back: "/chart?group=project", status: "done" });
    posts(page)[1].answer(json({ ok: true, toast: "Moved acme-1 to Done.", undo: null }));
    await settle();
    expect(wasOf(select.closest("form")!)).toBe("done");
  });

  test("4: a refused status brings Set back, and choosing the status it has now clears the refusal", async () => {
    const page = load("");
    const select = statusOf(page, "acme-1");
    const form = select.closest("form")!;
    select.value = "done";
    page.doc.dispatch("change", select);
    posts(page)[0].answer(changed('acme-1 changed since you looked: its status is "in_progress" now, not "inbox". Nothing was saved.', "status", "in_progress"));
    await settle();
    // Whatever the page reads again says the same.
    for (const f of page.fetches.filter((x) => x.url.startsWith("/region/"))) f.answer(html(chartHtml("", true, { 1: { status: "in_progress" } })));
    await settle();
    expect(form.classList.contains("refused")).toBe(true);
    expect(CSS).toContain(".js-on .st:not(.refused) .set");
    page.doc.dispatch("keydown", select);
    select.value = "in_progress";
    page.doc.dispatch("change", select);
    page.advance(1000);
    await settle();
    expect(posts(page).map(bodyOf)[1]).toEqual({ was: "in_progress", back: "/chart?group=project", status: "in_progress" });
    posts(page)[1].answer(json({ ok: true, toast: "Nothing changed.", undo: null }));
    await settle();
    expect(form.querySelector(".err")).toBeNull();
    expect(form.classList.contains("refused")).toBe(false);
  });

  test("5: a drag refused, its row gone from the view the refresh brings: the toast says why", async () => {
    const page = load("sort=rank");
    row(page, "acme-1").rect = { top: 0, height: 40 };
    dragTo(page, row(page, "acme-2"), row(page, "acme-1"), 10);
    posts(page)[0].answer(json({ ok: false, error: { code: "TICKET_CHANGED", message: "acme-1 was moved since you looked. Nothing was saved.", field: "before" } }, 409));
    await settle();
    page.fetches.at(-1)!.answer(html(chartHtml("sort=rank&project=web")));
    await settle();
    page.advance(1);
    await settle();
    expect(page.doc.getElementById("toast")!.textContent).toContain("acme-1 was moved since you looked.");
  });

  test("5: a refused edit holds its form though a live update no longer has its ticket; it takes what the field holds now", async () => {
    const page = load("");
    const form = titleForm(page, "acme-1");
    const input = form.querySelector('input[name="value"]')!;
    input.value = "Mine";
    page.doc.dispatch("input", input);
    page.doc.dispatch("submit", form);
    posts(page)[0].answer(changed('acme-1 changed since you looked: its title is "Other" now, not "One". Nothing was saved.', "value", "Other"));
    await settle();
    expect(wasOf(form)).toBe("Other");
    await liveUpdate(page, chartHtml("project=web"));
    expect(page.doc.contains(form)).toBe(true);
    expect(input.value).toBe("Mine");
    expect(form.querySelector(".err")!.textContent).toContain("changed since you looked");
  });

  test("6: a title saved while its field has focus takes what it saved as its was, so the next save is made on it", async () => {
    const page = load("");
    const form = titleForm(page, "acme-1");
    const input = form.querySelector('input[name="value"]')!;
    input.focus();
    input.value = "New 1";
    page.doc.dispatch("input", input);
    page.doc.dispatch("submit", form);
    posts(page)[0].answer(json({ ok: true, toast: "Renamed acme-1.", undo: null }));
    await settle();
    expect(wasOf(form)).toBe("New 1");
    input.value = "New 2";
    page.doc.dispatch("input", input);
    page.doc.dispatch("submit", form);
    expect(bodyOf(posts(page)[1])).toMatchObject({ value: "New 2", was: "New 1" });
  });

  test("7: no drag starts while a move is posting; once it lands, the next is made on where it put the row", async () => {
    const page = load("kind=board");
    const three = row(page, "acme-3");
    const column = (s: string) => page.doc.querySelector(`[data-group="status:${s}"]`)!;
    dragTo(page, three, column("in_review"));
    const dataTransfer = { setData: () => {}, effectAllowed: "", dropEffect: "" };
    expect(page.doc.dispatch("dragstart", three, { dataTransfer } as never).defaultPrevented).toBe(true);
    dragTo(page, three, column("done"));
    expect(posts(page).map(bodyOf)).toEqual([{ status: "in_review", was: "refined" }]);
    posts(page)[0].answer(json({ ok: true, toast: "Moved acme-3 to In review.", undo: null }));
    await settle();
    dragTo(page, three, column("done"));
    expect(bodyOf(posts(page)[1])).toEqual({ status: "done", was: "in_review" });
  });

  test("7: a row placed by a drag that landed is placed again with its new place, not the one the page drew", async () => {
    const page = load("sort=rank&group=none");
    const [one, two, three] = ["acme-1", "acme-2", "acme-3"].map((s) => row(page, s));
    two.rect = { top: 40, height: 40 };
    dragTo(page, one, two, 70);
    expect(bodyOf(posts(page)[0])).toEqual({ after: "acme-2", was: "none", "anchor-was": "none" });
    posts(page)[0].answer(json({ ok: true, toast: "Moved acme-1.", undo: null, result: { ticket: "acme-1", after: "acme-2", rank: 2.5, changed: true } }));
    await settle();
    two.rect = { top: 0, height: 40 };
    one.rect = { top: 40, height: 40 };
    three.rect = { top: 80, height: 40 };
    dragTo(page, three, one, 45);
    expect(bodyOf(posts(page)[1])).toEqual({ before: "acme-1", was: "none", "anchor-was": "2.5" });
  });

  test("8: a row dropped on itself stays where it is: nothing is sent", () => {
    const page = load("sort=rank&group=none");
    const one = row(page, "acme-1");
    one.rect = { top: 0, height: 40 };
    for (const y of [10, 30]) expect(dragTo(page, one, one, y).over.defaultPrevented).toBe(false);
    expect(posts(page)).toEqual([]);
  });

  test("11: with the Status column hidden, rows still drag", () => {
    const page = load("cols=slug,title,agent&sort=rank");
    expect(row(page, "acme-1").getAttribute("draggable")).toBe("true");
  });

  test("13: no card is dragged into Archived: archiving takes a reason, on its page", () => {
    const page = load("kind=board&status=inbox,archived");
    expect(dragTo(page, row(page, "acme-1"), page.doc.querySelector('[data-group="status:archived"]')!).over.defaultPrevented).toBe(false);
    expect(posts(page)).toEqual([]);
  });
});

describe("F12: the hold shows itself (round 9 M1)", () => {
  async function liveUpdate(page: Page, body = chartHtml("")) {
    page.stream.emit("region", "chart.rows");
    page.fetches.at(-1)!.answer(html(body));
    await settle();
    page.advance(1);
    await settle();
  }
  const titleOf = (page: Page, slug: string) => page.doc.querySelector(`form[action="/chart/t/${slug}/title"] input[name="value"]`)!;
  const type = (page: Page, input: FakeElement, value: string) => {
    input.value = value;
    page.doc.dispatch("input", input);
  };
  const line = (page: Page) => page.doc.querySelector(".holdline");

  test("a field holding what he typed wears his colour, with \"not saved\" beside its button; put back, both go", () => {
    const page = load("");
    const input = titleOf(page, "acme-1");
    type(page, input, "Fix billing race");
    expect(input.classList.contains("unsaved")).toBe(true);
    const note = input.closest("form")!.querySelector(".not-saved")!;
    expect(note.textContent).toBe("not saved");
    // Beside its button: right after Save.
    expect(input.closest("form")!.querySelector("button")!.nextElementSibling).toBe(note);
    // A box ticked in + Filter: its label wears it.
    const box = page.doc.querySelector('.vf input[name="status"][value="done"]')!;
    box.checked = true;
    page.doc.dispatch("change", box);
    expect(box.closest("label")!.classList.contains("unsaved")).toBe(true);
    type(page, input, "One");
    expect(input.classList.contains("unsaved")).toBe(false);
    expect(input.closest("form")!.querySelector(".not-saved")).toBeNull();
  });

  test("a hold that kept nothing back shows nothing; one that kept an update back 10 s shows the line over the rows, said once; Go to it opens the fold and focuses his field", async () => {
    const page = load("");
    const first = region(page);
    const input = titleOf(page, "acme-1");
    type(page, input, "Fix billing race");
    page.advance(30_000);
    expect(line(page)).toBeNull();
    // An update comes and is kept back: nothing shows for 10 s.
    await liveUpdate(page, chartHtml("").replace(">Two</a>", ">Two, renamed</a>"));
    expect(page.doc.contains(first)).toBe(true);
    page.advance(9_000);
    expect(line(page)).toBeNull();
    page.advance(1_100);
    const shown = line(page)!;
    expect(shown.textContent).toMatch(/^Not live while you edit\. Showing what was true at \d\d:\d\d\.Go to it$/);
    expect(shown.querySelector("time")!.getAttribute("datetime")).toMatch(/^\d{4}-\d\d-\d\dT/);
    // Pinned to the rows' top edge, inside the held region, laid over it: its wrapper is the region's first child.
    expect(first.firstElementChild!.classList.contains("holdline-at")).toBe(true);
    const polite = page.doc.getElementById("announce")!;
    expect(polite.textContent).toMatch(/^Not live while you edit\. Showing what was true at \d\d:\d\d\.$/);
    // Said once: another kept update, or more time, says nothing new and draws no second line.
    polite.textContent = "";
    await liveUpdate(page);
    page.advance(20_000);
    expect(polite.textContent).toBe("");
    expect(page.doc.querySelectorAll(".holdline")).toHaveLength(1);
    // Go to it: his field, its fold opened, the focus in it.
    const fold = input.closest("details")!;
    fold.open = false;
    page.doc.body.focus();
    shown.querySelector("[data-go-held]")!.click();
    expect(fold.open).toBe(true);
    expect(page.doc.activeElement).toBe(input);
  });

  test("it ends as now: put back, the kept update goes in and the line goes with the rows it lay over", async () => {
    const page = load("");
    const input = titleOf(page, "acme-1");
    type(page, input, "Fix billing race");
    await liveUpdate(page, chartHtml("").replace(">Two</a>", ">Two, renamed</a>"));
    page.advance(10_100);
    expect(line(page)).not.toBeNull();
    type(page, input, "One");
    page.doc.body.focus();
    page.doc.dispatch("focusout", input);
    page.advance(1);
    await settle();
    expect(line(page)).toBeNull();
    expect(row(page, "acme-2").querySelector("a.open")!.textContent).toBe("Two, renamed");
    // A new hold starts afresh: kept back again, the line comes again, said again.
    type(page, titleOf(page, "acme-1"), "Again");
    await liveUpdate(page);
    page.advance(10_100);
    expect(line(page)).not.toBeNull();
  });

  test("the r9a review's 7: an update a popover held past 10 s shows the line once he is back in his field", async () => {
    const page = loadPage(`${SHELL}<div popover id="pal"><input id="pal-q"></div>${chartHtml("")}`, { search: "" });
    const first = region(page);
    const input = titleOf(page, "acme-1");
    input.focus();
    page.doc.dispatch("focusin", input);
    // The palette opens over the page, the focus in its field; an update comes and is kept back.
    const pal = page.doc.getElementById("pal")!;
    pal.showPopover();
    page.doc.getElementById("pal-q")!.focus();
    page.doc.dispatch("focusin", page.doc.getElementById("pal-q")!);
    await liveUpdate(page, chartHtml("").replace(">Two</a>", ">Two, renamed</a>"));
    page.advance(10_100);
    // No line while he isn't editing on the Chart: he is in the palette.
    expect(line(page)).toBeNull();
    // Esc: the palette closes and the focus goes back to his field; the update is still held for it, so the line says so.
    pal.hidePopover();
    page.doc.dispatch("toggle", pal);
    input.focus();
    page.doc.dispatch("focusin", input);
    page.advance(1);
    await settle();
    expect(page.doc.contains(first)).toBe(true);
    expect(line(page)?.textContent).toMatch(/^Not live while you edit\./);
  });

  test("the r9a review's 8: the line leaves at once when he abandons his edit, though a pointer over the rows still holds them", async () => {
    const page = load("");
    const first = region(page);
    const input = titleOf(page, "acme-1");
    const fold = input.closest("details")!;
    fold.open = true;
    type(page, input, "Fix billing race");
    await liveUpdate(page, chartHtml("").replace(">Two</a>", ">Two, renamed</a>"));
    page.advance(10_100);
    expect(line(page)).not.toBeNull();
    // The pointer comes back over the rows, and he shuts the fold: his text is put back and nothing of his holds the rows.
    page.doc.dispatch("pointerover", row(page, "acme-1"));
    fold.open = false;
    page.doc.dispatch("toggle", fold);
    page.doc.body.focus();
    page.doc.dispatch("focusout", input);
    page.advance(1);
    await settle();
    expect(page.doc.contains(first)).toBe(true);
    expect(line(page)).toBeNull();
  });

  test("the r9a review's 8: Go to it, pressed while only the focus held the rows, goes back to his field and keeps them held", async () => {
    const page = load("");
    const first = region(page);
    const input = titleOf(page, "acme-1");
    input.focus();
    page.doc.dispatch("focusin", input);
    await liveUpdate(page, chartHtml("").replace(">Two</a>", ">Two, renamed</a>"));
    page.advance(10_100);
    const go = line(page)!.querySelector("[data-go-held]")!;
    // The press takes the focus from his field to the button before its click.
    go.focus();
    page.doc.dispatch("focusout", input);
    page.doc.dispatch("focusin", go);
    go.click();
    expect(page.doc.activeElement).toBe(input);
    page.advance(1);
    await settle();
    expect(page.doc.contains(first)).toBe(true);
    expect(line(page)).not.toBeNull();
  });

  test("a hold that isn't his editing (a pointer pressed on a row) draws no line, however long", async () => {
    const page = load("");
    const first = region(page);
    page.doc.dispatch("pointerdown", row(page, "acme-1").querySelector("a.open")!);
    await liveUpdate(page);
    page.advance(12_000);
    expect(page.doc.contains(first)).toBe(true);
    expect(line(page)).toBeNull();
  });
});

describe("Board card click-to-edit title (acme-174)", () => {
  test("clicking a board card title edits inline like Airtable: Enter submits through title form, Escape cancels", async () => {
    const page = load("kind=board");
    const card = row(page, "acme-1");
    const link = card.querySelector("a.open")!;
    // Click title -> opens inline textarea, disables card dragging
    const clickEv = page.doc.dispatch("click", link);
    expect(clickEv.defaultPrevented).toBe(true);
    const ta = card.querySelector("textarea.kc-inline-title")!;
    expect(ta).not.toBeNull();
    expect(ta.value).toBe("One");
    expect(link.hidden).toBe(true);
    expect(card.getAttribute("draggable")).toBe("false");

    // Escape cancels without posting
    ta.fire("keydown", { key: "Escape" });
    expect(card.querySelector("textarea.kc-inline-title")).toBeNull();
    expect(link.hidden).toBe(false);
    expect(card.getAttribute("draggable")).toBe("true");
    expect(page.fetches).toHaveLength(0);

    // Click again, change text, press Enter -> submits POST /chart/t/acme-1/title with was + value
    page.doc.dispatch("click", link);
    const ta2 = card.querySelector("textarea.kc-inline-title")!;
    ta2.value = "One, edited inline";
    ta2.fire("keydown", { key: "Enter" });
    expect(link.textContent).toBe("One, edited inline");
    expect(page.fetches).toHaveLength(1);
    expect(page.fetches[0].url).toBe("/chart/t/acme-1/title");
    const body = page.fetches[0].init!.body as URLSearchParams;
    expect(body.get("was")).toBe("One");
    expect(body.get("value")).toBe("One, edited inline");
  });
});

describe("Chart + Filter floating popover (acme-179)", () => {
  test("Escape closes open + Filter, returns focus to summary, resets unsaved filter choices, and yields to top-layer [popover]", () => {
    const page = loadPage(`${SHELL}<div popover id="pal"></div>${chartHtml("kind=board")}`, { search: "?kind=board" });
    const fold = page.doc.querySelector("details.filt")!;
    const summary = fold.querySelector("summary")!;
    const box = fold.querySelector('input[name="status"][value="done"]')!;

    fold.open = true;
    page.doc.dispatch("toggle", fold);
    box.checked = true;
    page.doc.dispatch("change", box);
    box.focus();

    // While a top-layer [popover] is open, Escape must not close + Filter behind it.
    const pal = page.doc.getElementById("pal")!;
    pal.showPopover();
    page.doc.dispatch("keydown", box, { key: "Escape" } as never);
    expect(fold.open).toBe(true);
    expect(box.checked).toBe(true);

    // Once the top-layer popover closes, Escape closes + Filter, restores focus to summary, and reverts uncommitted boxes.
    pal.hidePopover();
    const esc = page.doc.dispatch("keydown", box, { key: "Escape" } as never);
    expect(esc.defaultPrevented).toBe(true);
    expect(fold.open).toBe(false);
    expect(page.doc.activeElement).toBe(summary);
    expect(box.checked).toBe(false);
  });

  test("clicking outside + Filter dismisses it and reverts unsaved boxes; clicking inside keeps it open", () => {
    const page = load("kind=board");
    const fold = page.doc.querySelector("details.filt")!;
    const box = fold.querySelector('input[name="status"][value="done"]')!;
    const heading = page.doc.getElementById("h-chart")!;

    fold.open = true;
    page.doc.dispatch("toggle", fold);
    box.checked = true;
    page.doc.dispatch("change", box);

    // Clicking inside the popover keeps it open.
    page.doc.dispatch("click", box);
    expect(fold.open).toBe(true);
    expect(box.checked).toBe(true);

    // Clicking outside closes it and reverts uncommitted edits.
    page.doc.dispatch("click", heading);
    expect(fold.open).toBe(false);
    expect(box.checked).toBe(false);
  });

  test("opening + Filter clamps .filt-b horizontally inside .app when it would overflow the right edge", () => {
    const page = loadPage(`${SHELL}<div class="app">${chartHtml("kind=board")}</div>`, { search: "?kind=board", window: { innerWidth: 1280, innerHeight: 900 } });
    const app = page.doc.querySelector(".app")!;
    const fold = page.doc.querySelector("details.filt")!;
    const panel = fold.querySelector(".filt-b")!;
    app.getBoundingClientRect = () => ({ top: 28, bottom: 900, left: 190, right: 1090, width: 900, height: 872 });
    fold.getBoundingClientRect = () => ({ top: 234, bottom: 260, left: 760, right: 833, width: 73, height: 26 });
    panel.getBoundingClientRect = () => ({ top: 266, bottom: 766, left: 760, right: 1340, width: 580, height: 500 });

    fold.open = true;
    page.doc.dispatch("toggle", fold);
    // Right edge would be 1340 vs maxRight 1078 (1090 - 12), so panel shifts left by -262px.
    expect(panel.style.left).toBe("-262px");

    // Closing resets inline positioning.
    fold.open = false;
    page.doc.dispatch("toggle", fold);
    expect(panel.style.left).toBe("");
    expect(panel.style.maxHeight).toBe("");
  });
});

describe("Board column bottom + Add ticket (acme-180)", () => {
  test("bottom + Add ticket focuses title on open, submits with distinct form key, isolates refusals from header +, and stays last after drags", async () => {
    const page = load("kind=board&sort=rank");
    const inboxCol = page.doc.querySelector('[data-group="status:inbox"]')!;
    const cardsList = inboxCol.querySelector("ul.cards")!;
    const footLi = cardsList.querySelector("li.col-foot-add")!;
    const headFold = inboxCol.querySelector('.col-head details.col-add')!;
    const footFold = footLi.querySelector("details.col-add-foot")!;
    const footForm = footFold.querySelector("form.add-f")!;
    const footInput = footForm.querySelector('input[name="title"]')!;

    // Bottom add li is never draggable and stays at the end of ul.cards.
    expect(footLi.hasAttribute("draggable")).toBe(false);
    expect(cardsList.children.at(-1)).toBe(footLi);

    // Opening bottom disclosure focuses its title input.
    footFold.open = true;
    page.doc.dispatch("toggle", footFold);
    expect(page.doc.activeElement).toBe(footInput);

    // Refusal on bottom form attaches to bottom form only (not header +), and closing header + does not drop it.
    footInput.value = "Bad draft";
    page.doc.dispatch("input", footInput);
    page.doc.dispatch("submit", footForm);
    expect(bodyOf(posts(page)[0])).toMatchObject({ form: "add:foot:status:inbox", status: "inbox", title: "Bad draft" });
    posts(page)[0].answer(json({ ok: false, error: { code: "BAD", message: "Refused at foot.", field: "title" } }, 400));
    await settle();
    expect(footForm.querySelector(".err")?.textContent).toBe("Refused at foot.");
    expect(headFold.querySelector(".err")).toBeNull();

    // Closing the header disclosure leaves the bottom form's refusal and input intact.
    headFold.open = false;
    page.doc.dispatch("toggle", headFold);
    expect(footForm.querySelector(".err")?.textContent).toBe("Refused at foot.");
    expect(footInput.value).toBe("Bad draft");

    // Submitting a valid ticket from the bottom form clears the title input.
    footInput.value = "Bottom quick add";
    page.doc.dispatch("input", footInput);
    page.doc.dispatch("submit", footForm);
    expect(bodyOf(posts(page)[1])).toMatchObject({ form: "add:foot:status:inbox", status: "inbox", title: "Bottom quick add" });
    posts(page)[1].answer(json({ ok: true, toast: "Made acme-4.", undo: null }));
    await settle();
    expect(footInput.value).toBe("");

    // Dragging a card from Ready into To do inserts it BEFORE li.col-foot-add, keeping + Add ticket at the bottom.
    const three = row(page, "acme-3");
    dragTo(page, three, inboxCol);
    expect(cardsList.children.at(-1)).toBe(footLi);
    expect(cardsList.children.at(-2)).toBe(three);

    // Ranking a card inside To do by dropping onto li.col-foot-add ranks it after the last card while keeping li.col-foot-add last.
    posts(page)[2].answer(json({ ok: true, toast: "Moved acme-3 to To do.", undo: null }));
    await settle();
    const one = row(page, "acme-1");
    one.rect = { top: 0, height: 40 };
    row(page, "acme-2").rect = { top: 40, height: 40 };
    three.rect = { top: 80, height: 40 };
    dragTo(page, one, footLi, 140);
    expect(bodyOf(posts(page)[3])).toMatchObject({ after: "acme-3" });
    expect(cardsList.children.at(-1)).toBe(footLi);
    expect(cardsList.children.at(-2)).toBe(one);
  });
});
