import { existsSync } from "fs";
import { listProjects, type RegisteredProject } from "./registry";
import { select } from "./prompt";
import { DevhqError, dim } from "../ui";

// ── Types ────────────────────────────────────────────────────────────────────

export interface ProjectPick {
  name: string;
  repo: string;
}

interface PickerOpts {
  /** What we're trying to do, e.g. "create a ticket" — used in the
   *  "Pick a project to <verb>" prompt and in the no-projects error hint. */
  verb: string;
  /** When true (the default for `workspace create`), filter out registry
   *  entries whose repo dir is missing on disk — you can't create a workspace
   *  against a project that's no longer there. */
  requireRepoOnDisk?: boolean;
  /** Test seam — override TTY detection. Defaults to `process.stdin.isTTY`. */
  isInteractive?: boolean;
}

// ── Picker ───────────────────────────────────────────────────────────────────

/**
 * Resolve a project when the user is outside any project's cwd.
 *
 * Behavior:
 *   - Zero registered projects → DevhqError with `projects add` hint.
 *   - One registered project → return it directly (no prompt; the choice
 *     would be a no-op).
 *   - Multiple + interactive → `select()` prompt, returns picked project.
 *   - Multiple + non-interactive → DevhqError listing names so the user can
 *     re-run with `--project <name>`.
 */
export async function pickProject(opts: PickerOpts): Promise<ProjectPick> {
  const interactive = opts.isInteractive ?? Boolean(process.stdin.isTTY);
  const all = listProjects();
  const candidates = filterCandidates(all, opts.requireRepoOnDisk ?? false);

  if (candidates.length === 0) {
    throw new DevhqError(
      `No projects registered, can't ${opts.verb}.`,
      "NO_PROJECTS",
      {
        hint:
          "Register a project first: 'devhq projects add <url|path>'. " +
          "Then re-run from inside the repo, or pass --project <name>.",
        field: "project",
      },
    );
  }

  if (candidates.length === 1) {
    return candidates[0];
  }

  if (!interactive) {
    const list = candidates.map((p) => `    - ${p.name}`).join("\n");
    throw new DevhqError(
      `Not inside a devhq project. Pass --project <name> to ${opts.verb}.`,
      "NO_PROJECT_CONTEXT",
      {
        hint: `Registered projects:\n${list}`,
        field: "project",
      },
    );
  }

  const idx = await select(
    `Pick a project to ${opts.verb}`,
    candidates.map((p) => ({
      label: p.name,
      hint: dim(p.repo),
    })),
  );
  return candidates[idx];
}

/**
 * Look up a project by name in the registry. Throws DevhqError with the list
 * of valid names if missing, so the user can copy-paste a fix.
 */
export function lookupProject(
  name: string,
  opts: { requireRepoOnDisk?: boolean } = {},
): ProjectPick {
  const all = listProjects();
  const project = all[name];
  if (!project) {
    const known = Object.keys(all).sort();
    const list = known.length > 0
      ? `Registered projects: ${known.join(", ")}`
      : "No projects registered yet — run 'devhq projects add <url|path>'.";
    throw new DevhqError(`Unknown project: ${name}.`, "UNKNOWN_PROJECT", { hint: list, field: "project" });
  }
  if (opts.requireRepoOnDisk && !existsSync(project.repo)) {
    throw new DevhqError(
      `Project ${name} is registered but its repo dir is missing: ${project.repo}`,
      "PROJECT_REPO_MISSING",
      {
        hint:
          "Re-clone the repo to that path, or remove the registry entry with " +
          "'devhq projects rm " + name + "'.",
        field: "project",
      },
    );
  }
  return { name, repo: project.repo };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function filterCandidates(
  all: Record<string, RegisteredProject>,
  requireRepoOnDisk: boolean,
): ProjectPick[] {
  const list = Object.entries(all)
    .map(([name, p]) => ({ name, repo: p.repo }))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (!requireRepoOnDisk) return list;
  return list.filter((p) => existsSync(p.repo));
}
