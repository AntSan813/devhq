import { describe, expect, test } from "bun:test";
import { allOrNothing, undoableActions, type Step } from "../src/core/all-or-nothing";
import { DevhqError } from "../src/ui";

const thrown = async (p: Promise<unknown>): Promise<DevhqError> => {
  try {
    await p;
  } catch (err) {
    return err as DevhqError;
  }
  throw new Error("expected it to throw");
};

/** Steps that log what they do and undo. */
function logged(names: string[], log: string[], o: { failRun?: string; failUndo?: string } = {}): Step[] {
  return names.map((name) => ({
    name,
    run: () => {
      if (name === o.failRun) throw new DevhqError(`${name} broke`, "BROKE", { why: "because", hint: "fix it" });
      log.push(`run ${name}`);
    },
    undo: () => {
      if (name === o.failUndo) throw new Error(`${name} won't undo`);
      log.push(`undo ${name}`);
    },
  }));
}

describe("allOrNothing", () => {
  test("runs every step in order, undoing none, telling onStep each one first", async () => {
    const log: string[] = [];
    await allOrNothing(logged(["a", "b"], log), { onStep: (n) => void log.push(`step ${n}`) });
    expect(log).toEqual(["step a", "run a", "step b", "run b"]);
  });

  test("a failed step's finished steps are undone, newest first, and its own error is kept", async () => {
    const log: string[] = [];
    const err = await thrown(allOrNothing(logged(["a", "b", "c"], log, { failRun: "c" })));
    expect(log).toEqual(["run a", "run b", "undo b", "undo a"]);
    expect(err.message).toBe("Failed to c: c broke\nEverything before it was undone.");
    expect(err.code).toBe("BROKE");
    expect(err.detail).toEqual({ why: "because", hint: "fix it" });
  });

  test("an undo that fails is said, and the rest are still undone", async () => {
    const log: string[] = [];
    const err = await thrown(allOrNothing(logged(["a", "b", "c"], log, { failRun: "c", failUndo: "b" })));
    expect(log).toEqual(["run a", "run b", "undo a"]);
    expect(err.message).toBe("Failed to c: c broke\nIt was undone except for:\n  - b: b won't undo");
    expect(err.detail?.hint).toBe("fix it Put the parts above right by hand.");
  });

  test("a failure in onStep is the step's failure: it doesn't run, the ones before are undone", async () => {
    const log: string[] = [];
    const err = await thrown(
      allOrNothing(logged(["a", "b"], log), {
        onStep: (n) => {
          if (n === "b") throw new Error("injected");
        },
      }),
    );
    expect(log).toEqual(["run a", "undo a"]);
    expect(err.code).toBe("STEP_FAILED");
    expect(err.message).toStartWith("Failed to b: injected");
  });
});

describe("undoableActions", () => {
  const act = (log: string[], name: string, o: { fails?: boolean; undoFails?: boolean } = {}) => () => {
    if (o.fails) throw new DevhqError(`${name} failed`, "X_FAILED");
    log.push(`do ${name}`);
    return () => {
      if (o.undoFails) throw new Error(`can't undo ${name}`);
      log.push(`undo ${name}`);
    };
  };

  test("runs each in order and returns the undo of them all, newest first", () => {
    const log: string[] = [];
    const undo = undoableActions([act(log, "a"), act(log, "b")]);
    expect(log).toEqual(["do a", "do b"]);
    undo();
    expect(log).toEqual(["do a", "do b", "undo b", "undo a"]);
  });

  test("one that fails undoes those before it and throws its own error", () => {
    const log: string[] = [];
    let err: unknown;
    try {
      undoableActions([act(log, "a"), act(log, "b"), act(log, "c", { fails: true }), act(log, "d")]);
    } catch (e) {
      err = e;
    }
    expect(log).toEqual(["do a", "do b", "undo b", "undo a"]);
    expect(err).toBeInstanceOf(DevhqError);
    expect((err as DevhqError).code).toBe("X_FAILED");
    expect((err as DevhqError).message).toBe("c failed");
  });

  test("an undo that fails then is added to the error, the rest still undone", () => {
    const log: string[] = [];
    expect(() => undoableActions([act(log, "a"), act(log, "b", { undoFails: true }), act(log, "c", { fails: true })])).toThrow(
      "c failed; and what it had done before couldn't all be undone: can't undo b",
    );
    expect(log).toEqual(["do a", "do b", "undo a"]);
  });
});
