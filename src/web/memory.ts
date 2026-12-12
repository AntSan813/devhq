/**
 * Memory at /memory/:project (ui-spec 2.8): a project's notes in
 * `~/.agents/memory/<name>/`, read only, with the path to open them at.
 * `MEMORY.md` first. Each is escaped text, never markup (S4 ruling 7): an
 * agent wrote it. Unmapped, it says so, with doctor's command. devhq
 * writes nothing there (decisions #8, #19). Pure: data in, markup out.
 */
import { linkMemoryCommand, readProjectMemory, type MemoryNote, type ProjectMemory } from "../core/memory-view";
import { sessionsOf } from "../core/sessions";
import { html, type Html } from "./html";
import { idOf, when } from "./parts";
import type { WebRequest } from "./routes";
import { bannersRegion, page } from "./shell";
import type { RouteKit } from "./ticket";
import type { Frame } from "./view";

export interface MemoryView {
  memory: ProjectMemory;
  frame: Frame;
  now: number;
}

export const memoryHref = (project: string): string => `/memory/${encodeURIComponent(project)}`;

const KB = (bytes: number): string => `${Math.max(1, Math.ceil(bytes / 1024))} KB`;

function note(n: MemoryNote, now: number): Html {
  const id = `note-${idOf(n.name)}`;
  return html`<section class="note" aria-labelledby="${id}">
  <div class="sec-h"><h3 id="${id}">${n.name}</h3><p>${when(n.at, now)} · ${KB(n.bytes)}</p></div>
  <pre class="note-text">${n.text}</pre>
  ${n.cut && html`<p class="dest pad-l">Only the first 256 KB is shown. The rest is in <span class="typed">${n.path}</span>.</p>`}
</section>`;
}

/** What the memory says, by what projects.json makes of the project. */
function body(m: ProjectMemory, now: number): Html {
  switch (m.kind) {
    case "unreadable":
      return html`<div class="pad"><p>${m.why}</p><p class="dest">devhq doesn't set up ~/.agents. It only reads the memory there.</p></div>`;
    case "unmapped":
      return html`<div class="pad"><p>No memory is mapped for ${m.project}: <span class="typed">${m.path}</span> lists none of its folders, so its agents get no shared memory.</p><p class="dest">devhq never writes there on its own. To map them, showing the change first:</p><code class="cmd">${linkMemoryCommand(m.project)}</code></div>`;
    case "mapped": {
      const shared = m.key === m.project ? null : html`<p class="dest">Its agents share the memory named <span class="typed">${m.key}</span>.</p>`;
      const missing =
        m.missing.length > 0 &&
        html`<p class="dest">Some of its folders aren't mapped, so agents there get none of it: ${m.missing.map((f, i) => html`${i > 0 && ", "}<span class="typed">${f}</span>`)}. To add them, showing the change first:</p><code class="cmd">${linkMemoryCommand(m.project)}</code>`;
      const empty = m.folderMissing
        ? html`<p>There is no folder at <span class="typed">${m.dir}</span> yet. Its agents make it with their first note.</p>`
        : m.notes.length === 0 && html`<p>No notes yet.</p>`;
      return html`<div class="pad"><p>Read only, from <span class="typed">${m.dir}</span>. devhq never writes there.</p>${shared}${missing}${empty}</div>${m.notes.map((n) => note(n, now))}`;
    }
  }
}

export function memoryPage(v: MemoryView): string {
  const m = v.memory;
  return page({
    heading: "Memory",
    current: null,
    waiting: v.frame.waiting,
    titleName: `${m.project}'s memory`,
    banners: bannersRegion(v.frame, "memory.banners", v.now),
    main: html`<div class="mem">
  <div class="t-head"><nav class="crumbs" aria-label="Breadcrumb"><a href="/chart">Chart</a> › ${m.project}</nav><h2>${m.project}'s memory</h2></div>
  ${body(m, v.now)}
</div>`,
    toast: null,
    gen: null,
  });
}

/** Nothing is called that: no project of devhq's. */
export function memoryMissingPage(project: string, frame: Frame, now: number): string {
  return page({
    heading: "Memory",
    current: null,
    waiting: frame.waiting,
    banners: bannersRegion(frame, "memory.banners", now),
    main: html`<section class="placeholder" aria-label="No such project"><p>devhq has no project called ${project}.</p><p><a href="/settings/projects">Settings › Projects</a> lists them.</p></section>`,
    toast: null,
    gen: null,
  });
}


/** GET /memory/:project, or null for any other request. It reads; nothing here writes. */
export async function memoryRoute(r: WebRequest, kit: RouteKit): Promise<Response | null> {
  const m = /^\/memory\/([^/]+)$/.exec(r.url.pathname);
  if (!m || (r.req.method !== "GET" && r.req.method !== "HEAD")) return null;
  let project: string;
  try {
    project = decodeURIComponent(m[1]!);
  } catch {
    return new Response("That address isn't well formed.", { status: 400 });
  }
  const web = r.web();
  const facts = await kit.pageFacts(web);
  const frame = kit.frameFrom(web, facts, sessionsOf(facts), { canChange: r.canChange, machine: r.machine });
  const memory = readProjectMemory(project);
  if (memory === null) return kit.htmlResponse(memoryMissingPage(project, frame, facts.now), 404);
  return kit.htmlResponse(memoryPage({ memory, frame, now: facts.now }));
}
