/**
 * The file editors' pages (web/project-files.ts, decision #37): a project's
 * files under Settings › Projects, each edited by a form that posts with
 * scripts off, behind the guard; a refused save answered with the editor,
 * his text kept and why beside it. Every repo is a temp folder and the
 * primer template a temp copy; nothing touches a real repo or devhq's own.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import type { Terminal } from "../src/core/agents/terminal";
import { resetDbPath, setDbPath } from "../src/core/db";
import { findDevice } from "../src/core/devices";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { PRIMER_TEMPLATE, setPrimerOverrideFolder } from "../src/core/primer";
import { sha256 } from "../src/core/project-files";
import { setRaceSeam } from "../src/core/pinned-file";
import { archiveProject, listProjects, registerProject } from "../src/core/registry";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { handleRequest } from "../src/server/app";
import type { GuardContext, ServedHosts } from "../src/server/guard";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { cleanupTmpDirs, tmpDir } from "./helpers";

const SERVED: ServedHosts = { names: new Set(["localhost", "127.0.0.1", "devbox", "192.168.0.10"]), domain: "dev.localhost", machine: "devbox" };
const guard: GuardContext = { served: SERVED, requirePairing: false, findDevice };
const LOCAL = "::ffff:127.0.0.1";
const HOST = "127.0.0.1:18558";
const PHONE = { host: "192.168.0.10:18558", from: "::ffff:192.168.0.20" };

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

const YAML = "project:\n  name: app\n  workspaces_dir: ~/workspaces/app\nservices:\n  web:\n    path: .\n    port: 3000\n    start: bun run dev\n";

let web: WebContext;
let repo: string;

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "config.yaml"));
  setLogPath(join(dir, "logs"));
  web = webContext({
    backends: { hc: idle, tmux: { ...idle, id: "tmux" } },
    openTranscripts: () => null,
    tidy: { doctor: () => [] },
    readFuel: async () => [],
    supervising: true,
    regions: regionsNow,
  });
  repo = tmpDir();
  writeFileSync(join(repo, "devhq.yaml"), YAML);
  writeFileSync(join(repo, "AGENTS.md"), "# app\nRun the tests.\n");
  symlinkSync("AGENTS.md", join(repo, "CLAUDE.md"));
  mkdirSync(join(repo, ".devhq", "templates", "default"), { recursive: true });
  writeFileSync(join(repo, ".devhq", "templates", "default", "NOTES.md"), "{{branch}}\n");
  registerProject("app", repo);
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
  return handleRequest(req, o.from ?? LOCAL, o.ctx ?? guard, () => web) as Promise<Response>;
}

const post = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}, o: Parameters<typeof call>[1] = {}) =>
  call(path, { method: "POST", headers: { origin: `http://${o.host ?? HOST}`, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString(), ...o });

const page = async (path: string, o: Parameters<typeof call>[1] = {}) => (await call(path, o)).text();

/** The value of the hidden field `name` in a page's form. */
const hidden = (html: string, name: string): string => new RegExp(`<input type="hidden" name="${name}" value="([^"]*)">`).exec(html)![1]!;
/** The text in the editor's box, as a browser reads it (the parser drops the new line right after <textarea>). */
const boxText = (html: string): string =>
  /<textarea id="f-text"[^>]*>\n([\s\S]*?)<\/textarea>/.exec(html)![1]!.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

const EDIT = "/settings/projects/app/edit";
const DETAILS = "/settings/projects/app/details";

/** A git repo in a folder of its own, with `yaml` as its devhq.yaml. */
function gitRepo(yaml = YAML): string {
  const at = tmpDir();
  spawnSync("git", ["init", "-q", "-b", "main", at]);
  writeFileSync(join(at, "devhq.yaml"), yaml);
  return at;
}

describe("Settings › Projects leads to each project's files", () => {
  test("each live project has Edit, its repo on disk or not, and a quiet link to its tickets; the tab says where devhq's own primer template is edited", async () => {
    registerProject("gone", join(tmpDir(), "not-here"));
    registerProject("old", tmpDir());
    archiveProject("old");
    const html = await page("/settings/projects");
    expect(html).toContain('<a class="btn ghost sm" href="/settings/projects/app">Edit<span class="sr"> app</span></a>');
    expect(html).toContain('<a class="btn ghost sm" href="/settings/projects/gone">Edit<span class="sr"> gone</span></a>');
    expect(html).toContain('<p class="sub">0 workspaces · <a href="/chart?project=app">Tickets<span class="sr"> of app</span></a></p>');
    // An archived one is brought back before it is edited.
    expect(html).not.toContain('href="/settings/projects/old"');
    expect(html).not.toContain("Its files");
    expect(html).toContain('<a href="/settings/primer">the agent primer</a>');
  });

  test("a project's page lists devhq.yaml, CLAUDE.md saying it writes AGENTS.md, and its templates, each with Edit", async () => {
    const res = await call("/settings/projects/app");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<h2 id="h-files">app&#39;s files</h2>');
    expect(html).toContain('<a href="/settings/projects" aria-current="page">Projects</a>');
    for (const rel of ["devhq.yaml", "CLAUDE.md", ".devhq/templates/default/NOTES.md"]) {
      expect(html).toContain(`href="${EDIT}?file=${encodeURIComponent(rel)}"`);
    }
    expect(html).toContain('A link to <span class="typed">AGENTS.md</span>: a save writes <span class="typed">AGENTS.md</span>, and the link stays.');
    expect(html).not.toContain("file=AGENTS.md");
  });

  test("a project devhq doesn't have is a 404 that says so", async () => {
    const res = await call("/settings/projects/nope");
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("devhq has no project called nope.");
  });

  test("a name an object has of its own (toString, constructor, __proto__) is no project: a 404, never a 500", async () => {
    for (const name of ["toString", "constructor", "__proto__", "valueOf", "hasOwnProperty"]) {
      const list = await call(`/settings/projects/${name}`);
      expect([name, list.status]).toEqual([name, 404]);
      expect(await list.text()).toContain(`devhq has no project called ${name}.`);
      expect([name, (await call(`/settings/projects/${name}/edit?file=devhq.yaml`)).status]).toEqual([name, 404]);
      expect([name, (await post(`/settings/projects/${name}/edit`, { file: "devhq.yaml", was: sha256(""), text: "x" })).status]).toEqual([name, 404]);
    }
  });

  test("a templates folder devhq can't read is said on the list, and every other file still opens and saves", async () => {
    const locked = join(repo, ".devhq", "templates", "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "x.md"), "x\n");
    chmodSync(locked, 0o000);
    try {
      const res = await call("/settings/projects/app");
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("devhq can&#39;t read the folder .devhq/templates/locked.");
      expect(html).toContain(`href="${EDIT}?file=CLAUDE.md"`);
      const editor = await page(`${EDIT}?file=devhq.yaml`);
      const saved = await post(EDIT, { file: "devhq.yaml", was: hidden(editor, "was"), text: `${YAML}# kept\n` });
      expect(saved.status).toBe(303);
      expect(readFileSync(join(repo, "devhq.yaml"), "utf8")).toBe(`${YAML}# kept\n`);
    } finally {
      chmodSync(locked, 0o755);
    }
  });
});

describe("a project's details: its name and repo folder, above its files (acme-230)", () => {
  const input = (key: string, value: string, extra = "") =>
    `<input type="text" id="f-${key}" name="${key}" value="${value}" required spellcheck="false" autocapitalize="off" autocomplete="off" aria-describedby="help-${key}${extra}`;

  test("its page opens with the form, its name and folder filled in, above the files, the breadcrumb once at the top", async () => {
    const html = await page("/settings/projects/app");
    const details = html.indexOf('<h2 id="h-details">Project details</h2>');
    expect(details).toBeGreaterThan(-1);
    expect(details).toBeLessThan(html.indexOf('<h2 id="h-files">app&#39;s files</h2>'));
    expect(html).toContain(`<form method="post" action="${DETAILS}" class="pad settings-form">`);
    expect(html).toContain(`${input("name", "app")}">`);
    expect(html).toContain(`${input("repo", repo)}">`);
    expect(html).toContain('<p class="field-help" id="help-name">Renames this project across its tickets, workspaces, views, and devhq.yaml.</p>');
    expect(html).toContain('<button type="submit" class="btn">Save changes</button>');
    expect(html.match(/<nav class="crumbs pad-crumbs"/g)?.length).toBe(1);
    expect(html.indexOf('<nav class="crumbs pad-crumbs"')).toBeLessThan(html.indexOf(`action="${DETAILS}"`));
  });

  test("a rename goes to the page at its new name, which says so and that devhq.yaml followed; the old address is no project", async () => {
    const res = await post(DETAILS, { name: "shop", repo });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/settings/projects/shop?done=saved&was=app&yaml=updated");
    expect(Object.keys(listProjects())).toEqual(["shop"]);
    expect(readFileSync(join(repo, "devhq.yaml"), "utf8")).toBe(YAML.replace("name: app", "name: shop"));
    const html = await page(res.headers.get("location")!);
    expect(html).toContain('<div class="toast" id="toast" role="status"><span>Renamed app to shop.</span></div>');
    expect(html).toContain(`${input("name", "shop")}">`);
    expect(html).toContain('<p class="field-help">Its <span class="typed">devhq.yaml</span> names it shop now. Commit that change, so its branches\' worktrees name it so too.</p>');
    expect(html).toContain('<h2 id="h-files">shop&#39;s files</h2>');
    expect((await call("/settings/projects/app")).status).toBe(404);
  });

  test("pointing it at its repo's new folder saves it; the same name and folder change nothing", async () => {
    const moved = gitRepo();
    const res = await post(DETAILS, { name: "app", repo: moved });
    expect(res.headers.get("location")).toBe("/settings/projects/app?done=saved");
    expect(listProjects().app.repo).toBe(moved);
    expect(await page(res.headers.get("location")!)).toContain("<span>Saved project changes.</span>");
    const again = await post(DETAILS, { name: " app ", repo: `${moved}/` });
    expect(again.headers.get("location")).toBe("/settings/projects/app?done=unchanged");
    expect(await page(again.headers.get("location")!)).toContain("<span>Nothing changed: it already had that name and folder.</span>");
  });

  test("a refusal comes back to the form with what he typed, why beside the field it was about, that field focused", async () => {
    registerProject("other", tmpDir());
    const taken = await post(DETAILS, { name: "other", repo });
    const to = taken.headers.get("location")!;
    const q = new URL(to, "http://x").searchParams;
    expect([q.get("field"), q.get("name"), q.get("repo")]).toEqual(["name", "other", repo]);
    expect(to).toEndWith("#h-details");
    const html = await page(to);
    expect(html).toContain(`${input("name", "other", " err-name")}" autofocus>`);
    expect(html).toContain('<p class="field-error" id="err-name">There is a project called other already. Give it another name.</p>');
    expect(html).toContain('<div class="toast" id="toast" role="status"><span>Not saved — check the project name.</span></div>');

    const nowhere = join(tmpDir(), "nowhere");
    const missing = await page((await post(DETAILS, { name: "app", repo: nowhere })).headers.get("location")!);
    expect(missing).toContain(`${input("repo", nowhere, " err-repo")}" autofocus>`);
    expect(missing).toContain(`<p class="field-error" id="err-repo">Path does not exist: ${nowhere} Double-check the path.</p>`);
    expect(missing).toContain("<span>Not saved — check the repository path.</span>");

    for (const name of ["", "a/b", ".."]) {
      const bad = new URL((await post(DETAILS, { name, repo })).headers.get("location")!, "http://x").searchParams;
      expect([name, bad.get("field")]).toEqual([name, "name"]);
    }
    expect(Object.keys(listProjects()).sort()).toEqual(["app", "other"]);
    expect(listProjects().app.repo).toBe(repo);
  });

  test("a project whose repo isn't on disk keeps the form, to point it at where the repo went", async () => {
    const gone = join(tmpDir(), "moved-away");
    registerProject("gone", gone);
    const html = await page("/settings/projects/gone");
    expect(html).toContain('<span class="tag">not on disk</span> Point it at the folder the repo is in now.');
    expect(html).toContain("Its repo isn't on disk, so there is nothing to edit.");
    const found = gitRepo(YAML.replace("name: app", "name: gone"));
    const res = await post("/settings/projects/gone/details", { name: "gone", repo: found });
    expect(res.headers.get("location")).toBe("/settings/projects/gone?done=saved");
    expect(listProjects().gone.repo).toBe(found);
  });

  test("a devhq.yaml it couldn't rename in is said, on the page and in the toast; the rename stands", async () => {
    writeFileSync(join(repo, "devhq.yaml"), "project: { name: app, workspaces_dir: ~/w }\n");
    const res = await post(DETAILS, { name: "shop", repo });
    const html = await page(res.headers.get("location")!);
    expect(html).toContain("<span>Renamed app to shop. Its devhq.yaml still names it app.</span>");
    expect(html).toContain('<p class="field-error" role="alert">Its <span class="typed">devhq.yaml</span> still names it app: project.name couldn&#39;t be set in place: edit the file by hand. Change <span class="typed">project.name</span> there by hand.</p>');
    expect(Object.keys(listProjects())).toEqual(["shop"]);
  });

  test("a page's script is answered with the toast and the verb's result", async () => {
    const res = await post(DETAILS, { name: "shop", repo }, { accept: "application/json" });
    expect(await res.json()).toMatchObject({ ok: true, toast: "Renamed app to shop.", result: { name: "shop", was: "app", yamlUpdated: true } });
    const refused = await post("/settings/projects/shop/details", { name: "", repo }, { accept: "application/json" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ ok: false, error: { code: "USAGE", field: "name" } });
  });

  test("a device that can't change things reads the form read only, with Pair this device in place of Save", async () => {
    const html = await page("/settings/projects/app", { ...PHONE, ctx: { ...guard, requirePairing: true } });
    expect(html).toContain(`${input("name", "app")}" readonly>`);
    expect(html).not.toContain("Save changes");
    expect(html).toContain('<a class="btn ghost sm" href="/pair">Pair this device</a>');
  });
});

describe("editing a file (scripts off: a form post and a redirect)", () => {
  test("CLAUDE.md opens AGENTS.md's text; Save writes AGENTS.md in its own line endings, keeps the link, and comes back saying so", async () => {
    const html = await page(`${EDIT}?file=CLAUDE.md`);
    expect(html).toContain(`Writes <span class="typed">${join(repo, "AGENTS.md")}</span>.`);
    expect(html).toContain('<span class="typed">CLAUDE.md</span> is a link to <span class="typed">AGENTS.md</span>: a save writes <span class="typed">AGENTS.md</span>, and the link stays as it is.');
    expect(boxText(html)).toBe("# app\nRun the tests.\n");
    expect(hidden(html, "was")).toBe(sha256("# app\nRun the tests.\n"));
    expect(html).toContain(`<form method="post" action="${EDIT}" class="pad settings-form file-form" data-file-editor>`);
    const res = await post(EDIT, { file: "CLAUDE.md", was: hidden(html, "was"), text: "# app\r\nRun every test.\r\n" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`${EDIT}?file=CLAUDE.md&done=saved&writes=AGENTS.md`);
    expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toBe("# app\nRun every test.\n");
    expect([lstatSync(join(repo, "CLAUDE.md")).isSymbolicLink(), readlinkSync(join(repo, "CLAUDE.md"))]).toEqual([true, "AGENTS.md"]);
    const after = await page(res.headers.get("location")!);
    expect(after).toContain("Saved AGENTS.md.");
    expect(boxText(after)).toBe("# app\nRun every test.\n");
    // The same text again changes nothing, and says so.
    const same = await post(EDIT, { file: "CLAUDE.md", was: hidden(after, "was"), text: "# app\nRun every test.\n" });
    expect(same.headers.get("location")).toBe(`${EDIT}?file=CLAUDE.md&done=unchanged`);
    expect(await page(same.headers.get("location")!)).toContain("Nothing changed: it already said that.");
  });

  test("a file changed since he opened it: refused with the editor again, his text kept, why under the label and above the box, saying a second Save writes his text over it, and what it holds now beneath; a second Save is his to make", async () => {
    const was = hidden(await page(`${EDIT}?file=CLAUDE.md`), "was");
    writeFileSync(join(repo, "AGENTS.md"), "# app\nsomeone else's\n");
    const res = await post(EDIT, { file: "CLAUDE.md", was, text: "# app\nmine <b>\n" });
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(boxText(html)).toBe("# app\nmine <b>\n");
    // F12: his text isn't saved: the page comes back marked so, as the Chart marks his text, and its script asks before he leaves it.
    expect(html).toContain('<textarea id="f-text" name="text" class="file-text unsaved"');
    expect(html).toContain('<button type="submit" class="btn">Save</button><span class="not-saved">not saved</span>');
    // S16: in view as the page answers, however tall the box: under the label, above the box.
    expect(html).toContain('<label for="f-text">Its text</label><p class="field-error" id="err-text" role="alert">CLAUDE.md changed since you opened it, so your text wasn&#39;t saved over it. What it holds now is below your text. Saving again writes your text over it.</p><textarea id="f-text"');
    expect(html).toContain('<summary>What <span class="typed">AGENTS.md</span> holds now</summary><pre class="note-text"># app\nsomeone else&#39;s\n</pre>');
    expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toBe("# app\nsomeone else's\n");
    // Its was is now what the file holds, so saving again puts his text over it, deliberately.
    expect(hidden(html, "was")).toBe(sha256("# app\nsomeone else's\n"));
    expect((await post(EDIT, { file: "CLAUDE.md", was: hidden(html, "was"), text: boxText(html) })).status).toBe(303);
    expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toBe("# app\nmine <b>\n");
  });

  test("a refusal never hands back a `was` for text it doesn't show (the S4-J review's 5): a save without one shows what the file holds now", async () => {
    writeFileSync(join(repo, "AGENTS.md"), "# app\nsomeone else's\n");
    const res = await post(EDIT, { file: "CLAUDE.md", text: "# app\nstale\n" });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(boxText(html)).toBe("# app\nstale\n");
    expect(html).toContain('<summary>What <span class="typed">AGENTS.md</span> holds now</summary><pre class="note-text"># app\nsomeone else&#39;s\n</pre>');
    expect(hidden(html, "was")).toBe(sha256("# app\nsomeone else's\n"));
    expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toBe("# app\nsomeone else's\n");
  });

  test("a devhq.yaml refused while the file changes underneath keeps the `was` he sent, so his next Save can't go over the change unseen", async () => {
    const opened = hidden(await page(`${EDIT}?file=devhq.yaml`), "was");
    const theirs = `${YAML}# theirs\n`;
    // The file changes after the save's check and before the page that refuses it reads the file again.
    let opening = 0;
    setRaceSeam((step) => {
      if (step === "opening" && ++opening === 2) writeFileSync(join(repo, "devhq.yaml"), theirs);
    });
    try {
      const res = await post(EDIT, { file: "devhq.yaml", was: opened, text: YAML.replace("    port: 3000\n", "") });
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(hidden(html, "was")).toBe(opened);
      expect(html).not.toContain("holds now");
      setRaceSeam(null);
      const again = await post(EDIT, { file: "devhq.yaml", was: hidden(html, "was"), text: `${YAML}# mine\n` });
      expect(again.status).toBe(409);
      expect(await again.text()).toContain("# theirs");
      expect(readFileSync(join(repo, "devhq.yaml"), "utf8")).toBe(theirs);
    } finally {
      setRaceSeam(null);
    }
  });

  test("devhq.yaml devhq's reader can't read is refused, his text kept beside devhq's reason; the file is untouched", async () => {
    const html = await page(`${EDIT}?file=devhq.yaml`);
    expect(html).toContain("Checked with devhq&#39;s own reader before it is saved");
    const broken = YAML.replace("    port: 3000\n", "");
    const res = await post(EDIT, { file: "devhq.yaml", was: hidden(html, "was"), text: broken });
    expect(res.status).toBe(400);
    const again = await res.text();
    expect(boxText(again)).toBe(broken);
    expect(again).toContain("devhq can&#39;t read that devhq.yaml, so it wasn&#39;t saved. Service &quot;web&quot; is missing `port`.");
    expect(again).not.toContain("holds now");
    expect(readFileSync(join(repo, "devhq.yaml"), "utf8")).toBe(YAML);
  });

  test("a devhq.yaml of two documents, or with a cycle, is a 400 with his text kept and why, never a 500 (the S4-J review's 3 and 4)", async () => {
    const was = hidden(await page(`${EDIT}?file=devhq.yaml`), "was");
    const cases: [string, string][] = [
      [`---\n${YAML}---\nextra: 1\n`, "devhq.yaml holds more than one YAML document (a second --- starts another), and devhq reads one."],
      [YAML.replace("    start: bun run dev\n", "    start: bun run dev\n    depends_on: [web]\n"), "Circular dependency in services: web → web."],
    ];
    for (const [text, said] of cases) {
      const res = await post(EDIT, { file: "devhq.yaml", was, text });
      expect([said, res.status]).toEqual([said, 400]);
      const again = await res.text();
      expect(boxText(again)).toBe(text);
      expect(again).toContain(said.replace(/'/g, "&#39;"));
    }
    expect(readFileSync(join(repo, "devhq.yaml"), "utf8")).toBe(YAML);
  });

  test("a file it doesn't offer is a 404 and writes nothing, however it is named", async () => {
    for (const file of ["README.md", "../outside.md", "AGENTS.md", join(repo, "devhq.yaml")]) {
      const res = await post(EDIT, { file, was: sha256(""), text: "x" });
      expect([file, res.status]).toEqual([file, 404]);
      expect((await call(`${EDIT}?file=${encodeURIComponent(file)}`)).status).toBe(404);
    }
    expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toBe("# app\nRun the tests.\n");
  });

  test("a save from another site, or from an unpaired device when pairing is required, never reaches the file (nor renames the project)", async () => {
    for (const ask of [{}, { ...PHONE, ctx: { ...guard, requirePairing: true } }]) {
      const res = await post(DETAILS, { name: "shop", repo }, "host" in ask ? {} : { origin: "https://example.com" }, ask);
      expect(res.status).toBe(403);
    }
    expect(Object.keys(listProjects())).toEqual(["app"]);
    const was = sha256("# app\nRun the tests.\n");
    const cross = await post(EDIT, { file: "CLAUDE.md", was, text: "x\n" }, { origin: "https://example.com" });
    expect(cross.status).toBe(403);
    const pairingOn = { ...guard, requirePairing: true };
    const unpaired = await post(EDIT, { file: "CLAUDE.md", was, text: "x\n" }, {}, { ...PHONE, ctx: pairingOn });
    expect(unpaired.status).toBe(403);
    expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toBe("# app\nRun the tests.\n");
    // That device reads the editor with Pair this device in place of Save, its box read only.
    const html = await page(`${EDIT}?file=CLAUDE.md`, { ...PHONE, ctx: pairingOn });
    expect(html).toContain('<a class="btn ghost sm" href="/pair">Pair this device</a>');
    expect(html).not.toContain(">Save</button>");
    expect(html).toMatch(/<textarea id="f-text"[^>]* readonly>/);
    // Nothing it could lose: the script asks nothing before it leaves.
    expect(html).not.toContain("data-file-editor");
  });
});

describe("the agent primer template: his own copy in ~/.devhq/templates/agents/, never devhq's checkout", () => {
  let folder: string;
  beforeEach(() => {
    folder = join(tmpDir(), "templates", "agents");
    setPrimerOverrideFolder(folder);
  });
  afterEach(() => setPrimerOverrideFolder(null));
  const checkout = () => readFileSync(PRIMER_TEMPLATE, "utf8");

  test("without a copy the page says primers come from devhq's own, and its editor shows that text; a save makes his copy, says how many primers it wrote again, and leaves devhq's own as it ships", async () => {
    const before = checkout();
    const list = await page("/settings/primer");
    expect(list).toContain('<h2 id="h-files">The agent primer</h2>');
    // M7, ruling 6: Exact wording for the primer status banner.
    const own = `devhq's own, as shipped. A save makes your copy in <span class="typed">${join(folder, "AGENTS.md")}</span>. devhq's own file is never changed.`;
    const saves = "A save writes every folder workspace's primer again.";
    expect(list).toContain(own);
    expect(list).toContain(saves);
    expect(list).not.toContain("in its checkout");
    expect(list).toContain('href="/settings/primer/edit?file=AGENTS.md"');
    expect(list).not.toContain("/settings/primer/back");
    const editor = await page("/settings/primer/edit?file=AGENTS.md");
    expect(editor).toContain(`Writes <span class="typed">${join(folder, "AGENTS.md")}</span>.`);
    expect(editor).toContain(own);
    expect(editor).toContain(saves);
    expect(boxText(editor)).toBe(before);
    expect(editor).not.toContain("/settings/primer/back");
    // S16: the page's script asks before leaving with unsaved text, on an editor that can save.
    expect(editor).toContain('<form method="post" action="/settings/primer/edit" class="pad settings-form file-form" data-file-editor>');
    const res = await post("/settings/primer/edit", { file: "AGENTS.md", was: hidden(editor, "was"), text: `${before}Be brief.\n` });
    expect(res.headers.get("location")).toBe("/settings/primer/edit?file=AGENTS.md&done=saved&writes=AGENTS.md&primers=0");
    expect(readFileSync(join(folder, "AGENTS.md"), "utf8")).toBe(`${before}Be brief.\n`);
    expect(checkout()).toBe(before);
    const after = await page(res.headers.get("location")!);
    expect(after).toContain("Saved AGENTS.md. No folder workspace&#39;s primer needed writing again.");
    const yours = `Yours, in <span class="typed">${join(folder, "AGENTS.md")}</span>. It doesn't follow devhq's upgrades.`;
    expect(after).toContain(yours);
    expect(after).not.toContain("/settings/primer/back");
    const mine = await page("/settings/primer");
    expect(mine).toContain(yours);
    expect(mine).toContain("A save writes every folder workspace's primer again.");
  });

  test("Go back to devhq's own, beside his copy's Edit, asks twice: the first press arms it, \"Press again to remove\", with a token for the copy shown; the second deletes the copy, writes every primer again, and says devhq's own is used again", async () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "AGENTS.md"), "# Mine {{name}}\n");
    const list = await page("/settings/primer");
    const row = list.slice(list.indexOf('<li class="srow">'), list.indexOf("</li>", list.indexOf('<li class="srow">')));
    expect(row).toContain('<div class="acts"><a class="btn ghost sm" href="/settings/primer/edit?file=AGENTS.md">Edit<span class="sr"> AGENTS.md</span></a><form method="post" action="/settings/primer/back" class="file-back">');
    const form = /<form method="post" action="\/settings\/primer\/back"[^>]*>[\s\S]*?<\/form>/.exec(list)![0];
    expect(form).toContain(`<input type="hidden" name="was" value="${sha256("# Mine {{name}}\n")}">`);
    expect(form).toContain('<input type="hidden" name="token" value="">');
    expect(form).toContain(`<button type="submit" class="btn sm ghost">Go back to devhq&#39;s own</button>`);
    // A first press with no token deletes nothing: it comes back armed.
    const first = await post("/settings/primer/back", { was: sha256("# Mine {{name}}\n"), token: "" });
    expect(first.status).toBe(303);
    expect(first.headers.get("location")!.startsWith("/settings/primer?back=")).toBe(true);
    expect(existsSync(join(folder, "AGENTS.md"))).toBe(true);
    const armed = await page(first.headers.get("location")!);
    expect(armed).toContain('<form method="post" action="/settings/primer/back" class="file-back" data-armed="1">');
    expect(armed).toContain('<button type="submit" class="btn sm">Press again to remove</button>');
    expect(armed).toContain("It deletes your copy, and every folder workspace's primer is written again from devhq's own.");
    const token = /<input type="hidden" name="token" value="([^"]+)">/.exec(armed)![1]!;
    const second = await post("/settings/primer/back", { was: sha256("# Mine {{name}}\n"), token });
    expect(second.headers.get("location")).toBe("/settings/primer?done=back");
    expect(existsSync(join(folder, "AGENTS.md"))).toBe(false);
    const back = await page(second.headers.get("location")!);
    expect(back).toContain("<span>Your copy is deleted. devhq's own is used again.</span>");
    expect(back).toContain("devhq's own, as shipped.");
    expect(back).not.toContain("/settings/primer/back");
    expect(boxText(await page("/settings/primer/edit?file=AGENTS.md"))).toBe(checkout());
    // The token was good once: brought again, it asks again and deletes nothing.
    writeFileSync(join(folder, "AGENTS.md"), "# Mine {{name}}\n");
    const again = await post("/settings/primer/back", { was: sha256("# Mine {{name}}\n"), token });
    expect(new URL(again.headers.get("location")!, "http://x").searchParams.get("why")).toBe("That confirmation has been used already, so it asks again.");
    expect(existsSync(join(folder, "AGENTS.md"))).toBe(true);
  });

  test("the r9b review's 7: a first press on a copy changed since its page was drawn says why it didn't ask, and the next press asks for the copy as it is now", async () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "AGENTS.md"), "# Mine\n");
    const was = sha256("# Mine\n");
    writeFileSync(join(folder, "AGENTS.md"), "# Changed in another tab\n");
    const first = await post("/settings/primer/back", { was, token: "" });
    expect(first.status).toBe(303);
    const said = await page(first.headers.get("location")!);
    expect(said).not.toContain('data-armed="1"');
    expect(said).toContain("Your copy changed since this page showed it, so Go back to devhq&#39;s own didn&#39;t ask. Press it again to remove your copy as it is now.");
    expect(said).toContain(`<input type="hidden" name="was" value="${sha256("# Changed in another tab\n")}">`);
    const again = await post("/settings/primer/back", { was: sha256("# Changed in another tab\n"), token: "" });
    expect(await page(again.headers.get("location")!)).toContain('data-armed="1"');
    expect(existsSync(join(folder, "AGENTS.md"))).toBe(true);
  });

  test("a copy changed since its page was drawn is not deleted: refused, saying so", async () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "AGENTS.md"), "# Mine\n");
    const was = sha256("# Mine\n");
    const first = await post("/settings/primer/back", { was, token: "" });
    const token = new URL(first.headers.get("location")!, "http://x").searchParams.get("back")!;
    writeFileSync(join(folder, "AGENTS.md"), "# Changed in another tab\n");
    const res = await post("/settings/primer/back", { was, token });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("Your copy changed since you opened it, so it wasn&#39;t deleted.");
    expect(readFileSync(join(folder, "AGENTS.md"), "utf8")).toBe("# Changed in another tab\n");
  });
});
