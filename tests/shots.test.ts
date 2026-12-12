/**
 * A folder workspace's shots/ (core/shots.ts) and the fenced route that
 * serves them (web/shots.ts): listed newest first with captions, kept
 * until the folder changes; served only from inside shots/, only as the
 * types it allows, sandboxed and never sniffed; refused for `..`, a link
 * out, SVG and any other type.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeSync, mkdirSync, realpathSync, statSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { registerWorkspace } from "../src/core/registry";
import { listShots, openFenced, shotUrl } from "../src/core/shots";
import { getWorkspaceByUid, type Workspace } from "../src/core/workspaces";
import { SHOT_CSP, shotRoute } from "../src/web/shots";
import { cleanupTmpDirs, tmpDir } from "./helpers";

let root: string;
beforeEach(() => {
  root = tmpDir();
  setDbPath(join(root, "devhq.db"));
});
afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

/** A workspace folder registered with `layout`, on this machine. */
function workspace(layout: "folder" | "worktree", name = "cart-tax"): Workspace {
  const dir = join(root, "workspaces", name);
  mkdirSync(dir, { recursive: true });
  const { uid } = registerWorkspace("shop", join(root, "repos", "shop"), { dir, branch: name, index: 1, created_at: "2026-11-30T00:00:00Z", layout });
  return getWorkspaceByUid(uid)!;
}

function shot(ws: Workspace, name: string, bytes: Uint8Array | string = PNG, at?: number): string {
  const path = join(ws.dir, "shots", name);
  mkdirSync(join(ws.dir, "shots"), { recursive: true });
  writeFileSync(path, bytes);
  if (at !== undefined) utimesSync(path, at / 1000, at / 1000);
  return path;
}

const get = (path: string, headers: Record<string, string> = {}, method = "GET") =>
  shotRoute(new Request(`http://127.0.0.1:8558${path}`, { method, headers }), new URL(`http://127.0.0.1:8558${path}`).pathname)!;

describe("listing shots/", () => {
  test("a folder workspace's pictures and clips, newest first, each captioned by its name; nothing else in it", () => {
    const ws = workspace("folder");
    shot(ws, "before-cart.png", PNG, Date.parse("2026-11-30T10:00:00Z"));
    shot(ws, "after_cart.webp", PNG, Date.parse("2026-11-30T10:05:00Z"));
    shot(ws, "checkout run.mp4", "clip", Date.parse("2026-11-30T10:03:00Z"));
    shot(ws, "diagram.svg", "<svg/>");
    shot(ws, "notes.txt", "x");
    shot(ws, ".hidden.png");
    mkdirSync(join(ws.dir, "shots", "folder.png"));
    writeFileSync(join(ws.dir, "secret.png"), PNG);
    symlinkSync(join(ws.dir, "secret.png"), join(ws.dir, "shots", "leak.png"));
    const shots = listShots(ws)!;
    expect(shots.map((s) => [s.name, s.caption, s.kind, s.type])).toEqual([
      ["after_cart.webp", "after cart", "still", "image/webp"],
      ["checkout run.mp4", "checkout run", "clip", "video/mp4"],
      ["before-cart.png", "before cart", "still", "image/png"],
    ]);
  });

  test("kept until the folder changes, then read again; never kept from a moment the folder was still changing", () => {
    const ws = workspace("folder");
    shot(ws, "one.png");
    // Read as it was just written, the listing isn't kept: a second save in the same tick would leave the mtime as it is.
    const fresh = listShots(ws);
    shot(ws, "two.png");
    const earlier = new Date(Date.now() - 60_000);
    utimesSync(join(ws.dir, "shots"), earlier, earlier);
    const settled = listShots(ws)!;
    expect(settled).not.toBe(fresh!);
    expect(settled.map((s) => s.name).sort()).toEqual(["one.png", "two.png"]);
    expect(listShots(ws)).toBe(settled);
    shot(ws, "three.png");
    expect(listShots(ws)!.map((s) => s.name).sort()).toEqual(["one.png", "three.png", "two.png"]);
  });

  test("the listings kept are bounded: past the last 256 folders listed, the oldest is read again (review E6)", () => {
    const earlier = new Date(Date.now() - 60_000);
    const settled = (name: string) => {
      const ws = workspace("folder", name);
      shot(ws, "one.png");
      utimesSync(join(ws.dir, "shots"), earlier, earlier);
      return ws;
    };
    const first = settled("first");
    const kept = listShots(first)!;
    expect(listShots(first)).toBe(kept);
    for (let i = 0; i < 256; i++) listShots(settled(`other-${i}`));
    expect(listShots(first)).not.toBe(kept);
  });

  test("a worktree-layout workspace has none; a folder workspace's is empty until its agent saves one, and a shots/ that is a link is none", () => {
    expect(listShots(workspace("worktree", "plain"))).toBeNull();
    const ws = workspace("folder");
    expect(listShots(ws)).toEqual([]);
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "x.png"), PNG);
    symlinkSync(elsewhere, join(ws.dir, "shots"));
    expect(listShots(ws)).toEqual([]);
    expect(listShots({ ...ws, machine: "win-desk" })).toBeNull();
  });
});

describe("openFenced: the file looked at, and no other (review G3)", () => {
  test("opens a file at its real path; refuses one reached through a folder that is a link (as one swapped in after the look), or a different file", () => {
    const real = realpathSync(tmpDir());
    writeFileSync(join(real, "note.md"), "mine");
    writeFileSync(join(real, "other.md"), "other");
    const link = join(tmpDir(), "linked");
    symlinkSync(real, link);
    const { ino } = statSync(join(real, "note.md"));
    const fd = openFenced(join(real, "note.md"), ino);
    expect(fd).not.toBeNull();
    closeSync(fd!);
    // O_NOFOLLOW checks the last step alone: the folder above it is caught by what the descriptor says it opened.
    expect(openFenced(join(link, "note.md"), ino)).toBeNull();
    expect(openFenced(join(real, "other.md"), ino)).toBeNull();
    symlinkSync(join(real, "note.md"), join(real, "alias.md"));
    expect(openFenced(join(real, "alias.md"), ino)).toBeNull();
  });
});

describe("GET /shots/<workspace uid>/<name>", () => {
  test("serves a shot as its type, sandboxed with no source of its own and never sniffed", async () => {
    const ws = workspace("folder");
    shot(ws, "after cart.png");
    const r = get(shotUrl(ws.uid, "after cart.png"));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(r.headers.get("content-security-policy")).toBe(SHOT_CSP);
    expect(SHOT_CSP).toBe("default-src 'none'; sandbox");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("content-length")).toBe(String(PNG.length));
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(PNG);
  });

  test("refuses `..`, however it is written", () => {
    const ws = workspace("folder");
    shot(ws, "ok.png");
    // As a path segment, plain or encoded, the URL drops it before any route sees the path.
    for (const name of ["..", "%2e%2e", ".%2E", "../../devhq.db"]) expect(get(`/shots/${ws.uid}/${name}`)).toBeNull();
    for (const name of ["..%2Fsecret.png", "%2E%2E%2F%2E%2E%2Fdevhq.db", "%2e%2e%2fok.png", "sub%2Fok.png", ".hidden.png", "%00.png"]) {
      const r = get(`/shots/${ws.uid}/${name}`);
      expect([name, r.status]).toEqual([name, 403]);
      expect(r.headers.get("content-security-policy")).toBe(SHOT_CSP);
    }
  });

  test("refuses a link that leads out of shots/, or to a type it may not hold", () => {
    const ws = workspace("folder");
    writeFileSync(join(ws.dir, "secret.png"), PNG);
    shot(ws, "drawing.svg", "<svg onload='alert(1)'/>");
    mkdirSync(join(ws.dir, "shots"), { recursive: true });
    symlinkSync(join(ws.dir, "secret.png"), join(ws.dir, "shots", "leak.png"));
    symlinkSync(join(root, "devhq.db"), join(ws.dir, "shots", "ledger.png"));
    symlinkSync(join(ws.dir, "shots", "drawing.svg"), join(ws.dir, "shots", "drawing.png"));
    for (const name of ["leak.png", "ledger.png", "drawing.png"]) expect([name, get(shotUrl(ws.uid, name)).status]).toEqual([name, 403]);
  });

  test("refuses SVG and every type it doesn't allow, whatever the file holds", () => {
    const ws = workspace("folder");
    for (const name of ["drawing.svg", "page.html", "notes.txt", "run.sh", "clip.mov", "noextension"]) {
      shot(ws, name, "<svg/>");
      expect([name, get(shotUrl(ws.uid, name)).status]).toEqual([name, 403]);
    }
  });

  test("a shot that isn't there, a workspace that isn't, a removed one, and a worktree-layout one: not found", () => {
    const ws = workspace("folder");
    shot(ws, "ok.png");
    expect(get(shotUrl(ws.uid, "missing.png")).status).toBe(404);
    expect(get(shotUrl("0000000000000000", "ok.png")).status).toBe(404);
    const plain = workspace("worktree", "plain");
    mkdirSync(join(plain.dir, "shots"));
    writeFileSync(join(plain.dir, "shots", "ok.png"), PNG);
    expect(get(shotUrl(plain.uid, "ok.png")).status).toBe(404);
    getDb().run("UPDATE workspaces SET removed_at = 1 WHERE uid = ?", [ws.uid]);
    expect(get(shotUrl(ws.uid, "ok.png")).status).toBe(404);
  });

  test("a clip answers the byte ranges a phone's player asks for; HEAD and a known copy send no body", async () => {
    const ws = workspace("folder");
    const bytes = new Uint8Array(1_000).map((_, i) => i % 256);
    shot(ws, "run.mp4", bytes);
    const url = shotUrl(ws.uid, "run.mp4");
    const part = get(url, { range: "bytes=0-1" });
    expect([part.status, part.headers.get("content-range"), part.headers.get("content-type")]).toEqual([206, "bytes 0-1/1000", "video/mp4"]);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.slice(0, 2));
    const tail = get(url, { range: "bytes=-10" });
    expect([tail.status, tail.headers.get("content-range")]).toEqual([206, "bytes 990-999/1000"]);
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(bytes.slice(990));
    const rest = get(url, { range: "bytes=500-" });
    expect((await rest.arrayBuffer()).byteLength).toBe(500);
    expect(get(url, { range: "bytes=1000-" }).status).toBe(416);
    const head = get(url, {}, "HEAD");
    expect([head.status, head.headers.get("content-length"), await head.text()]).toEqual([200, "1000", ""]);
    const etag = head.headers.get("etag")!;
    expect(get(url, { "if-none-match": etag }).status).toBe(304);
  });
});
