import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { regenerateAndReload } from "../src/core/caddy";
import { createRun, endRun } from "../src/core/ledger/runs";
import { NOTES_TEMPLATE, pathsOf } from "../src/core/layout";
import { processStartTicks, writeServiceProcess } from "../src/core/process";
import { addWorkspaceRepo, registerProject } from "../src/core/registry";
import { createTicket } from "../src/core/tickets";
import { convertWorkspace } from "../src/core/workspace-convert";
import { createWorkspace } from "../src/core/workspace-create";
import { isDevhqsRootEntry, writeRootFile } from "../src/core/workspace-root-files";
import { getWorkspaceByDir, type Workspace } from "../src/core/workspaces";
import { DevhqError } from "../src/ui";
import { git, picture, setupWorld, teardownWorld, withDiskFull, type World } from "./workspace-fixtures";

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

/** A lone worktree with work in it: a commit, an uncommitted file, and state in .devhq. */
async function loneWorktree(): Promise<{ ws: Workspace; repo: string }> {
  const { repo, config } = world.project("app");
  const { workspace } = await createWorkspace({ projectRoot: repo, config, branch: "feat", layout: "worktree" });
  writeFileSync(join(workspace.dir, "draft.txt"), "in progress\n");
  regenerateAndReload();
  return { ws: workspace, repo };
}

const onlyFailing = (name: string) => (n: string) => {
  if (n === name) throw new Error("injected");
};

describe("convertWorkspace", () => {
  test("a lone worktree whose checkout declares no services, or has no devhq.yaml, converts: it has no .env to write (follow-up)", async () => {
    for (const yaml of [`project:\n  name: app\n  workspaces_dir: ${join(world.dir, "workspaces", "app")}\nservices: {}\n`, null]) {
      const { ws } = await loneWorktree();
      if (yaml === null) rmSync(join(ws.dir, "devhq.yaml"));
      else writeFileSync(join(ws.dir, "devhq.yaml"), yaml);
      const after = await convertWorkspace(ws);
      expect(after.layout).toBe("folder");
      await convertWorkspace(after, { back: true });
      teardownWorld();
      world = setupWorld();
    }
  });

  test("a lone worktree becomes a folder workspace at the same path, its work and state carried", async () => {
    const { ws, repo } = await loneWorktree();
    const head = git(ws.dir, "rev-parse", "HEAD");
    const after = await convertWorkspace(ws);

    expect(after).toMatchObject({ uid: ws.uid, dir: ws.dir, layout: "folder", projects: ["app"], slug: ws.slug, ports: ws.ports });
    const checkout = join(ws.dir, "app");
    expect(pathsOf(after)).toEqual({ root: ws.dir, repos: [checkout], state: join(ws.dir, ".devhq") });
    expect(readdirSync(ws.dir).sort()).toEqual([".devhq", "AGENTS.md", "CLAUDE.md", "NOTES.md", "app", "shots"]);
    expect(existsSync(join(ws.dir, ".devhq", "workspace.json"))).toBe(true);
    expect(existsSync(join(checkout, ".devhq"))).toBe(false);
    // git knows the worktree's new place, on the same branch and commit, with the uncommitted file.
    expect(git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${checkout}\n`);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(head);
    // Only his file: the .devhq/ line devhq had added to .gitignore went with the state.
    expect(git(checkout, "status", "--porcelain")).toBe("?? draft.txt\n");
    expect(readFileSync(join(checkout, "draft.txt"), "utf8")).toBe("in progress\n");
    // Its port and route are unchanged.
    expect(readFileSync(join(checkout, ".env"), "utf8")).toBe(`PORT=${ws.ports!.web}\n`);
  });

  test("--back puts it back exactly as it was", async () => {
    const { ws, repo } = await loneWorktree();
    const before = picture(world, [repo]);
    const folder = await convertWorkspace(ws);
    const back = await convertWorkspace(folder, { back: true });
    expect(back).toMatchObject({ uid: ws.uid, layout: "worktree", projects: ["app"] });
    expect(picture(world, [repo])).toEqual(before);
  });

  for (const direction of ["to a folder", "back"] as const) {
    test(`a failure at any step leaves it as it was (${direction})`, async () => {
      const { ws, repo } = await loneWorktree();
      const start = direction === "back" ? await convertWorkspace(ws) : ws;
      const back = direction === "back";
      const names: string[] = [];
      // Learn the steps from a convert that goes through, then undo it.
      const done = await convertWorkspace(start, { back, onStep: (n) => void names.push(n) });
      await convertWorkspace(done, { back: !back });
      expect(names.length).toBeGreaterThan(5);
      const before = picture(world, [repo]);

      for (const failAt of names) {
        const err = await thrown(convertWorkspace(getWorkspaceByDir(ws.dir)!, { back, onStep: onlyFailing(failAt) }));
        expect(err.message).toBe(`Failed to ${failAt}: injected\nEverything before it was undone.`);
        expect({ failAt, ...picture(world, [repo]) }).toEqual({ failAt, ...before });
        // No temp folder is left beside it.
        expect(readdirSync(join(world.dir, "workspaces", "app")).filter((n) => n.includes("devhq-convert"))).toEqual([]);
      }
    });
  }

  test("a real failure (git won't move a locked worktree) is undone too", async () => {
    const { ws, repo } = await loneWorktree();
    git(repo, "worktree", "lock", ws.dir);
    const before = picture(world, [repo]);
    const err = await thrown(convertWorkspace(ws));
    expect(err.code).toBe("GIT_WORKTREE_MOVE_FAILED");
    expect(err.message).toStartWith("Failed to move the worktree into it:");
    expect(picture(world, [repo])).toEqual(before);
  });

  for (const at of ["NOTES.md", "shots"] as const) {
    test(`furnishing that fails part-way, the disk full at ${at}, leaves it as it was`, async () => {
      const { ws, repo } = await loneWorktree();
      const before = picture(world, [repo]);
      const err = await withDiskFull((p) => p === join(ws.dir, at), () => thrown(convertWorkspace(ws)));
      expect(err.message).toStartWith("Failed to give it NOTES.md and shots/: ENOSPC");
      expect(err.message).toEndWith("Everything before it was undone.");
      expect(picture(world, [repo])).toEqual(before);
      expect(readdirSync(join(world.dir, "workspaces", "app"))).toEqual(["feat"]);
    });
  }

  test("a regeneration that fails part-way puts back the env files it had written, both ways", async () => {
    const service = (name: string) => `  ${name}:\n    path: ${name}\n    start: x\n    port: 3000\n    env:\n      COLOR: managed\n`;
    const { repo, config } = world.project("app", { services: service("a") + service("b") });
    const { workspace: ws } = await createWorkspace({ projectRoot: repo, config, branch: "feat", layout: "worktree" });
    const failsPartWay = async (at: string, back: boolean) => {
      mkdirSync(join(at, "a"), { recursive: true });
      writeFileSync(join(at, "a", ".env"), "COLOR=custom\n");
      const before = picture(world, [repo]);
      const layout = getWorkspaceByDir(ws.dir)!.layout;
      // The disk fills as b's .env is written, after a's.
      const err = await withDiskFull((p) => p.endsWith("/b/.env"), () => thrown(convertWorkspace(getWorkspaceByDir(ws.dir)!, { back })));
      expect(err.message).toStartWith("Failed to regenerate the env files: ENOSPC");
      expect(err.message).toEndWith("Everything before it was undone.");
      expect(readFileSync(join(at, "a", ".env"), "utf8")).toBe("COLOR=custom\n");
      expect(picture(world, [repo])).toEqual(before);
      expect(getWorkspaceByDir(ws.dir)!.layout).toBe(layout);
    };
    await failsPartWay(ws.dir, false);
    await convertWorkspace(ws);
    await failsPartWay(join(ws.dir, "app"), true);
  });

  test("it is refused while a run is live in it, or its services run, naming them", async () => {
    const { ws } = await loneWorktree();
    const ticket = createTicket({ project: "app", title: "T" });
    const run = createRun({
      ticket_id: ticket.id,
      workspace_uid: ws.uid,
      project: "app",
      folder: ws.dir,
      harness: "codex",
      terminal_backend: "hc",
      terminal_id: "t9",
      trust: "ask",
      started_by: "you",
    });
    const live = await thrown(convertWorkspace(ws));
    expect(live.code).toBe("WORKSPACE_HAS_LIVE_RUN");
    expect(live.message).toContain(`run #${run.id}, codex on ${ticket.slug}`);
    endRun(run.id, "stopped");

    const proc = Bun.spawn(["sleep", "30"]);
    try {
      writeServiceProcess(ws.dir, "web", { pid: proc.pid, sid: proc.pid, port: 30123, start: processStartTicks(proc.pid)! } as never);
      const running = await thrown(convertWorkspace(ws));
      expect(running.code).toBe("WORKSPACE_SERVICES_RUNNING");
      expect(running.message).toContain(`web (pid ${proc.pid}, :30123)`);
      expect(running.detail?.hint).toBe("Stop them first: devhq svc stop -w feat --project app");
    } finally {
      proc.kill();
      await proc.exited;
    }
  });

  test("a folder workspace isn't converted again; --back needs one repo and nothing of his at the root", async () => {
    const { ws } = await loneWorktree();
    const folder = await convertWorkspace(ws);
    expect((await thrown(convertWorkspace(folder))).code).toBe("WORKSPACE_ALREADY_FOLDER");

    writeFileSync(join(ws.dir, "NOTES.md"), "# Notes\n\nmine\n");
    writeFileSync(join(ws.dir, "plan.md"), "plan\n");
    const his = await thrown(convertWorkspace(folder, { back: true }));
    expect(his.code).toBe("WORKSPACE_FOLDER_NOT_EMPTY");
    expect(his.message).toContain("NOTES.md, plan.md");

    registerProject("api", join(world.dir, "api"));
    addWorkspaceRepo(ws.uid, { project: "api", repo_path: join(world.dir, "api"), branch: "feat", worktree_dir: join(ws.dir, "api") }, {});
    const two = await thrown(convertWorkspace(getWorkspaceByDir(ws.dir)!, { back: true }));
    expect(two.code).toBe("WORKSPACE_HAS_REPOS");
  });

  test("--back clears what devhq wrote at the root: the primer, untouched notes, an empty shots/", async () => {
    const { ws } = await loneWorktree();
    const folder = await convertWorkspace(ws);
    writeRootFile(ws.dir, "AGENTS.md", "primer\n");
    writeRootFile(ws.dir, "CLAUDE.md", "@AGENTS.md\n");
    const back = await convertWorkspace(folder, { back: true });
    expect(back.layout).toBe("worktree");
    expect(existsSync(join(ws.dir, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(ws.dir, "shots"))).toBe(false);
    expect(git(ws.dir, "rev-parse", "--show-toplevel").trim()).toBe(ws.dir);
  });

  test("--back refuses a primer devhq didn't write, one changed since, or a folder by its name, and deletes nothing", async () => {
    const { ws } = await loneWorktree();
    const folder = await convertWorkspace(ws);
    const refusal = async () => {
      const err = await thrown(convertWorkspace(getWorkspaceByDir(ws.dir)!, { back: true }));
      expect(err.code).toBe("WORKSPACE_FOLDER_NOT_EMPTY");
      return err.message;
    };

    writeFileSync(join(ws.dir, "AGENTS.md"), "his own instructions\n");
    expect(await refusal()).toContain("besides its repo: AGENTS.md.");
    expect(readFileSync(join(ws.dir, "AGENTS.md"), "utf8")).toBe("his own instructions\n");

    rmSync(join(ws.dir, "AGENTS.md"));
    writeRootFile(ws.dir, "AGENTS.md", "primer\n");
    writeFileSync(join(ws.dir, "AGENTS.md"), "primer\nand a line he added\n");
    expect(await refusal()).toContain("besides its repo: AGENTS.md.");
    expect(readFileSync(join(ws.dir, "AGENTS.md"), "utf8")).toBe("primer\nand a line he added\n");

    rmSync(join(ws.dir, "AGENTS.md"));
    rmSync(join(ws.dir, "CLAUDE.md"));
    mkdirSync(join(ws.dir, "CLAUDE.md"));
    writeFileSync(join(ws.dir, "CLAUDE.md", "important.txt"), "keep me\n");
    expect(await refusal()).toContain("besides its repo: CLAUDE.md/.");
    expect(readFileSync(join(ws.dir, "CLAUDE.md", "important.txt"), "utf8")).toBe("keep me\n");
    expect(getWorkspaceByDir(folder.dir)!.layout).toBe("folder");
  });
});

describe("writeRootFile", () => {
  test("records what devhq wrote, replaces only its own, and never writes over his", async () => {
    const { ws } = await loneWorktree();
    await convertWorkspace(ws);
    writeRootFile(ws.dir, "AGENTS.md", "first\n");
    expect(isDevhqsRootEntry(ws.dir, "AGENTS.md")).toBe(true);
    writeRootFile(ws.dir, "AGENTS.md", "second\n");
    expect(readFileSync(join(ws.dir, "AGENTS.md"), "utf8")).toBe("second\n");

    writeFileSync(join(ws.dir, "AGENTS.md"), "his now\n");
    expect(isDevhqsRootEntry(ws.dir, "AGENTS.md")).toBe(false);
    expect(() => writeRootFile(ws.dir, "AGENTS.md", "third\n")).toThrow(/isn't the one devhq wrote/);
    expect(readFileSync(join(ws.dir, "AGENTS.md"), "utf8")).toBe("his now\n");

    writeRootFile(ws.dir, "CLAUDE.md", { link: "AGENTS.md" });
    expect(readlinkSync(join(ws.dir, "CLAUDE.md"))).toBe("AGENTS.md");
    expect(isDevhqsRootEntry(ws.dir, "CLAUDE.md")).toBe(true);
    rmSync(join(ws.dir, "CLAUDE.md"));
    symlinkSync("elsewhere.md", join(ws.dir, "CLAUDE.md"));
    expect(isDevhqsRootEntry(ws.dir, "CLAUDE.md")).toBe(false);
  });
});

describe("convert and .gitignore", () => {
  test("a .devhq/ line he committed stays; only devhq's uncommitted one is taken back out", async () => {
    const { ws } = await loneWorktree();
    git(ws.dir, "add", ".gitignore");
    git(ws.dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "ignore .devhq");
    const committed = readFileSync(join(ws.dir, ".gitignore"), "utf8");
    await convertWorkspace(ws);
    expect(readFileSync(join(ws.dir, "app", ".gitignore"), "utf8")).toBe(committed);
  });
});

describe("--back's undo", () => {
  test("puts the primer back as it was, a symlink as a symlink", async () => {
    const { ws } = await loneWorktree();
    const folder = await convertWorkspace(ws);
    writeRootFile(ws.dir, "AGENTS.md", "primer\n");
    writeRootFile(ws.dir, "CLAUDE.md", { link: "AGENTS.md" });
    const err = await thrown(convertWorkspace(folder, { back: true, onStep: onlyFailing("move the folder aside") }));
    expect(err.message).toStartWith("Failed to move the folder aside: injected");
    expect(lstatSync(join(ws.dir, "CLAUDE.md")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(ws.dir, "CLAUDE.md"))).toBe("AGENTS.md");
    expect(readFileSync(join(ws.dir, "AGENTS.md"), "utf8")).toBe("primer\n");
    expect(readFileSync(join(ws.dir, "NOTES.md"), "utf8")).toBe(NOTES_TEMPLATE);
    expect(readdirSync(join(ws.dir, "shots"))).toEqual([]);
  });
});
