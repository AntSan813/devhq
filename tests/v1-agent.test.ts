import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(20_000);
import { getAgentByIdOrThrow } from "../src/core/agents";
import { ticketSession } from "../src/core/tmux";
import { inLedger } from "./agent-rig";
import { makeRepoFixture, MINIMAL_YAML, setupE2E, stripAnsi } from "./e2e-helpers";
import { cleanupTmpDirs } from "./helpers";
import { eventually, makeStandins, type Standins } from "./standins";
import type { ScriptedEvent } from "./standins/lib";
import { startV1Agent } from "./v1-agents";

/**
 * An agent devhq v1 started that is still running when he switches to v2,
 * as v1 left it (tests/v1-agents.ts): the tmux stand-in runs the line v1
 * typed into its window, and the claude stand-in fires the real hooks from
 * the settings v1 wrote, which run this devhq.
 */

let sets: Standins[] = [];
afterEach(() => {
  for (const s of sets) s.shutdown();
  sets = [];
  cleanupTmpDirs();
});

const SLUG = "devhq-1";

/** A project, its ticket's workspace, and the agent v1 started there, doing `events` and then idling at its prompt. */
function v1AgentRunning(events: ScriptedEvent[]) {
  const e = setupE2E();
  const s = makeStandins({ claude: { events, then: "hang" } });
  sets.push(s);
  const repo = makeRepoFixture(e.home, "app", { yaml: MINIMAL_YAML, withOrigin: true });
  expect(e.run(["projects", "add", repo]).status).toBe(0);
  expect(e.run(["ticket", "new", "work v1 started"], { cwd: repo }).status).toBe(0);
  expect(e.run(["workspace", "create", "feat", "--ticket", SLUG, "--no-template"], { cwd: repo }).status).toBe(0);
  const agent = startV1Agent(e, s, { slug: SLUG, branch: "feat" });
  return { e, s, agent, row: () => inLedger(e, () => getAgentByIdOrThrow(agent.id)) };
}

const hookCalls = (s: Standins) => s.calls("claude").filter((c) => c.hook !== undefined);

/** Claude about to run a Bash command: its PreToolUse hook, where v1 checked the command against its denylist. */
const bash = (command: string): ScriptedEvent => ({ event: "PreToolUse", tool_name: "Bash", tool_input: { command } });

describe("an agent devhq v1 started, still running after the switch", () => {
  test("its hooks keep its row true and refuse nothing, and agent list, status, logs and stop see and stop it", async () => {
    // Commands v1's denylist refused, before and after the agent waits on him.
    const events = ["Stop", bash("git push origin main"), bash("sudo rm -rf ~"), "Notification", bash("gh pr merge 7 --admin")];
    const { e, s, row } = v1AgentRunning(events);
    const run = (args: string[]) => e.run(args, { env: s.env });
    expect(await eventually(() => hookCalls(s).length === events.length)).toBe(true);
    expect(hookCalls(s).map((c) => c.hook)).toEqual(["Stop", "PreToolUse", "PreToolUse", "Notification", "PreToolUse"]);
    // Each hook found the ledger through his HOME, as v1's did, and answered so Claude carries on: exit 0, nothing
    // on stderr (with exit 2 Claude would read it as the refusal) or stdout.
    for (const call of hookCalls(s)) {
      expect(call.env.DEVHQ_HOME).toBeUndefined();
      expect(call).toMatchObject({ exit: 0, stdout: "", stderr: "" });
    }
    // The Bash commands recorded nothing: its last event is still the Notification.
    expect(row()).toMatchObject({ status: "needs_attention", last_event_kind: "notification", last_event_text: "Claude is waiting for your input" });

    const list = run(["agent", "list", "--all"]);
    expect(list.status).toBe(0);
    expect(stripAnsi(list.stdout)).toMatch(new RegExp(`${SLUG}\\s+needs_attention`));
    const status = run(["agent", "status", SLUG]);
    expect(status.status).toBe(0);
    expect(stripAnsi(status.stdout)).toMatch(/status:\s+needs_attention/);
    expect(stripAnsi(status.stdout)).toContain("Claude is waiting for your input");
    expect(run(["agent", "logs", SLUG]).status).toBe(0);
    expect(s.calls("tmux").some((c) => c.argv[0] === "capture-pane" && c.argv.includes(`=${ticketSession(SLUG)}:=${SLUG}`))).toBe(true);

    const pid = s.tmux().sessions[ticketSession(SLUG)]!.windows.find((w) => w.name === SLUG)!.pid!;
    expect(run(["agent", "stop", SLUG]).status).toBe(0);
    expect(s.tmux().sessions[ticketSession(SLUG)]).toBeUndefined();
    const gone = () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    };
    expect(await eventually(gone)).toBe(true);
    expect(row().status).toBe("stopped");

    // Once it's gone, each says so, and how an agent devhq start started is reached.
    const again = run(["agent", "stop", SLUG]);
    expect(again.status).not.toBe(0);
    expect(stripAnsi(again.stdout + again.stderr)).toContain(`No v1 agent is running on ${SLUG}.`);
    expect(stripAnsi(again.stdout + again.stderr)).toContain(`devhq stop ${SLUG}`);
    const after = run(["agent", "status", SLUG]);
    expect(after.status).toBe(0);
    expect(stripAnsi(after.stdout)).toContain(`No v1 agent is running on ${SLUG}.`);
  });

  test("devhq starts no agent of v1's kind: agent spawn is no subcommand", () => {
    const spawn = setupE2E().run(["agent", "spawn", SLUG]);
    expect(spawn.status).not.toBe(0);
    expect(stripAnsi(spawn.stdout + spawn.stderr)).toContain("Unknown agent subcommand: spawn");
  });
});
