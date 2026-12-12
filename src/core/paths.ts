import { lstatSync } from "fs";
import { homedir } from "os";
import path, { isAbsolute, join } from "path";

/**
 * The home folder devhq works under: `$DEVHQ_HOME` when set, else the user's.
 *
 * DEVHQ_HOME is how a command devhq hands to a session (an agent's hooks,
 * its MCP server) reaches the ledger that launched it. A session gets its
 * terminal's environment (the tmux server's, or Herdr's core's), not
 * devhq's, so under a scratch HOME the session's HOME is still the real
 * one, and a hook would otherwise open and write the real ~/.devhq. devhq
 * writes DEVHQ_HOME=<this home> into every such command
 * (agents/harness/shared.ts homePin), and it wins over HOME here.
 *
 * Otherwise `os.homedir()` rather than `process.env.HOME`: where HOME is
 * unset (native Windows, some service managers) it falls back to the
 * account's real home, where `HOME || "~"` used to send devhq's data into a
 * literal `./~/` folder. Under bun it reads HOME once, when the process
 * starts, so a temp HOME has to be set on the command or child process (as
 * the tests and `dev` do), not by assigning `process.env.HOME` at runtime.
 */
export function homeDir(): string {
  const pinned = process.env.DEVHQ_HOME;
  if (!pinned) return homedir();
  // A relative value would put devhq's data wherever the command happens to
  // run; refuse it rather than guess, or fall back to the real home.
  if (!isAbsolute(pinned)) {
    throw new Error(`DEVHQ_HOME must be an absolute path, not "${pinned}".`);
  }
  return pinned;
}

/** devhq's own data folder, `~/.devhq`. */
export function devhqDir(): string {
  return join(homeDir(), ".devhq");
}

/** Expand a leading `~` (alone, or before a path separator) to the home folder. */
export function expandHome(path: string): string {
  return /^~(?=$|[\\/])/.test(path) ? homeDir() + path.slice(1) : path;
}

/**
 * `from` and every folder above it, nearest first, ending at the filesystem
 * root. The root is wherever `dirname` stops changing the path, so a Windows
 * drive root (`C:\`) ends the walk as `/` does. `paths` is the platform's
 * path module; tests pass `path.win32` to walk Windows paths on Linux.
 */
export function ancestors(
  from: string,
  paths: Pick<typeof path, "resolve" | "dirname"> = path,
): string[] {
  const dirs: string[] = [];
  let dir = paths.resolve(from);
  for (;;) {
    dirs.push(dir);
    const parent = paths.dirname(dir);
    if (parent === dir) return dirs;
    dir = parent;
  }
}

/** Whether anything is at `path`, a dangling symlink included (existsSync follows it, so says no). */
export function isThere(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
