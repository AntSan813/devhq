import { readFileSync, existsSync } from "fs";
import { resolve, join } from "path";
import yaml from "js-yaml";
import { ancestors, expandHome } from "./paths";
import { parseHealth, type HealthSpec } from "./health";
import { parseInstall, type InstallSpec } from "./service-setup";
import { DevhqError } from "../ui";

// ── Types ────────────────────────────────────────────────────────────────────

export interface ServiceConfig {
  path: string;
  port: number;
  depends_on?: string[];
  pre_start?: string;
  start: string;
  post_start?: string;
  pre_stop?: string;
  stop?: string;
  post_stop?: string;
  env?: Record<string, string>;
  /** When true, expose this service through Caddy reverse proxy at
   *  `<hostname>.<workspace-slug>.dev.localhost`. Default false. */
  addressable?: boolean;
  /** Subdomain segment under the workspace slug. Default = service name. */
  hostname?: string;
  /**
   * The `env` keys whose values are URLs as a browser sees them (an API's
   * address a frontend calls, the origins a backend allows): while phone
   * previews are on, each loopback URL in them is pointed at that service's
   * preview (core/previews.ts previewEnv). Others stay on this machine.
   */
  browser_env?: string[];
  /** Env var the service reads to determine its bind port. Default "PORT".
   *  Used by per-workspace port assignment so services can run concurrently
   *  on different ports without devhq.yaml edits. */
  port_env?: string;
  /** How to tell it serves (core/health.ts). None: its health is unknown. */
  health?: HealthSpec;
  /** Its dependencies' install, run before it starts when its inputs changed (core/service-setup.ts). */
  install?: InstallSpec;
  /** A one-time step once it is up, such as migrations: run on its first start, and by `svc setup`. */
  setup?: string;
}

export interface DevhqConfig {
  project: {
    name: string;
    workspaces_dir: string;
    base_branch: string;
    max_workspaces: number;
    /** Optional default template applied on `devhq workspace create`. Looked up under
     *  ~/.devhq/templates/ or <project>/.devhq/templates/ or bundled. */
    default_template?: string;
    /**
     * Files git ignores that a new workspace needs from the main checkout
     * (`.env.local`, a local config): paths or globs relative to the repo
     * root, copied into each new worktree and by `workspace sync-files`,
     * never over a file already there.
     */
    sync_files?: string[];
  };
  services: Record<string, ServiceConfig>;
}

interface RawConfig {
  project: {
    name: string;
    workspaces_dir: string;
    base_branch?: string;
    // port_step is silently ignored if present in older yaml files.
    port_step?: number;
    max_workspaces?: number;
    default_template?: string;
    sync_files?: unknown;
  };
  services: Record<string, {
    path: string;
    port: number;
    depends_on?: string[];
    pre_start?: string;
    start: string;
    post_start?: string;
    pre_stop?: string;
    stop?: string;
    post_stop?: string;
    env?: Record<string, string>;
    addressable?: boolean;
    hostname?: string;
    browser_env?: unknown;
    port_env?: string;
    health?: unknown;
    install?: unknown;
    setup?: unknown;
  }>;
  // checks (the retired receipts' check kinds) is silently ignored if present in older yaml files.
}

// ── Config loading ───────────────────────────────────────────────────────────

let _cachedConfig: { config: DevhqConfig; projectRoot: string } | null = null;

/** Clear the cached config. Used in tests. */
export function resetConfigCache(): void {
  _cachedConfig = null;
}

export function findProjectRoot(from: string = process.cwd()): string {
  for (const dir of ancestors(from)) {
    if (existsSync(join(dir, "devhq.yaml"))) return dir;
  }
  throw new DevhqError(
    "No devhq.yaml in this directory or any parent.",
    "CONFIG_NOT_FOUND",
    {
      why:
        "devhq.yaml tells devhq about your services, ports, and where " +
        "workspaces live. Without one, there's nothing to manage.",
      hint:
        "Run `devhq init` here to auto-detect services and scaffold one.",
    },
  );
}

/**
 * The config for `from` (default: the cwd), cached for the rest of the
 * process: the first project loaded wins, whatever `from` says after. So it
 * is for a command line's one project only. Whatever a long-running process
 * (serve, the watcher, the MCP server) runs reads with readConfig or
 * loadProjectConfig: there one call acts on alpha and the next on beta.
 */
export function loadConfig(from?: string): { config: DevhqConfig; projectRoot: string } {
  _cachedConfig ??= readConfig(from);
  return _cachedConfig;
}

/** The name of the project whose devhq.yaml is at `from` or above it; null outside one, or with one devhq can't read. */
export function projectNameAt(from: string): string | null {
  try {
    return readConfig(from).config.project.name;
  } catch {
    return null;
  }
}

/** Find, read and validate the devhq.yaml for `from`, bypassing the cache. */
export function readConfig(from?: string): { config: DevhqConfig; projectRoot: string } {
  const projectRoot = findProjectRoot(from);
  const configPath = join(projectRoot, "devhq.yaml");
  return { config: parseConfig(readFileSync(configPath, "utf8"), projectRoot), projectRoot };
}

/**
 * devhq's reading of a devhq.yaml's `text`, as the one at `projectRoot`:
 * what readConfig makes of the file, and what the dashboard's editor
 * checks a text with before it writes it. Throws a DevhqError naming what
 * is wrong, or js-yaml's YAMLException for text that isn't YAML.
 */
export function parseConfig(text: string, projectRoot: string): DevhqConfig {
  const configPath = join(projectRoot, "devhq.yaml");
  const raw = loadOne(text, configPath) as RawConfig;

  if (!raw?.project?.name) {
    throw new DevhqError(
      "devhq.yaml is missing `project.name`.",
      "CONFIG_INVALID",
      {
        why:
          "project.name is the identifier devhq uses to namespace tickets, " +
          "registry entries, and the workspaces directory. Every project " +
          "needs one.",
        hint: `Edit ${configPath} and add a top-level project.name field.`,
      },
    );
  }
  if (!raw?.project?.workspaces_dir) {
    throw new DevhqError(
      "devhq.yaml is missing `project.workspaces_dir`.",
      "CONFIG_INVALID",
      {
        why:
          "workspaces_dir is the directory where each branch's worktree " +
          "lives. Without it, devhq doesn't know where to put new " +
          "workspaces.",
        hint: `Edit ${configPath} and add project.workspaces_dir (e.g. ~/workspaces/${raw?.project?.name ?? "your-project"}).`,
      },
    );
  }
  if (!raw?.services || Object.keys(raw.services).length === 0) {
    throw new DevhqError(
      "devhq.yaml defines no services.",
      "CONFIG_NO_SERVICES",
      {
        why:
          "devhq runs services per workspace — at least one is required so " +
          "there's something to start, stop, and route ports for.",
        hint: `Edit ${configPath} and add at least one entry under services.`,
      },
    );
  }

  for (const key of ["name", "workspaces_dir", "base_branch", "default_template"] as const) {
    const v = raw.project[key];
    if (v !== undefined && typeof v !== "string") {
      throw new DevhqError(`devhq.yaml \`project.${key}\` must be text.`, "CONFIG_INVALID", { hint: `Edit ${configPath}: quote it if YAML reads it as a number.` });
    }
  }

  // Resolve workspaces_dir: expand ~, then resolve against projectRoot so a
  // relative value (e.g. `./worktrees`) means "next to devhq.yaml" — not
  // "next to wherever devhq was invoked from", which only happened to work
  // when callers were always cwd'd into the repo.
  const workspacesDir = expandHome(raw.project.workspaces_dir);

  const maxWorkspaces = raw.project.max_workspaces ?? 3;
  if (!Number.isInteger(maxWorkspaces) || maxWorkspaces < 1) {
    throw new DevhqError(
      "devhq.yaml `project.max_workspaces` must be a positive integer.",
      "CONFIG_INVALID",
      {
        why:
          "max_workspaces is a WIP cap on parallel branches. It has to be " +
          "at least 1 to allow any workspaces to exist.",
        hint: `Edit ${configPath} and set project.max_workspaces to a positive integer (default 3).`,
      },
    );
  }

  const syncFiles = raw.project.sync_files ?? [];
  if (!Array.isArray(syncFiles) || syncFiles.some((f) => typeof f !== "string" || f.trim() === "")) {
    throw new DevhqError(
      "devhq.yaml `project.sync_files` must be a list of paths.",
      "CONFIG_INVALID",
      {
        why:
          "sync_files names the files git ignores that each new workspace copies from the main " +
          "checkout, as paths or globs relative to the repo root.",
        hint: `Edit ${configPath}: e.g. sync_files: [".env.local", "apps/web/.env"].`,
      },
    );
  }

  const config: DevhqConfig = {
    project: {
      name: raw.project.name,
      workspaces_dir: resolve(projectRoot, workspacesDir),
      base_branch: raw.project.base_branch || "main",
      max_workspaces: maxWorkspaces,
      default_template: raw.project.default_template,
      sync_files: syncFiles as string[],
    },
    services: {},
  };

  // Validate and normalize services: each as devhq runs it, so one it takes is one it can start.
  for (const [name, svc] of Object.entries(raw.services)) {
    if (svc === null || typeof svc !== "object" || Array.isArray(svc)) {
      throw new DevhqError(`services.${name} must be a mapping: its path, port, start and the rest.`, "CONFIG_INVALID", {
        hint: `Edit ${configPath}: e.g. services.${name}: { path: ., port: 3000, start: "npm run dev" }.`,
      });
    }
    if (!svc.path) {
      throw new DevhqError(
        `Service "${name}" is missing \`path\`.`,
        "CONFIG_INVALID",
        {
          why:
            "Each service has a working directory under the project root. " +
            "devhq cd's into that path to run start/stop commands.",
          hint: `Add a path field to services.${name} in ${configPath} (use "." for the repo root).`,
        },
      );
    }
    if (!svc.port) {
      throw new DevhqError(
        `Service "${name}" is missing \`port\`.`,
        "CONFIG_INVALID",
        {
          why:
            "devhq uses the declared port to allocate per-workspace ports " +
            "and to wire up Caddy routes. Without it, port collisions are " +
            "guaranteed when multiple workspaces run.",
          hint: `Add a port field to services.${name} in ${configPath} (e.g. 3000).`,
        },
      );
    }
    if (!svc.start) {
      throw new DevhqError(
        `Service "${name}" is missing \`start\`.`,
        "CONFIG_INVALID",
        {
          why:
            "start is the command devhq runs to launch the service. Without " +
            "it, `devhq svc start` has nothing to spawn.",
          hint: `Add a start field to services.${name} in ${configPath} (e.g. "npm run dev").`,
        },
      );
    }

    if (typeof svc.path !== "string") {
      throw new DevhqError(`Service "${name}"'s \`path\` must be a folder, as text.`, "CONFIG_INVALID", { hint: `Edit services.${name}.path in ${configPath} (use "." for the repo root).` });
    }
    if (!Number.isInteger(svc.port) || svc.port < 1 || svc.port > 65535) {
      throw new DevhqError(`Service "${name}"'s \`port\` must be a whole number from 1 to 65535.`, "CONFIG_INVALID", { hint: `Edit services.${name}.port in ${configPath}, unquoted (e.g. 3000).` });
    }
    if (typeof svc.start !== "string") {
      throw new DevhqError(`Service "${name}"'s \`start\` must be a command, as text.`, "CONFIG_INVALID", { hint: `Edit services.${name}.start in ${configPath} (e.g. "npm run dev").` });
    }
    for (const key of ["pre_start", "post_start", "pre_stop", "stop", "post_stop", "hostname", "port_env"] as const) {
      if (svc[key] !== undefined && typeof svc[key] !== "string") {
        throw new DevhqError(`services.${name}.${key} must be ${key === "hostname" || key === "port_env" ? "a name" : "a shell command"}, as text.`, "CONFIG_INVALID", { hint: `Edit ${configPath}: services.${name}.${key}.` });
      }
    }
    if (svc.addressable !== undefined && typeof svc.addressable !== "boolean") {
      throw new DevhqError(`services.${name}.addressable must be true or false.`, "CONFIG_INVALID", { hint: `Edit ${configPath}: services.${name}.addressable.` });
    }
    if (svc.env !== undefined) {
      if (svc.env === null || typeof svc.env !== "object" || Array.isArray(svc.env)) {
        throw new DevhqError(`services.${name}.env must be a mapping of names to values.`, "CONFIG_INVALID", { hint: `Edit ${configPath}: e.g. env: { API_URL: "http://localhost:{{api.port}}" }.` });
      }
      for (const [key, value] of Object.entries(svc.env as Record<string, unknown>)) {
        // devhq fills each value in as text ({{port}}, {{$VAR}}), so a number or true YAML read unquoted can't be one.
        if (typeof value !== "string") {
          throw new DevhqError(`services.${name}.env.${key} must be text: quote it, as ${key}: "${value ?? ""}".`, "CONFIG_INVALID", { hint: `Edit ${configPath}: services.${name}.env.${key}.` });
        }
      }
    }
    if (svc.depends_on !== undefined && (!Array.isArray(svc.depends_on) || svc.depends_on.some((d) => typeof d !== "string"))) {
      throw new DevhqError(`services.${name}.depends_on must be a list of its services' names.`, "CONFIG_INVALID", { hint: `Edit ${configPath}: e.g. depends_on: [db].` });
    }

    // Validate depends_on references
    for (const dep of svc.depends_on || []) {
      if (!Object.hasOwn(raw.services, dep)) {
        throw new DevhqError(
          `Service "${name}" depends on unknown service "${dep}".`,
          "CONFIG_INVALID",
          {
            why:
              "depends_on names must match other services in this devhq.yaml. " +
              "An unknown name is almost always a typo or a removed service.",
            hint: `Either remove "${dep}" from services.${name}.depends_on, or add a services.${dep} entry in ${configPath}.`,
          },
        );
      }
    }

    if (svc.setup !== undefined && (typeof svc.setup !== "string" || !svc.setup.trim())) {
      throw new DevhqError(`services.${name}.setup must be a shell command.`, "CONFIG_INVALID", {
        why: "setup runs once the service is up on its first start, and again on `devhq svc setup`: migrations, a seed.",
        hint: `Edit ${configPath}: services.${name}.setup.`,
      });
    }

    const browserEnv = svc.browser_env;
    if (browserEnv !== undefined && (!Array.isArray(browserEnv) || browserEnv.some((k) => typeof k !== "string" || !(k in (svc.env ?? {}))))) {
      throw new DevhqError(`services.${name}.browser_env must list keys of its own env.`, "CONFIG_INVALID", {
        why: "browser_env names the env values that are URLs as a browser sees them, so phone previews can point them at a service's preview. A key its env doesn't set has no value to point.",
        hint: `Edit ${configPath}: e.g. browser_env: [VITE_API_URL], with services.${name}.env.VITE_API_URL set.`,
      });
    }

    config.services[name] = {
      path: svc.path,
      port: svc.port,
      start: svc.start,
      depends_on: svc.depends_on,
      pre_start: svc.pre_start,
      post_start: svc.post_start,
      pre_stop: svc.pre_stop,
      stop: svc.stop,
      post_stop: svc.post_stop,
      env: svc.env,
      addressable: svc.addressable === true,
      hostname: svc.hostname,
      browser_env: browserEnv as string[] | undefined,
      port_env: svc.port_env,
      health: svc.health === undefined ? undefined : parseHealth(svc.health, name, configPath),
      install: svc.install === undefined ? undefined : parseInstall(svc.install, name, configPath),
      setup: svc.setup as string | undefined,
    };
  }

  // A cycle has no service to start first: refused here, not at the first `svc start`.
  topoSort(config.services);
  return config;
}

/**
 * The one YAML document `text` holds. A second (after a `---`) is refused
 * in a sentence, where js-yaml throws with no line to point at.
 */
function loadOne(text: string, configPath: string): unknown {
  const docs = yaml.loadAll(text);
  if (docs.length > 1) {
    throw new DevhqError("devhq.yaml holds more than one YAML document (a second --- starts another), and devhq reads one.", "CONFIG_INVALID", {
      hint: `Edit ${configPath}: keep one document, with a --- at most at its very top.`,
    });
  }
  return docs[0];
}

/**
 * A registered project's config, read from its repo rather than the cache
 * (which holds whichever project loaded first), or null when it can't be
 * loaded.
 */
export function loadProjectConfig(repo: string): DevhqConfig | null {
  try {
    return readConfig(repo).config;
  } catch {
    return null;
  }
}

// ── .env file loading ───────────────────────────────────────────────────────

/**
 * Parse a .env file into key-value pairs.
 * Supports KEY=VALUE, ignores comments and blank lines.
 * Handles quoted values (single and double quotes).
 */
export function parseDotEnv(content: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    let value = trimmed.slice(eqIndex + 1).trim();
    // Strip surrounding quotes
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

/**
 * Load .env file from a directory. Returns empty object if not found.
 */
export function loadDotEnv(dir: string): Record<string, string> {
  const envPath = join(dir, ".env");
  if (!existsSync(envPath)) return {};
  return parseDotEnv(readFileSync(envPath, "utf8"));
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Interpolate template references in a string:
 *   {{port}}          — the current service's port
 *   {{service.port}}  — another service's port
 *   {{$VAR}}          — from dotEnv map, falling back to process.env
 * Callers pass the workspace's ports from core/vars.ts, never devhq.yaml's
 * declared ones.
 */
export function interpolate(
  template: string,
  currentPort: number,
  portMap: Record<string, number>,
  dotEnv: Record<string, string> = {}
): string {
  let result = template.replace(/\{\{port\}\}/g, String(currentPort));

  // {{service.port}} references
  for (const [name, port] of Object.entries(portMap)) {
    result = result.replace(new RegExp(`\\{\\{${name}\\.port\\}\\}`, "g"), String(port));
  }

  // {{$VAR}} references — dotEnv first, then process.env
  result = result.replace(/\{\{\$(\w+)\}\}/g, (_match, varName) => {
    if (varName in dotEnv) return dotEnv[varName];
    if (varName in (process.env as Record<string, string>)) return process.env[varName]!;
    return "";
  });

  return result;
}

/**
 * Resolve all env values for a service, interpolating templates.
 */
export function resolveServiceEnv(
  env: Record<string, string>,
  currentPort: number,
  portMap: Record<string, number>,
  dotEnv: Record<string, string>
): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    resolved[key] = interpolate(value, currentPort, portMap, dotEnv);
  }
  return resolved;
}

/**
 * Topological sort of services by depends_on.
 */
export function topoSort(services: Record<string, ServiceConfig>): string[] {
  const visited = new Set<string>();
  const sorted: string[] = [];

  function visit(name: string, stack: Set<string>) {
    if (visited.has(name)) return;
    if (stack.has(name)) {
      const cycle = [...stack, name].join(" → ");
      throw new DevhqError(
        `Circular dependency in services: ${cycle}.`,
        "CONFIG_INVALID",
        {
          why:
            "depends_on must form a directed acyclic graph so devhq can " +
            "start services in dependency order. A cycle has no valid " +
            "starting point.",
          hint:
            "Edit devhq.yaml and break the cycle — pick the service that " +
            "doesn't truly depend on the others and remove its depends_on " +
            "entry for them.",
        },
      );
    }
    stack.add(name);
    for (const dep of services[name]?.depends_on || []) {
      visit(dep, stack);
    }
    stack.delete(name);
    visited.add(name);
    sorted.push(name);
  }

  for (const name of Object.keys(services)) {
    visit(name, new Set());
  }
  return sorted;
}
