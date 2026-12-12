/**
 * devhq's one script (src/web/assets/devhq.js) in a page made of the
 * fake browser in tests/fake-dom.ts: region swaps in the order they were
 * asked for, and an action's refusal in whatever shape the server gives it.
 */
import { describe, expect, test } from "bun:test";
import { loadPage, settle } from "./fake-dom";

const FRAME = `<div class="toast" id="toast" role="status"></div><div class="sr" id="announce" aria-live="polite"></div><div class="banner stale" id="stale" role="status" hidden></div>`;

const waiting = (count: number, text: string) => `<section class="waiting" data-region="deck.waiting" data-count="${count}"><p>${text}</p></section>`;
const html = (body: string) => new Response(body, { status: 200, headers: { "content-type": "text/html" } });

describe("region swaps (ui-spec 1.5)", () => {
  test("an older answer that arrives after a newer one is dropped: the page and its title keep the newer", async () => {
    const page = loadPage(`${FRAME}${waiting(1, "one waiting")}`);
    page.stream.emit("region", "deck.waiting");
    page.stream.emit("region", "deck.waiting");
    expect(page.fetches.map((f) => f.url)).toEqual(["/region/deck.waiting", "/region/deck.waiting"]);
    const [older, newer] = page.fetches;
    newer.answer(html(waiting(0, "all clear")));
    await settle();
    expect(page.doc.title).toBe("devhq");
    older.answer(html(waiting(1, "one waiting")));
    await settle();
    expect(page.doc.querySelector('[data-region="deck.waiting"]')!.textContent).toBe("all clear");
    expect(page.doc.title).toBe("devhq");
  });

  test("a region whose name a selector must escape is found and swapped", async () => {
    const odd = (text: string) => `<section class="waiting" data-region="run.a&quot;b.now"><p>${text}</p></section>`;
    const page = loadPage(`${FRAME}${odd("before")}`);
    page.stream.emit("region", 'run.a"b.now');
    page.fetches[0].answer(html(odd("after")));
    await settle();
    expect(page.doc.querySelector("section.waiting")!.textContent).toBe("after");
  });

  test("an older answer still lands when the newer one failed, and a later ask lands after both", async () => {
    const page = loadPage(`${FRAME}${waiting(1, "one waiting")}`);
    page.stream.emit("region", "deck.waiting");
    page.stream.emit("region", "deck.waiting");
    const [older, newer] = page.fetches;
    newer.fail(new Error("offline"));
    older.answer(html(waiting(2, "two waiting")));
    await settle();
    expect(page.doc.title).toBe("(2) devhq");
    page.stream.emit("region", "deck.waiting");
    page.fetches[2].answer(html(waiting(0, "all clear")));
    await settle();
    expect(page.doc.title).toBe("devhq");
  });
});

const card = `<section class="waiting" data-region="deck.waiting" data-count="1"><h2 id="h-wait">Waiting on you</h2><div class="sigs"><article class="sig finished" id="card-f" data-key="finished:1:2"><div class="sig-b"><h3>Roast-date badge</h3><div class="acts"><form method="post" action="/seen/devhq-1" data-clear="Seen"><input type="hidden" name="card" value="finished:1:2"><button type="submit" class="btn ghost">Mark seen</button></form></div></div></article></div></section>`;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const PAIR = "This device isn't paired. To pair it, run devhq pair on devbox.";

describe("the stale banner (ui-spec 1.4)", () => {
  test("holds no words until the stream has been quiet 30 s, then names the time the page was true at; heard again, it hides and holds none", async () => {
    const page = loadPage(`${FRAME}${waiting(0, "all clear")}`);
    const banner = page.doc.getElementById("stale")!;
    page.stream.emit("hello");
    page.advance(25_000);
    expect([banner.hidden, banner.textContent]).toEqual([true, ""]);
    page.advance(10_000);
    expect(banner.hidden).toBe(false);
    const at = banner.querySelector("time")!;
    const shown = new Date(at.getAttribute("datetime")!);
    const hhmm = [shown.getHours(), shown.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
    expect(at.textContent).toBe(hhmm);
    expect(banner.querySelector("p")!.textContent).toBe(`Not live. Showing what was true at ${hhmm}.`);
    expect(banner.querySelector("a")!.textContent).toBe("Reload");
    page.stream.emit("ping");
    expect([banner.hidden, banner.textContent]).toEqual([true, ""]);
    // Quiet again: said again, once.
    page.advance(35_000);
    expect(banner.querySelectorAll("p")).toHaveLength(1);
    expect(banner.hidden).toBe(false);
  });
});

describe("the title and the favicon (W14, W20)", () => {
  const ICONS = `<link rel="icon" type="image/png" href="/assets/mark.png?v=1" data-plain="/assets/mark.png?v=1" data-attention="/assets/mark-attention.png?v=2"><link rel="icon" type="image/svg+xml" href="/assets/mark.svg?v=3" data-plain="/assets/mark.svg?v=3" data-attention="/assets/mark-attention.svg?v=4">`;

  test("follow the count a swap brings, and are touched only when it changes (M1)", async () => {
    const page = loadPage(`${ICONS}${FRAME}${waiting(0, "all clear")}`);
    const links = page.doc.querySelectorAll('link[rel="icon"]');
    const sets: string[] = [];
    for (const link of links) {
      const set = link.setAttribute.bind(link);
      link.setAttribute = (n: string, v: string) => {
        if (n === "href") sets.push(v);
        set(n, v);
      };
    }
    const swap = async (n: number) => {
      page.stream.emit("region", "deck.waiting");
      page.fetches.at(-1)!.answer(html(waiting(n, `${n} waiting`)));
      await settle();
    };
    await swap(0);
    expect(sets).toEqual([]);
    await swap(2);
    expect([page.doc.title, links.map((l) => l.getAttribute("href"))]).toEqual(["(2) devhq", ["/assets/mark-attention.png?v=2", "/assets/mark-attention.svg?v=4"]]);
    await swap(3);
    expect(page.doc.title).toBe("(3) devhq");
    expect(sets).toEqual(["/assets/mark-attention.png?v=2", "/assets/mark-attention.svg?v=4"]);
    await swap(0);
    expect([page.doc.title, links.map((l) => l.getAttribute("href"))]).toEqual(["devhq", ["/assets/mark.png?v=1", "/assets/mark.svg?v=3"]]);
    expect(sets).toHaveLength(4);
  });

  test("W14: on a page about one session, its name follows the count", async () => {
    const page = loadPage(`${ICONS}${FRAME}${waiting(0, "all clear")}`, { body: { "data-title-name": "Weekly planner" } });
    page.stream.emit("region", "deck.waiting");
    page.fetches.at(-1)!.answer(html(waiting(3, "3 waiting")));
    await settle();
    expect(page.doc.title).toBe("(3) Weekly planner · devhq");
    page.stream.emit("region", "deck.waiting");
    page.fetches.at(-1)!.answer(html(waiting(0, "none")));
    await settle();
    expect(page.doc.title).toBe("Weekly planner · devhq");
  });
});

describe("an action's refusal (W11, ui-spec 1.4)", () => {
  test("refused by the guard ({reason, message}): the card comes back saying so, offers Pair this device, and the toast says it too", async () => {
    const page = loadPage(`${FRAME}${card}`);
    const form = page.doc.querySelector("form[data-clear]")!;
    expect(page.doc.dispatch("submit", form).defaultPrevented).toBe(true);
    page.fetches[0].answer(json(403, { reason: "not_paired", message: PAIR }));
    await settle();
    page.advance(1_000);
    const c = page.doc.querySelector(".sig")!;
    expect(c.hidden).toBe(false);
    expect(c.querySelector(".err")!.textContent).toBe(PAIR);
    expect(c.querySelector('a[href="/pair"]')!.textContent).toBe("Pair this device");
    expect(c.querySelector("form")).toBeNull();
    expect(page.doc.getElementById("toast")!.textContent).toBe(PAIR);
  });

  test("refused by a verb ({ok: false, error}): the reason beside the card, and the form stays to try again", async () => {
    const page = loadPage(`${FRAME}${card}`);
    page.doc.dispatch("submit", page.doc.querySelector("form[data-clear]")!);
    page.fetches[0].answer(json(409, { ok: false, error: { code: "NO_RUN", message: "No agent has run on devhq-1." } }));
    await settle();
    page.advance(1_000);
    const c = page.doc.querySelector(".sig")!;
    expect(c.querySelector(".err")!.textContent).toBe("No agent has run on devhq-1.");
    expect(c.querySelector("form[data-clear]")).not.toBeNull();
  });

  test("an undo the guard refuses says why in the toast", async () => {
    const page = loadPage(`${FRAME}${waiting(0, "all clear")}<div id="undo"><form method="post" action="/seen/9/undo" data-undo><button type="submit">Undo</button></form></div>`);
    page.doc.dispatch("submit", page.doc.querySelector("form[data-undo]")!);
    page.fetches[0].answer(json(403, { reason: "not_paired", message: PAIR }));
    await settle();
    expect(page.doc.getElementById("toast")!.textContent).toBe(PAIR);
  });
});


describe("a move that leaves devhq (W5, W11)", () => {
  const review = `<section class="waiting" data-region="deck.waiting" data-count="1"><h2 id="h-wait">Waiting on you</h2><div class="sigs"><article class="sig review" id="card-r" data-key="review:1:212"><div class="sig-b"><h3>Thin tickers</h3><div class="acts"><form method="post" action="/reviews/devhq-1/212/open" target="_blank" rel="noopener" data-clear="Read"><input type="hidden" name="card" value="review:1:212"><input type="hidden" name="to" value="review"><button type="submit" class="btn">Read the review</button></form></div></div></article></div></section>`;

  test("posts in its new tab as the browser does it; here the card is stamped Read, leaves, and the list is read again", async () => {
    const page = loadPage(`${FRAME}${review}`);
    const e = page.doc.dispatch("submit", page.doc.querySelector("form[data-clear]")!);
    expect(e.defaultPrevented).toBe(false);
    // The script makes no post of its own: the new tab's is the one.
    expect(page.fetches).toEqual([]);
    const c = page.doc.querySelector(".sig")!;
    expect([c.dataset.stamp, c.classList.contains("stamped")]).toEqual(["Read", true]);
    await settle();
    page.advance(2_000);
    await settle();
    expect(page.doc.querySelector(".sig")).toBeNull();
    expect(page.fetches.map((f) => f.url)).toContain("/region/deck.waiting");
  });
});

describe("Peek's screen: one read at a time (Codex F2 finding 1)", () => {
  const screen = (pending: boolean) =>
    `<section class="screen" id="screen" data-region="run.1.screen" data-on-demand${pending ? ' data-pending="7"' : ""}><div class="barline"><a class="end" href="/run/1" data-refresh="run.1.screen">read again</a></div><p class="none">${pending ? "Reading the screen." : "read"}</p></section>`;

  test("a screen still to come asks for the read the page started; read again while that is out adds nothing", async () => {
    const page = loadPage(`${FRAME}${screen(true)}`);
    expect(page.fetches.map((f) => f.url)).toEqual(["/region/run.1.screen?read=7"]);
    const link = page.doc.querySelector("a[data-refresh]")!;
    for (let i = 0; i < 10; i++) expect(page.doc.dispatch("click", link, { button: 0 }).defaultPrevented).toBe(true);
    expect(page.fetches.length).toBe(1);
    page.fetches[0].answer(html(screen(false)));
    await settle();
    page.advance(10);
    // Answered: read again reads once more, and only once while that one is out.
    const again = page.doc.querySelector("a[data-refresh]")!;
    page.doc.dispatch("click", again, { button: 0 });
    page.doc.dispatch("click", again, { button: 0 });
    expect(page.fetches.map((f) => f.url)).toEqual(["/region/run.1.screen?read=7", "/region/run.1.screen"]);
  });
});

describe("two presses: Peek's Stop (P3), Tidy's Remove (N3)", () => {
  const stop = `<section class="sec"><div class="pad"><form method="post" action="/stop/devhq-1" data-confirm="Press again to stop"><input type="hidden" name="run" value="4"><input type="hidden" name="token" value=""><button type="submit" class="btn ghost">Stop the agent</button></form></div></section>`;

  test("the first press asks the server for its token and arms the button with it, solid; a second within 10 s is the browser's own post; after 10 s it is unarmed, in outline", async () => {
    const page = loadPage(`${FRAME}${stop}`);
    const form = page.doc.querySelector("form[data-confirm]")!;
    const token = () => form.querySelector('input[name="token"]')!.getAttribute("value");
    const label = () => form.querySelector("button")!.textContent;
    const solid = () => !form.querySelector("button")!.classList.contains("ghost");

    expect(page.doc.dispatch("submit", form).defaultPrevented).toBe(true);
    // Pressed again while it asks: nothing more.
    expect(page.doc.dispatch("submit", form).defaultPrevented).toBe(true);
    expect(page.fetches.map((f) => [f.url, f.init?.method, (f.init?.headers as Record<string, string>).accept])).toEqual([["/stop/devhq-1", "POST", "application/json"]]);
    expect([token(), label()]).toEqual(["", "Stop the agent"]);
    page.fetches[0].answer(json(200, { ok: true, confirm: "4.99.sig" }));
    await settle();
    expect([token(), label(), solid()]).toEqual(["4.99.sig", "Press again to stop", true]);
    page.advance(9_500);
    expect(page.doc.dispatch("submit", form).defaultPrevented).toBe(false);
    expect(page.fetches).toHaveLength(1);
    page.advance(600);
    expect([token(), label(), solid()]).toEqual(["", "Stop the agent", false]);
    expect(page.doc.dispatch("submit", form).defaultPrevented).toBe(true);
  });

  const tidy = `<section class="waiting" data-region="deck.waiting" data-count="0"><details class="fold tidy" open><ul><li><p><span class="typed">old</span> in app is merged. Every commit is on a remote.</p><div class="acts"><form method="post" action="/workspaces/merged/41/remove" data-clear="Removed" data-confirm="Press again to remove"><input type="hidden" name="card" value="merged:41"><input type="hidden" name="token" value=""><button type="submit" class="btn ghost sm">Remove it</button></form></div><p class="from" data-also hidden></p></li></ul></details></section>`;

  test("Tidy's Remove: the first press arms it and names what else goes, removing nothing; the second posts with the token, toasts, and stamps the line Removed", async () => {
    const page = loadPage(`${FRAME}${tidy}`);
    const form = page.doc.querySelector("form[data-confirm]")!;
    const also = page.doc.querySelector("[data-also]")!;
    expect(page.doc.dispatch("submit", form).defaultPrevented).toBe(true);
    // One post, the first press's ask: nothing posted to remove it.
    expect(page.fetches).toHaveLength(1);
    page.fetches[0].answer(json(200, { ok: true, confirm: "-.99.sig", also: "NOTES.md and shots/ (2 files) go with it." }));
    await settle();
    expect([form.querySelector("button")!.textContent, form.querySelector("button")!.classList.contains("ghost")]).toEqual(["Press again to remove", false]);
    expect([also.hidden, also.textContent]).toEqual([false, "NOTES.md and shots/ (2 files) go with it."]);
    // The second press: posted in place, the token with it.
    expect(page.doc.dispatch("submit", form).defaultPrevented).toBe(true);
    expect(page.fetches).toHaveLength(2);
    expect([page.fetches[1].url, form.querySelector('input[name="token"]')!.getAttribute("value")]).toEqual(["/workspaces/merged/41/remove", "-.99.sig"]);
    page.fetches[1].answer(json(200, { ok: true, toast: "Workspace old removed. Its commits are all on a remote.", undo: null }));
    await settle();
    expect(page.doc.getElementById("toast")!.textContent).toBe("Workspace old removed. Its commits are all on a remote.");
    expect(page.doc.querySelector("li")!.dataset.stamp).toBe("Removed");
  });

  test("Tidy's Remove refused: the line stays, unarmed, the refusal beneath its fact and not in the toast; a refusal on the first press too", async () => {
    const page = loadPage(`${FRAME}${tidy}`);
    const form = page.doc.querySelector("form[data-confirm]")!;
    page.doc.dispatch("submit", form);
    page.fetches[0].answer(json(200, { ok: true, confirm: "-.99.sig", ms: 10_000 }));
    await settle();
    page.doc.dispatch("submit", form);
    page.fetches[1].answer(json(409, { ok: false, error: { code: "WORKSPACE_HAS_WORK", message: "Removing old would lose work." } }));
    await settle();
    const li = page.doc.querySelector("li")!;
    expect([li.dataset.stamp, form.dataset.armed, form.querySelector("button")!.textContent]).toEqual([undefined, undefined, "Remove it"]);
    const fact = li.querySelector(":scope > p")!;
    expect([fact.nextElementSibling!.className, fact.nextElementSibling!.textContent]).toEqual(["field-error", "Removing old would lose work."]);
    expect(page.doc.getElementById("toast")!.textContent).toBe("");
    // Pressed again and refused at once: still one refusal beneath it, the newest.
    page.doc.dispatch("submit", form);
    page.fetches[2].answer(json(409, { ok: false, error: { code: "NOT_MERGED", message: "That workspace isn't merged and waiting to be removed any more." } }));
    await settle();
    expect(li.querySelectorAll(".field-error").map((p) => p.textContent)).toEqual(["That workspace isn't merged and waiting to be removed any more."]);
  });

  test("Tidy's Remove refused: an update of its region still says the refusal beneath the line, until a press of it goes through", async () => {
    const page = loadPage(`${FRAME}${tidy}`);
    const form = () => page.doc.querySelector("form[data-confirm]")!;
    const said = () => page.doc.querySelectorAll(".tidy li .field-error").map((p) => p.textContent);
    const update = async () => {
      page.stream.emit("region", "deck.waiting");
      page.fetches.at(-1)!.answer(html(tidy));
      await settle();
    };
    page.doc.dispatch("submit", form());
    page.fetches[0].answer(json(200, { ok: true, confirm: "-.99.sig", ms: 10_000 }));
    await settle();
    page.doc.dispatch("submit", form());
    page.fetches[1].answer(json(409, { ok: false, error: { code: "WORKSPACE_HAS_WORK", message: "Removing old would lose work." } }));
    await settle();
    const before = form();
    await update();
    // The region was put in anew, and says it again.
    expect(form()).not.toBe(before);
    expect(said()).toEqual(["Removing old would lose work."]);
    // Pressed again, and it goes through: nothing is said of it any more.
    page.doc.dispatch("submit", form());
    page.fetches.at(-1)!.answer(json(200, { ok: true, confirm: "-.99.sig", ms: 10_000 }));
    await settle();
    page.doc.dispatch("submit", form());
    page.fetches.at(-1)!.answer(json(200, { ok: true, toast: "Workspace old removed. Its commits are all on a remote.", undo: null }));
    await settle();
    await update();
    expect(said()).toEqual([]);
  });

  test("Tidy's Remove refused, and the next update takes its line away: the refusal is said in the toast, once, as with scripts off", async () => {
    const page = loadPage(`${FRAME}${tidy}`);
    const form = page.doc.querySelector("form[data-confirm]")!;
    const toast = () => page.doc.getElementById("toast")!.textContent;
    page.doc.dispatch("submit", form);
    page.fetches[0].answer(json(200, { ok: true, confirm: "-.99.sig", ms: 10_000 }));
    await settle();
    page.doc.dispatch("submit", form);
    page.fetches[1].answer(json(409, { ok: false, error: { code: "NOT_MERGED", message: "old has commits since it merged." } }));
    await settle();
    expect(toast()).toBe("");
    // The poller's next pass ended the line: the region comes without it.
    const gone = '<section class="waiting" data-region="deck.waiting" data-count="0"></section>';
    page.stream.emit("region", "deck.waiting");
    page.fetches.at(-1)!.answer(html(gone));
    await settle();
    expect(page.doc.querySelector(".tidy")).toBeNull();
    expect(toast()).toBe("old has commits since it merged.");
    // Said once: a later update with the line back says nothing of it.
    page.doc.getElementById("toast")!.replaceChildren();
    page.stream.emit("region", "deck.waiting");
    page.fetches.at(-1)!.answer(html(tidy));
    await settle();
    expect([toast(), page.doc.querySelectorAll(".tidy li .field-error").length]).toEqual(["", 0]);
  });

  test("Tidy's Remove left armed: after 10 s it is unarmed, and what else goes is no longer said", async () => {
    const page = loadPage(`${FRAME}${tidy}`);
    const form = page.doc.querySelector("form[data-confirm]")!;
    page.doc.dispatch("submit", form);
    page.fetches[0].answer(json(200, { ok: true, confirm: "-.99.sig", also: "NOTES.md goes with it." }));
    await settle();
    page.advance(10_100);
    const also = page.doc.querySelector("[data-also]")!;
    expect([form.querySelector("button")!.textContent, also.hidden, also.textContent]).toEqual(["Remove it", true, ""]);
    expect(page.doc.dispatch("submit", form).defaultPrevented).toBe(true);
    expect(page.fetches).toHaveLength(2);
    expect(page.fetches[1].init!.headers).toEqual({ accept: "application/json" });
  });

  test("a second press the server asks again for (its token lapsed): armed once more with the new token, saying why, and not stamped Removed (Gemini G3)", async () => {
    const page = loadPage(`${FRAME}${tidy}`);
    const form = page.doc.querySelector("form[data-confirm]")!;
    page.doc.dispatch("submit", form);
    page.fetches[0].answer(json(200, { ok: true, confirm: "-.99.sig", ms: 10_000, also: "NOTES.md goes with it." }));
    await settle();
    page.doc.dispatch("submit", form);
    page.fetches[1].answer(json(200, { ok: true, confirm: "-.199.sig", ms: 10_000, also: "NOTES.md goes with it.", why: "That confirmation had lapsed (they last 10 s), so it asks again." }));
    await settle();
    const li = page.doc.querySelector("li")!;
    expect([li.dataset.stamp, li.classList.contains("stamped")]).toEqual([undefined, false]);
    expect([form.dataset.armed, form.querySelector('input[name="token"]')!.getAttribute("value"), form.querySelector("button")!.textContent]).toEqual(["1", "-.199.sig", "Press again to remove"]);
    expect(page.doc.getElementById("toast")!.textContent).toBe("That confirmation had lapsed (they last 10 s), so it asks again.");
    // Nothing was done, so nothing is read again.
    expect(page.fetches).toHaveLength(2);
    // Armed again, its next press posts the new token.
    page.doc.dispatch("submit", form);
    expect(page.fetches).toHaveLength(3);
  });

  test("it lapses when the server's token does: counted from when the first press was sent, not from when its answer came (Gemini G3)", async () => {
    const page = loadPage(`${FRAME}${stop}`);
    const form = page.doc.querySelector("form[data-confirm]")!;
    page.doc.dispatch("submit", form);
    // The answer takes 600 ms to come back: the token, issued meanwhile, has at most 10 s from when the press was sent.
    page.advance(600);
    page.fetches[0].answer(json(200, { ok: true, confirm: "4.99.sig", ms: 10_000 }));
    await settle();
    page.advance(9_350);
    expect(form.dataset.armed).toBe("1");
    page.advance(60);
    expect([form.dataset.armed, form.querySelector("button")!.textContent]).toEqual([undefined, "Stop the agent"]);
  });

  test("armed by the server, scripts having been off for the first press, it lapses when the server said, back to its own label (Gemini G3)", () => {
    const armedTidy = tidy
      .replace('data-confirm="Press again to remove"', 'data-confirm="Press again to remove" data-armed="1" data-armed-ms="4000" data-label="Remove it"')
      .replace('class="btn ghost sm">Remove it', 'class="btn sm">Press again to remove')
      .replace('name="token" value=""', 'name="token" value="-.99.sig"');
    const page = loadPage(`${FRAME}${armedTidy}`);
    const form = page.doc.querySelector("form[data-confirm]")!;
    page.advance(3_990);
    expect(form.dataset.armed).toBe("1");
    page.advance(20);
    expect([form.dataset.armed, form.querySelector("button")!.textContent, form.querySelector('input[name="token"]')!.getAttribute("value")]).toEqual([undefined, "Remove it", ""]);
  });

  test("a second press while it is out does nothing: one post, one toast (Gemini G4)", async () => {
    const page = loadPage(`${FRAME}${tidy}`);
    const form = page.doc.querySelector("form[data-confirm]")!;
    page.doc.dispatch("submit", form);
    page.fetches[0].answer(json(200, { ok: true, confirm: "-.99.sig", ms: 10_000 }));
    await settle();
    page.doc.dispatch("submit", form);
    expect(page.doc.dispatch("submit", form).defaultPrevented).toBe(true);
    expect(page.fetches).toHaveLength(2);
    page.fetches[1].answer(json(200, { ok: true, toast: "Workspace old removed. Its commits are all on a remote.", undo: null }));
    await settle();
    expect(page.doc.getElementById("toast")!.textContent).toBe("Workspace old removed. Its commits are all on a remote.");
  });

  test("a live update while it is armed waits until it disarms: the armed button and what else goes stay (Gemini G5)", async () => {
    const page = loadPage(`${FRAME}${tidy}`);
    const form = page.doc.querySelector("form[data-confirm]")!;
    page.doc.dispatch("submit", form);
    page.fetches[0].answer(json(200, { ok: true, confirm: "-.99.sig", ms: 10_000, also: "NOTES.md goes with it." }));
    await settle();
    page.stream.emit("region", "deck.waiting");
    page.fetches[1].answer(html(tidy.replace("old</span> in app", "old</span> in app, refreshed,")));
    await settle();
    page.advance(5_000);
    expect(page.doc.querySelector("form[data-confirm]")).toBe(form);
    expect([form.dataset.armed, page.doc.querySelector("[data-also]")!.textContent]).toEqual(["1", "NOTES.md goes with it."]);
    // Disarmed, the update goes in.
    page.advance(5_100);
    expect(page.doc.querySelector("li p")!.textContent).toBe("old in app, refreshed, is merged. Every commit is on a remote.");
  });

  test("refused (an unpaired device), it says why and stays unarmed; armed by the server, scripts having been off, it posts at once", async () => {
    const page = loadPage(`${FRAME}${stop}`);
    const form = page.doc.querySelector("form[data-confirm]")!;
    page.doc.dispatch("submit", form);
    page.fetches[0].answer(json(403, { reason: "not_paired", message: PAIR }));
    await settle();
    expect(page.doc.getElementById("toast")!.textContent).toBe(PAIR);
    expect(form.querySelector("button")!.textContent).toBe("Stop the agent");
    expect(page.doc.dispatch("submit", form).defaultPrevented).toBe(true);

    const armed = loadPage(`${FRAME}${stop.replace('data-confirm="Press again to stop"', 'data-confirm="Press again to stop" data-armed="1"')}`);
    expect(armed.doc.dispatch("submit", armed.doc.querySelector("form")!).defaultPrevented).toBe(false);
    expect(armed.fetches).toEqual([]);
  });
});

describe("Peek's screen re-reads itself (T2) and is never swapped while he holds it (T6)", () => {
  const head = (word: string) => `<div class="peek-head" id="peek-head" data-region="run.1.head" data-count="0"><p>${word}</p></div>`;
  const screen = (o: { sailing?: boolean; held?: boolean; text?: string } = {}) =>
    `<section class="screen" id="screen" data-region="run.1.screen" data-on-demand${o.sailing ? ' data-sailing="1"' : ""}${o.held ? " data-held" : ""}><div class="barline"><a class="end" href="/run/1" data-refresh="run.1.screen">read again</a></div><p class="none">${o.text ?? "read"}</p></section>`;
  const reads = (page: ReturnType<typeof loadPage>) => page.fetches.filter((f) => f.url.startsWith("/region/run.1.screen")).length;

  test("every 5 s while the agent sails and the page is in view, one read at a time; never while hidden; never for one not sailing", async () => {
    const page = loadPage(`${FRAME}${head("Sailing")}${screen({ sailing: true })}`);
    page.advance(4_999);
    expect(reads(page)).toBe(0);
    page.advance(1);
    expect(reads(page)).toBe(1);
    // Still out: the next tick asks for nothing beside it.
    page.advance(5_000);
    expect(reads(page)).toBe(1);
    page.fetches.at(-1)!.answer(html(screen({ sailing: true, text: "again" })));
    await settle();
    page.doc.visibilityState = "hidden";
    page.advance(10_000);
    expect(reads(page)).toBe(1);
    page.doc.visibilityState = "visible";
    page.advance(5_000);
    expect(reads(page)).toBe(2);
    const anchored = loadPage(`${FRAME}${head("Anchored")}${screen()}`);
    anchored.advance(20_000);
    expect(reads(anchored)).toBe(0);
  });

  test("its status changing (the head swapped) reads the screen again", async () => {
    const page = loadPage(`${FRAME}${head("Blocked")}${screen()}`);
    page.stream.emit("region", "run.1.head");
    page.fetches.at(-1)!.answer(html(head("Sailing")));
    await settle();
    expect(page.fetches.map((f) => f.url)).toEqual(["/region/run.1.head", "/region/run.1.screen"]);
  });

  test("while he holds the terminal, no read starts and none lands; let go, the one waiting is put in", async () => {
    const page = loadPage(`${FRAME}${head("Sailing")}${screen({ sailing: true })}`);
    page.doc.dispatch("click", page.doc.querySelector("a[data-refresh]")!, { button: 0 });
    page.doc.querySelector("section.screen")!.setAttribute("data-held", "");
    page.fetches.at(-1)!.answer(html(screen({ sailing: true, text: "fresh" })));
    await settle();
    expect(page.doc.querySelector("section.screen")!.textContent).toContain("read");
    page.advance(15_000);
    page.stream.emit("region", "run.1.head");
    page.fetches.at(-1)!.answer(html(head("Blocked")));
    await settle();
    expect(reads(page)).toBe(1);
    page.doc.querySelector("section.screen")!.removeAttribute("data-held");
    page.doc.dispatch("focusout", page.doc.body);
    page.advance(10);
    expect(page.doc.querySelector("section.screen")!.textContent).toContain("fresh");
  });

  test("the pane's script can ask for a fresh reading when he lets go (T5)", () => {
    const window: Record<string, unknown> = {};
    loadPage(`${FRAME}${screen()}`, { window });
    expect(typeof (window.devhq as { refresh?: unknown }).refresh).toBe("function");
  });
});

describe("Fleet's Launch across a live update (F8)", () => {
  const launch = (title: string, o: { first?: string; second?: boolean; codex?: boolean } = {}) =>
    `<section class="launch" data-region="fleet.launch"><form method="post" action="/fleet/launch" class="launch-form"><div class="field"><select name="ticket" required>${o.first ? `<option value="${o.first}" selected>${o.first} · Older</option>` : ""}<option value="a-1"${o.first ? "" : " selected"}>a-1 · ${title}</option>${
      o.second === false ? "" : '<option value="a-2">a-2 · Second</option>'
    }</select></div><div class="field"><select name="harness" required><option value="claude" selected>claude</option><option value="codex"${o.codex === false ? " disabled" : ""}>codex</option></select></div><div class="go"><button type="submit" class="btn">Start an agent</button></div></form></section>`;
  const value = (page: ReturnType<typeof loadPage>, name: string) => page.doc.querySelector(`select[name="${name}"]`)!.value;
  const choose = (page: ReturnType<typeof loadPage>, name: string, v: string) => {
    const s = page.doc.querySelector(`select[name="${name}"]`)!;
    s.value = v;
    page.doc.dispatch("change", s);
  };
  const swap = async (page: ReturnType<typeof loadPage>, body: string) => {
    page.stream.emit("region", "fleet.launch");
    page.fetches.at(-1)!.answer(html(body));
    await settle();
  };

  test("what he chose stays chosen when the form is swapped", async () => {
    const page = loadPage(`${FRAME}${launch("First")}`);
    choose(page, "ticket", "a-2");
    choose(page, "harness", "codex");
    await swap(page, launch("First, renamed"));
    expect(page.doc.querySelector('[data-region="fleet.launch"]')!.textContent).toContain("First, renamed");
    expect([value(page, "ticket"), value(page, "harness")]).toEqual(["a-2", "codex"]);
  });

  test("the ticket the form showed him stays, though he never touched it and an older one is ready now (S4-C review #4)", async () => {
    const page = loadPage(`${FRAME}${launch("First")}`);
    choose(page, "harness", "codex");
    await swap(page, launch("First", { first: "a-0" }));
    expect([value(page, "ticket"), value(page, "harness")]).toEqual(["a-1", "codex"]);
  });

  test("a choice no longer offered is never replaced by another: he is asked to choose again, and Start posts nothing until he has (S4-C review #4)", async () => {
    const page = loadPage(`${FRAME}${launch("First")}`);
    choose(page, "ticket", "a-2");
    choose(page, "harness", "codex");
    await swap(page, launch("First", { second: false, codex: false }));
    expect([value(page, "ticket"), value(page, "harness")]).toEqual(["", ""]);
    expect(page.doc.querySelector('[data-lost="ticket"]')!.textContent).toBe("a-2 isn't offered any more. Choose again.");
    expect(page.doc.querySelector('select[name="ticket"] option')!.textContent).toBe("Choose a ticket");
    expect(page.doc.dispatch("submit", page.doc.querySelector("form")!).defaultPrevented).toBe(true);
    expect(page.fetches.filter((f) => f.url === "/fleet/launch")).toEqual([]);
    // A second update asks still; his own choice puts it right.
    await swap(page, launch("First", { second: false, codex: false }));
    expect(value(page, "ticket")).toBe("");
    choose(page, "ticket", "a-1");
    expect(page.doc.querySelector('[data-lost="ticket"]')).toBeNull();
  });
});

describe("Fleet's Launch, posted by the script (S4-C review #3)", () => {
  const others = `<section class="fleet-fuel" data-region="fleet.fuel"></section><section class="piers" data-region="fleet.piers"></section>`;
  const launchOnly = `<section class="launch" data-region="fleet.launch"><form method="post" action="/fleet/launch" class="launch-form"><div class="field"><select name="ticket" required><option value="a-1" selected>a-1</option></select></div><div class="field"><select name="harness" required><option value="claude" selected>claude</option></select></div><div class="go"><button type="submit" class="btn">Start an agent</button><p class="dest">claude on devbox</p></div></form></section>`;
  const form = `${others}${launchOnly}`;
  const launches = (page: ReturnType<typeof loadPage>) => page.fetches.filter((f) => f.url === "/fleet/launch");

  test("pressed twice, it posts once, and the form isn't swapped while its post is out", async () => {
    const page = loadPage(`${FRAME}${form}`);
    const f = page.doc.querySelector("form")!;
    expect(page.doc.dispatch("submit", f).defaultPrevented).toBe(true);
    expect(page.doc.dispatch("submit", f).defaultPrevented).toBe(true);
    expect(launches(page)).toHaveLength(1);
    expect(f.dataset.posting).toBe("1");
    page.stream.emit("region", "fleet.launch");
    page.fetches.at(-1)!.answer(html(launchOnly.replace("a-1</option>", "a-1, swapped</option>")));
    await settle();
    expect(page.doc.querySelector("form")).toBe(f);
  });

  test("started: the toast says so, and Fleet's own regions are read again, not the Deck's", async () => {
    const page = loadPage(`${FRAME}${form}`);
    page.doc.dispatch("submit", page.doc.querySelector("form")!);
    launches(page)[0].answer(json(200, { ok: true, toast: "Started claude on a-1.", undo: null }));
    await settle();
    expect(page.doc.getElementById("toast")!.textContent).toBe("Started claude on a-1.");
    expect(page.fetches.map((x) => x.url).filter((u) => u.startsWith("/region/")).sort()).toEqual(["/region/fleet.fuel", "/region/fleet.launch", "/region/fleet.piers"]);
    // Another press on the form that started does nothing: the fresh one is on its way.
    page.doc.dispatch("submit", page.doc.querySelector("form")!);
    expect(launches(page)).toHaveLength(1);
  });

  test("refused: the reason stays beneath the form across a live update (a refused start writes events, so one follows), until he chooses again", async () => {
    const page = loadPage(`${FRAME}${form}`);
    page.doc.dispatch("submit", page.doc.querySelector("form")!);
    launches(page)[0].answer(json(409, { ok: false, error: { code: "MEMORY_LOW", message: "Not starting claude on a-1: only 500 MB free." } }));
    await settle();
    page.stream.emit("region", "fleet.launch");
    page.fetches.at(-1)!.answer(html(launchOnly));
    await settle();
    expect(page.doc.querySelector('.launch-form .err[role="alert"]')!.textContent).toBe("Not starting claude on a-1: only 500 MB free.");
    const s = page.doc.querySelector('select[name="harness"]')!;
    page.doc.dispatch("change", s);
    page.stream.emit("region", "fleet.launch");
    page.fetches.at(-1)!.answer(html(launchOnly));
    await settle();
    expect(page.doc.querySelector(".launch-form .err")).toBeNull();
  });

  test("refused: the reason beneath the form, his choices as they were; an unpaired device is offered pairing", async () => {
    const page = loadPage(`${FRAME}${form}`);
    page.doc.dispatch("submit", page.doc.querySelector("form")!);
    launches(page)[0].answer(json(409, { ok: false, error: { code: "MEMORY_LOW", message: "Not starting claude on a-1: only 500 MB free." } }));
    await settle();
    const f = page.doc.querySelector("form")!;
    expect(f.querySelector('.err[role="alert"]')!.textContent).toBe("Not starting claude on a-1: only 500 MB free.");
    expect(f.dataset.posting).toBeUndefined();
    page.doc.dispatch("submit", f);
    launches(page)[1].answer(json(403, { reason: "not_paired", message: PAIR }));
    await settle();
    expect(f.querySelectorAll(".err").map((e) => e.textContent)).toEqual([PAIR]);
    expect(f.querySelector('a[href="/pair"]')!.textContent).toBe("Pair this device");
    expect(f.querySelector('button[type="submit"]')).toBeNull();
  });
});

describe("what he typed holds its region, and lets it go once it is put back (F8, P0-1)", () => {
  const fields = (title: string, held = false) =>
    `<section class="sec" id="t-fields" data-region="ticket.x-1.fields"${held ? " data-held" : ""}><details class="edit" data-key="edit-title" open><summary>Edit</summary><form method="post" action="/t/x-1/edit"><input type="hidden" name="field" value="title"><input type="hidden" name="was" value="${title}"><input type="text" id="f-title" name="value" value="${title}"><button type="submit">Save</button></form></details></section>`;
  const region = (page: ReturnType<typeof loadPage>, name: string) => page.doc.querySelector(`[data-region="${name}"]`)!;
  /** He types `value` into `el`: its value, then the input event. */
  const type = (page: ReturnType<typeof loadPage>, el: ReturnType<typeof region>, value: string) => {
    el.value = value;
    page.doc.dispatch("input", el);
  };

  test("the Ticket page: what he typed holds its region past a live update; put back as drawn, it is let go and the update goes in", async () => {
    const page = loadPage(`${FRAME}${fields("Old")}`);
    type(page, page.doc.getElementById("f-title")!, "Mine");
    expect(region(page, "ticket.x-1.fields").hasAttribute("data-held")).toBe(true);
    page.stream.emit("region", "ticket.x-1.fields");
    page.fetches[0].answer(html(fields("Theirs")));
    await settle();
    expect(page.doc.getElementById("f-title")!.value).toBe("Mine");
    // Before P0-1 the hold never let go: the region stayed frozen until a reload.
    type(page, page.doc.getElementById("f-title")!, "Old");
    expect(region(page, "ticket.x-1.fields").hasAttribute("data-held")).toBe(false);
    page.advance(0);
    expect(page.doc.getElementById("f-title")!.value).toBe("Theirs");
    // What the update drew is what holds now.
    type(page, page.doc.getElementById("f-title")!, "Theirs, mine");
    expect(region(page, "ticket.x-1.fields").hasAttribute("data-held")).toBe(true);
    type(page, page.doc.getElementById("f-title")!, "Theirs");
    expect(region(page, "ticket.x-1.fields").hasAttribute("data-held")).toBe(false);
  });

  test("the Ticket page: a fold he shuts puts back what it held, and lets the region go", async () => {
    const page = loadPage(`${FRAME}${fields("Old")}`);
    type(page, page.doc.getElementById("f-title")!, "Mine");
    page.stream.emit("region", "ticket.x-1.fields");
    page.fetches[0].answer(html(fields("Theirs")));
    await settle();
    const fold = page.doc.querySelector("details.edit")!;
    fold.open = false;
    page.doc.dispatch("toggle", fold);
    expect(region(page, "ticket.x-1.fields").hasAttribute("data-held")).toBe(false);
    page.advance(0);
    expect(page.doc.getElementById("f-title")!.value).toBe("Theirs");
  });

  test("a region the server drew held (a refused post, his text in it) stays held, though he puts it back to what it drew", async () => {
    const page = loadPage(`${FRAME}${fields("Refused text", true)}`);
    type(page, page.doc.getElementById("f-title")!, "More");
    type(page, page.doc.getElementById("f-title")!, "Refused text");
    expect(region(page, "ticket.x-1.fields").hasAttribute("data-held")).toBe(true);
    page.stream.emit("region", "ticket.x-1.fields");
    page.fetches[0].answer(html(fields("Saved")));
    await settle();
    page.advance(10);
    expect(page.doc.getElementById("f-title")!.value).toBe("Refused text");
  });

  const track = (title: string) =>
    `<div class="contents" data-region="run.t1.now"><details class="fold track" id="track" data-key="fold-track" open><summary><b>Track it</b></summary><form method="post" action="/track/t1" class="track-form"><input type="text" id="track-title" name="title" value="${title}"><button type="submit">Track it</button></form></details><p>live: ${title}</p></div>`;

  test("Peek's Track it: what he typed survives a live update after he leaves the field; shut, the fold puts it back and the update goes in", async () => {
    const page = loadPage(`${FRAME}${track("")}`);
    const field = page.doc.getElementById("track-title")!;
    field.focus();
    type(page, field, "Plan the week");
    field.blur();
    page.doc.dispatch("focusout", field);
    page.stream.emit("region", "run.t1.now");
    page.fetches[0].answer(html(track("")));
    await settle();
    page.advance(10);
    expect(page.doc.getElementById("track-title")!.value).toBe("Plan the week");
    const fold = page.doc.getElementById("track")!;
    fold.open = false;
    page.doc.dispatch("toggle", fold);
    expect(page.doc.getElementById("track-title")!.value).toBe("");
    page.advance(0);
    expect(region(page, "run.t1.now").textContent).toContain("live: ");
    expect(region(page, "run.t1.now")).not.toBe(fold.parentNode);
  });

  const waiting = (fact: string, answer = "") =>
    `<section class="waiting" data-region="deck.waiting" data-count="0"><h2 id="h-wait">Waiting on you</h2><div class="sigs"></div><details class="fold tidy" open><ul><li><p>${fact}</p></li></ul></details><details class="fold prompt-reply" open><form method="post" action="/sessions/t1/respond" data-prompt-respond><input type="hidden" name="action" value="text"><input type="text" id="answer-t1" name="text" value="${answer}"><button type="submit">Send answer</button></form></details></section>`;

  test("a Blocked card's answer: what he typed holds the Deck's waiting region past a live update", async () => {
    const page = loadPage(`${FRAME}${waiting("1 workspace's folder is gone.")}`);
    type(page, page.doc.getElementById("answer-t1")!, "Use the other file");
    page.stream.emit("region", "deck.waiting");
    page.fetches[0].answer(html(waiting("1 workspace's folder is gone, still.")));
    await settle();
    page.advance(10);
    expect(page.doc.getElementById("answer-t1")!.value).toBe("Use the other file");
    expect(region(page, "deck.waiting").textContent).not.toContain("still");
  });

  test("an answer posted in place (a Blocked card's) lets its region go, so the read after it lands", async () => {
    const page = loadPage(`${FRAME}${waiting("1 workspace's folder is gone.")}`);
    type(page, page.doc.getElementById("answer-t1")!, "Use the other file");
    expect(region(page, "deck.waiting").hasAttribute("data-held")).toBe(true);
    page.doc.dispatch("submit", page.doc.querySelector("form[data-prompt-respond]")!);
    expect(region(page, "deck.waiting").hasAttribute("data-held")).toBe(false);
  });
});

describe("the toast and what a redirect said, on every page (P0-3, P1-21)", () => {
  const said = "done name why";

  test("a page with no live regions (Settings, Memory) takes what the redirect said out of its address and lets its toast go after 5 s", () => {
    const page = loadPage(`<div class="toast" id="toast" role="status"><span>Saved.</span></div>`, { gen: null, pathname: "/settings/config", search: "?done=saved&level=warn", hash: "#h-add", body: { "data-said": said } });
    expect(page.address()).toBe("/settings/config?level=warn#h-add");
    const toast = page.doc.getElementById("toast")!;
    page.advance(4_900);
    expect(toast.textContent).toBe("Saved.");
    page.advance(200);
    expect(toast.textContent).toBe("");
  });

  test("the toast stays while the pointer is over it or the focus in it, and goes 5 s after he leaves it", () => {
    const window: Record<string, unknown> = {};
    const page = loadPage(FRAME, { window });
    (window.devhq as { toast(t: string, undo: string | null): void }).toast("Moved it.", "/undo/4");
    const toast = page.doc.getElementById("toast")!;
    const undo = toast.querySelector("button")!;
    page.advance(3_000);
    page.doc.dispatch("pointerover", undo);
    page.advance(10_000);
    expect(toast.textContent).toContain("Moved it.");
    // From the words to the Undo: still over it.
    page.doc.dispatch("pointerout", toast.querySelector("span")!, { relatedTarget: undo });
    page.advance(10_000);
    expect(toast.textContent).toContain("Moved it.");
    page.doc.dispatch("focusin", undo);
    page.doc.dispatch("pointerout", undo, { relatedTarget: page.doc.body });
    page.advance(10_000);
    expect(toast.textContent).toContain("Moved it.");
    page.doc.dispatch("focusout", undo, { relatedTarget: page.doc.body });
    page.advance(4_900);
    expect(toast.textContent).toContain("Moved it.");
    page.advance(200);
    expect(toast.textContent).toBe("");
  });
});

describe("F12 on the file editors: what he typed and hasn't saved, marked as the Chart marks it (one mechanism)", () => {
  const editor = (o: { refused?: boolean } = {}) =>
    `<form method="post" action="/settings/primer/edit" class="pad settings-form file-form" data-file-editor><div class="field"><label for="f-text">Its text</label><textarea id="f-text" name="text" class="${o.refused ? "file-text unsaved" : "file-text"}">his text</textarea></div><div class="acts"><button type="submit" class="btn">Save</button>${o.refused ? '<span class="not-saved">not saved</span>' : ""}</div></form>`;
  const win = () => ({ matchMedia: () => ({ matches: false }), addEventListener: () => {}, innerHeight: 800, scrollY: 0 });

  test("typing marks the box and says \"not saved\" beside Save, the Chart's way; put back as it opened, both go", () => {
    const page = loadPage(editor(), { gen: null, window: win() });
    const box = page.doc.getElementById("f-text")!;
    box.value = "his text, changed";
    box.fire("input");
    expect(box.classList.contains("unsaved")).toBe(true);
    const save = page.doc.querySelector('button[type="submit"]')!;
    expect(save.nextElementSibling?.className).toBe("not-saved");
    expect(save.nextElementSibling?.textContent).toBe("not saved");
    box.value = "his text";
    box.fire("input");
    expect(box.classList.contains("unsaved")).toBe(false);
    expect(page.doc.querySelector(".not-saved")).toBeNull();
  });

  test("a refused save comes back marked, and stays marked while the box holds his text", () => {
    const page = loadPage(editor({ refused: true }), { gen: null, window: win() });
    const box = page.doc.getElementById("f-text")!;
    box.fire("input");
    expect(box.classList.contains("unsaved")).toBe(true);
    expect(page.doc.querySelectorAll(".not-saved")).toHaveLength(1);
  });
});

describe("motion: page transitions, boat FLIP, and live meters (acme-172)", () => {
  test("devhqNavDirection orders top-level tabs, drills forward into detail pages, and cross-fades sub-tabs", () => {
    const win: Record<string, unknown> = {};
    loadPage(FRAME, { gen: null, window: win });
    const dir = win.devhqNavDirection as (from: string, to: string) => string;
    expect(dir("/", "/chart")).toBe("forward");
    expect(dir("/", "/chart/view/1")).toBe("forward");
    expect(dir("/chart/view/1", "/fleet")).toBe("forward");
    expect(dir("/chart/view/1", "/")).toBe("back");
    expect(dir("/chart/view/1", "/chart/view/2")).toBe("fade");
    expect(dir("/chart", "/fleet")).toBe("forward");
    expect(dir("/fleet", "/settings/config")).toBe("forward");
    expect(dir("/settings/config", "/")).toBe("back");
    expect(dir("/fleet", "/chart")).toBe("back");
    expect(dir("/", "/t/acme-172")).toBe("forward");
    expect(dir("/chart", "/run/t1")).toBe("forward");
    expect(dir("/t/acme-172", "/")).toBe("back");
    expect(dir("/settings/config", "/settings/projects")).toBe("fade");
    expect(dir("/chart", "/chart")).toBe("fade");
  });

  test("deck.sea swap FLIP-glides moved boats with sailing heel, floats in launched boats, pulses badge changes, and skips under reduced motion", async () => {
    const FakeEl = loadPage(FRAME).doc.body.constructor as {
      prototype: Record<string, unknown>;
    };
    type AnimCall = { tag: string; cls: string; target: string | null; frames: unknown[]; opts: Record<string, unknown>; finish: () => void };
    const calls: AnimCall[] = [];
    const origRect = FakeEl.prototype.getBoundingClientRect;
    const origAnimate = FakeEl.prototype.animate;
    FakeEl.prototype.getBoundingClientRect = function (this: { getAttribute(n: string): string | null }) {
      const box = this.getAttribute("data-box");
      if (!box) return { left: 0, top: 0, width: 800, height: 200 };
      const [left, top, width, height] = box.split(",").map(Number);
      return { left, top, width, height };
    };
    FakeEl.prototype.animate = function (this: { tag: string; className: string; getAttribute(n: string): string | null }, frames: unknown[], opts: Record<string, unknown>) {
      const listeners: Record<string, (() => void)[]> = {};
      const finish = () => (listeners.finish ?? []).forEach((fn) => fn());
      calls.push({ tag: this.tag, cls: this.className, target: this.getAttribute("popovertarget"), frames, opts, finish });
      return {
        addEventListener: (type: string, fn: () => void) => {
          listeners[type] = [...(listeners[type] ?? []), fn];
        },
      };
    };

    const seaHtml = (boats: string) =>
      `<section class="sea" data-region="deck.sea" data-box="0,0,800,200"><div class="lane" data-box="0,20,800,120"><p class="lane-h"><b>devhq</b></p><div class="water">${boats}</div></div></section>`;
    const boat = (id: string, left: number, marks: string, badge = "") =>
      `<button type="button" class="mk v" popovertarget="${id}" data-marks="${marks}" data-box="${left},40,40,44"><span class="art">${badge}</span></button>`;

    try {
      // 1. Reduced motion off: boat A glides right (100 -> 420), boat B gains badge in place, boat C launches fresh.
      const page = loadPage(
        `${FRAME}${seaHtml(boat("bc-a", 100, "boat-sailing") + boat("bc-b", 260, "boat-sailing"))}`,
        { window: { matchMedia: () => ({ matches: false }) } },
      );
      page.stream.emit("region", "deck.sea");
      page.fetches[0].answer(
        html(
          seaHtml(
            boat("bc-a", 420, "boat-sailing") +
              boat("bc-b", 260, "boat-finished", '<span class="bdg ink">✓</span>') +
              boat("bc-c", 540, "boat-sailing"),
          ),
        ),
      );
      await settle();

      const glide = calls.find((c) => c.target === "bc-a");
      expect(glide).toBeDefined();
      expect(glide!.frames).toEqual([{ transform: "translate(-320px,0px)" }, { transform: "translate(0,0)" }]);
      const boatA = page.doc.querySelector('[popovertarget="bc-a"]')!;
      expect(boatA.hasAttribute("data-gliding")).toBe(true);
      glide!.finish();
      expect(boatA.hasAttribute("data-gliding")).toBe(false);

      const heel = calls.find((c) => c.cls === "art" && c.opts.composite === "add");
      expect(heel).toBeDefined();

      const badgePulse = calls.find((c) => c.cls === "bdg ink");
      expect(badgePulse).toBeDefined();

      const launch = calls.find((c) => c.target === "bc-c");
      expect(launch).toBeDefined();
      expect((launch!.frames[0] as { opacity: number }).opacity).toBe(0);

      // 2. Reduced motion on: zero Web Animations fired.
      calls.length = 0;
      const quiet = loadPage(
        `${FRAME}${seaHtml(boat("bc-a", 100, "boat-sailing"))}`,
        { window: { matchMedia: () => ({ matches: true }) } },
      );
      quiet.stream.emit("region", "deck.sea");
      quiet.fetches[0].answer(html(seaHtml(boat("bc-a", 420, "boat-sailing"))));
      await settle();
      expect(calls).toHaveLength(0);
    } finally {
      if (origRect === undefined) delete FakeEl.prototype.getBoundingClientRect;
      else FakeEl.prototype.getBoundingClientRect = origRect;
      if (origAnimate === undefined) delete FakeEl.prototype.animate;
      else FakeEl.prototype.animate = origAnimate;
    }
  });

  test("deck.glance swap ticks a rail count that changed, matched by its kind even when another count left, and animates fuel gauges; toast fades out cleanly before clearing at 5 s", async () => {
    const FakeEl = loadPage(FRAME).doc.body.constructor as { prototype: Record<string, unknown> };
    const calls: { tag: string; frames: unknown[] }[] = [];
    const origAnimate = FakeEl.prototype.animate;
    FakeEl.prototype.animate = function (this: { tag: string }, frames: unknown[]) {
      calls.push({ tag: this.tag, frames });
      return {};
    };
    const glance = (waiting: number, sailing: number, pct: number) =>
      `<div class="rail" data-region="deck.glance"><p class="rail-now">${waiting > 0 ? `<a class="rail-pill attn" href="#waiting"><b class="tnum">${waiting}</b> waiting</a>` : ""}<span class="rail-pill sailing"><b class="tnum">${sailing}</b> sailing</span></p><div class="rail-end"><div class="rail-fuel"><span class="label">Fuel</span><span class="gauge"><i style="--v:${pct}%"></i><span>claude <b>${pct}%</b></span></span></div></div></div>`;
    try {
      const page = loadPage(`${FRAME}${glance(1, 1, 90)}`, { window: { matchMedia: () => ({ matches: false }) } });
      page.stream.emit("region", "deck.glance");
      // The waiting pill leaves; the sailing count, now first, still ticks against its own old value.
      page.fetches[0].answer(html(glance(0, 2, 95)));
      await settle();
      expect(calls.filter((c) => c.tag === "b").length).toBe(1);
      expect(calls.some((c) => c.tag === "i" && JSON.stringify(c.frames).includes("90% 100%") && JSON.stringify(c.frames).includes("95% 100%"))).toBe(true);

      // Toast smoothly adds .leaving at 4820ms and clears at 5000ms.
      const w: Record<string, unknown> = { matchMedia: () => ({ matches: false }) };
      const p2 = loadPage(`${FRAME}${glance(1, 1, 90)}`, { window: w });
      (w.devhq as { toast(t: string): void }).toast("Saved");
      const t2 = p2.doc.getElementById("toast")!;
      expect(t2.textContent).toBe("Saved");
      p2.advance(4850);
      expect(t2.classList.contains("leaving")).toBe(true);
      p2.advance(160);
      expect([t2.classList.contains("leaving"), t2.textContent]).toEqual([false, ""]);
    } finally {
      if (origAnimate === undefined) delete FakeEl.prototype.animate;
      else FakeEl.prototype.animate = origAnimate;
    }
  });
});

describe("Ticket page status auto-save (data-status-auto)", () => {
  const headHtml = (status: string) =>
    `<div class="t-head" id="t-head" data-region="ticket.app-1.head"><form method="post" action="/t/app-1/status" class="t-status" data-status-auto><select id="t-status" name="status"><option value="refined"${status === "refined" ? " selected" : ""}>Ready</option><option value="in_progress"${status === "in_progress" ? " selected" : ""}>In progress</option><option value="archived"${status === "archived" ? " selected" : ""}>Archived</option></select><input type="hidden" name="was" value="${status}"><span class="field t-why"><input type="text" id="t-reason" name="reason" value=""></span><button type="submit" class="btn ghost sm t-status-go">Change status</button></form></div><section id="t-log" data-region="ticket.app-1.log"></section>`;

  test("changing to a non-archived status posts immediately, toasts with Undo, and refreshes ticket regions; archived does not auto-submit", async () => {
    const page = loadPage(`${FRAME}${headHtml("refined")}`);
    const sel = page.doc.getElementById("t-status")!;
    // Switching to archived waits for the user to enter a reason and submit manually.
    sel.value = "archived";
    page.doc.dispatch("change", sel);
    expect(page.fetches).toHaveLength(0);
    // Reverting back to the drawn status (`was`) does not fire a no-op post.
    sel.value = "refined";
    page.doc.dispatch("change", sel);
    expect(page.fetches).toHaveLength(0);
    // Picking another active status auto-posts with Accept: application/json and refreshes ticket regions.
    sel.value = "in_progress";
    page.doc.dispatch("change", sel);
    expect(page.fetches).toHaveLength(1);
    expect(page.fetches[0].url).toBe("/t/app-1/status");
    page.fetches[0].answer(json(200, { ok: true, toast: "Moved it to In progress.", undo: "/t/app-1/undo/7" }));
    await settle();
    expect(page.doc.getElementById("toast")!.textContent).toContain("Moved it to In progress.");
    expect(page.fetches.slice(1).map((f) => f.url)).toEqual(["/region/ticket.app-1.head", "/region/ticket.app-1.log"]);
  });
});
