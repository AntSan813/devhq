/**
 * Registering a project (`devhq projects add`, and Settings' Projects tab
 * through the project.add verb): a git URL is cloned first, into `dir` or
 * `~/projects/<name>`; a path must already be a git repo. Its name is
 * `name`, else its devhq.yaml's, else its folder's (registered without a
 * devhq.yaml, which `devhq init` then gives it).
 */
import { spawnSync } from "child_process";
import { existsSync, readdirSync, readFileSync } from "fs";
import * as yaml from "js-yaml";
import { basename, join, resolve } from "path";
import { isGitRepo } from "./git";
import { expandHome, homeDir } from "./paths";
import { loadRegistry, registerProject } from "./registry";
import type { Narrator } from "./services";
import { DevhqError } from "../ui";

export interface AddProjectAsk {
  /** A git URL to clone, or the path of a repo already here. */
  source: string;
  /** Where a URL is cloned (default ~/projects/<its name>). */
  dir?: string;
  name?: string;
}

export interface AddedProject {
  name: string;
  repo: string;
  cloned: boolean;
  /** Its devhq.yaml named it; false when it was registered by its folder's name, with none. */
  hasConfig: boolean;
  /** It was already registered there: nothing changed. */
  already: boolean;
  /** It was registered at another folder, and now is here. */
  moved: string | null;
}

const isUrl = (s: string): boolean => /^(https?|ssh|git|file):\/\//.test(s) || /^[^/]+@[^:]+:.+/.test(s);

/** The project a devhq.yaml's text names; null when it names none or doesn't parse. */
export function configName(text: string): string | null {
  try {
    const name = (yaml.load(text) as { project?: { name?: unknown } } | null)?.project?.name;
    return typeof name === "string" ? name : null;
  } catch {
    return null;
  }
}

function nameInConfig(repo: string): string | null {
  const file = join(repo, "devhq.yaml");
  return existsSync(file) ? configName(readFileSync(file, "utf8")) : null;
}

/**
 * A folder as he typed it (`~` is his home), resolved; an empty one is
 * refused, which would otherwise be wherever devhq runs. `field` is the
 * form field a refusal is said beside.
 */
export function folderPath(typed: string, field: string): string {
  if (typed.trim() === "") throw new DevhqError("Give the repo's folder.", "USAGE", { field });
  return resolve(expandHome(typed.trim()));
}

/** The repo at `path` (folderPath), refused when nothing is there or it isn't a git repo. */
export async function existingRepo(path: string, field: string): Promise<string> {
  const repo = folderPath(path, field);
  if (!existsSync(repo)) throw new DevhqError(`Path does not exist: ${repo}`, "NOT_FOUND", { field, hint: "Double-check the path." });
  if (!(await isGitRepo(repo))) {
    throw new DevhqError(`Not a git repository: ${repo}`, "NOT_GIT_REPO", {
      field,
      why: "devhq workspaces are git worktrees, so every registered project must be a git repo.",
      hint: `cd ${repo} && git init, then try again.`,
    });
  }
  return repo;
}

/**
 * Register `a`'s repo, cloning a URL first. A name registered at another
 * folder moves only when `repoint` says so (a person asked at a terminal);
 * otherwise it is refused, and nothing changes.
 */
export async function addProject(a: AddProjectAsk, o: { say: Narrator; repoint: (name: string, was: string) => Promise<boolean> }): Promise<AddedProject> {
  let repo: string;
  const cloned = isUrl(a.source);
  if (cloned) {
    repo = a.dir ? resolve(a.dir) : join(homeDir(), "projects", basename(a.source).replace(/\.git$/, ""));
    if (existsSync(repo) && readdirSync(repo).length > 0) {
      throw new DevhqError(`Target directory exists and is not empty: ${repo}`, "EXISTS", {
        why: "git clone refuses to write into a non-empty directory. devhq won't merge into one either, since that would risk overwriting in-progress work.",
        hint: `Either remove ${repo} first, or pass --dir <other-path> to clone somewhere else.`,
      });
    }
    const s = o.say.step(`Cloning ${a.source} → ${repo}`);
    const r = spawnSync("git", ["clone", a.source, repo], { stdio: ["ignore", "ignore", "pipe"], env: process.env });
    if (r.status !== 0) {
      s.fail();
      throw new DevhqError(`git clone failed: ${r.stderr?.toString().trim() || "unknown error"}`, "GIT", {
        hint: "Check the URL, your SSH/HTTPS auth, and network access, then re-run 'devhq projects add'.",
      });
    }
    s.done();
  } else {
    repo = await existingRepo(a.source, "source");
  }
  const named = a.name ?? nameInConfig(repo);
  const name = named ?? basename(repo);
  const existing = loadRegistry().projects[name];
  if (existing?.repo === repo) return { name, repo, cloned, hasConfig: named !== null, already: true, moved: null };
  if (existing && !(await o.repoint(name, existing.repo))) {
    throw new DevhqError(`Project ${name} is already registered at ${existing.repo}.`, "PROJECT_EXISTS", {
      hint: `No changes made. At a terminal, devhq projects add ${a.source} asks whether to point ${name} here.`,
    });
  }
  registerProject(name, repo);
  return { name, repo, cloned, hasConfig: named !== null, already: false, moved: existing?.repo ?? null };
}
