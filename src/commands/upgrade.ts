import { spawnSync } from "child_process";
import { existsSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { pendingMigrationsForDir } from "../core/db";
import { ancestors } from "../core/paths";
import { DEVHQ_UNIT_NAME, hasExternalUnitOverrides, loadedUnitOwnsBin, parseSystemdShow, refreshLoadedUnit } from "./watch-unit";
import {
  bold,
  cyan,
  dim,
  info,
  log,
  step,
  success,
  warn,
  whatsNext,
  DevhqError,
} from "../ui";
import { parseArgs } from "../core/args";

const USAGE = `Usage: devhq upgrade

  Pull the latest devhq from origin and reinstall dependencies. Refuses to
  upgrade if your local devhq checkout has diverged from origin (i.e. you
  have local commits or uncommitted changes).

  Use --force to bypass the dirty check (you'll need to resolve any
  conflicts yourself with git).`;

/** Walk up from this module's directory until we hit a dir that looks like
 *  the devhq source repo (has package.json + bin/devhq). Exported for tests. */
export function findDevhqRoot(startDir = import.meta.dir): string {
  for (const dir of ancestors(startDir).slice(0, 8)) {
    if (existsSync(join(dir, "package.json")) && existsSync(join(dir, "bin", "devhq"))) {
      return dir;
    }
  }
  throw new DevhqError(
    "Could not locate the devhq source repository from this binary.",
    "INSTALL_NOT_FOUND",
    {
      why:
        "devhq upgrade pulls from the same git repo this binary lives in. " +
        "If the source isn't reachable upward from the binary, there's nothing to pull.",
      hint:
        "Re-install from your checkout (`git pull && ./install.sh`), or clone https://github.com/AntSan813/devhq and run `./install.sh`.",
    },
  );
}

function git(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return {
    ok: r.status === 0,
    stdout: (r.stdout ?? "").trim(),
    stderr: (r.stderr ?? "").trim(),
  };
}

export interface UpgradeOptions {
  /** Skip the dirty-tree check; pass --force on the CLI. */
  force?: boolean;
  /** Skip `bun install` and extension rebuild after the pull (used by tests where deps don't matter). */
  skipDeps?: boolean;
  /** Skip refreshing/restarting the systemd user service (used by tests). */
  skipService?: boolean;
  /** Injectable command runner for systemctl calls in tests. */
  runSystemctl?: (args: string[]) => { ok: boolean; stdout?: string; stderr: string };
  /** Suppress informational output (used by tests). */
  silent?: boolean;
}

export interface UpgradeResult {
  before: string;
  after: string;
  branch: string;
  /** True if HEAD didn't move — already up to date. */
  noop: boolean;
  /** True if the active systemd user unit for this install was restarted. */
  serviceRestarted?: boolean;
  /** Non-empty when new migrations stopped upgrade from restarting devhq.service (#28). */
  pendingMigrations?: string[];
}

/**
 * Run the upgrade against an explicit root. Pure of import.meta.dir so tests
 * can drive it against a fixture.
 */
export async function upgradeAt(root: string, opts: UpgradeOptions = {}): Promise<UpgradeResult> {
  const say = opts.silent ? () => {} : log;
  const sayStep = opts.silent
    ? (_: string) => ({ done: () => {}, fail: () => {} })
    : step;

  // ── Pre-flight ────────────────────────────────────────────────────────────
  const dirty = git(["status", "--porcelain"], root);
  if (!dirty.ok) {
    throw new DevhqError(`git status failed: ${dirty.stderr}`, "GIT");
  }
  if (dirty.stdout && !opts.force) {
    throw new DevhqError(
      `Uncommitted changes in ${root}.`,
      "DIRTY",
      {
        why:
          "devhq upgrade refuses to overwrite local edits. A pull on top of " +
          "uncommitted work could merge or stash unpredictably.",
        hint: `cd ${root} && git status, then commit/stash, or re-run with --force to bypass.`,
      },
    );
  }

  const before = git(["rev-parse", "HEAD"], root).stdout;
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], root).stdout;
  if (branch !== "main" && !opts.silent) {
    warn(`On branch ${cyan(branch)} (not main). Upgrading anyway, but this is unusual.`);
  }

  // ── Fetch ────────────────────────────────────────────────────────────────
  const fetchStep = sayStep("Fetching origin");
  const fetched = git(["fetch", "origin", branch], root);
  if (!fetched.ok) {
    fetchStep.fail();
    throw new DevhqError(`git fetch failed: ${fetched.stderr}`, "GIT");
  }
  fetchStep.done();

  // ── Pull (ff-only unless --force) ────────────────────────────────────────
  const pullArgs = opts.force
    ? ["pull", "origin", branch]
    : ["pull", "--ff-only", "origin", branch];
  const pullStep = sayStep(`Pulling ${branch}`);
  const pulled = git(pullArgs, root);
  if (!pulled.ok) {
    pullStep.fail();
    throw new DevhqError(
      `git pull failed: ${(pulled.stderr || pulled.stdout).slice(0, 100)}.`,
      "GIT",
      { hint: `Resolve manually: cd ${root} && git status; then re-run 'devhq upgrade'.` },
    );
  }
  pullStep.done();

  const after = git(["rev-parse", "HEAD"], root).stdout;
  const noop = before === after;

  if (noop) {
    if (!opts.silent) {
      say();
      info("Already up to date.");
    }
    return { before, after, branch, noop };
  }

  // ── bun install + Chrome extension build (deps/UI may have changed) ───────
  if (!opts.skipDeps) {
    const depsStep = sayStep("Installing dependencies");
    const installed = spawnSync("bun", ["install", "--silent"], { cwd: root, encoding: "utf8" });
    if (installed.status !== 0) {
      depsStep.fail();
      throw new DevhqError(
        `bun install failed: ${installed.stderr?.trim() || "unknown error"}`,
        "BUN_INSTALL",
      );
    }
    depsStep.done();

    if (existsSync(join(root, "extension", "build.ts"))) {
      const extStep = sayStep("Building Chrome extension");
      const built = spawnSync("bun", ["extension/build.ts"], { cwd: root, encoding: "utf8" });
      if (built.status !== 0) {
        extStep.fail();
        warn(`Chrome extension build failed (non-fatal): ${built.stderr?.trim() || "unknown error"}`);
      } else {
        extStep.done();
      }
    }
  }

  // ── Restart systemd user service ONLY if systemd's loaded unit owns this install,
  //    has no drop-in / EnvironmentFile overrides, and its DB has no pending migrations (#28) ──
  let serviceRestarted = false;
  let pendingMigrations: string[] = [];
  if (!opts.skipService) {
    const binPath = join(root, "bin", "devhq");
    const showProps = "FragmentPath,DropInPaths,ExecStart,ActiveState,Environment,EnvironmentFiles";
    const runCtl =
      opts.runSystemctl ??
      ((ctlArgs: string[]) => {
        const r = spawnSync("systemctl", ["--user", ...ctlArgs], { encoding: "utf8" });
        return { ok: r.status === 0, stdout: r.stdout ?? "", stderr: (r.stderr ?? "").trim() };
      });
    const shown = runCtl(["show", "-p", showProps, DEVHQ_UNIT_NAME]);
    if (shown.ok) {
      const loaded = parseSystemdShow(shown.stdout ?? "");
      if (loadedUnitOwnsBin(loaded, binPath)) {
        if (hasExternalUnitOverrides(loaded)) {
          if (!opts.silent) {
            warn(`Not restarting ${DEVHQ_UNIT_NAME}: detected systemd drop-in or EnvironmentFile overrides.`);
            warn("Verify pending migrations with `devhq doctor`, then run `systemctl --user restart devhq.service` manually.");
          }
        } else {
          const unitHome = loaded.devhqHome ?? homedir();
          const unitDb = join(unitHome, ".devhq", "devhq.db");
          const migrationsDir = join(root, "src", "db", "migrations");
          let checkFailed: string | null = null;
          try {
            pendingMigrations = pendingMigrationsForDir(unitDb, migrationsDir);
          } catch (err) {
            checkFailed = err instanceof Error ? err.message : String(err);
          }

          if (pendingMigrations.length > 0) {
            if (!opts.silent) {
              warn(
                `Not restarting ${DEVHQ_UNIT_NAME}: ${pendingMigrations.length} pending database migration${pendingMigrations.length === 1 ? "" : "s"} (${pendingMigrations.join(", ")}).`,
              );
              warn(
                "Run `devhq db backup`, `devhq db rehearse`, `devhq db migrate`, then `systemctl --user restart devhq.service`.",
              );
            }
          } else if (checkFailed !== null) {
            if (!opts.silent) {
              warn(`Not restarting ${DEVHQ_UNIT_NAME}: could not verify database schema (${checkFailed}).`);
              warn("Check `devhq doctor`, then run `systemctl --user restart devhq.service` manually.");
            }
          } else {
            refreshLoadedUnit(loaded, binPath);
            if (loaded.activeState === "active") {
              const svcStep = sayStep(`Restarting ${DEVHQ_UNIT_NAME}`);
              runCtl(["daemon-reload"]);
              // Re-verify systemd's reloaded view before restarting so an unreloaded drop-in can never hijack restart.
              const reloaded = runCtl(["show", "-p", showProps, DEVHQ_UNIT_NAME]);
              const afterReload = reloaded.ok ? parseSystemdShow(reloaded.stdout ?? "") : null;
              if (!afterReload || !loadedUnitOwnsBin(afterReload, binPath) || hasExternalUnitOverrides(afterReload)) {
                svcStep.fail();
                if (!opts.silent) warn(`Aborted restarting ${DEVHQ_UNIT_NAME}: unit changed after daemon-reload.`);
              } else {
                const restarted = runCtl(["restart", DEVHQ_UNIT_NAME]);
                if (restarted.ok) {
                  svcStep.done();
                  serviceRestarted = true;
                } else {
                  svcStep.fail();
                  if (!opts.silent) warn(`Couldn't restart ${DEVHQ_UNIT_NAME}: ${restarted.stderr || "unknown error"}`);
                }
              }
            }
          }
        }
      }
    }
  }

  if (!opts.silent) {
    say();
    const commitCount = git(["rev-list", "--count", `${before}..${after}`], root).stdout || "?";
    success(
      `Upgraded ${dim(`${before.slice(0, 8)} → ${after.slice(0, 8)}`)} (${commitCount} commit${commitCount === "1" ? "" : "s"})`,
    );

    whatsNext(
      "New code is live. If the help text or completion script changed, " +
        "reload your shell so the wrapper picks up the new behavior.",
      [
        ["exec $SHELL", "reload current shell"],
        ["devhq help", "see updated command list"],
      ],
    );
    log();
  }

  return {
    before,
    after,
    branch,
    noop,
    serviceRestarted,
    ...(pendingMigrations.length > 0 ? { pendingMigrations } : {}),
  };
}

// ── CLI entry ────────────────────────────────────────────────────────────────

export async function run(args: string[]): Promise<void> {
  const { flags } = parseArgs(args, { force: "boolean", help: { kind: "boolean", alias: "h" } }, USAGE, 0);
  if (flags.help) {
    log(USAGE);
    return;
  }
  const force = flags.force === true;

  const root = findDevhqRoot();
  log(`${bold("devhq upgrade")}  ${dim(root)}`);
  log();

  await upgradeAt(root, { force });
}
