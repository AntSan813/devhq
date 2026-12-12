/**
 * Settings › Config's autosave (acme-169): devhq.js in the fake browser
 * (tests/fake-dom.ts), on the Config form as web/settings.ts draws it. A box
 * saves as it is ticked, a typed field after a pause in typing or as he
 * leaves it, only when the form differs from what was last saved; a
 * refusal is said beneath its field and taken back once a save goes, or
 * the field is put back; one save is out at a time, and an answer about
 * values he has since changed is passed over for a save of the newer ones.
 */
import { describe, expect, test } from "bun:test";
import type { UserConfig } from "../src/core/user-config";
import { settingsPage, type SettingsView } from "../src/web/settings";
import type { Frame } from "../src/web/view";
import { loadPage, settle, type FakeElement, type Page } from "./fake-dom";

const CONFIG: UserConfig = {
  org: "devhq",
  base_domain: "dev.localhost",
  quiet_nudges: false,
  require_pairing: false,
  min_free_memory_mb: 1024,
  previews: false,
  preview_domain: "",
  preview_port: null,
  serve_host: "127.0.0.1",
  preview_domains: [],
};
const FRAME: Frame = { service: { running: true }, canChange: true, machine: "devbox", waiting: 0 };
const DRAWN = "org=devhq&base_domain=dev.localhost&min_free_memory_mb=1024";
const TYPING_MS = 500;

/** Config's section as the server draws it. */
function configSection(over: Partial<SettingsView> = {}): string {
  const html = settingsPage({ body: { tab: "config", config: CONFIG, path: "/home/me/.devhq/config.yaml" }, frame: FRAME, requirePairing: false, now: 0, done: null, refused: null, armed: null, ...over });
  const start = html.indexOf('<section class="sec" aria-labelledby="h-config">');
  return html.slice(start, html.indexOf("</section>", start) + "</section>".length);
}

/** The page as Settings is: no live regions, so the script does only what needs none. */
const open = (over: Partial<SettingsView> = {}) => loadPage(configSection(over), { gen: null });

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const saved = (changed: string[]) => json(200, { ok: true, toast: changed.length > 0 ? "Saved." : "Nothing changed.", undo: null, result: { changed } });
const refused = (field: string | null, message: string, status = 422) =>
  json(status, { ok: false, error: { code: status === 400 ? "USAGE" : "SETTING_INVALID", message, ...(field ? { field } : {}) } });

const field = (page: Page, name: string) => page.doc.querySelector(`[name="${name}"]`)!;
const stateOf = (page: Page) => {
  const s = page.doc.querySelector("[data-save-state]")!;
  return { text: s.textContent, state: s.getAttribute("data-state"), faded: s.hasAttribute("data-faded") };
};
const bodies = (page: Page) => page.fetches.map((f) => String(f.init?.body));

/** He types `value` into the field: its value, then the input event. */
function type(page: Page, name: string, value: string): FakeElement {
  const el = field(page, name);
  el.value = value;
  page.doc.dispatch("input", el);
  return el;
}
const leave = (page: Page, el: FakeElement) => page.doc.dispatch("focusout", el);

describe("Config's autosave", () => {
  test("drawn for it: the form marked, its head hidden, which the script shows, and Save, which it hides", () => {
    const html = configSection();
    expect(html).toContain('<form method="post" action="/settings/config" class="pad settings-form" data-autosave>');
    expect(html).toContain('<div class="save-row" hidden><p class="field-help">Changes save automatically.</p><span class="save-state" data-save-state role="status" aria-live="polite"></span></div>');
    expect(html).toContain('<div><button type="submit" class="btn">Save</button></div>');
    const page = open();
    expect(page.doc.querySelector(".save-row")!.hidden).toBe(false);
    expect(page.doc.querySelector('button[type="submit"]')!.hidden).toBe(true);
    expect(stateOf(page)).toEqual({ text: "", state: null, faded: false });
    expect(page.fetches).toEqual([]);
  });

  test("a box saves as it is ticked: the form's own post, asked for JSON; Saving…, then Saved, which fades", async () => {
    const page = open();
    const box = field(page, "quiet_nudges");
    box.checked = true;
    page.doc.dispatch("change", box);
    expect(page.fetches).toHaveLength(1);
    const [post] = page.fetches;
    expect([post.url, post.init?.method, post.init?.headers]).toEqual(["/settings/config", "POST", { Accept: "application/json" }]);
    expect(post.init?.body).toBeInstanceOf(URLSearchParams);
    // A post still out as he leaves the page is finished, not dropped with it.
    expect(post.init?.keepalive).toBe(true);
    expect(bodies(page)).toEqual(["org=devhq&base_domain=dev.localhost&quiet_nudges=true&min_free_memory_mb=1024"]);
    expect(stateOf(page)).toEqual({ text: "Saving…", state: "saving", faded: false });
    post.answer(saved(["quiet_nudges"]));
    await settle();
    expect(stateOf(page)).toEqual({ text: "Saved", state: "saved", faded: false });
    page.advance(2000);
    expect(stateOf(page)).toEqual({ text: "Saved", state: "saved", faded: true });
    // Unticked, it saves again: the box is left out of the post, as a browser's form leaves it.
    box.checked = false;
    page.doc.dispatch("change", box);
    expect(bodies(page)[1]).toBe(DRAWN);
    expect(stateOf(page)).toEqual({ text: "Saving…", state: "saving", faded: false });
  });

  test("a typed field saves once he stops typing for a moment, with what it holds then; not on each key", async () => {
    const page = open();
    type(page, "org", "ac");
    page.advance(300);
    type(page, "org", "acm");
    page.advance(300);
    type(page, "org", "acme");
    page.advance(TYPING_MS - 1);
    expect(page.fetches).toEqual([]);
    page.advance(1);
    expect(bodies(page)).toEqual([DRAWN.replace("org=devhq", "org=acme")]);
    page.fetches[0].answer(saved(["org"]));
    await settle();
    expect(stateOf(page).text).toBe("Saved");
  });

  test("leaving a field saves it at once, and the pause in typing it was waiting for posts nothing more", async () => {
    const page = open();
    const memory = type(page, "min_free_memory_mb", "2048");
    leave(page, memory);
    expect(bodies(page)).toEqual([DRAWN.replace("1024", "2048")]);
    page.advance(TYPING_MS * 2);
    expect(page.fetches).toHaveLength(1);
    page.fetches[0].answer(saved(["min_free_memory_mb"]));
    await settle();
    expect(stateOf(page).text).toBe("Saved");
  });

  test("nothing is posted when nothing differs from what was last saved: leaving untouched, typing it back, or leaving again after a save", async () => {
    const page = open();
    leave(page, field(page, "org"));
    type(page, "org", "acme");
    type(page, "org", "devhq");
    page.advance(TYPING_MS);
    leave(page, field(page, "org"));
    expect(page.fetches).toEqual([]);
    leave(page, type(page, "base_domain", "dev.test"));
    page.fetches[0].answer(saved(["base_domain"]));
    await settle();
    leave(page, field(page, "base_domain"));
    type(page, "base_domain", "dev.test");
    page.advance(TYPING_MS);
    expect(page.fetches).toHaveLength(1);
  });

  test("a refusal is said beneath its field, as the page draws one; not posted again until he changes it; a save that goes takes it back", async () => {
    const page = open();
    const org = type(page, "org", "My Org");
    leave(page, org);
    page.fetches[0].answer(refused("org", 'org takes lowercase letters, digits and dashes, like devhq; not "My Org".'));
    await settle();
    const holder = org.closest(".field")!;
    const said = holder.querySelector(".field-error")!;
    expect([said.getAttribute("id"), said.textContent]).toEqual(["err-org", 'org takes lowercase letters, digits and dashes, like devhq; not "My Org".']);
    expect([org.getAttribute("aria-invalid"), org.getAttribute("aria-describedby")]).toEqual(["true", "help-org err-org"]);
    expect(stateOf(page)).toEqual({ text: "Couldn't save", state: "failed", faded: false });
    // The same values aren't sent again for leaving the field.
    leave(page, org);
    expect(page.fetches).toHaveLength(1);
    type(page, "org", "my-org");
    page.advance(TYPING_MS);
    expect(bodies(page)[1]).toBe(DRAWN.replace("org=devhq", "org=my-org"));
    page.fetches[1].answer(saved(["org"]));
    await settle();
    expect(page.doc.querySelectorAll(".field-error")).toEqual([]);
    expect([org.getAttribute("aria-invalid"), org.getAttribute("aria-describedby")]).toEqual([null, "help-org"]);
    expect(stateOf(page)).toEqual({ text: "Saved", state: "saved", faded: false });
  });

  test("a field put back as it was saved takes its refusal back with no post; a malformed number's 400 is said beneath its field too", async () => {
    const page = open();
    leave(page, type(page, "min_free_memory_mb", ""));
    page.fetches[0].answer(refused("min_free_memory_mb", '--min_free_memory_mb <MB> must be a whole number, not "".', 400));
    await settle();
    expect(page.doc.querySelector("#err-min_free_memory_mb")!.textContent).toBe('--min_free_memory_mb <MB> must be a whole number, not "".');
    leave(page, type(page, "min_free_memory_mb", "1024"));
    expect(page.fetches).toHaveLength(1);
    expect(page.doc.querySelectorAll(".field-error")).toEqual([]);
    expect(stateOf(page)).toEqual({ text: "", state: null, faded: false });
  });

  test("a refusal about no field, or no answer at all, is said beneath the form's head, by Couldn't save", async () => {
    const page = open();
    leave(page, type(page, "org", "acme"));
    page.fetches[0].answer(json(409, { ok: false, error: { code: "CONFIG_BUSY", message: "Another devhq is changing ~/.devhq/config.yaml, so this one left it alone." } }));
    await settle();
    const form = page.doc.querySelector("form")!;
    const said = form.querySelector(".field-error")!;
    expect([said.textContent, said.getAttribute("role"), said.previousElementSibling?.className]).toEqual(["Another devhq is changing ~/.devhq/config.yaml, so this one left it alone.", "alert", "save-row"]);
    expect(stateOf(page).text).toBe("Couldn't save");
    // Enter tries again what was refused, at once.
    const submit = page.doc.dispatch("submit", form);
    expect(submit.defaultPrevented).toBe(true);
    expect(bodies(page)).toEqual([DRAWN.replace("org=devhq", "org=acme"), DRAWN.replace("org=devhq", "org=acme")]);
    page.fetches[1].fail(new Error("offline"));
    await settle();
    expect(form.querySelectorAll(".field-error").map((p) => p.textContent)).toEqual(["devhq didn't answer: offline. Try again."]);
  });

  test("one save at a time: an edit made while one is out is saved once it answers, the first's Saved never drawn over it", async () => {
    const page = open();
    leave(page, type(page, "org", "acme"));
    leave(page, type(page, "base_domain", "dev.test"));
    expect(page.fetches).toHaveLength(1);
    page.fetches[0].answer(saved(["org"]));
    await settle();
    expect(bodies(page)).toEqual([DRAWN.replace("org=devhq", "org=acme"), "org=acme&base_domain=dev.test&min_free_memory_mb=1024"]);
    expect(stateOf(page)).toEqual({ text: "Saving…", state: "saving", faded: false });
    page.fetches[1].answer(saved(["base_domain"]));
    await settle();
    expect(stateOf(page).text).toBe("Saved");
    expect(page.fetches).toHaveLength(2);
  });

  test("a refusal of values he has since changed is passed over: never said, and what the form holds now is saved", async () => {
    const page = open();
    leave(page, type(page, "org", "My Org"));
    // Fixed while the refusal was on its way, mid-pause in typing.
    type(page, "org", "my-org");
    page.fetches[0].answer(refused("org", "org takes lowercase letters, digits and dashes."));
    await settle();
    expect(page.doc.querySelectorAll(".field-error")).toEqual([]);
    expect(bodies(page)[1]).toBe(DRAWN.replace("org=devhq", "org=my-org"));
    page.advance(TYPING_MS);
    expect(page.fetches).toHaveLength(2);
    page.fetches[1].answer(saved(["org"]));
    await settle();
    expect(stateOf(page)).toEqual({ text: "Saved", state: "saved", faded: false });
    expect(page.doc.querySelectorAll(".field-error")).toEqual([]);
  });

  test("a refusal the page drew with scripts off is taken back by the first save that goes", async () => {
    const page = open({ refused: { why: "org takes lowercase letters, digits and dashes.", field: "org" } });
    const org = field(page, "org");
    expect(org.getAttribute("aria-describedby")).toBe("help-org err-org");
    expect(page.doc.querySelector("#err-org")).not.toBeNull();
    leave(page, type(page, "org", "acme"));
    page.fetches[0].answer(saved(["org"]));
    await settle();
    expect(page.doc.querySelector("#err-org")).toBeNull();
    expect(org.getAttribute("aria-describedby")).toBe("help-org");
  });

  test("base_domain saves only as he leaves it: a pause at a name half typed would reload Caddy and move the page's own address", async () => {
    expect(configSection()).toContain('name="base_domain" value="dev.localhost" spellcheck="false" autocapitalize="off" required aria-describedby="help-base_domain" data-save-on="leave">');
    const page = open();
    const domain = type(page, "base_domain", "dev.t");
    page.advance(TYPING_MS * 4);
    type(page, "base_domain", "dev.test");
    page.advance(TYPING_MS * 4);
    expect(page.fetches).toEqual([]);
    leave(page, domain);
    expect(bodies(page)).toEqual(["org=devhq&base_domain=dev.test&min_free_memory_mb=1024"]);
  });

  test("put back while its refusal was on its way: no Saving… left behind, and nothing said (codex review)", async () => {
    const page = open();
    leave(page, type(page, "org", "My Org"));
    leave(page, type(page, "org", "devhq"));
    page.fetches[0].answer(refused("org", "org takes lowercase letters, digits and dashes."));
    await settle();
    expect(page.fetches).toHaveLength(1);
    expect(stateOf(page)).toEqual({ text: "", state: null, faded: false });
    expect(page.doc.querySelectorAll(".field-error")).toEqual([]);
  });

  test("no answer means devhq may have saved it: put back meanwhile, the old values are posted again; unchanged, leaving tries again (codex review)", async () => {
    const page = open();
    leave(page, type(page, "org", "acme"));
    leave(page, type(page, "org", "devhq"));
    // The server wrote acme, then the connection dropped before its answer.
    page.fetches[0].fail(new Error("connection reset"));
    await settle();
    expect(bodies(page)).toEqual([DRAWN.replace("org=devhq", "org=acme"), DRAWN]);
    page.fetches[1].answer(saved(["org"]));
    await settle();
    expect(stateOf(page).text).toBe("Saved");
    // Unanswered with nothing changed since: said at the form's end, and leaving the field tries again.
    leave(page, type(page, "org", "acme"));
    page.fetches[2].fail(new Error("offline"));
    await settle();
    expect(page.doc.querySelector("form")!.querySelector(".field-error")!.textContent).toBe("devhq didn't answer: offline. Try again.");
    leave(page, field(page, "org"));
    expect(bodies(page)[3]).toBe(DRAWN.replace("org=devhq", "org=acme"));
  });

  test("the page going out of sight sends what the form holds at once, a save still out or not; the older answer is passed over (codex review)", async () => {
    const page = open();
    leave(page, type(page, "org", "first"));
    type(page, "org", "latest");
    // He leaves for Projects mid-pause, the first save still out: its answer, which would send "latest", may never come.
    page.doc.visibilityState = "hidden";
    page.doc.dispatch("visibilitychange", page.doc.body);
    expect(bodies(page)).toEqual([DRAWN.replace("org=devhq", "org=first"), DRAWN.replace("org=devhq", "org=latest")]);
    expect(page.fetches.map((f) => f.init?.keepalive)).toEqual([true, true]);
    // The tab was only hidden: the older answer is passed over, the newer one drawn, and nothing more posted.
    page.fetches[0].answer(refused("org", "a refusal of first, which nothing should draw"));
    await settle();
    expect(stateOf(page).text).toBe("Saving…");
    expect(page.doc.querySelectorAll(".field-error")).toEqual([]);
    page.fetches[1].answer(saved(["org"]));
    await settle();
    page.advance(TYPING_MS);
    expect(stateOf(page).text).toBe("Saved");
    expect(page.fetches).toHaveLength(2);
    // Out of sight with nothing new to save, it posts nothing.
    page.doc.dispatch("visibilitychange", page.doc.body);
    expect(page.fetches).toHaveLength(2);
  });

  test("a device that can't change anything gets no autosave: no mark, no status, Pair this device", () => {
    const html = configSection({ frame: { ...FRAME, canChange: false } });
    expect(html).toContain('<form method="post" action="/settings/config" class="pad settings-form">');
    expect(html).not.toContain("data-save-state");
    expect(html).toContain('<a class="btn ghost sm" href="/pair">Pair this device</a>');
    const page = open({ frame: { ...FRAME, canChange: false } });
    leave(page, type(page, "org", "acme"));
    page.advance(TYPING_MS);
    expect(page.fetches).toEqual([]);
  });
});

describe("Settings › Devices: Revoke asks twice with the script, though Settings has no live regions (P0-6)", () => {
  const DEVICE = { id: 3, name: "phone", paired_at: 0, last_seen_at: null, revoked_at: null };
  /** Devices' section as the server draws it, with the toast the page frames it in. */
  function devices(): string {
    const html = settingsPage({ body: { tab: "devices", devices: [DEVICE], requirePairing: true }, frame: FRAME, requirePairing: true, now: 0, done: null, refused: null, armed: null });
    const start = html.indexOf('<section class="sec" aria-labelledby="h-devices">');
    return `<div class="toast" id="toast" role="status"></div>${html.slice(start, html.indexOf("</section>", start) + "</section>".length)}`;
  }
  const revoke = (page: Page) => page.doc.querySelector("form[data-confirm]")!;

  test("the first press asks for its token and arms Revoke, revoking nothing; the second is the browser's own post", async () => {
    const page = loadPage(devices(), { gen: null });
    expect(page.doc.dispatch("submit", revoke(page)).defaultPrevented).toBe(true);
    expect(page.fetches.map((f) => [f.url, (f.init?.headers as Record<string, string>).accept])).toEqual([["/settings/devices/3/revoke", "application/json"]]);
    page.fetches[0].answer(json(200, { ok: true, confirm: "-.99.sig", ms: 10_000 }));
    await settle();
    const button = revoke(page).querySelector("button")!;
    expect([button.textContent, button.classList.contains("ghost"), revoke(page).querySelector('input[name="token"]')!.getAttribute("value")]).toEqual(["Press again to revoke", false, "-.99.sig"]);
    expect(page.doc.dispatch("submit", revoke(page)).defaultPrevented).toBe(false);
    expect(page.fetches).toHaveLength(1);
  });

  test("left armed, it goes back to Revoke after 10 s; refused (this very device), the toast says why and it stays unarmed", async () => {
    const page = loadPage(devices(), { gen: null });
    page.doc.dispatch("submit", revoke(page));
    page.fetches[0].answer(json(200, { ok: true, confirm: "-.99.sig", ms: 10_000 }));
    await settle();
    page.advance(10_000);
    expect(revoke(page).querySelector("button")!.textContent).toBe("Revoke");
    page.doc.dispatch("submit", revoke(page));
    page.fetches[1].answer(json(409, { ok: false, error: { code: "SELF_REVOKE", message: "This is the device you're using, so devhq won't revoke it from here." } }));
    await settle();
    expect(page.doc.getElementById("toast")!.textContent).toBe("This is the device you're using, so devhq won't revoke it from here.");
    expect(revoke(page).hasAttribute("data-armed")).toBe(false);
  });
});
