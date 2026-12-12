/**
 * The agent command-line tools devhq knows (design §5.2). Its own module,
 * importing nothing, because the ledger, the transcript readers and the
 * harness adapters all name them, and `transcripts` may not import from
 * `agents` (design §4).
 */
export const HARNESSES = ["claude", "codex", "pi", "agy"] as const;
export type HarnessId = (typeof HARNESSES)[number];

/** The harness a start uses unless it names one (`devhq start`, and every Start on a page). */
export const DEFAULT_HARNESS: HarnessId = "claude";
