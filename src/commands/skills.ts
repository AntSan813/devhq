import { existsSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { parseArgs } from "../core/args";
import { linkSkills, skillLinks, type SkillLink } from "../core/skills-link";
import { DevhqError, dim, icons, info, log, success, whatsNext } from "../ui";

const USAGE = `Usage: devhq skills link [--check]

  link            link each skill devhq ships (its repo's skills/ folder) into
                  ~/.agents/skills/<name>, where every harness's skills come
                  from. A name already taken by anything but devhq's own link
                  is left as it is, and named. devhq writes there only when
                  you run this
  link --check    say what is linked, missing or in the way, and change nothing;
                  exits non-zero unless every one is linked`;

type Foreign = Extract<SkillLink, { state: "foreign" }>;
const isForeign = (l: SkillLink): l is Foreign => l.state === "foreign";

export async function run(args: string[]): Promise<void> {
  const sub = args[0];
  if (sub !== "link") throw new DevhqError(sub ? `Unknown subcommand: ${sub}\n\n${USAGE}` : USAGE, "USAGE");
  const { flags } = parseArgs(args.slice(1), { check: "boolean" }, USAGE, 0);
  // The login home, where the harnesses look, not DEVHQ_HOME (devhq's own data).
  const home = homedir();
  if (flags.check) return check(skillLinks(home));
  const { dir, links, made } = linkSkills(home);
  for (const l of links) log(lineOf(l, made.includes(l.name)));
  log();
  const foreign = links.filter(isForeign);
  if (made.length > 0) success(`Linked ${made.join(", ")} into ${dir}.`);
  else if (foreign.length === 0) info(`Every skill devhq ships is linked in ${dir} already.`);
  // His setup's one command line; its `sync` links ~/.agents/skills into each harness's own folder.
  const agents = join(home, ".agents", "bin", "my-agents");
  if (made.length > 0 && existsSync(agents)) whatsNext("So each harness's own skills folder links them too, run your sync:", [[`${agents} sync`, "links ~/.agents/skills into each harness"]]);
  if (foreign.length > 0) throw inTheWay(foreign, []);
}

function check(links: SkillLink[]): void {
  for (const l of links) log(lineOf(l, false));
  log();
  const missing = links.filter((l) => l.state === "missing");
  const foreign = links.filter(isForeign);
  if (foreign.length > 0) throw inTheWay(foreign, missing);
  if (missing.length > 0) {
    throw new DevhqError(`Not linked: ${missing.map((l) => l.name).join(", ")}.`, "SKILLS_MISSING", { hint: "Link them: devhq skills link" });
  }
  success("Every skill devhq ships is linked.");
}

/** The refusal naming each name taken by something that isn't devhq's link. */
function inTheWay(foreign: Foreign[], missing: SkillLink[]): DevhqError {
  return new DevhqError(`Not linked, since something else has the name: ${foreign.map((l) => `${l.path} is ${l.what}`).join("; ")}.`, "SKILLS_IN_THE_WAY", {
    why: "devhq replaces nothing in ~/.agents/skills that isn't its own link, so it left each as it is.",
    hint: `Move ${foreign.length === 1 ? "it" : "them"} aside, then run devhq skills link${missing.length > 0 ? `, which links ${missing.map((l) => l.name).join(", ")} too` : ""}.`,
  });
}

function lineOf(l: SkillLink, made: boolean): string {
  const name = l.name.padEnd(12);
  if (l.state === "linked") return `  ${icons.check} ${name} ${dim(`${l.path} → ${l.source}`)}${made ? "  (linked now)" : ""}`;
  if (l.state === "missing") return `  ${icons.cross} ${name} not linked`;
  return `  ${icons.cross} ${name} in the way: ${l.what}`;
}
