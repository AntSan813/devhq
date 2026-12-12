/**
 * `devhq project link-memory <name>` (decision #19): add a project's
 * folders to `~/.agents/memory/projects.json`, so its agents get the
 * shared memory. Only when he runs it: devhq never writes there on its
 * own, and doctor only says what is missing. It shows the change first,
 * and writes it whole (atomic-file.ts). `~` is the login home, as the
 * harnesses and `~/.agents/bin/memory-path` read it, not DEVHQ_HOME.
 *
 * Writing it whole keeps a reader from seeing half a file; it doesn't keep
 * two runs at once from each writing what it read before the other wrote,
 * the first one's entry lost. So each takes a lock for the read and the
 * write, and reads the file only once it holds it.
 */
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { loadProjectConfig } from "./config";
import { dbPath } from "./db";
import { readMemory } from "./doctor-facts";
import { takeFileLock } from "./file-lock";
import { writeFileAtomically } from "./atomic-file";
import { entryLine, memoryEntry, projectsJsonOf, withEntry } from "./memory-map";
import { lookupProject, type ProjectPick } from "./project-picker";
import { listWorkspaces } from "./workspaces";
import { DevhqError } from "../ui";

/** The lock link-memory takes: beside the ledger, never in ~/.agents, which he keeps in git. */
const lockFile = (): string => join(dirname(dbPath()), "locks", "link-memory.lock");

/** How long a run waits for another to finish with the file, which takes it a moment. */
const LOCK_WAIT_MS = 5_000;

export interface MemoryLink {
  project: string;
  path: string;
  /** The name whose folders change: the one the project already uses, or its own. */
  key: string;
  /** The entry's line before (null: a new one) and after; both null when nothing is missing. */
  before: string | null;
  after: string | null;
  /** Folders it adds, as written. */
  adds: string[];
  /** Whether projects.json was written. */
  written: boolean;
}

/** Plan, and unless `dryRun`, write, the mapping of project `name` in `home`'s projects.json, holding the lock. */
export function linkMemory(name: string, o: { home: string; dryRun?: boolean }): MemoryLink {
  const project = lookupProject(name);
  const got = takeFileLock(lockFile(), { waitMs: LOCK_WAIT_MS, what: `devhq project link-memory ${name}` });
  if (!("held" in got)) {
    const by = got.heldBy;
    throw new DevhqError(
      `Another devhq is changing ${projectsJsonOf(o.home)}${by ? ` (\`${by.what ?? "devhq"}\`, pid ${by.pid})` : ""}, so this one left it alone.`,
      "MEMORY_FILE_BUSY",
      { hint: "Run this again once that one has finished." },
    );
  }
  try {
    return linkMemoryLocked(project, o);
  } finally {
    got.held.release();
  }
}

function linkMemoryLocked(project: ProjectPick, o: { home: string; dryRun?: boolean }): MemoryLink {
  const name = project.name;
  const path = projectsJsonOf(o.home);
  let mapping: Record<string, string[]>;
  try {
    // As doctor reads it, so the two agree on what is there.
    mapping = readMemory(o.home).projects;
  } catch (err) {
    throw new DevhqError(`${err instanceof Error ? err.message : String(err)} devhq won't change it.`, "MEMORY_FILE_UNUSABLE", {
      hint: "devhq doesn't set up ~/.agents; it only adds to its projects.json.",
    });
  }
  const text = readFileSync(path, "utf8");
  const workspacesDir = loadProjectConfig(project.repo)?.project.workspaces_dir ?? null;
  const workspaces = listWorkspaces({ project: name }).map(({ project: p, dir, machine }) => ({ project: p, dir, machine }));
  const entry = memoryEntry({ name, repo: project.repo, workspacesDir }, workspaces, mapping, o.home);
  const base = { project: name, path, key: entry.key, adds: entry.dirs?.slice(mapping[entry.key]?.length ?? 0) ?? [] };
  if (entry.dirs === null) return { ...base, before: null, after: null, written: false };
  const before = mapping[entry.key] ? entryLine(entry.key, mapping[entry.key]) : null;
  const after = entryLine(entry.key, entry.dirs);
  const next = withEntry(text, entry.key, entry.dirs);
  if (!o.dryRun) writeFileAtomically(path, next);
  return { ...base, before, after, written: !o.dryRun };
}
