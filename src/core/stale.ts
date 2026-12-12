import { existsSync } from "fs";
import { readConfig } from "./config";
import {
  commitsAheadBehind,
  isBranchMerged,
  uncommittedCount,
} from "./git";
import { primaryCheckout } from "./layout";
import { loadRegistry, type RegisteredWorkspace } from "./registry";
import { loadUserConfig } from "./user-config";
import { bold, dim, log } from "../ui";

// ── Types ────────────────────────────────────────────────────────────────────

export interface MergedWorkspace {
  project: string;
  branch: string;
  dir: string;
}

export interface StaleSummary {
  count: number;
  /** Up to 3 entries — used for the nudge text. */
  sample: MergedWorkspace[];
}

// ── The nudge's count ─────────────────────────────────────────────────────────

/**
 * Walk every registered workspace and report which ones have their branch
 * fully merged into the project's base branch — i.e. the workspace is safe
 * to clean up.
 *
 * Cheap on purpose: no `git fetch` (uses local refs), exists checks short-
 * circuit missing dirs. Designed to run on common entry-points (`devhq`
 * help, `svc ps`) without adding visible latency.
 *
 * Quietly skips:
 *   - Workspaces whose dir is gone (status.ts already classifies these as
 *     `missing`; double-counting them as stale would be noisy).
 *   - Workspaces whose project config is unreadable.
 *   - Workspaces with zero new commits but uncommitted work — same guard
 *     as `workspace cleanup --stale` to avoid flagging in-flight scoping drafts.
 */
async function listMergedWorkspaces(): Promise<MergedWorkspace[]> {
  const registry = loadRegistry();
  const projects = Object.entries(registry.projects);
  const merged: MergedWorkspace[] = [];

  for (const [projectName, project] of projects) {
    if (!existsSync(project.repo)) continue;

    let baseBranch: string;
    try {
      const { config } = readConfig(project.repo);
      baseBranch = config.project.base_branch;
    } catch {
      continue;
    }

    const entries = Object.values(project.workspaces).sort(
      (a, b) => a.index - b.index,
    );

    for (const ws of entries) {
      if (await workspaceIsStale(ws, baseBranch)) {
        merged.push({ project: projectName, branch: ws.branch, dir: ws.dir });
      }
    }
  }

  return merged;
}

export async function getMergedWorkspaceCount(): Promise<StaleSummary> {
  const merged = await listMergedWorkspaces();
  return { count: merged.length, sample: merged.slice(0, 3) };
}

/**
 * Should we actually print the nudge?
 *
 * - DEVHQ_QUIET_NUDGES=1 hard-mutes (per-shell override).
 * - ~/.devhq/config.yaml `quiet_nudges: true` mutes for this user.
 * - Default to TTY-only — piping `devhq workspace list` into another command
 *   shouldn't get a stray nudge in stdout.
 *
 * Caller does the count check; this just gates whether nudges *can* show.
 */
export function nudgesEnabled(): boolean {
  if (process.env.DEVHQ_QUIET_NUDGES === "1") return false;
  try {
    if (loadUserConfig().quiet_nudges) return false;
  } catch {
    // user-config load shouldn't crash the CLI; fall through to the default.
  }
  if (!process.stdout.isTTY) return false;
  return true;
}

/**
 * Print the merged-workspaces nudge if there's anything to nudge about.
 * No-op if disabled or count is 0. Designed to be called from the bottom
 * of common entry points — adds a single soft line and a hint command.
 */
export async function printMergedNudge(): Promise<void> {
  if (!nudgesEnabled()) return;
  const summary = await getMergedWorkspaceCount();
  if (summary.count === 0) return;

  const sample = summary.sample.map((m) => m.branch).join(", ");
  const more = summary.count > summary.sample.length
    ? dim(` (+${summary.count - summary.sample.length} more)`)
    : "";
  const noun = summary.count === 1 ? "workspace" : "workspaces";

  log();
  log(
    `${dim("›")} ${bold(String(summary.count))} merged ${noun} ready to clean: ` +
      dim(sample) +
      more,
  );
  log(`  ${dim("clean up:")} ${bold("devhq workspace cleanup --stale")}`);
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Is this workspace's branch fully merged into base (and therefore safe to
 * clean up / not counted as WIP)? False also for missing dirs and
 * "scoping drafts" (uncommitted work on a branch with zero commits).
 *
 * Exported so the WIP-cap check in `workspace create` can exclude
 * merged-but-not-cleaned workspaces from the active count — otherwise a
 * shipped branch keeps blocking new work until the user manually cleans it.
 */
export async function workspaceIsStale(
  ws: RegisteredWorkspace,
  baseBranch: string,
): Promise<boolean> {
  if (!existsSync(ws.dir)) return false;
  const checkout = primaryCheckout(ws);

  let merged = false;
  try {
    merged = await isBranchMerged(checkout, baseBranch);
  } catch {
    return false;
  }
  if (!merged) return false;

  // Match the `workspace cleanup --stale` guard: a fresh workspace with zero branch
  // commits AND uncommitted work isn't really "merged" — it's "started but
  // not committed yet". Flagging it would push the user to clean up real work.
  let ab: { ahead: number; behind: number } | null = null;
  let uncommitted = 0;
  try {
    ab = await commitsAheadBehind(checkout, baseBranch);
    uncommitted = await uncommittedCount(checkout);
  } catch {
    // best effort — fall through to "merged"
    return true;
  }

  const branchIsEmpty = ab !== null && ab.ahead === 0 && ab.behind === 0;
  if (branchIsEmpty && uncommitted > 0) return false;

  return true;
}
