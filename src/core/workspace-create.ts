/**
 * Creating a workspace, all or nothing (core/all-or-nothing.ts): it either
 * finishes, or leaves nothing behind (no folder, no half worktree, no branch
 * it made, no ledger row, no port, no Caddy route, no ticket it made).
 *
 * A new workspace has NEW_WORKSPACE_LAYOUT: its folder,
 * `<workspaces_dir>/<name>/`, holds the project's worktree at `<project>/`
 * beside `.devhq/`, `NOTES.md`, `shots/` and the agent primer (`AGENTS.md`,
 * and `CLAUDE.md` pointing at it; core/primer.ts).
 */
import { existsSync, lstatSync, mkdirSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { allOrNothing, undoableActions, type AllOrNothingOptions, type Step } from "./all-or-nothing";
import { regenerateAndReload } from "./caddy";
import { type DevhqConfig, type ServiceConfig } from "./config";
import { getDb } from "./db";
import { deleteBranch, fetchOrigin, worktreeAdd, worktreeRemove } from "./git";
import { gitHooksStep } from "./githooks";
import {
  checkoutsHoldingState,
  NEW_WORKSPACE_LAYOUT,
  NOTES_FILE,
  NOTES_TEMPLATE,
  pathsOf,
  SHOTS_DIR,
  stateDir,
  type Layout,
} from "./layout";
import { isThere } from "./paths";
import { allocatePorts } from "./ports";
import { primerStep } from "./primer";
import { ticketImagesStep } from "./ticket-images";
import {
  registerWorkspace,
  restoreRegistration,
  snapshotRegistration,
  type Registration,
  type RegistrationSnapshot,
} from "./registry";
import { uniqueSlug } from "./slug";
import { applyTemplate, type ApplyResult, type TemplateLocation } from "./templates";
import type { Actor } from "./ledger/events";
import { createTicket, deleteTicket, getTicketById, updateTicket, type Ticket } from "./tickets";
import { portEnvName } from "./vars";
import { ignoreStateDir, mergeServiceEnvs, metaPath, nextIndex, workspaceDir, writeMeta, type EnvWrite } from "./workspace";
import { nothingSynced, syncFiles, type SyncedFiles } from "./workspace-files";
import { withWorkspaceLock } from "./workspace-lock";
import { getWorkspaceByDir, listWorkspaces, type Workspace } from "./workspaces";
import { DevhqError } from "../ui";

export interface CreateRequest {
  /** The project's main checkout, and its devhq.yaml. */
  projectRoot: string;
  config: DevhqConfig;
  branch: string;
  /** A ticket to link. */
  ticketId?: number;
  /** A ticket to make and link instead: made first, so a create that fails takes it away again. */
  newTicketTitle?: string;
  /**
   * Who asked. Only he moves a ticket: his own create or start takes a To do
   * or Ready ticket to In progress. Anyone else's create, and one that
   * doesn't say who asked, leaves the ticket as it was (design §3: devhq
   * never moves a ticket for him).
   */
  actor?: Actor;
  /** The template to apply to the workspace folder, already found; null for none. */
  template?: TemplateLocation | null;
  /** Default NEW_WORKSPACE_LAYOUT; the worktree layout is for tests of convert. */
  layout?: Layout;
}

export interface Created {
  workspace: Workspace;
  ticket: Ticket | null;
  /** The ticket's status before create moved it to in_progress, or null when it didn't (none, or not his to move). */
  ticketWas: string | null;
  synced: SyncedFiles;
  template: ApplyResult | null;
  /** Caddy's reload, when the workspace has routes. */
  caddy: ReturnType<typeof regenerateAndReload> | null;
}

/**
 * Create the workspace on `branch`, holding its lock. Its folder must not
 * exist yet; what to do with one that does is the caller's question to ask.
 */
export async function createWorkspace(req: CreateRequest, o: AllOrNothingOptions = {}): Promise<Created> {
  const dir = workspaceDir(req.config, req.branch);
  return withWorkspaceLock(dir, "workspace create", () => createUnlocked(dir, req, o));
}

async function createUnlocked(dir: string, req: CreateRequest, o: AllOrNothingOptions): Promise<Created> {
  const { config, projectRoot, branch } = req;
  const project = config.project.name;
  const layout = req.layout ?? NEW_WORKSPACE_LAYOUT;
  const paths = pathsOf({ dir, layout, projects: [project] });
  const checkout = paths.repos[0];

  if (existsSync(dir)) {
    throw new DevhqError(`${dir} already exists.`, "WORKSPACE_EXISTS", {
      hint: `Remove it, or use it: devhq workspace cd ${branch}`,
    });
  }
  refuseBranchElsewhere(project, branch, dir);
  // The project's folder for its workspaces, not this workspace's: it stays.
  mkdirSync(config.project.workspaces_dir, { recursive: true });

  const addressable = Object.entries(config.services).filter(([, svc]) => svc.addressable);
  const index = nextIndex(config);
  const createdAt = new Date().toISOString();

  // What the steps learn, for the steps after them and their undos.
  let ticket: Ticket | null = req.ticketId !== undefined ? getTicketById(req.ticketId) : null;
  let createdBranch = false;
  let synced: SyncedFiles = nothingSynced();
  let before: RegistrationSnapshot | null = null;
  let registered: Registration | null = null;
  let slug = "";
  let ports: Record<string, number> = {};
  let caddy: Created["caddy"] = null;
  let template: ApplyResult | null = null;
  let ticketWas: string | null = null;
  let made: FolderIdentity | null = null;
  let undoPorts = () => {};

  const steps: Step[] = [
    ...(req.newTicketTitle !== undefined
      ? [
          {
            name: "make the ticket",
            run: () => {
              ticket = createTicket({ project, title: req.newTicketTitle! });
            },
            undo: () => deleteTicket(ticket!.slug),
          },
        ]
      : []),
    ...(layout === "folder"
      ? [
          {
            name: "make the workspace folder",
            run: () => {
              made = makeOwnFolder(dir);
            },
            undo: () => removeOwnFolder(dir, made!),
          },
          furnishStep(dir, "give it .devhq/, NOTES.md and shots/"),
        ]
      : []),
    { name: "fetch origin", run: () => fetchOrigin(projectRoot) },
    {
      name: "add the worktree",
      run: async () => {
        createdBranch = (await worktreeAdd(projectRoot, checkout, branch, config.project.base_branch)).createdBranch;
      },
      undo: async () => {
        await worktreeRemove(projectRoot, checkout, { force: true });
        if (createdBranch) deleteBranch(projectRoot, branch);
      },
    },
    ...checkoutsHoldingState(paths).map((c) => ({ name: "hide .devhq from git", run: () => ignoreStateDir(c) })),
    {
      name: "copy the files git ignores",
      run: () => {
        synced = syncFiles(projectRoot, checkout, config.project.sync_files ?? []);
      },
    },
    {
      name: "register the workspace",
      run: () => {
        // What it changes is read, slug and ports chosen, and all recorded
        // under one write lock, so a create of another workspace at the same
        // moment can't take them too, nor change the project between.
        getDb()
          .transaction(() => {
            before = snapshotRegistration(project, dir);
            const taken = new Set(listWorkspaces().flatMap((w) => (w.slug && w.dir !== dir ? [w.slug] : [])));
            slug = uniqueSlug(branch, project, taken);
            const free = allocatePorts(addressable.length);
            ports = Object.fromEntries(addressable.map(([name], i) => [name, free[i]]));
            registered = registerWorkspace(project, projectRoot, {
              dir,
              layout,
              branch,
              index,
              created_at: createdAt,
              ticket_id: ticket?.id,
              slug,
              ports: addressable.length > 0 ? ports : undefined,
            });
          })
          .immediate();
        // A ticket's newest workspace has its previews, so one with nothing addressable still takes them from an older one.
        if (addressable.length === 0 && ticket === null) return;
        try {
          caddy = regenerateAndReload();
        } catch (err) {
          restoreRegistration(before!, registered);
          throw err;
        }
      },
      undo: () => {
        restoreRegistration(before!, registered);
        if (addressable.length > 0 || ticket !== null) regenerateAndReload();
      },
    },
    {
      name: "write the allocated ports into the env files",
      run: () => {
        undoPorts = mergeServiceEnvs(portEnvWrites(checkout, addressable, ports));
      },
      undo: () => undoPorts(),
    },
    {
      name: "write workspace.json",
      run: () =>
        writeMeta(dir, {
          branch,
          index,
          created_at: createdAt,
          project,
          repo_root: projectRoot,
          ticket_id: ticket?.id,
        }),
      // A new workspace's: none was there before.
      undo: () => rmSync(metaPath(dir), { force: true }),
    },
    ...(req.template
      ? [
          {
            name: `apply the template ${req.template.name}`,
            run: () => {
              template = applyTemplate(req.template!, paths.root, {
                branch,
                slug,
                ticket: ticket ?? undefined,
              });
            },
          },
        ]
      : []),
    // With the ledger written, which they read.
    gitHooksStep(dir),
    ticketImagesStep(dir),
    // After the template, so a file of its at the root is kept.
    ...(layout === "folder" ? [primerStep(dir)] : []),
    // Last, so it never needs undoing: a create that gets this far is done.
    ...((ticket || req.newTicketTitle !== undefined) && req.actor === "you"
      ? [
          {
            name: "start the ticket",
            run: () => {
              if (ticket && (ticket.status === "inbox" || ticket.status === "refined")) {
                ticketWas = ticket.status;
                ticket = updateTicket(ticket.slug, { status: "in_progress" });
              }
            },
          },
        ]
      : []),
  ];

  await allOrNothing(steps, o);
  return { workspace: getWorkspaceByDir(dir)!, ticket, ticketWas, synced, template, caddy };
}

/**
 * The step that gives the folder workspace at `root` what it holds beside
 * its repos, where it has none: its state folder, the NOTES.md it starts
 * with and the screenshots folder. A new workspace (create) and a
 * converted one (convert) take it. Each is made on its own, so a failure
 * part-way leaves none of them, and the undo removes just what it made, an
 * entry at a time, never a folder's contents.
 */
export function furnishStep(root: string, name: string): Step {
  let unmake = () => {};
  const entries: [path: string, make: () => void][] = [
    [stateDir(root), () => mkdirSync(stateDir(root))],
    [join(root, NOTES_FILE), () => writeNewFile(join(root, NOTES_FILE), NOTES_TEMPLATE)],
    [join(root, SHOTS_DIR), () => mkdirSync(join(root, SHOTS_DIR))],
  ];
  return {
    name,
    run: () => {
      unmake = undoableActions(
        entries
          .filter(([path]) => !isThere(path))
          .map(([path, make]) => () => {
            make();
            return () => removeEntry(path);
          }),
      );
    },
    undo: () => unmake(),
  };
}

/** Write a file that isn't there; one the write failed part-way through is removed, so it leaves none. */
function writeNewFile(path: string, content: string): void {
  try {
    writeFileSync(path, content, { flag: "wx" });
  } catch (err) {
    // One that was there (EEXIST) isn't this write's.
    if ((err as { code?: string }).code !== "EEXIST") rmSync(path, { force: true });
    throw err;
  }
}

/** Remove one entry: a file, or a folder only while it is empty. */
function removeEntry(path: string): void {
  if (lstatSync(path).isDirectory()) rmdirSync(path);
  else unlinkSync(path);
}

/** The writes that put each of `services`' allocated port where it reads it: its port_env, in its .env. */
export function portEnvWrites(
  checkout: string,
  services: readonly (readonly [string, ServiceConfig])[],
  ports: Record<string, number>,
): EnvWrite[] {
  return services.map(([name, svc]) => ({ dir: join(checkout, svc.path), values: { [portEnvName(svc)]: String(ports[name]) } }));
}

/** Which folder a path is: its device and inode, so a folder put in its place since can be told apart. */
interface FolderIdentity {
  dev: bigint;
  ino: bigint;
}

/**
 * Make the folder `dir` and say which it is. Fails when anything is there,
 * so the folder it makes is this create's and nobody else's: one another
 * create (or anything) made since the look is left alone.
 */
function makeOwnFolder(dir: string): FolderIdentity {
  try {
    mkdirSync(dir);
  } catch (err) {
    if ((err as { code?: string }).code !== "EEXIST") throw err;
    throw new DevhqError(`${dir} appeared while this create ran, so it isn't this create's to use.`, "WORKSPACE_EXISTS", {
      hint: "Another create may have made it: see what is in it.",
    });
  }
  const { dev, ino } = lstatSync(dir, { bigint: true });
  return { dev, ino };
}

/**
 * Undo makeOwnFolder: remove the folder at `dir`, with all that this create
 * put in it, while it is still the folder it made. One put in its place
 * since isn't this create's, and is left.
 */
function removeOwnFolder(dir: string, made: FolderIdentity): void {
  let now;
  try {
    now = lstatSync(dir, { bigint: true });
  } catch {
    return; // Already gone.
  }
  if (!now.isDirectory() || now.dev !== made.dev || now.ino !== made.ino) {
    throw new DevhqError(`${dir} isn't the folder this create made, so it was left.`, "WORKSPACE_FOLDER_REPLACED");
  }
  rmSync(dir, { recursive: true, force: true });
}

/**
 * A project has one workspace per branch (`UNIQUE(project, branch)`), a
 * removed one's row included, so a branch whose workspace is, or was, in
 * another folder can't have one here.
 */
function refuseBranchElsewhere(project: string, branch: string, dir: string): void {
  const other = listWorkspaces({ project, branch, includeRemoved: true }).find((w) => w.dir !== dir);
  if (!other) return;
  throw new DevhqError(
    other.removed_at === null
      ? `${project} already has a workspace on ${branch}, at ${other.dir}.`
      : `${project} had a workspace on ${branch} at ${other.dir}, which was removed; its record keeps the branch.`,
    "WORKSPACE_BRANCH_TAKEN",
    {
      why: "A project has one workspace per branch, and a removed workspace's record stays so its history resolves.",
      hint: "Use another branch name.",
    },
  );
}
