/**
 * A project's memory as `~/.agents` keeps it (decisions #8 and #19): the
 * files of `memory/<name>/`, where `memory/projects.json` maps the
 * project's folders to `<name>` (memory-map.ts, as memory-path and doctor
 * decide). devhq only reads them, for the Memory page and the Ticket page's
 * latest note, and writes nothing there. `~` is the login home, as the
 * harnesses read it, not DEVHQ_HOME.
 *
 * Agents write these notes, and the dashboard's origin can type into
 * terminals, so a page renders them as escaped text (S4 ruling 7). What is
 * read is fenced as shots/ is: ~/.agents, its memory/ and the memory's
 * folder real folders where they belong, never links (his home itself may
 * be reached through one); projects.json and each note a regular file
 * directly inside, never a link, whose target could be any file of his;
 * each opened without following one and checked to be the file looked at
 * (shots.ts openFenced), so a folder swapped for a link meanwhile is
 * refused too; no hidden file; and at most NOTE_LIMIT bytes of each.
 */
import { closeSync, fstatSync, lstatSync, readdirSync, readSync, realpathSync } from "fs";
import { join } from "path";
import { accountHome } from "./agents/usage";
import { loadProjectConfig } from "./config";
import type { MemoryFacts } from "./doctor";
import { memoryFactsOf, noMemoryMap } from "./doctor-facts";
import { memoryEntry, projectsJsonOf, tildify, type MemoryProject, type MemoryWorkspace } from "./memory-map";
import { listProjects } from "./registry";
import { shellQuote } from "./shell-line";
import { openFenced } from "./shots";
import { listWorkspaces } from "./workspaces";

/** The index every memory folder opens with, listed first. */
export const MEMORY_INDEX = "MEMORY.md";

/** How much of one note is read: past it, the page says where the rest is. */
export const NOTE_LIMIT = 256 * 1024;

export interface MemoryNote {
  name: string;
  /** Its file, as he'd open it (`~/.agents/memory/<name>/<file>`). */
  path: string;
  text: string;
  /** Its size; more than `text` holds when it was cut at NOTE_LIMIT. */
  bytes: number;
  cut: boolean;
  /** Last written, epoch ms. */
  at: number;
}

export type ProjectMemory =
  /** projects.json maps the project's folders to `key`; `missing` are its folders no name maps, which doctor's command adds. */
  | { kind: "mapped"; project: string; key: string; dir: string; notes: MemoryNote[]; missing: string[]; folderMissing: boolean }
  /** projects.json lists none of the project's folders. */
  | { kind: "unmapped"; project: string; path: string }
  /** There is no projects.json, or it can't be read: why, as doctor says it. */
  | { kind: "unreadable"; project: string; why: string };

/** The command that maps a project (doctor's fix, `devhq project link-memory`). */
export const linkMemoryCommand = (project: string): string => `devhq project link-memory ${shellQuote(project)}`;

/** A name projects.json may map to a folder of ~/.agents/memory: one plain name, which can't lead out of it. */
const isPlainKey = (key: string): boolean => key !== "" && key !== "." && key !== ".." && !/[/\\\0]/.test(key);

/**
 * The name projects.json maps `p`'s memory to: the one its repo's folder
 * falls under, else the first that maps any of its folders; null when none
 * does. Pure.
 */
export function memoryKeyOf(p: MemoryProject, workspaces: readonly MemoryWorkspace[], mapping: Record<string, string[]>, home: string): { key: string | null; missing: string[] } {
  const entry = memoryEntry(p, workspaces, mapping, home);
  const key = entry.mappedAs.find(isPlainKey) ?? null;
  return { key, missing: key === null ? [] : entry.missing.map((f) => tildify(f, home)) };
}

/** Notes in the order the page lists them: the index first, then by name. Pure. */
export const inPageOrder = (notes: readonly MemoryNote[]): MemoryNote[] =>
  [...notes].sort((a, b) => Number(b.name === MEMORY_INDEX) - Number(a.name === MEMORY_INDEX) || a.name.localeCompare(b.name));

/**
 * What a note says of itself in a line: its frontmatter's `description`,
 * else its first line of text, a heading's marks taken off; null for an
 * empty one. Pure.
 */
export function noteLine(text: string): string | null {
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const described = front && /^description:[ \t]*(.+)$/m.exec(front[1]!)?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2");
  if (described) return described;
  const body = front ? text.slice(front[0].length) : text;
  const first = body.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "");
  return first ? first.replace(/^#+\s*/, "") : null;
}

/** The newest note but the index, which lists them rather than says one: what the Ticket page quotes. Pure. */
export const latestNote = <T extends { name: string; at: number }>(notes: readonly T[]): T | null =>
  notes.filter((n) => n.name !== MEMORY_INDEX).reduce<T | null>((a, n) => (a === null || n.at > a.at || (n.at === a.at && n.name < a.name) ? n : a), null);

// ── The edge ────────────────────────────────────────────────────────────────

/**
 * Up to NOTE_LIMIT bytes of the regular file at the real path `path`, the
 * one looked at (`ino`), opened without following a link and checked to be
 * that file; null for anything else.
 */
function readFenced(path: string, ino: number): { text: string; bytes: number; at: number } | null {
  const fd = openFenced(path, ino);
  if (fd === null) return null;
  try {
    const st = fstatSync(fd);
    const buf = new Uint8Array(Math.min(st.size, NOTE_LIMIT));
    const got = buf.length === 0 ? 0 : readSync(fd, buf, 0, buf.length, 0);
    return { text: new TextDecoder().decode(buf.subarray(0, got)), bytes: st.size, at: Math.trunc(st.mtimeMs) };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * ~/.agents/memory as its real path, and as he'd write it; or why devhq
 * won't read there: ~/.agents or its memory/ is a link, which could lead
 * anywhere of his. Null when there is no such folder.
 */
function memoryRoot(home: string): { real: string; shown: string } | { why: string } | null {
  const shown = join(home, ".agents", "memory");
  let real: string;
  try {
    real = realpathSync(shown);
  } catch {
    return null;
  }
  // His home may be reached through a link; ~/.agents and its memory/ may not be.
  return real === join(realpathSync(home), ".agents", "memory") ? { real, shown } : { why: `${tildify(shown, home)} is reached through a link, so devhq won't read it: it reads only what is inside ~/.agents.` };
}

/** projects.json, read fenced from the real memory folder: a regular file there, never a link. Throws why it can't be read, as doctor says it. */
function readMapping(home: string): MemoryFacts {
  const path = projectsJsonOf(home);
  const root = memoryRoot(home);
  if (root === null) throw noMemoryMap(path);
  if ("why" in root) throw new Error(root.why);
  const real = join(root.real, "projects.json");
  const st = lstatSync(real, { throwIfNoEntry: false });
  if (!st) throw noMemoryMap(path);
  if (!st.isFile()) throw new Error(`${path} isn't a plain file (a link, say), so devhq won't read it.`);
  const read = readFenced(real, st.ino);
  if (read === null) throw new Error(`${path} changed as devhq read it. Load the page again.`);
  return memoryFactsOf(path, home, read.text);
}

/** A note's file as its folder lists it, before it is read: a regular file directly inside the folder. */
interface NoteFile {
  name: string;
  /** Its real path, which it is opened at. */
  path: string;
  ino: number;
  at: number;
}

/** The notes of the real folder `dir`, unread and unsorted; null when `dir` isn't a real folder. */
function noteFiles(dir: string): NoteFile[] | null {
  try {
    if (!lstatSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  return names
    .filter((name) => !name.startsWith(".") && !/[/\\\0]/.test(name))
    .flatMap((name): NoteFile[] => {
      const path = join(dir, name);
      // A link is never followed, whatever it names: lstat says what the name itself is, and the open refuses one swapped in.
      const st = lstatSync(path, { throwIfNoEntry: false });
      return st?.isFile() ? [{ name, path, ino: st.ino, at: Math.trunc(st.mtimeMs) }] : [];
    });
}

/** A note read: up to NOTE_LIMIT bytes of it; null when it went or became something else since it was listed. `shown` is its folder as he'd open it. */
function readNoteFile(f: NoteFile, shown: string, home: string): MemoryNote | null {
  const note = readFenced(f.path, f.ino);
  return note && { name: f.name, path: tildify(join(shown, f.name), home), text: note.text, bytes: note.bytes, cut: note.bytes > NOTE_LIMIT, at: note.at };
}

/**
 * Where projects.json puts the project `name`'s memory, read as doctor and
 * link-memory read it: its folder's real path (`real`), read from, and as
 * he'd open it (`dir`); null when devhq has no such project.
 */
type Placed = Exclude<ProjectMemory, { kind: "mapped" }> | { kind: "mapped"; project: string; key: string; dir: string; real: string; missing: string[] };

function placeMemory(name: string, home: string): Placed | null {
  const projects = listProjects({ includeArchived: true });
  // A name from the address: only a project's own, never one off an object's prototype.
  const project = Object.hasOwn(projects, name) ? projects[name] : undefined;
  if (!project) return null;
  let mapping: Record<string, string[]>;
  try {
    mapping = readMapping(home).projects;
  } catch (err) {
    return { kind: "unreadable", project: name, why: err instanceof Error ? err.message : String(err) };
  }
  const p: MemoryProject = { name, repo: project.repo, workspacesDir: loadProjectConfig(project.repo)?.project.workspaces_dir ?? null };
  const workspaces = listWorkspaces({ project: name }).map(({ project: of, dir, machine }) => ({ project: of, dir, machine }));
  const { key, missing } = memoryKeyOf(p, workspaces, mapping, home);
  if (key === null) return { kind: "unmapped", project: name, path: tildify(projectsJsonOf(home), home) };
  // readMapping read projects.json from the real memory folder: it is home's own.
  return { kind: "mapped", project: name, key, dir: join(home, ".agents", "memory", key), real: join(realpathSync(home), ".agents", "memory", key), missing };
}

/**
 * The memory of the project `name` (archived ones too), every note read,
 * from `home`'s ~/.agents: null when devhq has no such project. Reads only.
 */
export function readProjectMemory(name: string, home: string = accountHome()): ProjectMemory | null {
  const placed = placeMemory(name, home);
  if (placed?.kind !== "mapped") return placed;
  const { real, ...mapped } = placed;
  const files = noteFiles(real);
  const notes = (files ?? []).flatMap((f) => readNoteFile(f, placed.dir, home) ?? []);
  return { ...mapped, dir: tildify(placed.dir, home), notes: inPageOrder(notes), folderMissing: files === null };
}
