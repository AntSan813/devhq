/**
 * Peek's terminal socket (ui-spec 2.6.1): `GET /run/<target>/terminal`,
 * upgraded to a WebSocket that carries one held terminal. The page opens
 * it when he presses Type here and closes it when he lets go; while it is
 * open his keys go to the agent, and nothing else does. The Ticket page's
 * live terminal opens one by itself to watch (`watch` in its hold): it
 * becomes his hold, and the logbook says he took the keyboard (T9), at the
 * first key, focus or size his page sends.
 *
 * Who may open one (T10): the upgrade is a GET, which checkRequest lets
 * through on its Host alone, and a browser applies no same-origin rule to a
 * WebSocket, so guard.ts checkUpgrade asks more of it: Host first, then an
 * Origin that is this page's own, then the right every change needs (from
 * this machine, a paired device, or pairing off: decision #34).
 *
 * What it carries (the spike's protocol, impl/spike-terminal/README.md):
 *   page → server, binary      his keys: the stream they were typed for (u32,
 *                              little-endian), then the bytes his terminal
 *                              emulator made
 *   page → server, text JSON   {type:"hold", cols, rows, display, watch?} first; then
 *                              {type:"resize", cols, rows}, {type:"focus", focused},
 *                              {type:"credit", stream, bytes}
 *   server → page, binary      the terminal's output, as Herdr sent it
 *   server → page, text JSON   the attachment's notes (hc-attach.ts AttachNote)
 *
 * This handler is the only caller of passKeys, and passes only the bytes
 * the page's socket sent (W22, N1): no verb or poller reaches a
 * terminal's input.
 */
import { randomBytes } from "crypto";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { Attachment, AttachAsk, AttachNote, DisplayFacts } from "../core/agents/hc-attach";
import { readU32 } from "../core/agents/hc-wire";
import { hcAddress } from "../core/agents/terminal-hc";
import { PROJECT_LABEL, type TerminalRef } from "../core/agents/terminal";
import { readChromeToken, readPinnedChromeOrigin, readPinnedChromeOriginStamp, tokensEqual } from "../core/chrome-token";
import { findActiveDeviceById, onDeviceRevoked, type Device } from "../core/devices";
import { readFacts } from "../core/facts";
import type { HarnessId } from "../core/harness-id";
import type { TerminalBackend } from "../core/ledger/runs";
import { appendEvent } from "../core/ledger/events";
import { logInfo, logWarn, toErrorPayload } from "../core/logger";
import { machineName } from "../core/needs";
import { peekOf } from "../core/peek";
import { reachOf, sessionsOf, type Session } from "../core/sessions";
import { DevhqError } from "../ui";
import type { WebContext } from "./context";

/** A target, then `/terminal`: a terminal on another machine may come with its slash unencoded, as Peek's own path does. */
export const TERMINAL_PATH = /^\/run\/([^/]+(?:\/[^/]+)?)\/terminal$/;

export const terminalPath = (target: string): string => `/run/${encodeURIComponent(target)}/terminal`;

/** How many lines of history the first paint brings above the screen. */
export const HOLD_HISTORY = 1_000;

export interface TerminalSocket {
  web: WebContext;
  target: string;
  /** Terminal backend key (`"hc"` default); resolved via capability check on attach. */
  backend?: TerminalBackend;
  ref: TerminalRef;
  /** For the logbook's line (T9): whose session it is. */
  who: { harness: HarnessId | "shell"; ticketId: number | null; runId: number | null; project: string | null; workspaceUid: string | null };
  device: Device | null;
  /** Re-verifies that `device` has not been revoked since the socket upgraded. */
  checkDevice?: () => boolean;
  /** Unregisters this socket from the in-process paired-device revocation watcher. */
  unregisterDevice?: (() => void) | null;
  /** Last timestamp (ms) the output path checked paired-device status for out-of-process CLI revocations. */
  lastDeviceCheckAt?: number;
  attachment: Attachment | null;
  /** The page asked to hold: a socket holds its terminal once, so a second ask while the first attaches starts nothing. */
  holding: boolean;
  /** Its hold asked to watch: attached, it has taken nothing yet, and becomes his hold at his first key, focus or size (taking). */
  watching?: boolean;
  /** He let go, or the page went: an attach still under way detaches as it lands. */
  closed: boolean;
  /** When set (Chrome Side Panel terminal), the initial `hold` frame must carry this bearer token. */
  requireToken?: string;
  /** Original `Origin` header for token-gated Chrome terminal sockets (re-checked against pinned origin). */
  requestOrigin?: string | null;
  /** File identity stamp of `~/.devhq/chrome-origin` captured at auth time (detects reset + re-pin to same ID). */
  originStamp?: string | null;
  /** Unregisters this socket from ChromeBridge's live token/origin revocation watcher. */
  unregisterChrome?: (() => void) | null;
  /** Closes an unauthenticated token-gated terminal socket if no valid `hold` arrives promptly. */
  authTimer?: ReturnType<typeof setTimeout> | null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function checkChromeTerminalCredentials(s: TerminalSocket): string | null {
  if (s.requireToken === undefined) return null;
  const currentToken = readChromeToken();
  if (!currentToken || !tokensEqual(s.requireToken, currentToken)) return "token rotated";
  if (s.requestOrigin) {
    const pinned = readPinnedChromeOrigin();
    const stamp = readPinnedChromeOriginStamp();
    if (!pinned || pinned.toLowerCase() !== s.requestOrigin.toLowerCase() || (s.originStamp && stamp !== s.originStamp)) {
      return "origin not pinned";
    }
  }
  return null;
}

function revokeChromeTerminal(ws: ServerWebSocket<TerminalSocket>, reason: string): void {
  const s = ws.data;
  if (s.closed) return;
  s.closed = true;
  if (s.authTimer) {
    clearTimeout(s.authTimer);
    s.authTimer = null;
  }
  s.unregisterChrome?.();
  s.unregisterChrome = null;
  s.unregisterDevice?.();
  s.unregisterDevice = null;
  s.attachment?.detach();
  s.attachment = null;
  json(ws, { kind: "refused", why: `Chrome terminal revoked (${reason}).` });
  ws.close(1008, reason);
}

const activeDeviceSockets = new Map<number, Set<ServerWebSocket<TerminalSocket>>>();
const DEVICE_OUTPUT_RECHECK_MS = 100;

function isPairedDeviceAuthorized(s: TerminalSocket): boolean {
  if (!s.device) return true;
  if (s.checkDevice) return s.checkDevice();
  return findActiveDeviceById(s.device.id) !== null;
}

function revokePairedDeviceTerminal(ws: ServerWebSocket<TerminalSocket>, reason = "device revoked"): void {
  const s = ws.data;
  if (s.closed) return;
  s.closed = true;
  if (s.authTimer) {
    clearTimeout(s.authTimer);
    s.authTimer = null;
  }
  s.unregisterChrome?.();
  s.unregisterChrome = null;
  s.unregisterDevice?.();
  s.unregisterDevice = null;
  s.attachment?.detach();
  s.attachment = null;
  json(ws, { kind: "refused", why: "This paired device has been revoked." });
  ws.close(1008, reason);
}

function trackPairedDeviceSocket(ws: ServerWebSocket<TerminalSocket>): void {
  const deviceId = ws.data.device?.id;
  if (deviceId === undefined) return;
  let sockets = activeDeviceSockets.get(deviceId);
  if (!sockets) {
    sockets = new Set();
    activeDeviceSockets.set(deviceId, sockets);
  }
  sockets.add(ws);
  ws.data.unregisterDevice = () => {
    const group = activeDeviceSockets.get(deviceId);
    if (!group) return;
    group.delete(ws);
    if (group.size === 0) activeDeviceSockets.delete(deviceId);
  };
}

onDeviceRevoked((deviceId) => {
  const sockets = activeDeviceSockets.get(deviceId);
  if (!sockets) return;
  for (const ws of [...sockets]) {
    revokePairedDeviceTerminal(ws, "device revoked");
  }
});

/** Why a session can't be held, as T8 says it; null when it can. */
export function cannotHold(web: WebContext, s: Session | null, machine: string): string | null {
  if (!s) return "There is no session here.";
  const backendId = s.run?.terminal_backend ?? "hc";
  const backend = web.verbs.backends[backendId];
  if (!backend?.can.attach || !backend.attach) {
    return backendId === "tmux"
      ? "devhq can't type into this one: it runs in tmux, not Herdr."
      : `devhq can't type into this one: ${backend?.label ?? backendId} does not support live attach.`;
  }
  if (s.reach === "out-of-reach") return `Couldn't reach the terminal: ${machine} is out of reach.`;
  if (!s.terminal || s.terminal.state !== "live") return "Its terminal is gone.";
  return null;
}

/** The session (or, when `allowPlainShell` is set, a live plain shell terminal) `target` names, ready to hold; or a refusal with its status and why. */
export async function holdable(
  web: WebContext,
  target: string,
  opts: { allowPlainShell?: boolean } = {},
): Promise<{ ok: true; backend: TerminalBackend; ref: TerminalRef; who: TerminalSocket["who"] } | { ok: false; status: number; why: string }> {
  const facts = await readFacts({ terminals: web.verbs.backends, transcripts: web.verbs.transcripts, now: web.verbs.now() });
  let s: Session | null;
  try {
    s = peekOf(facts, sessionsOf(facts), target).session;
  } catch (err) {
    if (err instanceof DevhqError && err.code === "TARGET_NOT_FOUND") {
      if (opts.allowPlainShell) {
        const listed = facts.terminals.find((t) => {
          if (t.facts.state !== "live") return false;
          const addr = hcAddress(t.facts.ref);
          return (
            addr === target ||
            `${t.backend}:${addr}` === target ||
            (typeof t.facts.name === "string" && t.facts.name === target)
          );
        });
        if (listed) {
          const backend = web.verbs.backends[listed.backend];
          if (!backend?.can.attach || !backend.attach) {
            return {
              ok: false,
              status: 409,
              why:
                listed.backend === "tmux"
                  ? "devhq can't type into this one: it runs in tmux, not Herdr."
                  : `devhq can't type into this one: ${backend?.label ?? listed.backend} does not support live attach.`,
            };
          }
          const reach = reachOf(facts, listed.backend, listed.facts.ref.machine);
          if (reach === "out-of-reach") {
            return {
              ok: false,
              status: 409,
              why: `Couldn't reach the terminal: ${machineName(facts, listed.facts.ref.machine)} is out of reach.`,
            };
          }
          return {
            ok: true,
            backend: listed.backend,
            ref: listed.facts.ref,
            who: {
              harness: "shell",
              ticketId: null,
              runId: null,
              project: listed.facts.labels[PROJECT_LABEL]?.trim() || null,
              workspaceUid: null,
            },
          };
        }
      }
      return { ok: false, status: 404, why: err.message };
    }
    throw err;
  }
  const why = cannotHold(web, s, s ? machineName(facts, s.machine) : "");
  if (why !== null || !s?.terminal) return { ok: false, status: 409, why: why ?? "Its terminal is gone." };
  return {
    ok: true,
    backend: s.run?.terminal_backend ?? "hc",
    ref: s.terminal.ref,
    who: { harness: s.harness, ticketId: s.ticket?.id ?? null, runId: s.run?.id ?? null, project: s.ticket?.project ?? s.run?.project ?? null, workspaceUid: s.run?.workspace_uid ?? null },
  };
}

const COLOUR = /^#[0-9a-f]{6}$/i;
const whole = (v: unknown, lo: number, hi: number): number | null => (typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? v : null);

/** The page's first message, checked: it comes over the network, so nothing in it is taken on trust. */
export function holdAsk(msg: Record<string, unknown>, caller: string | null): AttachAsk | null {
  const cols = whole(msg.cols, 2, 1_000);
  const rows = whole(msg.rows, 2, 500);
  if (cols === null || rows === null) return null;
  const d = (typeof msg.display === "object" && msg.display !== null ? msg.display : {}) as Record<string, unknown>;
  const colour = (v: unknown) => (typeof v === "string" && COLOUR.test(v) ? v : null);
  const cell = Array.isArray(d.cell) && d.cell.length === 2 ? d.cell.map((n) => whole(n, 1, 200)) : null;
  const display: DisplayFacts = { fg: colour(d.fg), bg: colour(d.bg), cursor: colour(d.cursor), cell: cell && cell[0] !== null && cell[1] !== null ? [cell[0], cell[1]] : null };
  return { cols, rows, history: HOLD_HISTORY, display, caller };
}

const json = (ws: ServerWebSocket<TerminalSocket>, m: Record<string, unknown>) => {
  if (ws.readyState === 1) ws.sendText(JSON.stringify(m));
};

/** T9: one logbook line each time he takes the keyboard, never what he typed. */
function recordHold(s: TerminalSocket): void {
  appendEvent({
    kind: "run.typed",
    actor: "you",
    actor_ref: s.device ? String(s.device.id) : null,
    project: s.who.project,
    ticket_id: s.who.ticketId,
    workspace_uid: s.who.workspaceUid,
    run_id: s.who.runId,
    data: { terminal: hcAddress(s.ref), harness: s.who.harness },
  });
  // The Deck's logbook says so at once.
  s.web.hub.poke();
}

async function hold(ws: ServerWebSocket<TerminalSocket>, msg: Record<string, unknown>): Promise<void> {
  const s = ws.data;
  const ask = holdAsk(msg, process.env.HC_TERMINAL_ID ?? null);
  if (!ask) return void ws.close(1008, "a hold needs its size");
  const backend = s.web.verbs.backends[s.backend ?? "hc"];
  if (!backend?.can.attach || !backend.attach) {
    json(ws, { kind: "refused", why: "This terminal backend does not support live attach." });
    return void ws.close(1011, "attach unsupported");
  }
  try {
    const attachment = await backend.attach(s.ref, ask, {
      output(stream, bytes) {
        if (s.device) {
          const now = Date.now();
          if (now - (s.lastDeviceCheckAt ?? 0) >= DEVICE_OUTPUT_RECHECK_MS) {
            s.lastDeviceCheckAt = now;
            if (!isPairedDeviceAuthorized(s)) {
              revokePairedDeviceTerminal(ws);
              return;
            }
          }
        }
        if (ws.readyState === 1) ws.sendBinary(bytes);
        // A page that went before its bytes did: they are taken in all the same, so the stream never stalls on it.
        else s.attachment?.credit(stream, bytes.length);
      },
      note(n) {
        if (s.device && !isPairedDeviceAuthorized(s)) {
          revokePairedDeviceTerminal(ws);
          return;
        }
        json(ws, n);
        if (n.kind === "ended") ws.close(1000, "the session ended");
      },
    });
    if (s.closed || !isPairedDeviceAuthorized(s)) {
      attachment.detach();
      if (!s.closed) revokePairedDeviceTerminal(ws);
      return;
    }
    s.attachment = attachment;
    // A watch takes nothing as it attaches: his line in the logbook waits for him to take it (taking).
    if (!s.watching) recordHold(s);
    logInfo("ui", s.watching ? "terminal_watched" : "terminal_held", { target: s.target, terminal: hcAddress(s.ref), device: s.device?.id ?? null });
  } catch (err) {
    logWarn("ui", "terminal_hold_refused", { target: s.target, ...toErrorPayload(err) });
    json(ws, { kind: "refused", why: err instanceof Error ? err.message : String(err) });
    ws.close(1011, "attach refused");
  }
}

/** A watched terminal becomes his hold: the first key, focus or size his page sends after it attached. */
function taking(s: TerminalSocket): void {
  if (!s.watching) return;
  s.watching = false;
  recordHold(s);
}

function fromPage(ws: ServerWebSocket<TerminalSocket>, raw: string | Buffer): void {
  try {
    const s = ws.data;
    if (s.closed) return;
    if (s.device && !isPairedDeviceAuthorized(s)) {
      return void revokePairedDeviceTerminal(ws);
    }
    if (s.holding && s.requireToken !== undefined) {
      const revoked = checkChromeTerminalCredentials(s);
      if (revoked) return void revokeChromeTerminal(ws, revoked);
    }
    if (typeof raw !== "string") {
      // His keys, from his open socket, for the stream he typed them for: the only bytes devhq ever passes into a terminal.
      const frame = new Uint8Array(raw);
      if (frame.length <= 4) return;
      const stream = readU32(frame);
      if (s.attachment) taking(s);
      if (s.attachment) s.attachment.passKeys(stream, frame.subarray(4));
      // Still attaching, so no stream to take them: refused as the attachment refuses keys it can't pass on, never silently.
      else json(ws, { kind: "dropped", stream, bytes: frame.length - 4 } satisfies AttachNote);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      ws.close(1003, "message must be JSON");
      return;
    }
    if (!isPlainObject(parsed)) {
      ws.close(1003, "message must be a JSON object");
      return;
    }
    const msg = parsed;
    if (msg.type === "hold") {
      if (s.holding) return;
      if (s.requireToken !== undefined) {
        const currentToken = readChromeToken();
        const revoked = checkChromeTerminalCredentials(s);
        if (revoked || !currentToken || typeof msg.token !== "string" || !tokensEqual(msg.token, currentToken)) {
          json(ws, { kind: "refused", why: "Invalid or missing devhq Chrome token." });
          ws.close(1008, revoked ?? "unauthorized");
          return;
        }
        if (s.authTimer) {
          clearTimeout(s.authTimer);
          s.authTimer = null;
        }
        const sockId = `term-${randomBytes(4).toString("hex")}`;
        s.originStamp = readPinnedChromeOriginStamp();
        s.unregisterChrome = s.web.chrome.registerChromeSocket({
          id: sockId,
          expectedToken: s.requireToken,
          requestOrigin: s.requestOrigin ?? null,
          originStamp: s.originStamp,
          revoke: (reason) => revokeChromeTerminal(ws, reason),
        });
      }
      s.holding = true;
      s.watching = msg.watch === true;
      void hold(ws, msg);
      return;
    }
    const a = s.attachment;
    if (!a) return;
    if (msg.type === "resize") {
      const cols = whole(msg.cols, 2, 1_000);
      const rows = whole(msg.rows, 2, 500);
      if (cols === null || rows === null) return;
      taking(s);
      a.resize(cols, rows);
    } else if (msg.type === "focus") {
      taking(s);
      a.focus(msg.focused === true);
    } else if (msg.type === "credit") {
      const stream = whole(msg.stream, 1, Number.MAX_SAFE_INTEGER);
      const bytes = whole(msg.bytes, 1, 1 << 30);
      if (stream !== null && bytes !== null) a.credit(stream, bytes);
    }
  } catch (err) {
    logWarn("ui", "terminal_socket_error", toErrorPayload(err));
    ws.close(1003, "malformed frame");
  }
}

export const terminalSocketHandler: WebSocketHandler<TerminalSocket> = {
  // Output is bounded by Herdr's window, credited only as the page takes it in.
  backpressureLimit: 4 << 20,
  // He may read for a while without typing; the page lets go after 2 min without a key (T5).
  idleTimeout: 960,
  open(ws) {
    const s = ws.data;
    if (s.device) {
      if (!isPairedDeviceAuthorized(s)) {
        revokePairedDeviceTerminal(ws);
        return;
      }
      trackPairedDeviceSocket(ws);
    }
    if (s.requireToken !== undefined) {
      s.authTimer = setTimeout(() => {
        if (!s.holding && !s.closed) {
          json(ws, { kind: "refused", why: "Timed out waiting for Chrome token authentication." });
          ws.close(1008, "auth timeout");
        }
      }, 5_000);
    }
  },
  message: fromPage,
  close(ws) {
    const s = ws.data;
    if (s.authTimer) {
      clearTimeout(s.authTimer);
      s.authTimer = null;
    }
    s.unregisterChrome?.();
    s.unregisterChrome = null;
    s.unregisterDevice?.();
    s.unregisterDevice = null;
    s.closed = true;
    s.attachment?.detach();
    s.attachment = null;
  },
};
