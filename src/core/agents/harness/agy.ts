/**
 * Antigravity (agy) as a harness: started, and resumed by id, with no
 * identity hook and no devhq tools. hc reports it as
 * "antigravity" in `hc ls`. It keeps no transcript
 * devhq reads, and its blocked shapes are untested, so hc's message shows
 * verbatim.
 *
 * From `agy --help` (1.5.16):
 * - trust auto is `--dangerously-skip-permissions`;
 * - the opening line is `--prompt-interactive <line>`, which runs it and
 *   stays in the session (a bare prompt would be print mode's);
 * - `--conversation <id>` resumes;
 * - its MCP servers and hooks are read from ~/.gemini/config, and its
 *   per-session `--settings` isn't documented to take either, so devhq
 *   gives it no tools and no hooks yet.
 * Its workspace trust (`trustedWorkspaces` in its settings) isn't seeded:
 * a new workspace may open on agy's trust question. Its fuel is what
 * `agy usage --json` reports (usage.ts agyUsage).
 */
import type { Harness } from "../harness";
import { agyUsage } from "../usage";
import { checkAvailable } from "./probe";
import { launchEnv, launchLine } from "./shared";

export const agyHarness: Harness = {
  id: "agy",
  binary: "agy",
  apps: ["antigravity"],
  can: { identity: false, tools: false, resume: true, remoteChat: false, usage: true },
  available: (machine) => checkAvailable({ binary: "agy" }, machine),
  sessionArgv(o) {
    const line = launchLine(o);
    return {
      argv: [
        "agy",
        ...(o.trust === "auto" ? ["--dangerously-skip-permissions"] : []),
        ...(o.model ? ["--model", o.model] : []),
        ...(o.effort ? ["--effort", o.effort] : []),
        ...(o.resume ? ["--conversation", o.resume.sessionId] : []),
        ...(line ? ["--prompt-interactive", line] : []),
      ],
      ...launchEnv(o),
    };
  },
  wire: async () => ({ wrote: [], skipped: [] }),
  transcripts: () => null,
  usage: () => agyUsage(),
};
