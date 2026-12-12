/**
 * `workspace add-repo`: a worktree of another project's repo, on the
 * workspace's branch, in a folder workspace at `<root>/<project>/`. A lone
 * worktree is converted first, in the same all-or-nothing run, so a failure
 * anywhere leaves it a lone worktree again.
 *
 * The workspace gets one workspace_repos row for the repo, and ports for its
 * addressable services, recorded in the workspace's one allocation under
 * `<project>/<service>` (ports.addedRepoPortKey) and written into each
 * service's .env where it reads its port, as create does. `svc` runs its
 * services as `<project>/<service>`, and Caddy routes them, as the
 * workspace's own (workspace-services.ts).
 */
import { existsSync } from "fs";
import { allOrNothing, type AllOrNothingOptions, type Step } from "./all-or-nothing";
import { baseDomain, regenerateAndReload } from "./caddy";
import { loadProjectConfig, type DevhqConfig } from "./config";
import { getDb } from "./db";
import { deleteBranch, fetchOrigin, worktreeAdd, worktreeRemove } from "./git";
import { gitHooksStep } from "./githooks";
import { primaryCheckout, repoDirIn } from "./layout";
import { addedRepoPortKey, allocatePorts } from "./ports";
import { primerStep } from "./primer";
import { addWorkspaceRepo, dropWorkspaceRepo } from "./registry";
import { mergeServiceEnvs } from "./workspace";
import { toFolderSteps } from "./workspace-convert";
import { portEnvWrites } from "./workspace-create";
import { nothingSynced, syncFiles, type SyncedFiles } from "./workspace-files";
import { withLockedWorkspace } from "./workspace-lock";
import { addedServices, hostCollisions, workspaceServices } from "./workspace-services";
import { getWorkspaceByDir, getWorkspaceByUid, type Workspace } from "./workspaces";
import { DevhqError } from "../ui";

export interface AddRepoRequest {
  /** The project whose repo to add. */
  project: string;
  /** Its main checkout. */
  repoPath: string;
  /** Its devhq.yaml, read from repoPath. */
  config: DevhqConfig;
}

export interface AddedRepo {
  workspace: Workspace;
  /** It was a lone worktree, and was converted first. */
  converted: boolean;
  /** The new worktree. */
  checkout: string;
  /** The ports allocated to the repo's addressable services, by service name. */
  ports: Record<string, number>;
  synced: SyncedFiles;
}

/** Add `req`'s repo to `ws`, holding its lock. */
export async function addRepo(asRead: Workspace, req: AddRepoRequest, o: AllOrNothingOptions = {}): Promise<AddedRepo> {
  return withLockedWorkspace(asRead, "workspace add-repo", async (ws) => {
    refuseAdd(ws, req);
    const converting = ws.layout === "worktree" ? toFolderSteps(ws) : [];
    const checkout = repoDirIn(ws.dir, req.project);
    const base = req.config.project.base_branch;
    const addressable = Object.entries(req.config.services).filter(([, svc]) => svc.addressable);

    let createdBranch = false;
    let synced: SyncedFiles = nothingSynced();
    let portsBefore: Record<string, number> | null = null;
    const ports: Record<string, number> = {};
    let undoPorts = () => {};

    const steps: Step[] = [
      ...converting,
      { name: `fetch origin for ${req.project}`, run: () => fetchOrigin(req.repoPath) },
      {
        name: `add the ${req.project} worktree`,
        run: async () => {
          createdBranch = (await worktreeAdd(req.repoPath, checkout, ws.branch, base)).createdBranch;
        },
        undo: async () => {
          await worktreeRemove(req.repoPath, checkout, { force: true });
          if (createdBranch) deleteBranch(req.repoPath, ws.branch);
        },
      },
      {
        name: "copy the files git ignores",
        run: () => {
          synced = syncFiles(req.repoPath, checkout, req.config.project.sync_files ?? []);
        },
      },
      {
        name: "record the repo and its ports",
        // Chosen and recorded under one write lock, so another allocation at
        // the same moment can't take the same ports; then routed, since Caddy's
        // routes are read from the ledger (workspace-services.ts).
        run: () => {
          getDb()
            .transaction(() => {
              portsBefore = getWorkspaceByUid(ws.uid)!.ports;
              const free = allocatePorts(addressable.length);
              addressable.forEach(([name], i) => (ports[name] = free[i]));
              const all = {
                ...portsBefore,
                ...Object.fromEntries(addressable.map(([name]) => [addedRepoPortKey(req.project, name), ports[name]])),
              };
              addWorkspaceRepo(
                ws.uid,
                { project: req.project, repo_path: req.repoPath, branch: ws.branch, worktree_dir: checkout },
                all,
              );
            })
            .immediate();
          if (addressable.length === 0) return;
          try {
            regenerateAndReload();
          } catch (err) {
            dropWorkspaceRepo(ws.uid, req.project, portsBefore);
            throw err;
          }
        },
        undo: () => {
          dropWorkspaceRepo(ws.uid, req.project, portsBefore);
          if (addressable.length > 0) regenerateAndReload();
        },
      },
      {
        name: "write the allocated ports into the env files",
        run: () => {
          undoPorts = mergeServiceEnvs(portEnvWrites(checkout, addressable, ports));
        },
        undo: () => undoPorts(),
      },
      gitHooksStep(ws.dir),
      // It lists the new repo now.
      primerStep(ws.dir),
    ];

    await allOrNothing(steps, o);
    return { workspace: getWorkspaceByDir(ws.dir)!, converted: converting.length > 0, checkout, ports, synced };
  });
}

function refuseAdd(ws: Workspace, req: AddRepoRequest): void {
  if (!existsSync(ws.dir)) {
    throw new DevhqError(`${ws.dir} isn't there.`, "WORKSPACE_FOLDER_MISSING", {
      hint: `If the workspace is gone, record it removed: devhq workspace cleanup ${ws.branch} --project ${ws.project}`,
    });
  }
  if (req.project === ws.project || ws.projects.includes(req.project)) {
    throw new DevhqError(`${ws.branch} already holds ${req.project}'s repo.`, "WORKSPACE_HAS_REPO");
  }
  if (ws.branch === req.config.project.base_branch) {
    throw new DevhqError(
      `${ws.branch} is ${req.project}'s base branch, so its worktree can't be on it.`,
      "BASE_BRANCH_FORBIDDEN",
      { why: `A worktree on ${ws.branch} would keep ${req.project}'s main checkout from having it.` },
    );
  }
  const target = repoDirIn(ws.dir, req.project);
  if (ws.layout === "folder" && existsSync(target)) {
    throw new DevhqError(`${target} is already there.`, "WORKSPACE_EXISTS", {
      hint: "Move it out of the workspace folder, then run add-repo again.",
    });
  }
  // A workspace with no slug is routed nowhere, so no host of its can be taken.
  if (!ws.slug) return;
  const own = primaryCheckout(ws);
  const existing = workspaceServices(ws, loadProjectConfig(own)?.services ?? {});
  const [taken] = hostCollisions(existing, addedServices(req.project, req.config.services, { own, checkout: target, repo: req.repoPath }));
  if (taken) {
    throw new DevhqError(
      `${taken.adding} would be served at ${taken.hostname}.${ws.slug}.${baseDomain()}, which ${taken.existing} already is.`,
      "HOSTNAME_TAKEN",
      {
        why: "Caddy serves a host once: the second service would never be reached, and both its addresses would reach the first.",
        hint: `Give one of them a hostname of its own in its devhq.yaml (services.<name>.hostname; ${req.project}'s are served as <hostname>-${req.project}), then run add-repo again.`,
      },
    );
  }
}
