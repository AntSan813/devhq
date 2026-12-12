import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";

setDefaultTimeout(20_000);
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { getDb } from "../src/core/db";
import { appendEvent } from "../src/core/ledger/events";
import { createRun } from "../src/core/ledger/runs";
import { processStartTicks, writeServiceProcess } from "../src/core/process";
import { createTicket } from "../src/core/tickets";
import { createWorkspace } from "../src/core/workspace-create";
import { folderFacts, missingFolderLines } from "../src/core/workspace-missing";
import { alsoGoes, removeWorkspace, workspaceWork, workLines } from "../src/core/workspace-remove";
import { writeRootFile } from "../src/core/workspace-root-files";
import { getWorkspaceByDir, getWorkspaceByUid, listWorkspaces, type Workspace } from "../src/core/workspaces";
import { DevhqError } from "../src/ui";
import { rawPR, type RawPR } from "./fake-github";
import { makeStandins, type Standins } from "./standins";
import { commitAll, git, setupWorld, teardownWorld, type World } from "./workspace-fixtures";

let world: World;

beforeEach(() => {
  world = setupWorld();
});

afterEach(() => teardownWorld());

const thrown = async (p: Promise<unknown>): Promise<DevhqError> => {
  try {
    await p;
  } catch (err) {
    return err as DevhqError;
  }
  throw new Error("expected it to throw");
};

async function made(layout: "folder" | "worktree" = "folder"): Promise<{ ws: Workspace; repo: string; checkout: string }> {
  const { repo, config } = world.project("app");
  const { workspace } = await createWorkspace({ projectRoot: repo, config, branch: "feat", layout });
  return { ws: workspace, repo, checkout: layout === "folder" ? join(workspace.dir, "app") : workspace.dir };
}

/** A run of `ws`'s, for createRun with a ticket id. */
const runIn = (ws: Workspace) => ({
  workspace_uid: ws.uid,
  project: "app",
  folder: ws.dir,
  harness: "claude" as const,
  terminal_backend: "hc" as const,
  terminal_id: "t7",
  trust: "ask" as const,
  started_by: "you" as const,
});

const removedAt = (dir: string) =>
  (getDb().prepare("SELECT removed_at FROM workspaces WHERE dir = ?").get(dir) as { removed_at: number | null }).removed_at;

describe("removeWorkspace", () => {
  test("a clean workspace goes, folder, worktree and all, and its row stays as a tombstone", async () => {
    const { ws, repo } = await made();
    const removed = await removeWorkspace(ws);
    expect(removed).toEqual({ folderWasMissing: false, alsoGone: [], lostLines: [] });
    expect(existsSync(ws.dir)).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain(ws.dir);
    expect(getWorkspaceByDir(ws.dir)).toBeNull();
    expect(getWorkspaceByUid(ws.uid)).toMatchObject({ dir: ws.dir, removed_at: expect.any(Number) });
    // The branch stays: its commits live on in the main checkout.
    expect(git(repo, "branch", "--list", "--format=%(refname:short)", "feat").trim()).toBe("feat");
    // And its route goes.
    expect(readFileSync(world.caddyfile, "utf8")).not.toContain("feat");
  });

  test("uncommitted changes and commits no remote has are refused, saying exactly what would be lost", async () => {
    const { ws, checkout } = await made();
    writeFileSync(join(checkout, "a.txt"), "work\n");
    commitAll(checkout, "First piece");
    writeFileSync(join(checkout, "b.txt"), "more\n");
    writeFileSync(join(checkout, "devhq.yaml"), "changed\n");

    const err = await thrown(removeWorkspace(ws));
    expect(err.code).toBe("WORKSPACE_HAS_WORK");
    const sha = git(checkout, "rev-parse", "--short=7", "HEAD").trim();
    expect(err.message).toBe(
      [
        "Removing feat would lose work:",
        "",
        `  app (${checkout})`,
        "    2 uncommitted changes:",
        "       M devhq.yaml",
        "      ?? b.txt",
        "    1 commit no remote has (the local branch feat keeps it):",
        `      ${sha} First piece`,
      ].join("\n"),
    );
    expect(err.detail?.hint).toContain("--force");
    // Nothing was touched.
    expect(existsSync(join(checkout, "b.txt"))).toBe(true);
    expect(removedAt(ws.dir)).toBeNull();
  });

  test("a pushed commit, or one the base already has as the same change, isn't work at risk", async () => {
    const { ws, checkout, repo } = await made();
    writeFileSync(join(checkout, "a.txt"), "work\n");
    commitAll(checkout, "Pushed piece");
    git(checkout, "push", "-q", "origin", "feat");
    writeFileSync(join(checkout, "c.txt"), "squashed\n");
    commitAll(checkout, "Merged as the same change");
    // The base gets that change as its own commit (a one-commit squash merge).
    git(repo, "cherry-pick", git(checkout, "rev-parse", "HEAD").trim());
    git(repo, "push", "-q", "origin", "main");
    git(repo, "fetch", "-q", "origin");
    expect(workspaceWork(ws).repos[0].work).toEqual({ readable: true, uncommitted: [], unpushed: [] });
    expect((await removeWorkspace(ws)).lostLines).toEqual([]);
  });

  test("--force removes it anyway, and says what went", async () => {
    const { ws, checkout } = await made();
    writeFileSync(join(checkout, "b.txt"), "more\n");
    const removed = await removeWorkspace(ws, { force: true });
    expect(removed.lostLines).toEqual([`app (${checkout})`, "  1 uncommitted change:", "    ?? b.txt"]);
    expect(existsSync(ws.dir)).toBe(false);
    expect(removedAt(ws.dir)).not.toBeNull();
  });

  test("untracked files git's config hides from status are still work at risk", async () => {
    const { ws, repo, checkout } = await made();
    git(repo, "config", "status.showUntrackedFiles", "no");
    mkdirSync(join(checkout, "src"));
    writeFileSync(join(checkout, "src", "new.ts"), "work\n");
    writeFileSync(join(checkout, "notes.txt"), "more\n");
    const err = await thrown(removeWorkspace(ws));
    expect(err.code).toBe("WORKSPACE_HAS_WORK");
    // Each file, not its folder: exactly what would go.
    expect(err.message).toContain("    2 uncommitted changes:\n      ?? notes.txt\n      ?? src/new.ts");
    expect(readFileSync(join(checkout, "src", "new.ts"), "utf8")).toBe("work\n");
    expect(removedAt(ws.dir)).toBeNull();
  });

  test("a long list of changes is cut short, its count exact", async () => {
    const { ws, checkout } = await made();
    mkdirSync(join(checkout, "gen"));
    for (let i = 10; i < 40; i++) writeFileSync(join(checkout, "gen", `f${i}.txt`), "x\n");
    const lines = workLines(workspaceWork(ws));
    expect(lines[1]).toBe("  30 uncommitted changes:");
    expect(lines.slice(2)).toEqual([...Array.from({ length: 24 }, (_, i) => `    ?? gen/f${i + 10}.txt`), "    … and 6 more"]);
  });

  for (const layout of ["folder", "worktree"] as const) {
    test(`unforced, git is never told to force: what appears after the look stays (${layout} layout)`, async () => {
      const { ws, checkout } = await made(layout);
      const gitignore = readFileSync(join(checkout, ".gitignore"), "utf8");
      const err = await thrown(
        removeWorkspace(ws, {
          onStep: (n) => {
            if (n === "remove the app worktree") writeFileSync(join(checkout, "late.txt"), "written meanwhile\n");
          },
        }),
      );
      expect(err.code).toBe("GIT_WORKTREE_REMOVE_FAILED");
      expect(readFileSync(join(checkout, "late.txt"), "utf8")).toBe("written meanwhile\n");
      // A lone worktree gets back what was moved out of git's way.
      expect(readFileSync(join(checkout, ".gitignore"), "utf8")).toBe(gitignore);
      expect(existsSync(join(ws.dir, ".devhq", "workspace.json"))).toBe(true);
      expect(readdirSync(join(world.dir, "workspaces", "app"))).toEqual(["feat"]);
      expect(removedAt(ws.dir)).toBeNull();
    });
  }

  test("a checkout git can't read is at risk, never clean", async () => {
    const { ws, checkout } = await made();
    writeFileSync(join(checkout, ".git"), "gitdir: /nowhere\n");
    const lines = workLines(workspaceWork(ws));
    expect(lines[0]).toBe(`app (${checkout})`);
    expect(lines[1]).toStartWith("  git can't read it, so what it holds can't be told:");
    expect((await thrown(removeWorkspace(ws))).code).toBe("WORKSPACE_HAS_WORK");
  });

  test("what else is in the folder is said, not refused for", async () => {
    const { ws } = await made();
    // As devhq made them, NOTES.md and shots/ are devhq's: nothing else goes, so a page's second ask names nothing (N3).
    expect(alsoGoes(ws)).toEqual([]);
    writeFileSync(join(ws.dir, "NOTES.md"), "# Notes\n\nTried X.\n");
    writeFileSync(join(ws.dir, "shots", "a.png"), "png");
    // The primer devhq wrote goes unsaid; a CLAUDE.md he wrote in place of its link is his.
    writeRootFile(ws.dir, "AGENTS.md", "primer\n");
    rmSync(join(ws.dir, "CLAUDE.md"));
    writeFileSync(join(ws.dir, "CLAUDE.md"), "his\n");
    mkdirSync(join(ws.dir, "scratch"));
    const also = ["CLAUDE.md", "NOTES.md", "scratch/", "shots/ (1 file)"];
    expect(workspaceWork(ws).alsoGoes).toEqual(also);
    // What the page says goes with it, read without git, is what removal takes.
    expect(alsoGoes(ws)).toEqual(also);
    expect((await removeWorkspace(ws)).alsoGone).toEqual(also);
  });

  test("a live run in it is refused, even forced", async () => {
    const { ws } = await made();
    const ticket = createTicket({ project: "app", title: "T" });
    createRun({
      ticket_id: ticket.id,
      workspace_uid: ws.uid,
      project: "app",
      folder: ws.dir,
      harness: "claude",
      terminal_backend: "hc",
      terminal_id: "t1",
      trust: "ask",
      started_by: "you",
    });
    const err = await thrown(removeWorkspace(ws, { force: true }));
    expect(err.code).toBe("WORKSPACE_HAS_LIVE_RUN");
    expect(err.message).toContain(`claude on ${ticket.slug}`);
    expect(err.detail?.hint).toBe(`Stop it first: devhq stop ${ticket.slug}`);
    expect(existsSync(ws.dir)).toBe(true);
  });

  test("a run that begins while its services stop is found before anything goes", async () => {
    const { ws } = await made();
    const ticket = createTicket({ project: "app", title: "T" });
    const err = await thrown(
      removeWorkspace(ws, {
        force: true,
        onStep: (n) => {
          // Not through adopt (which waits for the lock): v1, or a start that took none.
          if (n === "stop the services") createRun({ ...runIn(ws), ticket_id: ticket.id });
        },
      }),
    );
    expect(err.code).toBe("WORKSPACE_HAS_LIVE_RUN");
    expect(existsSync(join(ws.dir, "app"))).toBe(true);
    expect(removedAt(ws.dir)).toBeNull();
  });

  test("a service that is running once the services were stopped is found before anything goes", async () => {
    const { ws } = await made();
    const proc = Bun.spawn(["sleep", "30"]);
    try {
      const err = await thrown(
        removeWorkspace(ws, {
          onStep: (n) => {
            if (n === "look again before removing") {
              writeServiceProcess(ws.dir, "web", { pid: proc.pid, sid: proc.pid, port: 30124, start: processStartTicks(proc.pid)! } as never);
            }
          },
        }),
      );
      expect(err.code).toBe("WORKSPACE_SERVICES_RUNNING");
      expect(err.message).toBe(`Can't remove feat while its services run: web (pid ${proc.pid}, :30124).`);
      expect(existsSync(join(ws.dir, "app"))).toBe(true);
      expect(removedAt(ws.dir)).toBeNull();
    } finally {
      proc.kill();
      await proc.exited;
    }
  });

  test("it acts on the workspace as it is once it holds the lock, not as it was read", async () => {
    const { ws } = await made();
    const stale = { ...ws };
    await removeWorkspace(ws);
    const err = await thrown(removeWorkspace(stale));
    expect(err.code).toBe("WORKSPACE_NOT_FOUND");
    expect(err.message).toBe(`The workspace feat was removed (${ws.dir}).`);
  });

  test("a lone worktree goes the same way; the .devhq/ line devhq added to its .gitignore isn't his work", async () => {
    const { ws, repo } = await made("worktree");
    expect(git(ws.dir, "status", "--porcelain")).toBe(" M .gitignore\n");
    expect(workspaceWork(ws).repos[0].work).toEqual({ readable: true, uncommitted: [], unpushed: [] });
    // A change of his own to it is.
    const own = readFileSync(join(ws.dir, ".gitignore"), "utf8");
    writeFileSync(join(ws.dir, ".gitignore"), own + "dist/\n");
    expect((await thrown(removeWorkspace(ws))).code).toBe("WORKSPACE_HAS_WORK");
    writeFileSync(join(ws.dir, ".gitignore"), own);
    await removeWorkspace(ws);
    expect(existsSync(ws.dir)).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain(ws.dir);
    expect(removedAt(ws.dir)).not.toBeNull();
  });

  test("a workspace whose folder is already gone is recorded removed, and git forgets its worktree", async () => {
    const { ws, repo } = await made();
    rmSync(ws.dir, { recursive: true, force: true });
    expect((await removeWorkspace(ws)).folderWasMissing).toBe(true);
    expect(git(repo, "worktree", "list")).not.toContain(ws.dir);
    expect(removedAt(ws.dir)).not.toBeNull();
  });
});

describe("removed as Tidy's merged line (MERGED-2)", () => {
  let standins: Standins;
  /** This process's gh environment before the test's stand-ins took it. */
  let ghEnv: { PATH?: string; DEVHQ_STANDIN_DIR?: string };
  beforeEach(() => {
    standins = makeStandins();
    ghEnv = { PATH: process.env.PATH, DEVHQ_STANDIN_DIR: process.env.DEVHQ_STANDIN_DIR };
    Object.assign(process.env, standins.env);
  });
  afterEach(() => void Object.assign(process.env, ghEnv));

  /** GitHub, through the gh stand-in: these pull requests on every branch. */
  const github = (...prs: RawPR[]) => standins.script("gh", { answers: [{ args: ["pr", "list"], stdout: JSON.stringify(prs) }] });

  /** `ws`'s merged line, and GitHub saying its #7 merged from the head `checkout` has now. */
  function mergedLine(ws: Workspace, checkout: string): { event: number; now: number } {
    github(rawPR(7, "feat", "MERGED", { headRefOid: git(checkout, "rev-parse", "HEAD").trim() }));
    const line = appendEvent({ kind: "workspace.ready", actor: "daemon", project: "app", workspace_uid: ws.uid, data: { branch: "feat", dir: ws.dir, prs: [7] } });
    return { event: line.id, now: Date.now() };
  }

  test("a commit made, and pushed, while its services stop is found before anything goes: it is judged again once they stopped (Gemini item 2)", async () => {
    const { ws, checkout } = await made();
    const err = await thrown(
      removeWorkspace(ws, {
        merged: mergedLine(ws, checkout),
        onStep: (n) => {
          if (n !== "stop the services") return;
          writeFileSync(join(checkout, "late.txt"), "while they stopped\n");
          commitAll(checkout, "While the services stopped");
          git(checkout, "push", "-q", "origin", "feat");
        },
      }),
    );
    expect([err.code, err.message]).toEqual(["NOT_MERGED", "feat has commits since it merged."]);
    expect(existsSync(checkout)).toBe(true);
    expect(removedAt(ws.dir)).toBeNull();
  });

  test("a pull request opened while its services stop is found before anything goes: GitHub is asked again once they stopped", async () => {
    const { ws, checkout } = await made();
    const line = mergedLine(ws, checkout);
    const merged = rawPR(7, "feat", "MERGED", { headRefOid: git(checkout, "rev-parse", "HEAD").trim() });
    const err = await thrown(removeWorkspace(ws, { merged: line, onStep: (n) => void (n === "stop the services" && github(merged, rawPR(8, "feat"))) }));
    expect([err.code, err.message]).toEqual(["NOT_MERGED", "feat has a pull request open: #8."]);
    expect(standins.calls("gh").filter((c) => c.argv[1] === "list")).toHaveLength(2);
    expect(removedAt(ws.dir)).toBeNull();
  });

  test("a slow but healthy repo is never refused for how long its checks took together: each gh call has a limit of its own (TIDY-3 review, findings 1 and 6)", async () => {
    const { ws, checkout } = await made();
    const line = mergedLine(ws, checkout);
    const merged = rawPR(7, "feat", "MERGED", { headRefOid: git(checkout, "rev-parse", "HEAD").trim() });
    // GitHub takes a second to answer each check, and the first check ends past a minute on by the wall clock: a slow repo, or the clock stepping on (NTP, a VM resumed).
    standins.script("gh", { answers: [{ args: ["pr", "list"], stdout: JSON.stringify([merged]), delayMs: 1_000 }] });
    const real = Date.now;
    const clock = spyOn(Date, "now").mockImplementation(() => real() + (standins.calls("gh").length > 0 ? 61_000 : 0));
    try {
      await removeWorkspace(ws, { merged: line });
    } finally {
      clock.mockRestore();
    }
    // Both checks asked GitHub, and it went.
    expect(standins.calls("gh").filter((c) => c.argv[1] === "list")).toHaveLength(2);
    expect(existsSync(checkout)).toBe(false);
    expect(removedAt(ws.dir)).not.toBeNull();
  });
});

describe("missing folders become Tidy lines", () => {
  const fact = (over: Partial<Parameters<typeof missingFolderLines>[0][number]>) => ({
    uid: "u1",
    dir: "/ws/app/feat",
    machine: null,
    project: "app",
    branch: "feat",
    present: true,
    ...over,
  });

  test("only a folder seen gone is one; another machine's is unknown, not missing", () => {
    expect(
      missingFolderLines([fact({}), fact({ uid: "u2", present: false }), fact({ uid: "u3", machine: "box", present: null })]),
    ).toEqual([
      {
        kind: "missing-folder",
        uid: "u2",
        project: "app",
        branch: "feat",
        dir: "/ws/app/feat",
        command: "devhq workspace cleanup feat --project app",
      },
    ]);
  });

  test("folderFacts looks at this machine's folders, and the line's command records it removed and nothing more", async () => {
    const { ws } = await made();
    expect(folderFacts(listWorkspaces())).toEqual([
      { uid: ws.uid, dir: ws.dir, machine: null, project: "app", branch: "feat", present: true },
    ]);
    rmSync(ws.dir, { recursive: true, force: true });
    const [line] = missingFolderLines(folderFacts(listWorkspaces()));
    expect(line.command).toBe("devhq workspace cleanup feat --project app");
    // Nothing is removed for him: the row is there until he runs it.
    expect(getWorkspaceByDir(ws.dir)).not.toBeNull();
  });
});

describe("what else goes: what git ignores in a checkout, which removing it deletes (Gemini G7)", () => {
  test("a folder workspace names its checkout's ignored files under the repo's folder, and removal takes them", async () => {
    const folder = await made();
    writeFileSync(join(folder.checkout, ".env.local"), "SECRET=mine\n");
    expect(alsoGoes(folder.ws)).toEqual(["app/.env.local"]);
    expect(workspaceWork(folder.ws).alsoGoes).toEqual(["app/.env.local"]);
    expect((await removeWorkspace(folder.ws)).alsoGone).toEqual(["app/.env.local"]);
  });

  test("a lone worktree's ignored files are named too, devhq's own state not", async () => {
    const lone = await made("worktree");
    writeFileSync(join(lone.checkout, ".env.local"), "SECRET=mine\n");
    expect(alsoGoes(lone.ws)).toEqual([".env.local"]);
  });

  test("left out: a file devhq copied in from the main checkout and he hasn't changed, the .env devhq wrote its ports in, and node_modules/", async () => {
    const { repo, config } = world.project("app", { projectYaml: "  sync_files:\n    - .env.local\n" });
    writeFileSync(join(repo, ".gitignore"), ".env\n.env.local\nnode_modules/\n");
    git(repo, "commit", "-qam", "ignore node_modules");
    git(repo, "push", "-q");
    writeFileSync(join(repo, ".env.local"), "SECRET=shared\n");
    const { workspace: ws } = await createWorkspace({ projectRoot: repo, config, branch: "feat", layout: "folder" });
    const checkout = join(ws.dir, "app");
    // Copied in by the sync, and the port devhq wrote in .env.
    expect(readFileSync(join(checkout, ".env.local"), "utf8")).toBe("SECRET=shared\n");
    const ports = readFileSync(join(checkout, ".env"), "utf8");
    expect(ports).toMatch(/^PORT=\d+\n$/);
    mkdirSync(join(checkout, "node_modules", "left-pad"), { recursive: true });
    writeFileSync(join(checkout, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
    expect(alsoGoes(ws)).toEqual([]);
    // A line of his own in .env, or a change to the copy, is his.
    writeFileSync(join(checkout, ".env"), `${ports}DEBUG=1\n`);
    writeFileSync(join(checkout, ".env.local"), "SECRET=shared\nLOCAL=mine\n");
    expect(alsoGoes(ws)).toEqual(["app/.env", "app/.env.local"]);
  });

  test("many ignored files are named a few at a time, with how many more", async () => {
    const { ws, checkout } = await made();
    writeFileSync(join(checkout, ".gitignore"), ".env\n.env.*\n");
    commitAll(checkout, "ignore every env");
    for (const n of ["a", "b", "c", "d", "e", "f"]) writeFileSync(join(checkout, `.env.${n}`), "X=1\n");
    expect(alsoGoes(ws)).toEqual(["app/.env.a", "app/.env.b", "app/.env.c", "3 more ignored files in app/"]);
  });

  test("shots/ counts every file in it, its folders' too", async () => {
    const { ws } = await made();
    mkdirSync(join(ws.dir, "shots", "mobile"), { recursive: true });
    for (const f of ["a.png", "b.png"]) writeFileSync(join(ws.dir, "shots", "mobile", f), "png");
    writeFileSync(join(ws.dir, "shots", "c.png"), "png");
    expect(alsoGoes(ws)).toEqual(["shots/ (3 files)"]);
    // Folders with nothing in them are no screenshots.
    rmSync(join(ws.dir, "shots"), { recursive: true });
    mkdirSync(join(ws.dir, "shots", "empty"), { recursive: true });
    expect(alsoGoes(ws)).toEqual([]);
  });
});

describe("a workspace whose checkout declares no services has nothing to stop (follow-up)", () => {
  /** `ws`'s checkout with its devhq.yaml written as `yaml` (or gone, for null), committed and pushed, so nothing in it is at risk. */
  function declaring(checkout: string, yaml: string | null): void {
    if (yaml === null) git(checkout, "rm", "-q", "devhq.yaml");
    else writeFileSync(join(checkout, "devhq.yaml"), yaml);
    commitAll(checkout, "services out");
    git(checkout, "push", "-q", "-u", "origin", "feat");
  }

  test("one with no services in its devhq.yaml is removed", async () => {
    const { ws, checkout } = await made();
    declaring(checkout, `project:\n  name: app\n  workspaces_dir: ${join(world.dir, "workspaces", "app")}\n  base_branch: main\nservices: {}\n`);
    expect((await removeWorkspace(ws)).folderWasMissing).toBe(false);
    expect(existsSync(ws.dir)).toBe(false);
    expect(removedAt(ws.dir)).not.toBeNull();
  });

  test("one with no devhq.yaml at all is removed", async () => {
    const { ws, checkout } = await made();
    declaring(checkout, null);
    await removeWorkspace(ws);
    expect(existsSync(ws.dir)).toBe(false);
    expect(removedAt(ws.dir)).not.toBeNull();
  });

  test("a running service is still never removed from under it: its pid file says so, config or none", async () => {
    const { ws, checkout } = await made();
    declaring(checkout, null);
    const proc = Bun.spawn(["sleep", "30"]);
    try {
      writeServiceProcess(ws.dir, "web", { pid: proc.pid, sid: proc.pid, port: 30124, start: processStartTicks(proc.pid)! } as never);
      expect((await thrown(removeWorkspace(ws))).code).toBe("WORKSPACE_SERVICES_RUNNING");
      expect(existsSync(ws.dir)).toBe(true);
    } finally {
      proc.kill();
      await proc.exited;
    }
  });
});
