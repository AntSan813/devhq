import { getTicketBySlugOrThrow } from "../core/tickets";
import { findProject } from "../core/registry";
import type { EventRow } from "../core/ledger/events";
import { defaultGhRunner, FAILED_CHECK, type GhTrouble } from "../core/pr";
import { attachToPr, NO_UPLOAD_TOKEN } from "../core/pr-attach";
import {
  followedWorkspaces,
  getReviews,
  getStoredPRs,
  getUnacknowledgedReviewsForTicket,
  markReviewsAcknowledged,
  prsOfTicket,
  syncStoredPRs,
  syncWorkspacePRs,
} from "../core/pr-sync";
import {
  bold,
  cyan,
  dim,
  green,
  header,
  info,
  log,
  red,
  renderDevhqError,
  success,
  table,
  warn,
  whatsNext,
  yellow,
  DevhqError,
} from "../ui";
import { parseArgs } from "../core/args";
import { describeEvent } from "./watch";

const SUB_USAGE = `Usage: devhq pr <sync|list|reviews|ack|attach> [args]

  sync [--project <name>]        ask GitHub (gh) now for each workspace's pull
                                 requests, reviews and failed checks, and record
                                 what changed; the watcher does this by itself
  list [--project <name>]        list stored PRs and their linked tickets
  reviews <ticket-slug>          show reviews and failed checks on a ticket's PRs
  ack <ticket-slug> [--review <id>]
                                 mark review(s) read, so the Review card leaves;
                                 nothing is sent to the agent. <id> is the
                                 review's id as 'pr reviews' shows it
  attach <pr> --body-file <file> --attach <path>[#alt] ...
                                 upload media to GitHub as you (gh auth token)
                                 and patch it into the pull request's
                                 description: each reference to a file in the
                                 body file becomes its URL (else it is added at
                                 the end), the file rewritten after each upload,
                                 then gh pr edit. Run it inside the repo. Exits
                                 3 when gh has no login to upload as`;

export async function run(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub) throw new DevhqError(SUB_USAGE, "USAGE");
  const rest = args.slice(1);
  switch (sub) {
    case "sync":
      return runSync(rest);
    case "list":
    case "ls":
      return runList(rest);
    case "reviews":
      return runReviews(rest);
    case "ack":
      return runAck(rest);
    case "attach":
      return runAttach(rest);
    default:
      throw new DevhqError(`Unknown subcommand: ${sub}\n${SUB_USAGE}`, "USAGE");
  }
}

function projectFlag(args: string[], usage: string): string | undefined {
  return parseArgs(args, { project: "string" }, usage, 0).flags.project;
}

// ── sync ──────────────────────────────────────────────────────────────────────

/**
 * What the watcher's poller does for every workspace, once and now, as him:
 * the same rows and the same events, each written once whoever saw it first.
 */
async function runSync(args: string[]): Promise<void> {
  const only = projectFlag(args, "Usage: devhq pr sync [--project <name>]");
  if (only !== undefined && !findProject(only)) throw new DevhqError(`No project named ${only}.`, "PROJECT_NOT_FOUND");
  const workspaces = followedWorkspaces().filter((ws) => only === undefined || ws.projects.includes(only));
  let recorded = 0;
  const said = (wrote: readonly EventRow[], trouble: GhTrouble | null, what: string) => {
    for (const e of wrote) log(`  ${describeEvent(e)}`);
    recorded += wrote.length;
    if (trouble?.kind === "failed" || trouble?.kind === "unknown") warn(`${what}: ${trouble.why}`);
    else if (trouble) {
      throw new DevhqError(`Couldn't ask GitHub about pull requests: ${trouble.why}.`, "GH_UNAVAILABLE", {
        why: trouble.kind === "rate-limited" ? "GitHub refused for its rate limit." : undefined,
        hint: trouble.kind === "unauthenticated" ? "Log in first: gh auth login" : trouble.kind === "missing" ? "Install gh, GitHub's command line." : "Try again later.",
      });
    }
  };
  for (const ws of workspaces) {
    const synced = await syncWorkspacePRs(ws, { actor: "you" });
    said(synced.wrote, synced.trouble, ws.branch);
  }
  // Open pull requests whose workspace is gone, followed until they merge or close.
  const stored = await syncStoredPRs({ actor: "you", project: only });
  said(stored.wrote, stored.trouble, "a pull request whose workspace is gone");
  if (workspaces.length === 0 && stored.asked === 0) {
    info(only ? `No workspaces of ${only} to sync.` : "No workspaces to sync.");
    return;
  }
  const n = workspaces.length;
  const gone = stored.asked > 0 ? ` and ${stored.asked} open pull request${stored.asked === 1 ? "" : "s"} whose workspace is gone` : "";
  success(`Synced the pull requests of ${n} workspace${n === 1 ? "" : "s"}${gone}: ${recorded === 0 ? "nothing new" : `${recorded} change${recorded === 1 ? "" : "s"} recorded`}`);
  log();
}

// ── list ──────────────────────────────────────────────────────────────────────

async function runList(args: string[]): Promise<void> {
  const prs = getStoredPRs(projectFlag(args, "Usage: devhq pr list [--project <name>]"));
  if (prs.length === 0) {
    info("No PRs stored. Run 'devhq pr sync' first.");
    return;
  }
  const rows = prs.map((p) => [
    `#${p.number}`,
    stateCell(p.state, p.is_draft),
    p.project,
    p.ticket_id ? `#${p.ticket_id}` : dim("—"),
    p.title.length > 50 ? p.title.slice(0, 49) + "…" : p.title,
  ]);
  table(rows, ["pr", "state", "project", "ticket", "title"]);
  log();
}

// ── reviews ─────────────────────────────────────────────────────────────────

async function runReviews(args: string[]): Promise<void> {
  const usage = "Usage: devhq pr reviews <ticket-slug>";
  const slug = parseArgs(args, {}, usage, 1).positionals[0];
  if (!slug) throw new DevhqError(usage, "USAGE");
  const ticket = getTicketBySlugOrThrow(slug);
  // Every one: its workspace's repos may be several projects'.
  const prs = prsOfTicket(ticket.id);
  if (prs.length === 0) {
    info(`No PR linked to ${ticket.slug}. The watcher finds one once it is opened; 'devhq pr sync' asks now.`);
    return;
  }
  for (const pr of prs) {
    header(`${bold(ticket.slug)} ${dim("·")} ${pr.project} PR #${pr.number} ${dim("—")} ${pr.title}`);
    log();
    const reviews = getReviews(pr.id);
    if (reviews.length === 0) log(dim("  (no reviews yet)"));
    for (const r of reviews) {
      const ack = r.acknowledged_at ? green("✓ acked") : yellow("● new");
      const what = r.state === FAILED_CHECK ? `${red("CHECK FAILED")} ${r.author}` : `${reviewState(r.state)} ${dim("by")} ${r.author}`;
      log(`  ${what} ${dim("·")} ${ack} ${dim(r.gh_node_id ?? "(no id)")}`);
      if (r.body.trim()) log(`    ${dim(r.body.split("\n")[0].slice(0, 80))}`);
    }
    log();
  }
}

// ── ack ───────────────────────────────────────────────────────────────────────

/** Mark reviews read, and nothing else: he takes them to the agent's chat himself (decision #23). */
async function runAck(args: string[]): Promise<void> {
  const usage = "Usage: devhq pr ack <ticket-slug> [--review <id>]   (<id> as 'devhq pr reviews <ticket-slug>' shows it)";
  const { flags, positionals } = parseArgs(args, { review: "string" }, usage, 1);
  const slug = positionals[0];
  if (!slug) throw new DevhqError(usage, "USAGE");
  const ticket = getTicketBySlugOrThrow(slug);
  const reviewId = flags.review;

  const targets = getUnacknowledgedReviewsForTicket(ticket.id, reviewId);

  if (targets.length === 0) {
    info(
      reviewId !== undefined
        ? `No unacknowledged review ${reviewId} on ${ticket.slug}.`
        : `No unacknowledged reviews on ${ticket.slug}.`,
    );
    return;
  }

  const marked = markReviewsAcknowledged(targets.map((r) => r.id), Date.now());
  success(`Marked ${marked} review${marked === 1 ? "" : "s"} on ${bold(ticket.slug)} read. Nothing was sent to the agent.`);
  whatsNext(`To have the agent address ${marked === 1 ? "it" : "them"}, tell it in its own chat.`, [
    [`devhq open ${ticket.slug}`, "where its chat is"],
    [`devhq pr reviews ${ticket.slug}`, "what they say"],
  ]);
  log();
}

// ── attach ──────────────────────────────────────────────────────────────────

/** The exit code that says "skip the media": there is no login to upload as (the pr-media skill reads it). */
const SKIP_THE_MEDIA = 3;

async function runAttach(args: string[]): Promise<void> {
  const usage = "Usage: devhq pr attach <pr> --body-file <file> --attach <path>[#alt text] [--attach ...]";
  const { flags, positionals } = parseArgs(args, { "body-file": "string", attach: "strings" }, usage, 1);
  const pr = positionals[0];
  const attachments = flags.attach ?? [];
  if (!pr || !flags["body-file"] || attachments.length === 0) throw new DevhqError(usage, "USAGE");
  try {
    const { attached } = await attachToPr(
      { pr, bodyFile: flags["body-file"], attachments, cwd: process.cwd() },
      { gh: defaultGhRunner, fetch, attached: (path, url) => log(`  ${dim("·")} ${path} ${dim("→")} ${url}`) },
    );
    success(`Attached ${attached.length} file${attached.length === 1 ? "" : "s"} to pull request ${pr}, and updated its description.`);
  } catch (err) {
    if (err instanceof DevhqError && err.code === NO_UPLOAD_TOKEN) {
      renderDevhqError(err);
      process.exit(SKIP_THE_MEDIA);
    }
    throw err;
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

function stateCell(state: string, draft: boolean): string {
  if (draft) return dim("draft");
  if (state === "OPEN") return green("open");
  if (state === "MERGED") return cyan("merged");
  return dim(state.toLowerCase());
}

function reviewState(state: string): string {
  if (state === "APPROVED") return green("APPROVED");
  if (state === "CHANGES_REQUESTED") return yellow("CHANGES_REQUESTED");
  return dim(state);
}
