#!/usr/bin/env bun
/**
 * Fill a scratch home with realistic demo states for browsing the Control Room
 * (Deck, Chart, Ticket, Fleet, Settings) against the hc stand-in (`tests/standins`).
 * Every project, ticket, host, and message in this script is synthetic.
 *
 *   HOME=<scratch> DEVHQ_HOME=<scratch> DEVHQ_STANDIN_DIR=<dir> \
 *     bun scripts/seed-deck.ts busy|clear|quiet|first
 *
 *   busy   Every Waiting card type (Blocked permission & question, Died, Review,
 *          Finished), active boats across projects, a remote machine, real git
 *          worktrees, a Ticket Task Board (human Chrome pin + agent plan), and
 *          Tidy items.
 *   clear  Agents sailing and anchored, nothing waiting (calm-sea lighthouse).
 *   quiet  As clear, with nothing logged since yesterday.
 *   first  Empty initial state.
 *
 * Refuses to run against the real account home directory.
 */
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "fs";
import { dirname, join, relative, resolve, sep } from "path";
import { getDb } from "../src/core/db";
import { recordGitHubAnswered, recordGitHubFailed } from "../src/core/github-status";
import { appendEvent, type NewEvent } from "../src/core/ledger/events";
import { bootTime } from "../src/core/facts";
import { createRun, endRun, type NewRun } from "../src/core/ledger/runs";
import { createPairingCode, redeemPairingCode } from "../src/core/devices";
import { logInfo, logWarn } from "../src/core/logger";
import { createTask, addTaskMessage, startTask, completeTask } from "../src/core/tasks";
import { createTicket, type TicketStatus } from "../src/core/tickets";
import type { HcFixture, HcTerminal } from "../tests/standins/hc";

const STATES = ["busy", "clear", "quiet", "first"] as const;
type State = (typeof STATES)[number];

const state = process.argv[2] as State;
if (!STATES.includes(state)) {
  console.error(`Usage: bun scripts/seed-deck.ts ${STATES.join("|")}`);
  process.exit(2);
}

/**
 * The account's own home from the OS password database (ignoring $HOME).
 * Uses POSIX `getpwuid` via perl (present on both Linux and stock macOS),
 * with `getent` and `python3` fallbacks.
 */
const realHome = (): string | null => {
  const perl = Bun.spawnSync(["perl", "-e", "print((getpwuid($<))[7])"]);
  if (perl.exitCode === 0) {
    const out = perl.stdout.toString().trim();
    if (out) return out;
  }
  const getent = Bun.spawnSync(["getent", "passwd", String(process.getuid?.() ?? "")]);
  if (getent.exitCode === 0) {
    const dir = getent.stdout.toString().trim().split(":")[5];
    if (dir) return dir;
  }
  const py = Bun.spawnSync(["python3", "-c", "import os, pwd; print(pwd.getpwuid(os.getuid()).pw_dir)"]);
  if (py.exitCode === 0) {
    const out = py.stdout.toString().trim();
    if (out) return out;
  }
  return null;
};

const safeReal = (p: string): string | null => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};

const isSymlink = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

const isWithin = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);

const home = process.env.DEVHQ_HOME;
const standins = process.env.DEVHQ_STANDIN_DIR;
const real = realHome();
if (!home || !real || resolve(process.env.HOME ?? "") !== resolve(home)) {
  console.error("seed-deck: set HOME and DEVHQ_HOME to the same scratch folder, never the real home.");
  process.exit(1);
}
if (isSymlink(home)) {
  console.error("seed-deck: refusing to run when HOME/DEVHQ_HOME is a symlink.");
  process.exit(1);
}
const canonReal = safeReal(real) ?? resolve(real);
const resolvedHome = resolve(home);
const canonHome = existsSync(resolvedHome)
  ? safeReal(resolvedHome)
  : (() => {
      const p = safeReal(dirname(resolvedHome));
      return p ? join(p, relative(dirname(resolvedHome), resolvedHome)) : null;
    })();
if (!canonHome || canonHome === "/" || canonHome === canonReal || isWithin(canonReal, canonHome)) {
  console.error("seed-deck: scratch HOME/DEVHQ_HOME resolves to (or above) the real account home; refusing destructive reset.");
  process.exit(1);
}
if (!standins) {
  console.error("seed-deck: set DEVHQ_STANDIN_DIR to the stand-ins' folder.");
  process.exit(1);
}

/** Fence every destructive remove inside the scratch home and refuse symlinked targets or parents. */
function safeRm(target: string): void {
  const rel = relative(resolvedHome, target);
  if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`)) {
    console.error(`seed-deck: refusing to delete path outside scratch home: ${target}`);
    process.exit(1);
  }
  let cur = resolvedHome;
  for (const part of rel.split(sep)) {
    cur = join(cur, part);
    if (isSymlink(cur)) {
      console.error(`seed-deck: refusing to traverse or delete symlink inside scratch home: ${cur}`);
      process.exit(1);
    }
  }
  if (existsSync(target)) {
    const canonTarget = safeReal(target);
    if (!canonTarget || !isWithin(canonTarget, canonHome) || isWithin(canonReal, canonTarget)) {
      console.error(`seed-deck: refusing to delete path resolving outside scratch home: ${target}`);
      process.exit(1);
    }
  }
  rmSync(target, { recursive: true, force: true });
}

// ── A fresh scratch home ────────────────────────────────────────────────────
const devhq = join(resolvedHome, ".devhq");
for (const f of ["devhq.db", "devhq.db-wal", "devhq.db-shm", "cursors.json", "cache"]) safeRm(join(devhq, f));
safeRm(join(resolvedHome, ".claude"));
for (const f of [".claude.json", ".codex", "repos", "ws", join(".devhq", "logs")]) safeRm(join(resolvedHome, f));
mkdirSync(devhq, { recursive: true });
writeFileSync(join(devhq, "config.yaml"), `org: acme\n${process.env.SEED_PAIRING === "1" ? "require_pairing: true\n" : ""}`);
mkdirSync(standins, { recursive: true });
for (const f of ["hc.state.json", "calls.jsonl"]) rmSync(join(standins, f), { force: true });

const db = getDb();
const now = Date.now();
const min = (m: number) => now - m * 60_000;
const ws = (name: string) => join(home, "ws", name);

const DOCS_KIT_YAML = "project:\n  name: docs-kit\n  workspaces_dir: ~/ws\nservices:\n  web:\n    path: .\n    start: bun start\n    port: 3000\n";

const terminals: Partial<HcTerminal>[] = [];
const screens: Record<string, string> = {};
const machines =
  state === "busy"
    ? [{ name: "thinkpad", state: "connected" }, { name: "win-desk", state: "unreachable" }, { name: "macbook", state: "unreachable" }]
    : [];

if (state !== "first") {
  db.run("INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES ('tickets', 100)");
  for (const p of ["roastery-web", "ledger-api", "docs-kit"]) {
    db.run("INSERT INTO projects (name, repo) VALUES (?, ?)", [p, join(home, "repos", p)]);
  }
  const tickets = new Map<number, { id: number; slug: string; project: string }>();
  /** Tickets are created in id order: the slug is acme-<n>. */
  const ticket = (n: number, project: string, title: string, status: TicketStatus, blocked?: string, description?: string) => {
    for (;;) {
      const t = createTicket({ project, title, status, description });
      if (t.id === n) {
        db.run("UPDATE tickets SET blocked_reason = ?, updated_at = ? WHERE id = ?", [blocked ?? null, min(200), t.id]);
        tickets.set(n, t);
        return t;
      }
      db.run("UPDATE tickets SET status = 'archived', title = 'filler' WHERE id = ?", [t.id]);
    }
  };

  const busy = state === "busy";
  ticket(
    101,
    "ledger-api",
    "Invoice aging report importer",
    "in_progress",
    undefined,
    "Import CSV invoice ledgers from accounting exports, reconcile currency decimals in cents, and expose the aging buckets on `/api/reports/aging`.",
  );
  ticket(102, "roastery-web", "Roast-date badge on product cards", "in_review");
  ticket(103, "roastery-web", "Cart totals rounding for multi-bag discounts", "in_progress");
  ticket(104, "docs-kit", "Sidebar anchor jump scroll offset", "done");
  ticket(105, "roastery-web", "Subscription checkout: swap cadence inline", "in_progress");
  ticket(106, "roastery-web", "Single-origin tasting notes filter", "in_progress");
  ticket(107, "docs-kit", "Full-text search index rebuild on save", "in_review");
  ticket(108, "ledger-api", "Webhook signature verification replay window", "in_progress");
  ticket(109, "ledger-api", "Idempotency keys for batch settlement", "in_review");
  ticket(110, "docs-kit", "OpenAPI code sample tabs (curl / TypeScript)", "refined");
  ticket(
    111,
    "roastery-web",
    "Checkout summary sticky sidebar & promo code feedback",
    "in_progress",
    undefined,
    "Keep the order summary pinned beside the shipping form on desktop viewports, validate promo codes inline without reloading the cart, and display discount line items clearly.",
  );
  ticket(112, "docs-kit", "Dark-mode code block contrast audit", "refined");
  ticket(113, "ledger-api", "Sandbox webhook credentials from billing provider", "blocked", "waiting on sandbox credentials");
  ticket(114, "ledger-api", "Retry backoff curve for 429 webhook bursts", "inbox");

  if (busy) {
    const repo = join(home, "repos", "roastery-web");
    const git = (cwd: string, ...args: string[]) => {
      const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=seed", "-c", "user.email=seed@devhq.invalid", ...args]);
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    };
    mkdirSync(join(repo, "src", "components"), { recursive: true });
    git(home, "init", "-q", "-b", "main", repo);
    writeFileSync(
      join(repo, "devhq.yaml"),
      "project:\n  name: roastery-web\n  workspaces_dir: ~/ws\n  base_branch: main\nservices:\n  web:\n    path: .\n    start: bun run dev\n    port: 3000\n    addressable: true\n  api:\n    path: ./api\n    start: bun run api\n    port: 4000\n    addressable: true\n",
    );
    writeFileSync(join(repo, ".gitignore"), ".devhq/\n");
    writeFileSync(join(repo, "src", "components", "CheckoutSummary.tsx"), "export const CheckoutSummary = () => null;\n");
    writeFileSync(join(repo, "src", "components", "PromoInput.tsx"), "export const PromoInput = () => null;\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    git(home, "init", "-q", "--bare", "-b", "main", join(home, "repos", "roastery-web.git"));
    git(repo, "remote", "add", "origin", join(home, "repos", "roastery-web.git"));
    git(repo, "push", "-q", "-u", "origin", "main");
    for (const [n, idx] of [[111, 1], [105, 2]] as const) {
      const slug = `acme-${n}`;
      git(repo, "worktree", "add", "-q", ws(slug), "-b", slug);
      db.run("INSERT INTO workspaces (dir, project, branch, idx, created_at, ticket_id, slug, ports_json) VALUES (?, 'roastery-web', ?, ?, ?, ?, ?, ?)", [
        ws(slug), slug, idx, new Date(min(300)).toISOString(), n, slug, JSON.stringify({ web: 30410 + idx, api: 30510 + idx }),
      ]);
    }
    writeFileSync(join(ws("acme-111"), "src", "components", "CheckoutSummary.tsx"), "export const CheckoutSummary = () => 'sticky';\n");
    git(ws("acme-111"), "commit", "-q", "-am", "Make CheckoutSummary sticky on desktop");
    writeFileSync(join(ws("acme-105"), "src", "components", "PromoInput.tsx"), "export const PromoInput = () => 'cadence';\n");

    // Seed Tasks on acme-111 (Ticket Control Room showcase): 2 human Chrome pins + 3 agent dev-loop tasks!
    const pin1 = createTask({
      ticketSlug: "acme-111",
      source: "human",
      kind: "element",
      title: "Align promo code error state below the input instead of shifting the Apply button",
      body: "Pinned on `/checkout` at 1440px — when an expired promo code is submitted, the validation hint pushes the Apply button down by 14px.",
    });
    db.run("UPDATE tasks SET page_url = ?, selector = ?, status = 'doing' WHERE id = ?", [
      "http://127.0.0.1:30411/checkout",
      ".promo-row > .promo-feedback",
      pin1.id,
    ]);
    addTaskMessage(pin1.id, {
      author: "agent",
      body: "Moved `.promo-feedback` outside the flex input row and reserved `min-height: 18px` so the Apply button stays anchored. Re-running layout checks now.",
    });

    const pin2 = createTask({
      ticketSlug: "acme-111",
      source: "human",
      kind: "element",
      title: "Keep order total bold when discount line item expands",
      body: "Pinned on `.summary-total` — tabular numerals look great, let's bump contrast slightly on the savings badge.",
    });
    db.run("UPDATE tasks SET page_url = ?, selector = ? WHERE id = ?", [
      "http://127.0.0.1:30411/checkout",
      ".summary-total",
      pin2.id,
    ]);

    const step1 = createTask({
      ticketSlug: "acme-111",
      source: "agent",
      title: "Extract sticky summary container with 24px top offset",
    });
    completeTask(step1.id, { by: "agent" });
    const step2 = createTask({
      ticketSlug: "acme-111",
      source: "agent",
      title: "Wire inline promo validation endpoint and optimistic discount preview",
    });
    startTask(step2.id);
    createTask({
      ticketSlug: "acme-111",
      source: "agent",
      title: "Add unit tests for expired and percentage promo codes",
    });
  }

  db.run("INSERT INTO workspaces (dir, project, branch, idx, created_at, ticket_id) VALUES (?, 'roastery-web', 'tasting-notes-filter', 3, ?, 106)", [
    ws("tasting-notes-filter"),
    new Date(min(600)).toISOString(),
  ]);
  const uidOf = (dir: string) => (db.query("SELECT uid FROM workspaces WHERE dir = ?").get(dir) as { uid: string } | null)?.uid ?? null;

  const transcript = (sessionId: string, folder: string, title: string, lastAt: number, tasks: [string, "pending" | "in_progress" | "completed"][] = []) => {
    const dir = join(home, ".claude", "projects", folder.replaceAll("/", "-"));
    mkdirSync(dir, { recursive: true });
    const base = { cwd: folder, sessionId, version: "2.1.331", userType: "external", entrypoint: "cli" };
    const lines: Record<string, unknown>[] = [
      { type: "custom-title", customTitle: title, sessionId },
      { ...base, type: "system", subtype: "bridge_status", content: "Remote Control connected", url: `https://claude.ai/code/session_${sessionId.slice(0, 8)}`, timestamp: new Date(lastAt - 3_600_000).toISOString(), uuid: `${sessionId}-1`, parentUuid: null, isMeta: false },
      { ...base, type: "user", message: { role: "user", content: "devhq: follow your workspace instructions." }, timestamp: new Date(lastAt).toISOString(), uuid: `${sessionId}-2`, parentUuid: `${sessionId}-1`, promptSource: "typed", origin: { kind: "human" } },
    ];
    let n = 0;
    const record = (type: "assistant" | "user", content: unknown[], extra: Record<string, unknown> = {}) => {
      n++;
      lines.push({ ...base, type, message: { role: type, content }, timestamp: new Date(lastAt - 600_000 + n * 1000).toISOString(), uuid: `${sessionId}-t${n}`, parentUuid: `${sessionId}-2`, ...extra });
    };
    tasks.forEach(([subject], i) => {
      record("assistant", [{ type: "tool_use", id: `toolu_${sessionId}_c${i}`, name: "TaskCreate", input: { subject } }]);
      record("user", [{ type: "tool_result", tool_use_id: `toolu_${sessionId}_c${i}`, content: `Task #${i + 1} created` }], { toolUseResult: { task: { id: String(i + 1), subject } } });
    });
    tasks.forEach(([, status], i) => {
      if (status === "pending") return;
      record("assistant", [{ type: "tool_use", id: `toolu_${sessionId}_u${i}`, name: "TaskUpdate", input: { taskId: String(i + 1), status } }]);
      record("user", [{ type: "tool_result", tool_use_id: `toolu_${sessionId}_u${i}`, content: "Updated" }], { toolUseResult: { success: true, taskId: String(i + 1) } });
    });
    writeFileSync(join(dir, `${sessionId}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  };

  let address = 0;
  const agent = (o: {
    n: number;
    harness: NewRun["harness"];
    machine?: string;
    status: HcTerminal["status"];
    statusAt: number;
    where?: string;
    chat?: { title: string; lastAt: number; tasks?: [string, "pending" | "in_progress" | "completed"][] };
    startedAt?: number;
    turn?: number;
    screen?: string;
  }) => {
    const t = tickets.get(o.n)!;
    const folder = o.n === 106 ? ws("tasting-notes-filter") : ws(t.slug);
    const id = `t${(++address).toString(36)}`;
    const sessionId = `5e55${String(o.n).padStart(4, "0")}-0000-4000-8000-000000000000`;
    const run = createRun({
      ticket_id: t.id,
      workspace_uid: uidOf(folder),
      project: t.project,
      folder,
      harness: o.harness,
      machine: o.machine ?? null,
      terminal_backend: "hc",
      terminal_id: id,
      launch_id: `launch-${o.n}`,
      harness_session_id: o.chat ? sessionId : null,
      trust: "ask",
      started_by: "you",
      started_at: o.startedAt ?? min(90),
    });
    terminals.push({
      address: o.machine ? `${o.machine}/${id}` : id,
      argv: [o.harness],
      cwd: folder,
      labels: { "devhq.run": `launch-${o.n}`, ...(o.where ? { where: o.where } : {}) },
      status: o.status,
      status_ms: o.statusAt,
      reported: o.status !== null,
      turn: o.turn ?? 1,
      title: o.harness,
    });
    if (o.chat) transcript(sessionId, folder, o.chat.title, o.chat.lastAt, o.chat.tasks);
    if (o.screen) screens[o.machine ? `${o.machine}/${id}` : id] = o.screen;
    event({ kind: "run.started", actor: "you", ticket_id: t.id, run_id: run.id, project: t.project, at: o.startedAt ?? min(90) });
    return run;
  };

  const shift = state === "quiet" ? 3 * 24 * 60 : 0;
  const event = (e: NewEvent) => appendEvent({ ...e, at: (e.at ?? now) - shift * 60_000 });
  const claude = (msg: string | null, s: "idle" | "working" | "done" | "blocked" | "error", kind: "permission" | "question" | null = null) => ({
    state: s,
    app: "claude-code",
    ...(kind ? { kind } : {}),
    ...(msg ? { msg } : {}),
  });

  // Sailing and anchored sessions.
  agent({
    n: 108,
    harness: "codex",
    status: { state: "working" },
    statusAt: min(14),
    where: "ledger-api / webhooks",
    turn: 11,
    screen: [
      "• Verifying HMAC-SHA256 replay window (300s tolerance) across webhook fixtures.",
      "",
      "$ bun test tests/webhooks.test.ts",
      "  24 pass, 0 fail (182ms)",
    ].join("\n"),
  });
  agent({ n: 107, harness: "claude", status: claude(null, "idle"), statusAt: min(95), chat: { title: "devbox-claude-acme-107", lastAt: min(95) } });
  agent({
    n: 111,
    harness: "claude",
    status: claude(null, "working"),
    statusAt: min(4),
    turn: 6,
    chat: {
      title: "devbox-claude-acme-111",
      lastAt: min(1),
      tasks: [
        ["Extract sticky summary container", "completed"],
        ["Fix promo code error layout shift", "in_progress"],
        ["Add expired promo code tests", "pending"],
      ],
    },
    screen: [
      "● Moved .promo-feedback out of the input flex row and reserved min-height: 18px.",
      "",
      "● Update(src/components/PromoInput.tsx)",
      "  ⎿  Updated src/components/PromoInput.tsx with 12 additions and 5 removals",
      "",
      "● Bash(bun test tests/checkout.test.ts)",
      "  ⎿  38 pass, 0 fail",
      "",
      "✻ Checking responsive sticky offset on 1440px viewport…",
    ].join("\n"),
  });

  // Dependencies and pull requests.
  db.run("INSERT INTO ticket_dependencies (ticket_id, depends_on_id, created_at) VALUES (110, 107, ?)", [now]);
  for (const [n, number, prState, project] of [[107, 88, "OPEN", "docs-kit"], [102, 61, "OPEN", "roastery-web"], [104, 40, "MERGED", "docs-kit"]] as const) {
    db.run("INSERT INTO pull_requests (project, number, head_branch, title, state, is_draft, url, ticket_id, last_synced_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)", [
      project, number, `acme-${n}`, `acme-${n}`, prState, `https://github.com/example/${project}/pull/${number}`, n, now,
    ]);
  }
  event({ kind: "pr.opened", actor: "agent", ticket_id: 107, project: "docs-kit", data: { number: 88, url: "https://github.com/example/docs-kit/pull/88" }, at: min(95) });
  event({ kind: "pr.merged", actor: "you", ticket_id: 104, project: "docs-kit", data: { number: 40, url: "https://github.com/example/docs-kit/pull/40" }, at: min(190) });

  if (busy) {
    const heroOnly = process.env.SEED_HERO === "1";
    const r101 = agent({
      n: 101,
      harness: "claude",
      status: claude("approve Bash: psql $DEV_DATABASE_URL -f migrations/0042_invoice_aging.sql", "blocked", "permission"),
      statusAt: min(3),
      chat: {
        title: "devbox-claude-acme-101",
        lastAt: min(3),
        tasks: [
          ["Parse aging CSV rows in integer cents", "completed"],
          ["Apply migration 0042 on local dev database", "in_progress"],
          ["Expose /api/reports/aging buckets", "pending"],
        ],
      },
      turn: 12,
      screen: [
        "● The importer parses CSV invoices and validates currency precision.",
        "  To verify against local rows the dev database needs migration 0042.",
        "",
        "● Bash(psql $DEV_DATABASE_URL -f migrations/0042_invoice_aging.sql)",
        "",
        "  Do you want to proceed?",
        "  ❯ 1. Yes",
        "    2. Yes, and don't ask again for psql commands",
        "    3. No, and tell Claude what to do differently",
      ].join("\n"),
    });
    event({ kind: "run.blocked", actor: "daemon", ticket_id: 101, run_id: r101.id, project: "ledger-api", data: { blockedKind: "permission", message: "approve Bash: psql $DEV_DATABASE_URL -f migrations/0042_invoice_aging.sql" }, at: min(3) });

    if (!heroOnly) {
      const r105 = agent({
        n: 105,
        harness: "claude",
        machine: "thinkpad",
        status: claude("answer: Changing delivery cadence mid-cycle: prorate next shipment or apply on renewal? (Prorate · Next renewal)", "blocked", "question"),
        statusAt: min(16),
        where: "roastery-web / cadence",
        turn: 7,
        screen: [
          "● Cadence selector works inline. One product decision is open:",
          "",
          "  Changing delivery cadence mid-cycle:",
          "  prorate next shipment or apply on renewal?",
          "",
          "  ❯ Prorate",
          "    Next renewal",
        ].join("\n"),
      });
      event({ kind: "run.blocked", actor: "daemon", ticket_id: 105, run_id: r105.id, project: "roastery-web", data: { blockedKind: "question", message: "answer: Changing delivery cadence mid-cycle: prorate next shipment or apply on renewal? (Prorate · Next renewal)" }, at: min(16) });
    } else {
      agent({ n: 105, harness: "claude", machine: "thinkpad", status: claude(null, "working"), statusAt: min(6), where: "roastery-web / cadence", turn: 7 });
    }

    if (!heroOnly) {
      const r102 = agent({
        n: 102,
        harness: "claude",
        status: claude("Roast-date badge is live on product cards and PDP. Want it on cart items too?", "done"),
        statusAt: min(34),
        chat: { title: "devbox-claude-acme-102", lastAt: min(34) },
        turn: 4,
      });
      event({ kind: "run.finished", actor: "daemon", ticket_id: 102, run_id: r102.id, project: "roastery-web", data: { turn: 4, message: "Roast-date badge is live on product cards and PDP. Want it on cart items too?" }, at: min(34) });
    }

    const r106 = agent({
      n: 106,
      harness: "claude",
      status: claude(null, "working"),
      statusAt: min(22),
      chat: { title: "devbox-claude-acme-106", lastAt: min(12) },
      turn: 8,
    });
    if (!heroOnly) {
      event({ kind: "service.died", actor: "daemon", ticket_id: 106, run_id: r106.id, project: "roastery-web", workspace_uid: uidOf(ws("tasting-notes-filter")), data: { service: "worker", dir: ws("tasting-notes-filter"), pid: 4242, port: 30418 }, at: min(6) });

      const lost = createRun({
        ticket_id: 103, project: "roastery-web", folder: ws("acme-103"), harness: "claude", terminal_backend: "hc", terminal_id: "tz", launch_id: "launch-103", trust: "ask", started_by: "you", started_at: min(300),
      });
      endRun(lost.id, "lost", min(110));
      event({ kind: "run.ended", actor: "daemon", ticket_id: 103, run_id: lost.id, project: "roastery-web", data: { reason: "lost", exitCode: null, exitReason: "holder_lost", exitSignal: null }, at: min(110) });

      db.run("INSERT INTO pull_requests (project, number, head_branch, title, state, is_draft, url, ticket_id, last_synced_at) VALUES ('ledger-api', 212, 'batch-idempotency', 'Idempotency keys for batch settlement', 'OPEN', 0, 'https://github.com/example/ledger-api/pull/212', 109, ?)", [now]);
      const pr = (db.query("SELECT id FROM pull_requests WHERE number = 212").get() as { id: number }).id;
      ["Check conflict status code when payload hash differs.", "Add index on (account_id, idempotency_key)."].forEach((body, i) =>
        db.run("INSERT INTO pr_reviews (pull_request_id, gh_review_id, gh_node_id, author, state, body, submitted_at) VALUES (?, ?, ?, 'codex', 'COMMENTED', ?, ?)", [pr, 900 + i, `R_${i}`, body, min(64 - i)]),
      );
      event({ kind: "review.arrived", actor: "agent", ticket_id: 109, project: "ledger-api", data: { reviewer: "codex", number: 212, url: "https://github.com/example/ledger-api/pull/212" }, at: min(64) });
    }

    // Merged workspace ready for Tidy.
    const docsKit = join(home, "repos", "docs-kit");
    const merged = ws("acme-104");
    const gitIn = (cwd: string, ...args: string[]) => {
      const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=seed", "-c", "user.email=seed@devhq.invalid", ...args]);
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    };
    mkdirSync(docsKit, { recursive: true });
    gitIn(home, "init", "-q", "-b", "main", docsKit);
    writeFileSync(join(docsKit, "devhq.yaml"), DOCS_KIT_YAML);
    gitIn(docsKit, "add", ".");
    gitIn(docsKit, "commit", "-q", "-m", "init");
    gitIn(home, "init", "-q", "--bare", "-b", "main", join(home, "repos", "docs-kit.git"));
    gitIn(docsKit, "remote", "add", "origin", join(home, "repos", "docs-kit.git"));
    gitIn(docsKit, "push", "-q", "-u", "origin", "main");
    gitIn(docsKit, "worktree", "add", "-q", join(merged, "docs-kit"), "-b", "acme-104");
    mkdirSync(join(merged, ".devhq"), { recursive: true });
    mkdirSync(join(merged, "shots"), { recursive: true });
    writeFileSync(join(merged, ".devhq", "workspace.json"), JSON.stringify({ project: "docs-kit", branch: "acme-104" }) + "\n");
    writeFileSync(join(merged, "NOTES.md"), "# Notes\n\nVerified scroll-margin-top on headings.\n");
    db.run("INSERT INTO workspaces (dir, layout, project, branch, idx, created_at, ticket_id) VALUES (?, 'folder', 'docs-kit', 'acme-104', 1, ?, 104)", [merged, new Date(min(60 * 26)).toISOString()]);
    db.run("UPDATE workspace_repos SET repo_path = ?, worktree_dir = ? WHERE workspace_uid = ?", [docsKit, join(merged, "docs-kit"), uidOf(merged)]);
    event({ kind: "workspace.ready", actor: "daemon", project: "docs-kit", ticket_id: 104, workspace_uid: uidOf(merged), data: { branch: "acme-104", dir: merged, prs: [40] }, at: min(50) });

    const booted = bootTime() ?? min(60);
    for (const [n, harness, session, trust] of [[110, "claude", "5e550110-0000-4000-8000-000000000000", "auto"]] as const) {
      const r = createRun({ ticket_id: n, project: "docs-kit", folder: ws(`acme-${n}`), harness, terminal_backend: "hc", terminal_id: `tr${n}`, launch_id: `launch-${n}`, harness_session_id: session, trust, started_by: "you", started_at: booted - 3_600_000 });
      endRun(r.id, "lost", Math.max(booted, min(40)));
    }
    db.run("UPDATE tickets SET filed_by = 'agent:9', filed_reason = 'billing provider rejects retry bursts without Retry-After header handling' WHERE id = 114");
  }

  // Anchored chats started manually.
  const loose = [
    { folder: join(home, "repos", "ledger-api"), app: "claude-code", status: { state: "idle", app: "claude-code" }, chat: "api-architecture" },
    { folder: join(home, "repos", "docs-kit"), app: "antigravity", status: { state: "idle", app: "antigravity" }, where: "Projects / docs-kit" },
  ];
  for (const l of loose) {
    terminals.push({ address: `t${(++address).toString(36)}`, argv: [l.app], cwd: l.folder, labels: l.where ? { where: l.where } : {}, status: l.status as HcTerminal["status"], status_ms: min(19), reported: true, turn: 2 });
    if (l.chat) transcript(`1005e000-0000-4000-8000-00000000000${address}`, l.folder, l.chat, min(19));
  }
  if (busy) {
    terminals.push({ address: `thinkpad/t${(++address).toString(36)}`, argv: ["claude"], cwd: join(home, "projects", "search-spike"), labels: { where: "agents / search-spike" }, status: { state: "idle", app: "claude-code" }, status_ms: min(25), reported: true, turn: 4 });
  }
}

if (state !== "first") {
  const iso = (ms: number) => new Date(ms).toISOString();
  writeFileSync(
    join(home, ".claude.json"),
    JSON.stringify({
      cachedUsageUtilization: {
        fetchedAtMs: min(2),
        utilization: { five_hour: { utilization: 62, resets_at: iso(now + 95 * 60_000) }, seven_day: { utilization: 34, resets_at: iso(now + 4 * 86_400_000) } },
      },
    }),
  );
  // Seed a fresh Codex session rate-limit reading so both Fuel gauges render cleanly.
  const codexDir = join(home, ".codex", "sessions", "2026", "12", "12");
  mkdirSync(codexDir, { recursive: true });
  writeFileSync(
    join(codexDir, "rollout-demo.jsonl"),
    JSON.stringify({
      timestamp: iso(min(4)),
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          limit_id: "codex",
          primary: { used_percent: 28, window_minutes: 300, resets_at: Math.floor((now + 140 * 60_000) / 1000) },
          secondary: { used_percent: 19, window_minutes: 10080, resets_at: Math.floor((now + 5 * 86_400_000) / 1000) },
        },
      },
    }) + "\n",
  );

  const repo = join(home, "repos", "docs-kit");
  mkdirSync(repo, { recursive: true });
  Bun.spawnSync(["git", "init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "devhq.yaml"), DOCS_KIT_YAML);

  const { code } = createPairingCode({ name: "phone" });
  redeemPairingCode(code, "Dev phone", min(60 * 24 * 3));

  logInfo("cli", "command_start", { command: "start", args: ["acme-101"] });
  logWarn("ui", "action_failed", { verb: "seen", code: "NO_RUN", message: "No agent has run on acme-114, so there is nothing to mark seen." });
  logInfo("core", "settings_update", { fields: ["org"] });

  if (state !== "busy") mkdirSync(ws("tasting-notes-filter"), { recursive: true });
}

if (state === "busy" && process.env.SEED_GH_QUIET === "1") {
  const loggedOut = { kind: "unauthenticated" as const, why: "To get started with GitHub CLI, please run:  gh auth login" };
  recordGitHubAnswered(min(50));
  recordGitHubFailed(loggedOut, min(49));
  recordGitHubFailed(loggedOut, min(39));
}

const fixture: HcFixture = { machines, terminals, screens, heartbeatMs: 10_000 };
writeFileSync(join(standins, "hc.json"), JSON.stringify(fixture, null, 2));
console.log(`Seeded "${state}": ${terminals.length} hc terminals, ${(db.query("SELECT COUNT(*) AS n FROM tickets WHERE status != 'archived'").get() as { n: number }).n} tickets.`);
