import { resolveWorkspaceDir, WORKSPACE_FLAGS } from "../core/resolve";
import { parseArgs } from "../core/args";
import { withJsonErrors } from "../core/cli-json";
import { whyService, type Why, type WhyFact } from "../core/service-why";
import { dim, icons, log, yellow, DevhqError } from "../ui";

const USAGE = `Usage: devhq service why <service> [-w <branch> [--project <name>]] [--json]

  Why a service isn't running or healthy: the most likely cause first,
  and the fix, then each fact devhq checked: its process and how it last
  ended, its health check, who holds its port (ss), whether every {{$VAR}}
  it uses is set, its dependencies, its install and setup, and its log's
  last lines. It changes nothing, and exits 0 whatever it finds.

  --json  one line: {"ok", "name", "state", "answer", "cause", "fix", "facts", "logTail"}`;

export async function run(args: string[]) {
  const { flags, positionals } = parseArgs(args, { ...WORKSPACE_FLAGS, json: "boolean" }, USAGE, 1);
  const json = flags.json === true;
  await withJsonErrors(json, async () => {
    const name = positionals[0];
    if (!name) throw new DevhqError(`Name the service to explain.\n\n${USAGE}`, "USAGE");
    const why = await whyService(resolveWorkspaceDir(flags), name);
    if (json) console.log(JSON.stringify(why));
    else log(whyLines(why).join("\n"));
  });
}

const MARK = (ok: boolean | null) => (ok === true ? icons.check : ok === false ? icons.cross : dim("·"));

/** The answer, its fix, each fact, and the log's last lines. */
export function whyLines(why: Why): string[] {
  const lines = [`${why.ok ? icons.check : icons.cross} ${why.answer}`];
  if (why.fix) lines.push(`  ${icons.arrow} ${why.fix}`);
  lines.push("");
  const width = Math.max(...why.facts.map((f: WhyFact) => f.name.length));
  for (const f of why.facts) lines.push(`  ${MARK(f.ok)} ${f.name.padEnd(width)}  ${f.ok === false ? yellow(f.text) : f.text}`);
  if (why.logTail.length > 0) {
    lines.push("", dim(`  Last lines of ${why.name}'s log:`), ...why.logTail.map((l) => dim(`    ${l}`)));
  }
  return lines;
}
