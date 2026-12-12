import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { undoableActions } from "./all-or-nothing";
import { type DevhqConfig } from "./config";
import { fileAtHead } from "./git";
import { STATE_DIR_NAME, stateDir } from "./layout";

// ── Types ────────────────────────────────────────────────────────────────────

export interface WorkspaceMeta {
  branch: string;
  index: number;
  created_at: string;
  project: string;
  repo_root: string;
  /** Optional foreign key to tickets.id (in ~/.devhq/devhq.db). Set when the
   *  workspace was created via --ticket or --new-ticket. */
  ticket_id?: number;
}

// ── Paths ────────────────────────────────────────────────────────────────────

/**
 * Sanitize a branch name for use as a directory name.
 * feature/foo → feature-foo
 */
export function sanitizeBranch(branch: string): string {
  return branch.replace(/\//g, "-");
}

export function workspaceDir(config: DevhqConfig, branch: string): string {
  return join(config.project.workspaces_dir, sanitizeBranch(branch));
}

/** The workspace's metadata file. Its presence marks a folder as a workspace. */
export function metaPath(wsDir: string): string {
  return join(stateDir(wsDir), "workspace.json");
}

/**
 * Make sure a checkout's .gitignore hides devhq's state folder, so workspace
 * metadata is never committed. Returns true when it had to add the entry.
 */
export function ignoreStateDir(checkout: string): boolean {
  const gitignorePath = join(checkout, ".gitignore");
  const content = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf8") : "";
  const next = ignoringState(content);
  if (next === content) return false;
  writeFileSync(gitignorePath, next);
  return true;
}

/** `.gitignore` content with the state folder's entry, as ignoreStateDir leaves it. */
export function ignoringState(content: string): string {
  const entry = `${STATE_DIR_NAME}/`;
  if (content.split("\n").some((l) => l.trim() === entry)) return content;
  const separator = content && !content.endsWith("\n") ? "\n" : "";
  return content + separator + entry + "\n";
}

/**
 * When the only uncommitted change to a checkout's `.gitignore` is the line
 * ignoreStateDir added, what HEAD has there (null: HEAD has no .gitignore).
 * Otherwise (no change, or a change of his own) undefined. That change is
 * devhq's, not his work: cleanup doesn't count it, and convert takes it back
 * out once the state folder is no longer in the checkout.
 */
export function stateLineOnlyChange(checkout: string): { atHead: string | null } | undefined {
  const path = join(checkout, ".gitignore");
  if (!existsSync(path)) return undefined;
  const now = readFileSync(path, "utf8");
  const atHead = fileAtHead(checkout, ".gitignore");
  if (now === (atHead ?? "")) return undefined;
  return now === ignoringState(atHead ?? "") ? { atHead } : undefined;
}

// ── Metadata ─────────────────────────────────────────────────────────────────

export function readMeta(wsDir: string): WorkspaceMeta | null {
  const path = metaPath(wsDir);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

export function writeMeta(wsDir: string, meta: WorkspaceMeta): void {
  mkdirSync(stateDir(wsDir), { recursive: true });
  writeFileSync(metaPath(wsDir), JSON.stringify(meta, null, 2));
}

/**
 * Get the workspace index for the current directory.
 * Returns 0 if in the main repo (no workspace.json).
 */
export function getWorkspaceIndex(wsDir: string): number {
  const meta = readMeta(wsDir);
  return meta?.index ?? 0;
}

/**
 * Find the next available workspace index by scanning existing workspaces.
 */
export function nextIndex(config: DevhqConfig): number {
  const baseDir = config.project.workspaces_dir;
  if (!existsSync(baseDir)) return 1;

  const { readdirSync } = require("fs");
  let max = 0;
  for (const entry of readdirSync(baseDir)) {
    const meta = readMeta(join(baseDir, entry));
    if (meta && meta.index > max) max = meta.index;
  }
  return max + 1;
}

// ── Service env file overlay ────────────────────────────────────────────────

/**
 * Overlay devhq.yaml `env` values onto a service's existing `.env` file.
 *
 * Semantics:
 *   - Existing lines (comments, blanks, ordering) are preserved.
 *   - For each override key, the LAST matching `KEY=...` line is rewritten in
 *     place. Walking in reverse matches dotenv's last-wins resolution so the
 *     override always takes effect, even if the file has stray duplicates.
 *   - Keys not present in the existing file are appended at the end, in the
 *     order they appear in the devhq.yaml `env` block.
 *   - If the file does not exist, it is created with only the overrides.
 *   - If `overrides` is empty, the file is not touched at all.
 *
 * The function does not know about wsDir vs svcDir — callers are responsible
 * for refusing to write an env block to the workspace root .env, since that
 * file holds the secrets we read for `{{$VAR}}` interpolation. The one write
 * it gets is `workspace create`'s port seed for a root service, a single
 * PORT line the `{{$VAR}}` fallback reads past (vars.ts).
 */
export function mergeServiceEnv(
  svcDir: string,
  overrides: Record<string, string>,
): void {
  if (Object.keys(overrides).length === 0) return;

  mkdirSync(svcDir, { recursive: true });
  const envPath = join(svcDir, ".env");

  const existing = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  const lines = existing.split("\n");
  // split() leaves a trailing "" when the file ends with \n; drop it so we
  // don't accumulate a blank line on every merge.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const remaining = new Set(Object.keys(overrides));

  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (remaining.has(key)) {
      lines[i] = `${key}=${overrides[key]}`;
      remaining.delete(key);
    }
  }

  for (const key of Object.keys(overrides)) {
    if (remaining.has(key)) {
      lines.push(`${key}=${overrides[key]}`);
    }
  }

  writeFileSync(envPath, lines.join("\n") + "\n");
}

/** One write for mergeServiceEnvs: `values` merged into the .env in `dir`. */
export interface EnvWrite {
  dir: string;
  values: Record<string, string>;
}

/**
 * mergeServiceEnv for each of `writes`, for a step that must be undoable
 * (core/all-or-nothing.ts). Returns its undo, which puts each .env back as
 * it was: its bytes, or its absence and the folders made for it. A write
 * that fails puts back what was already written before it throws, so the
 * step leaves nothing of its own behind.
 */
export function mergeServiceEnvs(writes: readonly EnvWrite[]): () => void {
  return undoableActions(
    writes
      .filter((w) => Object.keys(w.values).length > 0)
      .map((w) => () => {
        const putBack = envAsItIs(w.dir);
        try {
          mergeServiceEnv(w.dir, w.values);
        } catch (err) {
          putBack();
          throw err;
        }
        return putBack;
      }),
  );
}

/** How to put the .env in `svcDir` back as it is now. */
function envAsItIs(svcDir: string): () => void {
  const path = join(svcDir, ".env");
  const content = existsSync(path) ? readFileSync(path) : null;
  // The folders mergeServiceEnv would make for it, deepest first.
  const missing: string[] = [];
  for (let dir = svcDir; !existsSync(dir); dir = dirname(dir)) missing.push(dir);
  return () => {
    if (content !== null) writeFileSync(path, content);
    else rmSync(path, { force: true });
    for (const dir of missing) rmdirSync(dir);
  };
}

// ── Listing ──────────────────────────────────────────────────────────────────

export interface WorkspaceEntry {
  dir: string;
  meta: WorkspaceMeta;
}

export function listWorkspaces(config: DevhqConfig): WorkspaceEntry[] {
  const baseDir = config.project.workspaces_dir;
  if (!existsSync(baseDir)) return [];

  const { readdirSync } = require("fs");
  const entries: WorkspaceEntry[] = [];

  for (const name of readdirSync(baseDir)) {
    const dir = join(baseDir, name);
    const meta = readMeta(dir);
    if (meta) entries.push({ dir, meta });
  }

  entries.sort((a, b) => a.meta.index - b.meta.index);
  return entries;
}
