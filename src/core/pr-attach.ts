/**
 * `devhq pr attach`:
 * upload media to GitHub's user-attachments host and patch it into a pull
 * request's description, so a reviewer sees it and no binary is ever
 * committed. The pr-media skill runs it.
 *
 * The host takes only a person's token: it answers 404 to a GitHub App's
 * installation token (`ghs_`, cli/cli#14309). devhq's gh runs as him, so
 * `gh auth token --hostname github.com` is that token; with none, there is
 * nothing to upload as, and the caller skips the media (the command exits
 * 3). The token goes to github.com's own upload host and nowhere else: a
 * repository on another host (GitHub Enterprise) is refused before any
 * upload, and a redirect is never followed.
 *
 * The body file is rewritten after each upload, not once at the end: an
 * uploaded asset is on GitHub from then on, and a later failure would
 * otherwise leave its URL recorded nowhere.
 */
import { existsSync, readFileSync, statSync } from "fs";
import { basename, extname, resolve } from "path";
import { writeFileAtomically } from "./atomic-file";
import type { GhResult, GhRunner } from "./pr";
import { DevhqError } from "../ui";

export const UPLOAD_HOST = "https://uploads.github.com/user-attachments/assets";

let uploadHost = UPLOAD_HOST;

/** Upload to `url` instead, until resetUploadHost: the suite's fake host (tests/standins/gh.ts). */
export function setUploadHost(url: string): void {
  uploadHost = url;
}

export function resetUploadHost(): void {
  uploadHost = UPLOAD_HOST;
}

/** The formats GitHub renders inline from an attachment URL. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

/** GitHub refuses larger images; its video allowance is higher, and plan-dependent. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** The error code of "there is no token the host would take": the command exits 3 on it. */
export const NO_UPLOAD_TOKEN = "NO_UPLOAD_TOKEN";

export function contentTypeFor(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  const type = CONTENT_TYPES[ext];
  if (!type) {
    throw new DevhqError(`${basename(filePath)} isn't a kind of file GitHub shows from an attachment.`, "ATTACH_REFUSED", {
      hint: `It takes ${Object.keys(CONTENT_TYPES).join(", ")}.`,
    });
  }
  return type;
}

export const isImage = (filePath: string): boolean => contentTypeFor(filePath).startsWith("image/");

/**
 * Split `<path>` or `<path>#Alt text`. A `#` inside a file's or a folder's
 * name is no separator, nor is one in the alt text: the split is at the
 * last `#` whose left side names a file that exists, and none when the
 * whole entry does.
 */
export function splitAttachment(entry: string, exists: (p: string) => boolean = existsSync): { filePath: string; altText?: string } {
  if (exists(entry)) return { filePath: entry };
  for (let hash = entry.lastIndexOf("#"); hash > 0; hash = entry.lastIndexOf("#", hash - 1)) {
    const left = entry.slice(0, hash);
    if (exists(left)) return { filePath: left, altText: entry.slice(hash + 1) };
  }
  return { filePath: entry };
}

/**
 * One markdown reference to an uploaded asset. A video is a bare URL:
 * GitHub expands that into a player, where an image embed of a video
 * renders as a broken image.
 */
export function markdownFor(filePath: string, url: string, altText?: string): string {
  return isImage(filePath) ? `![${altText || basename(filePath)}](${url})` : url;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A path's tails that keep a folder: `/w/shots/a.png` gives `w/shots/a.png` and `shots/a.png`, never `a.png`. */
function folderTails(filePath: string): string[] {
  const segments = resolve(filePath).split("/").filter(Boolean);
  return segments.slice(0, -1).map((_, i) => segments.slice(i).join("/"));
}

/**
 * The ways a body may spell one file: as it was given, its absolute path,
 * and each tail of that which keeps a folder, so a capture writing an
 * absolute path still matches a body that says `media/01-empty.png`, and
 * `--attach ../shots/a.png` one that says `/w/shots/a.png`. Never the bare
 * file name, unless it was given so: `before/shot.png` and `after/shot.png`
 * are both `shot.png`. A tail another of the files shares is neither's.
 * Longest first.
 */
function pathSpellings(filePath: string, others: readonly string[]): string[] {
  const own = resolve(filePath);
  const shared = new Set(others.filter((o) => resolve(o) !== own).flatMap(folderTails));
  const tails = folderTails(filePath)
    .filter((t) => !shared.has(t))
    .flatMap((t) => [t, `./${t}`]);
  return [...new Set([filePath, own, ...tails])].sort((a, b) => b.length - a.length);
}

/**
 * Replace each reference to `filePath` in `body` with the uploaded URL,
 * where the author put it; the body unchanged when it has none, so the
 * caller can append instead. Matching is on the path as the body spells it
 * (pathSpellings), `others` the rest of the files being attached: one
 * description may hold `before/shot.png` and `after/shot.png`, and
 * rewriting both to the first upload would show the reader one image twice.
 */
export function rewriteReference(body: string, filePath: string, url: string, altText?: string, others: readonly string[] = []): string {
  const image = isImage(filePath);
  let out = body;
  let matched = false;
  for (const spelling of pathSpellings(filePath, others)) {
    const escaped = escapeRegExp(spelling);
    // An embed or link whose target is exactly this path, first, so the bare
    // pattern below never sees a path already inside one.
    const linked = new RegExp(`(!?)\\[([^\\]]*)\\]\\(\\s*${escaped}\\s*\\)`, "g");
    if (linked.test(out)) {
      out = out.replace(linked, (_m, bang: string, label: string) => (image ? `${bang || "!"}[${altText || label}](${url})` : url));
      matched = true;
    }
    // A bare mention, bounded at both ends so it can't take in the markup
    // beside it. Both forms run: one body may embed the file and name it in
    // prose too, and a local path left behind is a dead link to the reader.
    const bare = new RegExp(`(^|[\\s("'\`<])${escaped}(?=$|[\\s)"'\`>,.;!?])`, "gm");
    if (bare.test(out)) {
      out = out.replace(bare, (_m, lead: string) => `${lead}${url}`);
      matched = true;
    }
  }
  return matched ? out : body;
}

/** The first line gh wrote on stderr, which is its reason. */
const ghReason = (r: GhResult): string => r.stderr.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? `gh exited ${r.exitCode}`;

/** The one host devhq uploads media for: github.com, through its own upload host. */
const GITHUB = "github.com";

/** His own github.com token, from `gh auth token`; refused as NO_UPLOAD_TOKEN when gh has none the host would take. */
export async function uploadToken(gh: GhRunner, cwd: string): Promise<string> {
  const r = await gh(["auth", "token", "--hostname", GITHUB], cwd);
  const token = r.exitCode === 0 ? r.stdout.trim() : "";
  if (token && !token.startsWith("ghs_")) return token;
  const why = r.exitCode !== 0 ? `gh has no login here (${ghReason(r)})` : token ? "gh's token is a GitHub App's installation token, which the host refuses" : "gh printed no token";
  throw new DevhqError(`No GitHub login to upload the media as: ${why}.`, NO_UPLOAD_TOKEN, {
    why: "GitHub's attachment host takes only a person's token, so the upload runs as your own GitHub login.",
    hint: "Skip the media, or log in first: gh auth login",
  });
}

/**
 * The numeric id of the repository gh finds in `cwd`, which the host
 * requires. The repository must be on github.com: its URL says where (`gh
 * repo view`), and one on another host is refused, since its media would go
 * to github.com. The id comes from github.com's API, since `gh repo view`
 * has no field for it.
 */
export async function repositoryId(gh: GhRunner, cwd: string): Promise<string> {
  const view = await gh(["repo", "view", "--json", "url", "--jq", ".url"], cwd);
  if (view.exitCode !== 0) {
    throw new DevhqError(`Couldn't tell which GitHub repository this is: ${ghReason(view)}.`, "ATTACH_NO_REPO", { hint: "Run it from inside the repo whose pull request it is." });
  }
  const at = /^https:\/\/([^/\s]+)\/([^/\s]+)\/([^/\s]+?)\/?$/.exec(view.stdout.trim());
  if (!at) throw new DevhqError(`gh gave this repository no URL devhq can read (${JSON.stringify(view.stdout.trim())}).`, "ATTACH_NO_REPO");
  const [, host, owner, name] = at;
  if (host!.toLowerCase() !== GITHUB) {
    throw new DevhqError(`This repository is on ${host}, not github.com: devhq uploads media for github.com only.`, "ATTACH_NOT_GITHUB", {
      why: "The upload goes to github.com's attachment host with your github.com login; nothing of another host's is sent there.",
      hint: "Put the media into the pull request on that host yourself, or skip it.",
    });
  }
  const r = await gh(["api", "--hostname", GITHUB, `repos/${owner}/${name}`, "--jq", ".id"], cwd);
  if (r.exitCode !== 0) {
    throw new DevhqError(`Couldn't tell which GitHub repository this is: ${ghReason(r)}.`, "ATTACH_NO_REPO", { hint: "Run it from inside the repo whose pull request it is." });
  }
  const id = r.stdout.trim();
  if (!/^\d+$/.test(id)) throw new DevhqError(`GitHub gave this repository no numeric id (gh printed ${JSON.stringify(id)}).`, "ATTACH_NO_REPO");
  return id;
}

/** Upload one file, its contents as `body` (Bun.file streams it), returning its `github.com/user-attachments/assets/…` URL. */
export async function uploadAsset(o: { repositoryId: string; filePath: string; body: Blob; token: string; fetch: typeof fetch }): Promise<string> {
  const name = basename(o.filePath);
  const contentType = contentTypeFor(o.filePath);
  const query = new URLSearchParams({ name, content_type: contentType, repository_id: o.repositoryId });
  // A redirect is never followed: the token and the file go to this host only.
  const res = await o.fetch(`${uploadHost}?${query}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${o.token}`, Accept: "application/json", "Content-Type": contentType },
    body: o.body,
    redirect: "manual",
  });
  if (res.status >= 300 && res.status < 400) {
    throw new DevhqError(`The upload of ${name} was answered with a redirect (${res.status}), which devhq doesn't follow.`, "ATTACH_FAILED", {
      why: "devhq sends your token and the file to GitHub's upload host and nowhere else.",
    });
  }
  if (res.status === 404) {
    throw new DevhqError(`GitHub refused the upload of ${name} (404).`, "ATTACH_FAILED", {
      why: "The attachment host answers 404 to a token that isn't a person's own.",
      hint: "Log in to gh as yourself: gh auth login",
    });
  }
  if (!res.ok) {
    const said = await res.text().catch(() => "");
    throw new DevhqError(`The upload of ${name} failed (${res.status})${said ? `: ${said.trim().slice(0, 200)}` : "."}`, "ATTACH_FAILED");
  }
  const data = (await res.json().catch(() => ({}))) as { url?: unknown };
  if (typeof data.url !== "string" || !data.url) throw new DevhqError(`GitHub took ${name} but gave no URL for it.`, "ATTACH_FAILED");
  return data.url;
}

export interface AttachAsk {
  /** The pull request, as gh names one: its number, its URL or its branch. */
  pr: string;
  bodyFile: string;
  /** Each `<path>` or `<path>#Alt text`. */
  attachments: string[];
  /** The repo's folder, where gh finds the repository. */
  cwd: string;
}

export interface AttachDeps {
  gh: GhRunner;
  fetch: typeof fetch;
  /** Told each upload as it lands. */
  attached?: (filePath: string, url: string) => void;
}

interface Media {
  filePath: string;
  altText?: string;
}

/** Everything wrong with the files asked for, before anything is uploaded: a typo never leaves half a run. Paths are the caller's folder's. */
function mediaOf(entries: readonly string[]): Media[] {
  return entries.map((entry) => {
    const media = splitAttachment(entry);
    if (!existsSync(media.filePath)) throw new DevhqError(`No such file to attach: ${media.filePath}`, "ATTACH_REFUSED");
    const stat = statSync(media.filePath);
    if (!stat.isFile()) throw new DevhqError(`${media.filePath} isn't a file.`, "ATTACH_REFUSED");
    if (isImage(media.filePath) && stat.size > MAX_IMAGE_BYTES) {
      throw new DevhqError(`${basename(media.filePath)} is ${(stat.size / 1024 / 1024).toFixed(1)} MB; GitHub takes images up to 10 MB.`, "ATTACH_REFUSED", {
        hint: "For a GIF, fewer frames or a narrower --width in pr_media.py.",
      });
    }
    return media;
  });
}

/**
 * Upload each file, rewriting the body file after each so a failure keeps
 * every upload that landed, then patch the body onto the pull request with
 * `gh pr edit`. Returns what was uploaded, in order.
 */
export async function attachToPr(ask: AttachAsk, deps: AttachDeps): Promise<{ attached: { filePath: string; url: string }[] }> {
  if (!existsSync(ask.bodyFile)) throw new DevhqError(`No body file at ${ask.bodyFile}.`, "ATTACH_REFUSED", { hint: `Write it first: gh pr view ${ask.pr} --json body --jq .body > ${ask.bodyFile}` });
  const media = mediaOf(ask.attachments);
  // The repository first: one on another host is refused before the token is even read.
  const repo = await repositoryId(deps.gh, ask.cwd);
  const token = await uploadToken(deps.gh, ask.cwd);
  let body = readFileSync(ask.bodyFile, "utf8");
  const attached: { filePath: string; url: string }[] = [];
  for (const m of media) {
    let url: string;
    try {
      url = await uploadAsset({ repositoryId: repo, filePath: m.filePath, body: Bun.file(m.filePath), token, fetch: deps.fetch });
    } catch (err) {
      const e = err instanceof DevhqError ? err : new DevhqError(`The upload of ${basename(m.filePath)} failed: ${err instanceof Error ? err.message : String(err)}`, "ATTACH_FAILED");
      const kept = attached.length === 0 ? "Nothing was uploaded before it." : `The ${attached.length} upload${attached.length === 1 ? "" : "s"} before it ${attached.length === 1 ? "is" : "are"} in ${ask.bodyFile}.`;
      throw new DevhqError(e.message, e.code, { why: [e.detail?.why, kept].filter(Boolean).join(" "), hint: e.detail?.hint ?? "The pull request's description wasn't changed. Run it again for the rest." });
    }
    const rewritten = rewriteReference(
      body,
      m.filePath,
      url,
      m.altText,
      media.map((other) => other.filePath),
    );
    body = rewritten === body ? `${body.trimEnd()}\n\n${markdownFor(m.filePath, url, m.altText)}\n` : rewritten;
    writeFileAtomically(ask.bodyFile, body);
    attached.push({ filePath: m.filePath, url });
    deps.attached?.(m.filePath, url);
  }
  const edit = await deps.gh(["pr", "edit", ask.pr, "--body-file", ask.bodyFile], ask.cwd);
  if (edit.exitCode !== 0) {
    throw new DevhqError(`The media is uploaded, but gh couldn't update pull request ${ask.pr}: ${ghReason(edit)}.`, "ATTACH_EDIT_FAILED", {
      why: `${ask.bodyFile} holds the description with every upload in it.`,
      hint: `Once gh works: gh pr edit ${ask.pr} --body-file ${ask.bodyFile}`,
    });
  }
  return { attached };
}
