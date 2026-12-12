/**
 * What the `svc` commands share on the command line: the workspace's label,
 * `--timeout` read as a duration, and a service's failure with its log's
 * last lines.
 */
import { loadConfig } from "../core/config";
import { primaryCheckout } from "../core/layout";
import type { StartResult, WaitResult } from "../core/services";
import { readMeta } from "../core/workspace";
import { locateWorkspace } from "../core/workspaces";
import { formatSeconds, parseDuration } from "../core/when";
import { bold, dim, DevhqError } from "../ui";

/** "planner [feat-x]": the project, and the workspace's branch when it is one. */
export function workspaceLabel(wsDir: string): string {
  const { config } = loadConfig(primaryCheckout(locateWorkspace(wsDir)));
  const meta = readMeta(wsDir);
  return meta ? `${bold(config.project.name)} ${dim(`[${meta.branch}]`)}` : bold(config.project.name);
}

/** `--timeout` as milliseconds: a duration (90s, 2m) or seconds. */
export function timeoutMs(value: string | undefined, fallback: number, usage: string): number {
  if (value === undefined) return fallback;
  const ms = parseDuration(value);
  if (ms === null || ms <= 0) throw new DevhqError(`--timeout must be a duration such as 90s or 2m, not "${value}".\n\n${usage}`, "USAGE");
  return ms;
}

/** A service that didn't come up, and the last lines of its log, for a person to read. */
export function failureLines(f: { name: string; reason: string; logTail?: string[] }): string[] {
  const lines = [`${bold(f.name)}: ${f.reason}`];
  if (f.logTail && f.logTail.length > 0) {
    lines.push(dim(`  last lines of ${f.name}'s log:`), ...f.logTail.map((l) => dim(`    ${l}`)));
  }
  return lines;
}

/** A wait that didn't end healthy, as failureLines takes it. */
export const waitFailure = (w: WaitResult) => ({
  name: w.name,
  reason: `${w.state} after ${formatSeconds(w.waitedMs)}${w.detail ? `: ${w.detail}` : ""}`,
  logTail: w.logTail,
});

/** What failed in a start: services that didn't start, and those that didn't become healthy. */
export function startFailures(result: StartResult): { name: string; reason: string; logTail?: string[] }[] {
  return [...result.failed, ...result.waited.filter((w) => !w.ok).map(waitFailure)];
}
