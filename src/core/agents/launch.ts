/**
 * Starting, stopping and resuming agents (design §5, §7 agent.start,
 * agent.stop, agent.resume; §10). The one place devhq starts a harness.
 *
 * A start claims its run before anything else: the row goes in with no
 * terminal, and the database's live-run indexes (one per ticket, one per
 * workspace) make the claim atomic, so of two starts at once one wins and
 * the other names it. Then, in order: the spawn check (memory, the harness
 * on that machine), the workspace (the ticket's own, or made now,
 * all or nothing) with devhq's git hooks in it, the harness's wiring, its
 * command line, and hc's terminal. Any failure after the claim kills a
 * terminal it may already have made and ends the run as `failed`, saying
 * why: nothing is left half started. When devhq can't make sure of that
 * (hc can't say what it made, or won't kill it), the run stays live,
 * holding the ticket, and the refusal says how to stop what may still run.
 *
 * devhq types nothing into a session. The launch line (design §10) is the
 * program's own opening prompt on its command line, which hc starts with
 * it, as hc's manual asks ("put the first task in run").
 */
import { randomUUID } from "crypto";
import { existsSync } from "fs";
import { hostname } from "os";
import { urlFor, workspaceRoutes } from "../caddy";
import { readConfig, type DevhqConfig } from "../config";
import { getDb } from "../db";
import { installGitHooks } from "../githooks";
import type { HarnessId } from "../harness-id";
import { appendEvent, type Actor } from "../ledger/events";
import { isReady } from "../ledger/ready";
import { createRun, endRun, FORGOTTEN, getRun, isStarting, LAUNCH_GRACE_MS, liveRunOfTicket, placeRun, recordRunTerminal, runRef, runsOfTicket, type EndReason, type Run, type Trust } from "../ledger/runs";
import { record, sameTerminal, sightingOf } from "../ledger/sightings";
import { logWarn, toErrorPayload } from "../logger";
import { memoryGate, memoryRefusal, type MemoryGate } from "../memory-gate";
import { lookupProject } from "../project-picker";
import { findTemplate } from "../templates";
import { copyTicketImagesInto } from "../ticket-images";
import type { Ticket } from "../tickets";
import { workspaceDir } from "../workspace";
import { createWorkspace } from "../workspace-create";
import { withLockedWorkspace } from "../workspace-lock";
import { getWorkspaceByTicketId, getWorkspaceByUid, workspaceRepos, type Workspace } from "../workspaces";
import { DevhqError } from "../../ui";
import type { TerminalBackends } from "../facts";
import { gaugeFrom, type FuelGauge } from "../fuel";
import { HARNESS, type Harness, type WorkspaceInfo } from "./harness";
import { launchLine } from "./harness/shared";
import { hcAddress, runStartedNothing } from "./terminal-hc";
import { findRun, RUN_LABEL, type Machine, type Terminal, type TerminalFacts, type TerminalRef } from "./terminal";

// ── What a start is asked, and what it needs ────────────────────────────────

export interface StartAsk {
  ticket: Ticket;
  harness: HarnessId;
  /** null = home. Only home for now: see refuseElsewhere. */
  machine: Machine;
  trust: Trust;
  /** false opens the session idle (--no-kickoff), so he gives it its first word himself. */
  kickoff: boolean;
  model?: string;
  effort?: string;
  /** Stop the agent already live on the ticket and start in its place, rather than refuse. */
  take: boolean;
  /** Start past the memory gate. */
  force: { lowMemory: boolean };
  /** Carry on this run's conversation, in its workspace, with the resume line (resumeAgent). */
  resume?: Run;
  /** Claim it only while it is ready (start --next, and Fleet's Launch with --ready): checked in the claim's own transaction, never from the queue as read. */
  ready?: boolean;
  actor: Actor;
  actorRef: string | null;
}

export interface LaunchDeps {
  backends: TerminalBackends;
  now: () => number;
  /** The home machine's name, for a terminal's name and Claude's Remote Control name. Default: this machine's. */
  home?: string;
  /** Default: the shipped adapters. */
  harness?: (id: HarnessId) => Harness;
  /** Default: the memory gate on /proc. */
  memory?: (machine: Machine) => MemoryGate;
}

export interface Started {
  run: Run;
  ticket: { slug: string; title: string; project: string };
  harness: HarnessId;
  /** The machine's name, home's too. */
  machine: string;
  workspace: {
    dir: string;
    branch: string;
    project: string;
    repos: number;
    /** Made by this start; false when it was the ticket's already. */
    made: boolean;
    urls: { service: string; url: string; port: number }[];
  };
  /** hc's address for its terminal: "t5". */
  terminal: string;
  /** The terminal's name in hc, and Claude's Remote Control session name. */
  name: string;
  attach: string[];
  /** The launch line it opens with; null when it opens idle. */
  told: string | null;
  /** How much of its plan is used as it started (design §5.2), as every page shows it; null for a harness that keeps no usage store. */
  fuel: FuelGauge | null;
  /** Claude's Remote Control session, which its chat link is found by; null for a harness with none. */
  remote: string | null;
  /** The run this one took the ticket from, and how that one ended. */
  replaced: { run: number; reason: EndReason } | null;
  /** The run whose conversation this one carries on. */
  resumed: number | null;
  /** What he should know that didn't stop it: a gate forced, a file wiring left alone. */
  notes: string[];
}

// ── Pure: names, labels ─────────────────────────────────────────────────────

/** A session's name in hc and in Claude's Remote Control: `devbox-claude-devhq-42`. */
export const sessionName = (machine: string, harness: HarnessId, slug: string): string => `${machine}-${harness}-${slug}`;

/** The labels a started terminal carries (design §5.1): its run, workspace and ticket, and where Herdr shows it. */
export function runLabels(o: { launchId: string; workspaceUid: string; ticket: Pick<Ticket, "slug" | "title" | "project"> }): Record<string, string> {
  return {
    [RUN_LABEL]: o.launchId,
    "devhq.ws": o.workspaceUid,
    "devhq.ticket": o.ticket.slug,
    where: `${o.ticket.project} / ${o.ticket.title}`,
  };
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A message as a sentence, to say more after it. */
const sentence = (s: string): string => (/[.!?]$/.test(s) ? s : `${s}.`);

// ── Ending a run, once ──────────────────────────────────────────────────────

interface Who {
  actor: Actor;
  actorRef: string | null;
}

/**
 * End a live run for `reason` and write its `run.ended`, in one immediate
 * transaction that reads the run again: a run another devhq or the watcher
 * ended meanwhile is left as it ended, and nothing more is written.
 * `ended` says whether this call ended it. With `asSeen`, a run whose
 * terminal changed since `run` was read isn't ended either (`moved`): a
 * start recorded one while its stopper looked, so what was looked at isn't
 * all there is to stop.
 */
function endOnce(
  run: Run,
  reason: EndReason,
  who: Who,
  at: number,
  o: { data?: Record<string, unknown>; asSeen?: boolean } = {},
): { run: Run; ended: boolean; moved: boolean } {
  const data = o.data ?? {};
  return getDb()
    .transaction(() => {
      const now = getRun(run.id);
      if (!now || now.ended_at !== null) return { run: now ?? run, ended: false, moved: false };
      if (o.asSeen && !sameTerminal(now, run)) return { run: now, ended: false, moved: true };
      const ended = endRun(run.id, reason, at);
      appendEvent({
        kind: "run.ended",
        actor: who.actor,
        actor_ref: who.actorRef,
        project: run.project,
        ticket_id: run.ticket_id,
        workspace_uid: now.workspace_uid,
        run_id: run.id,
        data: { reason, ...data },
        at,
      });
      return { run: ended, ended: true, moved: false };
    })
    .immediate();
}

// ── Forget ──────────────────────────────────────────────────────────────────

/**
 * End a live run as lost on his word alone: one hc can never answer about
 * (its machine gone for good, a core that lost it), which no start, stop or
 * sighting can end. Nothing is stopped: a terminal it may still have runs on.
 */
export function forgetRun(run: Run, who: Who, at: number): { run: Run; ended: boolean } {
  const end = endOnce(run, "lost", who, at, { data: { why: FORGOTTEN } });
  return { run: end.run, ended: end.ended };
}

// ── Stop ────────────────────────────────────────────────────────────────────

export interface Stopped {
  run: Run;
  /** hc's address of the terminal it killed; null when there was none live to kill. */
  killed: string | null;
  /** Whether the run ended now; false when it had already ended. */
  ended: boolean;
}

/**
 * Stop a run: kill its terminal and the whole tree in it, then end the run
 * as `stopped`. Idempotent: a run already ended is left as it is. A machine
 * that can't be asked throws, and the run stays live: a stop that can't
 * stop isn't one. With nothing running to kill, the run ends for what is
 * true: a program that had exited, or a terminal gone, as the watcher would
 * end it; one still being started has no terminal yet, so it ends stopped,
 * and its starter then finds it ended and kills what it made.
 *
 * It ends the run only if the run still names the terminal it looked for:
 * a start that recorded its terminal while the stop looked has one live
 * that the look missed, so the stop looks again and kills that first. A run
 * records its terminal once, so it looks again at most once.
 */
export async function stopRun(run: Run, deps: Pick<LaunchDeps, "backends" | "now">, who: Who): Promise<Stopped> {
  let seen = getRun(run.id) ?? run;
  if (seen.ended_at !== null) return { run: seen, killed: null, ended: false };
  let killed: string | null = null;
  let sighted = false;
  for (;;) {
    const backend = deps.backends[seen.terminal_backend];
    const found = await findRun(backend, { id: seen.launch_id, ref: runRef(seen) });
    if (found?.state === "live") {
      await backend.kill(found.ref);
      killed = hcAddress(found.ref);
    } else if (!isStarting(seen, deps.now())) {
      sighted = record(seen, sightingOf(found, deps.now())).some((e) => e.kind === "run.ended") || sighted;
    }
    const end = endOnce(seen, "stopped", who, deps.now(), { asSeen: true, data: killed === null ? {} : { terminal: killed } });
    if (!end.moved) return { run: end.run, killed, ended: end.ended || killed !== null || sighted };
    seen = end.run;
  }
}

// ── Clearing the way: the ticket's live run ─────────────────────────────────

/**
 * The run live on the ticket, out of the way of a new one, or a refusal
 * naming it. One whose terminal hc reports finished or no longer has (a
 * machine that restarted) ends as the watcher would end it (ledger/sightings
 * record), with no flag needed: that is a fact, not his call. One still
 * running ends only when he says to take it (`take`), stopped, its terminal
 * killed first. One devhq can't ask about is refused, take or not: a lookup
 * that failed says nothing about whether the agent still runs, and a second
 * agent in its workspace would work over it. A run another start is
 * starting can't be taken: the claim names it.
 */
async function clearWay(ask: StartAsk, deps: LaunchDeps, verb: string): Promise<{ run: number; reason: EndReason } | null> {
  const live = liveRunOfTicket(ask.ticket.id);
  if (!live) return null;
  const slug = ask.ticket.slug;
  const home = deps.home ?? hostname();
  const where = `${live.harness} on ${live.machine ?? home}`;
  if (isStarting(live, deps.now())) {
    throw new DevhqError(`${slug} is being started already: run #${live.id}, ${where}.`, "RUN_CLAIMED", {
      hint: `devhq peek ${slug} shows it once it is up.`,
    });
  }
  const backend = deps.backends[live.terminal_backend];
  let found: TerminalFacts | null;
  try {
    found = await findRun(backend, { id: live.launch_id, ref: runRef(live) });
  } catch (err) {
    throw new DevhqError(`${slug} has a live run, #${live.id}, ${where}, and devhq couldn't tell if the old agent is still running: ${messageOf(err)}`, "RUN_CLAIMED", {
      hint: `Try again once Herdr answers: devhq ${verb} ${slug}${ask.take ? " --take" : ""}.`,
    });
  }
  if (found === null || found.state === "finished") {
    record(live, sightingOf(found, deps.now()));
    const ended = getRun(live.id)!;
    if (ended.ended_at === null) {
      // Its terminal changed while it was looked up: it is someone's live run after all.
      throw new DevhqError(`${slug} already has a live run: #${live.id}, ${where}.`, "RUN_CLAIMED");
    }
    return { run: live.id, reason: ended.end_reason! };
  }
  if (!ask.take) {
    const address = hcAddress(found.ref);
    throw new DevhqError(`${slug} already has an agent on it: run #${live.id}, ${where}, in ${address}.`, "RUN_CLAIMED", {
      hint: `Open its chat (devhq open ${slug}), stop it (devhq stop ${slug}), or stop it and start in its place: devhq ${verb} ${slug} --take`,
    });
  }
  const stopped = await stopRun(live, deps, ask);
  return { run: live.id, reason: stopped.run.end_reason ?? "stopped" };
}

// ── Where it runs ───────────────────────────────────────────────────────────

/**
 * Every start runs on home for now: a workspace is made, and wired, on the
 * machine devhq runs on (harness/shared mergeJsonInto refuses another), so
 * a session elsewhere would have no workspace to work in.
 */
function refuseElsewhere(machine: Machine, home: string): void {
  if (machine === null) return;
  throw new DevhqError(`devhq starts agents on ${home} only, for now, not on ${machine}.`, "START_ELSEWHERE", {
    why: `A start makes and wires its workspace on ${home}, the machine devhq runs on, and a session on ${machine} couldn't work in it.`,
    hint: `Leave out --on, or say --on ${home}.`,
  });
}

/** The workspace a start runs in: the ticket's (or, for a resume, its run's), or one to make. */
type Place =
  | { kind: "found"; ws: Workspace; repo: string }
  | { kind: "make"; dir: string; branch: string; repo: string; config: DevhqConfig };

function placeFor(ask: StartAsk, home: string): Place {
  const t = ask.ticket;
  if (ask.resume) {
    const from = ask.resume;
    const ws = from.workspace_uid ? getWorkspaceByUid(from.workspace_uid) : null;
    if (!ws || ws.removed_at !== null || !existsSync(from.folder)) {
      throw new DevhqError(`Run #${from.id}'s workspace is gone (${from.folder}), so its conversation can't be carried on there.`, "RESUME_NO_WORKSPACE", {
        hint: `devhq start ${t.slug} starts afresh.`,
      });
    }
    return { kind: "found", ws, repo: lookupProject(ws.project, { requireRepoOnDisk: true }).repo };
  }
  const ws = getWorkspaceByTicketId(t.id);
  if (ws) {
    if (ws.machine !== null) refuseElsewhere(ws.machine, home);
    if (!existsSync(ws.dir)) {
      throw new DevhqError(`${t.slug}'s workspace ${ws.branch} is in the ledger, but its folder is missing: ${ws.dir}`, "WORKSPACE_MISSING", {
        hint: `Put the folder back, or remove the workspace (devhq workspace cleanup ${ws.branch} --project ${ws.project}) and start again.`,
      });
    }
    return { kind: "found", ws, repo: lookupProject(ws.project, { requireRepoOnDisk: true }).repo };
  }
  const repo = lookupProject(t.project, { requireRepoOnDisk: true }).repo;
  const { config } = readConfig(repo);
  // A new workspace is named for its ticket, as v1's `workspace create <slug> --ticket <slug>`.
  return { kind: "make", dir: workspaceDir(config, t.slug), branch: t.slug, repo, config };
}

/** The workspace as an adapter needs it: its folder and its machine. */
const workspaceInfoOf = (ws: Workspace): WorkspaceInfo => ({ root: ws.dir, machine: ws.machine });

/** Its services' addresses, for the start's report. Shown only: a project whose ports can't be read has none to show. */
function urlsOf(ws: Workspace, repo: string): Started["workspace"]["urls"] {
  try {
    const { config } = readConfig(repo);
    return workspaceRoutes(ws, config.services).map((r) => ({ service: r.serviceName, url: urlFor(r), port: r.port }));
  } catch (err) {
    logWarn("core", "start_urls_unread", { workspace: ws.dir, ...toErrorPayload(err) });
    return [];
  }
}

// ── The spawn check ─────────────────────────────────────────────────────────

/**
 * Memory and the harness on its machine; each refuses with why and the way
 * past it. Fuel is read beside them, for the start's report only: it never
 * stops a start. Returns the fuel and the notes.
 */
async function spawnCheck(ask: StartAsk, harness: Harness, deps: LaunchDeps, where: string): Promise<{ fuel: FuelGauge | null; notes: string[] }> {
  const what = `${harness.id} on ${ask.ticket.slug}`;
  const notes: string[] = [];
  const gate = (deps.memory ?? memoryGate)(ask.machine);
  if (gate.state === "low") {
    if (!ask.force.lowMemory) throw memoryRefusal(gate, what);
    notes.push(`Started with low memory (--force-low-memory): ${gate.why}`);
  }
  const [reading, available] = await Promise.all([
    harness.usage ? harness.usage().catch(() => null) : Promise.resolve(null),
    harness.available(ask.machine),
  ]);
  const fuel = harness.usage ? gaugeFrom({ harness: harness.id, reading }, deps.now()) : null;
  if (!available.ok) {
    throw new DevhqError(`Can't start ${harness.id} on ${where}: ${available.why}.`, "HARNESS_UNAVAILABLE", {
      hint: ask.harness === "claude" ? "Start another harness with --harness codex." : "Start another harness with --harness claude.",
    });
  }
  return { fuel, notes };
}

// ── Start ───────────────────────────────────────────────────────────────────

const harnessOf = (deps: LaunchDeps, id: HarnessId): Harness => (deps.harness ?? ((h) => HARNESS[h]))(id);

/** Start an agent on a ticket: the whole of `devhq start` (and of a resume), as the file's head describes. */
export async function startAgent(ask: StartAsk, deps: LaunchDeps): Promise<Started> {
  const home = deps.home ?? hostname();
  const harness = harnessOf(deps, ask.harness);
  const t = ask.ticket;
  const verb = ask.resume ? "resume" : "start";
  refuseElsewhere(ask.machine, home);
  if (ask.resume && (!harness.can.resume || ask.resume.harness_session_id === null)) {
    throw new DevhqError(`devhq can't carry on run #${ask.resume.id}: ${harness.can.resume ? "it has no record of its conversation" : `${harness.id} can't be resumed`}.`, "RESUME_UNKNOWN", {
      hint: `devhq start ${t.slug} starts afresh.`,
    });
  }

  const replaced = await clearWay(ask, deps, verb);
  const place = placeFor(ask, home);
  const launchId = randomUUID();
  // The claim: from here on, a failure ends this run as failed. For --next, in one transaction with the ticket
  // being ready still: a dependency added or its status changed since the queue was read leaves it unclaimed.
  const run = getDb()
    .transaction(() => {
      if (ask.ready && !isReady(t.id)) {
        throw new DevhqError(`${t.slug} isn't ready any more: its status, or what it depends on, changed since the queue was read.`, "TICKET_NOT_READY");
      }
      return createRun({
        ticket_id: t.id,
        workspace_uid: null,
        project: t.project,
        folder: ask.resume ? ask.resume.folder : place.kind === "found" ? place.ws.dir : place.dir,
        harness: harness.id,
        machine: ask.machine,
        terminal_backend: "hc",
        terminal_id: null,
        launch_id: launchId,
        trust: ask.trust,
        started_by: ask.actor,
        started_at: deps.now(),
      });
    })
    .immediate();

  let backend: Terminal = deps.backends.hc;
  // A resume always opens with its line: --no-kickoff is for a fresh start.
  const kickoff = ask.resume ? true : ask.kickoff;
  // What the terminal backend may have started for this launch: nothing yet, a terminal it didn't name (its answer failed), or the one it named.
  let made: "nothing" | "unnamed" | TerminalRef = "nothing";
  try {
    const { fuel, notes } = await spawnCheck(ask, harness, deps, home);

    let ws: Workspace;
    if (place.kind === "found") {
      ws = place.ws;
    } else {
      const templateName = place.config.project.default_template;
      const template = templateName ? findTemplate(templateName, place.repo) : null;
      if (templateName && !template) notes.push(`Its template ${templateName} isn't there, so none was applied.`);
      ws = (await createWorkspace({ projectRoot: place.repo, config: place.config, branch: place.branch, ticketId: t.id, template, actor: ask.actor })).workspace;
    }
    // A resume runs where its conversation ran: Claude files a session under its folder.
    const cwd = ask.resume ? ask.resume.folder : ws.dir;
    // Under its lock, shared, so no run starts in a folder a cleanup is removing or a convert moving. devhq's git hooks go
    // in there too, again each time (it changes nothing when they are as this devhq writes them), so the co-author
    // trailer and the secret scan stand wherever an agent works, in a workspace made before devhq installed them, or
    // given older ones, included.
    const placed = await withLockedWorkspace(
      ws,
      `devhq ${verb}`,
      (locked) => {
        ws = locked;
        if (locked.machine === null) for (const skipped of installGitHooks(locked).skipped) notes.push(`No devhq git hooks in ${skipped}.`);
        // Its ticket's images as they are now, mending a copy that missed an add or a removal.
        copyTicketImagesInto(locked);
        return placeRun(run.id, { uid: locked.uid, folder: cwd });
      },
      { mode: "shared" },
    );
    if (!placed) throw endedWhileStarting(run.id);

    const info = workspaceInfoOf(ws);
    const wired = await harness.wire(info);
    for (const skipped of wired.skipped) notes.push(`Left as it was: ${skipped}.`);

    const name = sessionName(home, harness.id, t.slug);
    const remote = harness.can.remoteChat ? name : null;
    const resume = conversationOf(ask.resume);
    const launch = harness.sessionArgv({
      workspace: info,
      launchId,
      trust: ask.trust,
      kickoff,
      remoteName: remote ?? undefined,
      model: ask.model,
      effort: ask.effort,
      resume,
    });
    const runSpec = {
      machine: ask.machine,
      argv: launch.argv,
      cwd,
      env: launch.env,
      unset: launch.unset,
      labels: runLabels({ launchId, workspaceUid: ws.uid, ticket: t }),
      name,
    };
    made = "unnamed";
    let ref: TerminalRef;
    try {
      ref = await backend.run(runSpec);
    } catch (err: unknown) {
      if (err instanceof DevhqError && err.code === "HC_NOT_INSTALLED" && ask.machine === null && deps.backends.tmux) {
        backend = deps.backends.tmux;
        ref = await backend.run(runSpec).catch((tmuxErr: unknown) => {
          if (runStartedNothing(tmuxErr)) made = "nothing";
          throw tmuxErr;
        });
        notes.push("Herdr Core (hc) was not found on PATH; started in a local tmux session instead.");
      } else {
        if (runStartedNothing(err)) made = "nothing";
        throw err;
      }
    }
    made = ref;
    const address = hcAddress(ref);
    const startedAt = deps.now();
    const told = launchLine({ kickoff, resume });
    const recorded = getDb()
      .transaction((): Run | null => {
        if (!recordRunTerminal(run.id, ref, backend.id === "tmux" ? "tmux" : "hc")) return null;
        appendEvent({
          kind: "run.started",
          actor: ask.actor,
          actor_ref: ask.actorRef,
          project: t.project,
          ticket_id: t.id,
          workspace_uid: ws.uid,
          run_id: run.id,
          data: {
            harness: harness.id,
            terminal: address,
            backend: backend.id,
            trust: ask.trust,
            kickoff: told !== null,
            ...(ask.resume ? { resumed: ask.resume.id } : {}),
            ...(replaced ? { replaced: replaced.run } : {}),
          },
          at: startedAt,
        });
        return getRun(run.id);
      })
      .immediate();
    if (!recorded) throw endedWhileStarting(run.id);

    const repos = workspaceRepos(ws).length;
    return {
      run: recorded,
      ticket: { slug: t.slug, title: t.title, project: t.project },
      harness: harness.id,
      machine: home,
      workspace: { dir: ws.dir, branch: ws.branch, project: ws.project, repos, made: place.kind === "make", urls: urlsOf(ws, place.repo) },
      terminal: address,
      name,
      attach: backend.attachArgv(ref),
      told,
      fuel,
      remote,
      replaced,
      resumed: ask.resume?.id ?? null,
      notes,
    };
  } catch (err) {
    // A terminal started before the failure (or the failure was the backend's answer, after it had started one) is killed.
    const cleanup: Cleanup = made === "nothing" ? { killed: [] } : await killLaunched(backend, launchId, ask.machine, made === "unnamed" ? null : made);
    if ("left" in cleanup) throw leftRunning(run, cleanup.left, { harness: harness.id, slug: t.slug, launchId, why: messageOf(err) });
    endOnce(run, "failed", ask, deps.now(), { data: { why: messageOf(err) } });
    const said = cleanup.killed.length === 0 ? null : `devhq stopped what ${backend.id === "tmux" ? "tmux" : "Herdr"} had started for it (${cleanup.killed.join(", ")}).`;
    if (err instanceof DevhqError) throw said ? new DevhqError(`${sentence(err.message)} ${said}`, err.code, err.detail) : err;
    throw new DevhqError(`devhq couldn't start ${harness.id} on ${t.slug}: ${said ? `${sentence(messageOf(err))} ${said}` : messageOf(err)}`, "START_FAILED", {
      hint: `Nothing was left running; run #${run.id} is recorded as failed.`,
    });
  }
}

/**
 * The conversation a resume carries on, read again once the run it was in
 * is out of the way: a /clear while the takeover looked that run up moved
 * it to another of its own (ledger/runs recordHarnessSession), and an
 * ended run's never moves again.
 */
function conversationOf(from: Run | undefined): { sessionId: string } | undefined {
  const id = from ? (getRun(from.id)?.harness_session_id ?? from.harness_session_id) : null;
  return id === null ? undefined : { sessionId: id };
}

/**
 * The refusal for a run that ended while it was being started: he stopped
 * it, or the watcher found no terminal for it after LAUNCH_GRACE_MS (a
 * start that took that long, making its workspace) and took it for lost.
 */
function endedWhileStarting(runId: number): DevhqError {
  const reason = getRun(runId)?.end_reason;
  return reason === "stopped"
    ? new DevhqError("It was stopped while it was being started.", "RUN_STOPPED", {
        hint: "Start it again if that wasn't meant.",
      })
    : new DevhqError(`Its run ended (${reason ?? "gone"}) while it was being started.`, "RUN_ENDED", {
        why: `A run with no terminal for over ${LAUNCH_GRACE_MS / 1000} s reads as lost to the watcher; making its workspace took that long.`,
        hint: "Start it again: its workspace is made now, so it starts at once.",
      });
}

/** What a failed launch's cleanup did: the terminals it killed, or why one may still be running, and which when it knows. */
type Cleanup = { killed: string[] } | { left: Leftover };
interface Leftover {
  why: string;
  ref: TerminalRef | null;
}

/**
 * Kill what a failed launch made: the terminal hc answered with, else any
 * carrying its label (hc may have started it before the failure). One hc
 * can't list, or won't kill, is left, and said so: never "nothing".
 */
async function killLaunched(hc: TerminalBackends["hc"], launchId: string, machine: Machine, made: TerminalRef | null): Promise<Cleanup> {
  const failed = (err: unknown, ref: TerminalRef | null): Cleanup => {
    logWarn("core", "start_cleanup_failed", { launchId, ...toErrorPayload(err) });
    return { left: { why: messageOf(err), ref } };
  };
  let refs: TerminalRef[];
  try {
    refs = made ? [made] : (await hc.list({ machine, labels: { [RUN_LABEL]: launchId } })).filter((t) => t.state === "live").map((t) => t.ref);
  } catch (err) {
    return failed(err, null);
  }
  const killed: string[] = [];
  for (const ref of refs) {
    try {
      await hc.kill(ref);
    } catch (err) {
      return failed(err, ref);
    }
    killed.push(hcAddress(ref));
  }
  return { killed };
}

/**
 * The refusal for a failed start whose terminal may still be running. Its
 * run stays live (unless he stopped it meanwhile), holding the ticket, so
 * no other start works over an agent devhq couldn't stop; once hc answers,
 * the watcher or devhq stop ends it for what hc then reports. The terminal,
 * when known, is recorded on the run, so stop and Peek find it by its id.
 */
function leftRunning(run: Run, left: Leftover, o: { harness: HarnessId; slug: string; launchId: string; why: string }): DevhqError {
  if (left.ref) recordRunTerminal(run.id, left.ref);
  const held = getRun(run.id)?.ended_at === null;
  const kill = left.ref ? `Herdr's command hc kill ${hcAddress(left.ref)} stops it` : `Herdr's command hc ls --label ${RUN_LABEL}=${o.launchId} finds it, and hc kill stops it`;
  return new DevhqError(
    `devhq couldn't start ${o.harness} on ${o.slug}: ${sentence(o.why)} Nor could it stop what Herdr may have started for it: ${sentence(left.why)}`,
    "START_LEFT_RUNNING",
    {
      ...(held ? { why: `Run #${run.id} stays live, holding the ticket, so no other agent starts over it.` } : {}),
      hint: `The terminal may still be running: ${kill}.${held ? ` Or devhq stop ${o.slug}, once Herdr answers, stops it and ends the run.` : ""}`,
    },
  );
}

/**
 * `devhq start --next`: the first ticket in the ready queue that this start
 * claims. Each is claimed atomically, ready still as it is claimed; one
 * another start took first, or that isn't ready any more, is passed over
 * for the next.
 */
export async function startNext(queue: readonly Ticket[], ask: Omit<StartAsk, "ticket" | "take" | "resume" | "ready">, deps: LaunchDeps): Promise<Started> {
  for (const ticket of queue) {
    try {
      return await startAgent({ ...ask, ticket, take: false, ready: true }, deps);
    } catch (err) {
      if (err instanceof DevhqError && (err.code === "RUN_CLAIMED" || err.code === "TICKET_NOT_READY")) continue;
      throw err;
    }
  }
  throw new DevhqError("No ticket is ready to start.", "NOTHING_READY", {
    why: "A ticket is ready when its status is refined (ready), every ticket it depends on is done or archived, and no agent is on it.",
    hint: "devhq ticket ready lists the queue; devhq ticket status <slug> refined makes one ready.",
  });
}

// ── Resume ──────────────────────────────────────────────────────────────────

/**
 * The run whose conversation a resume carries on: the ticket's latest that
 * devhq knows the harness's own session id for. Never "the newest
 * transcript": a run whose id never arrived can't be resumed, only started
 * afresh. An adopted run, or one of a harness with no identity hook (pi,
 * agy), has none.
 */
export function resumableRun(ticket: Pick<Ticket, "id" | "slug">): Run {
  const run = runsOfTicket(ticket.id).find((r) => r.harness_session_id !== null);
  if (!run) {
    throw new DevhqError(`devhq has no record of a conversation on ${ticket.slug} to carry on.`, "RESUME_UNKNOWN", {
      why: "A resume needs the harness's own session id, which a session devhq started reports at its start.",
      hint: `devhq start ${ticket.slug} starts afresh.`,
    });
  }
  return run;
}

/** The terminal a hand-started session runs in, killed with its tree (Peek's Stop on a session no run claims). */
export async function stopTerminal(backends: TerminalBackends, ref: TerminalRef): Promise<string> {
  await backends.hc.kill(ref);
  return hcAddress(ref);
}
