/**
 * Which entries at a folder workspace's root are devhq's, so `convert
 * --back` may clear them and cleanup needn't name them, and which are his.
 *
 * An entry is devhq's only while it is exactly what devhq put there:
 *   - NOTES.md, a regular file still holding NOTES_TEMPLATE;
 *   - shots/, a real folder, still empty;
 *   - a file or symlink written by writeRootFile (the agent primer,
 *     AGENTS.md, and its pointer CLAUDE.md), whose content or link target
 *     is still the one recorded when it was written.
 * Anything else, a folder by one of those names included, is his. A name
 * alone never makes an entry devhq's: he may write his own AGENTS.md.
 *
 * The record lives in the workspace's state folder (`.devhq/root-files.json`),
 * so it moves with the state when convert moves it.
 */
import { createHash } from "crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { NOTES_FILE, NOTES_TEMPLATE, SHOTS_DIR, stateDir } from "./layout";
import { isThere } from "./paths";
import { DevhqError } from "../ui";

/** What devhq wrote at a root name: a file's content, or a symlink's target. */
export type RootFileContent = string | { link: string };

type Recorded = { sha256: string } | { link: string };

const recordPath = (root: string): string => join(stateDir(root), "root-files.json");

function readRecord(root: string): Record<string, Recorded> {
  try {
    return JSON.parse(readFileSync(recordPath(root), "utf8")) as Record<string, Recorded>;
  } catch {
    return {};
  }
}

/**
 * Keep the record, its names in order so the same entries always read the
 * same; with none left, no record: the state folder is as it was before
 * devhq wrote any.
 */
function writeRecord(root: string, record: Record<string, Recorded>): void {
  const names = Object.keys(record).sort();
  if (names.length === 0) rmSync(recordPath(root), { force: true });
  else writeFileSync(recordPath(root), JSON.stringify(Object.fromEntries(names.map((n) => [n, record[n]])), null, 2) + "\n");
}

const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

/** Whether the entry `name` at `root` is devhq's, as the top of this file says. */
export function isDevhqsRootEntry(root: string, name: string): boolean {
  const path = join(root, name);
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return false;
  }
  if (name === NOTES_FILE && st.isFile() && readFileSync(path, "utf8") === NOTES_TEMPLATE) return true;
  if (name === SHOTS_DIR && st.isDirectory() && readdirSync(path).length === 0) return true;
  const recorded = readRecord(root)[name];
  if (!recorded) return false;
  if ("link" in recorded) return st.isSymbolicLink() && readlinkSync(path) === recorded.link;
  return st.isFile() && sha256(readFileSync(path)) === recorded.sha256;
}

/**
 * Write `content` at `<root>/<name>` (a symlink, for `{ link }`) and record
 * it as devhq's. One devhq wrote before is replaced; one that isn't devhq's
 * (his, or devhq's changed since) is refused, never written over. The root's
 * state folder must exist.
 */
export function writeRootFile(root: string, name: string, content: RootFileContent): void {
  const path = join(root, name);
  if (isThere(path)) {
    if (!isDevhqsRootEntry(root, name)) {
      throw new DevhqError(`${path} isn't the one devhq wrote, so devhq won't write over it.`, "ROOT_FILE_NOT_DEVHQS", {
        hint: "Move it aside if devhq should write its own there.",
      });
    }
    unlinkSync(path);
  }
  if (typeof content === "string") writeFileSync(path, content, { flag: "wx" });
  else symlinkSync(content.link, path);
  writeRecord(root, { ...readRecord(root), [name]: typeof content === "string" ? { sha256: sha256(content) } : { link: content.link } });
}

/**
 * What writeRootFile wrote at `<root>/<name>`, while it is still that; null
 * otherwise (nothing there, his, or one devhq knows by its content alone:
 * NOTES.md, shots/).
 */
export function readRootFile(root: string, name: string): RootFileContent | null {
  if (!(name in readRecord(root)) || !isDevhqsRootEntry(root, name)) return null;
  const path = join(root, name);
  return lstatSync(path).isSymbolicLink() ? { link: readlinkSync(path) } : readFileSync(path, "utf8");
}

/**
 * Remove the entry devhq wrote at `<root>/<name>`, and its record. One that
 * isn't devhq's (his, or devhq's changed since) is refused and left.
 */
export function removeRootFile(root: string, name: string): void {
  const path = join(root, name);
  if (isThere(path)) {
    if (!isDevhqsRootEntry(root, name)) {
      throw new DevhqError(`${path} isn't the one devhq wrote, so devhq won't remove it.`, "ROOT_FILE_NOT_DEVHQS");
    }
    unlinkSync(path);
  }
  const { [name]: _gone, ...rest } = readRecord(root);
  writeRecord(root, rest);
}

