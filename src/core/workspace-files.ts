/**
 * Copying the files git ignores that a new worktree needs (`.env.local`, a
 * local config) from the project's main checkout, where they already exist,
 * into the worktree, which git left without them. A project lists them in
 * its devhq.yaml (`project.sync_files`), as paths or globs relative to the
 * repo root.
 *
 * Never over a file already there: the worktree's copy may be one he has
 * changed since. Only regular files are copied, so a symlink or a folder a
 * pattern happens to match can't take anything else along or stop the rest.
 * And only through real folders, on both sides: a path whose way down goes
 * through a symlinked folder, in the main checkout or the worktree, could
 * read or write anywhere, so it is refused.
 */
import { copyFileSync, constants, lstatSync, mkdirSync, realpathSync, type Stats } from "fs";
import { dirname, isAbsolute, join, normalize } from "path";
import { Glob } from "bun";
import { isThere } from "./paths";
import { DevhqError } from "../ui";

export interface SyncedFiles {
  /** Copied into the worktree. */
  copied: string[];
  /** Already in the worktree, so left as they are. */
  kept: string[];
  /** Listed by name but not in the main checkout. */
  missing: string[];
  /** Reached through a symlinked folder in the main checkout or the worktree, so not copied. */
  refused: string[];
}

/** What a sync that hasn't run yet has copied. */
export const nothingSynced = (): SyncedFiles => ({ copied: [], kept: [], missing: [], refused: [] });

/** Copy the files `patterns` name from the checkout `from` into the checkout `to`. */
export function syncFiles(from: string, to: string, patterns: readonly string[]): SyncedFiles {
  const out = nothingSynced();
  const seen = new Set<string>();
  for (const pattern of patterns) {
    const matches = matchesOf(from, pattern);
    if (matches.length === 0 && !hasGlob(pattern)) out.missing.push(pattern);
    for (const rel of matches) {
      if (seen.has(rel)) continue;
      seen.add(rel);
      // The worktree's folders are made only once the main checkout's are known to be real.
      if (!realFoldersTo(from, rel, { make: false }) || !realFoldersTo(to, rel, { make: true })) {
        out.refused.push(rel);
        continue;
      }
      const target = join(to, rel);
      if (isThere(target)) {
        out.kept.push(rel);
        continue;
      }
      // COPYFILE_EXCL: never over a file that appeared since the look above.
      copyFileSync(join(from, rel), target, constants.COPYFILE_EXCL);
      out.copied.push(rel);
    }
  }
  return out;
}

const hasGlob = (pattern: string) => /[*?[\]{}]/.test(pattern);

/** The regular files in `root` that `pattern` names, as paths relative to it. */
function matchesOf(root: string, pattern: string): string[] {
  const clean = normalize(pattern);
  if (isAbsolute(clean) || clean === ".." || clean.startsWith("../")) {
    throw new DevhqError(
      `sync_files can only name files inside the repo (got "${pattern}").`,
      "CONFIG_INVALID",
      { hint: "Give each path relative to the repo root, e.g. .env.local." },
    );
  }
  const candidates = hasGlob(clean)
    ? [...new Glob(clean).scanSync({ cwd: root, dot: true, onlyFiles: true, followSymlinks: false })]
    : [clean];
  return candidates.filter((rel) => isRegularFile(join(root, rel))).sort();
}

/**
 * Whether every folder on the way from `root` down to the file `rel` is a
 * real folder, never a symlink, so that the file's folder is inside `root`
 * (its real path is checked too). With `make`, those that aren't there yet
 * are made, one at a time, as real folders.
 */
function realFoldersTo(root: string, rel: string, o: { make: boolean }): boolean {
  let at = root;
  for (const part of rel.split("/").slice(0, -1)) {
    at = join(at, part);
    const st = lstatOrNull(at);
    if (st === null && o.make) {
      mkdirSync(at);
      continue;
    }
    if (st === null || st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  const top = realpathSync(root);
  const folder = realpathSync(dirname(join(root, rel)));
  return folder === top || folder.startsWith(`${top}/`);
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}
