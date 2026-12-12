#!/usr/bin/env bun
/**
 * The hc Terminal backend against the real hc core: the proof that what the
 * contract suite checks on the stand-in holds on hc itself. Not part of
 * `bun test`, because it starts real terminals.
 *
 *   bun scripts/hc-smoke.ts           the backend's calls
 *   bun scripts/hc-smoke.ts attach    Peek's terminal, through devhq's real WebSocket route
 *
 * It starts only plain programs (sleep, sh -c 'echo …', bash -c 'exit 3',
 * and env(1) given names no program has), never an agent. Each is named devhq-smoke-<nonce>-<what> and labelled
 * devhq.smoke=1 and devhq.smoke.id=<nonce>. It touches no other terminal:
 * every list and the events stream are filtered by that nonce label, and it
 * reads, sends to, kills and removes only terminals its own runs returned,
 * after checking they carry the label. Everything it started is killed and
 * removed at the end, also when a step fails or it is interrupted.
 *
 * hc finds its core through the login's own paths, so hc runs with the real
 * HOME even when this script runs under a scratch one. Exits non-zero if a
 * step fails.
 *
 * `attach` checks Peek's terminal (ui-spec 2.6.1) end to end: it starts its
 * own labelled bash (--norc --noprofile) and less, puts each on a ticket of
 * a scratch ledger as a run, serves devhq's pages in this process on a free
 * loopback port, and holds each through the page's WebSocket route as a
 * browser would (Origin and all): types, resizes, lets go, and checks the
 * program keeps running and what size the terminal is given back, alone
 * and with a second viewer (a framed attach of its own, as Herdr's pane
 * would be). The pages' Herdr backend is fenced to this run's terminals:
 * every call that names a terminal checks the label first, a listing or
 * the events stream asks only for this run's label, and it never runs
 * `hc machine`. It runs nothing but bash, less and hc itself.
 */
import { spawnSync } from "child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir, userInfo } from "os";
import { join } from "path";
import { HcConnection, KIND, u32le } from "../src/core/agents/hc-wire";
import { findRun, RUN_LABEL, type RunSpec, type Terminal, type TerminalEvent, type TerminalFacts, type TerminalRef } from "../src/core/agents/terminal";
import { hcAddress, hcTerminal, programArgv } from "../src/core/agents/terminal-hc";
import { startServer } from "../src/commands/ui";
import { setDbPath } from "../src/core/db";
import { eventsSince } from "../src/core/ledger/events";
import { createRun } from "../src/core/ledger/runs";
import { createTicket } from "../src/core/tickets";
import { webContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { terminalPath } from "../src/web/terminal-socket";

const nonce = Math.random().toString(36).slice(2, 8);
const SMOKE = { "devhq.smoke": "1", "devhq.smoke.id": nonce };
const env = { ...process.env, HOME: userInfo().homedir };
const terminal = hcTerminal({ env });
const cwd = realpathSync(mkdtempSync(join(tmpdir(), "devhq-smoke-")));
const started: TerminalRef[] = [];
const events: TerminalEvent[] = [];
const streamDone = new AbortController();
let failed = 0;

function step(name: string, ok: boolean, detail = ""): boolean {
  if (!ok) failed++;
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? `  ${detail}` : ""}`);
  return ok;
}

/** Run one hc command directly, for the raw shapes the backend parses. Only ever aimed at this script's terminals. */
function hcRaw(args: string[]) {
  const r = spawnSync("hc", args, { encoding: "utf8", env, timeout: 30_000 });
  return { code: r.status, stdout: r.stdout ?? "", stderr: (r.stderr ?? "").trim() };
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Its facts once it has finished, or as they last were when `timeoutMs` ran out. */
async function settle(ref: TerminalRef, timeoutMs = 15_000): Promise<TerminalFacts | null> {
  let facts: TerminalFacts | null = null;
  await until(async () => (facts = await terminal.get(ref))?.state === "finished", timeoutMs);
  return facts;
}

async function run(what: string, over: Partial<RunSpec>): Promise<TerminalRef> {
  const ref = await terminal.run({
    machine: null,
    argv: ["sleep", "120"],
    cwd,
    labels: { ...SMOKE, [RUN_LABEL]: `smoke-${nonce}-${what}` },
    name: `devhq-smoke-${nonce}-${what}`,
    ...over,
  });
  started.push(ref);
  return ref;
}

const ours = (f: TerminalFacts | null) => f?.labels["devhq.smoke.id"] === nonce;
const show = (f: TerminalFacts | null) =>
  f ? `${hcAddress(f.ref)} ${f.state} status=${f.status} exit=${f.exitCode} pid=${f.pid} fg=${f.foregroundPid}` : "null";

/** Kill and remove what this run started, checking each is ours first. */
async function cleanUp(): Promise<void> {
  streamDone.abort();
  for (const ref of started) {
    try {
      const facts = await terminal.get(ref);
      if (facts && !ours(facts)) {
        step(`cleanup: ${hcAddress(ref)} isn't ours, left alone`, false, JSON.stringify(facts.labels));
        continue;
      }
      if (facts) {
        await terminal.kill(ref);
        hcRaw(["rm", "--json", hcAddress(ref)]);
      }
    } catch (err) {
      step(`cleanup: ${hcAddress(ref)}`, false, (err as Error).message);
    }
  }
  // list is live terminals only: ask hc for finished ones too.
  const all = hcRaw(["ls", "--json", "--all", "--label", `devhq.smoke.id=${nonce}`]);
  const left = all.code === 0 ? (JSON.parse(all.stdout) as { terminals: { address: string }[] }).terminals.map((t) => t.address) : [all.stderr];
  step("cleanup: nothing of this run is left in hc", left.length === 0, left.join("; "));
  rmSync(cwd, { recursive: true, force: true });
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    console.log(`\n${sig}: cleaning up`);
    void cleanUp().then(() => process.exit(130));
  });
}

async function main(): Promise<void> {
  console.log(`hc smoke ${nonce}: ${hcRaw(["--version"]).stdout.trim()}, terminals in ${cwd}`);
  const machines = await terminal.machines!();
  step("machines", true, machines.length ? machines.map((m) => `${m.name}=${m.state}`).join(", ") : "(none added on this core)");

  // run, get
  const sleeper = await run("sleep", {});
  const got = await terminal.get(sleeper);
  step("run + get: live, with its folder and labels", got?.state === "live" && got.cwd === cwd && ours(got) && got.status === "unknown", show(got));
  const raw = JSON.parse(hcRaw(["get", "--json", hcAddress(sleeper)]).stdout) as Record<string, unknown>;
  console.log(`  real get keys: ${Object.keys(raw).sort().join(" ")}`);
  console.log(`  real argv: ${JSON.stringify(raw.argv)}  die_with_parent=${raw.die_with_parent} notify=${raw.notify} parent=${raw.parent}`);
  // hc takes a first word that names a template for the template: every program goes through env.
  step("a plain program reaches hc through env --", JSON.stringify(raw.argv) === JSON.stringify(["env", "--", "sleep", "120"]), JSON.stringify(raw.argv));

  // events: opened with one live terminal of ours
  const stream = (async () => {
    for await (const e of terminal.events!({ labels: SMOKE }, streamDone.signal)) events.push(e);
  })().catch((err) => step("events stream", false, (err as Error).message));
  await until(() => events.length > 0);
  const snapshot = events[0];
  step(
    "events: opens with a snapshot of the matching live terminals",
    snapshot?.kind === "snapshot" && snapshot.terminals.length === 1 && snapshot.terminals[0].ref.id === sleeper.id,
    snapshot?.kind === "snapshot" ? `seq ${snapshot.seq}, ${snapshot.terminals.map(show).join("; ")}` : JSON.stringify(snapshot),
  );

  // list (one events snapshot), findRun
  const listed = await terminal.list({ labels: SMOKE });
  step("list by label: only ours, with its labels", listed.length === 1 && listed[0].ref.id === sleeper.id && ours(listed[0]), listed.map(show).join("; "));
  const found = await findRun(terminal, { id: `smoke-${nonce}-sleep`, ref: null });
  step("findRun by its devhq.run label", found?.ref.id === sleeper.id, show(found));
  step("get of a terminal that isn't there is null", (await terminal.get({ machine: null, id: `devhq-smoke-${nonce}-none` })) === null);

  // read, and an environment reaching the program
  const echoSpec = {
    argv: ["sh", "-c", "echo devhq-smoke-hello; echo env $DEVHQ_SMOKE_ENV; sleep 120"],
    env: { DEVHQ_SMOKE_ENV: "env-reached" },
  };
  const echo = await run("echo", echoSpec);
  // hc keeps the argv it was given: env's own `--` must reach env, not be taken by hc's parser.
  const echoArgv = (JSON.parse(hcRaw(["get", "--json", hcAddress(echo)]).stdout) as { argv?: string[] }).argv;
  step("argv reached hc as given, env -- and all", JSON.stringify(echoArgv) === JSON.stringify(programArgv(echoSpec)), JSON.stringify(echoArgv));
  let screen = { text: "", complete: false };
  const printed = await until(async () => {
    screen = await terminal.read(echo, { lines: 50 });
    return screen.text.includes("devhq-smoke-hello") && screen.text.includes("env-reached");
  });
  step("read shows what it printed; env reached the program", printed, `complete=${screen.complete} ${JSON.stringify(screen.text.trim())}`);

  // a program that ends on its own
  const exits = await run("exit3", { argv: ["bash", "-c", "exit 3"] });
  const ended = await settle(exits);
  step("a program that exits 3 reads finished, exit code 3", ended?.state === "finished" && ended.exitCode === 3, show(ended));

  // argv is never a shell line, even one word with shell signs in it. As a line this exits 5;
  // as a program, there is none by that name, and env(1) exits 127.
  const word = await settle(await run("word", { argv: ["echo devhq-smoke-line; exit 5"] }), 5_000);
  step("one word with shell signs is run as a program, not a shell line", word?.exitCode === 127, show(word));
  // A name GNU env would read as its own -S, splitting it and running the shell (exit 5), if not after `--`.
  const optionLike = await settle(await run("optname", { argv: ["-S sh -c 'exit 5'"] }), 5_000);
  step("a name that looks like an option to env is run as a program, not split", optionLike?.exitCode === 127, show(optionLike));

  // send and interrupt (v2.x only), on our own plain programs
  step("send to a live terminal (v2.x)", (await terminal.send(sleeper, "devhq-smoke typed this")) === "sent");
  await terminal.interrupt(echo);
  const interrupted = await settle(echo, 5_000);
  step("interrupt (v2.x) sends ctrl+c to a plain program, which ends it", interrupted?.state === "finished", show(interrupted));

  const later = JSON.parse(hcRaw(["get", "--json", hcAddress(sleeper)]).stdout) as Record<string, unknown>;
  console.log(`  real get keys a few seconds on: ${Object.keys(later).sort().join(" ")}`);

  // kill, twice
  await terminal.kill(sleeper);
  const killed = await terminal.get(sleeper);
  step("kill: finished", killed?.state === "finished", show(killed));
  const again = hcRaw(["kill", "--json", hcAddress(sleeper)]);
  console.log(`  real second kill: exit ${again.code} ${again.code === 0 ? "(the record)" : again.stderr}`);
  await terminal.kill(sleeper);
  step("kill again is fine", true);
  step("send to a finished terminal is gone (v2.x)", (await terminal.send(sleeper, "x")) === "gone");

  // events seen
  const exitOf = (ref: TerminalRef) => events.find((e) => e.kind === "exit" && e.ref.id === ref.id);
  await until(() => !!exitOf(sleeper) && !!exitOf(exits));
  step("events: exit 3 came through", (exitOf(exits) as { exitCode?: number } | undefined)?.exitCode === 3, JSON.stringify(exitOf(exits)));
  step("events: the kill came through", !!exitOf(sleeper), JSON.stringify(exitOf(sleeper)));
  console.log("  waiting for a heartbeat (hc sends one every 15 s)…");
  await until(() => events.some((e) => e.kind === "heartbeat"), 20_000);
  const beat = events.find((e) => e.kind === "heartbeat");
  step("events: a heartbeat with the seq", !!beat, JSON.stringify(beat));
  const seqs = events.map((e) => e.seq);
  step("events: seq only rises", seqs.every((s, i) => i === 0 || s >= seqs[i - 1]), seqs.join(" "));
  console.log(`  events: ${events.map((e) => (e.kind === "snapshot" ? `snapshot@${e.seq}` : e.kind === "heartbeat" ? `heartbeat@${e.seq}` : `${e.kind}:${e.ref.id}@${e.seq}`)).join(", ")}`);
  const stopping = Date.now();
  streamDone.abort();
  await stream;
  const took = Date.now() - stopping;
  step("events: stops at once when aborted", took < 1_000, `${took} ms`);
}

// ── attach: Peek's terminal through devhq's WebSocket route ────────────────

/** Its record, after checking it is this run's: every call that names a terminal comes through here first. */
async function oursOrThrow(ref: TerminalRef): Promise<TerminalFacts> {
  const f = await terminal.get(ref);
  if (!ours(f)) throw new Error(`${hcAddress(ref)} isn't this smoke's: refused`);
  return f!;
}

/** The real hc backend, fenced to this run's terminals, for the pages this script serves. */
function fenced(t: Terminal): Terminal {
  const refuse = async (): Promise<never> => {
    throw new Error("the smoke's pages never send to or interrupt a terminal");
  };
  return {
    ...t,
    get: async (ref, signal) => {
      const f = await t.get(ref, signal);
      return f && ours(f) ? f : null;
    },
    list: (q, signal) => t.list({ ...q, labels: { ...q.labels, ...SMOKE } }, signal),
    read: async (ref, o) => (await oursOrThrow(ref), t.read(ref, o)),
    kill: async (ref) => (await oursOrThrow(ref), t.kill(ref)),
    attach: async (ref, ask, sink) => (await oursOrThrow(ref), t.attach!(ref, ask, sink)),
    events: (q, signal) => t.events!({ labels: { ...q.labels, ...SMOKE } }, signal),
    // Never `hc machine`.
    machines: async () => [],
    send: refuse,
    interrupt: refuse,
  };
}

/** Its size as hc has it, after checking it is this run's. */
async function sizeOf(ref: TerminalRef): Promise<string> {
  await oursOrThrow(ref);
  const t = JSON.parse(hcRaw(["get", "--json", hcAddress(ref)]).stdout) as { cols: number; rows: number };
  return `${t.cols}x${t.rows}`;
}

/** A page holding a terminal through the socket, as peek-terminal.js does. */
async function hold(host: string, target: string, cols: number, rows: number) {
  const ws = new WebSocket(`ws://${host}${terminalPath(target)}`, { headers: { origin: `http://${host}` } } as unknown as string[]);
  ws.binaryType = "arraybuffer";
  const notes: { kind: string; stream?: number; cols?: number; rows?: number }[] = [];
  let out = "";
  let stream = 0;
  let closed = false;
  ws.onmessage = (e) => {
    if (typeof e.data === "string") {
      const n = JSON.parse(e.data);
      notes.push(n);
      if (n.kind === "attached") stream = n.stream;
      return;
    }
    const bytes = new Uint8Array(e.data as ArrayBuffer);
    out += new TextDecoder().decode(bytes);
    // Credit what was taken in, as the page does once xterm has parsed it.
    ws.send(JSON.stringify({ type: "credit", stream, bytes: bytes.length }));
  };
  ws.onclose = () => (closed = true);
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject))).catch(async () => {
    // Why the upgrade was refused, as the server said it.
    const res = await fetch(`http://${host}${terminalPath(target)}`, { headers: { origin: `http://${host}`, upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } });
    throw new Error(`the socket to ${target} didn't open: ${res.status} ${await res.text()}`);
  });
  ws.send(JSON.stringify({ type: "hold", cols, rows, display: { fg: "#eaf2f5", bg: "#10181c", cursor: "#f5e8b4", cell: [8, 17] } }));
  return {
    ws,
    notes,
    out: () => out,
    closed: () => closed,
    // As the page sends them: the stream they were typed for, then the bytes.
    keys: (text: string) => {
      const bytes = new TextEncoder().encode(text);
      const frame = new Uint8Array(4 + bytes.length);
      new DataView(frame.buffer).setUint32(0, stream, true);
      frame.set(bytes, 4);
      ws.send(frame);
    },
    takeSize: (c: number, r: number) => {
      ws.send(JSON.stringify({ type: "focus", focused: true }));
      ws.send(JSON.stringify({ type: "resize", cols: c, rows: r }));
    },
  };
}

/** A second typing viewer, as Herdr's own pane on the terminal would be: a framed attach of its own. */
async function otherViewer(ref: TerminalRef, cols: number, rows: number) {
  await oursOrThrow(ref);
  const conn = await HcConnection.open({ env });
  const reply = await conn.call<{ channel: number }>("terminal.attach", { terminal: hcAddress(ref), cols, rows, history: 0 });
  conn.listen(reply.channel, (f) => {
    if (f.kind === KIND.DATA) conn.send(reply.channel, KIND.CREDIT, u32le(f.payload.length));
  });
  conn.send(reply.channel, KIND.FOCUS, new Uint8Array([1]));
  return { detach: () => (conn.send(reply.channel, KIND.CLOSE), conn.close()) };
}

async function attachCheck(): Promise<void> {
  console.log(`hc smoke ${nonce}, attach: ${hcRaw(["--version"]).stdout.trim()}, terminals in ${cwd}`);
  const ledger = mkdtempSync(join(tmpdir(), "devhq-smoke-ledger-"));
  setDbPath(join(ledger, "devhq.db"));
  const notes = join(cwd, "notes.txt");
  writeFileSync(notes, Array.from({ length: 300 }, (_, i) => `line ${i + 1} the quick brown fox`).join("\n"));
  const bash = await run("bash", { argv: ["bash", "--norc", "--noprofile"], env: { PS1: "smoke$ " } });
  const pager = await run("less", { argv: ["less", "-N", notes] });
  // Each as a run on a ticket of the scratch ledger, found by the devhq.run label run() gave it, so Peek's socket finds it as a session.
  const slugOf = (ref: TerminalRef, what: string) => {
    const t = createTicket({ project: "smoke", title: `smoke ${what}` });
    createRun({ ticket_id: t.id, project: "smoke", folder: cwd, harness: "claude", machine: null, terminal_backend: "hc", terminal_id: ref.id, launch_id: `smoke-${nonce}-${what}`, trust: "ask", started_by: "you" });
    return t.slug;
  };
  const bashTicket = slugOf(bash, "bash");
  const pagerTicket = slugOf(pager, "less");
  const hc = fenced(terminal);
  const web = webContext({ backends: { hc, tmux: { ...hc, id: "tmux", attach: undefined } }, openTranscripts: () => null, readFuel: async () => [], tidy: { doctor: () => [] }, supervising: false, regions: regionsNow });
  const server = startServer(0, "127.0.0.1", () => web);
  const host = `127.0.0.1:${server.port}`;
  try {
    // The guard: another site's page, and a client with no Origin, are refused before any upgrade.
    const refusedFrom = async (origin: string | null) =>
      (await fetch(`http://${host}${terminalPath(bashTicket)}`, { headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", ...(origin ? { origin } : {}) } })).status;
    step("socket: another site's page is refused", (await refusedFrom("http://evil.example")) === 403);
    step("socket: no Origin is refused", (await refusedFrom(null)) === 403);

    // Alone: attaching takes the headless size, he types, resizes, lets go, and it gets back the size it had.
    const before = await sizeOf(bash);
    step("bash runs headless before anyone looks", before === "200x120", before);
    const peek = await hold(host, bashTicket, 100, 30);
    await until(() => peek.notes.some((n) => n.kind === "attached") && peek.out().includes("smoke$"));
    step("held: attached, with the first paint", peek.out().includes("smoke$"), JSON.stringify(peek.notes[0]));
    peek.takeSize(100, 30);
    step("held: it takes the pane's size", await until(async () => (await sizeOf(bash)) === "100x30"), await sizeOf(bash));
    peek.keys("echo devhq-smoke-typed-$((6*7))\r");
    step("held: his keys reach bash", await until(() => peek.out().includes("devhq-smoke-typed-42")));
    // The page answers no query a program asks (peek-terminal.js), so the core must: bash asks for the device
    // attributes and the cursor's position, and this client, like the page, answers neither.
    peek.keys(`printf '\\033[c'; IFS= read -rs -t 3 -d c da; printf '\\033[6n'; IFS= read -rs -t 3 -d R cpr; echo "devhq-smoke-da1=[\${da#*[}] cpr=[\${cpr#*[}]"\r`);
    const answer = /devhq-smoke-da1=\[[?\d;]+\] cpr=\[\d+;\d+\]/;
    const answered = await until(() => answer.test(peek.out()), 10_000);
    step("held: the core answers a program's queries itself (DA1, the cursor's position)", answered, answer.exec(peek.out())?.[0] ?? "no answer");
    peek.takeSize(120, 34);
    step("held: a resize reaches it", await until(async () => (await sizeOf(bash)) === "120x34"), await sizeOf(bash));
    peek.ws.close();
    step("let go alone: it gets back the size it had (headless)", await until(async () => (await sizeOf(bash)) === before), await sizeOf(bash));
    step("let go: bash keeps running", (await oursOrThrow(bash)).state === "live");

    // T4 with a second viewer: Herdr's pane at 80x24, active first.
    const herdr = await otherViewer(bash, 80, 24);
    step("a second viewer takes 80x24", await until(async () => (await sizeOf(bash)) === "80x24"), await sizeOf(bash));
    const peek2 = await hold(host, bashTicket, 100, 30);
    await until(() => peek2.notes.some((n) => n.kind === "attached"));
    await Bun.sleep(500);
    const attached = await sizeOf(bash);
    step("T4: Peek attaching (resumed) takes nothing from the active viewer", attached === "80x24", attached);
    peek2.takeSize(100, 30);
    step("T4: Type here takes the size", await until(async () => (await sizeOf(bash)) === "100x30"), await sizeOf(bash));
    peek2.ws.close();
    const after = (await until(async () => (await sizeOf(bash)) === "80x24", 5_000)) ? "80x24" : await sizeOf(bash);
    step("T4: letting go gives the size back to the other viewer, the size it had", after === "80x24", `${after} (was 80x24)`);
    herdr.detach();
    step("the last viewer leaving: headless again", await until(async () => (await sizeOf(bash)) === "200x120"), await sizeOf(bash));

    // A full-screen program: keys, a resize, let go, and it keeps running.
    const lessHold = await hold(host, pagerTicket, 100, 30);
    await until(() => lessHold.out().includes("line 1"));
    step("less: the first paint is its screen", lessHold.out().includes("\x1b[?1049h") && lessHold.out().includes("line 1"), `${lessHold.out().length} bytes`);
    lessHold.takeSize(100, 30);
    const seen = lessHold.out().length;
    lessHold.keys("jjj");
    step("less: keys scroll it", await until(() => lessHold.out().length > seen));
    lessHold.takeSize(90, 25);
    step("less: a resize reaches it", await until(async () => (await sizeOf(pager)) === "90x25"), await sizeOf(pager));
    lessHold.ws.close();
    await Bun.sleep(500);
    step("less: let go, it keeps running", (await oursOrThrow(pager)).state === "live");
    const typed = eventsSince(0).filter((e) => e.kind === "run.typed");
    step("T9: one logbook line per hold, and nothing he typed", typed.length === 3 && typed.every((e) => !e.data.includes("devhq-smoke-typed")), `${typed.length}: ${typed.map((e) => e.data).join(" ")}`);
  } finally {
    server.stop(true);
    web.stop();
    rmSync(ledger, { recursive: true, force: true });
  }
}

try {
  await (process.argv[2] === "attach" ? attachCheck() : main());
} catch (err) {
  step("smoke", false, (err as Error).stack ?? String(err));
} finally {
  await cleanUp();
}
console.log(failed ? `\n${failed} step(s) failed.` : process.argv[2] === "attach" ? "\nPeek's terminal works against the real core." : "\nThe hc backend works against the real core.");
process.exit(failed ? 1 : 0);
