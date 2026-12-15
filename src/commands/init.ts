import { existsSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join, basename, relative } from "path";
import { isGitRepo, currentBranch } from "../core/git";
import { generateRepoClaude } from "../core/claude";
import { confirm, input, inputPort } from "../core/prompt";
import { STATE_DIR_NAME } from "../core/layout";
import { registerProject } from "../core/registry";
import { ignoreStateDir } from "../core/workspace";
import { log, step, success, info, bold, dim, cyan, whatsNext, DevhqError } from "../ui";
import { parseArgs } from "../core/args";

// ── Service detection ───────────────────────────────────────────────────────

export interface DetectedService {
  name: string;
  path: string;
  startCommand: string;
  port: number;
  addressable: boolean;
  framework?: string;
}

export interface ServiceDef {
  name: string;
  path: string;
  port: number;
  addressable: boolean;
  startCommand: string;
  preStart?: string;
}

export function detectServices(projectRoot: string): DetectedService[] {
  const services: DetectedService[] = [];
  const seen = new Set<string>();

  // Check root-level package.json / pyproject.toml
  const rootSvc = detectServiceAt(projectRoot, projectRoot);
  if (rootSvc) {
    services.push(rootSvc);
    seen.add(".");
  }

  // Scan common monorepo dirs
  const monorepoSearchDirs = [
    "services", "apps", "packages", "backend", "frontend",
    "server", "client", "api", "web", "worker",
  ];

  for (const dir of monorepoSearchDirs) {
    const fullPath = join(projectRoot, dir);
    if (!existsSync(fullPath)) continue;

    // Is the dir itself a service?
    const svc = detectServiceAt(fullPath, projectRoot);
    if (svc && !seen.has(svc.path)) {
      services.push(svc);
      seen.add(svc.path);
    }

    // Check subdirs
    try {
      for (const entry of readdirSync(fullPath, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const subPath = join(fullPath, entry.name);
        const sub = detectServiceAt(subPath, projectRoot);
        if (sub && !seen.has(sub.path)) {
          services.push(sub);
          seen.add(sub.path);
        }
      }
    } catch {
      // Permission error or similar — skip
    }
  }

  // Also check docker-compose
  const composeServices = detectFromDockerCompose(projectRoot);
  for (const svc of composeServices) {
    if (!seen.has(svc.path)) {
      services.push(svc);
      seen.add(svc.path);
    }
  }

  return services;
}

function detectServiceAt(dir: string, projectRoot: string): DetectedService | null {
  const relPath = relative(projectRoot, dir) || ".";
  const name = relPath === "." ? basename(projectRoot) : basename(dir);

  // Node.js / Bun
  const pkgPath = join(dir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const scripts = pkg.scripts || {};
      let startCmd = "echo 'TODO: set start command'";
      let framework: string | undefined;
      let port = 3000;

      // Detect framework
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      if (deps["next"]) {
        framework = "Next.js";
        startCmd = scripts.dev || "npx next dev";
        port = 3000;
      } else if (deps["nuxt"]) {
        framework = "Nuxt";
        startCmd = scripts.dev || "npx nuxt dev";
        port = 3000;
      } else if (deps["vite"] || deps["@vitejs/plugin-react"]) {
        framework = "Vite";
        startCmd = scripts.dev || "npx vite";
        port = 5173;
      } else if (deps["express"]) {
        framework = "Express";
        startCmd = scripts.dev || scripts.start || "node server.js";
        port = 3000;
      } else if (deps["fastify"]) {
        framework = "Fastify";
        startCmd = scripts.dev || scripts.start || "node server.js";
        port = 3000;
      } else if (deps["hono"]) {
        framework = "Hono";
        startCmd = scripts.dev || scripts.start || "bun run dev";
        port = 3000;
      } else if (deps["@angular/core"]) {
        framework = "Angular";
        startCmd = scripts.start || "npx ng serve";
        port = 4200;
      } else if (deps["react-scripts"]) {
        framework = "Create React App";
        startCmd = scripts.start || "npx react-scripts start";
        port = 3000;
      } else if (deps["svelte"] || deps["@sveltejs/kit"]) {
        framework = "Svelte";
        startCmd = scripts.dev || "npx vite dev";
        port = 5173;
      } else if (scripts.dev) {
        startCmd = scripts.dev.startsWith("bun ") || scripts.dev.startsWith("node ")
          ? scripts.dev : `npm run dev`;
      } else if (scripts.start) {
        startCmd = scripts.start.startsWith("bun ") || scripts.start.startsWith("node ")
          ? scripts.start : `npm run start`;
      }

      // Normalize script references to npm run
      if (startCmd === scripts.dev && !startCmd.includes(" ")) {
        startCmd = "npm run dev";
      }

      return { name, path: relPath, startCommand: startCmd, port, addressable: true, framework };
    } catch {
      // Malformed package.json
    }
  }

  // Python
  const pyProject = join(dir, "pyproject.toml");
  const managePy = join(dir, "manage.py");

  if (existsSync(managePy)) {
    return {
      name, path: relPath,
      startCommand: "python manage.py runserver 0.0.0.0:{{port}}",
      port: 8000, addressable: true, framework: "Django",
    };
  }

  if (existsSync(pyProject)) {
    const content = readFileSync(pyProject, "utf8");
    if (content.includes("fastapi") || content.includes("uvicorn")) {
      return {
        name, path: relPath,
        startCommand: "uvicorn main:app --host 0.0.0.0 --port {{port}} --reload",
        port: 8000, addressable: true, framework: "FastAPI",
      };
    }
    if (content.includes("flask")) {
      return {
        name, path: relPath,
        startCommand: "flask run --host 0.0.0.0 --port {{port}}",
        port: 5000, addressable: true, framework: "Flask",
      };
    }
  }

  // Go
  const goMod = join(dir, "go.mod");
  if (existsSync(goMod)) {
    return {
      name, path: relPath,
      startCommand: "go run .",
      port: 8080, addressable: true, framework: "Go",
    };
  }

  // Rust
  const cargoToml = join(dir, "Cargo.toml");
  if (existsSync(cargoToml)) {
    return {
      name, path: relPath,
      startCommand: "cargo run",
      port: 8080, addressable: true, framework: "Rust",
    };
  }

  return null;
}

function detectFromDockerCompose(projectRoot: string): DetectedService[] {
  const services: DetectedService[] = [];
  const composeFiles = [
    "docker-compose.yml", "docker-compose.yaml",
    "compose.yml", "compose.yaml",
  ];

  for (const file of composeFiles) {
    const composePath = join(projectRoot, file);
    if (!existsSync(composePath)) continue;

    try {
      // Simple port extraction from compose files — not a full YAML parse,
      // just looking for "ports:" sections with common patterns
      const content = readFileSync(composePath, "utf8");
      const portPattern = /^\s+-\s+"?(\d+):(\d+)"?/gm;
      let match;

      while ((match = portPattern.exec(content)) !== null) {
        const hostPort = parseInt(match[1], 10);
        const containerPort = parseInt(match[2], 10);
        // We can't reliably extract service names without YAML parsing,
        // so just note that docker compose exists
      }

      // If we found a compose file, suggest it as a non-addressable service
      services.push({
        name: "docker",
        path: ".",
        startCommand: `docker compose -f ${file} up`,
        port: 5432, // common default for db services
        addressable: false,
        framework: "Docker Compose",
      });
      break; // Only use the first compose file found
    } catch {
      // Ignore parse errors
    }
  }

  return services;
}

/** Render a valid `devhq.yaml` from detected/chosen project and service definitions. */
export function renderDevhqYaml(opts: {
  projectName: string;
  workspacesDir: string;
  baseBranch: string;
  services: readonly ServiceDef[];
}): string {
  let yaml = `project:\n`;
  yaml += `  name: ${quoteYaml(opts.projectName)}\n`;
  yaml += `  workspaces_dir: ${quoteYaml(opts.workspacesDir)}\n`;
  if (opts.baseBranch !== "main") {
    yaml += `  base_branch: ${quoteYaml(opts.baseBranch)}\n`;
  }
  yaml += `\n`;
  yaml += `services:\n`;

  for (const svc of opts.services) {
    yaml += `  ${svc.name}:\n`;
    yaml += `    path: ${svc.path}\n`;
    yaml += `    port: ${svc.port}\n`;
    if (svc.addressable) {
      yaml += `    addressable: true\n`;
    }
    if (svc.preStart) {
      yaml += `    pre_start: ${quoteYaml(svc.preStart)}\n`;
    }
    yaml += `    start: ${quoteYaml(svc.startCommand)}\n`;
    yaml += `    # env:\n`;
    yaml += `    #   PORT: "{{port}}"\n`;
    yaml += `\n`;
  }
  return yaml;
}

// ── Main ────────────────────────────────────────────────────────────────────

export async function run(args: string[]) {
  const { flags } = parseArgs(
    args,
    { yes: { kind: "boolean", alias: "y" } },
    "Usage: devhq init [--yes]   (run inside a git repository)",
  );
  const nonInteractive = flags.yes === true;
  const cwd = process.cwd();

  if (!await isGitRepo(cwd)) {
    throw new DevhqError(
      "devhq init must be run from inside a git repository.",
      "NOT_A_REPO",
      {
        why:
          "devhq workspaces are git worktrees. Without a repo, there's " +
          "nothing for devhq to branch off of.",
        hint: `cd into your project root and run 'git init' first, then re-run 'devhq init' here.`,
      },
    );
  }

  const wsYamlPath = join(cwd, "devhq.yaml");

  if (existsSync(wsYamlPath) && !nonInteractive) {
    const overwrite = await confirm(
      `${bold("devhq.yaml")} already exists. Overwrite?`,
      false
    );
    if (!overwrite) {
      info("Aborted.");
      return;
    }
  }

  log();
  info("Scanning project structure...");
  log();

  // ── Project settings ──────────────────────────────────────────────────────

  const defaultName = basename(cwd);
  const projectName = nonInteractive ? defaultName : await input("Project name", defaultName);

  const defaultBranch = await currentBranch(cwd) || "main";
  const baseBranch = nonInteractive ? defaultBranch : await input("Base branch", defaultBranch);

  const defaultWsDir = `~/workspaces/${projectName}`;
  const workspacesDir = nonInteractive ? defaultWsDir : await input("Workspaces directory", defaultWsDir);

  // ── Service detection ─────────────────────────────────────────────────────

  const detected = detectServices(cwd);

  log();
  if (detected.length > 0) {
    info(`Detected ${bold(String(detected.length))} potential service(s):`);
    log();
    for (const svc of detected) {
      const fw = svc.framework ? ` ${dim(`(${svc.framework})`)}` : "";
      console.log(`  ${bold(svc.name)}${fw} — ${dim(svc.path)}`);
    }
    log();
  } else {
    info("No services auto-detected. You can add them manually.");
    log();
  }

  // ── Build service list ────────────────────────────────────────────────────

  const services: ServiceDef[] = [];
  let nextPort = 3000;

  if (nonInteractive) {
    for (const det of detected) {
      services.push({
        name: det.name,
        path: det.path,
        port: det.port,
        addressable: det.addressable,
        startCommand: det.startCommand,
      });
    }
  } else {
    // Walk through detected services
    for (const det of detected) {
      const include = await confirm(
        `Include ${bold(det.name)}?`,
        true
      );
      if (!include) continue;

      const name = await input(`  Service name`, det.name);
      const path = await input(`  Path`, det.path);
      const port = await inputPort(`  Port`, det.port);
      const startCommand = await input(`  Start command`, det.startCommand);

      const wantPreStart = await confirm(`  Add a pre_start hook? (e.g. npm install)`, false);
      let preStart: string | undefined;
      if (wantPreStart) {
        preStart = await input(`  pre_start command`);
      }

      services.push({ name, path, port, addressable: det.addressable, startCommand, preStart });
      nextPort = Math.max(nextPort, port + 1);
      log();
    }

    // Offer to add more
    while (true) {
      const addMore = await confirm("Add another service?", false);
      if (!addMore) break;

      const name = await input("  Service name");
      if (!name) break;
      const path = await input("  Path", ".");
      const port = await inputPort("  Port", nextPort);
      const startCommand = await input("  Start command");

      const wantPreStart = await confirm("  Add a pre_start hook?", false);
      let preStart: string | undefined;
      if (wantPreStart) {
        preStart = await input("  pre_start command");
      }

      services.push({ name, path, port, addressable: true, startCommand, preStart });
      nextPort = Math.max(nextPort, port + 1);
      log();
    }
  }

  // Must have at least one service
  if (services.length === 0) {
    info("Adding a placeholder service. Edit devhq.yaml to configure it.");
    services.push({
      name: "app",
      path: ".",
      port: 3000,
      addressable: true,
      startCommand: 'echo "TODO: add your start command"',
    });
  }

  // ── Generate devhq.yaml ──────────────────────────────────────────────────────

  const yaml = renderDevhqYaml({ projectName, workspacesDir, baseBranch, services });

  // ── Write files & register project ────────────────────────────────────────

  log();
  const s1 = step("Writing devhq.yaml");
  writeFileSync(wsYamlPath, yaml);
  s1.done();

  // The main checkout keeps its own state folder (svc start works here too).
  if (ignoreStateDir(cwd)) step(`Adding ${STATE_DIR_NAME}/ to .gitignore`).done();

  const claudePath = join(cwd, "CLAUDE.md");
  if (!existsSync(claudePath)) {
    const s2 = step("Generating CLAUDE.md");
    const content = generateRepoClaude(cwd, wsYamlPath);
    writeFileSync(claudePath, content);
    s2.done();
  }

  const s3 = step(`Registering project ${bold(projectName)}`);
  registerProject(projectName, cwd);
  s3.done();

  log();
  success(`Initialized and registered ${bold(projectName)}`);
  log();
  info(`Review ${cyan("devhq.yaml")} and adjust services/ports as needed.`);

  whatsNext(
    "This repository is initialized and registered with devhq. Create a ticket, " +
      "spin up a workspace (requires a pushed base branch on origin), start your " +
      "services or coding agent, and open the Deck.",
    [
      [`devhq ticket new "your first ticket"`, "create a ticket in the SQLite ledger"],
      ["devhq workspace create feature-x", "create an isolated worktree + ports"],
      ["devhq start <ticket-slug>", "launch an agent in the ticket's workspace"],
      ["devhq serve", "serve the Deck and Chart at http://127.0.0.1:8558"],
    ],
  );
  log();
}

/**
 * Quote a YAML value if it contains special characters.
 */
export function quoteYaml(value: string): string {
  if (/[:{}&*?|>!%@`#\[\],]/.test(value) || value.includes("{{")) {
    // Use double quotes, escape internal double quotes
    return `"${value.replace(/"/g, '\\"')}"`;
  }
  return value;
}
