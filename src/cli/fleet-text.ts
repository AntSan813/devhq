/**
 * `devhq fleet` for a person (ui-spec 2.3): fuel, room for more, a pier per
 * machine with its sessions and services, and what Launch would start, with
 * the command. Pure: the verb's result in, lines out.
 */
import { homedir } from "os";
import { MEMORY_WORD, NOT_WORKSPACES, type Fleet, type Pier } from "../core/fleet";
import { fuelWordsOf, tighterOf } from "../core/fuel";
import { WORDS } from "../core/state-words";
import { formatDuration } from "../core/when";
import { bold, dim } from "../ui";

type Lines = string[];

const tilde = (folder: string): string => {
  const home = homedir();
  return folder === home || folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder;
};

function pierLines(p: Pier, now: number, home: string): Lines {
  const m = p.machine;
  // Not Herdr's own words for why (they may name hc in a sentence, Y9): what the page says, and the command that asks.
  const said = m.reach === "out-of-reach" ? "out of reach: its sessions read no report until it answers. See why: hc machine ls" : m.home ? "home" : NOT_WORKSPACES;
  const lines: Lines = [`${bold(m.name)}  ${dim(said)}`];
  if (p.berths.length === 0) lines.push(dim("  No sessions."));
  const width = Math.max(0, ...p.berths.map((b) => (b.boat.ticket ?? tilde(b.boat.session.folder)).length)) + 2;
  for (const { boat: b, byHand, track } of p.berths) {
    const name = b.ticket ?? tilde(b.session.folder);
    const howLong = b.since === null ? "" : `  ${formatDuration(now - b.since)}`;
    const note = track ? `  started by hand; track it: devhq adopt ${b.session.terminal} <ticket>` : byHand ? "  started by hand" : "";
    lines.push(`  ${name.padEnd(width)}${b.session.harness.padEnd(8)}${WORDS[b.word].text}${howLong}${note}`);
  }
  if (p.services !== null) {
    if (p.services.length === 0) lines.push(dim("  No services running."));
    for (const g of p.services) {
      lines.push(`  ${g.workspace.ticket ?? g.workspace.branch}: ${g.services.map((s) => `${s.name} ${s.url ?? (s.port === null ? "" : `:${s.port}`)}`.trimEnd()).join(" · ")}`);
    }
  }
  if (!m.home && m.reach === "reachable") lines.push(dim(`  devhq makes workspaces on ${home}. Doctor checks Herdr's machines: devhq doctor`));
  return lines;
}

export function fleetText(f: Fleet): Lines {
  const lines: Lines = [];
  if (f.fuel.length > 0) {
    lines.push(bold("Fuel"));
    for (const g of f.fuel) lines.push(`  ${g.harness.padEnd(8)}${fuelWordsOf(g, f.at)}`);
    lines.push("");
  }

  lines.push(bold("Room for more"));
  const width = Math.max(8, ...f.room.machines.map((r) => r.machine.name.length + 2));
  for (const r of f.room.machines) lines.push(`  ${r.machine.name.padEnd(width)}${MEMORY_WORD[r.memory.state]}: ${r.memory.why}`);
  lines.push(dim(`  devhq starts agents on ${f.home} only.`));
  lines.push("");

  for (const p of f.piers) lines.push(...pierLines(p, f.at, f.home), "");
  if (f.unanswered.length > 0) lines.push(...f.unanswered.map((u) => dim(`Herdr's other machines are unknown: ${u.why}`)), "");

  const l = f.launch;
  lines.push(bold("Launch"));
  if (l.chosen.ticket === null) {
    lines.push(dim("  No ticket is ready to start: one is ready once you mark it Ready and what it waits on is done."));
  } else {
    const next = l.tickets[0];
    lines.push(`  Next in line: ${next.slug}  ${next.title}`);
    if (l.chosen.harness === null) lines.push(dim("  No harness can start now: each says why below."));
    else if (l.chosen.machine === null) lines.push(dim(`  No machine can take a start now: ${l.machines.map((m) => `${m.machine.name} ${m.refused}`).join(", ")}.`));
    else lines.push(`  devhq start ${l.chosen.ticket} --harness ${l.chosen.harness}`);
  }
  for (const h of l.harnesses) {
    const figure = h.gauge && (h.gauge.known ? tighterOf(h.gauge) : null);
    const fuel = h.gauge === null ? "" : figure ? `${figure.pct}% of ${figure.of}` : "fuel unknown";
    lines.push(`  ${h.harness.padEnd(8)}${[fuel, h.refused && `can't start: ${h.refused}`].filter(Boolean).join(" · ")}`.trimEnd());
  }
  return lines;
}
