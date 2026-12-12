/**
 * pi as a harness: started, and resumed by id, with no identity hook and
 * no devhq tools. No transcript reader yet, no tested blocked
 * shapes (hc's message shows verbatim), and no status reported to hc, so
 * hc names no app for it: a session is known by its program, `pi` (a node
 * script, run by node).
 *
 * From `pi --help` (0.85.1):
 * - pi has no permission prompts at all, so trust ask and auto start it
 *   the same way: nothing asks.
 * - `--approve` trusts the workspace's own pi files for this run, so a
 *   start doesn't stop to ask about them, with nothing written to ~/.pi.
 * - It has no hooks of its own (inventory §7), so it can't report its id at
 *   its start, and devhq doesn't know it: its conversation can't be resumed.
 * - Its `--mcp-config` belongs to a separate extension, not to core
 *   pi, so devhq can't count on it: no tools.
 * - `--session <id>` resumes; the opening line follows `--`.
 */
import type { Harness } from "../harness";
import { checkAvailable } from "./probe";
import { launchEnv, launchLine } from "./shared";

export const piHarness: Harness = {
  id: "pi",
  binary: "pi",
  apps: [],
  can: { identity: false, tools: false, resume: true, remoteChat: false, usage: false },
  available: (machine) => checkAvailable({ binary: "pi" }, machine),
  sessionArgv(o) {
    const line = launchLine(o);
    return {
      argv: [
        "pi",
        "--approve",
        ...(o.model ? ["--model", o.model] : []),
        ...(o.effort ? ["--thinking", o.effort] : []),
        ...(o.resume ? ["--session", o.resume.sessionId] : []),
        ...(line ? ["--", line] : []),
      ],
      // Its provider's API key stays: pi has no login of its own to fall back on.
      ...launchEnv(o),
    };
  },
  wire: async () => ({ wrote: [], skipped: [] }),
  transcripts: () => null,
};
