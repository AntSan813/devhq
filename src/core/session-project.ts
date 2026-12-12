/**
 * Mapping a chat to a project: a chat started manually, on
 * no ticket, takes its Herdr terminal's `devhq.project` label, and
 * sessions.ts reads that label back for every session, so the Deck, Fleet
 * and Canvas all show it under that project. No table holds the mapping:
 * the label lives with the terminal, and goes when it does.
 *
 * One function decides and makes the change, for the CLI verb, the Deck's
 * picker and the Chrome bridge alike.
 */
import { hcAddress } from "./agents/terminal-hc";
import { PROJECT_LABEL, projectLabelOf } from "./agents/terminal";
import type { Facts, TerminalBackends } from "./facts";
import { logWarn, toErrorPayload } from "./logger";
import { holdOf, sessionsOf, type Session } from "./sessions";
import { DevhqError } from "../ui";

export interface ProjectMapping {
  /** The terminal's address: "t3", or "workstation/t3". */
  terminal: string;
  /** The project it is mapped to now; null when it was cleared. */
  project: string | null;
  /** What it was mapped to before. */
  was: string | null;
}

/**
 * Why a session can't be mapped to a project, or null when it can: a live
 * Herdr terminal in reach (hc labels its terminals; tmux keeps no labels it
 * can change), on no ticket (whose ticket says its project), and not an
 * orchestrator (whose label says what it serves). The Deck offers its
 * picker on exactly these (needs.ts Boat.mappable).
 */
export function whyNotMappable(s: Session): string | null {
  const hold = holdOf(s);
  if (hold === null) return "it has no live terminal in reach";
  if (hold !== "herdr") return "only a Herdr terminal carries a project label";
  if (s.ticket) return `it is on ${s.ticket.slug}, whose project it follows`;
  if (s.role === "orchestrator") return "it is a project's orchestrator";
  return null;
}

/**
 * Map the chat in terminal `address` to `project`, or clear it with null.
 * `projects` are the names it may take (the registered projects). Mapping
 * it to what it is mapped to already changes nothing.
 */
export async function mapSessionProject(
  facts: Facts,
  backends: TerminalBackends,
  address: string,
  project: string | null,
  projects: readonly string[],
): Promise<ProjectMapping> {
  const wanted = project?.trim() || null;
  if (wanted !== null && !projects.includes(wanted)) {
    throw new DevhqError(`There is no project called "${wanted}".`, "PROJECT_UNKNOWN", {
      field: "project",
      hint: projects.length > 0 ? `Map it to one of: ${projects.join(", ")}.` : "Add a project first: devhq project add <path>.",
    });
  }
  const s = sessionsOf(facts).find((x) => x.terminal !== null && hcAddress(x.terminal.ref) === address);
  if (!s?.terminal) {
    throw new DevhqError(`There is no live chat in ${address} to map.`, "TERMINAL_GONE", { hint: "Herdr's command hc ls lists the live ones." });
  }
  const why = whyNotMappable(s);
  const backend = backends[s.run?.terminal_backend ?? "hc"];
  if (why || !backend.setLabel) throw new DevhqError(`${address} can't be mapped to a project: ${why ?? `${backend.label} can't label a terminal`}.`, "SESSION_NOT_MAPPABLE");
  // Its label, not s.project: that falls back to its folder's project, which no label holds.
  const was = projectLabelOf(s.terminal);
  if (was !== wanted) await backend.setLabel(s.terminal.ref, PROJECT_LABEL, wanted);
  return { terminal: address, project: wanted, was };
}

/**
 * A project renamed from `from` to `to`: every live terminal labelled with
 * `from` (a chat mapped to it, an orchestrator serving it) labelled `to`
 * instead, on every backend that labels terminals and can be reached. As
 * far as it goes, never refused: a terminal it misses still shows under the
 * old name, which a rename mustn't undo. Says how many it relabelled.
 */
export async function relabelProject(backends: TerminalBackends, from: string, to: string): Promise<number> {
  let relabelled = 0;
  for (const backend of Object.values(backends)) {
    if (!backend.setLabel) continue;
    try {
      for (const t of await backend.list({ machine: "*" })) {
        if (projectLabelOf(t) !== from) continue;
        await backend.setLabel(t.ref, PROJECT_LABEL, to);
        relabelled++;
      }
    } catch (err) {
      logWarn("core", "project_relabel_failed", { backend: backend.id, from, to, ...toErrorPayload(err) });
    }
  }
  return relabelled;
}
