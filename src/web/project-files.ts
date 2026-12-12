/**
 * The file editors (decision #37), under Settings › Projects: a project's
 * files on its own page, `/settings/projects/<name>`, under its details (its
 * name and repo folder, posted to `…/details`), and the agent
 * primer template at `/settings/primer`; each file edited at `…/edit?file=`. What
 * may be edited, and how a save is checked and written, is
 * core/project-files.ts's. The primer's editor writes his own copy, in
 * `~/.devhq/templates/agents/`, never devhq's checkout; while he has one,
 * Go back to devhq's own, beside its Edit, deletes it, asking twice (N3:
 * custom text is gone). The primer page explains which template is active
 * (ruling 6).
 *
 * Every save is a form post that works with scripts off, behind the guard
 * like every change. It carries what the page opened (`was`). A save that
 * was refused (the file changed since, or devhq can't read the devhq.yaml)
 * is answered with the editor again, his text still in it and why under
 * the label, above the box, so it is in view as the page answers (A7,
 * S16). When the file changed, or the save carried no `was`, what it holds
 * now is beneath, with `was` that text's: a second Save is his choice to
 * put his over it, which the refusal says. Any other refusal keeps the
 * `was` he sent, so the page never hands back one for text it doesn't
 * show. A save of the primer template writes every folder workspace's
 * primer again. With the page's script, leaving with unsaved text asks
 * first (devhq.js).
 */
import { existsSync } from "fs";
import { dirname } from "path";
import { logInfo } from "../core/logger";
import { refreshPrimers } from "../core/primer";
import { dropPrimerCopy, hasPrimerCopy, openFile, primerFence, projectFence, SAVE_AGAIN, saveFile, type Fence, type FileKind, type OfferedFile, type OpenedFile } from "../core/project-files";
import { listProjects } from "../core/registry";
import { sessionsOf } from "../core/sessions";
import { loadUserConfig } from "../core/user-config";
import { DevhqError } from "../ui";
import { confirmedRun, confirmToken, REMOVE_ARMED, spendToken } from "./confirm";
import { cls, html, raw, type Html } from "./html";
import { autofocusIf, notSavedSaid, tilde } from "./parts";
import type { WebRequest } from "./routes";
import { settingsShell } from "./settings";
import type { RouteKit } from "./ticket";
import type { Frame } from "./view";

/** Whose files: a registered project's, or devhq's own primer template. */
export type FilesOf = { kind: "project"; name: string; repo: string } | { kind: "primer" };

/** Whose files, as an address names them: a project by its name alone. */
type FilesAt = { kind: "project"; name: string } | { kind: "primer" };

export const filesHref = (of: FilesAt): string => (of.kind === "project" ? `/settings/projects/${encodeURIComponent(of.name)}` : "/settings/primer");
export const editHref = (of: FilesAt, rel: string, said: Record<string, string> = {}): string =>
  `${filesHref(of)}/edit?${new URLSearchParams({ file: rel, ...said })}`;

/** Whose files, as a heading names them, and in a sentence. */
const titleOf = (of: FilesOf): string => (of.kind === "project" ? of.name : "The agent primer");
const nameOf = (of: FilesOf): string => (of.kind === "project" ? of.name : "the agent primer");

const PRIMER: FilesOf = { kind: "primer" };
const PRIMER_FILE = "AGENTS.md";
/** What the second press of Go back to devhq's own confirms, on the copy whose text the page showed. */
const BACK = "primer-back";

const fenceOf = (of: FilesOf): Fence => (of.kind === "project" ? projectFence(of.repo) : primerFence());

/** What each kind of file is, in a line. */
const KIND_SAYS: Readonly<Record<FileKind, string>> = {
  config: "devhq's config for it. devhq's own reader checks it before it is saved.",
  instructions: "What its agents read first.",
  template: "One of its own workspace templates' files.",
  primer: "Every folder workspace's primer is made from it, as AGENTS.md with CLAUDE.md a link to it.",
};

/** What every Settings page is drawn with: the frame (banners, the count), the time, and whether Devices is a tab. */
interface Framed {
  frame: Frame;
  now: number;
  requirePairing: boolean;
}

interface Common extends Framed {
  of: FilesOf;
}

/**
 * What a project's page shows above its files: its name and
 * its repo's folder in a form, his text in it after a refusal, and what the
 * save that brought the page here did.
 */
export interface ProjectDetails {
  name: string;
  repo: string;
  /** Its repo's folder is there. */
  present: boolean;
  /** Why the last save was refused, and the field it was about. */
  refused: { why: string; field: string | null } | null;
  done: DetailsDone | null;
}

/** What a save of a project's details did (project.edit's answer), as its redirect carries it. */
export interface DetailsDone {
  changed: boolean;
  /** The name it had, when it was renamed. */
  was: string | null;
  /** Its devhq.yaml now names it by its new name. */
  yamlUpdated: boolean;
  /** Why its devhq.yaml, which named the old name, couldn't be edited. */
  yamlRefused: string | null;
}

export interface FilesView extends Common {
  /** null: the project's repo isn't on disk. */
  fence: Fence | null;
  /** A project's details form; null on the primer's page. */
  details: ProjectDetails | null;
  /** Why a file asked for can't be opened, or his copy of the primer wasn't deleted, said on the list. */
  refused: string | null;
  /** The primer's: his copy, as the page opened it (what Go back to devhq's own deletes), and Go back armed by its first press; null for a project's files or no copy. */
  copy: { was: string; back: { token: string; why: string | null } | null } | null;
  /** Go back to devhq's own just deleted his copy: the page says devhq's own is used again. */
  wentBack: boolean;
}

export interface EditView extends Common {
  rel: string;
  /** The file as it is now; null when it can't be opened any more (refused says why). */
  opened: OpenedFile | null;
  /** The text in the box: the file's, or his when a save was refused. */
  text: string;
  /** What a Save brings back: the file's as opened, or, after a refusal, what he sent unless the page shows what it holds now. */
  was: string | null;
  refused: { why: string; changed: boolean } | null;
  done: { changed: boolean; writes: string; primers: number | null } | null;
}

const crumbs = (of: FilesOf, rel: string | null): Html =>
  html`<nav class="crumbs pad-crumbs" aria-label="Breadcrumb"><a href="/settings/projects">Projects</a> › ${
    rel === null ? titleOf(of) : html`<a href="${filesHref(of)}">${titleOf(of)}</a> › ${rel}`
  }</nav>`;

/** Where a file's save goes: the name itself, or the file it links to, and that the link stays. */
function writesLine(f: Pick<OfferedFile, "rel" | "writes">): Html | null {
  return f.writes === null ? null : html`<p class="sub">A link to <span class="typed">${f.writes}</span>: a save writes <span class="typed">${f.writes}</span>, and the link stays.</p>`;
}

function fileRow(of: FilesOf, f: OfferedFile, beside: Html | null = null): Html {
  const edit = f.refused === null && html`<a class="btn ghost sm" href="${editHref(of, f.rel)}">Edit<span class="sr"> ${f.rel}</span></a>`;
  return html`<li class="srow"><div><b class="typed">${f.rel}</b><p class="sub">${KIND_SAYS[f.kind]}</p>${writesLine(f)}${
    f.refused && html`<p class="field-error">${f.refused}</p>`
  }</div>${beside ? html`<div class="acts">${edit}${beside}</div>` : edit}</li>`;
}

/**
 * Which workspace primer template is currently active
 * (ruling 6): devhq's own until his first save makes his copy, or his copy;
 * and either way, what a save does. On the primer page and its editor.
 */
function primerSays(mine: boolean, path: string): Html {
  const at = html`<span class="typed">${tilde(path)}</span>`;
  return html`<p class="field-help">${
    mine ? html`Yours, in ${at}. It doesn't follow devhq's upgrades.` : html`devhq's own, as shipped. A save makes your copy in ${at}. devhq's own file is never changed.`
  }</p><p class="field-help">A save writes every folder workspace's primer again.</p>`;
}

/**
 * Go back to devhq's own, beside his copy's Edit: it deletes his copy, so
 * it asks twice (N3). The first press gets a token for the copy as the page
 * shows it, and the page comes back with the button armed, "Press again to
 * remove", and the line saying what else happens (Settings pages run no
 * live script, so this is the server's round trip, scripts on or off);
 * only the second, bringing the token back within 10 s, deletes it.
 */
function backForm(copy: NonNullable<FilesView["copy"]>): Html {
  const armed = copy.back;
  return html`<form method="post" action="/settings/primer/back" class="file-back"${armed ? raw(' data-armed="1"') : ""}><input type="hidden" name="was" value="${copy.was}"><input type="hidden" name="token" value="${armed?.token ?? ""}"><button type="submit" class="${cls("btn sm", !armed && "ghost")}">${armed ? REMOVE_ARMED : "Go back to devhq's own"}</button></form>`;
}

/** What the armed Go back says it does besides deleting his copy, and why it asks again. */
const backLines = (copy: NonNullable<FilesView["copy"]>): Html | null =>
  copy.back &&
  html`<div class="pad">${copy.back.why && html`<p class="field-error" role="alert">${copy.back.why}</p>`}<p class="sub">It deletes your copy, and every folder workspace's primer is written again from devhq's own.</p></div>`;

// ── A project's details ────────────────────────────────────────────────────

/** Each field of the details form: its label, and its help, which the repo's says when its folder isn't there. */
const DETAIL_FIELDS = {
  name: { label: "Project name", help: () => "Renames this project across its tickets, workspaces, views, and devhq.yaml." },
  repo: {
    label: "Repository path",
    help: (present: boolean): Html => (present ? html`Its main checkout. Change it when the repo has moved.` : html`<span class="tag">not on disk</span> Point it at the folder the repo is in now.`),
  },
} as const;

/** Each field, as a toast names it when a refusal was about it. */
const DETAIL_WORDS: Readonly<Record<keyof typeof DETAIL_FIELDS, string>> = { name: "the project name", repo: "the repository path" };

/** The details field a refusal was about, or null for one about neither (the address says it, so it is checked: "toString" is none). */
const detailFieldOf = (field: string | null): keyof typeof DETAIL_FIELDS | null =>
  field !== null && Object.hasOwn(DETAIL_FIELDS, field) ? (field as keyof typeof DETAIL_FIELDS) : null;

/** What a save of a project's details said, as its toast (and the JSON answer's) says it. */
export function detailsSaid(name: string, d: DetailsDone): string {
  const head = !d.changed ? "Nothing changed: it already had that name and folder." : d.was !== null ? `Renamed ${d.was} to ${name}.` : "Saved project changes.";
  return d.yamlRefused === null ? head : `${head} Its devhq.yaml still names it ${d.was}.`;
}

/** A save's answer as its redirect's query carries it, and read back from one. */
export function detailsQuery(d: DetailsDone): Record<string, string> {
  return {
    done: d.changed ? "saved" : "unchanged",
    ...(d.was === null ? {} : { was: d.was }),
    ...(d.yamlUpdated ? { yaml: "updated" } : {}),
    ...(d.yamlRefused === null ? {} : { yaml_refused: d.yamlRefused }),
  };
}

function detailsDoneOf(q: URLSearchParams): DetailsDone | null {
  const done = q.get("done");
  if (done !== "saved" && done !== "unchanged") return null;
  return { changed: done === "saved", was: q.get("was"), yamlUpdated: q.get("yaml") === "updated", yamlRefused: q.get("yaml_refused") };
}

/** A project's details as its page's address says them: his text and why after a refusal, else what it is and what a save did. */
function detailsOf(of: Extract<FilesOf, { kind: "project" }>, q: URLSearchParams): ProjectDetails {
  const why = q.get("why");
  const refused = why === null ? null : { why, field: q.get("field") };
  return {
    name: refused ? (q.get("name") ?? of.name) : of.name,
    repo: refused ? (q.get("repo") ?? of.repo) : of.repo,
    present: existsSync(of.repo),
    refused,
    done: refused ? null : detailsDoneOf(q),
  };
}

function detailField(v: FilesView, d: ProjectDetails, key: keyof typeof DETAIL_FIELDS, value: string): Html {
  const refused = d.refused?.field === key;
  const f = DETAIL_FIELDS[key];
  return html`<div class="field"><label for="f-${key}">${f.label}</label><input type="text" id="f-${key}" name="${key}" value="${value}" required spellcheck="false" autocapitalize="off" autocomplete="off" aria-describedby="help-${key}${refused ? ` err-${key}` : ""}"${
    v.frame.canChange ? "" : raw(" readonly")
  }${autofocusIf(refused)}><p class="field-help" id="help-${key}">${f.help(d.present)}</p>${refused && html`<p class="field-error" id="err-${key}">${d.refused!.why}</p>`}</div>`;
}

/**
 * Project details, at the top of a project's page: its name and its repo's
 * folder, saved together by Save changes (project.edit), there whether or
 * not the repo is, so a moved one can be pointed at where it went. After a
 * rename it says whether its devhq.yaml followed.
 */
function detailsSection(v: FilesView, d: ProjectDetails): Html {
  const elsewhere = d.refused && detailFieldOf(d.refused.field) === null ? d.refused.why : null;
  const done = d.done;
  return html`<section class="sec" aria-labelledby="h-details">
  <div class="sec-h"><h2 id="h-details">Project details</h2></div>${crumbs(v.of, null)}
  <form method="post" action="${filesHref(v.of)}/details" class="pad settings-form">
    ${elsewhere && html`<p class="field-error" role="alert">${elsewhere}</p>`}
    ${detailField(v, d, "name", d.name)}
    ${detailField(v, d, "repo", d.repo)}
    <div>${v.frame.canChange ? html`<button type="submit" class="btn">Save changes</button>` : html`<a class="btn ghost sm" href="/pair">Pair this device</a>`}</div>
  </form>
  ${
    done?.yamlRefused != null
      ? html`<div class="pad"><p class="field-error" role="alert">Its <span class="typed">devhq.yaml</span> still names it ${done.was}: ${done.yamlRefused} Change <span class="typed">project.name</span> there by hand.</p></div>`
      : done?.yamlUpdated &&
        // Each worktree reads its own devhq.yaml, so a branch names it so once it has the change.
        html`<div class="pad"><p class="field-help">Its <span class="typed">devhq.yaml</span> names it ${d.name} now. Commit that change, so its branches' worktrees name it so too.</p></div>`
  }
</section>`;
}

function filesBody(v: FilesView): Html {
  const where = v.fence && html`<p>In <span class="typed">${tilde(v.fence.root)}</span>. Each is saved whole, and never over a change made since you opened it.</p>`;
  const head = html`<div class="sec-h"><h2 id="h-files">${v.of.kind === "project" ? `${v.of.name}'s files` : titleOf(v.of)}</h2>${where}</div>`;
  // The page's breadcrumb leads its first section: the details, on a project's page.
  const nav = v.details === null ? crumbs(v.of, null) : null;
  const details = v.details && detailsSection(v, v.details);
  if (v.fence === null) {
    return html`${details}<section class="sec file-sec" aria-labelledby="h-files">${head}${nav}<div class="pad"><p>Its repo isn't on disk, so there is nothing to edit.</p></div></section>`;
  }
  const files = v.fence.files;
  const templates = files.filter((f) => f.kind === "template");
  const others = files.filter((f) => f.kind !== "template");
  const project = v.of.kind === "project";
  const copy = !project && v.frame.canChange ? v.copy : null;
  return html`${details}<section class="sec file-sec" aria-labelledby="h-files">${head}${nav}
  ${v.refused && html`<div class="pad"><p class="field-error" role="alert">${v.refused}</p></div>`}
  ${!project && html`<div class="pad">${primerSays(hasPrimerCopy(v.fence), `${v.fence.root}/${PRIMER_FILE}`)}</div>`}
  ${others.length > 0 && html`<ul class="srows">${others.map((f) => fileRow(v.of, f, f.kind === "primer" && copy ? backForm(copy) : null))}</ul>`}
  ${copy && backLines(copy)}
  ${project && !files.some((f) => f.rel === "devhq.yaml") && html`<div class="pad"><p class="sub">It has no <span class="typed">devhq.yaml</span>: <span class="typed">devhq init</span> in its repo makes one.</p></div>`}
  ${project && html`<h3 class="pad-h">Its templates</h3>`}
  ${project && (templates.length > 0 ? html`<ul class="srows">${templates.map((f) => fileRow(v.of, f))}</ul>` : html`<div class="pad"><p class="sub">It has no templates of its own in <span class="typed">.devhq/templates/</span>.</p></div>`)}
</section>`;
}

/** What the page's toast says: Go back done, or what a save of the project's details did or why it was refused. */
function filesToast(v: FilesView): Html | null {
  if (v.wentBack) return html`<span>Your copy is deleted. devhq's own is used again.</span>`;
  const d = v.details;
  if (d?.refused) {
    const field = detailFieldOf(d.refused.field);
    return html`<span>${field === null ? d.refused.why : notSavedSaid(DETAIL_WORDS[field])}</span>`;
  }
  return d?.done ? html`<span>${detailsSaid(d.name, d.done)}</span>` : null;
}

/** A project's details and files, or devhq's primer template's files, each with Edit. */
export function filesPage(v: FilesView): string {
  const toast = filesToast(v);
  return settingsShell({ current: "projects", requirePairing: v.requirePairing, frame: v.frame, now: v.now, titleName: titleOf(v.of), body: filesBody(v), toast });
}

const ROWS = (text: string): number => Math.min(30, Math.max(8, text.split("\n").length + 1));

function editBody(v: EditView): Html {
  const o = v.opened;
  const errId = "err-text";
  const describedBy = raw(` aria-describedby="help-text${v.refused ? ` ${errId}` : ""}"`);
  // F12: text he hasn't saved is marked, as the Chart's forms mark it: by the page's script as he types, and by the page
  // itself after a refusal, whose box holds his text.
  const box = html`<textarea id="f-text" name="text" class="${cls("file-text", v.refused && "unsaved")}" rows="${ROWS(v.text)}" spellcheck="false" autocapitalize="off" autocomplete="off"${describedBy}${
    v.frame.canChange && o ? "" : raw(" readonly")
  }>${"\n"}${v.text}</textarea>`;
  const help = html`<p class="field-help" id="help-text">${
    o?.kind === "config" ? "Checked with devhq's own reader before it is saved: one it can't read is refused, and your text kept." : "Saved whole, as you leave it."
  }</p>`;
  const save = v.frame.canChange
    ? o && html`<button type="submit" class="btn">Save</button>${v.refused && html`<span class="not-saved">not saved</span>`}`
    : html`<a class="btn ghost sm" href="/pair">Pair this device</a>`;
  // S16: the refusal sits under the label, above a box up to the window's height, so it is in view as the page answers.
  return html`<section class="sec file-sec" aria-labelledby="h-file">
  <div class="sec-h"><h2 id="h-file" class="typed">${v.rel}</h2><p>${o ? html`Writes <span class="typed">${tilde(o.path)}</span>.` : "Can't be opened now."}</p></div>
  ${crumbs(v.of, v.rel)}
  ${o?.link && html`<div class="pad"><p><span class="typed">${v.rel}</span> is a link to <span class="typed">${o.writes}</span>: a save writes <span class="typed">${o.writes}</span>, and the link stays as it is.</p></div>`}
  ${o?.kind === "primer" && html`<div class="pad">${primerSays(!o.bundled, o.path)}</div>`}
  <form method="post" action="${filesHref(v.of)}/edit" class="pad settings-form file-form"${v.frame.canChange && o ? raw(" data-file-editor") : ""}>
    <input type="hidden" name="file" value="${v.rel}">
    ${o && v.was !== null && html`<input type="hidden" name="was" value="${v.was}">`}
    <div class="field"><label for="f-text">Its text</label>${v.refused && html`<p class="field-error" id="${errId}" role="alert">${v.refused.why}</p>`}${box}${help}</div>
    <div class="acts">${save}<a class="btn ghost sm" href="${filesHref(v.of)}">Back to ${nameOf(v.of)}</a></div>
  </form>
  ${
    v.refused?.changed &&
    o &&
    html`<details class="fold file-now" open><summary>What <span class="typed">${o.writes}</span> holds now${o.bundled ? html`: devhq's own, as you have no copy` : ""}</summary><pre class="note-text">${o.text}</pre></details>`
  }
</section>`;
}

/** How many folder workspaces' primers a change to the template wrote again, as a sentence; none for a project's file. */
const primersSaid = (n: number | null): string =>
  n === null
    ? ""
    : n === 0
      ? " No folder workspace's primer needed writing again."
      : n === 1
        ? " 1 folder workspace's primer was written again."
        : ` ${n} folder workspaces' primers were written again.`;

function editToast(v: EditView): Html | null {
  const d = v.done;
  if (!d) return null;
  if (!d.changed) return html`<span>Nothing changed: it already said that.</span>`;
  return html`<span>Saved ${d.writes}.${primersSaid(d.primers)}</span>`;
}

/** One file's editor. */
export function editPage(v: EditView): string {
  return settingsShell({ current: "projects", requirePairing: v.requirePairing, frame: v.frame, now: v.now, titleName: v.rel, body: editBody(v), toast: editToast(v) });
}

// ── Routes ──────────────────────────────────────────────────────────────────

const decoded = (part: string): string | null => {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
};

/** The project `name` names, live and registered; null for none, and for a name every object has (toString, __proto__). */
function projectOf(name: string): FilesOf | null {
  const projects = listProjects();
  return Object.hasOwn(projects, name) ? { kind: "project", name, repo: projects[name]!.repo } : null;
}

const seeOther = (location: string) => new Response(null, { status: 303, headers: { location } });

async function framed(r: WebRequest, kit: RouteKit): Promise<Framed> {
  const web = r.web();
  const facts = await kit.pageFacts(web);
  return { frame: kit.frameFrom(web, facts, sessionsOf(facts), { canChange: r.canChange, machine: r.machine }), now: facts.now, requirePairing: loadUserConfig().require_pairing };
}

async function formOf(req: Request): Promise<Record<string, string>> {
  const form = await req.formData().catch(() => null);
  const out: Record<string, string> = {};
  form?.forEach((v, k) => {
    if (typeof v === "string") out[k] = v;
  });
  return out;
}

const openOrNull = (fence: Fence, rel: string): OpenedFile | null => {
  try {
    return openFile(fence, rel);
  } catch {
    return null;
  }
};

/** A save, posted from the editor: written, then back to it saying so; refused, the editor again with his text and why. */
async function save(r: WebRequest, kit: RouteKit, of: FilesOf): Promise<Response> {
  const sent = await formOf(r.req);
  const rel = sent.file ?? "";
  const fence = fenceOf(of);
  // What it holds now is shown, and its `was` given, only together: one read, so the text he sees is the text Save goes over.
  const answer = async (refused: { why: string; changed: boolean }, status: number) => {
    const opened = openOrNull(fence, rel);
    const was = refused.changed ? (opened?.was ?? null) : typeof sent.was === "string" ? sent.was : null;
    return kit.htmlResponse(editPage({ ...(await framed(r, kit)), of, rel, opened, text: sent.text ?? "", was, refused, done: null }), status);
  };
  if (typeof sent.text !== "string" || typeof sent.was !== "string" || rel === "") {
    return answer({ why: `That save didn't carry the file, its text and what you opened, so nothing was saved. ${SAVE_AGAIN}`, changed: true }, 400);
  }
  try {
    const saved = saveFile(fence, rel, { text: sent.text, was: sent.was });
    if (!saved.changed) return seeOther(editHref(of, rel, { done: "unchanged" }));
    logInfo("ui", "file_saved", { root: fence.root, file: saved.writes });
    const primers = of.kind === "primer" ? primersWritten() : null;
    kit.changed(r.web());
    return seeOther(editHref(of, rel, { done: "saved", writes: saved.writes, ...(primers === null ? {} : { primers: String(primers) }) }));
  } catch (err) {
    if (!(err instanceof DevhqError)) throw err;
    if (err.code === "FILE_NOT_OFFERED") return listAnswer(r, kit, of, err.message, 404);
    const why = [err.message, err.detail?.hint].filter(Boolean).join(" ");
    return answer({ why, changed: err.code === "FILE_CHANGED" }, err.code === "CONFIG_INVALID" ? 400 : 409);
  }
}

/** Every folder workspace's primer written again from the template as it is now: how many workspaces, each once however many of its files changed. */
const primersWritten = (): number => new Set(refreshPrimers().wrote.map((f) => dirname(f))).size;

/**
 * Go back to devhq's own, posted from the primer page: its first press (no
 * token, or one that lapsed) answered with the page armed, with a token for
 * the copy the page showed; its second, his copy deleted while it is still
 * that text, then every primer written again. A copy changed since is
 * refused, said on the page.
 */
async function back(r: WebRequest, kit: RouteKit): Promise<Response> {
  const sent = await formOf(r.req);
  const was = sent.was ?? "";
  const confirmed = spendToken(sent.token || null, BACK, was, r.web().verbs.now());
  if ("why" in confirmed) {
    // A token is for the copy the page showed: one changed since (another tab), or gone, is shown again as it is now,
    // saying why this press asked nothing, so the next asks for what he sees.
    const fence = primerFence();
    const now = hasPrimerCopy(fence) ? (openOrNull(fence, PRIMER_FILE)?.was ?? null) : null;
    if (now === null) return seeOther(filesHref(PRIMER));
    if (now !== was) return seeOther(`${filesHref(PRIMER)}?changed=1`);
    const issued = confirmToken(BACK, was, null, r.web().verbs.now());
    return seeOther(`${filesHref(PRIMER)}?${new URLSearchParams({ back: issued, ...(confirmed.why ? { why: confirmed.why } : {}) })}`);
  }
  const fence = primerFence();
  let dropped: boolean;
  try {
    dropped = dropPrimerCopy(fence, was);
  } catch (err) {
    if (!(err instanceof DevhqError)) throw err;
    return listAnswer(r, kit, PRIMER, [err.message, err.detail?.hint].filter(Boolean).join(" "), 409);
  }
  // No copy was there (another tab went back first): nothing changed, and the page shows devhq's own.
  if (!dropped) return seeOther(filesHref(PRIMER));
  logInfo("ui", "primer_copy_dropped", { root: fence.root });
  primersWritten();
  kit.changed(r.web());
  return seeOther(`${filesHref(PRIMER)}?done=back`);
}

/** Why a first press of Go back to devhq's own asked nothing: the copy changed since its page showed it. */
const COPY_CHANGED = "Your copy changed since this page showed it, so Go back to devhq's own didn't ask. Press it again to remove your copy as it is now.";

/**
 * A project's files, or the primer's, with what Go back's redirect said: its
 * first press armed (its token, for the copy this page shows, while it is
 * good), or his copy deleted.
 */
async function listAnswer(r: WebRequest, kit: RouteKit, of: FilesOf, refused: string | null, status = 200): Promise<Response> {
  const fence = of.kind === "project" && !existsSync(of.repo) ? null : fenceOf(of);
  const q = r.url.searchParams;
  const opened = of.kind === "primer" && fence && hasPrimerCopy(fence) ? openOrNull(fence, PRIMER_FILE) : null;
  const token = q.get("back");
  const armed = opened && confirmedRun(token, BACK, opened.was, r.web().verbs.now());
  const copy = opened && { was: opened.was, back: armed ? { token: token!, why: q.get("why") } : null };
  const wentBack = of.kind === "primer" && q.get("done") === "back" && copy === null;
  const changed = copy !== null && !armed && q.get("changed") === "1" ? COPY_CHANGED : null;
  const details = of.kind === "project" ? detailsOf(of, q) : null;
  return kit.htmlResponse(filesPage({ ...(await framed(r, kit)), of, fence, details, refused: refused ?? changed, copy, wentBack }), status);
}

/** The editor at `…/edit?file=<rel>`, with what a save's redirect said. */
async function edit(r: WebRequest, kit: RouteKit, of: FilesOf): Promise<Response> {
  const q = r.url.searchParams;
  const rel = q.get("file") ?? "";
  if (rel === "") return seeOther(filesHref(of));
  const fence = fenceOf(of);
  let opened: OpenedFile;
  try {
    opened = openFile(fence, rel);
  } catch (err) {
    if (!(err instanceof DevhqError)) throw err;
    return listAnswer(r, kit, of, err.message, err.code === "FILE_NOT_OFFERED" ? 404 : 409);
  }
  const what = q.get("done");
  const n = Number(q.get("primers"));
  const primers = of.kind === "primer" && Number.isSafeInteger(n) && n >= 0 ? n : null;
  const done: EditView["done"] = what === "saved" || what === "unchanged" ? { changed: what === "saved", writes: opened.writes, primers: what === "saved" ? primers : null } : null;
  return kit.htmlResponse(editPage({ ...(await framed(r, kit)), of, rel, opened, text: opened.text, was: opened.was, refused: null, done }));
}

/**
 * The editors' routes, or null for a path that isn't one of them:
 * GET /settings/projects/:name and /settings/primer (the files), GET their
 * `/edit?file=` (one file), POST their `/edit` (its save), and POST
 * /settings/primer/back (Go back to devhq's own).
 */
export async function projectFilesRoute(r: WebRequest, kit: RouteKit): Promise<Response | null> {
  if (r.url.pathname === "/settings/primer/back") return r.req.method === "POST" ? back(r, kit) : null;
  const m = /^\/settings\/(?:projects\/([^/]+)|(primer))(\/edit)?$/.exec(r.url.pathname);
  if (!m) return null;
  const get = r.req.method === "GET" || r.req.method === "HEAD";
  if (!get && r.req.method !== "POST") return null;
  let of: FilesOf;
  if (m[2]) of = PRIMER;
  else {
    const name = decoded(m[1]!);
    if (name === null) return new Response("That address isn't well formed.", { status: 400 });
    // Settings › Projects' own POST paths (add, and a name's archive) aren't a project's files.
    if (!get && m[3] === undefined) return null;
    const found = projectOf(name);
    if (!found) {
      if (!get) return new Response(`devhq has no project called ${name}.`, { status: 404 });
      const body = html`<section class="sec" aria-label="No such project"><div class="pad"><p>devhq has no project called ${name}.</p><p><a href="/settings/projects">Settings › Projects</a> lists them.</p></div></section>`;
      return kit.htmlResponse(settingsShell({ ...(await framed(r, kit)), current: "projects", titleName: null, body, toast: null }), 404);
    }
    of = found;
  }
  if (m[3] === undefined) return get ? listAnswer(r, kit, of, null) : null;
  return get ? edit(r, kit, of) : save(r, kit, of);
}
