import { spawnSync } from "child_process";
import { existsSync } from "fs";
import { findWorkspaceByBranch } from "../core/registry";
import { resolveWorkspaceDir, WORKSPACE_FLAGS } from "../core/resolve";
import { lookupProject } from "../core/project-picker";
import { parseArgs } from "../core/args";
import { readMeta } from "../core/workspace";
import { getWorkspaceByDir } from "../core/workspaces";
import { getTicketById } from "../core/tickets";
import { bold, cyan, dim, info, log, DevhqError } from "../ui";

const USAGE = `Usage: devhq claude [<branch> | -w <branch>] [--project <name>] [--no-prompt | --prompt "..."]

  Spawns Claude Code (interactive) inside the resolved workspace directory.
  When the workspace is linked to a ticket, the initial prompt has Claude
  read it live with 'devhq ticket view <slug>'. --no-prompt skips the
  auto-prompt entirely. --prompt "..." passes a custom first message.

  Branch resolution mirrors other devhq commands: <branch> arg, then -w flag,
  then cwd-walk for .devhq/workspace.json or devhq.yaml. When several
  projects have a workspace on <branch>, --project says which.`;

export async function run(args: string[]): Promise<void> {
  const { flags, positionals } = parseArgs(
    args,
    { ...WORKSPACE_FLAGS, prompt: "string", "no-prompt": "boolean" },
    USAGE,
  );
  const projectName = flags.project;
  if (projectName) lookupProject(projectName); // validate/throw

  const explicitWBranch = flags.w;
  const positionalBranch = positionals[0];

  const noPrompt = flags["no-prompt"] === true;
  const customPrompt = flags.prompt;

  if (noPrompt && customPrompt !== undefined) {
    throw new DevhqError("--no-prompt and --prompt are mutually exclusive", "USAGE");
  }

  // Resolve workspace
  let wsDir: string;
  if (positionalBranch || explicitWBranch) {
    const branch = positionalBranch ?? explicitWBranch!;
    const found = findWorkspaceByBranch(branch, projectName);
    if (!found) {
      throw new DevhqError(
        `No workspace registered for branch "${branch}"${projectName ? ` in project ${projectName}` : ""}.`,
        "WORKSPACE_NOT_FOUND",
        {
          hint:
            "Run 'devhq workspace list' to see registered branches, or 'devhq workspace " +
            `create ${branch}' to create one.`,
        },
      );
    }
    wsDir = found.workspace.dir;
  } else {
    wsDir = resolveWorkspaceDir(flags);
  }

  if (!existsSync(wsDir)) {
    throw new DevhqError(
      `Workspace directory does not exist: ${wsDir}.`,
      "WORKSPACE_DIR_MISSING",
      {
        why:
          "The registry knows about this workspace, but the worktree directory " +
          "is gone (deleted outside devhq).",
        hint:
          "Run 'devhq workspace cleanup <branch>' to deregister it, then 'devhq workspace " +
          "create <branch>' to recreate.",
      },
    );
  }

  const meta = readMeta(wsDir);
  const branchLabel = meta?.branch ?? "(unknown)";

  const prompt = customPrompt ?? (noPrompt ? undefined : claudeKickoff(wsDir));

  // Verify claude is on PATH
  const detect = spawnSync("which", ["claude"], { encoding: "utf8" });
  if (detect.status !== 0 || !detect.stdout.trim()) {
    throw new DevhqError(
      "Claude Code is not installed (or not on PATH).",
      "CLAUDE_NOT_INSTALLED",
      {
        why:
          "devhq claude shells out to the `claude` binary to launch an " +
          "interactive session inside the workspace. Without it, there's " +
          "nothing to spawn.",
        hint:
          "Install: https://docs.claude.com/en/docs/claude-code/setup — " +
          "then re-run 'devhq claude'.",
      },
    );
  }

  log(`${dim("→")} Launching ${bold("claude")} in ${cyan(wsDir)} ${dim("[" + branchLabel + "]")}`);
  if (prompt) {
    log(dim('  initial prompt: ' + truncate(prompt, 80)));
  } else if (!noPrompt) {
    info(dim("(no ticket linked to this workspace — Claude will start with no auto-prompt)"));
  }
  log();

  // Hand off to claude — inherits stdio so the user gets the interactive TUI.
  // We exit with whatever code claude returns.
  const claudeArgs = prompt ? [prompt] : [];
  const result = spawnSync("claude", claudeArgs, {
    stdio: "inherit",
    cwd: wsDir,
  });

  if (result.error) {
    throw new DevhqError(
      `Failed to launch claude: ${result.error.message}.`,
      "CLAUDE_SPAWN_FAILED",
      { hint: "Verify 'claude --version' runs in your shell, then re-run 'devhq claude'." },
    );
  }
  process.exit(result.status ?? 0);
}

/**
 * The first message `devhq claude` sends: read the workspace's linked
 * ticket, live, and start on it. None when no ticket is linked. v1's
 * .devhq/ticket.md snapshot is left in place but never read.
 */
export function claudeKickoff(wsDir: string): string | undefined {
  const ticketId = getWorkspaceByDir(wsDir)?.ticket_id ?? readMeta(wsDir)?.ticket_id;
  const ticket = ticketId != null ? getTicketById(ticketId) : null;
  if (!ticket) return undefined;
  return (
    `Run \`devhq ticket view ${ticket.slug}\` to read the ticket, then start work on it. ` +
    "Ask clarifying questions if anything is unclear before making changes."
  );
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + "…";
}
