import * as yaml from "js-yaml";

/**
 * YAML edits that keep comments: js-yaml strips them on dump, which would be
 * hostile to hand-written files, so the text is parsed to check its shape
 * and then changed in place.
 */

export class YamlEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "YamlEditError";
  }
}

// ── One value, set in place ─────────────────────────────────────────────────

export type YamlScalar = string | number | boolean;

const isMapping = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const escapeKey = (key: string) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * A key as a line may write it: plain, in single quotes (a quote in it
 * doubled), or in double quotes when nothing in it needs escaping. Another
 * spelling of the same key (an escape in double quotes) isn't found, and
 * the edit is refused.
 */
const keySpellings = (key: string): string =>
  [escapeKey(key), `'${escapeKey(key.replace(/'/g, "''"))}'`, ...(/["\\]/.test(key) ? [] : [`"${escapeKey(key)}"`])].join("|");
const isNoise = (line: string) => line.trim() === "" || /^\s*#/.test(line);
const indentOf = (line: string) => /^\s*/.exec(line)![0];

/** The mapping with `key` set to `value`, or without it (undefined): what the edited file must parse to. */
function withKey(obj: Record<string, unknown>, key: string, value: YamlScalar | undefined): Record<string, unknown> {
  const { [key]: _, ...others } = obj;
  return value === undefined ? others : { ...obj, [key]: value };
}

/**
 * withKey at the end of `keys`, each key before the last naming a mapping
 * inside the one before. One the document hasn't is made for a value set in
 * it, which setYamlValue then refuses: it has no lines to write it under.
 */
function withPath(obj: Record<string, unknown>, keys: readonly string[], value: YamlScalar | undefined): Record<string, unknown> {
  const [key, ...rest] = keys;
  if (rest.length === 0) return withKey(obj, key, value);
  const inner = obj[key];
  if (inner === undefined && value === undefined) return obj;
  if (inner !== undefined && !isMapping(inner)) throw new YamlEditError(`${key} isn't a mapping of keys to values.`);
  return { ...obj, [key]: withPath(inner ?? {}, rest, value) };
}

/** The line in [start, end) that writes `key` at exactly `indent`, as [its index, the key as written with its indent, what follows its colon]; null for none. */
function keyLineOf(lines: readonly string[], start: number, end: number, indent: string, key: string): [number, string, string] | null {
  const keyLine = new RegExp(`^(${indent}(?:${keySpellings(key)})):(?=\\s|$)(.*)$`);
  for (let i = start; i < end; i++) {
    const m = keyLine.exec(lines[i]);
    if (m) return [i, m[1], m[2]];
  }
  return null;
}

/** Where the block of the key on line `at`, written at `indent`, ends: the next line before `end` that says something at that indent or less. */
function blockEndOf(lines: readonly string[], at: number, end: number, indent: string): number {
  let blockEnd = at + 1;
  while (blockEnd < end && (isNoise(lines[blockEnd]) || indentOf(lines[blockEnd]).length > indent.length)) blockEnd++;
  return blockEnd;
}

/** A scalar as it is written after `key: `, on one line. */
function scalarText(value: YamlScalar): string {
  if (typeof value === "string" && /[\n\r]/.test(value)) throw new YamlEditError("A value on more than one line can't be set in place: edit the file by hand.");
  return yaml.dump(value, { lineWidth: -1 }).trimEnd();
}

/**
 * Set a key's scalar in a YAML file, or remove it (`undefined`), changing
 * only its line: every comment, blank line and other key stays as it was.
 * A key the file hasn't is added after the last line of its mapping that
 * says something. js-yaml's dump would drop every comment in the file.
 * `path` is a top-level key, or the keys down to one inside block mappings
 * (["project", "name"]); a mapping on the way that the file hasn't, or
 * writes on one line, is refused.
 *
 * A value that isn't one line is refused with a YamlEditError, as is a file
 * that doesn't parse or isn't a mapping. The result is parsed again and
 * must be exactly the old document with this one change; anything else is
 * refused, and nothing is written by the caller.
 */
export function setYamlValue(text: string, path: string | readonly string[], value: YamlScalar | undefined): string {
  const keys = typeof path === "string" ? [path] : path;
  if (keys.length === 0) throw new YamlEditError("Name the key to set.");
  const named = keys.join(".");
  let parsed: unknown;
  try {
    parsed = yaml.load(text);
  } catch (e) {
    throw new YamlEditError(`It doesn't parse: ${(e as Error).message.split("\n")[0]}`);
  }
  if (parsed !== null && parsed !== undefined && !isMapping(parsed)) throw new YamlEditError("It isn't a mapping of keys to values.");
  const before = (parsed ?? {}) as Record<string, unknown>;
  const expected = withPath(before, keys, value);
  if (Bun.deepEquals(expected, before, true)) return text;

  const lines = text.split("\n");
  const unfound = new YamlEditError(`${named} couldn't be set in place: edit the file by hand.`);
  // The lines of the mapping the key is in, [start, end), and the indent its keys are written at: the whole file, at none.
  let start = 0;
  let end = lines.length;
  let indent = "";
  let held = before;
  for (const outer of keys.slice(0, -1)) {
    const found = keyLineOf(lines, start, end, indent, outer);
    // Not there, or its value written on the key's line (a flow mapping, { name: x }), which this edit doesn't change.
    if (found === null || !/^\s*(#.*)?$/.test(found[2])) throw unfound;
    const blockEnd = blockEndOf(lines, found[0], end, indent);
    const first = lines.slice(found[0] + 1, blockEnd).find((l) => !isNoise(l));
    if (first === undefined) throw unfound;
    [start, end, indent] = [found[0] + 1, blockEnd, indentOf(first)];
    held = held[outer] as Record<string, unknown>;
  }
  const key = keys[keys.length - 1];
  const found = keyLineOf(lines, start, end, indent, key);
  if (found === null) {
    // There, but not as this edit reads a key: setting it would write it twice, and removing it would leave it.
    if (held[key] !== undefined || value === undefined) throw unfound;
    let last = end;
    while (last > start && isNoise(lines[last - 1])) last--;
    lines.splice(last, 0, `${indent}${key}: ${scalarText(value)}`);
  } else {
    const [at, written, rest] = found;
    const body = rest.replace(/^\s+/, "");
    // Its block: the lines up to the next one that says something at its indent or less.
    const blockEnd = blockEndOf(lines, at, end, indent);
    if (lines.slice(at + 1, blockEnd).some((l) => !isNoise(l)) || /^[|>]/.test(body)) throw new YamlEditError(`${named} isn't a value on one line.`);
    if (value === undefined) lines.splice(at, 1);
    else {
      // A comment after a plain or quoted value stays, and so does one after no value at all.
      const comment = body.startsWith("#") ? rest : (/^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^#'"]*?)(\s+#.*)$/.exec(body)?.[1] ?? "");
      lines[at] = `${written}: ${scalarText(value)}${comment}`;
    }
  }

  const out = lines.join("\n");
  let reparsed: unknown;
  try {
    reparsed = yaml.load(out);
  } catch (e) {
    throw new YamlEditError(`The edit wouldn't parse: ${(e as Error).message.split("\n")[0]}`);
  }
  if (!Bun.deepEquals(reparsed ?? {}, expected, true)) throw unfound;
  return out;
}
