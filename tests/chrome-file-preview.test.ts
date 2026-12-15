/**
 * File drawer previews (`acme-202`):
 * - core/file-preview.ts: resolving relative / absolute / `~` / `file://`
 *   paths against a session, a base, the hub's folder or the one checkout
 *   that has them; confining them to the allowed roots (also through
 *   symlinks); refusing secrets in every root; the remote-host note; text
 *   windows for big files; binary and image detection.
 * - `GET /chrome/file` and `/chrome/file/raw` on a real server: bearer
 *   only, the same checks, fenced image bytes.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { startServer } from "../src/commands/ui";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import { ensureChromeToken } from "../src/core/chrome-token";
import { resetDbPath, setDbPath } from "../src/core/db";
import {
  filePreviewContext,
  isSecretPath,
  locatePreviewImage,
  PREVIEW_WINDOW_LINES,
  readFilePreview,
  type FilePreviewContext,
  type PreviewSession,
  type TextPreview,
} from "../src/core/file-preview";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { registerProject } from "../src/core/registry";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { makeStandins, type Standins } from "./standins";

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

function write(path: string, body: string | Buffer): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  return path;
}

const lines = (n: number, width = 0) =>
  Array.from({ length: n }, (_, i) => `line ${i + 1}${width ? ` ${"x".repeat(width)}` : ""}`).join("\n") + "\n";

describe("isSecretPath", () => {
  test.each([
    "/r/.env",
    "/r/.env.local",
    "/r/.env.production",
    "/h/.devhq/chrome-token",
    "/r/certs/server.pem",
    "/r/tls.key",
    "/r/cert.p12",
    "/r/cert.pfx",
    "/h/.ssh/id_ed25519",
    "/h/keys/id_rsa.pub",
    "/r/app.secret.json",
    "/r/credentials.json",
    "/r/service-account-prod.json",
    "/h/.npmrc",
    "/h/.netrc",
    "/h/.git-credentials",
    "/h/.ssh/config",
    "/h/.aws/credentials",
    "/h/.gnupg/pubring.kbx",
    "/r/.git/config",
  ])("refuses %s", (p) => expect(isSecretPath(p)).toBe(true));

  test.each(["/r/.env.example", "/r/.env.sample", "/r/.env.template", "/r/src/env.ts", "/r/keyboard.ts", "/r/README.md", "/r/.gitignore"])(
    "allows %s",
    (p) => expect(isSecretPath(p)).toBe(false),
  );
});

describe("readFilePreview (core)", () => {
  let home: string;
  let repo: string;
  let other: string;
  let outside: string;
  let ctx: FilePreviewContext;
  let savedHome: string | undefined;

  const sessions: PreviewSession[] = [];
  const context = (extra: Partial<FilePreviewContext> = {}): FilePreviewContext => ({
    home,
    roots: [repo, other, join(home, "notes")],
    repos: [repo, other],
    sessions,
    hubCwd: home,
    ...extra,
  });

  beforeEach(() => {
    savedHome = process.env.DEVHQ_HOME;
    home = tmpDir();
    process.env.DEVHQ_HOME = home;
    repo = join(home, "projects", "app");
    other = join(home, "projects", "lib");
    outside = join(home, "elsewhere");
    write(join(repo, "src", "core", "sessions.ts"), lines(200));
    write(join(repo, ".env"), "SECRET=1\n");
    write(join(repo, ".env.local"), "SECRET=1\n");
    write(join(repo, ".env.example"), "SECRET=\n");
    write(join(repo, "certs", "dev.pem"), "-----BEGIN-----\n");
    write(join(repo, "shot.png"), PNG_1PX);
    write(join(repo, "blob.bin"), Buffer.from([1, 2, 0, 3, 4]));
    write(join(repo, "README.md"), "app readme\n");
    write(join(other, "README.md"), "lib readme\n");
    write(join(other, "only-lib.ts"), "export {};\n");
    write(join(outside, "notes.txt"), "not yours\n");
    write(join(home, ".ssh", "id_ed25519"), "PRIVATE\n");
    write(join(home, "notes", "daily.md"), "# Today\n");
    symlinkSync(join(home, ".ssh", "id_ed25519"), join(repo, "innocent.txt"));
    symlinkSync(join(outside, "notes.txt"), join(repo, "escape.txt"));
    sessions.length = 0;
    sessions.push(
      { key: "hc:t1", folder: repo, isHome: true, machine: "dev-server" },
      { key: "hc:m1/t2", folder: "/srv/remote-only", isHome: false, machine: "m1" },
    );
    ctx = context();
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.DEVHQ_HOME;
    else process.env.DEVHQ_HOME = savedHome;
    cleanupTmpDirs();
  });

  test("a relative path resolves against the session's folder and returns the whole small file", () => {
    const r = readFilePreview({ path: "src/core/sessions.ts", session: "hc:t1", line: 151, endLine: 171 }, ctx) as TextPreview;
    expect(r.ok).toBe(true);
    expect(r.kind).toBe("text");
    expect(r.displayPath).toBe("src/core/sessions.ts");
    expect(r.language).toBe("typescript");
    expect(r.startLine).toBe(1);
    expect(r.totalLines).toBe(200);
    expect(r.truncated).toBe(false);
    expect(r.line).toBe(151);
    expect(r.endLine).toBe(171);
    expect(r.content.split("\n")[150]).toBe("line 151");
  });

  test("absolute, ~/ and file:// forms all resolve", () => {
    const abs = join(repo, "src", "core", "sessions.ts");
    expect(readFilePreview({ path: abs }, ctx).ok).toBe(true);
    expect(readFilePreview({ path: `file://${abs}#L3-L4` }, ctx).ok).toBe(true);
    const note = readFilePreview({ path: "~/notes/daily.md" }, ctx) as TextPreview;
    expect(note.ok).toBe(true);
    expect(note.displayPath).toBe("~/notes/daily.md");
  });

  test("a relative path with no session uses the one checkout that has it, and refuses to guess between two", () => {
    expect((readFilePreview({ path: "only-lib.ts" }, ctx) as TextPreview).content).toBe("export {};");
    expect(readFilePreview({ path: "README.md" }, ctx)).toMatchObject({ ok: false, status: 409, code: "AMBIGUOUS" });
    expect((readFilePreview({ path: "README.md" }, context({ hubCwd: other })) as TextPreview).content).toBe("lib readme");
    expect(readFilePreview({ path: "nope.ts" }, ctx)).toMatchObject({ ok: false, status: 404 });
  });

  test("outside every root is 403, whether or not the file exists", () => {
    const err = { ok: false, status: 403, code: "OUTSIDE_ROOTS", error: "Path is outside allowed workspace roots" };
    expect(readFilePreview({ path: join(outside, "notes.txt") }, ctx)).toMatchObject(err);
    expect(readFilePreview({ path: join(outside, "missing.txt") }, ctx)).toMatchObject(err);
    expect(readFilePreview({ path: "/etc/passwd" }, ctx)).toMatchObject(err);
    expect(readFilePreview({ path: "../../elsewhere/notes.txt", session: "hc:t1" }, ctx)).toMatchObject(err);
    // A link inside a root that leads out of every root.
    expect(readFilePreview({ path: join(repo, "escape.txt") }, ctx)).toMatchObject(err);
  });

  test("secrets are 403 in every root, also behind an innocent-looking symlink; templates are fine", () => {
    for (const p of [".env", ".env.local", "certs/dev.pem"]) {
      expect(readFilePreview({ path: p, session: "hc:t1" }, ctx)).toMatchObject({ ok: false, status: 403, code: "SECRET" });
    }
    expect(readFilePreview({ path: join(home, ".ssh", "id_ed25519") }, context({ roots: [home + "/.ssh"] }))).toMatchObject({
      status: 403,
      code: "SECRET",
    });
    expect(readFilePreview({ path: "innocent.txt", session: "hc:t1" }, context({ roots: [repo, join(home, ".ssh")] }))).toMatchObject({
      status: 403,
      code: "SECRET",
    });
    expect((readFilePreview({ path: ".env.example", session: "hc:t1" }, ctx) as TextPreview).content).toBe("SECRET=");
  });

  test("a remote session's missing path is the remote-host note, not a 404", () => {
    expect(readFilePreview({ path: "src/app.ts", session: "hc:m1/t2" }, ctx)).toMatchObject({
      ok: false,
      status: 422,
      code: "REMOTE_HOST",
    });
    expect((readFilePreview({ path: "src/app.ts", session: "hc:m1/t2" }, ctx) as { error: string }).error).toContain("m1");
  });

  test("images are described, binaries are flagged, folders refused", () => {
    expect(readFilePreview({ path: "shot.png", session: "hc:t1" }, ctx)).toMatchObject({
      ok: true,
      kind: "image",
      mime: "image/png",
      sizeBytes: PNG_1PX.length,
      displayPath: "shot.png",
    });
    expect(readFilePreview({ path: "blob.bin", session: "hc:t1" }, ctx)).toMatchObject({ ok: true, kind: "binary" });
    expect(readFilePreview({ path: "src", session: "hc:t1" }, ctx)).toMatchObject({ ok: false, code: "NOT_A_FILE" });
    expect(locatePreviewImage({ path: "README.md", session: "hc:t1" }, ctx)).toMatchObject({ ok: false, status: 415 });
    expect(locatePreviewImage({ path: "shot.png", session: "hc:t1" }, ctx)).toMatchObject({ ok: true, type: "image/png" });
  });

  test("a big file comes back as a window around the target line; full=1 reads it whole up to 1 MB", () => {
    // ~5,000 lines of ~110 bytes: over the 250 KB whole-file limit, under 1 MB.
    write(join(repo, "big.log"), lines(5_000, 100));
    const w = readFilePreview({ path: "big.log", session: "hc:t1", line: 3_000 }, ctx) as TextPreview;
    expect(w.truncated).toBe(true);
    expect(w.totalLines).toBe(5_000);
    expect(w.startLine).toBe(3_000 - PREVIEW_WINDOW_LINES);
    const shown = w.content.split("\n");
    expect(shown).toHaveLength(2 * PREVIEW_WINDOW_LINES + 1);
    expect(shown[PREVIEW_WINDOW_LINES].startsWith("line 3000 ")).toBe(true);

    const head = readFilePreview({ path: "big.log", session: "hc:t1" }, ctx) as TextPreview;
    expect(head.startLine).toBe(1);
    expect(head.content.split("\n")[0].startsWith("line 1 ")).toBe(true);

    const full = readFilePreview({ path: "big.log", session: "hc:t1", line: 3_000, full: true }, ctx) as TextPreview;
    expect(full.truncated).toBe(false);
    expect(full.content.split("\n")).toHaveLength(5_000);
  });

  test("filePreviewContext gathers project, session, feedback and opt-in preview_roots, never arbitrary home folders or ~ itself", () => {
    setDbPath(join(home, ".devhq", "devhq.db"));
    setUserConfigPath(join(home, ".devhq", "config.yaml"));
    try {
      registerProject("app", repo);
      const builtDefault = filePreviewContext(
        [
          { key: "hc:t1", folder: repo, isHome: true, machine: "x" },
          { key: "hc:t3", folder: home, isHome: true, machine: "x" },
          { key: "hc:m1/t2", folder: "/srv/remote-only", isHome: false, machine: "m1" },
        ],
        home,
      );
      expect(builtDefault.roots).toContain(repo);
      expect(builtDefault.roots).toContain(join(home, ".devhq", "tmp", "chrome-feedback"));
      expect(builtDefault.roots).not.toContain(join(home, "notes"));
      expect(builtDefault.roots).not.toContain(home);
      expect(builtDefault.roots).not.toContain("/srv/remote-only");
      expect(builtDefault.repos).toContain(repo);

      // Opt-in preview_roots in config.yaml expands ~/... and still rejects ~ or /.
      symlinkSync("/", join(home, "rootlink"));
      symlinkSync(home, join(home, "homelink"));
      const externalNotes = tmpDir();
      write(join(externalNotes, "ok.md"), "# allowed symlink\n");
      symlinkSync(externalNotes, join(home, "noteslink"));
      write(join(home, ".devhq", "config.yaml"), "preview_roots:\n  - ~/notes\n  - ~\n  - /\n  - ~/rootlink\n  - ~/homelink\n  - ~/noteslink\n");
      setUserConfigPath(join(home, ".devhq", "config.yaml"));
      const builtOptIn = filePreviewContext([], home);
      expect(builtOptIn.roots).toContain(join(home, "notes"));
      expect(builtOptIn.roots).toContain(join(home, "noteslink"));
      expect(builtOptIn.roots).not.toContain(home);
      expect(builtOptIn.roots).not.toContain("/");
      expect(builtOptIn.roots).not.toContain(join(home, "rootlink"));
      expect(builtOptIn.roots).not.toContain(join(home, "homelink"));

      // Direct locate/read must also refuse a symlink-to-/ or symlink-to-HOME root (including /proc/self/root on Linux).
      const poisonedRoots = [join(home, "rootlink"), join(home, "homelink"), ...(process.platform === "linux" ? ["/proc/self/root"] : [])];
      const poisonedCtx = context({ roots: poisonedRoots });
      expect(readFilePreview({ path: "/etc/hosts" }, poisonedCtx)).toMatchObject({ ok: false, status: 403, code: "OUTSIDE_ROOTS" });
      expect(readFilePreview({ path: join(home, "rootlink", "etc", "hosts") }, poisonedCtx)).toMatchObject({ ok: false, status: 403, code: "OUTSIDE_ROOTS" });
      expect(readFilePreview({ path: join(outside, "notes.txt") }, poisonedCtx)).toMatchObject({ ok: false, status: 403, code: "OUTSIDE_ROOTS" });
      // Narrow symlinked opt-in root still previews cleanly.
      expect(readFilePreview({ path: join(home, "noteslink", "ok.md") }, builtOptIn)).toMatchObject({ ok: true, kind: "text" });
    } finally {
      resetUserConfigPath();
      resetDbPath();
    }
  });
});

describe("GET /chrome/file and /chrome/file/raw", () => {
  let savedDevhqHome: string | undefined;
  let home: string;
  let repo: string;
  let standins: Standins;
  let web: WebContext;
  let server: ReturnType<typeof startServer>;
  let base: string;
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
    repo = join(home, "repo");
    registerProject("app", repo);
    write(join(repo, "extension", "src", "content.ts"), lines(600));
    write(join(repo, ".env"), "SECRET=1\n");
    write(join(repo, ".env.example"), "SECRET=\n");
    write(join(repo, "shot.png"), PNG_1PX);
    write(join(repo, "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    write(join(home, ".devhq", "tmp", "chrome-feedback", "2026-a", "pin-1.png"), PNG_1PX);
    write(join(home, ".devhq", "config.yaml"), "preview_roots:\n  - ~/notes\n");
    setUserConfigPath(join(home, ".devhq", "config.yaml"));
    write(join(home, "notes", "note.md"), "# note\n");
    write(join(home, "elsewhere", "x.txt"), "no\n");
    write(join(home, ".ssh", "id_ed25519"), "PRIVATE\n");
    symlinkSync(join(home, ".ssh", "id_ed25519"), join(repo, "key-link.txt"));
    const shellDir = join(home, "scratch-shell");
    write(join(shellDir, "todo.md"), "- [ ] x\n");
    standins = makeStandins({
      hc: {
        machines: [{ name: "m1", state: "connected", host: "m1", target: "root@10.0.0.9" }],
        terminals: [
          { address: "t1", argv: ["zsh"], cwd: shellDir, status: { state: "idle", app: "shell" } },
          { address: "m1/t2", argv: ["zsh"], cwd: "/srv/remote-only", status: { state: "idle", app: "shell" } },
        ],
        screens: { t1: "$ \n", "m1/t2": "$ \n" },
      },
    });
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

  const q = (params: Record<string, string>) => new URLSearchParams(params).toString();
  const get = (path: string, params: Record<string, string>, auth = true) =>
    fetch(`${base}${path}?${q(params)}`, auth ? { headers: { Authorization: `Bearer ${token}` } } : {});

  test("needs the bearer header; a token in the query string is not accepted", async () => {
    const abs = join(repo, "extension", "src", "content.ts");
    expect((await get("/chrome/file", { path: abs }, false)).status).toBe(401);
    expect((await get("/chrome/file", { path: abs, token }, false)).status).toBe(401);
    expect((await get("/chrome/file/raw", { path: join(repo, "shot.png") }, false)).status).toBe(401);
  });

  test("serves text inside a project, a live session's folder, an opt-in preview_root and the feedback folder", async () => {
    const res = await get("/chrome/file", { path: "extension/src/content.ts", line: "442", endLine: "460" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TextPreview;
    expect(body).toMatchObject({ ok: true, kind: "text", displayPath: "extension/src/content.ts", line: 442, endLine: 460, totalLines: 600 });

    const sessions = (await web.chrome.listResolvedSessions()).map((r) => r.summary);
    const local = sessions.find((s) => s.folder.endsWith("scratch-shell"))!;
    expect(local.isHome).toBe(true);
    const inShell = await get("/chrome/file", { path: "todo.md", session: local.key });
    expect(inShell.status).toBe(200);

    expect((await get("/chrome/file", { path: "~/notes/note.md" })).status).toBe(200);
    expect((await get("/chrome/file", { path: join(home, ".devhq", "tmp", "chrome-feedback", "2026-a", "pin-1.png") })).status).toBe(200);
  });

  test("403 outside the roots and on secrets (also via symlink); 200 on .env.example", async () => {
    const outside = await get("/chrome/file", { path: join(home, "elsewhere", "x.txt") });
    expect(outside.status).toBe(403);
    expect(await outside.json()).toMatchObject({ ok: false, error: "Path is outside allowed workspace roots" });
    expect((await get("/chrome/file", { path: "/etc/hostname" })).status).toBe(403);
    expect((await get("/chrome/file", { path: join(repo, ".env") })).status).toBe(403);
    expect((await get("/chrome/file", { path: join(home, ".devhq", "chrome-token") })).status).toBe(403);
    expect((await get("/chrome/file", { path: join(home, ".ssh", "id_ed25519") })).status).toBe(403);
    expect((await get("/chrome/file", { path: join(repo, "key-link.txt") })).status).toBe(403);
    expect((await get("/chrome/file", { path: join(repo, ".env.example") })).status).toBe(200);
  });

  test("a remote session's file answers with the remote-host note", async () => {
    const sessions = (await web.chrome.listResolvedSessions()).map((r) => r.summary);
    const remote = sessions.find((s) => s.isHome === false)!;
    expect(remote).toBeDefined();
    const res = await get("/chrome/file", { path: "src/app.ts", session: remote.key });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ ok: false, code: "REMOTE_HOST" });
  });

  test("raw serves image bytes fenced (nosniff, sandboxed) and nothing else", async () => {
    const png = await get("/chrome/file/raw", { path: join(repo, "shot.png") });
    expect(png.status).toBe(200);
    expect(png.headers.get("content-type")).toBe("image/png");
    expect(png.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await png.arrayBuffer()).equals(PNG_1PX)).toBe(true);

    const svg = await get("/chrome/file/raw", { path: join(repo, "logo.svg") });
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toContain("sandbox");

    expect((await get("/chrome/file/raw", { path: "extension/src/content.ts" })).status).toBe(415);
    expect((await get("/chrome/file/raw", { path: join(home, "elsewhere", "x.txt") })).status).toBe(403);
    expect((await get("/chrome/file/raw", { path: join(repo, "missing.png") })).status).toBe(404);
  });
});
