/**
 * End-to-end tests for Chrome Canvas persistent Google Docs-style Annotation
 * Threads (`acme-170`):
 * - Persistence as devhq.db tasks (and threads imported from a legacy
 *   `chrome-threads.db`), URL normalization, anchoring metadata, and full
 *   thread lifecycle (`open` → `answered` → `resolved` → `reopen` → `delete`
 *   with FK cascade).
 * - Bridge WS flows: `feedback.send` auto-creating threads & labeling
 *   `feedback.md`, Side Panel `thread.reply` routing through the single
 *   `hc.send()` helper (#48), agent `thread.reply` transitioning to `answered`
 *   and pushing live `threads.updated` with zero `hc.send()`, plus resolve /
 *   reopen / delete mutations.
 * - CLI (`devhq chrome threads|reply|resolve`) and MCP (`browser_threads`,
 *   `browser_reply`) end-to-end against a live server & extension WebSocket.
 * - Pure extension thread helpers & security boundaries.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(20_000);
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import {
  activeThreadsForPage,
  clampFloatingCard,
  declusterMarkerPositions,
  filterThreadsByScope,
  filterThreadsForPanel,
  formatRelativeTime,
  pageThreadIndexMap,
  summarizeThreadBadge,
  threadHeadline,
  threadOrigin,
  threadPagePath,
  threadStatusLabel,
  threadTargetLabel,
} from "../extension/src/thread-format";
import { startServer } from "../src/commands/ui";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import {
  normalizePageKey,
  type AnnotationThread,
  type FeedbackPin,
} from "../src/core/chrome-protocol";
import { feedbackRootDir } from "../src/core/chrome-feedback-paths";
import { ChromeThreadStore } from "../src/core/chrome-threads";
import { ensureChromeToken } from "../src/core/chrome-token";
import { getDb, openLedger, resetDbPath, setDbPath } from "../src/core/db";
import { createRun } from "../src/core/ledger/runs";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { clearServeInfo, writeServeInfo } from "../src/core/serve-info";
import { createTask, getTask, importChromeThreadsFromDb } from "../src/core/tasks";
import { createTicket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { getWorkspaceByDir } from "../src/core/workspaces";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { eventually, makeStandins, type Standins } from "./standins";
import type { HcFixture } from "./standins/hc";

const ROOT = resolve(import.meta.dir, "..");
const ENTRY = resolve(ROOT, "src", "index.ts");
const EXT_ORIGIN = "chrome-extension://cccccccccccccccccccccccccccccccc";
const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function samplePin(overrides: Partial<FeedbackPin> = {}): FeedbackPin {
  return {
    id: overrides.id ?? "pin-1",
    index: overrides.index ?? 1,
    kind: overrides.kind ?? "element",
    url: overrides.url ?? "http://localhost:8558/deck/?filter=open#top",
    title: overrides.title ?? "Deck — devhq",
    viewport: overrides.viewport ?? { width: 1440, height: 900, dpr: 2, scrollX: 0, scrollY: 120 },
    note: overrides.note ?? "Tighten badge padding",
    regionRect: overrides.regionRect ?? { x: 100, y: 200, width: 120, height: 32 },
    cropPngBase64: overrides.cropPngBase64 ?? null,
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    elements: overrides.elements ?? [
      {
        selector: "header.deck > button.cta",
        tag: "button",
        id: null,
        classes: ["cta"],
        role: "button",
        ariaLabel: "Launch",
        text: "Launch agent",
        outerHtml: '<button class="cta">Launch agent</button>',
        rect: { x: 100, y: 200, width: 120, height: 32 },
        computedStyles: { padding: "8px 14px" },
        reactComponents: ["DeckHeader", "LaunchButton"],
      },
    ],
  };
}

/** A fresh ledger beside the chrome-threads.db at `legacyPath`, holding its threads as `db import-chrome-threads` copies them. The caller closes it. */
function importedLedger(legacyPath: string): Database {
  const ledger = openLedger(join(dirname(legacyPath), "devhq.db"));
  importChromeThreadsFromDb(legacyPath, ledger);
  return ledger;
}

class WsProbe {
  readonly ws: WebSocket;
  readonly messages: Record<string, unknown>[] = [];
  closed = false;

  constructor(url: string, origin = EXT_ORIGIN) {
    this.ws = new WebSocket(url, { headers: { Origin: origin } } as unknown as string[]);
    this.ws.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") {
        this.messages.push(JSON.parse(ev.data) as Record<string, unknown>);
      }
    });
    this.ws.addEventListener("close", () => {
      this.closed = true;
    });
  }

  async open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((res, rej) => {
      this.ws.addEventListener("open", () => res(), { once: true });
      this.ws.addEventListener("error", () => rej(new Error("ws open failed")), { once: true });
    });
  }

  sendJson(msg: unknown): void {
    this.ws.send(JSON.stringify(msg));
  }

  async waitFor(predicate: (m: Record<string, unknown>) => boolean, fromIndex = 0): Promise<Record<string, unknown>> {
    let found: Record<string, unknown> | undefined;
    const ok = await eventually(() => {
      found = this.messages.slice(fromIndex).find(predicate);
      return found !== undefined;
    });
    expect(ok).toBe(true);
    return found!;
  }

  close(): void {
    this.ws.close();
  }
}

// ── Unit tests: URL normalization & SQLite store ────────────────────────────

describe("normalizePageKey & ChromeThreadStore", () => {
  afterEach(() => {
    cleanupTmpDirs();
  });

  test("normalizes URLs to origin + pathname without trailing slash, query, or hash and tolerates invalid URLs", () => {
    expect(normalizePageKey("http://localhost:8558")).toBe("http://localhost:8558/");
    expect(normalizePageKey("http://localhost:8558/")).toBe("http://localhost:8558/");
    expect(normalizePageKey("http://localhost:8558/deck/")).toBe("http://localhost:8558/deck");
    expect(normalizePageKey("http://LOCALHOST:8558/deck///?tab=all&sort=1#section")).toBe("http://localhost:8558/deck");
    expect(normalizePageKey("http://192.168.0.10:8169/claims/42/?view=detail#notes")).toBe("http://192.168.0.10:8169/claims/42");
    expect(normalizePageKey("not a valid url?x=1#y")).toBe("not a valid url");
    expect(normalizePageKey("")).toBe("");
  });

  test("persists threads across reopens, anchors element/region metadata, and enforces lifecycle transitions", () => {
    const dir = tmpDir();
    const dbPath = join(dir, "chrome-threads.db");
    let clock = 1_700_000_000_000;
    const store = new ChromeThreadStore({ dbPath, now: () => clock });

    // 1. Create element thread from pin (note -> first user message, scroll added to docX/docY).
    const t1 = store.createThreadFromPin(samplePin(), { sessionId: "hc:t1" });
    expect(t1.id).toMatch(/^tsk-[0-9a-f]{6}$/);
    expect(t1.pageKey).toBe("http://localhost:8558/deck");
    expect(t1.kind).toBe("element");
    expect(t1.selector).toBe("header.deck > button.cta");
    expect(t1.targetText).toBe("Launch agent");
    expect(t1.anchor.docX).toBe(100);
    expect(t1.anchor.docY).toBe(320); // 200 + scrollY 120
    expect(t1.anchor.reactComponents).toEqual(["DeckHeader", "LaunchButton"]);
    expect(t1.status).toBe("open");
    expect(t1.resolvedAt).toBeNull();
    expect(t1.messages).toHaveLength(1);
    expect(t1.messages[0]).toMatchObject({ author: "user", body: "Tighten badge padding" });

    // 2. Empty note falls back to selector summary; region pin keeps selector null.
    clock += 1_000;
    const t2 = store.createThreadFromPin(
      samplePin({
        id: "pin-2",
        index: 2,
        kind: "region",
        url: "http://localhost:8558/settings/",
        note: "   ",
        regionRect: { x: 40, y: 60, width: 200, height: 90 },
      }),
    );
    expect(t2.kind).toBe("region");
    expect(t2.selector).toBeNull();
    expect(t2.pageKey).toBe("http://localhost:8558/settings");
    expect(t2.messages[0].body).toBe("Pinned region (200×90)");

    // 3. 4-state lifecycle: open -> agent reply (default: acknowledged) -> agent reply --done (done) -> resolve -> reopen
    clock += 1_000;
    const acked = store.addReply(t1.id, { author: "agent", body: "On it — adjusting padding.", authorLabel: "claude · t1" });
    expect(acked.status).toBe("acknowledged");
    expect(acked.messages).toHaveLength(2);
    expect(acked.messages[1]).toMatchObject({ author: "agent", authorLabel: "claude · t1" });

    clock += 1_000;
    const markedDone = store.addReply(t1.id, { author: "agent", body: "Reduced padding to 4px 10px.", status: "done" });
    expect(markedDone.status).toBe("done");
    expect(markedDone.messages).toHaveLength(3);

    clock += 1_000;
    const resolved = store.resolveThread(t1.id);
    expect(resolved.status).toBe("resolved");
    expect(resolved.resolvedAt).toBe(clock);

    clock += 1_000;
    const reopenedAck = store.reopenThread(t1.id);
    expect(reopenedAck.status).toBe("acknowledged");
    expect(reopenedAck.resolvedAt).toBeNull();

    // 4. User reply transitions acknowledged/done -> open; resolve -> reopen restores open.
    clock += 1_000;
    const userFollowUp = store.addReply(t1.id, { author: "user", body: "Looks good, can we also round corners?" });
    expect(userFollowUp.status).toBe("open");
    expect(userFollowUp.messages).toHaveLength(4);

    clock += 1_000;
    store.resolveThread(t1.id);
    clock += 1_000;
    const reopenedOpen = store.reopenThread(t1.id);
    expect(reopenedOpen.status).toBe("open");

    // 5. Agent reply on a resolved thread re-surfaces it as acknowledged (or done when status: "done").
    clock += 1_000;
    store.resolveThread(t1.id);
    clock += 1_000;
    const resurfaced = store.addReply(t1.id, { author: "agent", body: "Also bumped border-radius to 4px." });
    expect(resurfaced.status).toBe("acknowledged");
    expect(resurfaced.resolvedAt).toBeNull();

    // 6. Filtering by normalized page URL and 4-state statuses (including legacy "answered" alias -> "acknowledged").
    expect(store.listThreads({ pageUrl: "http://localhost:8558/deck#other" }).map((t) => t.id)).toEqual([t1.id]);
    expect(store.listThreads({ status: "acknowledged" }).map((t) => t.id)).toEqual([t1.id]);
    expect(store.listThreads({ status: "answered" }).map((t) => t.id)).toEqual([t1.id]);
    expect(store.listThreads({ status: "open" }).map((t) => t.id)).toEqual([t2.id]);
    store.markThreadDone(t1.id, clock + 500);
    expect(store.listThreads({ status: "done" }).map((t) => t.id)).toEqual([t1.id]);
    store.resolveThread(t2.id);
    expect(store.listThreads({ status: "active" }).map((t) => t.id)).toEqual([t1.id]);
    expect(store.listThreads({ status: "resolved" }).map((t) => t.id)).toEqual([t2.id]);
    expect(store.listThreads({ includeResolved: true })).toHaveLength(2);

    // 7. Validation errors.
    expect(() => store.addReply(t1.id, { author: "agent", body: "   " })).toThrow(/cannot be empty/);
    expect(() => store.addReply("th-000000", { author: "agent", body: "hi" })).toThrow(/not found/);
    expect(() => store.markThreadDone("th-000000")).toThrow(/not found/);
    expect(() => store.resolveThread("th-000000")).toThrow(/not found/);

    store.close();

    // 8. Re-open from disk: data persists cleanly and delete cascades messages.
    const reopenedDb = new ChromeThreadStore({ dbPath });
    const loaded = reopenedDb.getThread(t1.id);
    expect(loaded).not.toBeNull();
    expect(loaded!.status).toBe("done");
    expect(loaded!.messages).toHaveLength(5);
    expect(reopenedDb.deleteThread(t1.id)).toBe(true);
    expect(reopenedDb.getThread(t1.id)).toBeNull();
    expect(reopenedDb.deleteThread(t1.id)).toBe(false);
    reopenedDb.close();
  });

  test("threads imported from a legacy v1 chrome-threads.db (open/answered/resolved) read as 4-state threads, keeping FKs & ticket_slug", () => {
    const dir = tmpDir();
    const dbPath = join(dir, "v1-chrome-threads.db");
    const anchorJson = JSON.stringify({
      selector: "button.save",
      tag: "button",
      textSnippet: "Save",
      docX: 10,
      docY: 20,
      rect: { x: 10, y: 20, width: 80, height: 30 },
      viewport: { width: 1280, height: 800, dpr: 1 },
    });

    // Seed exact legacy v1 schema with ticket_slug added via ALTER TABLE (mirroring real ~/.devhq/chrome-threads.db).
    const legacy = new Database(dbPath, { create: true });
    legacy.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        page_url TEXT NOT NULL,
        page_key TEXT NOT NULL,
        page_title TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK (kind IN ('element', 'region')),
        selector TEXT,
        target_text TEXT,
        anchor_json TEXT NOT NULL,
        session_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'resolved')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      ALTER TABLE threads ADD COLUMN ticket_slug TEXT;
      CREATE TABLE thread_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        author TEXT NOT NULL CHECK (author IN ('user', 'agent')),
        body TEXT NOT NULL,
        author_label TEXT,
        created_at INTEGER NOT NULL
      );
      INSERT INTO threads (id, page_url, page_key, page_title, kind, selector, target_text, anchor_json, session_id, status, created_at, updated_at, resolved_at, ticket_slug) VALUES
        ('th-open01', 'http://localhost:8558/chart', 'http://localhost:8558/chart', 'Chart', 'element', '#a', 'A', '${anchorJson}', 'hc:t1', 'open', 1000, 1000, NULL, 'acme-188'),
        ('th-ans002', 'http://localhost:8558/chart', 'http://localhost:8558/chart', 'Chart', 'element', '#b', 'B', '${anchorJson}', 'hc:t1', 'answered', 1100, 1200, NULL, 'acme-188'),
        ('th-res003', 'http://localhost:8558/chart', 'http://localhost:8558/chart', 'Chart', 'element', '#c', 'C', '${anchorJson}', 'hc:t1', 'resolved', 1200, 1300, 1300, 'acme-188');
      INSERT INTO thread_messages VALUES
        ('msg-1', 'th-open01', 'user', 'Fix A', NULL, 1000),
        ('msg-2', 'th-ans002', 'user', 'Fix B', NULL, 1100),
        ('msg-3', 'th-ans002', 'agent', 'Working on B', 'claude · t1', 1200),
        ('msg-4', 'th-res003', 'user', 'Fix C', NULL, 1200);
    `);
    legacy.close();

    const ledger = importedLedger(dbPath);
    const store = new ChromeThreadStore({ db: ledger });
    try {
      expect(store.getThread("th-open01")?.status).toBe("open");
      expect(store.getThread("th-open01")?.ticketSlug).toBe("acme-188");
      expect(store.getThread("th-ans002")?.status).toBe("acknowledged");
      expect(store.getThread("th-ans002")?.ticketSlug).toBe("acme-188");
      expect(store.getThread("th-ans002")?.messages).toHaveLength(2);
      expect(store.getThread("th-res003")?.status).toBe("resolved");
      expect(store.getThread("th-res003")?.resolvedAt).toBe(1300);

      // Ticket auto-promotion promotes open + acknowledged to done, leaving resolved alone.
      const promoted = store.markTicketThreadsDone("acme-188", 5000);
      expect(promoted.map((t) => t.id).sort()).toEqual(["th-ans002", "th-open01"]);
      expect(store.getThread("th-open01")?.status).toBe("done");
      expect(store.getThread("th-ans002")?.status).toBe("done");
      expect(store.getThread("th-res003")?.status).toBe("resolved");

      // FK cascade on delete works on imported rows.
      expect(store.deleteThread("th-ans002")).toBe(true);
      // Old rows were sent, and one can be queued.
      expect(store.getThread("th-open01")?.deliveryState).toBeUndefined();
      expect(store.markThreadQueued("th-open01", { prompt: "p", briefPath: null }).deliveryState).toBe("queued");

      expect(ledger.query("PRAGMA foreign_key_check;").all()).toEqual([]);
      expect(ledger.query("SELECT * FROM task_messages WHERE task_id = 'th-ans002'").all()).toEqual([]);
    } finally {
      store.close();
      ledger.close();
    }
  });

  test("queued delivery: a batch's threads share one prompt, a reply joins it, its briefs outlive the pruner, and one delivery sends it once", () => {
    const store = new ChromeThreadStore({ dbPath: ":memory:", now: () => 7_000 });
    try {
      const a = store.createThreadFromPin(samplePin({ id: "p-a", index: 1 }), { sessionId: "hc:t3" });
      const b = store.createThreadFromPin(samplePin({ id: "p-b", index: 2 }), { sessionId: "hc:t3" });
      const lone = store.createThreadFromPin(samplePin({ id: "p-c", index: 3 }), { sessionId: "hc:t3" });
      const brief = (dir: string) => join(feedbackRootDir(), dir, "feedback.md");
      expect(store.getQueuedDelivery(a.id)).toBeNull();
      expect(store.markPromptDelivered("nothing queued")).toEqual([]);

      for (const t of [a, b]) store.markThreadQueued(t.id, { prompt: "batch prompt", briefPath: brief("2026-batch"), now: 8_000 });
      store.markThreadQueued(lone.id, { prompt: "lone prompt", briefPath: brief("2026-lone") });
      expect([a, b, lone].map((t) => store.getThread(t.id)?.deliveryState)).toEqual(["queued", "queued", "queued"]);
      expect(store.getThread(a.id)?.updatedAt).toBe(8_000);
      // Captures the pruner keeps: each queued brief's directory; one outside the capture root is no directory of its.
      store.markThreadQueued(lone.id, { prompt: "outside", briefPath: "/elsewhere/feedback.md" });
      expect([...store.activeAttachmentDirs()].sort()).toEqual(["2026-batch", "2026-lone"]);

      // A reply while queued joins the batch's message, for every thread of the batch, and keeps both briefs.
      store.markThreadQueued(b.id, { prompt: "reply prompt", briefPath: brief("2026-reply") });
      const joined = "batch prompt\n\n---\n\nreply prompt";
      expect(store.getQueuedDelivery(a.id)).toEqual({ prompt: joined, briefPaths: [brief("2026-batch"), brief("2026-reply")] });
      expect(store.getQueuedDelivery(b.id)?.prompt).toBe(joined);

      // Sent as one: every thread of it is delivered, the lone one stays queued.
      expect(store.markPromptDelivered(joined).sort()).toEqual([a.id, b.id].sort());
      expect([a, b, lone].map((t) => store.getThread(t.id)?.deliveryState)).toEqual([undefined, undefined, "queued"]);
      expect(store.getQueuedDelivery(a.id)).toBeNull();
      expect([...store.activeAttachmentDirs()]).toEqual(["2026-lone"]);

      // A reply that joined while the lone prompt was being sent stays queued, alone.
      const sending = store.getQueuedDelivery(lone.id)!.prompt;
      store.markThreadQueued(lone.id, { prompt: "late reply", briefPath: null });
      expect(store.markPromptDelivered(sending)).toEqual([]);
      expect(store.getQueuedDelivery(lone.id)?.prompt).toBe("late reply");
    } finally {
      store.close();
    }
  });

  test("imports legacy threads DBs without ticket_slug, smart-inherits on same pageKey+selector, links/unlinks, and filters by ticketSlug", () => {
    const dir = tmpDir();
    const dbPath = join(dir, "legacy-chrome-threads.db");

    // 1. Seed a legacy DB created before `ticket_slug` existed.
    const legacy = new Database(dbPath, { create: true });
    legacy.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        page_url TEXT NOT NULL,
        page_key TEXT NOT NULL,
        page_title TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK (kind IN ('element', 'region')),
        selector TEXT,
        target_text TEXT,
        anchor_json TEXT NOT NULL,
        session_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'resolved')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE TABLE thread_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        author TEXT NOT NULL CHECK (author IN ('user', 'agent')),
        body TEXT NOT NULL,
        author_label TEXT,
        created_at INTEGER NOT NULL
      );
      INSERT INTO threads VALUES (
        'th-legacy1', 'http://localhost:8558/chart', 'http://localhost:8558/chart', 'Chart',
        'element', 'button.save', 'Save', '{"selector":"button.save","tag":"button","textSnippet":"Save","docX":10,"docY":20,"rect":{"x":10,"y":20,"width":80,"height":30},"viewport":{"width":1280,"height":800,"dpr":1}}',
        'hc:t1', 'open', 1000, 1000, NULL
      );
      INSERT INTO thread_messages VALUES ('msg-1', 'th-legacy1', 'user', 'Fix save button', NULL, 1000);
    `);
    legacy.close();

    // 2. Importing it reads its missing `ticket_slug` as none, losing no rows.
    let clock = 2_000;
    const ledger = importedLedger(dbPath);
    const store = new ChromeThreadStore({ db: ledger, now: () => clock });
    try {
      const migrated = store.getThread("th-legacy1")!;
      expect(migrated.ticketSlug).toBeNull();

      // Link legacy thread to a ticket.
      clock += 100;
      const linked = store.linkThreadToTicket("th-legacy1", "acme-177");
      expect(linked.ticketSlug).toBe("acme-177");

      // 3. Repeat annotation on same pageKey + same selector auto-inherits `acme-177`!
      clock += 100;
      const inherited = store.createThreadFromPin(
        samplePin({
          id: "pin-repeat",
          url: "http://localhost:8558/chart?view=board",
          elements: [{ ...samplePin().elements[0], selector: "button.save" }],
        }),
      );
      expect(inherited.ticketSlug).toBe("acme-177");

      // 4. Explicit ticketSlug overrides sibling inheritance.
      clock += 100;
      const explicit = store.createThreadFromPin(
        samplePin({
          id: "pin-explicit",
          url: "http://localhost:8558/chart",
          elements: [{ ...samplePin().elements[0], selector: "button.save" }],
        }),
        { ticketSlug: "acme-200" },
      );
      expect(explicit.ticketSlug).toBe("acme-200");

      // 5. Region pins (selector === null) do NOT falsely inherit from element threads.
      clock += 100;
      const region = store.createThreadFromPin(
        samplePin({ id: "pin-region", kind: "region", url: "http://localhost:8558/chart" }),
      );
      expect(region.ticketSlug).toBeNull();

      // 6. Resolved threads do NOT pass on their ticketSlug.
      store.resolveThread("th-legacy1");
      store.resolveThread(inherited.id);
      store.resolveThread(explicit.id);
      clock += 100;
      const freshAfterResolve = store.createThreadFromPin(
        samplePin({
          id: "pin-after-resolve",
          url: "http://localhost:8558/chart",
          elements: [{ ...samplePin().elements[0], selector: "button.save" }],
        }),
      );
      expect(freshAfterResolve.ticketSlug).toBeNull();

      // 7. Filter by ticketSlug and unlink cleanly.
      expect(store.listThreads({ ticketSlug: "acme-177", includeResolved: true }).map((t) => t.id).sort()).toEqual(
        ["th-legacy1", inherited.id].sort(),
      );
      expect(store.listThreads({ ticketSlug: "acme-200", includeResolved: true }).map((t) => t.id)).toEqual([explicit.id]);
      const unlinked = store.linkThreadToTicket(explicit.id, null);
      expect(unlinked.ticketSlug).toBeNull();
      expect(store.listThreads({ ticketSlug: "acme-200", includeResolved: true })).toEqual([]);

      // Each thread put on a ticket went last among its tasks; relinking to the same ticket keeps its place.
      store.linkThreadToTicket(inherited.id, "acme-177");
      const positions = (slug: string | null) =>
        ledger.query("SELECT id FROM tasks WHERE ticket_slug IS ? ORDER BY position").all(slug).map((r) => (r as { id: string }).id);
      expect(positions("acme-177")).toEqual(["th-legacy1", inherited.id]);
      expect(positions(null)).toEqual([region.id, freshAfterResolve.id, explicit.id]);
    } finally {
      store.close();
      ledger.close();
    }
  });

  test("threads imported from a legacy v2 chrome-threads.db (without 'note' in kind CHECK) keep all rows & FKs, beside new note threads", () => {
    const dir = tmpDir();
    const dbPath = join(dir, "v2-no-note.db");
    const anchorJson = JSON.stringify({
      selector: ".deck-header",
      tag: "header",
      textSnippet: "Deck",
      docX: 12,
      docY: 24,
      rect: { x: 12, y: 24, width: 200, height: 40 },
      viewport: { width: 1280, height: 800, dpr: 1 },
    });

    // Exact v2 schema (4-state status, but kind CHECK only has 'element' and 'region' — no 'note').
    const legacyV2 = new Database(dbPath, { create: true });
    legacyV2.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        page_url TEXT NOT NULL,
        page_key TEXT NOT NULL,
        page_title TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK (kind IN ('element', 'region')),
        selector TEXT,
        target_text TEXT,
        anchor_json TEXT NOT NULL,
        session_id TEXT,
        ticket_slug TEXT,
        status TEXT NOT NULL CHECK (status IN ('open', 'acknowledged', 'done', 'resolved')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE TABLE thread_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        author TEXT NOT NULL CHECK (author IN ('user', 'agent')),
        body TEXT NOT NULL,
        author_label TEXT,
        created_at INTEGER NOT NULL
      );
      INSERT INTO threads VALUES
        ('th-v2pin', 'http://localhost:8558/', 'http://localhost:8558/', 'Deck', 'element', '.deck-header', 'Deck', '${anchorJson}', 'hc:t1', 'acme-192', 'acknowledged', 1000, 1200, NULL);
      INSERT INTO thread_messages VALUES
        ('msg-v2-1', 'th-v2pin', 'user', 'Check Option A', NULL, 1000),
        ('msg-v2-2', 'th-v2pin', 'agent', 'On it!', 'devhq orchestrator', 1200);
    `);
    legacyV2.close();

    const ledger = importedLedger(dbPath);
    const store = new ChromeThreadStore({ db: ledger, now: () => 5000 });
    try {
      const existing = store.getThread("th-v2pin");
      expect(existing).not.toBeNull();
      expect(existing!.status).toBe("acknowledged");
      expect(existing!.ticketSlug).toBe("acme-192");
      expect(existing!.messages).toHaveLength(2);

      const note = store.createThread({
        body: "Track chat-reported terminal glitch",
        pageUrl: "http://localhost:8558/",
        ticketSlug: "acme-194",
        reply: "Investigating now.",
        replyAuthorLabel: "devhq orchestrator",
      });
      expect(note.kind).toBe("note");
      expect(note.status).toBe("acknowledged");
      expect(note.messages).toHaveLength(2);
      expect(store.getThread(note.id)?.kind).toBe("note");
      expect(store.getThread("th-v2pin")?.messages).toHaveLength(2);
      expect(ledger.query("PRAGMA foreign_key_check;").all()).toEqual([]);
    } finally {
      store.close();
      ledger.close();
    }
  });

  test("a store on devhq.db: tasks rows and titles, plain tasks never shown as threads, and close() leaves getDb()'s connection open", () => {
    setDbPath(join(tmpDir(), "devhq.db"));
    try {
      let clock = 3_000_000;
      const store = new ChromeThreadStore({ now: () => (clock += 1_000) });
      const pinned = store.createThreadFromPin(samplePin({ note: "  Tighten\n badge   padding " }), { ticketSlug: "acme-1" });
      const agentNote = store.createThread({ body: "Agent saw a glitch", author: "agent", ticketSlug: "acme-1" });
      const plain = createTask({ ticketSlug: "acme-1", title: "A step of the agent's plan", source: "agent", validateTicket: false });
      store.close();

      // Rows in devhq.db's tasks: a title from the first message, the source, the place on its ticket, and task statuses.
      expect(getDb().query("SELECT id, title, source, kind, status, position FROM tasks ORDER BY position").all()).toEqual([
        { id: pinned.id, title: "Tighten badge padding", source: "human", kind: "element", status: "todo", position: 0 },
        { id: agentNote.id, title: "Agent saw a glitch", source: "agent", kind: "note", status: "todo", position: 1 },
        { id: plain.id, title: "A step of the agent's plan", source: "agent", kind: "task", status: "todo", position: 2 },
      ]);
      expect(pinned.messages[0]!.id).toMatch(/^tmsg-[0-9a-f]{8}$/);

      // A plain task is no thread: not listed, not found, not changed.
      const reader = new ChromeThreadStore();
      expect(reader.listThreads({ status: "all" }).map((t) => t.id).sort()).toEqual([pinned.id, agentNote.id].sort());
      expect(reader.getThread(plain.id)).toBeNull();
      expect(() => reader.resolveThread(plain.id)).toThrow(/not found/);
      expect(() => reader.addReply(plain.id, { author: "agent", body: "hi" })).toThrow(/not found/);
      expect(reader.deleteThread(plain.id)).toBe(false);
      expect(reader.markTicketThreadsDone("acme-1").map((t) => t.id).sort()).toEqual([pinned.id, agentNote.id].sort());
      expect(getTask(plain.id)?.status).toBe("todo");
      expect(getDb().query("SELECT status FROM tasks WHERE id = ?").get(pinned.id)).toEqual({ status: "review" });
    } finally {
      resetDbPath();
    }
  });

  test("createThread creates note threads (with/without atomic reply) and addReply supports standalone user & atomic userReply+agent replies", () => {
    let clock = 2_000_000;
    const store = new ChromeThreadStore({ dbPath: ":memory:", now: () => clock });
    try {
      // 1. Standalone note thread without reply -> defaults to user / "via terminal" / status "open".
      const openNote = store.createThread({
        body: "Chart filter bar flickers on mobile",
        pageUrl: "http://192.168.0.10:8558/chart?tab=all#top",
        ticketSlug: "acme-194",
      });
      expect(openNote.kind).toBe("note");
      expect(openNote.selector).toBeNull();
      expect(openNote.targetText).toBeNull();
      expect(openNote.pageUrl).toBe("http://192.168.0.10:8558/chart?tab=all#top");
      expect(openNote.pageKey).toBe("http://192.168.0.10:8558/chart");
      expect(openNote.status).toBe("open");
      expect(openNote.ticketSlug).toBe("acme-194");
      expect(openNote.messages).toHaveLength(1);
      expect(openNote.messages[0]).toMatchObject({
        author: "user",
        body: "Chart filter bar flickers on mobile",
        authorLabel: "via terminal",
        createdAt: 2_000_000,
      });

      // 2. Global note thread with immediate atomic agent reply -> status "acknowledged", ts + ts+1.
      clock = 2_005_000;
      const ackedGlobal = store.createThread({
        body: "Add CLI for note threads",
        reply: "Acknowledged — shipping under acme-194.",
        replyAuthorLabel: "devhq orchestrator",
        ticketSlug: "acme-194",
      });
      expect(ackedGlobal.kind).toBe("note");
      expect(ackedGlobal.pageUrl).toBe("");
      expect(ackedGlobal.pageKey).toBe("");
      expect(ackedGlobal.status).toBe("acknowledged");
      expect(ackedGlobal.createdAt).toBe(2_005_000);
      expect(ackedGlobal.updatedAt).toBe(2_005_001);
      expect(ackedGlobal.messages).toHaveLength(2);
      expect(ackedGlobal.messages[0]).toMatchObject({
        author: "user",
        authorLabel: "via terminal",
        createdAt: 2_005_000,
      });
      expect(ackedGlobal.messages[1]).toMatchObject({
        author: "agent",
        body: "Acknowledged — shipping under acme-194.",
        authorLabel: "devhq orchestrator",
        createdAt: 2_005_001,
      });

      // 3. Standalone user terminal reply (--as user) preserves authorLabel ("via terminal"), reopens resolved thread -> open.
      store.resolveThread(openNote.id, 2_006_000);
      expect(store.getThread(openNote.id)?.status).toBe("resolved");
      clock = 2_007_000;
      const userTermReply = store.addReply(openNote.id, {
        author: "user",
        body: "Go with option A",
        authorLabel: "via terminal",
      });
      expect(userTermReply.status).toBe("open");
      expect(userTermReply.resolvedAt).toBeNull();
      expect(userTermReply.messages).toHaveLength(2);
      expect(userTermReply.messages[1]).toMatchObject({
        author: "user",
        body: "Go with option A",
        authorLabel: "via terminal",
        createdAt: 2_007_000,
      });

      // 4. Atomic userReply + agent reply in one transaction (ts & ts + 1, updates status + ticketSlug).
      clock = 2_008_000;
      const atomicBoth = store.addReply(openNote.id, {
        author: "agent",
        body: "Implemented Option A and verified.",
        authorLabel: "devhq orchestrator",
        userReply: "Looks good, ship Option A!",
        ticketSlug: "acme-199",
        status: "done",
      });
      expect(atomicBoth.status).toBe("done");
      expect(atomicBoth.ticketSlug).toBe("acme-199");
      expect(atomicBoth.updatedAt).toBe(2_008_001);
      expect(atomicBoth.messages).toHaveLength(4);
      expect(atomicBoth.messages[2]).toMatchObject({
        author: "user",
        body: "Looks good, ship Option A!",
        authorLabel: "via terminal",
        createdAt: 2_008_000,
      });
      expect(atomicBoth.messages[3]).toMatchObject({
        author: "agent",
        body: "Implemented Option A and verified.",
        authorLabel: "devhq orchestrator",
        createdAt: 2_008_001,
      });

      // 5. Validation: empty body refused.
      expect(() => store.createThread({ body: "   " })).toThrow(/cannot be empty/);
    } finally {
      store.close();
    }
  });
});

// ── Unit tests: pure extension thread helpers & security boundaries ─────────

describe("extension thread formatting & security boundaries", () => {
  test("formats target labels, headlines, deterministic #N pin indices, 4-state sorting (done > acknowledged > open), and clamps floating cards", () => {
    const store = new ChromeThreadStore({ dbPath: ":memory:" });
    try {
      const openThread = store.createThreadFromPin(samplePin({ id: "p1", url: "http://localhost:8558/deck", note: "Tighten badge padding" }), { now: 1_000_000 });
      const ackThread = store.createThreadFromPin(
        samplePin({ id: "p2", url: "http://localhost:8558/deck", note: "Fix align" }),
        { now: 1_000_500 },
      );
      store.addReply(ackThread.id, { author: "agent", body: "Looking at alignment.", now: 1_001_000 });
      const doneThread = store.createThreadFromPin(
        samplePin({ id: "p2b", url: "http://localhost:8558/deck", note: "Swap icon color" }),
        { now: 1_000_750 },
      );
      store.addReply(doneThread.id, { author: "agent", body: "Swapped to teal!", status: "done", now: 1_000_900 });
      const resolvedOnDeck = store.createThreadFromPin(
        samplePin({ id: "p2c", url: "http://localhost:8558/deck", note: "Already resolved" }),
        { now: 999_000 },
      );
      store.resolveThread(resolvedOnDeck.id, 999_500);
      const otherPage = store.createThreadFromPin(
        samplePin({ id: "p3", kind: "region", url: "http://localhost:8558/settings", regionRect: { x: 10, y: 10, width: 80, height: 40 } }),
        { now: 1_002_000 },
      );

      const all = store.listThreads({ includeResolved: true });
      expect(threadTargetLabel(openThread)).toBe("<LaunchButton> header.deck > button.cta");
      expect(threadTargetLabel(otherPage)).toBe("Region (80×40)");
      expect(threadHeadline(ackThread)).toBe("Fix align");
      expect(threadStatusLabel("open")).toBe("Open");
      expect(threadStatusLabel("acknowledged")).toBe("In progress");
      expect(threadStatusLabel("done")).toBe("Ready");
      expect(threadStatusLabel("resolved")).toBe("Resolved");
      expect(threadPagePath(otherPage)).toBe("/settings");
      expect(formatRelativeTime(1_000_000, 1_010_000)).toBe("just now");
      expect(formatRelativeTime(1_000_000, 1_000_000 + 5 * 60_000)).toBe("5m ago");
      expect(formatRelativeTime(1_000_000, 1_000_000 + 3 * 3_600_000)).toBe("3h ago");

      // Deterministic 1-based #1, #2, #3 strictly by createdAt ASC, id ASC (excludes resolved & other pages, never reshuffles on reply/status!).
      const pinMap = pageThreadIndexMap(all, "http://localhost:8558/deck?x=1#h");
      expect(pinMap.get(openThread.id)).toBe(1); // createdAt 1_000_000
      expect(pinMap.get(ackThread.id)).toBe(2); // createdAt 1_000_500
      expect(pinMap.get(doneThread.id)).toBe(3); // createdAt 1_000_750
      expect(pinMap.has(resolvedOnDeck.id)).toBe(false);
      expect(pinMap.has(otherPage.id)).toBe(false);

      // Active threads on /deck only.
      const onDeck = activeThreadsForPage(all, "http://localhost:8558/deck?x=1#h");
      expect(onDeck.map((t) => t.id).sort()).toEqual([openThread.id, ackThread.id, doneThread.id].sort());

      // Active sorting: Ready (`done`) first, then In progress (`acknowledged`), then Open (`updatedAt DESC`).
      const sortedAll = filterThreadsForPanel(all, {
        statusFilter: "active",
        scopeFilter: "all",
        activePageUrl: "http://localhost:8558/deck",
      });
      expect(sortedAll.map((t) => t.id)).toEqual([doneThread.id, ackThread.id, otherPage.id, openThread.id]);

      // Card placement prefers right of the pin pill, flips left near right edge, and clamps inside viewport.
      expect(clampFloatingCard({ x: 100, y: 176, width: 34, height: 24 }, { width: 320, height: 200 }, { width: 1200, height: 800 })).toEqual({
        left: 144,
        top: 176,
      });
      const nearRight = clampFloatingCard({ x: 1100, y: 736, width: 34, height: 24 }, { width: 320, height: 240 }, { width: 1200, height: 800 });
      expect(nearRight.left + 320).toBeLessThanOrEqual(1100);
      expect(nearRight.top + 240).toBeLessThanOrEqual(800 - 12);

      // Overlapping pins on the same/adjacent anchor fan leftward one pill-width apart along the target's top edge.
      const fanned = declusterMarkerPositions(
        [
          { id: "a", x: 473, y: 591 },
          { id: "b", x: 474, y: 592 },
          { id: "c", x: 474, y: 592 },
        ],
        1200,
      );
      expect(fanned.map((p) => [p.x, p.y])).toEqual([
        [473, 591],
        [435, 592],
        [397, 592],
      ]);
      // Near the left edge wraps to a lower row at the original corner instead of overflowing off-screen.
      const wrapped = declusterMarkerPositions(
        [
          { id: "a", x: 30, y: 40 },
          { id: "b", x: 30, y: 40 },
        ],
        400,
      );
      expect(wrapped[0]).toEqual({ id: "a", x: 30, y: 40 });
      expect(wrapped[1]).toEqual({ id: "b", x: 30, y: 68 });
    } finally {
      store.close();
    }
  });

  test("scopes threads & Row 2 badge per origin across Page / App / All and resets global scope on cross-origin switch", () => {
    expect(threadOrigin("http://192.168.0.10:8558/chart/view/1")).toBe("http://192.168.0.10:8558");
    expect(threadOrigin("http://LOCALHOST:8558/deck/?a=1#h")).toBe("http://localhost:8558");
    expect(threadOrigin("http://[::1]:8169/claims")).toBe("http://[::1]:8169");
    expect(threadOrigin("not-a-url")).toBe("");
    expect(threadOrigin("about:blank")).toBe("");
    expect(threadOrigin("")).toBe("");
    expect(threadOrigin(null)).toBe("");

    const store = new ChromeThreadStore({ dbPath: ":memory:" });
    try {
      const devhqView = store.createThreadFromPin(
        samplePin({ id: "p1", url: "http://192.168.0.10:8558/chart/view/1", note: "Fix filter bar" }),
        { now: 1_000_000 },
      );
      store.addReply(devhqView.id, { author: "agent", body: "Done!", status: "done", now: 1_000_500 });

      const devhqChart = store.createThreadFromPin(
        samplePin({ id: "p2", url: "http://192.168.0.10:8558/chart", note: "Tighten card gap" }),
        { now: 1_001_000 },
      );
      store.addReply(devhqChart.id, { author: "agent", body: "Investigating gap", now: 1_001_200 });

      const devhqRootResolved = store.createThreadFromPin(
        samplePin({ id: "p3", url: "http://192.168.0.10:8558/", note: "Old root tweak" }),
        { now: 1_001_500 },
      );
      store.resolveThread(devhqRootResolved.id, 1_002_000);

      const payrollDash = store.createThreadFromPin(
        samplePin({ id: "p4", url: "http://192.168.0.10:8169/dashboard", note: "Header overlap" }),
        { now: 1_003_000 },
      );

      const all = store.listThreads({ includeResolved: true });

      expect(threadPagePath(devhqView)).toBe("/chart/view/1");
      expect(threadPagePath(devhqView, true)).toBe("192.168.0.10:8558/chart/view/1");

      // Scope = "page": only the exact active route.
      expect(
        filterThreadsForPanel(all, {
          statusFilter: "active",
          scopeFilter: "page",
          activePageUrl: "http://192.168.0.10:8558/chart/view/1",
        }).map((t) => t.id),
      ).toEqual([devhqView.id]);

      // Scope = "app": all routes in :8558 (answered first), zero bleed from :8169!
      expect(
        filterThreadsForPanel(all, {
          statusFilter: "active",
          scopeFilter: "app",
          activePageUrl: "http://192.168.0.10:8558/",
        }).map((t) => t.id),
      ).toEqual([devhqView.id, devhqChart.id]);

      // Scope = "app" on :8169 returns only :8169 threads.
      expect(
        filterThreadsForPanel(all, {
          statusFilter: "active",
          scopeFilter: "app",
          activePageUrl: "http://192.168.0.10:8169/claims/42",
        }).map((t) => t.id),
      ).toEqual([payrollDash.id]);

      // Scope = "app" on an origin with zero threads returns [].
      expect(
        filterThreadsForPanel(all, {
          statusFilter: "active",
          scopeFilter: "app",
          activePageUrl: "http://192.168.0.10:3000/",
        }),
      ).toEqual([]);

      // Scope = "all" includes every origin: done first, then acknowledged, then open.
      expect(
        filterThreadsForPanel(all, {
          statusFilter: "active",
          scopeFilter: "all",
          activePageUrl: "http://192.168.0.10:8558/chart/view/1",
        }).map((t) => t.id),
      ).toEqual([devhqView.id, devhqChart.id, payrollDash.id]);

      // Resolved count/filter stays scoped to active app too.
      expect(filterThreadsByScope(all, "app", "http://192.168.0.10:8558/chart").map((t) => t.id).sort()).toEqual(
        [devhqView.id, devhqChart.id, devhqRootResolved.id].sort(),
      );
      expect(
        filterThreadsForPanel(all, {
          statusFilter: "resolved",
          scopeFilter: "app",
          activePageUrl: "http://192.168.0.10:8169/dashboard",
        }),
      ).toEqual([]);

      // Row 2 badge summary: scoped to active app on local tabs, global on non-local tabs.
      // Pulsing dot triggers strictly on `badgeDoneCount > 0` (Ready for verification), not acknowledged!
      expect(summarizeThreadBadge(all, "http://192.168.0.10:8558/chart/view/1")).toEqual({
        badgeCount: 2,
        badgeDoneCount: 1,
        badgeAcknowledgedCount: 1,
        pageActiveCount: 1,
        appActiveCount: 2,
        allActiveCount: 3,
        allDoneCount: 1,
        allAcknowledgedCount: 1,
        scopedToApp: true,
      });
      expect(summarizeThreadBadge(all, "http://192.168.0.10:8169/dashboard")).toEqual({
        badgeCount: 1,
        badgeDoneCount: 0,
        badgeAcknowledgedCount: 0,
        pageActiveCount: 1,
        appActiveCount: 1,
        allActiveCount: 3,
        allDoneCount: 1,
        allAcknowledgedCount: 1,
        scopedToApp: true,
      });
      expect(summarizeThreadBadge(all, "http://192.168.0.10:3000/")).toEqual({
        badgeCount: 0,
        badgeDoneCount: 0,
        badgeAcknowledgedCount: 0,
        pageActiveCount: 0,
        appActiveCount: 0,
        allActiveCount: 3,
        allDoneCount: 1,
        allAcknowledgedCount: 1,
        scopedToApp: true,
      });
      expect(summarizeThreadBadge(all, null)).toEqual({
        badgeCount: 3,
        badgeDoneCount: 1,
        badgeAcknowledgedCount: 1,
        pageActiveCount: 0,
        appActiveCount: 0,
        allActiveCount: 3,
        allDoneCount: 1,
        allAcknowledgedCount: 1,
        scopedToApp: false,
      });

    } finally {
      store.close();
    }
  });

  test("enforces panel-only trust boundary for thread replies and preserves no-resize overlay", () => {
    const contentSrc = readFileSync(resolve(ROOT, "extension/src/content.ts"), "utf8");
    expect(contentSrc).not.toContain("THREAD_REPLY");
    expect(contentSrc).not.toContain("thread.reply");
    expect(contentSrc).toContain("THREAD_OPEN_PANEL");
    expect(contentSrc).toContain("THREAD_RESOLVE");

    const bgSrc = readFileSync(resolve(ROOT, "extension/src/background.ts"), "utf8");
    expect(bgSrc.match(/replyToThreadFromPanel\(/g)?.length ?? 0).toBe(2); // definition + Side Panel THREAD_REPLY case
    expect(bgSrc.indexOf("replyToThreadFromPanel(msg)")).toBeGreaterThan(bgSrc.indexOf("chrome.runtime.onConnect"));
  });
});

// ── End-to-end tests: Live WS bridge, CLI & MCP ─────────────────────────────

describe("Chrome Canvas Annotation Threads end-to-end (Bridge WS + CLI + MCP)", () => {
  let savedDevhqHome: string | undefined;
  let home: string;
  let wsDir: string;
  let testTicketSlug: string;
  let standins: Standins;
  let web: WebContext | null = null;
  let server: ReturnType<typeof startServer> | null = null;
  let token: string;

  beforeEach(() => {
    savedDevhqHome = process.env.DEVHQ_HOME;
    home = tmpDir();
    process.env.DEVHQ_HOME = home;
    mkdirSync(join(home, ".devhq"), { recursive: true });
    setDbPath(join(home, ".devhq", "devhq.db"));
    setUserConfigPath(join(home, ".devhq", "config.yaml"));
    setLogPath(join(home, ".devhq", "logs"));
    token = ensureChromeToken();

    wsDir = join(home, "ws", "demo");
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(
      join(wsDir, "devhq.yaml"),
      `project:\n  name: app\n  workspaces_dir: ${join(home, "ws")}\n  base_branch: main\n  max_workspaces: 5\n`,
    );
    registerProject("app", join(home, "repo"));
    const ticket = createTicket({ project: "app", title: "Annotation threads" });
    testTicketSlug = ticket.slug;
    registerWorkspace("app", join(home, "repo"), {
      dir: wsDir,
      branch: "demo",
      index: 0,
      created_at: new Date().toISOString(),
      ticket_id: ticket.id,
    });
    const ws = getWorkspaceByDir(wsDir)!;
    createRun({
      ticket_id: ticket.id,
      workspace_uid: ws.uid,
      project: "app",
      folder: wsDir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t1",
      launch_id: "L-threads",
      trust: "ask",
      started_by: "you",
    });

    const hcFixture: HcFixture = {
      terminals: [
        { address: "t1", argv: ["env", "--", "claude"], cwd: wsDir, status: { state: "idle", app: "claude-code" }, labels: { "devhq.run": "L-threads" } },
        { address: "t3", argv: ["env", "--", "claude"], cwd: "/ws/blocked", status: { state: "blocked", kind: "permission", app: "claude-code", msg: "Approve?" } },
      ],
      screens: { t1: "> ready\n", t3: "Approve?\n" },
    };
    standins = makeStandins({ hc: hcFixture });
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    web = webContext({
      backends: { hc, tmux: { ...hc, id: "tmux", attach: undefined } },
      openTranscripts: () => null,
      tidy: { doctor: () => [] },
      supervising: true,
      regions: regionsNow,
    });
    server = startServer(0, "127.0.0.1", () => web!);
    writeServeInfo({ pid: process.pid, host: "127.0.0.1", port: server.port!, startedAt: Date.now() });
  });

  afterEach(() => {
    clearServeInfo(process.pid);
    server?.stop(true);
    server = null;
    web?.stop();
    web = null;
    resetDbPath();
    resetUserConfigPath();
    resetLogPath();
    if (savedDevhqHome === undefined) delete process.env.DEVHQ_HOME;
    else process.env.DEVHQ_HOME = savedDevhqHome;
    cleanupTmpDirs();
  });

  async function runCli(args: string[], extraEnv: Record<string, string> = {}, stdinText?: string) {
    const proc = Bun.spawn([process.execPath, "run", ENTRY, ...args], {
      stdin: stdinText !== undefined ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: home, DEVHQ_HOME: home, ...extraEnv },
    });
    if (stdinText !== undefined && proc.stdin && typeof proc.stdin !== "number") {
      proc.stdin.write(stdinText);
      await proc.stdin.end();
    }
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, code };
  }

  async function talkMcp(messages: unknown[], extraEnv: Record<string, string> = {}) {
    const proc = Bun.spawn([process.execPath, "run", ENTRY, "mcp", wsDir], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: home, DEVHQ_HOME: home, ...extraEnv },
    });
    for (const m of messages) proc.stdin.write(`${JSON.stringify(m)}\n`);
    await proc.stdin.end();
    const [out, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const replies = out
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as { id?: unknown; result?: Record<string, any> });
    return { replies, stderr, code };
  }

  test("feedback.send creates threads + labels feedback.md, Side Panel reply uses single hc.send, agent reply pushes live via CLI & MCP", async () => {
    const ext = new WsProbe(`ws://127.0.0.1:${server!.port}/chrome/ws`);
    await ext.open();
    ext.sendJson({ type: "hello", token, version: 1, extensionId: "cccccccccccccccccccccccccccccccc" });
    const welcome = await ext.waitFor((m) => m.type === "welcome");
    expect(welcome.threads).toEqual([]);
    const t1SessionKey = (welcome.sessions as { key: string; hcAddress: string }[]).find((s) => s.hcAddress === "t1")!.key;
    const t3SessionKey = (welcome.sessions as { key: string; hcAddress: string }[]).find((s) => s.hcAddress === "t3")!.key;

    try {
      // 1. A note with no pin to a blocked session has nowhere to wait: refused, nothing filed.
      ext.sendJson({
        type: "feedback.send",
        requestId: "fb-blocked-bare",
        batch: {
          id: "b-blocked-bare",
          sessionKey: t3SessionKey,
          tabId: 1,
          url: "http://localhost:8558/deck",
          title: "Deck",
          viewport: { width: 1440, height: 900, dpr: 2 },
          message: "Check header",
          pins: [],
        },
      });
      const bareRes = await ext.waitFor((m) => m.type === "feedback.result" && m.requestId === "fb-blocked-bare");
      expect(bareRes.status).toBe("blocked");
      expect(web!.chrome.listThreads({ includeResolved: true })).toHaveLength(0);

      // A pinned one is saved and queued, never sent past the prompt (#48).
      ext.sendJson({
        type: "feedback.send",
        requestId: "fb-blocked",
        batch: {
          id: "b-blocked",
          sessionKey: t3SessionKey,
          tabId: 1,
          url: "http://localhost:8558/deck",
          title: "Deck",
          viewport: { width: 1440, height: 900, dpr: 2 },
          message: "Check header",
          pins: [samplePin()],
        },
      });
      const blockedRes = await ext.waitFor((m) => m.type === "feedback.result" && m.requestId === "fb-blocked");
      expect(blockedRes.status).toBe("queued");
      const queued = web!.chrome.listThreads({ includeResolved: true });
      expect(queued.map((t) => t.deliveryState)).toEqual(["queued"]);
      expect(blockedRes.threadIds).toEqual([queued[0].id]);
      expect(standins.calls("hc").filter((c) => c.to === "t3" && typeof c.sent === "string")).toHaveLength(0);
      // Out of the way of what follows, which counts threads from none.
      web!.chrome.deleteThread(queued[0].id);

      // 2. Sending feedback with a pin to live session t1 auto-creates a thread, labels feedback.md, and broadcasts threads.updated.
      const idxBeforeSend = ext.messages.length;
      ext.sendJson({
        type: "feedback.send",
        requestId: "fb-1",
        batch: {
          id: "b-1",
          sessionKey: t1SessionKey,
          tabId: 1,
          url: "http://localhost:8558/deck?view=all#top",
          title: "Deck",
          viewport: { width: 1440, height: 900, dpr: 2 },
          message: "Polish the top header",
          viewportPngBase64: VALID_PNG_BASE64,
          pins: [samplePin()],
        },
      });
      const fbRes = await ext.waitFor((m) => m.type === "feedback.result" && m.requestId === "fb-1", idxBeforeSend);
      expect(fbRes.status).toBe("sent");
      const threadIds = fbRes.threadIds as string[];
      expect(threadIds).toHaveLength(1);
      const threadId = threadIds[0];
      expect(threadId).toMatch(/^tsk-[0-9a-f]{6}$/);

      // feedback.md has Thread ID + immediate reply CLI/MCP instructions, and names the ticket its pins are tasks of (acme-227).
      const briefPath = fbRes.briefPath as string;
      expect(existsSync(briefPath)).toBe(true);
      const md = readFileSync(briefPath, "utf8");
      expect(md).toContain(`Thread ID: ${threadId}`);
      expect(md).toContain("- **Ticket:** `devhq-1` (each annotated item below is a task under it)");
      expect(md).toContain('devhq chrome reply <thread-id> "<your reply>"` (or use the `browser_reply` MCP tool); each thread is already a task of `devhq-1`.');
      expect(md).not.toContain("--ticket <slug>");

      // Thread created against ticket-bound session t1 auto-inherited its ticketSlug!
      const pushed1 = await ext.waitFor(
        (m) =>
          m.type === "threads.updated" &&
          Array.isArray(m.threads) &&
          (m.threads as AnnotationThread[]).some((t) => t.id === threadId && t.status === "open"),
        idxBeforeSend,
      );
      const createdThread = (pushed1.threads as AnnotationThread[]).find((t) => t.id === threadId)!;
      expect(createdThread.id).toBe(threadId);
      expect(createdThread.ticketSlug).toBe(testTicketSlug);
      const sessionTicketSlug = createdThread.ticketSlug!;
      expect(standins.calls("hc").filter((c) => c.to === "t1" && typeof c.sent === "string")).toHaveLength(1);
      expect(String(standins.calls("hc").filter((c) => c.to === "t1" && typeof c.sent === "string")[0].sent)).toContain(
        `devhq chrome reply ${threadId}`,
      );

      // 3. Agent replies via MCP `browser_reply` -> transitions to acknowledged by default (and done with status: "done"), syncs live to Chrome, ZERO hc.send()!
      const env = { DEVHQ_LAUNCH_ID: "L-threads", HC_TERMINAL_ID: "t1" };
      const INIT = { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
      const call = (id: number, name: string, args: Record<string, unknown> = {}) => ({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      });

      const mcpList = await talkMcp(
        [INIT, call(1, "browser_threads", { url: "http://localhost:8558/deck", ticketSlug: sessionTicketSlug })],
        env,
      );
      expect(mcpList.code).toBe(0);
      const listPayload = JSON.parse(mcpList.replies.find((r) => r.id === 1)!.result!.content[0].text);
      expect(listPayload).toMatchObject({ ok: true, counts: { open: 1, acknowledged: 0, done: 0, resolved: 0, total: 1 } });
      expect(listPayload.threads[0].id).toBe(threadId);

      const idxBeforeAgentReply = ext.messages.length;
      const mcpReply = await talkMcp(
        [INIT, call(2, "browser_reply", { threadId, message: "Tightened badge padding to 2px 6px.", ticketSlug: "acme-99" })],
        env,
      );
      expect(mcpReply.code).toBe(0);
      const replyPayload = JSON.parse(mcpReply.replies.find((r) => r.id === 2)!.result!.content[0].text);
      expect(replyPayload).toMatchObject({
        ok: true,
        syncedToBrowser: true,
        thread: { id: threadId, status: "acknowledged", ticketSlug: "acme-99" },
      });

      const pushedAck = await ext.waitFor(
        (m) =>
          m.type === "threads.updated" &&
          (m.threads as AnnotationThread[]).some((t) => t.id === threadId && t.status === "acknowledged" && t.messages.length === 2),
        idxBeforeAgentReply,
      );
      expect((pushedAck.threads as AnnotationThread[])[0].messages[1].author).toBe("agent");

      // MCP `browser_reply` with `status: "done"` transitions to `done` (Ready) cleanly.
      const idxBeforeMcpDone = ext.messages.length;
      const mcpDoneReply = await talkMcp(
        [INIT, call(3, "browser_reply", { threadId, message: "Verified fix!", status: "done" })],
        env,
      );
      expect(mcpDoneReply.code).toBe(0);
      expect(JSON.parse(mcpDoneReply.replies.find((r) => r.id === 3)!.result!.content[0].text)).toMatchObject({
        ok: true,
        syncedToBrowser: true,
        thread: { id: threadId, status: "done" },
      });
      await ext.waitFor(
        (m) => m.type === "threads.updated" && (m.threads as AnnotationThread[]).some((t) => t.id === threadId && t.status === "done"),
        idxBeforeMcpDone,
      );
      // Strictly ZERO additional hc.send() calls from agent replies!
      expect(standins.calls("hc").filter((c) => c.to === "t1" && typeof c.sent === "string")).toHaveLength(1);

      // 4. User sends a follow-up reply from Side Panel over WS `thread.reply` -> reopens to `open` and routes through single hc.send()!
      const idxBeforeUserReply = ext.messages.length;
      ext.sendJson({
        type: "thread.reply",
        requestId: "tr-1",
        threadId,
        body: "Nice! Can we nudge it 2px higher too?",
        sessionId: t1SessionKey,
      });
      const trRes = await ext.waitFor((m) => m.type === "thread.reply.result" && m.requestId === "tr-1", idxBeforeUserReply);
      expect(trRes.status).toBe("sent");
      expect((trRes.thread as AnnotationThread).status).toBe("open");
      expect((trRes.thread as AnnotationThread).messages).toHaveLength(4);
      expect(existsSync(trRes.briefPath as string)).toBe(true);
      const replyMd = readFileSync(trRes.briefPath as string, "utf8");
      expect(replyMd).toContain(`Thread ID: ${threadId}`);
      expect(replyMd).toContain("Nice! Can we nudge it 2px higher too?");
      expect(replyMd).toContain("Tightened badge padding to 2px 6px.");

      const t1Sends = standins.calls("hc").filter((c) => c.to === "t1" && typeof c.sent === "string");
      expect(t1Sends).toHaveLength(2);
      expect(String(t1Sends[1].sent)).toContain(threadId);
      expect(String(t1Sends[1].sent)).toContain(trRes.briefPath as string);

      // A blocked target keeps the reply on its thread, queued for his Send, and types nothing past the prompt (#48).
      ext.sendJson({
        type: "thread.reply",
        requestId: "tr-blocked",
        threadId,
        body: "Should not send yet",
        sessionId: t3SessionKey,
      });
      const trBlocked = await ext.waitFor((m) => m.type === "thread.reply.result" && m.requestId === "tr-blocked");
      expect(trBlocked.status).toBe("queued");
      expect(web!.chrome.getThread(threadId)!.messages).toHaveLength(5);
      expect(web!.chrome.getThread(threadId)!.deliveryState).toBe("queued");
      expect(standins.calls("hc").filter((c) => c.to === "t3" && typeof c.sent === "string")).toHaveLength(0);

      // 5. CLI commands: `devhq chrome threads`, `reply [--done|--status]`, `done`, `link`, `resolve [--reopen]`.
      const cliThreads = await runCli(["chrome", "threads", "--status", "open", "--ticket", "acme-99", "--json"], env);
      expect(cliThreads.code).toBe(0);
      expect(JSON.parse(cliThreads.stdout).threads.map((t: AnnotationThread) => t.id)).toEqual([threadId]);

      const cliReply = await runCli(
        ["chrome", "reply", threadId, "Nudged", "2px", "higher.", "--ticket", "acme-177", "--json"],
        env,
      );
      expect(cliReply.code).toBe(0);
      expect(JSON.parse(cliReply.stdout)).toMatchObject({
        ok: true,
        syncedToBrowser: true,
        thread: { id: threadId, status: "acknowledged", ticketSlug: "acme-177" },
      });

      // Legacy `--status answered` alias matches `acknowledged` cleanly.
      const cliLegacyFilter = await runCli(["chrome", "threads", "--status", "answered", "--json"], env);
      expect(cliLegacyFilter.code).toBe(0);
      expect(JSON.parse(cliLegacyFilter.stdout).threads.map((t: AnnotationThread) => t.id)).toEqual([threadId]);

      // `devhq chrome reply --done` transitions directly to `done`.
      const cliReplyDone = await runCli(
        ["chrome", "reply", threadId, "Shipped & verified.", "--done", "--json"],
        env,
      );
      expect(cliReplyDone.code).toBe(0);
      expect(JSON.parse(cliReplyDone.stdout)).toMatchObject({
        ok: true,
        syncedToBrowser: true,
        thread: { id: threadId, status: "done" },
      });

      const idxBeforeLink = ext.messages.length;
      const cliUnlink = await runCli(["chrome", "link", threadId, "--unlink", "--json"], env);
      expect(cliUnlink.code).toBe(0);
      expect(JSON.parse(cliUnlink.stdout)).toMatchObject({
        ok: true,
        syncedToBrowser: true,
        thread: { id: threadId, ticketSlug: null },
      });
      await ext.waitFor(
        (m) => m.type === "threads.updated" && (m.threads as AnnotationThread[]).some((t) => t.id === threadId && t.ticketSlug === null),
        idxBeforeLink,
      );

      const cliRelink = await runCli(["chrome", "link", threadId, "acme-177", "--json"], env);
      expect(cliRelink.code).toBe(0);
      expect(JSON.parse(cliRelink.stdout)).toMatchObject({
        ok: true,
        syncedToBrowser: true,
        thread: { id: threadId, ticketSlug: "acme-177" },
      });

      const cliReplyStdin = await runCli(["chrome", "reply", threadId, "-", "--json"], env, "Verified in browser snapshot.\n");
      expect(cliReplyStdin.code).toBe(0);
      expect(JSON.parse(cliReplyStdin.stdout).thread.messages).toHaveLength(8);
      expect(JSON.parse(cliReplyStdin.stdout).thread.status).toBe("acknowledged");

      // `devhq chrome done <id>` transitions acknowledged -> done live.
      const idxBeforeCliDone = ext.messages.length;
      const cliMarkDone = await runCli(["chrome", "done", threadId, "--json"], env);
      expect(cliMarkDone.code).toBe(0);
      expect(JSON.parse(cliMarkDone.stdout)).toMatchObject({
        ok: true,
        syncedToBrowser: true,
        thread: { id: threadId, status: "done" },
      });
      await ext.waitFor(
        (m) => m.type === "threads.updated" && (m.threads as AnnotationThread[]).some((t) => t.id === threadId && t.status === "done"),
        idxBeforeCliDone,
      );

      const idxBeforeResolve = ext.messages.length;
      const cliResolve = await runCli(["chrome", "resolve", threadId, "--json"], env);
      expect(cliResolve.code).toBe(0);
      expect(JSON.parse(cliResolve.stdout)).toMatchObject({ ok: true, thread: { id: threadId, status: "resolved" } });
      await ext.waitFor(
        (m) => m.type === "threads.updated" && (m.threads as AnnotationThread[]).some((t) => t.id === threadId && t.status === "resolved"),
        idxBeforeResolve,
      );

      const cliReopen = await runCli(["chrome", "resolve", threadId, "--reopen", "--json"], env);
      expect(cliReopen.code).toBe(0);
      expect(JSON.parse(cliReopen.stdout)).toMatchObject({ ok: true, thread: { id: threadId, status: "acknowledged" } });

      // 5b. Auto-promote linked threads when `devhq ticket status <slug> done` runs via CLI!
      await runCli(["chrome", "link", threadId, testTicketSlug, "--json"], env);
      const idxBeforeTicketDone = ext.messages.length;
      const cliTicketDone = await runCli(["ticket", "status", testTicketSlug, "done", "--json"], env);
      expect(cliTicketDone.code).toBe(0);
      await ext.waitFor(
        (m) => m.type === "threads.updated" && (m.threads as AnnotationThread[]).some((t) => t.id === threadId && t.status === "done"),
        idxBeforeTicketDone,
      );
      expect(web!.chrome.getThread(threadId)!.status).toBe("done");

      // 6. WS link / resolve / reopen / delete mutations from extension.
      ext.sendJson({ type: "thread.link", requestId: "mut-link", threadId, ticketSlug: "acme-202" });
      const mutLink = await ext.waitFor((m) => m.type === "thread.mutation.result" && m.requestId === "mut-link");
      expect(mutLink).toMatchObject({ ok: true, thread: { id: threadId, ticketSlug: "acme-202" } });

      ext.sendJson({ type: "thread.resolve", requestId: "mut-1", threadId });
      const mutRes = await ext.waitFor((m) => m.type === "thread.mutation.result" && m.requestId === "mut-1");
      expect(mutRes).toMatchObject({ ok: true, thread: { id: threadId, status: "resolved" } });

      ext.sendJson({ type: "thread.reopen", requestId: "mut-2", threadId });
      const mutReopen = await ext.waitFor((m) => m.type === "thread.mutation.result" && m.requestId === "mut-2");
      expect(mutReopen).toMatchObject({ ok: true, thread: { id: threadId, status: "acknowledged" } });

      ext.sendJson({ type: "threads.list", requestId: "list-1", pageUrl: "http://localhost:8558/deck", ticketSlug: "acme-202" });
      const listRes = await ext.waitFor((m) => m.type === "threads.list.result" && m.requestId === "list-1");
      expect(listRes.ok).toBe(true);
      expect((listRes.threads as AnnotationThread[]).map((t) => t.id)).toEqual([threadId]);

      ext.sendJson({ type: "thread.delete", requestId: "mut-3", threadId });
      const mutDel = await ext.waitFor((m) => m.type === "thread.mutation.result" && m.requestId === "mut-3");
      expect(mutDel).toMatchObject({ ok: true, deletedId: threadId });
      expect(web!.chrome.getThread(threadId)).toBeNull();

      // Still strictly 2 hc.send() calls total (1 feedback.send + 1 Side Panel thread.reply).
      expect(standins.calls("hc").filter((c) => c.to === "t1" && typeof c.sent === "string")).toHaveLength(2);

      // Shell completion includes chrome subcommands including link, done, and thread.
      const compZsh = await runCli(["completion", "zsh"]);
      expect(compZsh.code).toBe(0);
      expect(compZsh.stdout).toContain("threads reply resolve link done thread");
    } finally {
      ext.close();
    }
  });
});
