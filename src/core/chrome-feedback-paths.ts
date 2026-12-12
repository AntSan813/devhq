/**
 * Where Chrome Canvas keeps its captures and briefs: a leaf with no imports
 * beyond paths.ts, so the thread store can name their directories without
 * loading the brief writers (chrome-feedback.ts) and all they import.
 */
import { join, relative, sep } from "path";
import { devhqDir } from "./paths";

export function feedbackRootDir(): string {
  return join(devhqDir(), "tmp", "chrome-feedback");
}

export function snapshotsRootDir(): string {
  return join(devhqDir(), "tmp", "chrome-snapshots");
}

/** A saved capture's path relative to `feedbackRootDir()`, as stored on thread messages. */
export function feedbackRelPath(absPath: string): string {
  return relative(feedbackRootDir(), absPath).split(sep).join("/");
}
