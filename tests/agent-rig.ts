/**
 * A real devhq home for agents started through the command line: the
 * project in a temp git repo with an origin, the stand-ins (hc records what
 * it is asked to run and runs nothing), and the claude `available()` finds
 * on a login PATH this rig's login shell gives. start-cli, fleet-cli and
 * ticket-images run devhq processes against it.
 */
import { expect } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { resetDbPath, setDbPath } from "../src/core/db";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { makeRepoFixture, setupE2E, stripAnsi, type E2E } from "./e2e-helpers";
import { makeStandins, STANDIN_BIN, type Standins } from "./standins";

const YAML = `project:
  name: app
  workspaces_dir: ./workspaces
  base_branch: main
services:
  web:
    path: .
    start: bun start
    port: 3000
    addressable: true
`;

export interface Rig {
  e: E2E;
  standins: Standins;
  env: Record<string, string>;
  run(args: string[]): ReturnType<E2E["run"]>;
  ticket(title: string, status?: string): string;
}

/**
 * A home with the project registered, the memory gate off (this machine's
 * free memory is no test's business), and a login shell whose PATH holds
 * the claude stand-in and no other harness, with Claude's login file, so
 * claude is found logged in and pi isn't found at all. `config` is more of
 * its config.yaml.
 */
export function agentRig(o: { config?: string } = {}): Rig {
  const e = setupE2E();
  const standins = makeStandins({ hc: {} });
  const repo = makeRepoFixture(e.home, "app", { yaml: YAML, withOrigin: true });
  writeFileSync(join(repo, ".gitignore"), ".env\n");
  const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-C", repo, ...args]);
  git("add", ".gitignore");
  git("commit", "-q", "-m", "ignore .env");
  git("push", "-q", "origin", "main");
  mkdirSync(join(e.home, ".devhq"), { recursive: true });
  writeFileSync(join(e.home, ".devhq", "config.yaml"), `min_free_memory_mb: 0\n${o.config ?? ""}`);
  mkdirSync(join(e.home, ".claude"), { recursive: true });
  writeFileSync(join(e.home, ".claude", ".credentials.json"), "{}");
  const loginBin = join(e.home, "login-bin");
  mkdirSync(loginBin);
  symlinkSync(join(STANDIN_BIN, "claude"), join(loginBin, "claude"));
  const shell = join(e.home, "login-shell");
  writeFileSync(shell, `#!/bin/sh\nPATH=${loginBin}:/usr/bin:/bin; export PATH\n[ "$1" = -lc ] && shift\nexec /bin/sh -c "$1"\n`);
  chmodSync(shell, 0o755);
  const env = { ...standins.env, SHELL: shell };
  const run = (args: string[]) => e.run(args, { cwd: e.home, env });
  expect(run(["projects", "add", repo]).status).toBe(0);
  return {
    e,
    standins,
    env,
    run,
    ticket(title, status) {
      const made = run(["ticket", "new", title, "--project", "app"]);
      expect(made.status).toBe(0);
      const slug = /\b(devhq-\d+)\b/.exec(stripAnsi(made.stdout + made.stderr))![1];
      if (status) expect(run(["ticket", "status", slug, status]).status).toBe(0);
      return slug;
    },
  };
}

/** Read the rig's own ledger and config in this process. */
export function inLedger<T>(e: E2E, fn: () => T): T {
  setDbPath(join(e.home, ".devhq", "devhq.db"));
  setUserConfigPath(join(e.home, ".devhq", "config.yaml"));
  try {
    return fn();
  } finally {
    resetDbPath();
    resetUserConfigPath();
  }
}

/** The one JSON line a --json command printed. */
export function jsonLine(r: { stdout: string }): Record<string, any> {
  const lines = r.stdout.split("\n").filter((l) => l !== "");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]);
}

/** The stand-in hc's terminals still running. */
export const live = (s: Standins) => s.hc().terminals.filter((t) => t.state === "live");
