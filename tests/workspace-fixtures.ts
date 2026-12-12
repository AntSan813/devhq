/**
 * Real projects in temp git repos, and a temp ledger and Caddyfile, for
 * in-process tests of the workspace changes (create, convert, add-repo,
 * cleanup), and a picture of everything a change could leave behind, to
 * compare before and after a change that should have undone itself.
 */
import { spyOn } from "bun:test";
import * as fs from "fs";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { spawnSync } from "child_process";
import { resetCaddyPaths, setCaddyPaths } from "../src/core/caddy";
import { readConfig, resetConfigCache, type DevhqConfig } from "../src/core/config";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { registerProject } from "../src/core/registry";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { makeRepoFixture } from "./e2e-helpers";

export interface World {
  dir: string;
  caddyfile: string;
  /** A registered project with an origin, its `.env*` ignored, and `extraYaml` under `project:`. */
  project(name: string, o?: { projectYaml?: string; services?: string }): { repo: string; config: DevhqConfig };
}

export function setupWorld(): World {
  const dir = tmpDir();
  setDbPath(join(dir, "devhq.db"));
  setUserConfigPath(join(dir, "user-config.yaml"));
  const caddyfile = join(dir, "Caddyfile");
  setCaddyPaths({ caddyfile, pid: join(dir, "caddy.pid"), log: join(dir, "caddy.log") });
  return {
    dir,
    caddyfile,
    project(name, o = {}) {
      const yaml = `project:
  name: ${name}
  workspaces_dir: ${join(dir, "workspaces", name)}
  base_branch: main
  max_workspaces: 10
${o.projectYaml ?? ""}services:
${o.services ?? `  web:
    path: .
    start: bun start
    port: 3000
    addressable: true
`}`;
      const repo = makeRepoFixture(dir, name, { yaml });
      writeFileSync(join(repo, ".gitignore"), ".env\n.env.local\n");
      git(repo, "add", ".gitignore");
      git(repo, "commit", "-q", "-m", "ignore env files");
      const remote = join(dir, `${name}-remote.git`);
      spawnSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
      git(repo, "remote", "add", "origin", remote);
      git(repo, "push", "-q", "-u", "origin", "main");
      registerProject(name, repo);
      resetConfigCache();
      return { repo, config: readConfig(repo).config };
    },
  };
}

export function teardownWorld(): void {
  resetDbPath();
  resetUserConfigPath();
  resetCaddyPaths();
  resetConfigCache();
  cleanupTmpDirs();
}

/** Run git in `cwd` with a fixed identity; returns its stdout, and throws when it fails. */
export function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-C", cwd, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.stderr}`);
  return r.stdout;
}

/** Give `repo` a post-checkout hook that fails: git keeps the worktree it just made, and says it failed. */
export function failingPostCheckout(repo: string): void {
  writeFileSync(join(repo, ".git", "hooks", "post-checkout"), "#!/bin/sh\necho 'hook says no' >&2\nexit 1\n", { mode: 0o755 });
}

/**
 * Run `fn` with the disk filling at the first write of each path `full`
 * picks: that write leaves the file empty and fails with ENOSPC, as a real
 * full disk can, and making such a path as a folder fails. Space is back
 * after, so an undo can put things back.
 */
export async function withDiskFull<T>(full: (path: string) => boolean, fn: () => Promise<T>): Promise<T> {
  const write = fs.writeFileSync as (...a: unknown[]) => void;
  const mkdir = fs.mkdirSync as (...a: unknown[]) => unknown;
  const failed = new Set<string>();
  const fillsAt = (path: string): boolean => {
    if (!full(path) || failed.has(path)) return false;
    failed.add(path);
    return true;
  };
  const enospc = (path: string) => Object.assign(new Error(`ENOSPC: no space left on device, write '${path}'`), { code: "ENOSPC" });
  const writes = spyOn(fs, "writeFileSync").mockImplementation(((path: string, ...rest: unknown[]) => {
    if (!fillsAt(String(path))) return write(path, ...rest);
    write(path, "");
    throw enospc(String(path));
  }) as typeof fs.writeFileSync);
  const mkdirs = spyOn(fs, "mkdirSync").mockImplementation(((path: string, ...rest: unknown[]) => {
    if (fillsAt(String(path))) throw enospc(String(path));
    return mkdir(path, ...rest);
  }) as typeof fs.mkdirSync);
  try {
    return await fn();
  } finally {
    writes.mockRestore();
    mkdirs.mockRestore();
  }
}

/** Commit everything in `checkout` as one commit. */
export function commitAll(checkout: string, message: string): void {
  git(checkout, "add", "-A");
  git(checkout, "commit", "-q", "-m", message);
}

/**
 * Everything a workspace change could leave behind: the ledger's rows (its
 * projects, workspaces, repos, events and tickets), each repo's worktrees and branches, the
 * Caddyfile, and every file under the workspaces folder.
 */
export function picture(world: World, repos: readonly string[]): Record<string, unknown> {
  const db = getDb();
  const rows = (sql: string) => db.prepare(sql).all();
  return {
    projects: rows("SELECT * FROM projects ORDER BY name"),
    workspaces: rows("SELECT * FROM workspaces ORDER BY dir"),
    repos: rows("SELECT * FROM workspace_repos ORDER BY rowid"),
    events: rows("SELECT * FROM events ORDER BY id"),
    tickets: rows("SELECT id, slug, status FROM tickets ORDER BY id"),
    git: repos.map((r) => ({
      worktrees: git(r, "worktree", "list", "--porcelain"),
      branches: git(r, "branch", "--list", "--format=%(refname:short) %(objectname)"),
    })),
    caddyfile: existsSync(world.caddyfile) ? readFileSync(world.caddyfile, "utf8") : null,
    files: filesUnder(join(world.dir, "workspaces")),
  };
}

/** Every path under `dir` with a file's content, relative; worktrees' .git files and folders' contents included. */
export function filesUnder(dir: string): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  if (!existsSync(dir)) return out;
  const walk = (rel: string) => {
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out[`${path}/`] = null;
        walk(path);
      } else {
        out[path] = readFileSync(join(dir, path), "utf8");
      }
    }
  };
  walk("");
  return out;
}
