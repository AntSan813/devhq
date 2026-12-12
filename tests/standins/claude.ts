/**
 * Stand-in `claude` (Claude Code): records its argv, then runs the real hook
 * commands from its `--settings` file for the events the fixture scripts,
 * each with a JSON envelope on stdin, as Claude Code does. This is how the
 * tests exercise devhq's hooks end to end without a real Claude.
 *
 * Its session id is `--session-id`'s, else `--resume`'s, else
 * "stand-in-session"; SessionStart's source is "resume" under --resume,
 * else "startup". Its prompt is its last word.
 *
 * Fixture (claude.json):
 *   events?:   what happens, in order: an event name ("Stop") or an object
 *              ({ event: "SessionStart", source: "clear" }) whose other
 *              fields go into the envelope
 *   then?:     "exit" (default) or "hang", to stay running until hung up,
 *              like an agent idling at its prompt
 *   exitCode?: the code it exits with (default 0)
 *   startWhen?: a file to wait for before the events (the test learns its pid first)
 *
 * Each hook run is recorded in calls.jsonl as { hook, command, exit, stdout, stderr }.
 */
import { existsSync, readFileSync } from "fs";
import { finishAgent, fixture, record, runHooks, startWhen, type AgentFixture, type HookEntry } from "./lib";

export type ClaudeFixture = AgentFixture;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

export function main(args: string[]): void {
  record("claude", args);
  const fx = fixture<ClaudeFixture>("claude", {});
  const settingsPath = flag(args, "--settings");
  const settings = settingsPath && existsSync(settingsPath)
    ? (JSON.parse(readFileSync(settingsPath, "utf8")) as { hooks?: Record<string, HookEntry[]> })
    : {};
  const resumed = flag(args, "--resume");
  const sessionId = flag(args, "--session-id") ?? resumed ?? "stand-in-session";
  const prompt = args.at(-1) ?? "";

  // The fields Claude Code puts in every hook envelope, plus the event's own.
  const envelope = (event: string): Record<string, unknown> => {
    const own: Record<string, Record<string, unknown>> = {
      SessionStart: { source: resumed ? "resume" : "startup" },
      UserPromptSubmit: { prompt },
      Stop: { stop_hook_active: false },
      Notification: { message: "Claude is waiting for your input" },
    };
    return { session_id: sessionId, transcript_path: "/dev/null", cwd: process.cwd(), hook_event_name: event, ...own[event] };
  };
  startWhen(fx);
  runHooks("claude", args, settings.hooks ?? {}, fx.events ?? [], envelope);
  finishAgent(fx);
}
