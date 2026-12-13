/**
 * The second press of an action that can't be undone (N3): Peek's Stop
 * (P3), removing a workspace from Tidy, and revoking a device in Settings,
 * as the server issues and checks it. A first press gets a token naming
 * what it confirms (the action, its target, and for Stop the run the page
 * showed) and when it lapses, signed with a secret this process made when
 * it started; the second press must bring it back within CONFIRM_MS. A
 * flag the client sets proves nothing, so no one request stops an agent,
 * removes a workspace or revokes a device, and a token outlives neither its
 * seconds nor the server that issued it. It is good once: the press that
 * brings it back uses it up, so a press sent twice (a double click, a form
 * posted again) acts once.
 */
import { signature, signs } from "./sign";

/** How long a first press's token is good for, and how long the page's script keeps its button armed (P3, N3). */
export const CONFIRM_MS = 10_000;

/** What a page's button says while armed (N3, 9.5). */
export const STOP_ARMED = "Press again to stop";
export const REMOVE_ARMED = "Press again to remove";
export const REVOKE_ARMED = "Press again to revoke";

const listed = (items: readonly string[]): string => (items.length === 1 ? items[0] : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/**
 * What else goes with a workspace, said beneath an armed Remove (N3):
 * "NOTES.md and shots/ (2 files) go with it." Null when nothing does.
 */
export function alsoGoesLine(also: readonly string[]): string | null {
  return also.length === 0 ? null : `${listed(also)} ${also.length === 1 ? "goes" : "go"} with it.`;
}

let nextNonce = 0;

/**
 * A token confirming `action` on `target` for `run` (the one the page
 * showed; null for a session no run holds), good for CONFIRM_MS from `now`:
 * `<run>.<expires>.<nonce>.<signature>`, so a page can show the run it is
 * for and two tokens issued in the same millisecond stay distinct.
 */
export function confirmToken(action: string, target: string, run: number | null, now: number): string {
  const expires = now + CONFIRM_MS;
  const nonce = (++nextNonce).toString(36);
  return `${run ?? "-"}.${expires}.${nonce}.${signature([action, target, run, expires, nonce])}`;
}

const TOKEN = /^(-|[1-9][0-9]{0,15})\.([0-9]{1,16})\.([a-z0-9]{1,16})\.([A-Za-z0-9_-]{43})$/;

/** What `token` was issued for, read and checked: its run, when it lapses, and its signature; null when this process didn't issue it for `action` on `target`. */
function issued(token: string | null, action: string, target: string): { run: number | null; expires: number; sig: string } | null {
  const m = TOKEN.exec(token ?? "");
  if (!m) return null;
  const run = m[1] === "-" ? null : Number(m[1]);
  const expires = Number(m[2]);
  return signs(m[4], [action, target, run, expires, m[3]]) ? { run, expires, sig: m[4] } : null;
}

/** The tokens a second press has used, by signature, each until it lapses, when it would confirm nothing anyway. */
const spent = new Map<string, number>();

const live = (t: { expires: number }, now: number) => now < t.expires && t.expires - now <= CONFIRM_MS;

/**
 * What `token` confirms of `action` on `target` at `now`, for a page to
 * show armed with it: the run, and how long it has left. Null when this
 * process didn't issue it for that, or it has lapsed or been used.
 */
export function confirmedRun(token: string | null, action: string, target: string, now: number): { run: number | null; ms: number } | null {
  const t = issued(token, action, target);
  return t && live(t, now) && !spent.has(t.sig) ? { run: t.run, ms: t.expires - now } : null;
}

/** Why a press that brought a token back is asked again: it had lapsed, or a press before it had used it. */
export const LAPSED = "That confirmation had lapsed (they last 10 s), so it asks again.";
export const USED = "That confirmation has been used already, so it asks again.";

/**
 * A second press's token, used up: the run it confirms `action` on
 * `target` for, once. Otherwise why it confirms nothing, to say as it asks
 * again: null when no token came (a first press), LAPSED or USED.
 */
export function spendToken(token: string | null, action: string, target: string, now: number): { run: number | null } | { why: string | null } {
  for (const [sig, expires] of spent) if (expires <= now) spent.delete(sig);
  const t = issued(token, action, target);
  if (!t || !live(t, now)) return { why: token ? LAPSED : null };
  if (spent.has(t.sig)) return { why: USED };
  spent.set(t.sig, t.expires);
  return { run: t.run };
}
