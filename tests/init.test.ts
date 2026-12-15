import { describe, expect, test, afterEach } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { detectServices, renderDevhqYaml } from "../src/commands/init";
import { parseConfig } from "../src/core/config";
import { tmpDir, cleanupTmpDirs, freePortRange } from "./helpers";
import { makeRepoFixture, setupE2E, stripAnsi } from "./e2e-helpers";

const REPO_ROOT = resolve(import.meta.dir, "..");

afterEach(() => {
  cleanupTmpDirs();
});

describe("init: service detection and YAML generation", () => {
  test("detects Node.js/Express, Vite, Django, Go, and monorepo services as addressable, and Docker Compose as non-addressable", () => {
    const expressDir = tmpDir();
    writeFileSync(
      join(expressDir, "package.json"),
      JSON.stringify({
        name: "express-app",
        scripts: { dev: "node server.js" },
        dependencies: { express: "^4.0.0" },
      }),
    );
    const expressSvcs = detectServices(expressDir);
    expect(expressSvcs).toHaveLength(1);
    expect(expressSvcs[0]).toMatchObject({ framework: "Express", port: 3000, addressable: true });

    const viteDir = tmpDir();
    writeFileSync(
      join(viteDir, "package.json"),
      JSON.stringify({
        name: "vite-app",
        scripts: { dev: "vite" },
        devDependencies: { vite: "^6.0.0" },
      }),
    );
    expect(detectServices(viteDir)[0]).toMatchObject({ framework: "Vite", port: 5173, addressable: true });

    const djangoDir = tmpDir();
    writeFileSync(join(djangoDir, "manage.py"), "#!/usr/bin/env python\n");
    expect(detectServices(djangoDir)[0]).toMatchObject({ framework: "Django", port: 8000, addressable: true });

    const goDir = tmpDir();
    writeFileSync(join(goDir, "go.mod"), "module example.com/app\n");
    expect(detectServices(goDir)[0]).toMatchObject({ framework: "Go", port: 8080, addressable: true });

    const monoDir = tmpDir();
    mkdirSync(join(monoDir, "services", "api"), { recursive: true });
    mkdirSync(join(monoDir, "services", "worker"), { recursive: true });
    writeFileSync(
      join(monoDir, "services", "api", "package.json"),
      JSON.stringify({ name: "api", scripts: { dev: "bun run dev" } }),
    );
    writeFileSync(
      join(monoDir, "services", "worker", "package.json"),
      JSON.stringify({ name: "worker", scripts: { start: "node worker.js" } }),
    );
    writeFileSync(join(monoDir, "docker-compose.yml"), "services:\n  db:\n    image: postgres:16\n    ports:\n      - '5432:5432'\n");
    const mono = detectServices(monoDir);
    expect(mono.find((s) => s.name === "api")).toMatchObject({ path: "services/api", addressable: true });
    expect(mono.find((s) => s.name === "worker")).toMatchObject({ path: "services/worker", addressable: true });
    expect(mono.find((s) => s.name === "docker")).toMatchObject({ framework: "Docker Compose", addressable: false });
  });

  test("renderDevhqYaml emits valid config with addressable: true on detected web services", () => {
    const dir = tmpDir();
    const yamlText = renderDevhqYaml({
      projectName: "test-app",
      workspacesDir: "~/workspaces/test-app",
      baseBranch: "main",
      services: [
        { name: "api", path: "./backend", port: 3000, addressable: true, preStart: "npm install", startCommand: "npm run dev --port={{port}}" },
        { name: "frontend", path: "./frontend", port: 5173, addressable: true, startCommand: "npx vite" },
      ],
    });
    const parsed = parseConfig(yamlText, dir);
    expect(parsed.project.name).toBe("test-app");
    expect(parsed.services.api).toMatchObject({
      path: "./backend",
      port: 3000,
      addressable: true,
      pre_start: "npm install",
      start: "npm run dev --port={{port}}",
    });
    expect(parsed.services.frontend).toMatchObject({
      path: "./frontend",
      port: 5173,
      addressable: true,
      start: "npx vite",
    });
  });

  test("published devhq.yaml.example and README.md devhq.yaml snippet both parse cleanly through parseConfig", () => {
    const exampleText = readFileSync(join(REPO_ROOT, "devhq.yaml.example"), "utf8");
    const parsedExample = parseConfig(exampleText, REPO_ROOT);
    expect(parsedExample.project.name).toBe("roastery-web");
    expect(parsedExample.services.api.addressable).toBe(true);
    expect(parsedExample.services.api.health).toMatchObject({ http: "/health", timeout_ms: 15_000 });
    expect(parsedExample.services.web.addressable).toBe(true);

    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    const yamlBlocks = [...readme.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]);
    expect(yamlBlocks.length).toBeGreaterThan(0);
    const devhqBlock = yamlBlocks.find((b) => b.includes("project:") && b.includes("services:"));
    expect(devhqBlock).toBeDefined();
    const parsedReadme = parseConfig(devhqBlock!, REPO_ROOT);
    expect(parsedReadme.project.name).toBe("roastery-web");
    expect(parsedReadme.services.api.addressable).toBe(true);
    expect(parsedReadme.services.api.health).toMatchObject({ http: "/health", timeout_ms: 15_000 });
    expect(parsedReadme.services.web.addressable).toBe(true);
  });
});

describe("Quickstart E2E: init -> registered project -> ticket -> isolated workspaces -> svc start", () => {
  test("devhq init --yes scaffolds addressable services, registers the project, and supports parallel isolated workspaces", async () => {
    const e2e = setupE2E({ ports: freePortRange(20) });
    const reposParent = tmpDir();
    const repo = makeRepoFixture(reposParent, "demo-app", { withOrigin: true });

    // Create a minimal Bun HTTP server detected via package.json so svc start really answers.
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({
        name: "demo-app",
        scripts: { dev: `${process.execPath} server.ts` },
        dependencies: { hono: "^4.0.0" },
      }),
    );
    writeFileSync(
      join(repo, "server.ts"),
      `const port = Number(process.env.PORT);\nBun.serve({ hostname: "127.0.0.1", port, fetch: () => Response.json({ ok: true, port }) });\n`,
    );
    spawnSync("git", ["add", "package.json", "server.ts"], { cwd: repo });
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "add server"], { cwd: repo });
    spawnSync("git", ["push", "-q", "origin", "main"], { cwd: repo });

    // 1. Initialize in-place (auto-detects Hono service, sets addressable: true, registers project).
    const init = e2e.run(["init", "--yes"], { cwd: repo });
    expect(init.status).toBe(0);
    expect(existsSync(join(repo, "devhq.yaml"))).toBe(true);
    const parsed = parseConfig(readFileSync(join(repo, "devhq.yaml"), "utf8"), repo);
    expect(parsed.services["demo-app"]?.addressable).toBe(true);

    // Commit devhq.yaml so worktrees inherit it.
    spawnSync("git", ["add", "devhq.yaml"], { cwd: repo });
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "add devhq.yaml"], { cwd: repo });
    spawnSync("git", ["push", "-q", "origin", "main"], { cwd: repo });

    // 2. Project is already registered — ticket creation works immediately without a separate `projects add`.
    const projects = e2e.run(["projects", "list"]);
    expect(projects.status).toBe(0);
    expect(stripAnsi(projects.stdout)).toContain("demo-app");

    const ticket = e2e.run(["ticket", "new", "Verify isolated workspace ports"], { cwd: repo });
    expect(ticket.status).toBe(0);

    // 3. Create two parallel workspaces — both get distinct allocated ports & Caddy routes.
    const wsA = e2e.run(["workspace", "create", "feat-a", "--no-template"], { cwd: repo });
    expect(wsA.status).toBe(0);
    const wsB = e2e.run(["workspace", "create", "feat-b", "--no-template"], { cwd: repo });
    expect(wsB.status).toBe(0);

    const dirA = join(e2e.home, "workspaces", "demo-app", "feat-a");
    const dirB = join(e2e.home, "workspaces", "demo-app", "feat-b");
    const urlsA = stripAnsi(e2e.run(["svc", "urls"], { cwd: dirA }).stdout);
    const urlsB = stripAnsi(e2e.run(["svc", "urls"], { cwd: dirB }).stdout);
    const portA = Number(urlsA.match(/127\.0\.0\.1:(\d+)/)?.[1]);
    const portB = Number(urlsB.match(/127\.0\.0\.1:(\d+)/)?.[1]);
    expect(portA).toBeGreaterThan(0);
    expect(portB).toBeGreaterThan(0);
    expect(portA).not.toBe(portB);
    expect(urlsA).toContain("feat-a");
    expect(urlsB).toContain("feat-b");

    // 4. Start the service in feat-a and verify it actually responds on its allocated port.
    try {
      const started = e2e.run(["svc", "start"], { cwd: dirA });
      expect(started.status).toBe(0);
      let payload: { ok?: boolean; port?: number } | null = null;
      for (let i = 0; i < 40 && !payload; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${portA}/`);
          if (r.ok) payload = (await r.json()) as { ok?: boolean; port?: number };
        } catch {
          await Bun.sleep(100);
        }
      }
      expect(payload).toEqual({ ok: true, port: portA });
    } finally {
      e2e.run(["svc", "stop"], { cwd: dirA });
      e2e.run(["workspace", "cleanup", "feat-a", "--project", "demo-app", "-y"]);
      e2e.run(["workspace", "cleanup", "feat-b", "--project", "demo-app", "-y"]);
    }
  });
});

describe("uninstall.sh and seed-deck.ts safety guards", () => {
  test("uninstall.sh preserves dotfile symlinks and leaves shell integration intact when another checkout owns ~/.local/bin/devhq", () => {
    const scratchHome = tmpDir();
    const dotfilesDir = tmpDir();
    const realZshrc = join(dotfilesDir, "zshrc");
    const zshrcLink = join(scratchHome, ".zshrc");
    const rcContent = [
      "# my dotfiles",
      "export EDITOR=vim",
      "# >>> devhq managed >>>",
      'export PATH="$HOME/.local/bin:$PATH"',
      "# <<< devhq managed <<<",
      "",
    ].join("\n");
    writeFileSync(realZshrc, rcContent);
    symlinkSync(realZshrc, zshrcLink);

    // Case 1: binary points to THIS repo -> removes binary, strips block, AND keeps ~/.zshrc as a symlink!
    mkdirSync(join(scratchHome, ".local", "bin"), { recursive: true });
    const binDest = join(scratchHome, ".local", "bin", "devhq");
    symlinkSync(join(REPO_ROOT, "bin", "devhq"), binDest);

    const res1 = spawnSync("bash", [join(REPO_ROOT, "uninstall.sh"), "--yes"], {
      env: { ...process.env, HOME: scratchHome },
      encoding: "utf8",
    });
    expect(res1.status).toBe(0);
    expect(existsSync(binDest)).toBe(false);
    expect(lstatSync(zshrcLink).isSymbolicLink()).toBe(true);
    const updatedTarget = readFileSync(realZshrc, "utf8");
    expect(updatedTarget).toContain("export EDITOR=vim");
    expect(updatedTarget).not.toContain("# >>> devhq managed >>>");

    // Case 2: binary points to ANOTHER checkout -> leaves both binary AND shell integration block intact!
    writeFileSync(realZshrc, rcContent);
    const otherBin = join(dotfilesDir, "other-devhq");
    writeFileSync(otherBin, "#!/bin/sh\n");
    symlinkSync(otherBin, binDest);

    const res2 = spawnSync("bash", [join(REPO_ROOT, "uninstall.sh"), "--yes"], {
      env: { ...process.env, HOME: scratchHome },
      encoding: "utf8",
    });
    expect(res2.status).toBe(0);
    expect(existsSync(binDest)).toBe(true);
    expect(lstatSync(zshrcLink).isSymbolicLink()).toBe(true);
    expect(readFileSync(realZshrc, "utf8")).toContain("# >>> devhq managed >>>");
  });

  test("scripts/seed-deck.ts refuses symlinked scratch HOME or symlinked .devhq without deleting targets", () => {
    const targetDir = tmpDir();
    writeFileSync(join(targetDir, "precious.txt"), "do not delete\n");

    // 1. Symlinked scratch HOME itself is refused.
    const parent = tmpDir();
    const linkHome = join(parent, "home-link");
    symlinkSync(targetDir, linkHome);
    const r1 = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "seed-deck.ts"), "first"], {
      env: { ...process.env, HOME: linkHome, DEVHQ_HOME: linkHome, DEVHQ_STANDIN_DIR: join(parent, "standins") },
      encoding: "utf8",
    });
    expect(r1.status).not.toBe(0);
    expect(readFileSync(join(targetDir, "precious.txt"), "utf8")).toBe("do not delete\n");

    // 2. Real scratch HOME with a symlinked `.devhq` pointing outside is refused.
    const realScratch = tmpDir();
    const externalDevhq = tmpDir();
    writeFileSync(join(externalDevhq, "devhq.db"), "sentinel\n");
    symlinkSync(externalDevhq, join(realScratch, ".devhq"));
    const r2 = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "seed-deck.ts"), "first"], {
      env: { ...process.env, HOME: realScratch, DEVHQ_HOME: realScratch, DEVHQ_STANDIN_DIR: join(realScratch, "standins") },
      encoding: "utf8",
    });
    expect(r2.status).not.toBe(0);
    expect(readFileSync(join(externalDevhq, "devhq.db"), "utf8")).toBe("sentinel\n");
  });
});
