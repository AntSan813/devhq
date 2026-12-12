import { existsSync, readdirSync } from "fs";
import { join } from "path";
import { findProjectRoot } from "../core/config";
import { findTemplate, listTemplates, type TemplateLocation } from "../core/templates";
import { bold, cyan, dim, info, log, table, DevhqError } from "../ui";
import { parseArgs } from "../core/args";

const SUB_USAGE = `Usage: devhq template <list|show> [args]

  list                 List available templates (project + user + bundled)
  show <name>          List the files inside a template`;

export async function run(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub) throw new DevhqError(SUB_USAGE, "USAGE");
  switch (sub) {
    case "list":
    case "ls":
      parseArgs(args.slice(1), {}, "Usage: devhq template list", 0);
      return runList();
    case "show":
      return runShow(args.slice(1));
    default:
      throw new DevhqError(`Unknown subcommand: ${sub}\n${SUB_USAGE}`, "USAGE");
  }
}

function detectProjectRoot(): string | undefined {
  try {
    return findProjectRoot();
  } catch {
    return undefined;
  }
}

async function runList(): Promise<void> {
  const projectRoot = detectProjectRoot();
  const templates = listTemplates(projectRoot);

  if (templates.length === 0) {
    info("No templates found.");
    log(dim("  Add one at ~/.devhq/templates/<name>/ or in <project>/.devhq/templates/<name>/."));
    return;
  }

  log(`${bold("Templates")} ${dim(`— ${templates.length} available`)}`);
  log();
  const rows = templates.map((t) => [
    bold(t.name),
    dim(t.source),
    dim(t.path),
  ]);
  table(rows, ["name", "source", "path"]);
}

async function runShow(args: string[]): Promise<void> {
  const usage = "Usage: devhq template show <name>";
  const name = parseArgs(args, {}, usage, 1).positionals[0];
  if (!name) throw new DevhqError(usage, "USAGE");

  const template = findTemplate(name, detectProjectRoot());
  if (!template) {
    throw new DevhqError(`Template "${name}" not found`, "TEMPLATE_NOT_FOUND");
  }

  log(`${bold(template.name)} ${dim(`— ${template.source}`)}`);
  log(dim(`  ${template.path}`));
  log();

  const files = collectFiles(template.path, "");
  if (files.length === 0) {
    info("(empty template)");
    return;
  }

  for (const f of files) {
    log(`  ${cyan(f)}`);
  }
}

function collectFiles(base: string, rel: string): string[] {
  const out: string[] = [];
  const dir = join(base, rel);
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) {
      out.push(...collectFiles(base, next));
    } else {
      out.push(next);
    }
  }
  return out;
}
