import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "path";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { buildV1Database } from "./fixtures";
import { getDb, migrateDatabase, resetDbPath, setDbPath } from "../src/core/db";
import { mkdirSync } from "fs";
import { getReviews, getStoredPRs, syncWorkspacePRs } from "../src/core/pr-sync";
import { getWorkspaceByBranch, workspaceRepos } from "../src/core/workspaces";
import { fakeGitHub, rawPR } from "./fake-github";

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

/** The v1 fixture, migrated by this code as devhq db migrate does, opened through getDb. */
function migratedFixture() {
  const dir = tmpDir();
  // Its repos and workspaces under the temp folder, so a test can make one on disk.
  const fixture = buildV1Database(join(dir, "devhq.db"), join(dir, "root"));
  migrateDatabase(fixture.path);
  setDbPath(fixture.path);
  return { fixture, db: getDb() };
}

describe("migration 0011: review node ids", () => {
  test("backfills gh_node_id from v1's stored id, and none for v1's 0", () => {
    const { fixture, db } = migratedFixture();
    const rows = db
      .prepare("SELECT gh_review_id, typeof(gh_review_id) AS t, gh_node_id FROM pr_reviews ORDER BY id")
      .all() as { gh_review_id: string | number; t: string; gh_node_id: string | null }[];
    expect(rows).toHaveLength(fixture.counts.pr_reviews);
    for (const r of rows) {
      if (r.t === "text") expect(r.gh_node_id).toBe(r.gh_review_id as string);
      else expect(r).toEqual({ gh_review_id: 0, t: "integer", gh_node_id: null });
    }
    expect(rows.filter((r) => r.gh_node_id === null)).toHaveLength(1);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  });

  test("a node id is unique per PR", () => {
    const { db } = migratedFixture();
    const row = db.prepare("SELECT pull_request_id, gh_node_id FROM pr_reviews WHERE gh_node_id IS NOT NULL LIMIT 1").get() as {
      pull_request_id: number;
      gh_node_id: string;
    };
    expect(() =>
      db.run(
        `INSERT INTO pr_reviews (pull_request_id, gh_review_id, gh_node_id, author, state, submitted_at)
         VALUES (?, 'other', ?, 'x', 'COMMENTED', 1)`,
        [row.pull_request_id, row.gh_node_id],
      ),
    ).toThrow(/UNIQUE/);
  });

  test("a review v1 writes after a rollback gets its node id, so v2's next sync updates it", async () => {
    const { db } = migratedFixture();
    const pr = getStoredPRs().find((p) => p.state === "OPEN")!;
    // v1's syncReviews statement, verbatim.
    db.prepare(
      `INSERT INTO pr_reviews
         (pull_request_id, gh_review_id, author, state, body, submitted_at)
       VALUES ($pr, $gh, $author, $state, $body, $submitted)
       ON CONFLICT(pull_request_id, gh_review_id) DO UPDATE SET
         state = excluded.state,
         body = excluded.body,
         submitted_at = excluded.submitted_at`,
    ).run({ $pr: pr.id, $gh: "PRR_kwDOv1after", $author: "v1", $state: "COMMENTED", $body: "old", $submitted: 1 });
    expect(getReviews(pr.id).find((r) => r.author === "v1")?.gh_node_id).toBe("PRR_kwDOv1after");

    // v2's next sync of the workspace on that PR's branch, its repo on disk for gh to run in.
    const ws = getWorkspaceByBranch(pr.project, pr.head_branch)!;
    for (const r of workspaceRepos(ws)) mkdirSync(r.repo_path, { recursive: true });
    const hub = fakeGitHub();
    hub.prs.push(rawPR(pr.number, pr.head_branch));
    hub.activity.set(pr.number, {
      reviews: [{ id: "PRR_kwDOv1after", author: { login: "v1" }, state: "APPROVED", body: "new", submittedAt: "2026-06-01T12:00:00Z" }],
    });
    const synced = await syncWorkspacePRs(ws, { actor: "daemon", gh: hub.gh });
    // v1 had seen it, so nothing arrived: the row is updated in place.
    expect(synced).toMatchObject({ wrote: [], trouble: null });
    const after = getReviews(pr.id);
    expect(after.filter((r) => r.gh_node_id === "PRR_kwDOv1after")).toEqual([
      expect.objectContaining({ state: "APPROVED", body: "new" }),
    ]);
  });
});
