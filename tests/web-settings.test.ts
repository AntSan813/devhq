/**
 * Settings at /settings/<tab> (ui-spec 2.8): tabs, each change a form post
 * to its verb and a redirect (F1), require_pairing never changed from a
 * page (decision #30), and devices only while pairing is required.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import type { Terminal } from "../src/core/agents/terminal";
import { resetDbPath, setDbPath } from "../src/core/db";
import { createPairingCode, listDevices, redeemPairingCode } from "../src/core/devices";
import type { CheckResult } from "../src/core/doctor";
import { logInfo, logWarn, resetLogPath, setLogPath } from "../src/core/logger";
import { listProjects } from "../src/core/registry";
import { createTicket, updateTicket } from "../src/core/tickets";
import { loadUserConfig, resetUserConfigPath, setUserConfigPath, userConfigPath } from "../src/core/user-config";
import { handleRequest } from "../src/server/app";
import type { GuardContext, ServedHosts } from "../src/server/guard";
import { findDevice } from "../src/core/devices";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { byConcern, settingsPage } from "../src/web/settings";
import { setupE2E, stripAnsi } from "./e2e-helpers";
import { cleanupTmpDirs, tmpDir } from "./helpers";

const SERVED: ServedHosts = { names: new Set(["localhost", "127.0.0.1", "devbox", "192.168.0.10"]), domain: "dev.localhost", machine: "devbox" };
const guard: GuardContext = { served: SERVED, requirePairing: false, findDevice };
const LOCAL = "::ffff:127.0.0.1";
const HOST = "127.0.0.1:18558";

const idle: Terminal = {
  id: "hc",
  label: "Herdr Core",
  can: { status: true, machines: true, events: false, attach: false, manageHosts: false, daemonControl: false },
  run: async () => ({ machine: null, id: "t1" }),
  get: async () => null,
  list: async () => [],
  read: async () => ({ text: "", complete: true }),
  kill: async () => {},
  attachArgv: (ref) => ["hc", "attach", ref.id],
  machines: async () => [],
  send: async () => "sent",
  interrupt: async () => {},
};

let web: WebContext;
let doctor: () => CheckResult[];

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "config.yaml"));
  setLogPath(join(dir, "logs"));
  doctor = () => {
    throw new Error("not read yet");
  };
  web = webContext({
    backends: { hc: idle, tmux: { ...idle, id: "tmux" } },
    openTranscripts: () => null,
    tidy: { doctor: () => doctor() },
    readFuel: async () => [],
    supervising: true,
    regions: regionsNow,
  });
});

afterEach(() => {
  web.stop();
  resetDbPath();
  resetUserConfigPath();
  resetLogPath();
  cleanupTmpDirs();
});

function call(path: string, o: { method?: string; headers?: Record<string, string>; body?: BodyInit; ctx?: GuardContext; host?: string; from?: string } = {}) {
  const host = o.host ?? HOST;
  const req = new Request(`http://${host}${path}`, { method: o.method ?? "GET", headers: { host, ...o.headers }, body: o.body });
  return handleRequest(req, o.from ?? LOCAL, o.ctx ?? guard, () => web);
}

const post = (path: string, fields: Record<string, string> = {}, headers: Record<string, string> = {}) =>
  call(path, { method: "POST", headers: { origin: `http://${HOST}`, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString() });

const page = async (path: string, o: Parameters<typeof call>[1] = {}) => (await call(path, o)).text();

const CONFIG_FORM = { org: "devhq", base_domain: "dev.localhost", min_free_memory_mb: "1024" };

describe("the page and its tabs", () => {
  test("/settings opens config; the top bar names Settings as the page; no Devices tab while pairing is off", async () => {
    const res = await call("/settings");
    expect([res.status, res.headers.get("location")]).toEqual([303, "/settings/config"]);
    const html = await page("/settings/config");
    expect(html).toContain('<h1>Settings</h1>');
    // F11: Settings is the top bar's utility link, current here, and no page link is.
    expect(html).toMatch(/<a class="util" href="\/settings\/config" aria-label="Settings" title="Settings" aria-current="page"><svg[^>]*aria-hidden="true">.*?<\/svg><span class="util-word">Settings<\/span><\/a>/);
    expect([...html.matchAll(/<nav class="settabs" aria-label="Settings">(.*?)<\/nav>/gs)][0][1].match(/>([A-Z][a-z]+)<\/a>/g)).toEqual([">Config</a>", ">Projects</a>", ">Chrome</a>", ">Doctor</a>", ">Logs</a>", ">Stats</a>"]);
    // No Rules tab, and no page for one (#44).
    expect(html).not.toContain("/settings/rules");
    expect((await call("/settings/rules"))?.status).toBe(404);
    expect(html).toContain('<a href="/settings/config" aria-current="page">Config</a>');
    // F5: the page links are Deck, Chart and Fleet; none of them is current.
    expect([...html.matchAll(/<a class="navlink" href="[^"]*">([A-Za-z]+)<\/a>/g)].map((m) => m[1])).toEqual(["Deck", "Chart", "Fleet"]);
    expect(html).not.toMatch(/class="navlink"[^>]*aria-current/);
    expect((await call("/settings/nonsense")).status).toBe(404);
  });

  test("P1-15: each tab names itself, and Settings, in the browser's tab", async () => {
    expect(await page("/settings/config")).toContain("<title>Config · Settings · devhq</title>");
    expect(await page("/settings/doctor")).toContain("<title>Doctor · Settings · devhq</title>");
    expect(await page("/settings/stats")).toContain('data-title-name="Stats · Settings"');
  });

  test("with pairing required, Devices is a tab, lists the paired devices, and Revoke revokes one", async () => {
    writeFileSync(userConfigPath(), "require_pairing: true\n");
    setUserConfigPath(userConfigPath());
    const { code } = createPairingCode({ name: "phone" });
    redeemPairingCode(code, "Developer's phone");
    const html = await page("/settings/devices", { ctx: { ...guard, requirePairing: true } });
    expect(html).toContain(">Devices</a>");
    expect(html).toContain("<b>Developer&#39;s phone</b>");
    expect(html).toMatch(/<p class="sub">Paired <time datetime="[^"]+">\d\d:\d\d<\/time>, never seen since<\/p>/);
    const id = listDevices()[0].id;
    expect(html).toContain(
      `<form method="post" action="/settings/devices/${id}/revoke" data-confirm="Press again to revoke"><input type="hidden" name="token" value=""><button type="submit" class="btn ghost sm">Revoke</button></form>`,
    );
    // P0-6: it asks twice (N3). Without the script, the first press comes back to Devices armed, and revokes nothing.
    const first = await post(`/settings/devices/${id}/revoke`);
    const armed = first.headers.get("location")!;
    expect(armed).toMatch(new RegExp(`^/settings/devices\\?armed=${id}&token=`));
    expect(listDevices()[0].revoked_at).toBeNull();
    const asking = await page(armed, { ctx: { ...guard, requirePairing: true } });
    expect(asking).toMatch(new RegExp(`data-confirm="Press again to revoke" data-armed="1" data-armed-ms="\\d+" data-label="Revoke"><input type="hidden" name="token" value="[^"]+"><button type="submit" class="btn sm">Press again to revoke</button>`));
    const res = await post(`/settings/devices/${id}/revoke`, { token: new URL(armed, "http://x").searchParams.get("token")! });
    expect(res.headers.get("location")).toBe("/settings/devices?done=revoked&name=Developer%27s+phone");
    expect(listDevices()[0].revoked_at).not.toBeNull();
    const after = await page(res.headers.get("location")!);
    expect(after).toContain("Revoked Developer&#39;s phone. It can read, and no longer change anything.");
    expect(after).not.toContain("/revoke");
  });

  test("P0-6: Revoke's first press, asked by the script, is answered with its token alone; a token used once confirms nothing again", async () => {
    const { code } = createPairingCode({ name: "phone" });
    redeemPairingCode(code, "phone");
    const id = listDevices()[0].id;
    const asked = await post(`/settings/devices/${id}/revoke`, {}, { accept: "application/json" });
    const answer = (await asked.json()) as { ok: boolean; confirm: string; ms: number; toast?: string };
    expect([answer.ok, typeof answer.confirm, answer.ms, answer.toast]).toEqual([true, "string", 10_000, undefined]);
    expect(listDevices()[0].revoked_at).toBeNull();
    // Another device's token is no token for this one.
    const { code: other } = createPairingCode({ name: "tablet" });
    redeemPairingCode(other, "tablet");
    const tablet = listDevices().find((d) => d.name === "tablet")!.id;
    const wrong = (await (await post(`/settings/devices/${tablet}/revoke`, { token: answer.confirm }, { accept: "application/json" })).json()) as { confirm?: string; why?: string };
    expect(typeof wrong.confirm).toBe("string");
    expect(listDevices().find((d) => d.id === tablet)!.revoked_at).toBeNull();
    const second = (await (await post(`/settings/devices/${id}/revoke`, { token: answer.confirm }, { accept: "application/json" })).json()) as { ok: boolean; toast: string };
    expect(second).toMatchObject({ ok: true, toast: "Revoked phone." });
    expect(listDevices()[0].revoked_at).not.toBeNull();
  });

  test("P0-6: the device a request comes from is never revoked from it, and never armed: it is told how to revoke it instead", async () => {
    writeFileSync(userConfigPath(), "require_pairing: true\n");
    setUserConfigPath(userConfigPath());
    const { code } = createPairingCode({ name: "phone" });
    const paired = redeemPairingCode(code, "Developer's phone");
    if (!paired.ok) throw new Error("not paired");
    const phone = "192.168.0.10:18558";
    const fromPhone = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
      call(`/settings/devices/${paired.device.id}/revoke`, {
        method: "POST",
        host: phone,
        from: "::ffff:192.168.0.20",
        ctx: { ...guard, requirePairing: true },
        headers: { origin: `http://${phone}`, "content-type": "application/x-www-form-urlencoded", cookie: `devhq_device=${paired.token}`, ...headers },
        body: new URLSearchParams(fields).toString(),
      });
    const json = await fromPhone({}, { accept: "application/json" });
    expect(json.status).toBe(409);
    const refused = (await json.json()) as { ok: boolean; confirm?: string; error: { message: string } };
    expect(refused.ok).toBe(false);
    expect(refused.confirm).toBeUndefined();
    expect(refused.error.message).toBe(`This is the device you're using, so devhq won't revoke it from here. Revoke it from another paired device, or run devhq pair --revoke ${paired.device.id} on devbox.`);
    const res = await fromPhone({});
    const to = res.headers.get("location")!;
    expect(to).toStartWith("/settings/devices?why=");
    expect(listDevices()[0].revoked_at).toBeNull();
    // From this machine, the same device is revoked as any other: asked twice.
    const first = await post(`/settings/devices/${paired.device.id}/revoke`);
    const token = new URL(first.headers.get("location")!, "http://x").searchParams.get("token")!;
    await post(`/settings/devices/${paired.device.id}/revoke`, { token });
    expect(listDevices()[0].revoked_at).not.toBeNull();
  });

  test("an unpaired device, with pairing required, reads Settings with Pair this device for every change", async () => {
    writeFileSync(userConfigPath(), "require_pairing: true\n");
    setUserConfigPath(userConfigPath());
    const phone = { host: "192.168.0.10:18558", from: "::ffff:192.168.0.20", ctx: { ...guard, requirePairing: true } };
    const html = await page("/settings/config", phone);
    expect(html).not.toContain('<button type="submit" class="btn">Save</button>');
    expect(html).toContain('<a class="btn ghost sm" href="/pair">Pair this device</a>');
    expect(html).toContain("This device can read but not change anything.");
  });
});

describe("no Sound section (#44)", () => {
  test("Config is its form alone: no chime, no switch, and nothing about sound with scripts off", async () => {
    const html = await page("/settings/config");
    expect(html).not.toMatch(/chime|sound|<noscript>/i);
  });
});

describe("config: devhq's settings, each checked, require_pairing not among them", () => {
  test("its fields with their values, from the file it names; require_pairing neither a field nor shown, on or off (acme-169)", async () => {
    const html = await page("/settings/config");
    expect(html).toContain('<form method="post" action="/settings/config" class="pad settings-form" data-autosave>');
    for (const [k, v] of Object.entries(CONFIG_FORM)) expect(html).toContain(`name="${k}" value="${v}"`);
    expect(html).toContain('<input type="checkbox" id="f-quiet_nudges" name="quiet_nudges" value="true"');
    const file = userConfigPath().replace(homedir(), "~");
    expect(html).toContain(`<p>From <span class="typed">${file}</span>.</p>`);
    // P1-12: each field named by what it does, its key beside it in the typed face; names and ids as before.
    expect(html).toContain('<label for="f-org">Ticket prefix <span class="typed field-key">org</span></label><input type="text" id="f-org" name="org"');
    expect(html).toContain('<label for="f-base_domain">Service base domain <span class="typed field-key">base_domain</span></label>');
    expect(html).toContain('id="f-quiet_nudges" name="quiet_nudges" value="true" aria-describedby="help-quiet_nudges"><label for="f-quiet_nudges">Hide merged workspace nudges <span class="typed field-key">quiet_nudges</span></label>');
    expect(html).toContain('<label for="f-min_free_memory_mb">Minimum free memory (MB) <span class="typed field-key">min_free_memory_mb</span></label>');
    // That changes save themselves is true only with scripts on: drawn hidden, at the form's head, for the script to show.
    expect(html).toContain('data-autosave>\n    <div class="save-row" hidden><p class="field-help">Changes save automatically.</p><span class="save-state" data-save-state role="status" aria-live="polite"></span></div>');
    // Set in config.yaml alone (decision #30): Config neither edits nor shows it.
    const config = html.slice(html.indexOf('<section class="sec" aria-labelledby="h-config">'));
    expect(config).not.toContain("require_pairing");
    expect(config).not.toContain('class="field ro"');
    writeFileSync(userConfigPath(), "require_pairing: true\n");
    setUserConfigPath(userConfigPath());
    const paired = await page("/settings/config", { ctx: { ...guard, requirePairing: true } });
    expect(paired.slice(paired.indexOf('<section class="sec" aria-labelledby="h-config">'))).not.toContain("require_pairing");
    writeFileSync(userConfigPath(), "");
    setUserConfigPath(userConfigPath());
    // org's example is its own value.
    expect(html).toContain("The prefix of new tickets&#39; slugs, like devhq-12.");
    writeFileSync(userConfigPath(), "org: acme\n");
    setUserConfigPath(userConfigPath());
    expect(await page("/settings/config")).toContain("The prefix of new tickets&#39; slugs, like acme-12.");
  });

  test("Save writes them through config.set and says so; a checkbox left off is false", async () => {
    writeFileSync(userConfigPath(), "quiet_nudges: true\n");
    setUserConfigPath(userConfigPath());
    const res = await post("/settings/config", { ...CONFIG_FORM, org: "acme", min_free_memory_mb: "2048" });
    expect(res.headers.get("location")).toBe("/settings/config?done=saved");
    expect(loadUserConfig()).toMatchObject({ org: "acme", min_free_memory_mb: 2048, quiet_nudges: false });
    expect(readFileSync(userConfigPath(), "utf8")).toContain("org: acme");
    const html = await page(res.headers.get("location")!);
    expect(html).toContain("Saved. devhq reads it from now on.");
    expect(html).toContain('name="org" value="acme"');
    const again = await post("/settings/config", { ...CONFIG_FORM, org: "acme", min_free_memory_mb: "2048" });
    expect(again.headers.get("location")).toBe("/settings/config?done=unchanged");
  });

  test("the fuel thresholds are gone (acme-169): no field for either, and a post from a page drawn before carrying them saves the rest and writes neither", async () => {
    const html = await page("/settings/config");
    expect(html).not.toContain("fuel_");
    const res = await post("/settings/config", { ...CONFIG_FORM, org: "acme", fuel_warn_pct: "70", fuel_refuse_pct: "90" });
    expect(res!.headers.get("location")).toBe("/settings/config?done=saved");
    expect(loadUserConfig().org).toBe("acme");
    expect(readFileSync(userConfigPath(), "utf8")).not.toContain("fuel_");
  });

  test("a value that isn't one is refused beside its field, and nothing is saved", async () => {
    for (const [field, value] of [["org", "My Org"], ["min_free_memory_mb", "-5"], ["min_free_memory_mb", "lots"], ["base_domain", "localhost"]] as const) {
      const res = await post("/settings/config", { ...CONFIG_FORM, [field]: value });
      const location = new URL(res.headers.get("location")!, "http://x");
      expect([field, location.pathname, location.searchParams.get("field")]).toEqual([field, "/settings/config", field]);
      const html = await page(`${location.pathname}${location.search}`);
      expect(html).toContain(`<p class="field-error" id="err-${field}">`);
      expect(html).toContain(`aria-describedby="help-${field} err-${field}"`);
      // The toast names the field as the page does, not by its key.
      const named = { org: "the ticket prefix", min_free_memory_mb: "the minimum free memory (MB)", base_domain: "the service base domain" }[field];
      expect(html).toContain(`<div class="toast" id="toast" role="status"><span>Not saved — check ${named}.</span></div>`);
    }
    expect(loadUserConfig()).toMatchObject({ org: "devhq", base_domain: "dev.localhost", min_free_memory_mb: 1024 });
    expect(existsSync(userConfigPath())).toBe(false);
  });

  test("autosave's post (acme-169): asked for JSON, the same form answers what it saved, or why not and about which field, and saves nothing then", async () => {
    const asJson = async (fields: Record<string, string>) => {
      const res = (await post("/settings/config", fields, { accept: "application/json" }))!;
      return { status: res.status, type: res.headers.get("content-type"), body: (await res.json()) as Record<string, unknown> };
    };
    const first = await asJson({ ...CONFIG_FORM, org: "acme", quiet_nudges: "true" });
    expect(first).toMatchObject({ status: 200, body: { ok: true, toast: "Saved.", result: { changed: ["org", "quiet_nudges"], config: { org: "acme", quiet_nudges: true } } } });
    expect(first.type).toContain("application/json");
    expect(loadUserConfig()).toMatchObject({ org: "acme", quiet_nudges: true });
    // The same post again changes nothing, and says so; a box left out is false.
    expect(await asJson({ ...CONFIG_FORM, org: "acme", quiet_nudges: "true" })).toMatchObject({ status: 200, body: { ok: true, toast: "Nothing changed.", result: { changed: [] } } });
    expect(await asJson({ ...CONFIG_FORM, org: "acme" })).toMatchObject({ status: 200, body: { ok: true, result: { changed: ["quiet_nudges"] } } });
    const before = readFileSync(userConfigPath(), "utf8");
    // A value that isn't one: 422, naming its field, and the file as it was.
    expect(await asJson({ ...CONFIG_FORM, org: "My Org" })).toEqual({
      status: 422,
      type: expect.stringContaining("application/json"),
      body: { ok: false, error: { code: "SETTING_INVALID", message: 'org takes lowercase letters, digits and dashes, like devhq; not "My Org".', field: "org" } },
    });
    expect(await asJson({ ...CONFIG_FORM, base_domain: "localhost" })).toMatchObject({ status: 422, body: { ok: false, error: { code: "SETTING_INVALID", field: "base_domain" } } });
    // One that isn't even a number is a malformed ask: 400, still naming its field.
    expect(await asJson({ ...CONFIG_FORM, min_free_memory_mb: "lots" })).toMatchObject({ status: 400, body: { ok: false, error: { code: "USAGE", field: "min_free_memory_mb" } } });
    expect(readFileSync(userConfigPath(), "utf8")).toBe(before);
    // Without JSON asked for, the same refusal is the redirect the page draws beside its field.
    const page = await post("/settings/config", { ...CONFIG_FORM, org: "My Org" });
    expect([page!.status, new URL(page!.headers.get("location")!, "http://x").searchParams.get("field")]).toEqual([303, "org"]);
  });

  test("an unpaired device's Config has no autosave: nothing marks the form, and its post as JSON is refused by the guard", async () => {
    writeFileSync(userConfigPath(), "require_pairing: true\n");
    setUserConfigPath(userConfigPath());
    const phone = { host: "192.168.0.10:18558", from: "::ffff:192.168.0.20", ctx: { ...guard, requirePairing: true } };
    const html = await page("/settings/config", phone);
    expect(html).toContain('<form method="post" action="/settings/config" class="pad settings-form">');
    expect(html).not.toContain("data-save-state");
    const res = (await call("/settings/config", {
      ...phone,
      method: "POST",
      headers: { origin: "http://192.168.0.10:18558", "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ ...CONFIG_FORM, org: "acme" }).toString(),
    }))!;
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ reason: "not_paired" });
    expect(loadUserConfig().org).toBe("devhq");
  });

  test("require_pairing is refused by config.set, from the API too (decision #30), and the file keeps it", async () => {
    const res = await call("/api/config", {
      method: "POST",
      headers: { origin: `http://${HOST}`, "content-type": "application/json" },
      body: JSON.stringify({ require_pairing: true }),
    });
    expect(await res.json()).toMatchObject({ ok: false, error: { code: "PAIRING_SET_IN_FILE" } });
    expect(loadUserConfig().require_pairing).toBe(false);
  });
});

describe("projects: list, add, archive, bring back", () => {
  test("a repo path is registered through project.add, listed with Archive, archived into the fold, and brought back", async () => {
    const repo = join(tmpDir(), "shop");
    spawnSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "devhq.yaml"), "project:\n  name: shop\n");
    const added = await post("/settings/projects/add", { source: repo, name: "", dir: "" });
    expect(added.headers.get("location")).toBe("/settings/projects?done=added&name=shop");
    expect(listProjects().shop.repo).toBe(repo);
    const listed = await page(added.headers.get("location")!);
    expect(listed).toContain("Registered shop.");
    // Its name, folder and files are edited on its own page; its tickets are a quiet link away.
    expect(listed).toContain('<a class="btn ghost sm" href="/settings/projects/shop">Edit<span class="sr"> shop</span></a>');
    expect(listed).toContain('<a href="/chart?project=shop">Tickets<span class="sr"> of shop</span></a>');
    expect(listed).toContain('<form method="post" action="/settings/projects/shop/archive"><button type="submit" class="btn ghost sm">Archive</button></form>');
    const archived = await post("/settings/projects/shop/archive");
    expect(archived.headers.get("location")).toBe("/settings/projects?done=archived&name=shop");
    expect(listProjects().shop).toBeUndefined();
    const folded = await page("/settings/projects");
    expect(folded).toContain("<summary>1 archived</summary>");
    expect(folded).toContain('action="/settings/projects/shop/unarchive"><button type="submit" class="btn ghost sm">Bring back</button>');
    await post("/settings/projects/shop/unarchive");
    expect(listProjects().shop.repo).toBe(repo);
  });

  test("a path that isn't a repo is refused, saying why, beside the source field when it names one", async () => {
    const res = await post("/settings/projects/add", { source: tmpDir(), name: "", dir: "" });
    const why = new URL(res.headers.get("location")!, "http://x").searchParams.get("why");
    expect(why).toContain("Not a git repository");
    const blank = await post("/settings/projects/add", { source: "", name: "", dir: "" });
    const to = blank.headers.get("location")!;
    expect(new URL(to, "http://x").searchParams.get("field")).toBe("source");
    // P0-2: back at Add a project, the field focused as the page loads, and a toast that says it wasn't saved.
    expect(to).toEndWith("#h-add");
    const html = await page(to);
    expect(html).toContain('<input type="text" id="f-source" name="source" required spellcheck="false" autocapitalize="off" aria-describedby="help-source err-source" autofocus>');
    expect(html).toContain('<div class="toast" id="toast" role="status"><span>Not saved — check the git URL or path.</span></div>');
  });
});

describe("layout (M3, S5)", () => {
  test("a padded box holds its paragraphs: no paragraph is the box, so a sentence with typed words stays one paragraph", async () => {
    writeFileSync(userConfigPath(), "require_pairing: true\n");
    setUserConfigPath(userConfigPath());
    const ctx = { ...guard, requirePairing: true };
    for (const tab of ["config", "projects", "devices", "doctor", "logs", "stats"]) {
      const html = await page(`/settings/${tab}`, { ctx });
      expect([tab, html.match(/<p class="pad/g)]).toEqual([tab, null]);
    }
    expect(await page("/settings/devices", { ctx })).toContain('<div class="pad"><p>No device is paired. To pair one, run <span class="typed">devhq pair</span> on');
  });

  test("below 900 px the tabs are a grid three across, the fifth, without Devices, taking the rest of its row", () => {
    const css = readFileSync(join(import.meta.dir, "../src/web/assets/devhq.css"), "utf8");
    expect(css).toContain(".settabs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));");
    expect(css).toContain(".settabs a:last-child:nth-child(3n+2){grid-column:span 2}");
  });
});

describe("doctor, logs, stats", () => {
  test("doctor: each check passed, failed with its fix, or unknown; before doctor has answered, unknown", async () => {
    expect(await page("/settings/doctor")).toContain('<span class="unknown">unknown</span>: doctor hasn\'t answered yet.');
    doctor = () => [
      { name: "database", state: "passed", detail: "The ledger is current." },
      { name: "caddy", state: "failed", detail: "Caddy isn't running.", fix: "Start it:\ndevhq daemon start" },
      { name: "Herdr", state: "unknown", detail: "Herdr didn't answer." },
      { name: "codex", state: "failed", detail: "codex is at /bin/codex, but `/bin/codex --version` failed.", fix: "Run `codex --version` to see why." },
    ];
    const html = await page("/settings/doctor");
    expect(html).toContain("2 checks failed.");
    // P1-11: what failed first, then what doctor couldn't tell, then what passed.
    expect([...html.matchAll(/<span class="tag state">(\w+)<\/span> <b>([^<]+)<\/b>/g)].map((m) => `${m[1]} ${m[2]}`)).toEqual(["failed caddy", "failed codex", "unknown Herdr", "passed database"]);
    // Commands doctor marks with backticks are in the typed face, never the backticks.
    expect(html).toContain('but <span class="typed">/bin/codex --version</span> failed.</p><p>Run <span class="typed">codex --version</span> to see why.</p>');
    expect(html).toContain('<li class="srow check is-passed"><div><p><span class="tag state">passed</span> <b>database</b></p>');
    expect(html).toContain('<li class="srow check is-failed"><div><p><span class="tag state">failed</span> <b>caddy</b></p><p class="sub">Caddy isn&#39;t running.</p><p>Start it:</p><code class="cmd">devhq daemon start</code>');
    expect(html).toContain('<li class="srow check is-unknown"><div><p><span class="tag state">unknown</span> <b>Herdr</b>');
  });

  test("acme-220: a failed check is Settings › Doctor's alone; the Deck never asks doctor, and its Tidy says nothing of it", async () => {
    let asked = 0;
    doctor = () => (asked++, [{ name: "caddy", state: "failed", detail: "Caddy isn't running.", fix: "Start it:\ndevhq daemon start" }]);
    const deckHtml = await page("/");
    expect(deckHtml).toContain('data-region="deck.waiting"');
    expect(asked).toBe(0);
    expect(deckHtml).not.toContain("Caddy isn&#39;t running.");
    expect(deckHtml).not.toContain("devhq daemon start");
    const settings = await page("/settings/doctor");
    expect(asked).toBe(1);
    expect(settings).toContain('<p class="sub">Caddy isn&#39;t running.</p><p>Start it:</p><code class="cmd">devhq daemon start</code>');
  });

  test("byConcern: failed, unknown, passed, each group in doctor's own order, and the list it was given left alone", () => {
    const check = (name: string, state: CheckResult["state"]): CheckResult => ({ name, state, detail: "" });
    const given = [check("a", "passed"), check("b", "unknown"), check("c", "failed"), check("d", "passed"), check("e", "failed"), check("f", "unknown")];
    const before = given.map((c) => c.name);
    expect(byConcern(given).map((c) => `${c.state} ${c.name}`)).toEqual(["failed c", "failed e", "unknown b", "unknown f", "passed a", "passed d"]);
    expect(given.map((c) => c.name)).toEqual(before);
    expect(byConcern([])).toEqual([]);
  });

  test("doctor's and logs' tags (P1-11): failed and error in attention, passed in teal, warn amber with its word in ink", () => {
    const css = readFileSync(join(import.meta.dir, "../src/web/assets/devhq.css"), "utf8");
    expect(css).toContain(".check.is-failed .state,.lvl-error{border-color:var(--attention);background:var(--attention);color:#fff}");
    expect(css).toContain(".check.is-passed .state{border-color:var(--teal);background:var(--teal-bg);color:var(--teal-ink)}");
    expect(css).toContain(".lvl-warn{border-color:var(--amber);background:var(--amber);color:var(--ink)}");
  });

  test("logs: devhq's own, newest first, filtered by level", async () => {
    logInfo("cli", "command_start", { command: "start" });
    logWarn("ui", "action_failed", { verb: "seen", stack: "Error: at somewhere (x.ts:1:1)" });
    const all = await page("/settings/logs");
    expect(all.indexOf("action_failed")).toBeLessThan(all.indexOf("command_start"));
    // A stack is for the file: the entry shows its other fields.
    expect(all).toContain("verb=seen");
    expect(all).not.toContain("at somewhere");
    const warned = await page("/settings/logs?level=warn");
    expect(warned).toContain("action_failed");
    expect(warned).not.toContain("command_start");
    expect(warned).toContain('<a href="/settings/logs?level=warn" aria-current="true">warn and up</a>');
  });

  test("logs (P1-11): each level a tag of its own, and the time the row's first cell itself, as every other log's", async () => {
    logInfo("cli", "command_start", { command: "start" });
    logWarn("ui", "action_failed", { verb: "seen" });
    const html = await page("/settings/logs");
    const levels = [...html.matchAll(/<li class="ev"><time datetime="[^"]+">.*?<\/time><p><span class="tag lvl lvl-(\w+)">(\w+)<\/span> <span class="typed">(\w+) · /g)].map((m) => m.slice(1).join(" "));
    expect(levels).toEqual(["warn warn ui", "info info cli"]);
    expect(html).not.toContain('<li class="ev"><span>');
  });

  test("stats: v1's, rehoused, over a range", async () => {
    createTicket({ project: "app", title: "One" });
    const html = await page("/settings/stats?range=7d");
    expect(html).toContain('<div><dt class="label">Tickets made</dt><dd>1</dd></div>');
    expect(html).toContain('<a href="/settings/stats?range=7d" aria-current="true">7 days</a>');
  });

  test("stats name statuses as the interface does, in route order, never the database's names (S6)", async () => {
    for (const [title, status] of [["A", "done"], ["B", "blocked"], ["C", "in_review"], ["D", "refined"], ["E", "inbox"], ["F", "in_progress"]] as const) {
      const t = createTicket({ project: "app", title });
      if (status !== "inbox") updateTicket(t.slug, { status });
    }
    const html = await page("/settings/stats?range=7d");
    const now = html.slice(html.indexOf("<h3>Tickets now</h3>"));
    expect(now).toContain(
      '<a href="/chart?status=inbox">To do <span class="typed">1</span></a> · <a href="/chart?status=refined">Ready <span class="typed">1</span></a> · <a href="/chart?status=in_progress">In progress <span class="typed">1</span></a> · <a href="/chart?status=in_review">In review <span class="typed">1</span></a> · <a href="/chart?status=blocked">Blocked <span class="typed">1</span></a> · <a href="/chart?status=done">Done <span class="typed">1</span></a>',
    );
    const rows = [...html.matchAll(/<tr><th scope="row">([^<]+)<\/th>/g)].map((m) => m[1]);
    expect(rows).toEqual(["To do", "Ready", "In progress", "In review", "Blocked"]);
    for (const name of ["inbox", "refined", "in_progress", "in_review"]) expect(html).not.toContain(`>${name}<`);
  });

  test("Tickets now links each status to the Chart filtered to it (P1-5), as the Chart reads it; archived too; one devhq doesn't know stays words", async () => {
    const t = createTicket({ project: "app", title: "Old" });
    updateTicket(t.slug, { status: "archived" });
    const chart = await page("/chart?status=archived");
    expect(chart).toContain("Old");
    const html = settingsPage({
      body: {
        tab: "stats",
        range: "7d",
        stats: {
          range: { from: 0, to: 1 },
          totals: { tickets_created: 0, tickets_done: 0, workspaces_created: 0, workspaces_cleaned: 0, projects_added: 0 },
          time_in_state: [],
          current_status_mix: [{ status: "someday", count: 2 }, { status: "archived", count: 3 }],
        },
      },
      frame: { service: { running: true }, canChange: true, machine: "devbox", waiting: 0 },
      requirePairing: false,
      now: 0,
      done: null,
      refused: null,
      armed: null,
    });
    expect(html).toContain('<h3>Tickets now</h3>\n    <p><a href="/chart?status=archived">Archived <span class="typed">3</span></a> · someday <span class="typed">2</span></p>');
  });

  test("stats' boxes (P1-5): a long label wraps, never cut off; two across below 900 px, the fifth taking its row, ruled only between", async () => {
    const html = await page("/settings/stats?range=7d");
    expect([...html.matchAll(/<div><dt class="label">([^<]+)<\/dt>/g)].map((m) => m[1])).toEqual(["Tickets made", "Tickets done", "Workspaces made", "Workspaces removed", "Projects added"]);
    const css = readFileSync(join(import.meta.dir, "../src/web/assets/devhq.css"), "utf8");
    expect(css).toContain(".glance dt{line-height:1.25;overflow-wrap:anywhere}");
    expect(css).not.toContain("text-overflow:ellipsis}\n.glance dd");
    expect(css).toContain(`@container page (max-width: 899px){
  .glance.stats>div:nth-child(odd){border-left:0}
  .glance.stats>div:nth-child(n+3){border-top:1px solid var(--ink)}
  .glance.stats>div:last-child:nth-child(odd){grid-column:1 / -1}
}`);
  });

  test("chrome tab: shows download link, install steps, host/port, and hides token behind details (or omits when unpaired)", async () => {
    const html = await page("/settings/chrome");
    expect(html).toContain("<title>Chrome · Settings · devhq</title>");
    expect(html).toContain('href="/chrome/extension.zip"');
    expect(html).toContain("chrome://extensions");
    expect(html).toContain("Load unpacked");
    expect(html).toContain("Reveal bearer token");

    const unpaired = settingsPage({
      body: {
        tab: "chrome",
        build: { buildId: "abc123def456", version: "0.2.0", versionName: "0.2.0-beta", extensionId: "nikalfpppjdddagllaafnpcgfhbcmbbn" },
        host: "192.168.0.10",
        port: "8558",
        token: "secret-should-not-leak",
      },
      frame: { service: { running: true }, canChange: false, machine: "dev-server", waiting: 0 },
      requirePairing: true,
      now: 0,
      done: null,
      refused: null,
      armed: null,
    });
    expect(unpaired).not.toContain("secret-should-not-leak");
    expect(unpaired).toContain("devhq chrome token");
    expect(unpaired).toContain('href="/pair"');

    const unbuilt = settingsPage({
      body: { tab: "chrome", build: null, host: "192.168.0.10", port: "8558", token: null },
      frame: { service: { running: true }, canChange: true, machine: "dev-server", waiting: 0 },
      requirePairing: false,
      now: 0,
      done: null,
      refused: null,
      armed: null,
    });
    expect(unbuilt).toContain("bun run ext:build");
    expect(unbuilt).not.toContain('href="/chrome/extension.zip"');
  });
});

describe("devhq config show and set, the same verbs on the command line", () => {
  test("set checks each value first and saves; show prints them; require_pairing is refused", () => {
    const e = setupE2E();
    const json = (r: { stdout: string }) => JSON.parse(r.stdout.trim().split("\n").at(-1)!);
    expect(json(e.run(["config", "set", "--org", "acme", "--min_free_memory_mb", "2048", "--json"]))).toMatchObject({ ok: true, changed: ["org", "min_free_memory_mb"] });
    expect(json(e.run(["config", "show", "--json"]))).toMatchObject({ ok: true, config: { org: "acme", min_free_memory_mb: 2048, require_pairing: false }, editable: ["org", "base_domain", "quiet_nudges", "min_free_memory_mb"] });
    const wrong = e.run(["config", "set", "--org", "My Org", "--json"]);
    expect(wrong.status).not.toBe(0);
    expect(json(wrong)).toMatchObject({ ok: false, error: { code: "SETTING_INVALID" } });
    // The fuel thresholds are no settings any more (acme-169): refused by name, nothing written.
    for (const flag of ["--fuel_warn_pct", "--fuel_refuse_pct"]) {
      const gone = e.run(["config", "set", flag, "70", "--json"]);
      expect(gone.status).not.toBe(0);
      expect(json(gone)).toMatchObject({ ok: false, error: { code: "USAGE" } });
      expect(json(gone).error.message).toContain(`Unknown flag: ${flag}`);
    }
    expect(readFileSync(join(e.home, ".devhq", "config.yaml"), "utf8")).not.toContain("fuel_");
    expect(json(e.run(["config", "set", "--require_pairing", "--json"]))).toMatchObject({ ok: false, error: { code: "PAIRING_SET_IN_FILE" } });
    expect(readFileSync(join(e.home, ".devhq", "config.yaml"), "utf8")).not.toContain("require_pairing");
    expect(stripAnsi(e.run(["config", "show"]).stdout)).toContain("min_free_memory_mb  2048");
    expect(stripAnsi(e.run(["config", "show"]).stdout)).not.toContain("fuel_");
  });
});
