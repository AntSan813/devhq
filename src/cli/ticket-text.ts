/**
 * How the command line writes the ticket edit verbs' results and undo's
 * (core/ticket-verbs.ts). `ticket new`, `edit`, `status` and `dep` keep
 * v1's words, its status follow-ups among them (tests/ticket-cli-v1.test.ts
 * holds them); the verbs v2 added say what undoes them.
 */
import type { VerbCall } from "../core/ledger/events";
import type { Ticket, TicketStatus } from "../core/tickets";
import { commandOf, VERBS } from "../core/verbs";
import { bold, cyan, dim, green, icons, whatsNextLines, yellow } from "../ui";

type Lines = string[];

const STATUS_COLORS: Record<TicketStatus, (s: string) => string> = {
  inbox: dim,
  refined: cyan,
  in_progress: green,
  blocked: yellow,
  in_review: cyan,
  done: green,
  archived: dim,
};

export const statusPill = (s: TicketStatus): string => STATUS_COLORS[s](s);

const done = (msg: string) => `${icons.check} ${msg}`;
const said = (msg: string) => `${icons.arrow} ${msg}`;
const undoLine = (event: number | null): Lines => (event === null ? [] : [dim(`  Undo: devhq undo ${event}`)]);

interface FollowUp {
  narrative: string;
  commands: Array<[cmd: string, desc: string]>;
}

/** Status-aware "What's next" hints: each destination's narrative and the natural next command (v1's, kept). */
function followUpForStatus(status: TicketStatus, slug: string): FollowUp {
  switch (status) {
    case "inbox":
      return {
        narrative: `${slug} is back in the inbox. Re-scope it (or hand to Claude) when you're ready to refine again.`,
        commands: [
          [`devhq ticket edit ${slug}`, "edit description"],
          [`devhq ticket list`, "see it with the others"],
        ],
      };
    case "refined":
      return {
        narrative: `${slug} is refined and ready to pick up. Spawn a workspace when you start work.`,
        commands: [
          [`devhq workspace create <branch> --ticket ${slug}`, "spawn a workspace"],
          [`devhq ticket view ${slug}`, "review the scope"],
        ],
      };
    case "in_progress":
      return {
        narrative: `${slug} is now in progress. If you haven't already, spawn a workspace for it so the work is isolated and trackable.`,
        commands: [
          [`devhq workspace create <branch> --ticket ${slug}`, "spawn a workspace"],
          [`devhq claude <branch>`, "start building"],
        ],
      };
    case "blocked":
      return {
        narrative: `${slug} is blocked. Note the blocker in the description, then pick up something unblocked while you wait.`,
        commands: [
          [`devhq ticket edit ${slug}`, "record the blocker"],
          [`devhq ticket list --status refined`, "find unblocked tickets"],
        ],
      };
    case "in_review":
      return {
        narrative: `${slug} is in review. Share the workspace URL or open a PR; flip to done once it lands.`,
        commands: [
          [`devhq svc urls`, "grab a shareable URL"],
          [`devhq ticket status ${slug} done`, "mark done after merge"],
        ],
      };
    case "done":
      return {
        narrative: `${slug} is done. Retire its workspace when you're ready, then archive the ticket to clear it from the Chart.`,
        commands: [
          [`devhq workspace cleanup <branch>`, "retire the workspace"],
          [`devhq ticket status ${slug} archived`, "archive the ticket"],
        ],
      };
    case "archived":
      return {
        narrative: `${slug} is archived. It's out of the active flow but still searchable; restore it via status if you need to.`,
        commands: [
          [`devhq ticket list --status archived`, "see archived tickets"],
          [`devhq ticket status ${slug} refined`, "restore to active flow"],
        ],
      };
  }
}

const next = (f: FollowUp): Lines => [...whatsNextLines(f.narrative, f.commands), ""];

export function ticketNewText(r: { ticket: Ticket }): Lines {
  const t = r.ticket;
  return [
    done(`Created ${bold(t.slug)} — ${t.title}`),
    `  ${dim("project:")} ${t.project}`,
    `  ${dim("status:")}  ${t.status}`,
    // Made anywhere but the inbox, it is told what its status's follow-up tells.
    ...next(
      t.status !== "inbox"
        ? followUpForStatus(t.status, t.slug)
        : {
            narrative:
              `${t.slug} sits in the inbox. Refine it (description, links, scope) ` +
              `or jump straight into building. Claude is happy to draft refinement ` +
              `notes if you give it a slug to work from.`,
            commands: [
              [`devhq ticket edit ${t.slug}`, "refine details"],
              [`devhq workspace create <branch> --ticket ${t.slug}`, "build it now"],
              [`devhq claude <branch>`, "have Claude scope or build"],
              [`devhq ticket list`, "see it with the others"],
            ],
          },
    ),
  ];
}

export function ticketEditText(r: { ticket: Ticket; changed: boolean }): Lines {
  if (!r.changed) return [said("No changes.")];
  const slug = r.ticket.slug;
  return [
    done(`Updated ${bold(slug)}`),
    ...next({
      narrative: `${slug} is updated. Move it forward when you're ready, or jump straight into building.`,
      commands: [
        [`devhq ticket view ${slug}`, "review changes"],
        [`devhq ticket status ${slug} <status>`, "transition status"],
        [`devhq workspace create <branch> --ticket ${slug}`, "spawn a workspace"],
      ],
    }),
  ];
}

export function ticketStatusText(r: { ticket: Ticket; from: TicketStatus; to: TicketStatus; changed: boolean }): Lines {
  const slug = r.ticket.slug;
  if (!r.changed) return [said(`${slug} is already ${r.to}`)];
  return [done(`${bold(slug)}: ${dim(r.from)} → ${statusPill(r.to)}`), ...next(followUpForStatus(r.to, slug))];
}

export const ticketDepAddText = (r: { ticket: string; on: string }): Lines => [
  done(`${bold(r.ticket)} now depends on ${bold(r.on)}`),
  ...next({
    narrative: "Dependencies feed epic rollups and board grouping (not tmux layout).",
    commands: [[`devhq ticket dep list ${r.ticket}`, "review the dependency graph"]],
  }),
];

export const ticketDepRmText = (r: { ticket: string; on: string }): Lines => [done(`${bold(r.ticket)} no longer depends on ${bold(r.on)}`), ""];

export function ticketRankText(r: { ticket: string; before?: string; after?: string; at?: string; changed: boolean; event: number | null }): Lines {
  const where = r.before !== undefined ? `just before ${r.before}` : r.after !== undefined ? `just after ${r.after}` : r.at === "none" ? "where it was made" : `at rank ${r.at}`;
  return r.changed ? [done(`${bold(r.ticket)} now goes ${where}.`), ...undoLine(r.event)] : [said(`${r.ticket} is ${where} already.`)];
}

export function ticketArchiveText(r: { ticket: Ticket; reason: string | null; changed: boolean; event: number | null }): Lines {
  if (!r.changed) return [said(`${r.ticket.slug} is archived already.`)];
  return [done(`Archived ${bold(r.ticket.slug)}${r.reason ? `: ${r.reason}` : "."}`), ...undoLine(r.event)];
}

/** What undo says first; the call it made then says what it did, in its own words (cli/text.ts). */
export const undoHead = (r: { event: number; undone: VerbCall }): string =>
  said(VERBS.find((v) => v.name === r.undone.verb)?.cli ? `Undid #${r.event}, with ${commandOf(r.undone)}:` : `Undid #${r.event}:`);
