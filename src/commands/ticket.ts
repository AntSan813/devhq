import { mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { basename, join } from "path";
import { cliContext, runVerb } from "../cli/verbs";
import { statusPill } from "../cli/ticket-text";
import { projectNameAt } from "../core/config";
import { regenerateAndReload } from "../core/caddy";
import { confirm } from "../core/prompt";
import { parseArgs } from "../core/args";
import { filingRun, isFiledByAgent } from "../core/filed-by";
import { refreshPrimers } from "../core/primer";
import { LAUNCH_ID_VAR } from "../core/agents/harness/shared";
import { addTicketImage, MAX_TICKET_IMAGE_BYTES, refuseUnkeepable, removeTicketImage, ticketImagesFor, type TicketImage } from "../core/ticket-images";
import { agentHere } from "../core/ticket-filing";
import type { Workspace } from "../core/workspaces";
import { viewTicket, type DependencyRef } from "../core/ticket-read";
import { renderTicketMarkdown } from "../core/ticket-markdown";
import {
  deleteTicket,
  getTicketBySlugOrThrow,
  listTickets,
  TICKET_STATUSES,
  type TicketStatus,
} from "../core/tickets";
import { getDependencies, getDependents } from "../core/dependencies";
import { verbNamed } from "../core/verbs";
import {
  bold,
  cyan,
  dim,
  header,
  info,
  log,
  success,
  table,
  timeSince,
  warn,
  whatsNext,
  yellow,
  DevhqError,
} from "../ui";

// ── Dispatcher ──────────────────────────────────────────────────────────────

const SUB_USAGE = `Usage: devhq ticket <new|list|view|edit|status|dep|rank|archive|rm|export|image|file|note> [args]

  new "<title>" [--description "..." | --description-file <path|->] [--project <name>] [--status <s>]
  list [--status <s>] [--project <name>] [--all]
  view <slug> [--json]              the whole ticket, live: fields, dependencies, blockers
  edit <slug>                       (opens $EDITOR on a markdown buffer)
  edit <slug> --field <f> --value "<text>" [--was "<what you saw>"]   one field
  status <slug> <new-status> [--was <status>]
  ready [--project <name>] [--json]  the tickets ready to start (devhq start --next takes the first)
  dep add <slug> --on <slug>        declare a dependency
  dep rm <slug> --on <slug>         remove a dependency
  dep list <slug>                   show what a ticket depends on / blocks
  rank <slug> --before|--after <slug>   put it next to another, in the order you drag them
  archive <slug> [--reason "<why>"]  put it away (devhq undo <event> brings it back)
  rm <slug> [-y]                    (hard delete; archive is the soft-delete)
  export <dir> [--project <name>] [--all]   write one .md per ticket
  image add <slug> <file>           keep an image with the ticket, for its agent to read from disk
  image rm <slug> <name>            take one off
  image list <slug> [--json]        its images, each as the file its agent opens

new, edit, status, dep add|rm, rank and archive take --json, and each change
can be taken back with devhq undo <event>.

For an agent, in its workspace (each takes --json):
  file "<title>" --reason "<why>" [--description "..."]   file what isn't its ticket into the inbox
  note "<text>"                     add a note to its ticket's technical details`;

/** A subcommand the verb table has, reached by one of v1's other words for it (`deps`, `dep remove`). */
const viaVerb = (name: string, rest: string[]) => runVerb(verbNamed(name), rest, cliContext());

export async function run(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub) throw new DevhqError(SUB_USAGE, "USAGE");
  const rest = args.slice(1);
  // new, edit, status, rank, archive and dep add|rm are verbs (src/core/verbs.ts): src/index.ts runs them before this.
  switch (sub) {
    case "list":
    case "ls":
      return runList(rest);
    case "view":
    case "show":
      return runView(rest);
    case "dep":
    case "deps":
      return runDep(rest);
    case "rm":
    case "delete":
      return runRm(rest);
    case "export":
      return runExport(rest);
    case "image":
    case "images":
      return runImage(rest);
    default:
      throw new DevhqError(`Unknown subcommand: ${sub}\n${SUB_USAGE}`, "USAGE");
  }
}

// ── list ────────────────────────────────────────────────────────────────────

async function runList(args: string[]): Promise<void> {
  const { flags } = parseArgs(
    args,
    { status: "string", project: "string", all: "boolean" },
    "Usage: devhq ticket list [--status <s>] [--project <name>] [--all]",
  );
  const { all, status, project: projectFlag } = flags;

  if (status && !TICKET_STATUSES.includes(status as TicketStatus)) {
    throw new DevhqError(
      `Invalid status: ${status}. Valid: ${TICKET_STATUSES.join(", ")}`,
      "INVALID_STATUS",
    );
  }

  let project: string | undefined;
  if (projectFlag) {
    project = projectFlag;
  } else if (!all) {
    project = projectNameAt(process.cwd()) ?? undefined;
    if (!project) {
      info("No project context. Listing all tickets across projects.");
      log(dim("  (use --project <name> or cd into a project to filter)"));
      log();
    }
  }

  const tickets = listTickets({
    project,
    status: status as TicketStatus | undefined,
  });

  if (tickets.length === 0) {
    info("No tickets.");
    if (project) log(dim(`  (filtered to project "${project}", status "${status ?? "any"}")`));
    log();
    log(`  ${dim("# create your first ticket")}`);
    log(`  devhq ticket new "<title>"`);
    return;
  }

  const scope = project ? `${project}` : "all projects";
  const filter = status ? `, status=${status}` : "";
  header(`${bold("tickets")} ${dim(`— ${scope}${filter}`)}`);

  const rows = tickets.map((t) => [
    bold(t.slug),
    statusPill(t.status),
    project ? "" : dim(t.project),
    t.title.length > 60 ? t.title.slice(0, 57) + "..." : t.title,
    dim(timeSince(new Date(t.updated_at).getTime())),
  ]);
  const headers = project
    ? ["slug", "status", "", "title", "updated"]
    : ["slug", "status", "project", "title", "updated"];
  table(rows, headers);
  log();
}

// ── view ────────────────────────────────────────────────────────────────────

async function runView(args: string[]): Promise<void> {
  const usage = "Usage: devhq ticket view <slug> [--json]";
  const { flags, positionals } = parseArgs(args, { json: "boolean" }, usage);
  const slug = positionals[0];
  if (!slug) throw new DevhqError(usage, "USAGE");
  // What ticket_view gives an agent, so a harness without devhq's tools reads the same here.
  const view = viewTicket(slug, workspaceAsking());
  const t = view;

  if (flags.json) {
    console.log(JSON.stringify(view));
    return;
  }

  header(`${bold(t.slug)} ${dim("—")} ${t.title}`);
  log(`  ${dim("project:")} ${t.project}`);
  log(`  ${dim("status: ")} ${statusPill(t.status)}`);
  if (t.is_epic) log(`  ${dim("type:   ")} ${cyan("epic")}`);
  if (t.assignee) log(`  ${dim("owner:  ")} ${t.assignee}`);
  if (t.external_ref) log(`  ${dim("ext:    ")} ${cyan(t.external_ref)}`);
  if (t.blocked_reason) log(`  ${dim("blocked:")} ${yellow(t.blocked_reason)}`);
  if (view.blocked_by.length > 0) {
    log(`  ${dim("waits on:")} ${yellow(view.blocked_by.join(", "))}`);
  }
  if (t.archived_reason)
    log(`  ${dim("archived:")} ${dim(t.archived_reason)}`);
  if (isFiledByAgent(t.filed_by)) {
    const run = filingRun(t.filed_by);
    log(`  ${dim("filed:  ")} by an agent${run === null ? "" : ` (run ${run})`}${t.filed_reason ? `: ${t.filed_reason}` : ""}`);
  }
  if (view.pr) log(`  ${dim("PR:     ")} ${cyan(`#${view.pr.number}`)} ${view.pr.state.toLowerCase()}${view.pr.draft ? " draft" : ""} ${dim(view.pr.url)}`);
  log(`  ${dim("created:")} ${new Date(t.created_at).toISOString()}`);
  log(`  ${dim("updated:")} ${new Date(t.updated_at).toISOString()}`);
  log();

  const sections: Array<[string, string]> = [
    ["Overview", t.description],
    ["Story", t.story],
    ["Requirements", t.requirements],
    ["Technical Details", t.technical_details],
  ];
  const anyContent = sections.some(([, v]) => v.trim());
  if (anyContent) {
    for (const [label, value] of sections) {
      if (!value.trim()) continue;
      log(bold(label));
      log(value.trim());
      log();
    }
  } else {
    log(dim("(no detail yet — devhq ticket edit " + t.slug + ")"));
    log();
  }

  const printRefs = (label: string, list: DependencyRef[], note: (d: DependencyRef) => string = () => "") => {
    log(bold(label));
    if (list.length === 0) log(dim("  (none)"));
    for (const d of list) log(`  ${cyan(d.slug)} ${dim("·")} ${d.title} ${dim(`[${d.status}]`)}${note(d)}`);
    log();
  };
  printRefs("Depends on", view.depends_on, (d) =>
    view.blocked_by.includes(d.slug) ? " " + yellow("(open)") : "",
  );
  printRefs("Blocks", view.blocks);
  if (view.reviews.length > 0) {
    log(bold("Reviews waiting on the pull request"));
    for (const r of view.reviews) {
      log(`  ${r.author} ${dim(`${r.state.toLowerCase().replace("_", " ")}, ${new Date(r.submitted_at).toISOString()}`)}`);
      if (r.body.trim()) log(r.body.trim().replace(/^/gm, "    "));
    }
    log();
  }
  if (view.images.length > 0) {
    log(bold("Images"));
    for (const i of view.images) log(`  ${i.path}`);
    log();
  }
}

// ── image ───────────────────────────────────────────────────────────────────

const IMAGE_USAGE = `Usage: devhq ticket image <add|rm|list> <slug> [<file>|<name>] [--json]

  add <slug> <file>      keep the image with the ticket (PNG, JPEG, GIF or WebP, up
                         to 10 MB; never SVG), and copy it into its workspace,
                         where its agent reads it from disk
  rm <slug> <name>       take it off the ticket, and out of its workspace
  list <slug> [--json]   its images, each the file its agent opens`;

/**
 * The workspace of the agent running this, as ticket_view finds it (its
 * launch id, else the folder it runs in), whose copies of a ticket's images
 * it reads; undefined outside every workspace, for him at a terminal.
 */
function workspaceAsking(): Workspace | undefined {
  return agentHere({ launchId: process.env[LAUNCH_ID_VAR] || null, folder: process.cwd() }).workspace ?? undefined;
}

/** A ticket's images, kept as files and copied into its workspace (ruling 8). devhq sends them nowhere (#23). */
async function runImage(args: string[]): Promise<void> {
  const [verb, ...rest] = args;
  const { flags, positionals } = parseArgs(rest, { json: "boolean" }, IMAGE_USAGE, 2);
  const [slug, file] = positionals;
  if (!slug || !["add", "rm", "list"].includes(verb) || (verb === "list") !== (file === undefined)) throw new DevhqError(IMAGE_USAGE, "USAGE");
  const ticket = getTicketBySlugOrThrow(slug);
  const shown = (i: TicketImage) => ({ name: i.name, path: i.path, bytes: i.bytes, type: i.type });

  if (verb === "list") {
    const images = ticketImagesFor(ticket.id, workspaceAsking());
    if (flags.json) console.log(JSON.stringify({ ok: true, ticket: ticket.slug, images: images.map(shown) }));
    else if (images.length === 0) info(`${ticket.slug} has no images.`);
    else for (const i of images) log(`  ${i.path}  ${dim(`${Math.ceil(i.bytes / 1024)} KB`)}`);
    return;
  }

  if (verb === "add") {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new DevhqError(`No such file: ${file}`, "IMAGE_REFUSED");
    // One too big is refused by its size, before it is read.
    const bytes = stat.size > MAX_TICKET_IMAGE_BYTES ? new Uint8Array() : readFileSync(file);
    refuseUnkeepable(basename(file), bytes, stat.size);
    const { image, copiedTo } = addTicketImage(ticket, { name: basename(file), bytes });
    refreshPrimers([ticket.id]);
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, ticket: ticket.slug, image: shown(image), copied_to: copiedTo }));
      return;
    }
    success(`Added ${image.name} to ${bold(ticket.slug)} (${ticketImagesFor(ticket.id).length} in all).`);
    log(copiedTo.length > 0 ? `  Copied into ${copiedTo.join(", ")}.` : dim("  It goes into the ticket's workspace once it has one."));
    return;
  }

  const { removed, removedFrom } = removeTicketImage(ticket, file);
  refreshPrimers([ticket.id]);
  if (flags.json) {
    console.log(JSON.stringify({ ok: true, ticket: ticket.slug, removed: shown(removed), removed_from: removedFrom }));
    return;
  }
  success(`Took ${removed.name} off ${bold(ticket.slug)}${removedFrom.length > 0 ? `, and out of ${removedFrom.join(", ")}` : ""}.`);
}

// ── rm ──────────────────────────────────────────────────────────────────────

async function runRm(args: string[]): Promise<void> {
  const usage = "Usage: devhq ticket rm <slug> [-y]";
  const { flags, positionals } = parseArgs(args, { yes: { kind: "boolean", alias: "y" } }, usage);
  const slug = positionals[0];
  const yes = flags.yes === true;
  if (!slug) throw new DevhqError(usage, "USAGE");

  const t = getTicketBySlugOrThrow(slug);
  warn(
    `Hard delete is irreversible. For soft-archive use 'devhq ticket status ${slug} archived'.`,
  );
  log(`  ${bold(t.slug)} ${dim("—")} ${t.title}`);

  if (!yes) {
    const ok = await confirm("Really delete this ticket?", false);
    if (!ok) {
      info("Cancelled.");
      return;
    }
  }

  deleteTicket(slug);
  // Its workspaces hold no ticket now, so its previews go.
  regenerateAndReload();
  success(`Deleted ${slug}`);
  whatsNext(
    `${slug} is gone for good. Hard-delete is irreversible — for soft-archive use 'devhq ticket status <slug> archived' next time.`,
    [
      ["devhq ticket list", "see remaining tickets"],
      [`devhq ticket new "<title>"`, "scope another"],
    ],
  );
  log();
}

// ── export ──────────────────────────────────────────────────────────────────

async function runExport(args: string[]): Promise<void> {
  const usage = "Usage: devhq ticket export <dir> [--project <name>] [--all]";
  const { flags, positionals } = parseArgs(args, { project: "string", all: "boolean" }, usage);
  const dir = positionals[0];
  if (!dir) throw new DevhqError(usage, "USAGE");
  const { all, project: projectFlag } = flags;

  let project: string | undefined;
  if (projectFlag) {
    project = projectFlag;
  } else if (!all) {
    project = projectNameAt(process.cwd()) ?? undefined;
    if (!project) {
      info("No project context. Exporting all tickets across projects.");
    }
  }

  mkdirSync(dir, { recursive: true });
  const tickets = listTickets({ project });

  if (tickets.length === 0) {
    info("No tickets to export.");
    return;
  }

  for (const t of tickets) {
    const path = join(dir, `${t.slug}.md`);
    writeFileSync(path, renderTicketMarkdown(t));
  }

  success(`Exported ${tickets.length} ticket${tickets.length === 1 ? "" : "s"} to ${dir}`);
  whatsNext(
    `Tickets are written as ${dir}/<slug>.md — useful for offline review or as a cheap backup. The SQLite db at ~/.devhq/devhq.db is still authoritative.`,
    [
      [`ls ${dir}`, "see exported files"],
      [`devhq ticket list`, "list live tickets"],
    ],
  );
  log();
}

// ── dep ───────────────────────────────────────────────────────────────────────

const DEP_USAGE = `Usage: devhq ticket dep <add|rm|list> <slug> [--on <slug>]

  add <slug> --on <slug>    declare that <slug> depends on the --on ticket
  rm  <slug> --on <slug>    remove that dependency
  list <slug>               show what <slug> depends on, and what depends on it`;

async function runDep(args: string[]): Promise<void> {
  const action = args[0];
  if (!action) throw new DevhqError(DEP_USAGE, "USAGE");
  const rest = args.slice(1);
  switch (action) {
    case "add":
      return viaVerb("ticket.dep.add", rest);
    case "rm":
    case "remove":
      return viaVerb("ticket.dep.rm", rest);
    case "list":
    case "ls":
      return runDepList(rest);
    default:
      throw new DevhqError(`Unknown dep action: ${action}\n${DEP_USAGE}`, "USAGE");
  }
}

async function runDepList(args: string[]): Promise<void> {
  const usage = "Usage: devhq ticket dep list <slug>";
  const slug = parseArgs(args, {}, usage).positionals[0];
  if (!slug) throw new DevhqError(usage, "USAGE");
  const ticket = getTicketBySlugOrThrow(slug);
  const dependsOn = getDependencies(ticket.id);
  const dependents = getDependents(ticket.id);

  header(`${bold(ticket.slug)} ${dim("—")} ${ticket.title}`);
  log();
  log(bold("Depends on") + dim(" (prerequisites)"));
  if (dependsOn.length === 0) log(dim("  (none)"));
  for (const d of dependsOn) log(`  ${cyan(d.slug)} ${dim("·")} ${d.title} ${dim(`[${d.status}]`)}`);
  log();
  log(bold("Blocks") + dim(" (tickets that depend on this)"));
  if (dependents.length === 0) log(dim("  (none)"));
  for (const d of dependents) log(`  ${cyan(d.slug)} ${dim("·")} ${d.title} ${dim(`[${d.status}]`)}`);
  log();
}
