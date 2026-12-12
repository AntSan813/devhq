import { mkdirSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { spawnSync, type SpawnSyncReturns } from "child_process";
import { tmpDir } from "./helpers";

/**
 * E2E helpers — subprocess-spawn the actual devhq CLI against a temp HOME and
 * temp git repos so flows are exercised end-to-end (config parse → registry
 * write → process spawn). Trade-off vs in-process unit tests: real process
 * boundary catches more bugs, slower (~1s per command), needs HOME isolation.
 *
 * Use `setupE2E()` at the start of each test to get a fresh HOME and a
 * `runDevhq(args)` bound to it.
 */

const ENTRY = resolve(import.meta.dir, "..", "src", "index.ts");

export interface E2E {
  /** Fresh tmp HOME for this test. ~/.devhq/ is rooted here. */
  home: string;
  /**
   * Run a devhq command. Returns the SpawnSyncReturns; throws if `bun` itself
   * crashed. `env` adds to the environment, e.g. a stand-ins set's PATH.
   */
  run: (
    args: string[],
    opts?: { cwd?: string; input?: string; env?: Record<string, string> },
  ) => SpawnSyncReturns<string>;
}

const PORT_RANGE_PRELOAD = resolve(import.meta.dir, "port-range-preload.ts");
const LAN_PRELOAD = resolve(import.meta.dir, "lan-preload.ts");

/**
 * `ports`: the range its devhq allocates workspaces' ports from
 * (helpers.ts freePortRange), for a test that starts real services.
 * `lan`: the LAN address its devhq stands on (phone previews).
 */
export function setupE2E(o: { ports?: { from: number; to: number }; lan?: string } = {}): E2E {
  const home = tmpDir();
  const preload = [...(o.ports ? ["--preload", PORT_RANGE_PRELOAD] : []), ...(o.lan ? ["--preload", LAN_PRELOAD] : [])];
  const range = o.ports ? { DEVHQ_TEST_PORT_RANGE: `${o.ports.from}-${o.ports.to}` } : {};
  const lan = o.lan ? { DEVHQ_TEST_LAN: o.lan } : {};
  return {
    home,
    run: (args, opts = {}) =>
      spawnSync("bun", ["run", ...preload, ENTRY, ...args], {
        cwd: opts.cwd,
        env: { ...process.env, ...opts.env, ...range, ...lan, HOME: home, DEVHQ_HOME: home },
        encoding: "utf8",
        input: opts.input,
      }),
  };
}

/**
 * Build a fixture git repo with an optional devhq.yaml, fully committed so
 * file:// clones see all the content.
 *
 * `withOrigin: true` adds a bare remote at <dir>.git and pushes main to it,
 * which lets `devhq create` succeed (it fetches origin on workspace creation).
 */
export function makeRepoFixture(
  parent: string,
  name: string,
  opts: { yaml?: string; withOrigin?: boolean } = {},
): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: dir });
  if (opts.yaml !== undefined) {
    writeFileSync(join(dir, "devhq.yaml"), opts.yaml);
    spawnSync("git", ["add", "devhq.yaml"], { cwd: dir });
    spawnSync(
      "git",
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "add devhq.yaml"],
      { cwd: dir },
    );
  }
  if (opts.withOrigin) {
    const remote = join(parent, `${name}-remote.git`);
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    spawnSync("git", ["remote", "add", "origin", remote], { cwd: dir });
    spawnSync("git", ["push", "-q", "-u", "origin", "main"], { cwd: dir });
  }
  return dir;
}

export function makeBareRemote(parent: string): string {
  const dir = join(parent, "remote.git");
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", dir]);
  return dir;
}

/** Strip ANSI color codes. Test assertions on stdout should be color-blind. */
export function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

export const MINIMAL_YAML = `project:
  name: e2e-app
  workspaces_dir: ./worktrees
  base_branch: main
services:
  api:
    path: .
    start: bun start
    port: 3000
`;
