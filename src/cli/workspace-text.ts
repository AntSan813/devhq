/**
 * How the command line writes the workspace verbs' results for a person
 * (core/workspace-verbs.ts). Pure: a result in, lines out. A change's steps
 * were said as they ran; these are what follows them.
 */
import type {
  AddRepoResult,
  CleanupResult,
  CreateResult,
  ListResult,
  StatusResult,
  WorkspaceRef,
  WorkspaceState,
  WorkspaceStatus,
} from "../core/workspace-verbs";
import {
  bold,
  cyan,
  dim,
  green,
  headerLines,
  icons,
  keyValueLines,
  nextStepsLines,
  red,
  tableLines,
  timeSince,
  whatsNextLines,
  yellow,
} from "../ui";

type Lines = string[];

const ok = (msg: string) => `${icons.check} ${msg}`;
const note = (msg: string) => `${icons.arrow} ${msg}`;
const warning = (msg: string) => `${icons.warn} ${yellow(msg)}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** ":30001", or ":30001–30003" for several. */
const portRange = (ports: readonly number[]): string =>
  ports.length > 1 ? `:${ports[0]}–${ports[ports.length - 1]}` : ports.length === 1 ? `:${ports[0]}` : "";

// ── create ──────────────────────────────────────────────────────────────────

export function createText(r: CreateResult): Lines {
  if (r.outcome === "cancelled") return [note("Aborted.")];
  if (r.outcome === "existing") {
    return [
      "",
      note(`Workspace path: ${cyan(r.dir)}`),
      ...whatsNextLines("This workspace already exists. Pick up where you left off — drop in, start services, or pair with Claude on what's next.", [
        [`devhq workspace cd ${branchOf(r)}`, "jump in"],
        ["devhq svc start", "bring services up"],
        [`devhq claude ${branchOf(r)}`, "pair with Claude"],
      ]),
      "",
    ];
  }
  const ws = r.workspace!;
  const lines: Lines = [];
  if (r.ticket?.made) lines.push(note(`Created ticket ${bold(r.ticket.slug)} — ${r.ticket.title}`));
  if (r.ticket && r.ticketWas) lines.push(note(`Ticket ${bold(r.ticket.slug)}: ${dim(r.ticketWas)} → ${cyan("in_progress")}`));
  if (r.synced && r.synced.copied.length > 0) lines.push(note(`Copied ${r.synced.copied.length} ignored file(s) from the main checkout: ${r.synced.copied.join(", ")}`));
  if (r.template && r.template.written > 0) lines.push(note(`Applied template ${bold(r.template.name)} ${dim(`(${r.template.source})`)} — ${r.template.written} file(s)`));
  if (r.template && r.template.skipped > 0) lines.push(dim(`  (${r.template.skipped} pre-existing file(s) skipped)`));
  lines.push(...r.notes.map(warning));
  const summary: [string, string][] = [
    ["Branch", bold(ws.branch)],
    ["Path", cyan(ws.dir)],
    ...(ws.checkout !== ws.dir ? [["Repo", cyan(ws.checkout)] as [string, string]] : []),
    ["Ports", portRange(r.ports)],
    ["Services", r.services.map((n) => bold(n)).join(dim(", "))],
    ...(r.ticket ? [["Ticket", `${bold(r.ticket.slug)} ${dim("—")} ${r.ticket.title}`] as [string, string]] : []),
    ...(ws.slug && r.ports.length > 0 ? [["Slug", cyan(ws.slug)] as [string, string]] : []),
  ];
  // No Caddy URLs: the services aren't up yet, so they would 502. svc start prints them once they are.
  return [
    ...lines,
    "",
    ok("Workspace ready"),
    "",
    ...keyValueLines(summary),
    ...whatsNextLines(
      "Drop into the workspace, then scope the work — yourself, or have Claude draft a ticket for you. Bring services up when you're ready to develop, and hand off to Claude any time you want a pair.",
      [
        [`devhq workspace cd ${ws.branch}`, "jump in"],
        ["devhq svc start", "bring services up"],
        [`devhq ticket new "<title>"`, "scope a ticket yourself"],
        [`devhq claude ${ws.branch}`, "have Claude scope or build"],
      ],
    ),
    "",
  ];
}

const branchOf = (r: CreateResult): string => r.dir.split("/").filter(Boolean).at(-1) ?? r.dir;

// ── list, status ────────────────────────────────────────────────────────────

export function listText(r: ListResult, now = Date.now()): Lines {
  if (r.projects.length === 0) return [note("No workspaces found."), ...nextStepsLines([["devhq workspace create <branch>", "create a workspace (from a repo with devhq.yaml)"]])];
  const lines: Lines = [];
  for (const p of r.projects) {
    if (p.workspaces.length === 0) {
      lines.push(...headerLines(`${bold(p.name)} ${dim(`— ${p.repo}`)}`), `  ${dim("No workspaces")}`);
      continue;
    }
    lines.push(...headerLines(`${bold(p.name)} ${dim(`— ${plural(p.workspaces.length, "workspace")}`)}`));
    const width = Math.max(...p.workspaces.map((w) => w.branch.length));
    for (const w of p.workspaces) {
      const age = dim(timeSince(new Date(w.created_at).getTime(), now));
      if (!w.present || w.services.length === 0 && w.ports.length === 0) {
        lines.push(`  ${w.present ? dim("○") : dim("✗")} ${bold(w.branch.padEnd(width))}  ${age}`, `    ${dim(w.dir)}`, "");
        continue;
      }
      const up = w.services.some((s) => s.running);
      const dots = w.services.map((s) => (s.running ? `${green("●")} ${s.name}` : `${dim("○")} ${dim(s.name)}`)).join("  ");
      const changes = w.changes > 0 ? yellow(plural(w.changes, "change")) : dim("clean");
      lines.push(
        `  ${up ? green("●") : dim("○")} ${bold(w.branch.padEnd(width))}  ${age}`,
        `    ${dots}  ${dim("·")}  ${dim(portRange(w.ports))}  ${dim("·")}  ${changes}`,
        `    ${dim(w.dir)}`,
        "",
      );
    }
  }
  return [
    ...lines,
    ...nextStepsLines([
      ["devhq workspace cd <branch>", "go to workspace"],
      ["devhq svc start", "start services (from workspace dir)"],
      ["devhq workspace create <branch>", "create a new workspace"],
    ]),
  ];
}

const STATE_ICON: Record<WorkspaceState, string> = {
  merged: green("✓"),
  dirty: yellow("●"),
  drift: yellow("↓"),
  active: green("●"),
  stale: dim("◌"),
  idle: dim("○"),
  missing: red("✗"),
};

const STATE_LABEL: Record<WorkspaceState, string> = {
  merged: green("merged"),
  dirty: yellow("dirty"),
  drift: yellow("drift"),
  active: green("active"),
  stale: dim("stale"),
  idle: dim("idle"),
  missing: red("missing"),
};

/** What needs him first: dirty (a decision), missing and drift (something's off), merged (a batchable cleanup), then the rest. */
const ATTENTION: readonly WorkspaceState[] = ["dirty", "missing", "drift", "merged", "stale", "active", "idle"];

const delta = (ahead: number, behind: number): string =>
  ahead === 0 && behind === 0 ? dim("—") : [ahead > 0 ? cyan(`+${ahead}`) : null, behind > 0 ? yellow(`-${behind}`) : null].filter(Boolean).join(" ");

const services = (up: number, total: number): string =>
  total === 0 ? dim("—") : up === 0 ? dim(`0/${total}`) : up === total ? green(`${up}/${total}`) : yellow(`${up}/${total}`);

function summaryLines(ws: readonly WorkspaceStatus[]): Lines {
  const n = (s: WorkspaceState) => ws.filter((w) => w.state === s).length;
  return [
    n("merged") > 0 && `${STATE_ICON.merged} ${n("merged")} merged — ${dim("run ")}${bold("devhq workspace cleanup --stale")}${dim(" to remove")}`,
    n("drift") > 0 && `${STATE_ICON.drift} ${n("drift")} behind base — ${dim("run ")}${bold("devhq workspace sync")}${dim(" to catch up")}`,
    n("missing") > 0 &&
      `${STATE_ICON.missing} ${n("missing")} missing — ${dim("folders removed outside devhq; run ")}${bold("devhq workspace cleanup <branch>")}${dim(" to record them removed")}`,
  ].filter((l): l is string => typeof l === "string");
}

export function statusText(r: StatusResult, now = Date.now()): Lines {
  if (r.projects.length === 0) return [note("No workspaces found."), ...nextStepsLines([["devhq workspace create <branch>", "create a workspace"]])];
  const lines: Lines = [];
  for (const p of r.projects) {
    lines.push(...headerLines(`${bold(p.project)} ${dim(`— ${plural(p.workspaces.length, "workspace")} · base ${p.baseBranch}`)}`));
    if (p.workspaces.length === 0) {
      lines.push(`  ${dim("No workspaces")}`);
      continue;
    }
    const ordered = [...p.workspaces].sort((a, b) => ATTENTION.indexOf(a.state) - ATTENTION.indexOf(b.state));
    const rows = ordered.map((w) => [
      `${STATE_ICON[w.state]} ${STATE_LABEL[w.state]}`,
      bold(w.branch),
      delta(w.ahead, w.behind),
      w.changes > 0 ? yellow(`${w.changes}`) : dim("0"),
      dim(w.lastCommitAt === null ? "—" : timeSince(w.lastCommitAt, now)),
      services(w.servicesUp, w.servicesTotal),
    ]);
    lines.push("", ...tableLines(rows, ["state", "branch", "ahead/behind", "uncommitted", "last commit", "services"]), "");
    const summary = summaryLines(p.workspaces);
    if (summary.length > 0) lines.push(...summary.map((l) => `  ${l}`), "");
  }
  return [
    ...lines,
    ...nextStepsLines([
      ["devhq workspace sync", "pull base branch into all workspaces"],
      ["devhq workspace cleanup --stale", "remove merged workspaces"],
      ["devhq workspace list", "full inventory with ports and service details"],
    ]),
  ];
}

// ── cleanup ─────────────────────────────────────────────────────────────────

const removedLines = (r: CleanupResult["removed"][number]): Lines => [
  ...(r.lostLines.length > 0 ? [warning("--force removed work:"), ...r.lostLines.map((l) => `  ${l}`)] : []),
  ...(r.lostLines.length === 0 && r.alsoGone.length > 0 ? [note(`Gone with it, kept by no commit: ${r.alsoGone.join(", ")}`)] : []),
  ok(r.folderWasMissing ? `Workspace ${bold(r.branch)} recorded as removed ${dim("(its folder was already gone)")}` : `Workspace ${bold(r.branch)} removed`),
];

function cascadeLines(c: CleanupResult["cascade"]): Lines {
  return c.flatMap((p) => {
    const count = (s: string) => p.siblings.filter((x) => x.status === s).length;
    const parts = [
      count("synced") > 0 && green(`${count("synced")} synced`),
      count("up-to-date") > 0 && dim(`${count("up-to-date")} up to date`),
      count("skipped") > 0 && dim(`${count("skipped")} skipped`),
      count("conflict") > 0 && yellow(`${count("conflict")} conflicts`),
      count("failed") > 0 && red(`${count("failed")} failed`),
    ].filter((x): x is string => typeof x === "string");
    const clean = count("conflict") === 0 && count("failed") === 0;
    return [
      "",
      `${p.project}: synced ${plural(p.siblings.length, "other workspace")} against ${p.baseBranch}.`,
      ...(p.fetchFailed ? [warning("  Failed to fetch origin — sync results may be stale")] : []),
      ...p.siblings.filter((s) => s.status === "conflict").map((s) => dim(`    cd ${cyan(s.dir)} && git merge origin/${p.baseBranch}`)),
      clean ? ok(parts.join(dim(" · "))) : warning(parts.join(" · ")),
    ];
  });
}

export function cleanupText(r: CleanupResult): Lines {
  if (!r.stale) {
    return [
      ...r.removed.flatMap(removedLines),
      ...cascadeLines(r.cascade),
      ...whatsNextLines("This workspace and its services are gone. The branch lives on in git — push or merge it whenever you're ready.", [
        ["devhq workspace list", "see remaining workspaces"],
        ["devhq workspace create <branch>", "scope the next one"],
      ]),
      "",
    ];
  }
  if (r.candidates.length === 0) return [note("No stale workspaces found.")];
  const width = Math.max(...r.candidates.map((c) => c.branch.length));
  const found = [
    note(`Found ${bold(String(r.candidates.length))} stale workspace${r.candidates.length === 1 ? "" : "s"} ${dim("(merged into base)")}:`),
    "",
    ...r.candidates.flatMap((c) => {
      const flags = [!c.present && red("directory missing"), c.uncommitted > 0 && yellow(`${c.uncommitted} uncommitted`)].filter((x): x is string => typeof x === "string");
      return [`  ${green("✓")} ${bold(c.branch.padEnd(width))}  ${dim(`[${c.project}]`)}${flags.length > 0 ? `  ${flags.join(dim(" · "))}` : ""}`, `    ${dim(c.dir)}`];
    }),
    "",
  ];
  if (r.dryRun) return [...found, note("Dry run — nothing removed. Re-run without --dry-run to proceed.")];
  if (r.declined) return [...found, note("Aborted.")];
  return [
    ...found,
    ...r.removed.flatMap(removedLines),
    ...(r.removed.length > 0 ? ["", ok(`Removed ${plural(r.removed.length, "workspace")}`)] : []),
    ...cascadeLines(r.cascade),
    ...whatsNextLines(
      `${plural(r.removed.length, "merged workspace")} retired. The branches live on in git; sibling workspaces have been synced against base.`,
      [
        ["devhq workspace list", "see remaining workspaces"],
        ["devhq workspace create <branch>", "scope the next one"],
      ],
    ),
    "",
  ];
}

// ── convert, add-repo ───────────────────────────────────────────────────────

export const convertText = (r: { workspace: WorkspaceRef; repo: string }): Lines => [
  "",
  ok(
    r.workspace.layout === "folder"
      ? `${bold(r.workspace.branch)} is a folder workspace; its repo is ${cyan(r.repo)}`
      : `${bold(r.workspace.branch)} is a lone worktree again, at ${cyan(r.repo)}`,
  ),
];

export function addRepoText(r: AddRepoResult): Lines {
  const ports = Object.entries(r.ports);
  return [
    "",
    ok(`${bold(r.workspace.branch)} now holds ${bold(r.added)} at ${cyan(r.checkout)}`),
    ...(r.converted ? [note("It was a lone worktree, so it was converted to a folder workspace first.")] : []),
    ...(r.synced.copied.length > 0 ? [note(`Copied ${r.synced.copied.length} ignored file(s): ${r.synced.copied.join(", ")}`)] : []),
    ...(r.synced.missing.length > 0 ? [warning(`sync_files names files ${r.added}'s main checkout doesn't have: ${r.synced.missing.join(", ")}`)] : []),
    ...(r.synced.refused.length > 0 ? [warning(`Not copied, as a folder on their way is a symlink: ${r.synced.refused.join(", ")}`)] : []),
    ...(ports.length > 0 ? keyValueLines(ports.map(([name, port]) => [name, `:${port}`])) : []),
  ];
}
