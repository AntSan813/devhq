/**
 * A command the watcher runs (git, gh) that can't hold it up: it has a time
 * limit, and it is stopped when the limit passes or `signal` stops it (the
 * watcher stopping). Stopped means its whole process group killed, so a
 * hook it started (a stalled core.fsmonitor, a credential helper waiting on
 * a prompt) goes too and can't keep its output open after it; output that
 * something outside the group still holds open is given up a moment later.
 * A stopped command never reads as one that succeeded, whatever it exited
 * with.
 */

export interface BoundedResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Why it was stopped before it ended by itself; null when it did. */
  stopped: "timeout" | "aborted" | null;
}

export interface BoundedOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs: number;
  signal?: AbortSignal;
}

/** The exit code a command stopped by its time limit is given, as timeout(1) gives one. */
export const TIMED_OUT = 124;

/** The exit code a command `signal` stopped is given, as a shell gives one stopped by Ctrl-C: never 0, even when it had exited 0 with its output still held open. */
const STOPPED = 130;

/** How long output still held open is waited for once the command was stopped. */
const GRACE_MS = 1_000;

export async function runBounded(argv: readonly string[], o: BoundedOptions): Promise<BoundedResult> {
  if (o.signal?.aborted) return { exitCode: STOPPED, stdout: "", stderr: `${argv[0]} wasn't run: devhq is stopping`, stopped: "aborted" };
  let proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  try {
    // Its own process group, so one kill reaches everything it started.
    proc = Bun.spawn([...argv], { cwd: o.cwd, env: o.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  } catch (err) {
    // Not there to run, as a shell would say.
    return { exitCode: 127, stdout: "", stderr: err instanceof Error ? err.message : String(err), stopped: null };
  }
  let stopped: BoundedResult["stopped"] = null;
  let given: () => void = () => {};
  const givenUp = new Promise<void>((resolve) => (given = resolve));
  const stop = (why: "timeout" | "aborted") => {
    if (stopped !== null) return;
    stopped = why;
    try {
      // The group, even once its leader has ended: a hook left in it may still hold the output open.
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // No one left in it.
    }
    setTimeout(given, GRACE_MS);
  };
  const timer = setTimeout(() => stop("timeout"), o.timeoutMs);
  const onAbort = () => stop("aborted");
  o.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const read = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const [stdout, stderr, exitCode] = await Promise.race([read, givenUp.then(async () => ["", "", await proc.exited] as const)]);
    if (stopped === "timeout") return { exitCode: TIMED_OUT, stdout, stderr: `${argv[0]} didn't answer within ${Math.max(1, Math.round(o.timeoutMs / 1000))} s, so it was stopped`, stopped };
    if (stopped === "aborted") return { exitCode: STOPPED, stdout, stderr: `${argv[0]} was stopped: devhq is stopping`, stopped };
    return { exitCode, stdout, stderr, stopped };
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
  }
}
