/**
 * `workspace convert`: turning a lone worktree into a folder workspace, and
 * `--back` while it holds one repo.
 *
 * The workspace keeps its path. Its folder is what the agent works in, what
 * Claude's transcript folder, the `~/.agents` memory mapping and the Caddy
 * name key off, so none of them change.
 * To a folder: `git worktree move` the worktree into a sibling temp folder
 * as `<project>/`, move `.devhq/` up beside it, rename the temp folder to
 * the workspace's path (and tell git, `git worktree repair`), give it the
 * folder's NOTES.md and shots/, take back out of .gitignore the `.devhq/`
 * line devhq added there (when it is still uncommitted), then record the
 * layout and the repo's new place in one transaction, install devhq's git
 * hooks, write the agent primer, and regenerate the env files. Back is the same in reverse, and
 * clears the primer with devhq's other root files.
 *
 * It needs no live run and stopped services: both work in the folder that
 * moves. Each step is undone if a later one fails (core/all-or-nothing.ts),
 * so a convert either happens or leaves the workspace as it was.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { basename, join } from "path";
import { allOrNothing, undoableActions, type AllOrNothingOptions, type Step } from "./all-or-nothing";
import { checkoutTop, worktreeMove, worktreeRepair } from "./git";
import { gitHooksStep } from "./githooks";
import { asideOf, repoDirIn, stateDir, STATE_DIR_NAME } from "./layout";
import { primerStep } from "./primer";
import { setWorkspaceLayout } from "./registry";
import { declaredServices, envOverlays } from "./services";
import { ignoreStateDir, mergeServiceEnvs, stateLineOnlyChange } from "./workspace";
import { furnishStep } from "./workspace-create";
import { withLockedWorkspace } from "./workspace-lock";
import { isDevhqsRootEntry, readRootFile, removeRootFile, writeRootFile } from "./workspace-root-files";
import { refuseWorkInIt } from "./workspace-remove";
import { getWorkspaceByDir, workspaceRepos, type Workspace } from "./workspaces";
import { DevhqError } from "../ui";

/** Convert `ws` to the folder layout, or back to a lone worktree, holding its lock. Returns it as it is after. */
export async function convertWorkspace(
  asRead: Workspace,
  o: AllOrNothingOptions & { back?: boolean } = {},
): Promise<Workspace> {
  return withLockedWorkspace(asRead, o.back ? "workspace convert --back" : "workspace convert", async (ws) => {
    await allOrNothing(o.back ? backSteps(ws) : toFolderSteps(ws), o);
    return getWorkspaceByDir(ws.dir)!;
  });
}

/**
 * The steps that turn the lone worktree `ws` into a folder workspace, after
 * checking it can be: for convert, and for add-repo, which converts first
 * as part of its own all-or-nothing run.
 */
export function toFolderSteps(ws: Workspace): Step[] {
  if (ws.layout !== "worktree") {
    throw new DevhqError(`${ws.branch} is already a folder workspace.`, "WORKSPACE_ALREADY_FOLDER", {
      hint: `To make it a lone worktree again: devhq workspace convert ${ws.branch} --back`,
    });
  }
  const [repo] = workspaceRepos(ws);
  refuseToMove(ws, ws.dir);

  const dir = ws.dir;
  const temp = asideOf(dir, "convert");
  const inTemp = join(temp, repo.project);
  const target = repoDirIn(dir, repo.project);
  let stateMoved = false;
  let gitignoreBefore: string | null = null;

  return [
    { name: "make the temp folder", run: () => mkdirSync(temp), undo: () => rmdirSync(temp) },
    {
      name: "move the worktree into it",
      run: () => worktreeMove(repo.repo_path, dir, inTemp),
      undo: () => worktreeMove(repo.repo_path, inTemp, dir),
    },
    {
      name: "move .devhq up beside it",
      run: () => {
        if (!existsSync(stateDir(inTemp))) return;
        renameSync(stateDir(inTemp), stateDir(temp));
        stateMoved = true;
      },
      undo: () => {
        if (stateMoved) renameSync(stateDir(temp), stateDir(inTemp));
      },
    },
    {
      name: "put the folder in the workspace's place",
      run: () => renameTold(repo.repo_path, temp, dir, repo.project),
      undo: () => renameTold(repo.repo_path, dir, temp, repo.project),
    },
    furnishStep(dir, "give it NOTES.md and shots/"),
    {
      // The state is beside the checkout now, so the line devhq added to
      // hide it there is noise in his `git status`; one he committed stays.
      name: "take devhq's .devhq/ line back out of .gitignore",
      run: () => {
        const own = stateLineOnlyChange(target);
        if (!own) return;
        gitignoreBefore = readFileSync(join(target, ".gitignore"), "utf8");
        if (own.atHead === null) unlinkSync(join(target, ".gitignore"));
        else writeFileSync(join(target, ".gitignore"), own.atHead);
      },
      undo: () => {
        if (gitignoreBefore !== null) writeFileSync(join(target, ".gitignore"), gitignoreBefore);
      },
    },
    {
      name: "record the folder layout",
      run: () => setWorkspaceLayout(ws.uid, "folder", { [repo.project]: target }),
      undo: () => setWorkspaceLayout(ws.uid, "worktree", { [repo.project]: dir }),
    },
    gitHooksStep(dir),
    primerStep(dir),
    regenerateEnvStep(dir),
  ];
}

/** The steps that turn the folder workspace `ws`, holding one repo, back into a lone worktree. */
function backSteps(ws: Workspace): Step[] {
  if (ws.layout !== "folder") {
    throw new DevhqError(`${ws.branch} is already a lone worktree.`, "WORKSPACE_ALREADY_WORKTREE");
  }
  const repos = workspaceRepos(ws);
  if (repos.length !== 1) {
    throw new DevhqError(
      `${ws.branch} holds ${repos.length} repos (${repos.map((r) => r.project).join(", ")}); only a folder workspace with one can be a lone worktree.`,
      "WORKSPACE_HAS_REPOS",
    );
  }
  const [repo] = repos;
  const dir = ws.dir;
  const inside = repo.worktree_dir;
  refuseToMove(ws, inside);
  if (existsSync(stateDir(inside))) {
    throw new DevhqError(`${inside} has a ${STATE_DIR_NAME}/ of its own, where the workspace's would go.`, "WORKSPACE_STATE_CLASH", {
      hint: "Move it out of the checkout, then run convert --back again.",
    });
  }
  const own = rootFilesToClear(dir, repo.project);

  const temp = asideOf(dir, "convert");
  const inTemp = join(temp, repo.project);
  const gitignore = join(dir, ".gitignore");
  let putBack = () => {};
  let stateMoved = false;
  let gitignoreBefore: string | null = null;

  return [
    {
      name: "clear the folder's own files",
      run: () => {
        putBack = undoableActions(
          own.map((path) => () => {
            // One writeRootFile wrote goes with its record, so the state folder keeps no word of it.
            const written = readRootFile(dir, basename(path));
            if (written !== null) {
              removeRootFile(dir, basename(path));
              return () => writeRootFile(dir, basename(path), written);
            }
            const entry = entryAt(path);
            clearEntry(entry);
            return () => restoreEntry(entry);
          }),
        );
      },
      undo: () => putBack(),
    },
    {
      name: "move the folder aside",
      run: () => renameTold(repo.repo_path, dir, temp, repo.project),
      undo: () => renameTold(repo.repo_path, temp, dir, repo.project),
    },
    {
      name: "move .devhq into the worktree",
      run: () => {
        if (!existsSync(stateDir(temp))) return;
        renameSync(stateDir(temp), stateDir(inTemp));
        stateMoved = true;
      },
      undo: () => {
        if (stateMoved) renameSync(stateDir(inTemp), stateDir(temp));
      },
    },
    {
      name: "move the worktree into the workspace's place",
      run: () => worktreeMove(repo.repo_path, inTemp, dir),
      undo: () => worktreeMove(repo.repo_path, dir, inTemp),
    },
    { name: "remove the temp folder", run: () => rmdirSync(temp), undo: () => mkdirSync(temp) },
    {
      name: "hide .devhq from git",
      run: () => {
        gitignoreBefore = existsSync(gitignore) ? readFileSync(gitignore, "utf8") : null;
        ignoreStateDir(dir);
      },
      undo: () => {
        if (gitignoreBefore === null) unlinkSync(gitignore);
        else writeFileSync(gitignore, gitignoreBefore);
      },
    },
    {
      name: "record the worktree layout",
      run: () => setWorkspaceLayout(ws.uid, "worktree", { [repo.project]: dir }),
      undo: () => setWorkspaceLayout(ws.uid, "folder", { [repo.project]: inside }),
    },
    regenerateEnvStep(dir),
  ];
}

/**
 * Refuse to move `ws` while anything works in it, or when `checkout` (the
 * worktree that moves) isn't a worktree of its own: the main checkout, or a
 * folder git doesn't see as one, would be moved out from under its repo.
 */
function refuseToMove(ws: Workspace, checkout: string): void {
  if (!existsSync(checkout)) {
    throw new DevhqError(`${checkout} isn't there.`, "WORKSPACE_FOLDER_MISSING", {
      hint: `If the workspace is gone, record it removed: devhq workspace cleanup ${ws.branch} --project ${ws.project}`,
    });
  }
  const [repo] = workspaceRepos(ws);
  if (checkoutTop(checkout) !== realpathSync(checkout) || realpathSync(checkout) === real(repo.repo_path)) {
    throw new DevhqError(`${checkout} isn't a worktree of ${repo.project}'s repo, so devhq won't move it.`, "WORKSPACE_NOT_A_WORKTREE");
  }
  // Under the lock, which svc start and adopt take too, so nothing begins once this has looked.
  refuseWorkInIt(ws, "convert");
}

/**
 * Rename the folder holding `project`'s worktree from `from` to `to` and
 * tell git where the worktree went. If git can't be told, the folder goes
 * back, so the step leaves nothing behind.
 */
function renameTold(repoPath: string, from: string, to: string, project: string): void {
  renameSync(from, to);
  try {
    worktreeRepair(repoPath, join(to, project));
  } catch (err) {
    renameSync(to, from);
    throw err;
  }
}

/**
 * What --back clears from the root: what is still exactly as devhq wrote it
 * (workspace-root-files.ts). Anything else is his, a folder named like one
 * of devhq's included, and a lone worktree has no place for it, so --back is
 * refused naming it.
 */
function rootFilesToClear(root: string, project: string): string[] {
  const clear: string[] = [];
  const his: string[] = [];
  for (const name of readdirSync(root).sort()) {
    if (name === project || name === STATE_DIR_NAME) continue;
    if (isDevhqsRootEntry(root, name)) clear.push(join(root, name));
    else his.push(isDir(join(root, name)) ? `${name}/` : name);
  }
  if (his.length > 0) {
    throw new DevhqError(
      `A lone worktree has no place for what ${root} holds besides its repo: ${his.join(", ")}.`,
      "WORKSPACE_FOLDER_NOT_EMPTY",
      { hint: "Move them out (or into the repo), then run convert --back again." },
    );
  }
  return clear;
}

/**
 * A root entry --back clears, as it was, so an undo can put it back
 * byte for byte: a file, a symlink (the primer's pointer may be one), or
 * the empty shots/ folder.
 */
type Entry =
  | { path: string; kind: "file"; content: Buffer; mode: number }
  | { path: string; kind: "dir"; mode: number }
  | { path: string; kind: "link"; target: string };

function entryAt(path: string): Entry {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return { path, kind: "link", target: readlinkSync(path) };
  if (st.isDirectory()) return { path, kind: "dir", mode: st.mode & 0o7777 };
  return { path, kind: "file", content: readFileSync(path), mode: st.mode & 0o7777 };
}

/** Remove one entry, never recursively: a folder that isn't empty stays, and the step fails. */
function clearEntry(e: Entry): void {
  if (e.kind === "dir") rmdirSync(e.path);
  else unlinkSync(e.path);
}

function restoreEntry(e: Entry): void {
  if (e.kind === "link") return symlinkSync(e.target, e.path);
  if (e.kind === "dir") mkdirSync(e.path);
  else writeFileSync(e.path, e.content, { flag: "wx" });
  // After, as the umask narrows a mode given when it is made.
  chmodSync(e.path, e.mode);
}

/**
 * The step that writes each service's devhq.yaml `env` block into its .env
 * again, for the workspace at `dir` as it stands once the layout is
 * recorded, and whose undo puts every .env back as it was.
 */
function regenerateEnvStep(dir: string): Step {
  let undo = () => {};
  return {
    name: "regenerate the env files",
    run: () => {
      // A checkout that declares no services has no .env of devhq's to write.
      const ctx = declaredServices(dir);
      if (!ctx) return;
      undo = mergeServiceEnvs(envOverlays(ctx.checkout, ctx.config, ctx.vars).flatMap((o) => ("skipped" in o ? [] : [o])));
    },
    undo: () => undo(),
  };
}

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};
