/**
 * What each move is called (ui-spec Y2, I4): one name everywhere, the name
 * its button has on the pages. The palette calls a verb by this name and
 * never by its command's summary, and the pages that draw these buttons
 * and the key list take their words from here. Pure.
 *
 * Every verb with a web route has an entry, which a test holds, so a verb
 * added later is named on purpose and never by accident. A verb no page
 * draws a button for is named null: the palette lists its command, at a
 * desk (N2). A verb that reads a page is named as the page or section it
 * shows. `ticket.done` is no verb of its own: it is the Ticket head's
 * shortcut to the status Done (T2), a move of ticket.status.
 */
export const MOVE_NAMES: Readonly<Record<string, string | null>> = {
  // Round 9's table (I4).
  "agent.start": "Start an agent",
  "agent.resume": "Resume",
  "agent.adopt": "Track it",
  "agent.project": "Map to a project",
  "agent.stop": "Stop the agent",
  "agent.peek": "Peek",
  "agent.open": "Open the chat",
  seen: "Mark seen",
  "ticket.done": "Done",
  "ticket.new": "+ Ticket",
  "ticket.status": "Change status",
  "ticket.dep.add": "Make it wait on",
  "view.save": "Save view",
  "review.open": "Read the review",
  "workspace.cleanup": "Remove it",
  // The rest of the pages' buttons, as they name them.
  "ticket.dep.rm": "Stop waiting",
  "ticket.edit": "Edit",
  // A row's place, in a view sorted by his order: Up one, and Down one beside it (DOWN_ONE).
  "ticket.rank": "Up one",
  "ticket.archive": "Archive",
  "view.move": "Move",
  "view.rm": "Remove this view",
  "config.set": "Save",
  "project.add": "Add",
  "project.edit": "Edit",
  "project.archive": "Archive",
  "project.unarchive": "Bring back",
  "device.revoke": "Revoke",
  undo: "Undo",
  "seen.undo": "Undo",
  // A verb that reads a page, named as the page or the section it shows.
  home: "Deck",
  fleet: "Fleet",
  "ticket.ready": "Launch",
  "workspace.list": "Piers",
  "workspace.status": "Piers",
  "view.list": "Chart",
  "config.show": "Settings › Config",
  "project.list": "Settings › Projects",
  "device.list": "Settings › Devices",
  // No page draws these: at a desk.
  "workspace.create": null,
  "workspace.convert": null,
  "workspace.add-repo": null,
};

/** W21's name for the chat's move when the session has no link and devhq can type into its terminal (Y2). */
export const OPEN_TERMINAL = "Open its terminal";

/** agent.start's name where devhq can't carry the last conversation on (Y2). */
export const START_AGAIN = "Start it again";

/** ticket.rank's other button, beside Up one. */
export const DOWN_ONE = "Down one";

/** A start's button, by the move its page offers (core/peek.ts againMove): Resume, Start it again or Start an agent (Y2). */
export const startName = (move: "resume" | "again" | "start"): string => (move === "resume" ? moveName("agent.resume") : move === "again" ? START_AGAIN : moveName("agent.start"));

/** Where that start posts: Resume carries the conversation on; Start it again and Start an agent start afresh. */
export const startAction = (move: "resume" | "again" | "start", slug: string): string => `/${move === "resume" ? "resume" : "start"}/${encodeURIComponent(slug)}`;

/** A move's name, for a page drawing its button: one the table names. */
export function moveName(verb: string): string {
  const name = MOVE_NAMES[verb];
  if (typeof name !== "string") throw new Error(`No button is named for ${verb}.`);
  return name;
}

/** The verbs with a web route that the table doesn't name: none, or a test fails (I4). */
export const unnamedWebVerbs = (verbs: readonly { name: string; http: unknown }[]): string[] =>
  verbs.filter((v) => v.http !== null && !(v.name in MOVE_NAMES)).map((v) => v.name);
