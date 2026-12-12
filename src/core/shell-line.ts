/**
 * Shell lines, as devhq writes and reads them: a word quoted for a POSIX
 * shell, environment assignments before a command, and the line an argv
 * runs (for the Codex transcript reader, which gets each command as an argv
 * and reads it as a line). Pure.
 */

const SHELLS = /(^|\/)(ba|z|da|k)?sh$/;

/** `s` as one word of a POSIX shell line: bare when it holds nothing a shell reads specially, else single-quoted. */
export function shellQuote(s: string): string {
  if (s.length === 0) return "''";
  if (/^[A-Za-z0-9_/.@:=+,-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** `K=v` assignments for a POSIX shell command prefix, values quoted. */
export function envAssignments(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${shellQuote(v)}`)
    .join(" ");
}

/**
 * A shell's `-c` script (`["bash", "-lc", "<script>"]`, as Codex runs
 * every command) is that script; any other argv is its words, quoted where
 * a shell would need it.
 */
export function lineOfArgv(argv: readonly string[]): string {
  if (argv.length === 3 && SHELLS.test(argv[0]!) && /^-[a-z]*c$/.test(argv[1]!)) return argv[2]!;
  return argv.map(shellQuote).join(" ");
}
