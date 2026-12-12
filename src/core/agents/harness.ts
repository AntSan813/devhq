/**
 * The harness contract (design §5.2): what devhq knows about one agent
 * command-line tool, and how it starts one. Every harness is a guest
 * (design §2.6): devhq starts its interactive command line, never an SDK
 * or a print mode, and wires a workspace only through the workspace's own
 * files and the harness's flags, never its home folder.
 *
 * `transcripts()` is the one place `agents` reaches into `transcripts`: the
 * design's contract has a harness name its reader. The reverse never
 * happens: transcripts imports nothing from here.
 */
import type { HarnessId } from "../harness-id";
import type { Trust } from "../ledger/runs";
import type { TranscriptReader } from "../transcripts/reader";
import { agyHarness } from "./harness/agy";
import { claudeHarness } from "./harness/claude";
import { codexHarness } from "./harness/codex";
import { piHarness } from "./harness/pi";
import type { Wiring } from "./harness/shared";
import type { BlockedKind, Machine, TerminalFacts } from "./terminal";
import type { UsageSnapshot } from "./usage";

export { LAUNCH_LINES, type Wiring } from "./harness/shared";
export type { UsageSnapshot, UsageWindow } from "./usage";

/** The workspace a session is started in, as an adapter needs it. */
export interface WorkspaceInfo {
  /** The workspace folder, absolute: the session's working folder, and the only place `wire` writes. */
  root: string;
  /** null = home; else hc's name for the machine it is on. */
  machine: Machine;
}

export interface SessionOptions {
  workspace: WorkspaceInfo;
  /** What the session's hooks name their run by (runs.launch_id). */
  launchId: string;
  /** auto turns the harness's own permission prompts off; ask leaves them as he configured them (design §10). */
  trust: Trust;
  /** false opens the session idle, so he gives it its first word himself: no launch line at all. */
  kickoff: boolean;
  /** Claude's Remote Control session name; ignored by a harness without `can.remoteChat`. */
  remoteName?: string;
  model?: string;
  effort?: string;
  /** Resume this conversation of the harness's, and open with the resume line. */
  resume?: { sessionId: string };
}

/** A session's command line: argv (never a shell string), what to set, and what to unset in its environment. */
export interface SessionLaunch {
  argv: string[];
  env: Record<string, string>;
  unset: string[];
}

/** Whether a harness can run on a machine now; `why` says what is missing when it can't. */
export interface Availability {
  ok: boolean;
  why?: string;
  /** devhq couldn't ask (its check itself failed or timed out): no answer, not a no. */
  unchecked?: true;
}

/** How to show a blocked agent (ui-spec W24). Never a paraphrase: `text` and `options` are hc's, exactly. */
export interface BlockedView {
  says: "asks" | "wants-to-run" | "wants-to-use";
  /** The tool it wants: "Bash", "Edit", … */
  tool?: string;
  /** The question, the command or what follows the tool, exactly. */
  text: string;
  /** A question's choices, shown as text, never as controls. */
  options?: string[];
}

export interface Harness {
  readonly id: HarnessId;
  readonly binary: string;
  /**
   * What hc reports as a terminal's `app` while this harness runs in it, so
   * a session devhq didn't start is still known for what it is. Empty for a
   * harness that reports no status to hc (codex, pi): its sessions are
   * known by their foreground program, `binary`, instead.
   */
  readonly apps: readonly string[];
  readonly can: {
    /** Reports its session id at start, through a SessionStart hook, into runs.harness_session_id. */
    identity: boolean;
    /** Can be given the devhq tools (design §8). */
    tools: boolean;
    /** Its command line resumes a conversation by id. */
    resume: boolean;
    /** Can be started with a chat link (Claude's Remote Control). */
    remoteChat: boolean;
    /** Reports how much of its plan's windows is used (`usage`). */
    usage: boolean;
  };
  /** Whether it can run on `machine`: its binary on that machine's login PATH, and logged in where that is cheap to check. */
  available(machine: Machine): Promise<Availability>;
  /**
   * The command line that starts (or resumes) a session in a workspace that
   * `wire` has wired. Interactive only: no print mode, no exec, no SDK.
   */
  sessionArgv(o: SessionOptions): SessionLaunch;
  /**
   * Write what its sessions in `ws` need, the identity hook and the devhq
   * tools, inside the workspace folder only, adding to what is there and
   * taking out only what devhq itself wrote. Nothing under ~/.claude,
   * ~/.codex, ~/.pi, ~/.gemini or ~/.agents.
   */
  wire(ws: WorkspaceInfo): Promise<Wiring>;
  transcripts(): TranscriptReader | null;
  /** How much of its plan's windows is used, read from what its CLI already stores; null = unknown, never zero. */
  usage?(): Promise<UsageSnapshot | null>;
  /**
   * hc's blocked message read as a BlockedView, only when it has this
   * harness's exact shape; anything else is null, and the message is shown
   * verbatim (ui-spec W25). A harness whose shapes are untested has none.
   */
  describeBlocked?(kind: BlockedKind | null, message: string): BlockedView | null;
}

export const HARNESS: Readonly<Record<HarnessId, Harness>> = {
  claude: claudeHarness,
  codex: codexHarness,
  pi: piHarness,
  agy: agyHarness,
};

// A script's interpreter is the process the OS names; the script names the program (pi is a node script).
const INTERPRETERS = ["node"];

/** A path's last part, either way its slashes lean, without Windows' ".exe". */
const programName = (path: string): string => (path.split(/[\\/]/).at(-1) ?? "").replace(/\.exe$/i, "");

/** The names a terminal's foreground program goes by: the OS's, argv[0]'s, and a script's for an interpreter. */
function programNames(fg: NonNullable<TerminalFacts["foreground"]>): string[] {
  const [first, script] = fg.argv.map(programName);
  const names = [programName(fg.name), first];
  if (script && INTERPRETERS.some((i) => names.includes(i))) names.push(script);
  return names.filter((n): n is string => !!n);
}

/**
 * The harness running in a terminal: the one hc names as its `app`, else
 * the one whose program is in its foreground, or null for any other
 * program. hc names an app only for a harness that reports its status.
 */
export function harnessOf(t: Pick<TerminalFacts, "app" | "foreground">): Harness | null {
  const harnesses = Object.values(HARNESS);
  const byApp = t.app === null ? undefined : harnesses.find((h) => h.apps.includes(t.app!));
  if (byApp) return byApp;
  if (t.foreground === null) return null;
  const names = programNames(t.foreground);
  return harnesses.find((h) => names.includes(h.binary)) ?? null;
}

/** How a harness reads hc's blocked message: its view, or null to quote hc verbatim. */
export function blockedView(harness: Harness, kind: BlockedKind | null, message: string | null): BlockedView | null {
  return message === null ? null : (harness.describeBlocked?.(kind, message) ?? null);
}
