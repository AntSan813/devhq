/**
 * Stand-in `gh` (GitHub CLI): records its argv and cwd, then answers from
 * its fixture. The first answer whose `args` is a prefix of the argv (and,
 * when it names one, whose `cwd` is the call's folder) wins; with none, it
 * fails the way an unauthenticated gh does: exit 4, a line on stderr.
 *
 * Fixture (gh.json):
 *   answers: [{ args: ["pr", "list"], cwd?, stdout?, stdoutFile?, stderr?, exitCode?, delayMs? }]
 * `stdoutFile` is a path whose contents are the answer (a recorded gh
 * output). `cwd` tells two repos apart: gh finds its repo from the folder
 * it runs in. `delayMs` is how long it takes to answer: a slow GitHub. A
 * test that changes what GitHub says between two polls writes the fixture
 * again; each call reads it afresh.
 *
 * Like gh, `pr list` and `pr view` refuse a `--json` field they don't have,
 * before anything else, in gh's own words: the fields are gh 2.86.0's, as
 * `gh pr list --help` and `gh pr view --help` list them. So a field devhq
 * asks for that gh has never had fails here as it would against GitHub.
 */
import { readFileSync, realpathSync } from "fs";
import { fixture, record } from "./lib";

export interface GhAnswer {
  args: string[];
  cwd?: string;
  stdout?: string;
  stdoutFile?: string;
  stderr?: string;
  exitCode?: number;
  delayMs?: number;
}

export interface GhFixture {
  answers?: GhAnswer[];
}

const isPrefix = (prefix: string[], argv: string[]) => prefix.every((a, i) => argv[i] === a);

/** `gh pr list --help` and `gh pr view --help`'s JSON FIELDS, gh 2.86.0 (the two lists are the same). */
export const PR_JSON_FIELDS = [
  "additions", "assignees", "author", "autoMergeRequest", "baseRefName", "baseRefOid", "body", "changedFiles", "closed", "closedAt",
  "closingIssuesReferences", "comments", "commits", "createdAt", "deletions", "files", "fullDatabaseId", "headRefName", "headRefOid",
  "headRepository", "headRepositoryOwner", "id", "isCrossRepository", "isDraft", "labels", "latestReviews", "maintainerCanModify",
  "mergeCommit", "mergeStateStatus", "mergeable", "mergedAt", "mergedBy", "milestone", "number", "potentialMergeCommit", "projectCards",
  "projectItems", "reactionGroups", "reviewDecision", "reviewRequests", "reviews", "state", "statusCheckRollup", "title", "updatedAt", "url",
] as const;

/** gh's refusal of a `--json` field `pr list` or `pr view` doesn't have, or null when every one is. */
function unknownField(args: string[]): string | null {
  if (args[0] !== "pr" || (args[1] !== "list" && args[1] !== "view")) return null;
  const at = args.indexOf("--json");
  if (at === -1) return null;
  const bad = (args[at + 1] ?? "").split(",").find((f) => !(PR_JSON_FIELDS as readonly string[]).includes(f));
  return bad === undefined ? null : `Unknown JSON field: "${bad}"\nAvailable fields:\n${PR_JSON_FIELDS.map((f) => `  ${f}`).join("\n")}\n`;
}

/** The same folder, however either names it (a symlinked tmp dir). */
const sameDir = (a: string, b: string) => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
};

export function main(args: string[]): void {
  record("gh", args);
  const refused = unknownField(args);
  if (refused) {
    process.stderr.write(refused);
    process.exit(1);
  }
  const here = process.cwd();
  const answer = (fixture<GhFixture>("gh", {}).answers ?? []).find((a) => isPrefix(a.args, args) && (a.cwd === undefined || sameDir(a.cwd, here)));
  if (!answer) {
    process.stderr.write(`gh (stand-in): no answer scripted for: gh ${args.join(" ")}\n`);
    process.exit(4);
  }
  if (answer.delayMs) Bun.sleepSync(answer.delayMs);
  const stdout = answer.stdoutFile !== undefined ? readFileSync(answer.stdoutFile, "utf8") : (answer.stdout ?? "");
  process.stdout.write(stdout);
  if (answer.stderr) process.stderr.write(answer.stderr);
  process.exit(answer.exitCode ?? 0);
}

// ── GitHub's attachment host ────────────────────────────────────────────────

/** One upload the fake attachment host was sent. */
export interface Upload {
  name: string;
  contentType: string;
  repositoryId: string;
  /** The Authorization header it came with. */
  authorization: string | null;
  bytes: number;
  /** The URL it answered with; null for one it failed. */
  url: string | null;
}

export interface FakeUploadHost {
  /** Where to upload: give it to setUploadHost, or to a devhq through tests/upload-host-preload.ts. */
  url: string;
  uploads: Upload[];
  stop(): void;
}

/**
 * A fake of GitHub's user-attachments upload host (src/core/pr-attach.ts),
 * which the upload reaches over HTTP, not through gh. It answers each POST
 * as GitHub does, 201 with `{url}` naming a new asset, and records it;
 * `fail` (1-based) makes that upload fail with `status` (and the ones after
 * it succeed). `redirectTo` answers every upload with a 307 to that URL,
 * as a host sending the client on elsewhere would. A devhq run with
 * spawnSync would block the server's process, so a test runs devhq through
 * Bun.spawn while it serves.
 */
export function fakeUploadHost(o: { fail?: number; status?: number; redirectTo?: string } = {}): FakeUploadHost {
  const uploads: Upload[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const q = new URL(req.url).searchParams;
      const bytes = (await req.arrayBuffer()).byteLength;
      const n = uploads.length + 1;
      const failed = o.fail === n;
      const url = failed ? null : `https://github.com/user-attachments/assets/${n}-${q.get("name")}`;
      uploads.push({
        name: q.get("name") ?? "",
        contentType: req.headers.get("content-type") ?? "",
        repositoryId: q.get("repository_id") ?? "",
        authorization: req.headers.get("authorization"),
        bytes,
        url,
      });
      if (req.method !== "POST") return new Response("POST only", { status: 405 });
      if (o.redirectTo) return new Response(null, { status: 307, headers: { Location: o.redirectTo } });
      return failed ? new Response("upload refused", { status: o.status ?? 500 }) : Response.json({ id: n, url }, { status: 201 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/user-attachments/assets`, uploads, stop: () => server.stop(true) };
}
