/**
 * `devhq skills link` (ruling 9, decision #19): link each skill devhq ships
 * in its repo's `skills/` folder into `~/.agents/skills/<name>`, the shared
 * folder every harness's skills come from. Only when he runs it: devhq
 * never writes there on its own, and doctor only says what is missing.
 *
 * It replaces nothing. A name already taken by anything but devhq's own
 * link (a folder, a file, a link to somewhere else) is left as it is and
 * named, for him to move aside. It writes only into a real folder:
 * `~/.agents` or `~/.agents/skills` being a link (devhq would write
 * wherever it leads) or a file is refused, named. `~` is the login home,
 * as the harnesses read it, not DEVHQ_HOME.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, symlinkSync } from "fs";
import { DevhqError } from "../ui";
import { join, resolve } from "path";

/** The skills devhq ships, one folder each, holding its SKILL.md. */
export const SKILLS_DIR = resolve(import.meta.dir, "..", "..", "skills");

/** The folder the harnesses' skills come from. */
export const agentsSkillsDir = (home: string): string => join(home, ".agents", "skills");

/** The skills in `dir`: each folder holding a SKILL.md, by name. */
export function shippedSkills(dir = SKILLS_DIR): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, "SKILL.md")))
    .map((e) => e.name)
    .sort();
}

interface SkillAt {
  name: string;
  /** Its name in ~/.agents/skills. */
  path: string;
  /** Its folder in the repo, which devhq's link points at. */
  source: string;
}

/** `what`: what holds the name instead of devhq's link, in words. */
export type SkillLink = (SkillAt & { state: "linked" }) | (SkillAt & { state: "missing" }) | (SkillAt & { state: "foreign"; what: string });

const sameFolder = (a: string, b: string): boolean => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
};

/**
 * What is in the way of `~/.agents/skills` being a folder devhq can link
 * into, in words, or null when nothing is: `~/.agents` and its `skills`
 * must each be a real folder, or not there yet. Reads only.
 */
export function skillsFolderInTheWay(home: string): string | null {
  for (const path of [join(home, ".agents"), agentsSkillsDir(home)]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink()) return `${path} is a link to ${readlinkSync(path)}${existsSync(path) ? "" : ", which isn't there"}`;
    if (!stat.isDirectory()) return `${path} is a file`;
  }
  return null;
}

/** The refusal of a `~/.agents/skills` that isn't a folder of its own. */
function folderRefusal(inTheWay: string): DevhqError {
  return new DevhqError(`${inTheWay}: devhq links its skills only into a real folder there.`, "SKILLS_FOLDER_IN_THE_WAY", {
    why: "Through a link devhq would write wherever it leads, which isn't the folder the harnesses' skills come from as you laid it out.",
    hint: "Make it a folder of its own, or link the skills yourself.",
  });
}

/** What is at `~/.agents/skills/<name>` for each skill devhq ships. Reads only; refuses a skills folder that is a link or a file. */
export function skillLinks(home: string, dir = SKILLS_DIR): SkillLink[] {
  const inTheWay = skillsFolderInTheWay(home);
  if (inTheWay !== null) throw folderRefusal(inTheWay);
  const into = agentsSkillsDir(home);
  return shippedSkills(dir).map((name): SkillLink => {
    const path = join(into, name);
    const source = join(dir, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return { name, path, source, state: "missing" };
    if (stat.isSymbolicLink()) {
      if (sameFolder(path, source)) return { name, path, source, state: "linked" };
      const target = readlinkSync(path);
      return { name, path, source, state: "foreign", what: `a link to ${target}${existsSync(path) ? "" : ", which isn't there"}` };
    }
    return { name, path, source, state: "foreign", what: stat.isDirectory() ? "a folder of its own" : "a file" };
  });
}

export interface SkillsLinked {
  /** The folder the links are in. */
  dir: string;
  /** Every skill devhq ships, as it is now: the ones just linked read "linked". */
  links: SkillLink[];
  /** The names linked by this run. */
  made: string[];
}

/**
 * Link every skill that is missing, making `~/.agents/skills` when it isn't
 * there; leave the linked and the foreign ones as they are. A name taken
 * between the look and the link (another run) is read again, never
 * replaced.
 */
export function linkSkills(home: string, dir = SKILLS_DIR): SkillsLinked {
  const into = agentsSkillsDir(home);
  const made: string[] = [];
  const missing = skillLinks(home, dir).filter((l) => l.state === "missing");
  if (missing.length > 0) mkdirSync(into, { recursive: true });
  // Again once it is made: a link put there meanwhile is never written through.
  const inTheWay = skillsFolderInTheWay(home);
  if (inTheWay !== null) throw folderRefusal(inTheWay);
  for (const l of missing) {
    try {
      symlinkSync(l.source, l.path, "dir");
      made.push(l.name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  return { dir: into, links: skillLinks(home, dir), made };
}
