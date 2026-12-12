import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(20_000);
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { regenerateAndReload } from "../src/core/caddy";
import type { DevhqConfig } from "../src/core/config";
import { getDb } from "../src/core/db";
import { pathsOf } from "../src/core/layout";
import { addRepo, type AddRepoRequest } from "../src/core/workspace-add-repo";
import { createWorkspace } from "../src/core/workspace-create";
import { removeWorkspace } from "../src/core/workspace-remove";
import { getWorkspaceByDir, workspaceRepos, type Workspace } from "../src/core/workspaces";
import { DevhqError } from "../src/ui";
import { failingPostCheckout, git, picture, setupWorld, teardownWorld, type World } from "./workspace-fixtures";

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

/** A workspace of `app`, and `api`, a second project whose service shares app's name. */
async function setup(
  layout: "folder" | "worktree",
): Promise<{ ws: Workspace; app: string; appConfig: DevhqConfig; api: AddRepoRequest }> {
  const app = world.project("app");
  const api = world.project("api", {
    projectYaml: '  sync_files: [".env.local"]\n',
    services: "  web:\n    path: srv\n    start: bun start\n    port: 4000\n    addressable: true\n  db:\n    path: .\n    start: x\n    port: 5432\n",
  });
  writeFileSync(join(api.repo, ".env.local"), "API_SECRET=1\n");
  const { workspace } = await createWorkspace({ projectRoot: app.repo, config: app.config, branch: "feat", layout });
  regenerateAndReload();
  return {
    ws: workspace,
    app: app.repo,
    appConfig: app.config,
    api: { project: "api", repoPath: api.repo, config: api.config },
  };
}

describe("addRepo", () => {
  test("a folder workspace gets the other repo's worktree on its branch, a repo row, and its own ports", async () => {
    const { ws, api } = await setup("folder");
    const added = await addRepo(ws, api);

    const checkout = join(ws.dir, "api");
    expect(added).toMatchObject({ converted: false, checkout, synced: { copied: [".env.local"], kept: [], missing: [] } });
    expect(git(checkout, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("feat");
    expect(added.workspace.projects).toEqual(["app", "api"]);
    expect(pathsOf(added.workspace).repos).toEqual([join(ws.dir, "app"), checkout]);
    expect(workspaceRepos(added.workspace).map((r) => [r.project, r.worktree_dir, r.branch])).toEqual([
      ["app", join(ws.dir, "app"), "feat"],
      ["api", checkout, "feat"],
    ]);
    // Its web gets a port of its own beside app's web, in the one allocation, written where it reads it.
    const apiWeb = added.ports.web;
    expect(added.workspace.ports).toEqual({ web: ws.ports!.web, "api/web": apiWeb });
    expect(apiWeb).not.toBe(ws.ports!.web);
    expect(readFileSync(join(checkout, "srv", ".env"), "utf8")).toBe(`PORT=${apiWeb}\n`);
    expect(readFileSync(join(checkout, ".env.local"), "utf8")).toBe("API_SECRET=1\n");
  });

  test("a lone worktree is converted to a folder workspace first", async () => {
    const { ws, api } = await setup("worktree");
    const added = await addRepo(ws, api);
    expect(added.converted).toBe(true);
    expect(added.workspace).toMatchObject({ dir: ws.dir, layout: "folder", projects: ["app", "api"] });
    expect(git(join(ws.dir, "app"), "rev-parse", "--show-toplevel").trim()).toBe(join(ws.dir, "app"));
  });

  for (const layout of ["folder", "worktree"] as const) {
    test(`a failure at any step leaves it as it was (${layout} layout)`, async () => {
      const { ws, app, appConfig, api } = await setup(layout);
      // Learn the steps on another workspace of app's, then remove it again.
      const names: string[] = [];
      const { workspace: probe } = await createWorkspace({ projectRoot: app, config: appConfig, branch: "probe", layout });
      await addRepo(probe, api, { onStep: (n) => void names.push(n) });
      await removeWorkspace(getWorkspaceByDir(probe.dir)!, { force: true });
      expect(names.slice(-7)).toEqual([
        "fetch origin for api",
        "add the api worktree",
        "copy the files git ignores",
        "record the repo and its ports",
        "write the allocated ports into the env files",
        "install devhq's git hooks",
        "write the agent primer",
      ]);
      if (layout === "worktree") expect(names).toContain("move the worktree into it");
      const start = picture(world, [app, api.repoPath]);

      for (const failAt of names) {
        const err = await thrown(
          addRepo(getWorkspaceByDir(ws.dir)!, api, {
            onStep: (n) => {
              if (n === failAt) throw new Error("injected");
            },
          }),
        );
        expect(err.message).toBe(`Failed to ${failAt}: injected\nEverything before it was undone.`);
        expect({ failAt, ...picture(world, [app, api.repoPath]) }).toEqual({ failAt, ...start });
      }
      expect(getWorkspaceByDir(ws.dir)).toMatchObject({ layout, projects: ["app"] });
    });
  }

  for (const layout of ["folder", "worktree"] as const) {
    test(`a post-checkout hook that fails, after git made the worktree, is undone too (${layout} layout)`, async () => {
      const { ws, app, api } = await setup(layout);
      failingPostCheckout(api.repoPath);
      const before = picture(world, [app, api.repoPath]);
      const err = await thrown(addRepo(ws, api));
      expect(err.code).toBe("GIT_WORKTREE_ADD_FAILED");
      expect(err.message).toEndWith("Everything before it was undone.");
      expect(picture(world, [app, api.repoPath])).toEqual(before);
      // And so it can be added again once the hook is fixed.
      rmSync(join(api.repoPath, ".git", "hooks", "post-checkout"));
      expect((await addRepo(getWorkspaceByDir(ws.dir)!, api)).workspace.projects).toEqual(["app", "api"]);
    });
  }

  test("the env files converting a lone worktree regenerated are put back when a later step fails", async () => {
    const app = world.project("app", { services: "  web:\n    path: web\n    start: x\n    port: 3000\n    env:\n      COLOR: managed\n" });
    const api = world.project("api");
    const { workspace } = await createWorkspace({ projectRoot: app.repo, config: app.config, branch: "feat", layout: "worktree" });
    mkdirSync(join(workspace.dir, "web"));
    writeFileSync(join(workspace.dir, "web", ".env"), "COLOR=custom\n");
    const err = await thrown(
      addRepo(workspace, { project: "api", repoPath: api.repo, config: api.config }, {
        onStep: (n) => {
          if (n === "fetch origin for api") throw new Error("injected");
        },
      }),
    );
    expect(err.message).toBe("Failed to fetch origin for api: injected\nEverything before it was undone.");
    expect(readFileSync(join(workspace.dir, "web", ".env"), "utf8")).toBe("COLOR=custom\n");
    expect(getWorkspaceByDir(workspace.dir)).toMatchObject({ layout: "worktree", projects: ["app"] });
  });

  test("it is refused for a repo it holds, the repo's base branch, or a folder already in its place", async () => {
    const { ws, api } = await setup("folder");
    expect((await thrown(addRepo(ws, { ...api, project: "app" }))).code).toBe("WORKSPACE_HAS_REPO");
    const onMain = { ...api, config: { ...api.config, project: { ...api.config.project, base_branch: "feat" } } };
    expect((await thrown(addRepo(ws, onMain))).code).toBe("BASE_BRANCH_FORBIDDEN");
    mkdirSync(join(ws.dir, "api"));
    expect((await thrown(addRepo(ws, api))).code).toBe("WORKSPACE_EXISTS");
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM workspace_repos").get()).toEqual({ n: 1 });
  });

  test("a service the repo would add at a host the workspace already serves is refused, naming both, and nothing changes (review s2f #4)", async () => {
    const addressable = (name: string, port: number) => `  ${name}:\n    path: .\n    start: x\n    port: ${port}\n    addressable: true\n`;
    const app = world.project("app", { services: addressable("web-api", 3000) });
    const api = world.project("api", { services: addressable("web", 4000) });
    const { workspace } = await createWorkspace({ projectRoot: app.repo, config: app.config, branch: "feat" });
    regenerateAndReload();
    const before = picture(world, [app.repo, api.repo]);
    const err = await thrown(addRepo(workspace, { project: "api", repoPath: api.repo, config: api.config }));
    expect([err.code, err.message]).toEqual(["HOSTNAME_TAKEN", "api/web would be served at web-api.feat.dev.localhost, which web-api already is."]);
    expect(picture(world, [app.repo, api.repo])).toEqual(before);

    // Between two added repos too: c of project a-b, and c-a of project b, are both c-a-b.
    const ab = world.project("a-b", { services: addressable("c", 5000) });
    const b = world.project("b", { services: addressable("c-a", 6000) });
    const one = (await addRepo(getWorkspaceByDir(workspace.dir)!, { project: "a-b", repoPath: ab.repo, config: ab.config })).workspace;
    const second = await thrown(addRepo(one, { project: "b", repoPath: b.repo, config: b.config }));
    expect(second.message).toBe("b/c-a would be served at c-a-b.feat.dev.localhost, which a-b/c already is.");
    expect(getWorkspaceByDir(workspace.dir)!.projects).toEqual(["app", "a-b"]);
  });

  test("cleanup of a workspace with two repos looks in both, and removes both", async () => {
    const { ws, app, api } = await setup("folder");
    await addRepo(ws, api);
    const two = getWorkspaceByDir(ws.dir)!;
    writeFileSync(join(ws.dir, "api", "wip.txt"), "x\n");
    const err = await thrown(removeWorkspace(two));
    expect(err.code).toBe("WORKSPACE_HAS_WORK");
    expect(err.message).toContain(`api (${join(ws.dir, "api")})`);
    expect(err.message).toContain("?? wip.txt");

    await removeWorkspace(two, { force: true });
    expect(git(app, "worktree", "list")).not.toContain(ws.dir);
    expect(git(api.repoPath, "worktree", "list")).not.toContain(ws.dir);
  });
});
