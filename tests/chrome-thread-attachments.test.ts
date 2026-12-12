/**
 * Thread message screenshots (`acme-201`):
 * - A thread imported from a chrome-threads.db made before screenshots
 *   taking them, in devhq.db's `task_messages.attachments_json`.
 * - The initial annotation and a follow-up reply both saving PNGs, linking
 *   them in `feedback.md` / `thread-reply.md`, and persisting them on the message.
 * - The temp-dir pruner keeping captures that unresolved threads (and any
 *   task not done) still show.
 * - Serving strictly by thread / message / index: bearer-gated
 *   `/chrome/attachments/...`, the deck's `/t/:slug/threads/...`, 404 for
 *   anything unknown, gone, malformed, or escaping the feedback root.
 * - `/t/:slug` rendering the thumbnail strip.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { ThreadShotCache } from "../extension/src/thread-shots";
import { startServer } from "../src/commands/ui";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import {
  feedbackAttachmentFile,
  feedbackRootDir,
  pruneTempDirs,
  withSavedAttachments,
} from "../src/core/chrome-feedback";
import { chromeAttachmentPath, type AnnotationThread, type FeedbackPin } from "../src/core/chrome-protocol";
import { ChromeThreadStore } from "../src/core/chrome-threads";
import { ensureChromeToken } from "../src/core/chrome-token";
import { openLedger, resetDbPath, setDbPath } from "../src/core/db";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { registerProject } from "../src/core/registry";
import { addTaskMessage, createTask, importChromeThreadsFromDb, resolveTask } from "../src/core/tasks";
import { createTicket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { threadAttachmentPath } from "../src/web/ticket";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { eventually, makeStandins, type Standins } from "./standins";
import type { HcFixture } from "./standins/hc";

const PNG_A =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const EXT_ORIGIN = "chrome-extension://dddddddddddddddddddddddddddddddd";

function pin(overrides: Partial<FeedbackPin> = {}): FeedbackPin {
  return {
    id: "pin-a",
    index: 1,
    kind: "element",
    url: "http://localhost:8558/deck",
    title: "Deck",
    viewport: { width: 1280, height: 800, dpr: 1, scrollX: 0, scrollY: 0 },
    note: "Badge padding is off",
    regionRect: { x: 40, y: 60, width: 120, height: 30 },
    cropPngBase64: PNG_A,
    createdAt: 1_700_000_000_000,
    elements: [
      {
        selector: "button.cta",
        tag: "button",
        id: null,
        classes: ["cta"],
        role: null,
        ariaLabel: null,
        text: "Go",
        outerHtml: "<button class=\"cta\">Go</button>",
        rect: { x: 40, y: 60, width: 120, height: 30 },
        computedStyles: {},
      },
    ],
    ...overrides,
  };
}

describe("thread message attachments in the store", () => {
  afterEach(() => cleanupTmpDirs());

  test("a thread imported from a pre-attachments chrome-threads.db takes, round-trips and releases screenshots", () => {
    const dbPath = join(tmpDir(), "chrome-threads.db");
    const legacy = new Database(dbPath, { create: true });
    legacy.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, page_url TEXT NOT NULL, page_key TEXT NOT NULL, page_title TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK (kind IN ('element', 'region', 'note')), selector TEXT, target_text TEXT,
        anchor_json TEXT NOT NULL, session_id TEXT, ticket_slug TEXT,
        status TEXT NOT NULL CHECK (status IN ('open', 'acknowledged', 'done', 'resolved')),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, resolved_at INTEGER
      );
      CREATE TABLE thread_messages (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        author TEXT NOT NULL CHECK (author IN ('user', 'agent')), body TEXT NOT NULL, author_label TEXT, created_at INTEGER NOT NULL
      );
      INSERT INTO threads VALUES ('th-aaaaaa', 'http://localhost:8558/deck', 'http://localhost:8558/deck', 'Deck', 'element', 'button.cta', NULL, '{}', NULL, NULL, 'open', 1, 1, NULL);
      INSERT INTO thread_messages VALUES ('msg-00000001', 'th-aaaaaa', 'user', 'Legacy message', NULL, 1);
    `);
    legacy.close();

    const ledger = openLedger(join(tmpDir(), "devhq.db"));
    expect(importChromeThreadsFromDb(dbPath, ledger)).toMatchObject({ tasksImported: 1, messagesImported: 1 });
    const store = new ChromeThreadStore({ db: ledger });
    try {
      const legacyThread = store.getThread("th-aaaaaa")!;
      expect(legacyThread.messages[0].body).toBe("Legacy message");
      expect(legacyThread.messages[0].attachments).toBeUndefined();

      const first = [
        { kind: "crop" as const, relPath: "2026-a/pin-1.png" },
        { kind: "viewport" as const, relPath: "2026-a/viewport-annotated.png" },
      ];
      const attached = store.attachToFirstMessage("th-aaaaaa", first);
      expect(attached.messages[0].attachments).toEqual(first);

      const replied = store.addReply("th-aaaaaa", {
        author: "user",
        body: "Still off",
        attachments: [{ kind: "crop", relPath: "2026-b-reply/pin-1.png" }],
      });
      const reply = replied.messages[1];
      expect(reply.attachments).toEqual([{ kind: "crop", relPath: "2026-b-reply/pin-1.png" }]);
      expect(store.getMessageAttachment("th-aaaaaa", reply.id, 0)?.relPath).toBe("2026-b-reply/pin-1.png");
      expect(store.getMessageAttachment("th-aaaaaa", reply.id, 1)).toBeNull();
      expect(store.getMessageAttachment("th-other", reply.id, 0)).toBeNull();
      expect(store.getMessageAttachment("th-aaaaaa", reply.id, -1)).toBeNull();
      expect([...store.activeAttachmentDirs()].sort()).toEqual(["2026-a", "2026-b-reply"]);

      store.resolveThread("th-aaaaaa");
      expect(store.activeAttachmentDirs().size).toBe(0);

      // A malformed stored value is tolerated, never thrown.
      ledger.exec("UPDATE task_messages SET attachments_json = 'not json' WHERE id = 'msg-00000001'");
      expect(store.getThread("th-aaaaaa")!.messages[0].attachments).toBeUndefined();
    } finally {
      store.close();
      ledger.close();
    }
  });

  test("the pruner keeps captures shown by any task not done, a plain task's included", () => {
    const ledger = openLedger(join(tmpDir(), "devhq.db"));
    const store = new ChromeThreadStore({ db: ledger });
    try {
      const plain = createTask({ title: "Check the chart", source: "agent" }, { db: ledger });
      addTaskMessage(plain.id, { author: "agent", body: "Before", attachments: [{ kind: "crop", relPath: "2026-plain/pin-1.png" }] }, { db: ledger });
      const thread = store.createThread({ body: "Badge padding" });
      store.attachToFirstMessage(thread.id, [{ kind: "crop", relPath: "2026-thread/pin-1.png" }]);
      expect([...store.activeAttachmentDirs()].sort()).toEqual(["2026-plain", "2026-thread"]);

      // Done (a resolved thread): its captures may go.
      resolveTask(plain.id, { db: ledger });
      store.markThreadDone(thread.id);
      expect([...store.activeAttachmentDirs()]).toEqual(["2026-thread"]);
      store.resolveThread(thread.id);
      expect(store.activeAttachmentDirs().size).toBe(0);
    } finally {
      store.close();
      ledger.close();
    }
  });
});

describe("thread screenshots end-to-end (bridge, /chrome/attachments, /t/:slug)", () => {
  let savedDevhqHome: string | undefined;
  let home: string;
  let standins: Standins;
  let web: WebContext;
  let server: ReturnType<typeof startServer>;
  let base: string;
  let token: string;
  let slug: string;

  const HC: HcFixture = {
    terminals: [{ address: "t1", argv: ["env", "--", "claude"], cwd: "/ws/app/a", status: { state: "idle", app: "claude-code" } }],
    screens: { t1: "> ready\n" },
  };

  beforeEach(() => {
    savedDevhqHome = process.env.DEVHQ_HOME;
    home = tmpDir();
    process.env.DEVHQ_HOME = home;
    mkdirSync(join(home, ".devhq"), { recursive: true });
    setDbPath(join(home, ".devhq", "devhq.db"));
    setUserConfigPath(join(home, ".devhq", "config.yaml"));
    setLogPath(join(home, ".devhq", "logs"));
    token = ensureChromeToken();
    registerProject("app", join(home, "repo"));
    slug = createTicket({ project: "app", title: "Thread screenshots" }).slug;
    standins = makeStandins({ hc: HC });
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    web = webContext({
      backends: { hc, tmux: { ...hc, id: "tmux", attach: undefined } },
      openTranscripts: () => null,
      tidy: { doctor: () => [] },
      supervising: true,
      regions: regionsNow,
    });
    server = startServer(0, "127.0.0.1", () => web);
    base = `http://127.0.0.1:${server.port}`;
  });

  afterEach(() => {
    server.stop(true);
    web.stop();
    resetDbPath();
    resetUserConfigPath();
    resetLogPath();
    if (savedDevhqHome === undefined) delete process.env.DEVHQ_HOME;
    else process.env.DEVHQ_HOME = savedDevhqHome;
    cleanupTmpDirs();
  });

  const authed = (path: string) => fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });

  async function annotate(): Promise<AnnotationThread> {
    const sent = await web.chrome.dispatchFeedback({
      id: "b-1",
      sessionKey: "hc:t1",
      tabId: 7,
      url: "http://localhost:8558/deck",
      title: "Deck",
      viewport: { width: 1280, height: 800, dpr: 1 },
      message: "",
      pins: [pin()],
      viewportPngBase64: PNG_A,
      ticketSlug: slug,
    });
    expect(sent.status).toBe("sent");
    return web.chrome.getThread(sent.threadIds![0])!;
  }

  test("initial annotation and follow-up reply save, link, persist, and serve their screenshots", async () => {
    const thread = await annotate();
    const first = thread.messages[0];
    expect(first.attachments?.map((a) => a.kind)).toEqual(["crop", "viewport"]);
    const [cropRel, viewportRel] = first.attachments!.map((a) => a.relPath);
    expect(cropRel).toMatch(/^[^/]+\/pin-1\.png$/);
    expect(viewportRel).toBe(`${cropRel.split("/")[0]}/viewport-annotated.png`);
    const feedbackMd = readFileSync(join(feedbackRootDir(), cropRel.split("/")[0], "feedback.md"), "utf8");
    expect(feedbackMd).toContain(join(feedbackRootDir(), cropRel));
    expect(feedbackMd).toContain(join(feedbackRootDir(), viewportRel));

    // Follow-up reply over the real socket, carrying fresh shots.
    const ext = new WebSocket(`ws://127.0.0.1:${server.port}/chrome/ws`, { headers: { Origin: EXT_ORIGIN } } as unknown as string[]);
    const msgs: Record<string, unknown>[] = [];
    ext.addEventListener("message", (ev) => msgs.push(JSON.parse(String(ev.data))));
    await new Promise<void>((res) => ext.addEventListener("open", () => res(), { once: true }));
    try {
      ext.send(JSON.stringify({ type: "hello", token, version: 1 }));
      expect(await eventually(() => msgs.some((m) => m.type === "welcome"))).toBe(true);
      ext.send(
        JSON.stringify({
          type: "thread.reply",
          requestId: "r-1",
          threadId: thread.id,
          body: "Still 2px off",
          sessionId: "hc:t1",
          viewportPngBase64: `data:image/png;base64,${PNG_A}`,
          cropPngBase64: PNG_A,
        }),
      );
      expect(await eventually(() => msgs.some((m) => m.type === "thread.reply.result"))).toBe(true);
    } finally {
      ext.close();
    }
    const result = msgs.find((m) => m.type === "thread.reply.result")!;
    expect(result.status).toBe("sent");
    const replyMd = readFileSync(String(result.briefPath), "utf8");
    const replyDir = join(String(result.briefPath), "..");
    expect(replyMd).toContain(`**Annotated viewport screenshot:** \`${join(replyDir, "viewport-annotated.png")}\``);
    expect(replyMd).toContain(`**Crop screenshot:** \`${join(replyDir, "pin-1.png")}\``);
    const sentPrompt = String(standins.calls("hc").filter((c) => c.to === "t1" && typeof c.sent === "string").at(-1)!.sent);
    expect(sentPrompt).toContain("inspect its fresh screenshots");

    const updated = web.chrome.getThread(thread.id)!;
    const reply = updated.messages[1];
    expect(reply.attachments?.map((a) => a.kind)).toEqual(["crop", "viewport"]);

    // Bearer-gated serving, strictly by position.
    const ok = await authed(chromeAttachmentPath(thread.id, reply.id, 1));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await ok.arrayBuffer()).equals(Buffer.from(PNG_A, "base64"))).toBe(true);

    expect((await fetch(`${base}${chromeAttachmentPath(thread.id, reply.id, 0)}`)).status).toBe(401);
    expect(
      (await fetch(`${base}${chromeAttachmentPath(thread.id, reply.id, 0)}`, { headers: { Authorization: "Bearer nope" } })).status,
    ).toBe(401);
    expect((await authed(chromeAttachmentPath(thread.id, reply.id, 2))).status).toBe(404);
    expect((await authed(chromeAttachmentPath(thread.id, first.id, 5))).status).toBe(404);
    expect((await authed(chromeAttachmentPath("th-ffffff", reply.id, 0))).status).toBe(404);
    expect((await authed(`/chrome/attachments/${thread.id}/..%2F..%2Fchrome-token/0`)).status).toBe(404);
    expect((await authed(`/chrome/attachments/${thread.id}/${reply.id}/0/../../../chrome-token`)).status).toBe(404);

    // Deck route: same-origin, scoped to the linked ticket.
    const deckImg = await fetch(`${base}${threadAttachmentPath(slug, thread.id, first.id, 0)}`);
    expect(deckImg.status).toBe(200);
    expect(deckImg.headers.get("content-type")).toBe("image/png");
    expect((await fetch(`${base}${threadAttachmentPath("app-999", thread.id, first.id, 0)}`)).status).toBe(404);

    // /t/:slug renders the thumbnails, each linking to its full-size image.
    const page = await (await fetch(`${base}/t/${slug}`)).text();
    expect(page).toContain('class="t-tk-shots"');
    for (const [m, i] of [[first, 0], [first, 1], [reply, 0], [reply, 1]] as const) {
      expect(page).toContain(`<img src="${threadAttachmentPath(slug, thread.id, m.id, i)}"`);
    }

    // A capture gone from disk: 404, and the deck no longer draws it.
    rmSync(join(feedbackRootDir(), cropRel.split("/")[0]), { recursive: true });
    expect((await authed(chromeAttachmentPath(thread.id, first.id, 0))).status).toBe(404);
    const after = await (await fetch(`${base}/t/${slug}`)).text();
    expect(after).not.toContain(threadAttachmentPath(slug, thread.id, first.id, 0));
    expect(after).toContain(threadAttachmentPath(slug, thread.id, reply.id, 0));
  });

  test("a reply without shots, or with a broken one, still sends cleanly", async () => {
    const thread = await annotate();
    const plain = await web.chrome.replyToThreadFromPanel({ threadId: thread.id, body: "No shots", sessionId: "hc:t1" });
    expect(plain.status).toBe("sent");
    expect(plain.thread!.messages.at(-1)!.attachments).toBeUndefined();
    const md = readFileSync(plain.briefPath!, "utf8");
    expect(md).not.toContain("screenshot:");

    const broken = await web.chrome.replyToThreadFromPanel({
      threadId: thread.id,
      body: "Broken crop",
      sessionId: "hc:t1",
      shots: { viewportPngBase64: PNG_A, cropPngBase64: "bm90IGEgcG5n" },
    });
    expect(broken.status).toBe("sent");
    expect(broken.thread!.messages.at(-1)!.attachments?.map((a) => a.kind)).toEqual(["viewport"]);

    const note = await web.chrome.createNoteThread({ body: "Global note" }, {});
    const noteReply = await web.chrome.replyToThreadFromPanel({
      threadId: note.thread.id,
      body: "On a note",
      sessionId: "hc:t1",
      shots: { viewportPngBase64: PNG_A, cropPngBase64: PNG_A },
    });
    expect(noteReply.status).toBe("sent");
    expect(noteReply.thread!.messages.at(-1)!.attachments).toBeUndefined();
  });
});

describe("feedback root fencing and pruning", () => {
  let savedDevhqHome: string | undefined;

  beforeEach(() => {
    savedDevhqHome = process.env.DEVHQ_HOME;
    process.env.DEVHQ_HOME = tmpDir();
  });

  afterEach(() => {
    if (savedDevhqHome === undefined) delete process.env.DEVHQ_HOME;
    else process.env.DEVHQ_HOME = savedDevhqHome;
    cleanupTmpDirs();
  });

  test("feedbackAttachmentFile serves only capture PNGs strictly inside the root, never through a link", () => {
    const root = feedbackRootDir();
    mkdirSync(join(root, "2026-ok"), { recursive: true });
    writeFileSync(join(root, "2026-ok", "pin-1.png"), Buffer.from(PNG_A, "base64"));
    writeFileSync(join(root, "2026-ok", "feedback.md"), "# brief");
    const outside = join(root, "..", "secret.png");
    writeFileSync(outside, "secret");
    mkdirSync(join(root, "2026-link"));
    symlinkSync(outside, join(root, "2026-link", "pin-1.png"));
    symlinkSync(join(root, "2026-ok"), join(root, "2026-dirlink"));

    expect(feedbackAttachmentFile("2026-ok/pin-1.png")?.path).toBe(join(root, "2026-ok", "pin-1.png"));
    for (const bad of [
      "2026-ok/feedback.md",
      "../secret.png",
      "2026-ok/../../secret.png",
      "/etc/passwd",
      "..",
      "2026-ok/pin-2.png",
      "2026-link/pin-1.png",
      "2026-dirlink/pin-1.png",
    ]) {
      expect(feedbackAttachmentFile(bad)).toBeNull();
    }
  });

  test("pruneTempDirs never deletes nor counts the captures it is told to keep", () => {
    const root = feedbackRootDir();
    for (let i = 0; i < 5; i++) mkdirSync(join(root, `2026-${i}`), { recursive: true });
    pruneTempDirs(root, 2, new Set(["2026-0", "2026-1"]));
    expect(["2026-0", "2026-1"].every((d) => existsSync(join(root, d)))).toBe(true);
    expect(["2026-2", "2026-3", "2026-4"].filter((d) => existsSync(join(root, d)))).toHaveLength(2);
  });

  test("withSavedAttachments drops a message's screenshots once its capture is gone", () => {
    const root = feedbackRootDir();
    mkdirSync(join(root, "2026-live"), { recursive: true });
    writeFileSync(join(root, "2026-live", "pin-1.png"), Buffer.from(PNG_A, "base64"));
    const msg = (id: string, dir: string) => ({
      id,
      threadId: "th-aaaaaa",
      author: "user" as const,
      body: id,
      authorLabel: null,
      createdAt: 1,
      attachments: [{ kind: "crop" as const, relPath: `${dir}/pin-1.png` }],
    });
    const thread = { messages: [msg("msg-00000001", "2026-gone"), msg("msg-00000002", "2026-live")] } as AnnotationThread;
    const shown = withSavedAttachments(thread);
    expect(shown.messages[0].attachments).toBeUndefined();
    expect(shown.messages[1].attachments).toHaveLength(1);
  });
});

describe("Side Panel ThreadShotCache", () => {
  test("fetches with the bearer token in a header only, remembers 404s, retries blips, and rescopes per hub", async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const replies: Response[] = [];
    const cache = new ThreadShotCache(async (url, init) => {
      calls.push({ url, auth: new Headers(init.headers).get("authorization") });
      const next = replies.shift();
      if (!next) throw new Error("network down");
      return next;
    });
    const hub = { base: "http://127.0.0.1:8558", token: "secret-token" };

    replies.push(new Response(Buffer.from(PNG_A, "base64"), { headers: { "content-type": "image/png" } }));
    const url = await cache.load(hub, "th-aaaaaa", "msg-00000001", 0);
    expect(url).toMatch(/^blob:/);
    expect(calls[0]).toEqual({ url: "http://127.0.0.1:8558/chrome/attachments/th-aaaaaa/msg-00000001/0", auth: "Bearer secret-token" });
    expect(calls.every((c) => !c.url.includes("secret-token"))).toBe(true);
    expect(await cache.load(hub, "th-aaaaaa", "msg-00000001", 0)).toBe(url);
    expect(calls).toHaveLength(1);

    replies.push(new Response("gone", { status: 404 }));
    expect(await cache.load(hub, "th-aaaaaa", "msg-00000001", 1)).toBeNull();
    expect(await cache.load(hub, "th-aaaaaa", "msg-00000001", 1)).toBeNull();
    expect(calls).toHaveLength(2);

    expect(await cache.load(hub, "th-aaaaaa", "msg-00000002", 0)).toBeNull();
    replies.push(new Response(Buffer.from(PNG_A, "base64")));
    expect(await cache.load(hub, "th-aaaaaa", "msg-00000002", 0)).toMatch(/^blob:/);
    expect(calls).toHaveLength(4);

    replies.push(new Response(Buffer.from(PNG_A, "base64")));
    await cache.load({ ...hub, token: "rotated" }, "th-aaaaaa", "msg-00000001", 0);
    expect(calls).toHaveLength(5);
    expect(calls[4].auth).toBe("Bearer rotated");
    cache.reset();
  });
});
