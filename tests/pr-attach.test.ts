/**
 * `devhq pr attach` (src/core/pr-attach.ts, media upload helper): media uploaded to GitHub's attachment host as him, the body
 * file rewritten after each upload, then `gh pr edit`. Against the gh
 * stand-in and the fake attachment host in tests/standins/gh.ts: no request
 * leaves the machine, and the real gh never runs.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import type { GhRunner } from "../src/core/pr";
import {
  attachToPr,
  contentTypeFor,
  isImage,
  markdownFor,
  MAX_IMAGE_BYTES,
  resetUploadHost,
  rewriteReference,
  setUploadHost,
  splitAttachment,
  uploadAsset,
  uploadToken,
} from "../src/core/pr-attach";
import { DevhqError } from "../src/ui";
import { stripAnsi } from "./e2e-helpers";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { makeStandins, type Standins } from "./standins";
import { fakeUploadHost, type FakeUploadHost } from "./standins/gh";

const ENTRY = resolve(import.meta.dir, "..", "src", "index.ts");
const PRELOAD = resolve(import.meta.dir, "upload-host-preload.ts");

const hosts: FakeUploadHost[] = [];
afterEach(() => {
  for (const h of hosts.splice(0)) h.stop();
  resetUploadHost();
  cleanupTmpDirs();
});

function host(o: Parameters<typeof fakeUploadHost>[0] = {}): FakeUploadHost {
  const h = fakeUploadHost(o);
  hosts.push(h);
  return h;
}

/** gh as the stand-in in `set`, in `cwd`. */
const ghIn =
  (set: Standins): GhRunner =>
  async (args, cwd) => {
    const r = Bun.spawnSync(["gh", ...args], { cwd, env: { ...process.env, ...set.env } });
    return { exitCode: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  };

const TOKEN = ["auth", "token", "--hostname", "github.com"];
const REPO_URL = ["repo", "view", "--json", "url", "--jq", ".url"];
const REPO_ID = ["api", "--hostname", "github.com", "repos/acme/app", "--jq", ".id"];

/** A gh logged in as him, in github.com's acme/app, whose id is 424242, whose pr edit succeeds. */
function loggedIn(o: { token?: { stdout?: string; stderr?: string; exitCode?: number }; url?: string } = {}): Standins {
  return makeStandins({
    gh: {
      answers: [
        { args: TOKEN, stdout: "gho_personal\n", ...o.token },
        { args: REPO_URL, stdout: `${o.url ?? "https://github.com/acme/app"}\n` },
        { args: REPO_ID, stdout: "424242\n" },
        { args: ["pr", "edit"], stdout: "https://github.com/acme/app/pull/7\n" },
      ],
    },
  });
}

/** A repo-ish folder with media in it and a body file beside them. */
function media(body: string): { dir: string; bodyFile: string; png: string; gif: string; webm: string } {
  const dir = tmpDir();
  const png = join(dir, "shots", "empty-week.png");
  const gif = join(dir, "shots", "drag-a-recipe.gif");
  const webm = join(dir, "shots", "walk.webm");
  mkdirSync(join(dir, "shots"));
  writeFileSync(png, "png bytes");
  writeFileSync(gif, "gif bytes!");
  writeFileSync(webm, "webm");
  const bodyFile = join(dir, "pr-body.md");
  writeFileSync(bodyFile, body.replaceAll("$DIR", dir));
  return { dir, bodyFile, png, gif, webm };
}

describe("what GitHub shows, and how a reference to it reads", () => {
  test("images, video, and a refusal of anything else naming what it takes", () => {
    expect(contentTypeFor("a.PNG")).toBe("image/png");
    expect(contentTypeFor("a.jpeg")).toBe("image/jpeg");
    expect(contentTypeFor("w.webm")).toBe("video/webm");
    expect([isImage("a.gif"), isImage("w.mp4")]).toEqual([true, false]);
    expect(() => contentTypeFor("notes.pdf")).toThrow("notes.pdf isn't a kind of file GitHub shows from an attachment.");
  });

  test("an image is embedded with its alt text (else its file name); a video is a bare URL, which GitHub plays", () => {
    expect(markdownFor("/x/01-empty.png", "https://u/1", "Empty state")).toBe("![Empty state](https://u/1)");
    expect(markdownFor("dir/01-empty.png", "https://u/1")).toBe("![01-empty.png](https://u/1)");
    expect(markdownFor("walk.webm", "https://u/2")).toBe("https://u/2");
  });

  test("#alt text splits off only when what is left of it is a file", () => {
    const exists = (p: string) => p === "/m/a.png";
    expect(splitAttachment("/m/a.png#The week, empty", exists)).toEqual({ filePath: "/m/a.png", altText: "The week, empty" });
    expect(splitAttachment("/m/#1/b.png", exists)).toEqual({ filePath: "/m/#1/b.png" });
    expect(splitAttachment("/m/a.png", exists)).toEqual({ filePath: "/m/a.png" });
    // A # in the alt text, and one in a file's name (review D9).
    expect(splitAttachment("/m/a.png#Fix for issue #42", exists)).toEqual({ filePath: "/m/a.png", altText: "Fix for issue #42" });
    expect(splitAttachment("/m/#1.png#One", (p) => p === "/m/#1.png")).toEqual({ filePath: "/m/#1.png", altText: "One" });
  });
});

describe("rewriteReference", () => {
  const cases: [string, string, string, string, string?][] = [
    ["an embed, in place, keeping its alt text", "## Showcase\n\n![Empty state](media/01-empty.png)\n\nAfter.", "media/01-empty.png", "## Showcase\n\n![Empty state](https://u/1)\n\nAfter."],
    ["an embed that spells the path differently", "![Shot](./tmp/01-empty.png)", "/abs/tmp/01-empty.png", "![Shot](https://u/1)"],
    ["the caller's alt text over the body's", "![old label](media/01-empty.png)", "media/01-empty.png", "![Empty state](https://u/1)", "Empty state"],
    ["a video embed becomes a bare URL", "![walk](media/walk.webm)", "media/walk.webm", "https://u/1"],
    ["a link to a video becomes a bare URL, not broken markup", "[recording](media/walk.webm)", "media/walk.webm", "https://u/1"],
    ["a bare path, the words around it kept", "See /tmp/pr-media/walk.webm for it.", "/tmp/pr-media/walk.webm", "See https://u/1 for it."],
    ["a path inside an attribute", '<video src="media/walk.webm">', "media/walk.webm", '<video src="https://u/1">'],
    ["not another file with the same name", "![a](before/shot.png)\n![b](after/shot.png)", "before/shot.png", "![a](https://u/1)\n![b](after/shot.png)"],
    ["not a name that is only the end of the body's", "![x](media/01-empty.png)", "empty.png", "![x](media/01-empty.png)"],
    ["not a URL already uploaded that ends in the same name", "https://github.com/user-attachments/assets/x/walk.webm and /tmp/walk.webm", "/tmp/walk.webm", "https://github.com/user-attachments/assets/x/walk.webm and https://u/1"],
    ["a plain link to an image becomes an embed", "[see](media/01-empty.png)", "media/01-empty.png", "![see](https://u/1)"],
    ["every spelling of the file, to one upload", "![a](/tmp/m/shot.png) and ![b](m/shot.png)", "/tmp/m/shot.png", "![a](https://u/1) and ![b](https://u/1)"],
    ["an embed and a bare mention both", "![a](media/shot.png)\n\nAlso media/shot.png here.", "media/shot.png", "![a](https://u/1)\n\nAlso https://u/1 here."],
    ["nothing, when the body never names it", "Backend only.", "01-empty.png", "Backend only."],
  ];
  for (const [what, body, file, want, alt] of cases) test(what, () => expect(rewriteReference(body, file, "https://u/1", alt)).toBe(want));

  test("two files of one name: each its own embed, and a bare name in prose neither's (review D8)", () => {
    const cwd = process.cwd();
    const body = `![Before](shot.png)\n![After](after/shot.png)\n\nSee \`shot.png\`.`;
    const both = [`${cwd}/after/shot.png`, "shot.png"];
    const first = rewriteReference(body, both[0]!, "https://u/AFTER", undefined, both);
    expect(first).toBe(`![Before](shot.png)\n![After](https://u/AFTER)\n\nSee \`shot.png\`.`);
    // The second was given by its bare name: that is how it is spelled.
    expect(rewriteReference(first, both[1]!, "https://u/BEFORE", undefined, both)).toBe(`![Before](https://u/BEFORE)\n![After](https://u/AFTER)\n\nSee \`https://u/BEFORE\`.`);
    const absolute = `![Before](/w/before/shot.png)\n![After](/w/after/shot.png)\n\nSee \`shot.png\`.`;
    expect(rewriteReference(absolute, "/w/before/shot.png", "https://u/1")).toBe(`![Before](https://u/1)\n![After](/w/after/shot.png)\n\nSee \`shot.png\`.`);
  });

  test("a relative --attach matches the absolute path the body names (review D8)", () => {
    const dir = tmpDir();
    const repo = join(dir, "app");
    mkdirSync(repo);
    const was = process.cwd();
    process.chdir(repo);
    try {
      expect(rewriteReference(`![Demo](${dir}/shots/demo.png)`, "../shots/demo.png", "https://u/1")).toBe("![Demo](https://u/1)");
    } finally {
      process.chdir(was);
    }
  });

  test("a URL it just put in that ends in the same name is never rewritten again", () => {
    expect(rewriteReference("![a](/tmp/m/shot.png)", "/tmp/m/shot.png", "https://github.com/user-attachments/assets/shot.png")).toBe(
      "![a](https://github.com/user-attachments/assets/shot.png)",
    );
  });
});

describe("the token and the upload", () => {
  const answering =
    (stdout: string, exitCode = 0, stderr = ""): GhRunner =>
    async () => ({ exitCode, stdout, stderr });
  const refusal = async (p: Promise<unknown>): Promise<DevhqError> => {
    try {
      await p;
    } catch (err) {
      return err as DevhqError;
    }
    throw new Error("expected a refusal");
  };

  test("the token is github.com's, whatever host gh defaults to (review D5)", async () => {
    const asked: string[][] = [];
    await uploadToken(async (args) => (asked.push(args), { exitCode: 0, stdout: "gho_mine\n", stderr: "" }), "/");
    expect(asked).toEqual([TOKEN]);
  });

  test("his own token from gh auth token; none, or an installation token, is NO_UPLOAD_TOKEN", async () => {
    expect(await uploadToken(answering("gho_mine\n"), "/")).toBe("gho_mine");
    const none = await refusal(uploadToken(answering("", 1, "no oauth token found for github.com\n"), "/"));
    expect([none.code, none.message]).toEqual(["NO_UPLOAD_TOKEN", "No GitHub login to upload the media as: gh has no login here (no oauth token found for github.com)."]);
    expect(none.detail?.hint).toBe("Skip the media, or log in first: gh auth login");
    expect((await refusal(uploadToken(answering("ghs_app\n"), "/"))).message).toBe("No GitHub login to upload the media as: gh's token is a GitHub App's installation token, which the host refuses.");
  });

  test("posts the bytes to the host as him, naming the file, its type and the repository, and returns the asset's URL", async () => {
    const h = host();
    setUploadHost(h.url);
    const url = await uploadAsset({ repositoryId: "42", filePath: "/tmp/01-empty.png", body: new Blob(["\x01\x02\x03"]), token: "gho_x", fetch });
    expect(url).toBe("https://github.com/user-attachments/assets/1-01-empty.png");
    expect(h.uploads).toEqual([{ name: "01-empty.png", contentType: "image/png", repositoryId: "42", authorization: "Bearer gho_x", bytes: 3, url }]);
  });

  test("a redirect is never followed: neither the token nor the file goes on (review D5, D13)", async () => {
    const elsewhere = host();
    setUploadHost(host({ redirectTo: `${elsewhere.url}?name=a.png` }).url);
    const said = await refusal(uploadAsset({ repositoryId: "1", filePath: "a.png", body: new Blob(["\x01"]), token: "gho_x", fetch }));
    expect([said.code, said.message]).toEqual(["ATTACH_FAILED", "The upload of a.png was answered with a redirect (307), which devhq doesn't follow."]);
    expect(elsewhere.uploads).toEqual([]);
  });

  test("a 404 is named as the token's doing; any other failure gives its status and what GitHub said", async () => {
    setUploadHost(host({ fail: 1, status: 404 }).url);
    const four = await refusal(uploadAsset({ repositoryId: "1", filePath: "a.png", body: new Blob(["\x01"]), token: "ghs_x", fetch }));
    expect([four.message, four.detail?.why]).toEqual(["GitHub refused the upload of a.png (404).", "The attachment host answers 404 to a token that isn't a person's own."]);
    setUploadHost(host({ fail: 1, status: 422 }).url);
    expect((await refusal(uploadAsset({ repositoryId: "1", filePath: "a.png", body: new Blob(["\x01"]), token: "gho_x", fetch }))).message).toBe("The upload of a.png failed (422): upload refused");
  });
});

describe("attachToPr", () => {
  test("uploads each file, rewriting its reference where the body has one and adding it at the end where not, then gh pr edit", async () => {
    const h = host();
    setUploadHost(h.url);
    const set = loggedIn();
    const m = media("### Showcase\n\n**The empty week.**\n\n![The week](shots/empty-week.png)\n\nAlso $DIR/shots/walk.webm.\n");
    const told: string[] = [];
    const done = await attachToPr(
      { pr: "7", bodyFile: m.bodyFile, attachments: [`${m.png}#The empty week`, m.gif, m.webm], cwd: m.dir },
      { gh: ghIn(set), fetch, attached: (p) => told.push(p) },
    );
    const [png, gif, webm] = h.uploads.map((u) => u.url!);
    expect(done.attached.map((a) => a.url)).toEqual([png, gif, webm]);
    expect(told).toEqual([m.png, m.gif, m.webm]);
    expect(h.uploads.map((u) => [u.name, u.contentType, u.repositoryId, u.authorization, u.bytes])).toEqual([
      ["empty-week.png", "image/png", "424242", "Bearer gho_personal", 9],
      ["drag-a-recipe.gif", "image/gif", "424242", "Bearer gho_personal", 10],
      ["walk.webm", "video/webm", "424242", "Bearer gho_personal", 4],
    ]);
    expect(readFileSync(m.bodyFile, "utf8")).toBe(`### Showcase\n\n**The empty week.**\n\n![The empty week](${png})\n\nAlso ${webm}.\n\n![drag-a-recipe.gif](${gif})\n`);
    expect(set.calls("gh").map((c) => [c.argv, c.cwd])).toEqual([
      [REPO_URL, m.dir],
      [REPO_ID, m.dir],
      [TOKEN, m.dir],
      [["pr", "edit", "7", "--body-file", m.bodyFile], m.dir],
    ]);
  });

  test("a repository on another host (GitHub Enterprise) is refused before the token is read or anything sent (review D5)", async () => {
    const h = host();
    setUploadHost(h.url);
    const set = loggedIn({ url: "https://ghe.corp.example/acme/app" });
    const m = media("![x](shots/empty-week.png)\n");
    await expect(attachToPr({ pr: "7", bodyFile: m.bodyFile, attachments: [m.png], cwd: m.dir }, { gh: ghIn(set), fetch })).rejects.toThrow(
      "This repository is on ghe.corp.example, not github.com: devhq uploads media for github.com only.",
    );
    expect(set.calls("gh").map((c) => c.argv)).toEqual([REPO_URL]);
    expect(h.uploads).toEqual([]);
  });

  test("an upload failing part-way keeps the ones before it in the body file, and leaves the pull request as it was", async () => {
    const h = host({ fail: 2 });
    setUploadHost(h.url);
    const set = loggedIn();
    const m = media("![a](shots/empty-week.png)\n![b](shots/drag-a-recipe.gif)\n");
    let caught: DevhqError | null = null;
    try {
      await attachToPr({ pr: "7", bodyFile: m.bodyFile, attachments: [m.png, m.gif], cwd: m.dir }, { gh: ghIn(set), fetch });
    } catch (err) {
      caught = err as DevhqError;
    }
    expect(caught?.message).toBe("The upload of drag-a-recipe.gif failed (500): upload refused");
    expect(caught?.detail?.why).toBe(`The 1 upload before it is in ${m.bodyFile}.`);
    expect(readFileSync(m.bodyFile, "utf8")).toBe(`![a](${h.uploads[0].url})\n![b](shots/drag-a-recipe.gif)\n`);
    expect(set.calls("gh").map((c) => c.argv[0])).toEqual(["repo", "api", "auth"]);
  });

  test("a file that isn't there, isn't media GitHub shows or is too big is refused before anything is uploaded", async () => {
    const h = host();
    setUploadHost(h.url);
    const set = loggedIn();
    const m = media("body\n");
    const big = join(m.dir, "shots", "huge.png");
    writeFileSync(big, Buffer.alloc(MAX_IMAGE_BYTES + 1));
    const pdf = join(m.dir, "notes.pdf");
    writeFileSync(pdf, "%PDF");
    for (const [file, said] of [
      [join(m.dir, "nope.png"), `No such file to attach: ${join(m.dir, "nope.png")}`],
      [pdf, "notes.pdf isn't a kind of file GitHub shows from an attachment."],
      [big, "huge.png is 10.0 MB; GitHub takes images up to 10 MB."],
    ]) {
      await expect(attachToPr({ pr: "7", bodyFile: m.bodyFile, attachments: [m.png, file], cwd: m.dir }, { gh: ghIn(set), fetch })).rejects.toThrow(said);
    }
    expect(h.uploads).toEqual([]);
    expect(set.calls("gh")).toEqual([]);
  });
});

describe("devhq pr attach", () => {
  /** Run devhq with the fake host preloaded: async, so the host in this process can answer. */
  async function devhq(args: string[], o: { cwd: string; set: Standins; host: FakeUploadHost }) {
    const home = tmpDir();
    const proc = Bun.spawn(["bun", "run", "--preload", PRELOAD, ENTRY, ...args], {
      cwd: o.cwd,
      env: { ...process.env, ...o.set.env, HOME: home, DEVHQ_HOME: home, DEVHQ_TEST_UPLOAD_HOST: o.host.url },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout: stripAnsi(stdout), stderr: stripAnsi(stderr), code };
  }

  test("uploads, rewrites the body file and edits the pull request; --attach is given once per file, alt text after #", async () => {
    const h = host();
    const set = loggedIn();
    const m = media("![x](shots/empty-week.png)\n");
    const r = await devhq(["pr", "attach", "7", "--body-file", m.bodyFile, "--attach", `${m.png}#The empty week`, "--attach", m.gif], { cwd: m.dir, set, host: h });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`${m.png} → ${h.uploads[0].url}`);
    expect(r.stdout).toContain("Attached 2 files to pull request 7, and updated its description.");
    expect(readFileSync(m.bodyFile, "utf8")).toBe(`![The empty week](${h.uploads[0].url})\n\n![drag-a-recipe.gif](${h.uploads[1].url})\n`);
    expect(set.calls("gh").at(-1)!.argv).toEqual(["pr", "edit", "7", "--body-file", m.bodyFile]);
  });

  test("exits 3, skip the media, when gh has no login to upload as, and uploads nothing", async () => {
    const h = host();
    const set = loggedIn({ token: { stdout: "", stderr: "no oauth token found for github.com\n", exitCode: 1 } });
    const m = media("![x](shots/empty-week.png)\n");
    const r = await devhq(["pr", "attach", "7", "--body-file", m.bodyFile, "--attach", m.png], { cwd: m.dir, set, host: h });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("No GitHub login to upload the media as: gh has no login here (no oauth token found for github.com).");
    expect(h.uploads).toEqual([]);
    expect(readFileSync(m.bodyFile, "utf8")).toBe("![x](shots/empty-week.png)\n");
  });

  test("an upload failing part-way exits 1 with the body file keeping the first", async () => {
    const h = host({ fail: 2 });
    const set = loggedIn();
    const m = media("![a](shots/empty-week.png)\n![b](shots/drag-a-recipe.gif)\n");
    const r = await devhq(["pr", "attach", "7", "--body-file", m.bodyFile, "--attach", m.png, "--attach", m.gif], { cwd: m.dir, set, host: h });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("The upload of drag-a-recipe.gif failed (500)");
    // The why, wrapped as devhq wraps it.
    expect(r.stdout.replace(/\s+/g, " ")).toContain(`The 1 upload before it is in ${m.bodyFile}.`);
    expect(readFileSync(m.bodyFile, "utf8")).toContain(h.uploads[0].url!);
    expect(set.calls("gh").some((c) => c.argv[1] === "edit")).toBe(false);
  });

  test("without a file to attach, or with a flag it doesn't take, it says how it is used", async () => {
    const h = host();
    const set = loggedIn();
    const m = media("body\n");
    for (const args of [["pr", "attach", "7", "--body-file", m.bodyFile], ["pr", "attach", "7", "--body-file", m.bodyFile, "--attach", m.png, "--bogus"]]) {
      const r = await devhq(args, { cwd: m.dir, set, host: h });
      expect(r.code).toBe(1);
      expect(r.stderr + r.stdout).toContain("Usage: devhq pr attach <pr> --body-file <file> --attach <path>[#alt text]");
    }
    expect(set.calls("gh")).toEqual([]);
  });
});
