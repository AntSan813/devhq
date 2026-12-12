/**
 * Run a change as steps that either all happen or are all undone.
 *
 * Each step that leaves something behind says how to undo it. When a step
 * fails, every step that finished is undone, newest first, and the failure
 * is thrown. A step that fails is not undone: it must leave nothing of its
 * own behind (one action, or its own cleanup before it throws). Each undo is
 * attempted whatever the one before it did, and one that fails is reported
 * with the failure rather than raised, since raising it would stop the rest
 * of the undo and hide the error that matters.
 */
import { DevhqError } from "../ui";

export interface Step {
  /** What it does, in a few words ("add the worktree"): progress, failures, and a test's hook. */
  name: string;
  run: () => unknown | Promise<unknown>;
  /** Undo what `run` did. Called only after `run` returned. */
  undo?: () => unknown | Promise<unknown>;
}

export interface AllOrNothingOptions {
  /**
   * Called before each step with its name. Commands show progress with it;
   * a test throws from it to fail the change at that step.
   */
  onStep?: (name: string) => void | Promise<void>;
}

export async function allOrNothing(steps: readonly Step[], o: AllOrNothingOptions = {}): Promise<void> {
  const done: Step[] = [];
  let failed: string | null = null;
  try {
    for (const step of steps) {
      failed = step.name;
      await o.onStep?.(step.name);
      await step.run();
      done.push(step);
    }
  } catch (err) {
    const notUndone: string[] = [];
    for (const step of done.reverse()) {
      if (!step.undo) continue;
      try {
        await step.undo();
      } catch (cause) {
        notUndone.push(`${step.name}: ${messageOf(cause)}`);
      }
    }
    throw failure(err, failed!, notUndone);
  }
}

/**
 * For a step that does several things (writes several files, makes several
 * folders): run `actions` in order, each one returning how to undo what it
 * did, and return the undo of them all, newest first. An action that fails
 * must leave nothing of its own; when one does fail, those before it are
 * undone before its error is rethrown, so the step leaves nothing behind,
 * as a step must. An undo that fails then is added to that error, never
 * put in its place.
 */
export function undoableActions(actions: Iterable<() => () => void>): () => void {
  const undos: (() => void)[] = [];
  const undoAll = () => {
    const failed: string[] = [];
    for (const undo of undos.splice(0).reverse()) {
      try {
        undo();
      } catch (err) {
        failed.push(messageOf(err));
      }
    }
    if (failed.length > 0) throw new Error(failed.join("; "));
  };
  try {
    for (const act of actions) undos.push(act());
  } catch (err) {
    try {
      undoAll();
    } catch (cause) {
      const message = `${messageOf(err)}; and what it had done before couldn't all be undone: ${messageOf(cause)}`;
      throw err instanceof DevhqError ? new DevhqError(message, err.code, err.detail) : new Error(message);
    }
    throw err;
  }
  return undoAll;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * The error a failed change throws: the step's own, kept (its code, why and
 * hint) and saying which step it was and that the rest was undone, or what
 * couldn't be.
 */
function failure(err: unknown, step: string, notUndone: string[]): DevhqError {
  const e = err instanceof DevhqError ? err : new DevhqError(messageOf(err), "STEP_FAILED");
  const undone =
    notUndone.length === 0
      ? "Everything before it was undone."
      : `It was undone except for:\n${notUndone.map((n) => `  - ${n}`).join("\n")}`;
  return new DevhqError(`Failed to ${step}: ${e.message}\n${undone}`, e.code, {
    ...e.detail,
    ...(notUndone.length > 0 && { hint: [e.detail?.hint, "Put the parts above right by hand."].filter(Boolean).join(" ") }),
  });
}
