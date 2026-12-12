/**
 * The command line as a projection of the verb table (design §3): argv
 * words name a verb, its arguments are read by the table's own spec, the
 * handler runs, and the result prints as text, or with --json as exactly
 * one JSON line on stdout with the text on stderr.
 */
import { parseArgs, type FlagSpecs } from "../core/args";
import { humanOut, withJsonErrors } from "../core/cli-json";
import { runChecks } from "../core/doctor";
import { gatherFacts as gatherDoctorFacts } from "../core/doctor-facts";
import { defaultBackends } from "../core/facts";
import { readFuel } from "../core/fuel";
import { LAUNCH_ID_VAR } from "../core/agents/harness/shared";
import { openTranscriptCache } from "../core/transcripts/cache";
import { labelOf, readArgs, VERBS, type Verb, type VerbContext } from "../core/verbs";
import { DevhqError } from "../ui";
import { TEXT } from "./text";

/** What every command-line verb runs with: him, here, on this machine's tools. */
export function cliContext(): Omit<VerbContext, "interactive"> {
  return {
    actor: "you",
    actorRef: null,
    cwd: process.cwd(),
    // An agent's own commands carry its session's launch id: how ticket file and note know which run asks.
    launchId: process.env[LAUNCH_ID_VAR] || null,
    backends: defaultBackends(),
    transcripts: openTranscriptCache,
    tidy: { doctor: () => runChecks(gatherDoctorFacts()) },
    fuel: () => readFuel(),
    now: Date.now,
  };
}

/** The verb argv names: the one led by the most of its words. A verb named by no words (home) takes flags only. */
export function matchVerb(argv: readonly string[]): { verb: Verb; rest: string[] } | null {
  let best: Verb | null = null;
  for (const verb of VERBS) {
    const words = verb.cli;
    if (!words) continue;
    const fits = words.length > 0 ? words.every((w, i) => argv[i] === w) : argv.length === 0 || argv[0].startsWith("-");
    if (fits && (best === null || words.length > best.cli!.length)) best = verb;
  }
  return best && { verb: best, rest: argv.slice(best.cli!.length) };
}

/** The verbs grouped under a first word that is not a verb itself: `view` has save, list, rm, … */
export function groupOf(word: string): Verb[] {
  if (VERBS.some((v) => v.cli?.length === 1 && v.cli[0] === word)) return [];
  return VERBS.filter((v) => v.cli && v.cli.length > 1 && v.cli[0] === word);
}

// ── Usage ───────────────────────────────────────────────────────────────────

function argsUsage(verb: Verb): string {
  return verb.args
    .map((a) => (a.positional ? labelOf(a) : a.kind === "boolean" ? `[--${a.name}]` : `[${labelOf(a)}]`))
    .join(" ");
}

export function usageOf(verb: Verb): string {
  const line = ["devhq", ...verb.cli!, argsUsage(verb), "[--json]"].filter(Boolean).join(" ");
  const group = verb.cli!.length > 1 ? `\n\nRun devhq ${verb.cli![0]} --help for every subcommand.` : "";
  return `Usage: ${line}${group}`;
}

/** Words wrapped to `width`, as lines. */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  return line ? [...lines, line] : lines;
}

/** The narrowest a summary beside its subcommand may be; a group whose flags leave less puts each under its subcommand. */
const MIN_SUMMARY_WIDTH = 20;

export function groupUsage(word: string): string {
  const verbs = groupOf(word);
  const heads = verbs.map((v) => [v.cli!.slice(1).join(" "), argsUsage(v)].filter(Boolean).join(" "));
  const width = Math.max(...heads.map((h) => h.length)) + 2;
  const beside = 76 - width >= MIN_SUMMARY_WIDTH;
  const rows = verbs.flatMap((v, i) => {
    if (!beside) return [`  ${heads[i]}`, ...wrap(`${v.summary}.`, 72).map((l) => `      ${l}`)];
    const [first, ...rest] = wrap(`${v.summary}.`, 76 - width);
    return [`  ${heads[i].padEnd(width)}${first}`, ...rest.map((l) => `  ${" ".repeat(width)}${l}`)];
  });
  const note = "Every subcommand takes --json: exactly one JSON line on stdout, human text on stderr.";
  return [`Usage: devhq ${word} <subcommand>`, "", ...rows, "", ...wrap(note, 74).map((l) => `  ${l}`)].join("\n");
}

const helpOf = (verb: Verb): string => `${usageOf(verb).split("\n\n")[0]}\n\n  ${wrap(`${verb.summary}.`, 74).join("\n  ")}`;

// ── Running ─────────────────────────────────────────────────────────────────

/** argv after a verb's words, as its arguments. */
export function argvArgs(verb: Verb, rest: readonly string[]): Record<string, unknown> {
  const usage = usageOf(verb);
  const spec: FlagSpecs = { json: "boolean" };
  for (const a of verb.args) {
    if (a.positional) continue;
    const kind = a.kind === "boolean" ? "boolean" : "string";
    spec[a.name] = a.alias ? { kind, alias: a.alias } : kind;
  }
  const positional = verb.args.filter((a) => a.positional);
  const { flags, positionals } = parseArgs(rest, spec, usage, positional.length);
  const raw: Record<string, unknown> = {};
  positional.forEach((a, i) => {
    if (positionals[i] !== undefined) raw[a.name] = positionals[i];
  });
  for (const a of verb.args) if (!a.positional && flags[a.name] !== undefined) raw[a.name] = flags[a.name];
  return readArgs(verb, raw, (a) => `Missing ${labelOf(a)}.\n\n${usage}`);
}

export async function runVerb(verb: Verb, rest: string[], ctx: Omit<VerbContext, "interactive">): Promise<void> {
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(helpOf(verb));
    return;
  }
  // Known before parsing, so a usage error still keeps --json's one line.
  const json = rest.includes("--json");
  await withJsonErrors(json, async () => {
    const args = argvArgs(verb, rest);
    const result = await verb.handler(args, { ...ctx, interactive: { json } });
    if (json) console.log(JSON.stringify({ ok: true, ...result }));
    const say = humanOut(json);
    for (const line of TEXT[verb.name](result)) say(line);
  });
}

async function runGroup(word: string, rest: string[]): Promise<void> {
  const sub = rest[0];
  if (!sub || sub === "-h" || sub === "--help") {
    console.log(groupUsage(word));
    return;
  }
  await withJsonErrors(rest.includes("--json"), () => {
    throw new DevhqError(`Unknown subcommand: ${sub}\n\n${groupUsage(word)}`, "USAGE");
  });
}

/**
 * The command argv names, if the verb table has it: a verb, or a group of
 * them. A group whose first word v1 still owns (`ticket`, where only
 * `ready`, `file` and `note` are verbs yet) is v1's for every other
 * subcommand, so `ticket new` still runs: `v1Owns` says which words those are.
 */
export function verbCommand(
  argv: readonly string[],
  o: { v1Owns?: (word: string) => boolean } = {},
): { name: string; run: () => Promise<void> } | null {
  const match = matchVerb(argv);
  if (match) return { name: match.verb.name, run: () => runVerb(match.verb, match.rest, cliContext()) };
  const word = argv[0];
  if (word && groupOf(word).length > 0 && !o.v1Owns?.(word)) return { name: word, run: () => runGroup(word, argv.slice(1)) };
  return null;
}
