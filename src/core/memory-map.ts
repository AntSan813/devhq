/**
 * The `~/.agents` memory mapping (decision #19): `memory/projects.json`
 * maps a name to the folders whose agents share that memory, and the
 * nearest listed ancestor of a folder wins (as `~/.agents/bin/memory-path`
 * decides). devhq writes it only when he runs `devhq project link-memory`;
 * `devhq doctor` only says what is missing. Both plan with `memoryEntry`,
 * so they always agree on what the entry should be.
 *
 * The write edits the file's text, not a re-serialised copy: his layout,
 * order and other entries stay as he wrote them, the one entry it changes
 * keeps its style (on one line, or one folder a line), and the result is
 * parsed back before it is written, whole and renamed into place.
 */
import { isAbsolute, join } from "path";
import { DevhqError } from "../ui";

/** Where `home`'s mapping is. */
export const projectsJsonOf = (home: string): string => join(home, ".agents", "memory", "projects.json");

/** A project, as far as its folders go. */
export interface MemoryProject {
  name: string;
  repo: string;
  /** From devhq.yaml; null when it can't be read. */
  workspacesDir: string | null;
}

/** A workspace, as far as where it is goes. */
export interface MemoryWorkspace {
  project: string;
  dir: string;
  /** null = this machine. */
  machine: string | null;
}

const isWithin = (dir: string, root: string) => dir === root || dir.startsWith(root.endsWith("/") ? root : `${root}/`);

export function expandTilde(dir: string, home: string): string {
  return dir === "~" ? home : dir.startsWith("~/") ? join(home, dir.slice(2)) : dir;
}

export function tildify(dir: string, home: string): string {
  return dir === home ? "~" : isWithin(dir, home) ? `~/${dir.slice(home.length).replace(/^\/+/, "")}` : dir;
}

/** A project's folders projects.json should cover: its repo, its workspaces folder, and any workspace here outside both. */
export function foldersOf(p: MemoryProject, workspaces: readonly MemoryWorkspace[]): string[] {
  const base = p.workspacesDir ? [p.repo, p.workspacesDir] : [p.repo];
  const outside = workspaces
    .filter((w) => w.project === p.name && w.machine === null && !base.some((b) => isWithin(w.dir, b)))
    .map((w) => w.dir);
  return [...new Set([...base, ...outside])];
}

/** The name whose listed folder is `dir`'s nearest ancestor, as memory-path decides. */
function ownerOf(dir: string, roots: readonly { key: string; root: string }[]): string | null {
  const owners = roots.filter((r) => isWithin(dir, r.root)).sort((a, b) => b.root.length - a.root.length);
  return owners[0]?.key ?? null;
}

export interface MemoryEntry {
  /** The names that map its folders now. */
  mappedAs: string[];
  /** Its folders no name maps. */
  missing: string[];
  /** The name to extend: the one it already uses, so it keeps one memory; else its own. */
  key: string;
  /** That name's folders once the missing ones are added (in ~ form); null when none is missing. */
  dirs: string[] | null;
}

/** What projects.json maps of `p`, and what its entry should be. Pure. */
export function memoryEntry(p: MemoryProject, workspaces: readonly MemoryWorkspace[], mapping: Record<string, string[]>, home: string): MemoryEntry {
  const roots = Object.entries(mapping).flatMap(([key, dirs]) =>
    dirs.map((dir) => ({ key, root: expandTilde(dir, home) })).filter((r) => isAbsolute(r.root)),
  );
  const folders = foldersOf(p, workspaces);
  const owners = folders.map((f) => ownerOf(f, roots));
  const mappedAs = [...new Set(owners.filter((o): o is string => o !== null))];
  const missing = folders.filter((_, i) => owners[i] === null);
  const key = mappedAs[0] ?? p.name;
  return { mappedAs, missing, key, dirs: missing.length === 0 ? null : [...(mapping[key] ?? []), ...missing.map((f) => tildify(f, home))] };
}

/** An entry as one line of projects.json, as doctor prints it. */
export const entryLine = (key: string, dirs: readonly string[]): string => `${JSON.stringify(key)}: [${dirs.map((d) => JSON.stringify(d)).join(", ")}]`;

// ── Editing the file's text ─────────────────────────────────────────────────

/** Where each top-level member of a JSON object's text is: its line's start, its value's span, and the closing brace. */
interface Members {
  open: number;
  close: number;
  members: { key: string; lineStart: number; valueStart: number; valueEnd: number }[];
}

/** The end of the JSON value starting at `i` (strings, nesting and all). */
function valueEnd(text: string, i: number): number {
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    if (c === '"') {
      for (j++; j < text.length && text[j] !== '"'; j++) if (text[j] === "\\") j++;
      if (depth === 0) return j + 1;
    } else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") {
      depth--;
      if (depth === 0) return j + 1;
      if (depth < 0) return j;
    } else if (depth === 0 && (c === "," || c === "\n")) return j;
  }
  return text.length;
}

function membersOf(text: string): Members {
  const open = text.indexOf("{");
  const members: Members["members"] = [];
  let i = open + 1;
  for (;;) {
    while (i < text.length && /[\s,]/.test(text[i])) i++;
    if (text[i] === "}") return { open, close: i, members };
    if (text[i] !== '"') throw new Error("not a JSON object of names");
    const keyEnd = valueEnd(text, i);
    const key = JSON.parse(text.slice(i, keyEnd)) as string;
    const colon = text.indexOf(":", keyEnd);
    let v = colon + 1;
    while (/\s/.test(text[v])) v++;
    const end = valueEnd(text, v);
    members.push({ key, lineStart: text.lastIndexOf("\n", i) + 1, valueStart: v, valueEnd: end });
    i = end;
  }
}

/** `dirs` as a JSON array in the style of `old`: on one line, or one folder a line indented as it was. */
function arrayLike(old: string | null, dirs: readonly string[], memberIndent: string, unit: string): string {
  const items = dirs.map((d) => JSON.stringify(d));
  if (old === null || !old.includes("\n")) return `[${items.join(", ")}]`;
  const itemIndent = /\n([ \t]*)\S/.exec(old)?.[1] ?? memberIndent + unit;
  return `[\n${items.map((it) => itemIndent + it).join(",\n")}\n${memberIndent}]`;
}

/**
 * The text of projects.json with `key` mapping `dirs`: its value replaced
 * in place, or a new member after the last one, indented like it. The
 * result must parse to exactly the mapping asked for, or it isn't given.
 */
export function withEntry(text: string, key: string, dirs: readonly string[]): string {
  const want = { ...(JSON.parse(text) as Record<string, string[]>), [key]: [...dirs] };
  const { close, members } = membersOf(text);
  const indentOf = (lineStart: number) => /^[ \t]*/.exec(text.slice(lineStart))![0];
  const unit = members.length > 0 ? indentOf(members[0].lineStart) || "  " : "  ";
  const at = members.find((m) => m.key === key);
  let out: string;
  if (at) {
    const indent = indentOf(at.lineStart);
    out = text.slice(0, at.valueStart) + arrayLike(text.slice(at.valueStart, at.valueEnd), dirs, indent, unit) + text.slice(at.valueEnd);
  } else if (members.length === 0) {
    out = `${text.slice(0, close).trimEnd()}\n${unit}${JSON.stringify(key)}: ${arrayLike(null, dirs, unit, unit)}\n${text.slice(close)}`;
  } else {
    const last = members[members.length - 1];
    const indent = indentOf(last.lineStart);
    const multiline = text.slice(last.valueStart, last.valueEnd).includes("\n") ? text.slice(last.valueStart, last.valueEnd) : null;
    out = `${text.slice(0, last.valueEnd)},\n${indent}${JSON.stringify(key)}: ${arrayLike(multiline, dirs, indent, unit)}${text.slice(last.valueEnd)}`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    parsed = null;
  }
  if (JSON.stringify(parsed) !== JSON.stringify(want)) {
    throw new DevhqError("devhq couldn't change projects.json without changing more than the one entry, so it left it alone.", "MEMORY_EDIT_UNSAFE", {
      hint: `Add the entry by hand: ${entryLine(key, dirs)}`,
    });
  }
  return out;
}
