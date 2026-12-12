import { DevhqError } from "../ui";

/**
 * Keep `--json`'s promise around a command: stdout carries exactly one JSON
 * line, failures included. `run` prints its own success line; a failure
 * becomes `{"ok":false,"error":{code,message}}` on stdout, its why and hint
 * go to stderr, and it is rethrown without them (the CLI prints those on
 * stdout) so the command still exits non-zero.
 */
export async function withJsonErrors(json: boolean, run: () => void | Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    if (!json) throw err;
    const e = err instanceof DevhqError ? err : new DevhqError(err instanceof Error ? err.message : String(err), "ERROR");
    console.log(JSON.stringify({ ok: false, error: { code: e.code, message: e.message } }));
    for (const line of [e.detail?.why, e.detail?.hint]) if (line) console.error(line);
    throw new DevhqError(e.message, e.code);
  }
}

/** Where a command's human text goes: stderr under --json, stdout otherwise. */
export const humanOut = (json: boolean): ((line?: string) => void) =>
  json ? (line = "") => console.error(line) : (line = "") => console.log(line);
