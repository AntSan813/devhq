/**
 * Peek's Stop confirmation (web/confirm.ts): a token this process signs for
 * one action, target and run, good for CONFIRM_MS.
 */
import { describe, expect, test } from "bun:test";
import { CONFIRM_MS, confirmedRun, confirmToken, LAPSED, spendToken, USED } from "../src/web/confirm";

describe("Stop's confirmation token (P3)", () => {
  const now = 1_800_000_000_000;

  test("it confirms what it was issued for until it lapses, and nothing else", () => {
    const token = confirmToken("stop", "devhq-1", 7, now);
    expect(token).toStartWith(`7.${now + CONFIRM_MS}.`);
    expect(confirmedRun(token, "stop", "devhq-1", now)).toEqual({ run: 7, ms: CONFIRM_MS });
    expect(confirmedRun(token, "stop", "devhq-1", now + CONFIRM_MS - 1)).toEqual({ run: 7, ms: 1 });
    expect(confirmedRun(token, "stop", "devhq-1", now + CONFIRM_MS)).toBeNull();
    expect(confirmedRun(token, "stop", "devhq-2", now)).toBeNull();
    expect(confirmedRun(token, "start", "devhq-1", now)).toBeNull();
    // A session no run holds.
    expect(confirmedRun(confirmToken("stop", "t5", null, now), "stop", "t5", now)).toEqual({ run: null, ms: CONFIRM_MS });
  });

  test("a token written over confirms nothing: another run, another expiry, a longer life, or none at all", () => {
    const token = confirmToken("stop", "devhq-1", 7, now);
    const [, expires, nonce, sig] = token.split(".");
    expect(confirmedRun(`8.${expires}.${nonce}.${sig}`, "stop", "devhq-1", now)).toBeNull();
    expect(confirmedRun(`-.${expires}.${nonce}.${sig}`, "stop", "devhq-1", now)).toBeNull();
    expect(confirmedRun(`7.${Number(expires) - 1}.${nonce}.${sig}`, "stop", "devhq-1", now)).toBeNull();
    expect(confirmedRun(`7.${now + 60_000}.${nonce}.${sig}`, "stop", "devhq-1", now)).toBeNull();
    expect(confirmedRun(`7.${expires}.${nonce}x.${sig}`, "stop", "devhq-1", now)).toBeNull();
    expect(confirmedRun(`7.${expires}.${nonce}.${"A".repeat(43)}`, "stop", "devhq-1", now)).toBeNull();
    for (const t of [null, "", "1", "ask", `${token}x`]) expect(confirmedRun(t, "stop", "devhq-1", now)).toBeNull();
  });
});

describe("a token is good once (Gemini G4)", () => {
  const now = 1_900_000_000_000;

  test("the press that brings it back uses it up: brought again within its 10 s, it confirms nothing, and a page armed with it is armed no more", () => {
    const token = confirmToken("apply", "41", null, now);
    // Showing a page armed with it uses nothing.
    expect(confirmedRun(token, "apply", "41", now + 1)).toEqual({ run: null, ms: CONFIRM_MS - 1 });
    expect(spendToken(token, "apply", "41", now + 2)).toEqual({ run: null });
    expect(spendToken(token, "apply", "41", now + 3)).toEqual({ why: USED });
    expect(confirmedRun(token, "apply", "41", now + 4)).toBeNull();
    // Another token for the same press is its own, even when issued in the exact same millisecond.
    const sameMs = confirmToken("apply", "41", null, now);
    expect(sameMs).not.toBe(token);
    expect(spendToken(sameMs, "apply", "41", now + 5)).toEqual({ run: null });
    expect(spendToken(confirmToken("apply", "41", null, now + 5), "apply", "41", now + 6)).toEqual({ run: null });
  });

  test("one that lapsed, or isn't this server's, says it lapsed; no token at all is a first press, with nothing to say", () => {
    const token = confirmToken("stop", "devhq-1", 7, now);
    expect(spendToken(token, "stop", "devhq-1", now + CONFIRM_MS)).toEqual({ why: LAPSED });
    expect(spendToken(`7.${now + 5_000}.${"A".repeat(43)}`, "stop", "devhq-1", now)).toEqual({ why: LAPSED });
    expect(spendToken(token, "stop", "devhq-2", now)).toEqual({ why: LAPSED });
    expect(spendToken(null, "stop", "devhq-1", now)).toEqual({ why: null });
    expect(spendToken("", "stop", "devhq-1", now)).toEqual({ why: null });
  });
});
