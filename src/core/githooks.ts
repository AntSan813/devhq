/**
 * devhq's git hooks in a workspace (devloop §11), installed per worktree by
 * pointing its `core.hooksPath` at the workspace's `.devhq/githooks/`:
 *
 * - commit-msg adds a Co-Authored-By trailer naming the agent when the
 *   commit comes from an agent's session (DEVHQ_LAUNCH_ID in its
 *   environment), unless the message has one already.
 * - pre-commit scans the staged files for secrets with TruffleHog when it
 *   is installed, and refuses the commit on a finding, naming the file,
 *   line and detector, never the value. Without it, it says so once and
 *   lets commits through.
 *
 * A hooks path replaces the folder git would have run hooks from, so every
 * hook git runs by name is there, and each runs the one the repo would
 * have run without devhq (its own `core.hooksPath`, his global one, or
 * `.git/hooks`) after its own work: the repo's hooks (husky's, git-lfs's)
 * still run, and none of them is written over.
 *
 * Per worktree, so his main checkout is untouched: the setting is in the
 * worktree's own config, which git reads once the repo has
 * `extensions.worktreeConfig` on. Turning that on is the one change to the
 * repo's shared config, and it is
 * not made where it would change what his other checkouts read (a shared
 * core.bare or core.worktree: refusalFor). Its undo turns it off only when
 * no worktree's own config holds a setting any more, so a create that fails
 * never takes away what another workspace of the repo's hooks rely on. The
 * look and the change are made holding the repo's lock (repoLockFile), as
 * is each install's look and write, so two at once can't cross.
 */
import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import type { Step } from "./all-or-nothing";
import { takeFileLock } from "./file-lock";
import { LOOK_TIMEOUT_MS } from "./git";
import { pathsOf, type WorkspaceLocation } from "./layout";
import { logWarn, toErrorPayload } from "./logger";
import { repoLockFile } from "./workspace-lock-file";
import { getWorkspaceByDir, workspaceRepos, type Workspace } from "./workspaces";

/** The line every devhq hook carries, so one is told from his. */
export const MANAGED_MARK = "devhq-managed-git-hook";

/** Where a workspace keeps its hooks. */
export const hooksDirOf = (ws: WorkspaceLocation): string => join(pathsOf(ws).state, "githooks");

/** The file the hooks share: the chain to the repo's own hook. Not a hook name, so git never runs it. */
const CHAIN_LIB = "devhq-chain.sh";

/**
 * Every hook a working tree's git runs by name (githooks(5); not the
 * server's, and not fsmonitor-watchman, which runs only when configured by
 * path). Each gets a script here, or the repo's own would stop running.
 */
export const CLIENT_HOOKS = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "reference-transaction",
  "push-to-checkout",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "post-index-change",
  "p4-changelist",
  "p4-prepare-changelist",
  "p4-post-changelist",
  "p4-pre-submit",
] as const;

/** Who the trailer names, from what each harness sets in its children's environment (harness/shared.ts PARENT_SESSION_VARS). */
const CO_AUTHORS: readonly { vars: string[]; who: string }[] = [
  { vars: ["CLAUDECODE"], who: "Claude <noreply@anthropic.com>" },
  { vars: ["CODEX_THREAD_ID", "CODEX_SANDBOX"], who: "Codex <agent@devhq.invalid>" },
  { vars: ["PI_SESSION_ID", "PI_SESSION_FILE"], who: "pi <agent@devhq.invalid>" },
];
const ANY_AGENT = "An agent <agent@devhq.invalid>";

/** A word for sh, in single quotes. */
const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

const head = (name: string, what: string) => `#!/bin/sh
# ${MANAGED_MARK}: ${name}. ${what}
# Written by devhq; it is written again whenever devhq installs its hooks here.
. "$(dirname "$0")/${CHAIN_LIB}"
`;

/**
 * The chain: run the hook git would have run without devhq's hooks path,
 * with this one's arguments and input. Which folder that is, git says:
 * `.git/hooks`, unless a core.hooksPath it reads in this worktree says
 * otherwise, the last one winning. They are read as git reads them, in its
 * order, with the files his config includes (include.path, includeIf) in
 * place and `~` expanded, and devhq's own (however it is reached) left out,
 * so the hook never runs itself.
 */
const CHAIN_SCRIPT = `# ${MANAGED_MARK}: the chain to the repo's own hooks, which every devhq hook runs last.
devhq_abs() {
  case $1 in
    /*) printf '%s\\n' "$1" ;;
    *) printf '%s\\n' "$(pwd)/$1" ;;
  esac
}
devhq_hooks_dir() {
  ours=$(cd "$(dirname "$0")" && pwd -P)
  dir=
  while IFS= read -r each; do
    [ -n "$each" ] || continue
    each=$(devhq_abs "$each")
    [ "$(cd "$each" 2>/dev/null && pwd -P)" = "$ours" ] || dir=$each
  done <<EOF
$(git rev-parse --git-common-dir)/hooks
$(git config --includes --type=path --get-all core.hooksPath 2>/dev/null)
EOF
  printf '%s\\n' "$dir"
}
devhq_chain() {
  hook=$1
  shift
  dir=$(devhq_hooks_dir)
  [ -n "$dir" ] && [ -f "$dir/$hook" ] && [ -x "$dir/$hook" ] || return 0
  "$dir/$hook" "$@"
}
`;

const COMMIT_MSG = `${head("commit-msg", "Adds the agent's Co-Authored-By trailer to an agent's commit; then the repo's own.")}
if [ -n "$DEVHQ_LAUNCH_ID" ] && [ ! -f "$(git rev-parse --git-path MERGE_HEAD)" ]; then
  ${CO_AUTHORS.map((c, i) => `${i === 0 ? "if" : "elif"} [ -n "${c.vars.map((v) => `$${v}`).join("")}" ]; then who=${q(c.who)}`).join("\n  ")}
  else who=${q(ANY_AGENT)}
  fi
  git interpret-trailers --in-place --if-exists doNothing --trailer "Co-Authored-By: $who" "$1" || exit 1
fi
devhq_chain commit-msg "$@"
`;

/** The pre-commit hook. */
const PRE_COMMIT = `${head("pre-commit", "Scans the staged files for secrets with TruffleHog, when it is installed; then the repo's own.")}
devhq_scan() {
  if ! command -v trufflehog >/dev/null 2>&1; then
    said="$(dirname "$0")/trufflehog-missing-said"
    if [ ! -f "$said" ]; then
      echo "devhq: TruffleHog isn't installed, so commits here aren't scanned for secrets (this is said once)." >&2
      : > "$said"
    fi
    return 0
  fi
  tmp=$(mktemp -d) || return 1
  git diff --cached --name-only -z --diff-filter=ACMR | git checkout-index --stdin -z --prefix="$tmp/files/"
  if [ ! -d "$tmp/files" ]; then rm -rf "$tmp"; return 0; fi
  trufflehog filesystem --no-verification --no-update --fail --json "$tmp/files" > "$tmp/found" 2> "$tmp/err"
  rc=$?
  if [ $rc -eq 183 ]; then
    echo "devhq: TruffleHog found what may be secrets in the staged files, so this commit was refused:" >&2
    if command -v jq >/dev/null 2>&1; then
      jq -r --arg p "$tmp/files/" '"  \\(.SourceMetadata.Data.Filesystem.file | ltrimstr($p)):\\(.SourceMetadata.Data.Filesystem.line // "?") \\(.DetectorName)"' "$tmp/found" >&2
    else
      echo "  $(grep -c . "$tmp/found") of them (install jq to see where)." >&2
    fi
    echo "Take them out, or mark a line that is no secret with a trufflehog:ignore comment." >&2
  elif [ $rc -ne 0 ]; then
    echo "devhq: the secret scan failed (trufflehog exited $rc), so this commit was refused:" >&2
    head -n 5 "$tmp/err" >&2
  fi
  rm -rf "$tmp"
  [ $rc -eq 0 ]
}
devhq_scan || exit 1
devhq_chain pre-commit "$@"
`;

const chainOnly = (name: string) => `${head(name, "devhq has nothing to do here; it runs the repo's own.")}devhq_chain ${name} "$@"
`;

/** Every file of a workspace's hooks folder, by name. Pure. */
export function hookFiles(): Record<string, string> {
  const own: Record<string, string> = { "commit-msg": COMMIT_MSG, "pre-commit": PRE_COMMIT };
  return { [CHAIN_LIB]: CHAIN_SCRIPT, ...Object.fromEntries(CLIENT_HOOKS.map((h) => [h, own[h] ?? chainOnly(h)])) };
}

// ── Installing ──────────────────────────────────────────────────────────────

/** git in `cwd`, at most LOOK_TIMEOUT_MS (git.ts): one that doesn't answer in time fails, status null. */
function git(cwd: string, args: string[]): { ok: boolean; status: number | null; out: string; err: string } {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: process.env, timeout: LOOK_TIMEOUT_MS, killSignal: "SIGKILL" });
  return { ok: r.status === 0, status: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}
const gitOrThrow = (cwd: string, args: string[]): string => {
  const r = git(cwd, args);
  if (!r.ok) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.err}`);
  return r.out;
};
/**
 * What git reads `key` as in `cwd`, from the config `from` names (a scope,
 * or `--file <path>`): null when it is unset. `bool` reads it as git reads a
 * boolean (`yes`, `on` and `1` are true); `includes` follows the files the
 * config includes. One git can't read (a boolean that is none) throws.
 */
function setting(cwd: string, from: string[], key: string, o: { bool?: boolean; includes?: boolean } = {}): string | null {
  const r = git(cwd, ["config", ...from, ...(o.includes ? ["--includes"] : []), ...(o.bool ? ["--type=bool"] : []), "--get", key]);
  if (r.status === 1) return null;
  if (!r.ok) throw new Error(`git can't read ${key} (${r.err})`);
  return r.out;
}

/** The repo's shared config, which every worktree reads. */
const SHARED = ["--local"];
/**
 * A worktree's own config file, which git reads once worktree settings are
 * on, read and written whether they are or not: never `--worktree`, which
 * writes the shared config while they are off.
 */
const ownConfigOf = (worktree: string): string[] => ["--file", gitOrThrow(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "config.worktree"])];

/** How long an install waits for another's turn at a repo's shared config: a few git commands. */
const REPO_LOCK_WAIT_MS = 10_000;

/** Run `fn` holding the lock of the repo whose git folder is `gitDir`. */
function withRepoLock<T>(gitDir: string, fn: () => T): T {
  const got = takeFileLock(repoLockFile(gitDir), { waitMs: REPO_LOCK_WAIT_MS, what: "install devhq's git hooks" });
  if (!("held" in got)) {
    const by = got.heldBy;
    throw new Error(`another devhq is changing ${gitDir}'s config${by ? ` (pid ${by.pid})` : ""}, and it hasn't finished in ${REPO_LOCK_WAIT_MS / 1000} s`);
  }
  try {
    return fn();
  } finally {
    got.held.release();
  }
}

/** The worktree config files of the repo whose git folder is `gitDir`: its main checkout's and each worktree's, there or not. */
function worktreeConfigFiles(gitDir: string): string[] {
  const linked = (() => {
    try {
      return readdirSync(join(gitDir, "worktrees")).map((name) => join(gitDir, "worktrees", name, "config.worktree"));
    } catch {
      return [];
    }
  })();
  return [join(gitDir, "config.worktree"), ...linked];
}

/**
 * Whether any worktree of the repo keeps a setting in its own config, which
 * git reads only while `extensions.worktreeConfig` is on. One git can't read
 * counts as one that does: turning it off is never the guess.
 */
function worktreeSettingsIn(gitDir: string): boolean {
  return worktreeConfigFiles(gitDir).some((file) => {
    if (!existsSync(file)) return false;
    const r = git(gitDir, ["config", "--file", file, "--list"]);
    return !r.ok || r.out !== "";
  });
}

export interface HooksInstall {
  hooksDir: string;
  /** The worktrees whose hooks path points here now. */
  installed: string[];
  /** Worktrees left as they were, each with why. */
  skipped: string[];
  /** Puts back the files and every setting it changed. */
  undo: () => void;
}

const MOVE_IT_FIRST = "move it to the main checkout's config.worktree first, as `git help worktree` describes (CONFIGURATION FILE)";

/**
 * Why devhq won't set a hooks path in this worktree, or null when it may.
 *
 * Git reads core.bare and core.worktree in the shared config for the main
 * checkout alone, until worktree settings are on: then every worktree reads
 * them, and each is bare, or works in the main checkout's folder. Git's
 * documented way through is to move them into the main checkout's
 * config.worktree first. devhq doesn't: they are his repo's settings, which
 * tools that know nothing of config.worktree (libgit2's) still read from the
 * shared file. It leaves such a worktree, saying why, and once he has moved
 * them himself, the hooks go in.
 */
function refusalFor(worktree: string, hooksDir: string): string | null {
  if (!existsSync(worktree)) return "it isn't there";
  // His main checkout's settings would be the repo's own.
  const gitDir = git(worktree, ["rev-parse", "--absolute-git-dir"]).out;
  const common = git(worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).out;
  if (gitDir === "" || gitDir === common) return "it is the repo's main checkout, not a worktree of its own";
  try {
    if (setting(worktree, SHARED, "core.bare", { bool: true, includes: true }) === "true") {
      return `its repo's shared config says core.bare is true, which every worktree reads once worktree settings are on (devhq's hooks need them), and each is then bare: ${MOVE_IT_FIRST}`;
    }
    const mainAt = setting(worktree, SHARED, "core.worktree", { includes: true });
    if (mainAt !== null) {
      return `its repo's shared config sets core.worktree (${mainAt}), which every worktree reads once worktree settings are on (devhq's hooks need them), and each then works in that folder: ${MOVE_IT_FIRST}`;
    }
    const own = setting(worktree, ownConfigOf(worktree), "core.hooksPath", { includes: true });
    if (own !== null && own !== hooksDir) return `it has a hooks path of its own (${own})`;
  } catch (err) {
    return `git can't read its settings: ${err instanceof Error ? err.message : String(err)}`;
  }
  return null;
}

/**
 * Write the workspace's hooks and point each of its worktrees at them. A
 * worktree whose repo or settings make that unsafe is left, and said so.
 * The caller holds the workspace's lock.
 */
export function installGitHooks(ws: Workspace): HooksInstall {
  const hooksDir = hooksDirOf(ws);
  const undos: (() => void)[] = [];
  const out: HooksInstall = { hooksDir, installed: [], skipped: [], undo: () => undos.forEach((u) => u()) };
  try {
    const files = hookFiles();
    if (!existsSync(hooksDir)) {
      mkdirSync(hooksDir, { recursive: true });
      undos.unshift(() => rmSync(hooksDir, { recursive: true, force: true }));
    }
    for (const [name, text] of Object.entries(files)) {
      const path = join(hooksDir, name);
      const before = existsSync(path) ? readFileSync(path, "utf8") : null;
      if (before === text) continue;
      writeFileSync(path, text);
      chmodSync(path, name === CHAIN_LIB ? 0o644 : 0o755);
      undos.unshift(() => (before === null ? rmSync(path, { force: true }) : writeFileSync(path, before)));
    }
    for (const repo of workspaceRepos(ws)) {
      const wt = repo.worktree_dir;
      const why = refusalFor(wt, hooksDir);
      if (why) {
        out.skipped.push(`${wt}: ${why}`);
        continue;
      }
      const gitDir = gitOrThrow(wt, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      withRepoLock(gitDir, () => {
        // As git reads it: from the shared file alone (no includes), and in any spelling of true.
        if (setting(wt, SHARED, "extensions.worktreeConfig", { bool: true }) !== "true") {
          gitOrThrow(wt, ["config", "--local", "extensions.worktreeConfig", "true"]);
          // Off again only if no worktree's own settings rely on it by then: another workspace's hooks may since.
          // Left on when that can't be told, which changes nothing his checkouts read (refusalFor).
          undos.unshift(() => {
            try {
              withRepoLock(gitDir, () => {
                if (!worktreeSettingsIn(gitDir)) git(wt, ["config", "--local", "--unset", "extensions.worktreeConfig"]);
              });
            } catch (err) {
              logWarn("core", "githooks_worktree_config_left_on", { gitDir, ...toErrorPayload(err) });
            }
          });
        }
        const own = ownConfigOf(wt);
        if (setting(wt, own, "core.hooksPath") !== hooksDir) {
          gitOrThrow(wt, ["config", ...own, "core.hooksPath", hooksDir]);
          undos.unshift(() => void git(wt, ["config", ...own, "--unset", "core.hooksPath"]));
        }
      });
      out.installed.push(wt);
    }
  } catch (err) {
    out.undo();
    throw err;
  }
  return out;
}

/**
 * The all-or-nothing step that installs the hooks of the workspace at
 * `dir` as the ledger has it by then, and whose undo takes them out: for
 * create, convert and add-repo, which hold its lock.
 */
export function gitHooksStep(dir: string): Step {
  let undo = () => {};
  return {
    name: "install devhq's git hooks",
    run: () => {
      const ws = getWorkspaceByDir(dir);
      if (!ws || ws.machine !== null) return;
      const install = installGitHooks(ws);
      undo = install.undo;
      for (const skipped of install.skipped) logWarn("core", "githooks_skipped", { dir, skipped });
    },
    undo: () => undo(),
  };
}
