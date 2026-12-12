/**
 * Claude Code as a harness: started, identified, given the devhq tools,
 * with a chat link (Remote Control) and fuel.
 *
 * Its blocked shapes are checked against the real hc 0.1.21 and claude
 * 2.1.331 (impl/verified-facts.md):
 *
 *   kind permission   approve Bash: touch probe-file.txt
 *   kind question     answer: Swap or replace? (Swap · Replace)
 *
 * Its command line, from `claude --help` (2.1.332) and the Claude Code
 * docs (settings, permissions, permission-modes, hooks; read 2026-11-25):
 * - `--settings <file>` layers a file over his own settings, its lists and
 *   hooks merged with theirs; `--mcp-config <file>` adds MCP servers, and
 *   they need no approval. So `wire` writes both into the workspace's
 *   `.devhq/`, and nothing of his is replaced.
 * - Trust auto is `--permission-mode bypassPermissions`. Its first-run
 *   dialog would hold an unattended start; `skipDangerousModePermissionPrompt`
 *   skips it, and is honoured from a --settings file.
 * - `--mcp-config` takes several values, so the opening line follows `--`
 *   and can't be read as another config.
 *
 * Not handled: Claude's workspace trust dialog, for a folder it hasn't been
 * told to trust. The only way to pre-accept it is an entry in
 * ~/.claude.json, which devhq doesn't write.
 */
import { claudeReader } from "../../transcripts/readers/claude";
import type { BlockedView, Harness, WorkspaceInfo } from "../harness";
import { identityHookArgs } from "../hooks";
import type { BlockedKind } from "../terminal";
import { claudeUsage } from "../usage";
import { checkAvailable, type ProbeSpec } from "./probe";
import { hookCommand, launchEnv, launchLine, MCP_SERVER_NAME, mcpServer, mergeJsonInto, wiredPath, type Wiring } from "./shared";

// The tool is one word (Bash, Edit, mcp__devhq__ticket_view); what follows it is everything after ": ".
const PERMISSION = /^approve ([^\s:]+): (.+)$/s;
// The options are the last parenthesised group, " · " between them.
const QUESTION = /^answer: (.+) \(([^()]+)\)$/s;
const OPTION_SEPARATOR = " · ";

/** Claude's blocked message as a view, or null for any message not exactly in one of its two shapes. */
export function describeClaudeBlocked(kind: BlockedKind | null, message: string): BlockedView | null {
  if (kind === "permission") {
    const m = PERMISSION.exec(message);
    if (!m) return null;
    const [, tool, text] = m;
    return tool === "Bash" ? { says: "wants-to-run", tool, text } : { says: "wants-to-use", tool, text };
  }
  if (kind === "question") {
    const m = QUESTION.exec(message);
    if (!m) return null;
    const [, text, choices] = m;
    const options = choices.split(OPTION_SEPARATOR);
    // One choice, or an empty one, isn't the shape: the parentheses may belong to the question.
    if (options.length < 2 || options.some((o) => o.trim() === "")) return null;
    return { says: "asks", text, options };
  }
  return null;
}

/** The files `wire` writes, in the workspace's .devhq/. */
export const CLAUDE_SETTINGS_FILE = "claude-settings.json";
export const MCP_CONFIG_FILE = "mcp.json";

/** Its login is a file on Linux; on macOS it is in the Keychain, where no file says. */
export const CLAUDE_PROBE: ProbeSpec = { binary: "claude", login: { files: [".claude/.credentials.json"], on: ["Linux"] } };

type HookEntry = { matcher?: string; hooks: { type: "command"; command: string }[] };

/** What devhq puts in a workspace's Claude settings: the identity hook, its tools allowed, and bypass mode's dialog skipped. */
export function claudeSettings() {
  return {
    skipDangerousModePermissionPrompt: true,
    permissions: { allow: [`mcp__${MCP_SERVER_NAME}`] },
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: hookCommand(identityHookArgs("claude")) }] }],
    } as Record<string, HookEntry[]>,
  };
}

/**
 * A hook command devhq wrote: one that runs a `devhq agent hook` kind of
 * wire's. `guard` is the PreToolUse hook devhq wrote before decision #44;
 * a workspace wired then loses it the next time wire writes its settings.
 */
const DEVHQ_HOOK = / agent hook (session-start|guard) /;
const commandOf = (h: unknown): string => String((h as { command?: unknown } | null)?.command ?? "");
const isDevhqHook = (h: unknown) => DEVHQ_HOOK.test(commandOf(h));

/** Whether `hooks` still hold devhq's guard hook: a workspace wired before #44. */
const holdsGuardHook = (hooks: Record<string, unknown>): boolean =>
  Object.values(hooks).some((entries) => Array.isArray(entries) && entries.some((e) => Array.isArray(e?.hooks) && e.hooks.some((h: unknown) => / agent hook guard /.test(commandOf(h)))));

/**
 * The `permissions.ask` rules devhq wrote beside that hook, which wire
 * takes out with it: only from a file that still holds the hook, so one
 * he adds himself after that stays.
 */
const DEVHQ_ASK_RULES: ReadonlySet<string> = new Set([
  "Bash(sqlite3 *.devhq/devhq.db*)",
  "Bash(devhq db migrate *)",
  "Bash(supabase db push *)",
  "Bash(supabase db reset *--linked*)",
  "Bash(supabase migration up *--linked*)",
  "Bash(supabase migration repair *)",
]);

/**
 * An entry without devhq's own commands: as it was when it holds none,
 * null when it held only devhq's, and with only his left when he added
 * his own beside devhq's.
 */
function withoutDevhqHooks(e: unknown): unknown {
  if (!e || typeof e !== "object" || !Array.isArray((e as HookEntry).hooks)) return e;
  const entry = e as HookEntry;
  if (!entry.hooks.some(isDevhqHook)) return e;
  const his = entry.hooks.filter((h) => !isDevhqHook(h));
  return his.length === 0 ? null : { ...entry, hooks: his };
}

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const union = (a: unknown, b: readonly string[]) => [...new Set([...(Array.isArray(a) ? a : []), ...b])];

/** A list with devhq's items taken out by `strip`: undefined when they were all it held, so its key goes too. */
function withoutDevhqs(list: unknown, strip: (items: unknown[]) => unknown[]): unknown {
  if (!Array.isArray(list)) return list;
  const his = strip(list);
  return his.length === 0 && list.length > 0 ? undefined : his;
}

const definedOnly = (o: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/**
 * devhq's settings merged into what the file holds: its own hook commands
 * taken out (a moved devhq, or what it no longer writes), and its old ask
 * rules with its old guard hook (an event or a list left empty by that
 * goes), everyone else's kept in their entries, then its own added beside
 * theirs.
 */
export function mergeClaudeSettings(current: Record<string, unknown> | null, ours: ReturnType<typeof claudeSettings>): Record<string, unknown> {
  const cur = current ?? {};
  const perms = asObject(cur.permissions);
  const wiredBefore44 = holdsGuardHook(asObject(cur.hooks));
  const his = Object.fromEntries(Object.entries(asObject(cur.hooks)).map(([event, entries]) => [event, withoutDevhqs(entries, (l) => l.map(withoutDevhqHooks).filter((e) => e !== null))]));
  // Each event where it was: devhq's own are added in its place, and only one emptied of devhq's goes.
  const hooks = definedOnly({ ...his, ...Object.fromEntries(Object.entries(ours.hooks).map(([event, entries]) => [event, [...(Array.isArray(his[event]) ? his[event] : []), ...entries]])) });
  return {
    ...cur,
    skipDangerousModePermissionPrompt: ours.skipDangerousModePermissionPrompt,
    permissions: definedOnly({
      ...perms,
      ask: wiredBefore44 ? withoutDevhqs(perms.ask, (l) => l.filter((r) => !DEVHQ_ASK_RULES.has(String(r)))) : perms.ask,
      allow: union(perms.allow, ours.permissions.allow),
    }),
    hooks,
  };
}

/** devhq's MCP server added to an MCP config, the others kept. */
export function mergeMcpConfig(current: Record<string, unknown> | null, ws: WorkspaceInfo): Record<string, unknown> {
  const cur = current ?? {};
  return { ...cur, mcpServers: { ...asObject(cur.mcpServers), [MCP_SERVER_NAME]: mcpServer(ws) } };
}

export const claudeHarness: Harness = {
  id: "claude",
  binary: "claude",
  apps: ["claude-code"],
  can: { identity: true, tools: true, resume: true, remoteChat: true, usage: true },
  available: (machine) => checkAvailable(CLAUDE_PROBE, machine),
  sessionArgv(o) {
    const line = launchLine(o);
    return {
      argv: [
        "claude",
        "--settings",
        wiredPath(o.workspace, CLAUDE_SETTINGS_FILE),
        "--mcp-config",
        wiredPath(o.workspace, MCP_CONFIG_FILE),
        ...(o.trust === "auto" ? ["--permission-mode", "bypassPermissions"] : []),
        ...(o.remoteName ? ["--remote-control", o.remoteName] : []),
        ...(o.model ? ["--model", o.model] : []),
        ...(o.effort ? ["--effort", o.effort] : []),
        ...(o.resume ? ["--resume", o.resume.sessionId] : []),
        ...(line ? ["--", line] : []),
      ],
      // An API key in his environment would bill the API instead of his subscription.
      ...launchEnv(o, ["ANTHROPIC_API_KEY"]),
    };
  },
  async wire(ws) {
    const into: Wiring = { wrote: [], skipped: [] };
    mergeJsonInto(ws, wiredPath(ws, CLAUDE_SETTINGS_FILE), (cur) => mergeClaudeSettings(cur, claudeSettings()), into);
    mergeJsonInto(ws, wiredPath(ws, MCP_CONFIG_FILE), (cur) => mergeMcpConfig(cur, ws), into);
    return into;
  },
  transcripts: () => claudeReader,
  usage: () => claudeUsage(),
  describeBlocked: describeClaudeBlocked,
};
