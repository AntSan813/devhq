import { readFileSync } from "fs";
import { DevhqError } from "../ui";

/**
 * The one argument parser every command uses. A command lists the flags it
 * takes; anything else is refused, never ignored, since an agent driving the
 * CLI can't see a flag it misspelled being dropped.
 *
 * A spec maps a flag's name to its kind: "string" takes a value
 * (`--name v` or `--name=v`), "strings" takes one each time it is given
 * (`--attach a --attach b`, read as a list), "boolean" takes none. A
 * one-letter name is a short flag (`w` is `-w`); `{ kind, alias }` adds a
 * one-letter alias (`yes: { kind: "boolean", alias: "y" }` is `--yes` or
 * `-y`). `--` ends the flags: everything after it is positional, so
 * `-- --odd-title` works.
 *
 * Errors are USAGE errors naming the flag, followed by the command's usage:
 * an unknown flag, a flag without its value (the next word being another
 * flag counts; write `--name=-v` for a value that starts with "-"), a value
 * given to a boolean, and a flag other than a "strings" one given twice.
 * node:util's parseArgs takes the last of a repeated flag and words its
 * errors itself, hence this.
 */

export type FlagKind = "string" | "strings" | "boolean";
export type FlagSpec = FlagKind | { kind: FlagKind; alias?: string };
export type FlagSpecs = Record<string, FlagSpec>;

type KindOf<F extends FlagSpec> = F extends FlagKind ? F : F extends { kind: infer K } ? K : never;

export type FlagValues<S extends FlagSpecs> = {
  [K in keyof S]?: KindOf<S[K]> extends "string" ? string : KindOf<S[K]> extends "strings" ? string[] : boolean;
};

export interface ParsedArgs<S extends FlagSpecs> {
  flags: FlagValues<S>;
  positionals: string[];
}

const dashed = (name: string) => (name.length === 1 ? `-${name}` : `--${name}`);

export function parseArgs<S extends FlagSpecs>(
  args: readonly string[],
  spec: S,
  usage: string,
  /** The most positionals the command takes; more is a USAGE error. */
  maxPositionals = Infinity,
): ParsedArgs<S> {
  const refuse = (what: string): never => {
    throw new DevhqError(`${what}\n\n${usage}`, "USAGE");
  };

  // Every spelling a flag answers to → its name in `flags`.
  const byWord = new Map<string, { key: string; kind: FlagKind }>();
  for (const [key, s] of Object.entries(spec)) {
    const kind = typeof s === "string" ? s : s.kind;
    byWord.set(dashed(key), { key, kind });
    if (typeof s !== "string" && s.alias) byWord.set(`-${s.alias}`, { key, kind });
  }

  const flags: Record<string, string | string[] | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    // A lone "-" is a value (stdin), not a flag.
    if (!word.startsWith("-") || word === "-") {
      positionals.push(word);
      continue;
    }
    const eq = word.startsWith("--") ? word.indexOf("=") : -1;
    const name = eq === -1 ? word : word.slice(0, eq);
    const flag = byWord.get(name);
    if (!flag) refuse(`Unknown flag: ${name}`);
    if (flag!.key in flags && flag!.kind !== "strings") refuse(`${name} is given twice.`);
    if (flag!.kind === "boolean") {
      if (eq !== -1) refuse(`${name} takes no value.`);
      flags[flag!.key] = true;
      continue;
    }
    let value: string | undefined;
    if (eq !== -1) {
      value = word.slice(eq + 1);
    } else {
      value = args[i + 1];
      if (value === undefined) refuse(`${name} needs a value.`);
      if (value!.startsWith("-") && value !== "-") {
        refuse(`${name} needs a value, not ${value} (write ${name}=${value} if that is the value).`);
      }
      i++;
    }
    flags[flag!.key] = flag!.kind === "strings" ? [...((flags[flag!.key] as string[] | undefined) ?? []), value!] : value!;
  }
  if (positionals.length > maxPositionals) refuse(`Unexpected argument: ${positionals[maxPositionals]}`);
  return { flags: flags as FlagValues<S>, positionals };
}

/**
 * The text a `--…-file <path>` flag names: the file's contents, or stdin for
 * `-`. Lets an agent pass long text without shell quoting.
 */
export async function readTextFile(path: string, flag: string): Promise<string> {
  if (path === "-") return await new Response(Bun.stdin.stream()).text();
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    throw new DevhqError(`Can't read ${flag} ${path}: ${(err as Error).message}`, "USAGE");
  }
}

/**
 * A description given as `--description <text>` or `--description-file
 * <path|->`, at most one of them; undefined when neither is given.
 */
export async function descriptionFrom(
  flags: { description?: string; "description-file"?: string },
  usage: string,
): Promise<string | undefined> {
  if (flags.description !== undefined && flags["description-file"] !== undefined) {
    throw new DevhqError(`--description and --description-file can't both be given.\n\n${usage}`, "USAGE");
  }
  if (flags["description-file"] !== undefined) {
    return await readTextFile(flags["description-file"], "--description-file");
  }
  return flags.description;
}
