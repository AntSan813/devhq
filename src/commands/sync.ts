import { existsSync } from "fs";
import { loadConfig, findProjectRoot, resetConfigCache } from "../core/config";
import { CHECKOUT_TIMEOUT_MS, fetchOrigin, gitSync, uncommittedCount } from "../core/git";
import { confirm } from "../core/prompt";
import { loadRegistry } from "../core/registry";
import { lookupProject } from "../core/project-picker";
import { parseArgs } from "../core/args";
import { skippedAsMerged, syncOne, type SyncOneResult } from "../core/sync-one";
import { primaryCheckout } from "../core/layout";
import { log, step, success, warn, info, bold, dim, green, red, yellow, header, whatsNext, DevhqError } from "../ui";

export async function run(args: string[]) {
  const projectFlag = parseArgs(args, { project: "string" }, "Usage: devhq workspace sync [--project <name>]").flags.project;

  // Find the project: --project flag wins; otherwise try cwd; otherwise fall
  // back to registry single-project; otherwise error with a list of names.
  let projectRoot: string;
  let projectName: string;

  if (projectFlag) {
    const picked = lookupProject(projectFlag, { requireRepoOnDisk: true });
    projectName = picked.name;
    projectRoot = picked.repo;
  } else {
    try {
      projectRoot = findProjectRoot();
      resetConfigCache();
      const { config } = loadConfig(projectRoot);
      projectName = config.project.name;
    } catch {
      const registry = loadRegistry();
      const projects = Object.entries(registry.projects);
      if (projects.length === 0) {
        throw new DevhqError(
          "No projects registered.",
          "NO_PROJECTS",
          {
            why:
              "devhq workspace sync walks the registered projects to fetch " +
              "and merge base into each. With nothing registered, there's " +
              "nothing to sync.",
            hint: "Run 'devhq init' inside a repo, or 'devhq projects add <url|path>' to register one.",
          },
        );
      }
      if (projects.length > 1) {
        const list = projects.map(([n]) => `    - ${n}`).join("\n");
        throw new DevhqError(
          `Multiple projects registered — devhq workspace sync needs a project context.\n\n  Registered:\n${list}`,
          "AMBIGUOUS_PROJECT",
          {
            why:
              "Cross-project sync would fetch every repo on every run; the " +
              "registry doesn't have enough info to pick which one you want.",
            hint:
              "Pass --project <name>, cd into a project directory, or run " +
              "'devhq workspace cd <branch>' to scope the sync first.",
          },
        );
      }
      [projectName, { repo: projectRoot }] = projects[0];
    }
  }

  resetConfigCache();
  const { config } = loadConfig(projectRoot);
  const baseBranch = config.project.base_branch;

  const registry = loadRegistry();
  const project = registry.projects[projectName];

  header(`Syncing ${bold(projectName)} workspaces with ${bold(baseBranch)}`);

  // Fetch origin in main repo and fast-forward local base branch
  const s1 = step(`Fetching origin in main repo`);
  await fetchOrigin(projectRoot);
  s1.done();

  const updateBase = step(`Updating local ${bold(baseBranch)}`);
  const pullResult = fastForwardBaseBranch(projectRoot, baseBranch);
  if (pullResult.ok) {
    updateBase.done();
  } else {
    updateBase.done(dim("ff-only skipped — not on base branch"));
  }

  // Collect workspaces
  const workspaces = project
    ? Object.values(project.workspaces).sort((a, b) => a.index - b.index)
    : [];

  if (workspaces.length === 0) {
    log();
    info("No workspaces to sync.");
    return;
  }

  log();
  info(`Found ${bold(String(workspaces.length))} workspace(s) to sync`);
  log();

  // Sync each workspace via syncOne
  const results: SyncOneResult[] = [];

  for (const ws of workspaces) {
    const { dir, branch } = ws;

    if (!existsSync(dir)) {
      warn(`${bold(branch)} — directory missing, skipping`);
      results.push({ branch, dir, status: "skipped", reason: "directory missing" });
      continue;
    }

    const merged = await skippedAsMerged({ ...ws, project: projectName });
    if (merged) {
      step(`Syncing ${bold(branch)}`).done(dim(`skipped (${merged.reason})`));
      results.push(merged);
      continue;
    }

    // Interactive stash prompt preserves prior UX for top-level devhq workspace sync
    const checkout = primaryCheckout(ws);
    const dirty = await uncommittedCount(checkout);
    if (dirty > 0) {
      warn(`${bold(branch)} has ${yellow(String(dirty))} uncommitted change(s)`);
      const proceed = await confirm(`  Stash changes and continue?`, true);
      if (!proceed) {
        results.push({ branch, dir, status: "skipped", reason: "uncommitted changes" });
        continue;
      }
    }

    const s = step(`Syncing ${bold(branch)}`);
    const result = await syncOne(checkout, baseBranch);
    results.push(result);

    if (result.status === "synced") {
      s.done();
    } else if (result.status === "up-to-date") {
      s.done(dim("up to date"));
    } else if (result.status === "conflict") {
      s.fail("conflicts");
      info(dim(`  Resolve manually: cd ${checkout} && git merge origin/${baseBranch}`));
    } else if (result.status === "failed") {
      s.fail(result.reason?.slice(0, 100) ?? "failed");
    } else {
      s.fail(result.reason ?? "skipped");
    }
  }

  // Summary
  log();
  const synced = results.filter((r) => r.status === "synced").length;
  const upToDate = results.filter((r) => r.status === "up-to-date").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const conflicts = results.filter((r) => r.status === "conflict").length;
  const failed = results.filter((r) => r.status === "failed").length;

  const parts: string[] = [];
  if (synced > 0) parts.push(green(`${synced} synced`));
  if (upToDate > 0) parts.push(dim(`${upToDate} up to date`));
  if (skipped > 0) parts.push(dim(`${skipped} skipped`));
  if (conflicts > 0) parts.push(yellow(`${conflicts} conflicts`));
  if (failed > 0) parts.push(red(`${failed} failed`));

  if (conflicts === 0 && failed === 0) {
    success(parts.join(dim(" · ")));
  } else {
    warn(parts.join(dim(" · ")));
  }

  if (conflicts > 0) {
    log();
    info("To resolve conflicts manually:");
    for (const r of results.filter((r) => r.status === "conflict")) {
      log(`  ${dim("#")} resolve ${r.branch}`);
      log(`  cd ${r.dir} && git merge origin/${baseBranch}`);
    }
    return;
  }

  whatsNext(
    `Workspaces are up to date with origin/${baseBranch}. Safe to keep developing — Caddy routes still resolve, services keep running.`,
    [
      ["devhq workspace status", "cross-workspace health snapshot"],
      ["devhq workspace list", "full workspace inventory"],
    ],
  );
  log();
}

/**
 * Fast-forward the main checkout to `origin/<baseBranch>` without invoking a shell,
 * so arbitrary branch names (including shell metacharacters) are passed as literal arguments.
 */
export function fastForwardBaseBranch(cwd: string, baseBranch: string): { ok: boolean; output: string } {
  const result = gitSync(cwd, ["merge", "--ff-only", `origin/${baseBranch}`], { timeoutMs: CHECKOUT_TIMEOUT_MS });
  return { ok: result.ok, output: `${result.stdout}${result.stderr}`.trim() };
}
