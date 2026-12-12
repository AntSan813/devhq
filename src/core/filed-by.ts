/**
 * Who filed a ticket (tickets.filed_by, migration 0017), as the column
 * spells it: "you" for his, "agent:<run id>" for the run of an agent that
 * filed it, or "agent" when no run is known. Pure, with no imports, so the
 * pure readers (needs, the Chart) can use it.
 */

/** filed_by for a ticket he made: the column's default. */
export const FILED_BY_YOU = "you";

/** filed_by for a ticket an agent filed. */
export const filedByAgent = (runId: number | null): string => (runId === null ? "agent" : `agent:${runId}`);

/** Whether filed_by names an agent. */
export const isFiledByAgent = (filedBy: string): boolean => filedBy === "agent" || filedBy.startsWith("agent:");

/** The run a filed_by names, or null: his, or an agent with no run known. */
export function filingRun(filedBy: string): number | null {
  const m = /^agent:(\d+)$/.exec(filedBy);
  return m ? Number(m[1]) : null;
}
