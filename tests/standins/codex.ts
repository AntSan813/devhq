/**
 * Stand-in `codex` (OpenAI Codex CLI): records its argv, then runs the hook
 * commands its `-c hooks.<Event>=<TOML>` overrides give it for the events
 * the fixture scripts, as claude's stand-in does with its settings file.
 * The overrides are parsed as TOML (Bun's parser), so a value devhq
 * renders that Codex couldn't parse fails here too.
 *
 * Its session id is `resume <id>`'s, else "stand-in-thread"; SessionStart's
 * source is "resume" when resumed, else "startup".
 *
 * Fixture (codex.json): { events?, then?: "exit" | "hang", exitCode?: number, startWhen?: string }, as claude's.
 */
import { finishAgent, fixture, record, runHooks, startWhen, type AgentFixture, type HookEntry } from "./lib";

export type CodexFixture = AgentFixture;

/** The `-c` overrides as one parsed table: `hooks.SessionStart=[…]` lands at overrides.hooks.SessionStart. */
export function overrides(args: string[]): Record<string, unknown> {
  const table: Record<string, unknown> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "-c" && args[i] !== "--config") continue;
    const kv = args[++i] ?? "";
    const eq = kv.indexOf("=");
    const path = kv.slice(0, eq).split(".");
    const value = (Bun.TOML.parse(`v = ${kv.slice(eq + 1)}`) as { v: unknown }).v;
    let at = table;
    for (const key of path.slice(0, -1)) at = (at[key] ??= {}) as Record<string, unknown>;
    at[path.at(-1)!] = value;
  }
  return table;
}

export function main(args: string[]): void {
  record("codex", args);
  const fx = fixture<CodexFixture>("codex", {});
  const hooks = (overrides(args).hooks ?? {}) as Record<string, HookEntry[]>;
  const r = args.indexOf("resume");
  const resumed = r === -1 ? undefined : args[r + 1];
  const envelope = (event: string): Record<string, unknown> => ({
    session_id: resumed ?? "stand-in-thread",
    cwd: process.cwd(),
    hook_event_name: event,
    ...(event === "SessionStart" ? { source: resumed ? "resume" : "startup" } : {}),
  });
  startWhen(fx);
  runHooks("codex", args, hooks, fx.events ?? [], envelope);
  finishAgent(fx);
}
