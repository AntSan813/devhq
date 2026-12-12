/**
 * Pure helpers for tracking DEC private mouse modes and translating mouse
 * wheel / trackpad scrolling into SGR (1006) or X10 wheel sequences on
 * alternate-screen TUIs (such as Claude Code) without turning wheel ticks
 * into Up/Down arrow keys or disabling xterm text selection.
 */

export const SUPPRESSED_MOUSE_MODES: ReadonlySet<number> = new Set([9, 1000, 1001, 1002, 1003]);

export interface ProgramMouseState {
  /** Mouse tracking modes currently enabled by the running program (among 9, 1000, 1001, 1002, 1003). */
  modes: Set<number>;
  /** Whether the program enabled SGR extended mouse coordinates (`CSI ? 1006 h`). */
  sgr: boolean;
}

export interface WheelAccumulator {
  remainder: number;
}

export function createProgramMouseState(): ProgramMouseState {
  return { modes: new Set(), sgr: false };
}

export function resetProgramMouseState(state: ProgramMouseState): void {
  state.modes.clear();
  state.sgr = false;
}

export function isMouseTrackingActive(state: ProgramMouseState): boolean {
  return state.modes.size > 0;
}

/**
 * Inspect a DEC private mode sequence (`CSI ? ... h` or `CSI ? ... l`):
 * - Tracks `SUPPRESSED_MOUSE_MODES` and `1006` (SGR encoding) in `state`.
 * - Suppresses `SUPPRESSED_MOUSE_MODES` from xterm itself so click-and-drag
 *   text selection stays enabled and hover/click motion never spams the PTY.
 * - Preserves any unrelated modes bundled in the same CSI sequence (such as
 *   `1006`, `1007`, `1049`, `2004`) via `forwardSequence` so xterm still
 *   processes them cleanly without re-entering the suppressed branch.
 */
export function applyPrivateModeSequence(
  state: ProgramMouseState,
  params: readonly number[],
  enable: boolean,
): { handled: boolean; forwardSequence: string | null } {
  if (params.length === 0) return { handled: false, forwardSequence: null };
  const rest: number[] = [];
  let sawSuppressed = false;
  for (const p of params) {
    if (p === 1006) {
      state.sgr = enable;
      rest.push(p);
      continue;
    }
    if (SUPPRESSED_MOUSE_MODES.has(p)) {
      sawSuppressed = true;
      if (enable) state.modes.add(p);
      else state.modes.delete(p);
      continue;
    }
    rest.push(p);
  }
  if (!sawSuppressed) {
    return { handled: false, forwardSequence: null };
  }
  return {
    handled: true,
    forwardSequence: rest.length > 0 ? `\x1b[?${rest.join(";")}${enable ? "h" : "l"}` : null,
  };
}

const MAX_CSI_PRIV_BUF = 64;

export interface MouseModeStreamFilter {
  /** 0 = ground, 1 = saw ESC, 2 = saw ESC [, 3 = saw ESC [ ? [0-9;]* */
  state: 0 | 1 | 2 | 3;
  buf: number[];
}

export function createMouseModeStreamFilter(): MouseModeStreamFilter {
  return { state: 0, buf: [] };
}

export function resetMouseModeStreamFilter(filter: MouseModeStreamFilter): void {
  filter.state = 0;
  filter.buf.length = 0;
}

function concatByteChunks(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function encodeAscii(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0x7f;
  return out;
}

function parsePrivateModeParams(buf: readonly number[]): number[] {
  if (buf.length <= 3) return [];
  const nums: number[] = [];
  let cur = 0;
  for (let i = 3; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x3b) {
      nums.push(cur);
      cur = 0;
    } else {
      cur = cur * 10 + (b - 0x30);
    }
  }
  nums.push(cur);
  return nums;
}

/**
 * Filter DEC private mouse-tracking modes (`9, 1000, 1001, 1002, 1003`) IN-PLACE
 * on the raw PTY byte stream before `term.write(...)`.
 *
 * Unlike re-injecting `forwardSequence` via `term.write(...)` inside a CSI
 * parser handler (which appends to the tail of xterm's write queue AFTER
 * already-queued output frames), filtering in-place keeps mixed sequences like
 * `CSI ? 1000;1006;2026 h` (including Synchronized Output `?2026h`/`?2026l`,
 * bracketed paste `?2004h`, and alt-screen `?1049h`) in exact stream order
 * while safely handling arbitrary WebSocket chunk splits and UTF-8 bytes.
 */
export function filterTerminalOutputChunk(
  filter: MouseModeStreamFilter,
  mouseState: ProgramMouseState,
  chunk: Uint8Array,
): Uint8Array {
  if (chunk.length === 0) return chunk;
  if (filter.state === 0 && chunk.indexOf(0x1b) === -1) {
    return chunk;
  }

  const out: Uint8Array[] = [];
  let pendingBytes: number[] = [];
  const flushPending = () => {
    if (pendingBytes.length > 0) {
      out.push(Uint8Array.from(pendingBytes));
      pendingBytes = [];
    }
  };
  const pushBuf = () => {
    for (let k = 0; k < filter.buf.length; k++) pendingBytes.push(filter.buf[k]);
    filter.buf.length = 0;
  };

  let i = 0;
  while (i < chunk.length) {
    if (filter.state === 0) {
      const escIdx = chunk.indexOf(0x1b, i);
      if (escIdx === -1) {
        flushPending();
        out.push(i === 0 ? chunk : chunk.subarray(i));
        break;
      }
      if (escIdx > i) {
        flushPending();
        out.push(chunk.subarray(i, escIdx));
      }
      filter.state = 1;
      filter.buf.length = 0;
      filter.buf.push(0x1b);
      i = escIdx + 1;
      continue;
    }

    const b = chunk[i++];
    if (filter.state === 1) {
      if (b === 0x5b) {
        filter.state = 2;
        filter.buf.push(b);
      } else if (b === 0x1b) {
        pushBuf();
        filter.buf.push(0x1b);
      } else {
        pushBuf();
        pendingBytes.push(b);
        filter.state = 0;
      }
      continue;
    }

    if (filter.state === 2) {
      if (b === 0x3f) {
        filter.state = 3;
        filter.buf.push(b);
      } else if (b === 0x1b) {
        pushBuf();
        filter.state = 1;
        filter.buf.push(0x1b);
      } else {
        pushBuf();
        pendingBytes.push(b);
        filter.state = 0;
      }
      continue;
    }

    // filter.state === 3 (CSI ? [0-9;]*)
    if ((b >= 0x30 && b <= 0x39) || b === 0x3b) {
      if (filter.buf.length < MAX_CSI_PRIV_BUF) {
        filter.buf.push(b);
      } else {
        pushBuf();
        pendingBytes.push(b);
        filter.state = 0;
      }
      continue;
    }

    if (b === 0x68 || b === 0x6c) {
      const nums = parsePrivateModeParams(filter.buf);
      const { handled, forwardSequence } = applyPrivateModeSequence(mouseState, nums, b === 0x68);
      if (!handled) {
        pushBuf();
        pendingBytes.push(b);
      } else {
        filter.buf.length = 0;
        if (forwardSequence) {
          flushPending();
          out.push(encodeAscii(forwardSequence));
        }
      }
      filter.state = 0;
      continue;
    }

    if (b === 0x1b) {
      pushBuf();
      filter.state = 1;
      filter.buf.push(0x1b);
      continue;
    }

    pushBuf();
    pendingBytes.push(b);
    filter.state = 0;
  }

  flushPending();
  return concatByteChunks(out);
}

/** Map pointer viewport coordinates to 1-based terminal cell `(col, row)` clamped to `1..cols`, `1..rows`. */
export function computeWheelCell(
  clientX: number,
  clientY: number,
  screenRect: { left: number; top: number; width: number; height: number },
  cols: number,
  rows: number,
): { col: number; row: number } {
  const safeCols = Math.max(1, Math.floor(cols));
  const safeRows = Math.max(1, Math.floor(rows));
  if (screenRect.width <= 0 || screenRect.height <= 0) {
    return { col: 1, row: 1 };
  }
  const relX = (clientX - screenRect.left) / screenRect.width;
  const relY = (clientY - screenRect.top) / screenRect.height;
  const col = Math.min(safeCols, Math.max(1, Math.floor(relX * safeCols) + 1));
  const row = Math.min(safeRows, Math.max(1, Math.floor(relY * safeRows) + 1));
  return { col, row };
}

/**
 * Convert a browser `WheelEvent` (`deltaY`, `deltaMode`) into discrete wheel
 * steps while smoothing high-frequency trackpad micro-deltas via `acc`.
 */
export function accumulateWheelSteps(
  acc: WheelAccumulator,
  ev: { deltaY: number; deltaMode: number },
  opts: { cellHeight: number; rows: number; maxStepsPerEvent?: number },
): { direction: "up" | "down"; steps: number } | null {
  if (!Number.isFinite(ev.deltaY) || ev.deltaY === 0) return null;
  const direction: "up" | "down" = ev.deltaY < 0 ? "up" : "down";
  const maxSteps = Math.max(1, opts.maxStepsPerEvent ?? 3);

  // Reset sub-step accumulator immediately when the user reverses scroll direction.
  if (acc.remainder !== 0 && Math.sign(ev.deltaY) !== Math.sign(acc.remainder)) {
    acc.remainder = 0;
  }

  // DOM_DELTA_PIXEL (0)
  if (ev.deltaMode === 0) {
    if (Math.abs(ev.deltaY) >= 50) {
      // Discrete mouse-wheel notch (~100-120px) or fast flick -> 1..maxSteps crisp wheel events.
      acc.remainder = 0;
      const steps = Math.min(maxSteps, Math.max(1, Math.round(Math.abs(ev.deltaY) / 100)));
      return { direction, steps };
    }
    // Smooth trackpad micro-event -> accumulate damped line deltas matching xterm's feel.
    const ch = opts.cellHeight > 0 ? opts.cellHeight : 16;
    acc.remainder += (ev.deltaY / ch) * 0.3;
    const whole = Math.trunc(acc.remainder);
    if (whole === 0) return null;
    acc.remainder -= whole;
    return { direction, steps: Math.min(maxSteps, Math.abs(whole)) };
  }

  // DOM_DELTA_LINE (1)
  if (ev.deltaMode === 1) {
    acc.remainder = 0;
    const steps = Math.min(maxSteps, Math.max(1, Math.round(Math.abs(ev.deltaY) / 3)));
    return { direction, steps };
  }

  // DOM_DELTA_PAGE (2)
  acc.remainder = 0;
  const pageSteps = Math.min(Math.max(maxSteps, 6), Math.max(3, Math.round(Math.abs(ev.deltaY) * 3)));
  return { direction, steps: pageSteps };
}

/** Encode one terminal mouse wheel event in SGR 1006 (`\x1b[<64;col;rowM`) or legacy X10 format. */
export function encodeMouseWheelSequence(opts: {
  direction: "up" | "down";
  col: number;
  row: number;
  sgr: boolean;
  shift?: boolean;
  alt?: boolean;
  ctrl?: boolean;
}): string {
  const mods = (opts.shift ? 4 : 0) | (opts.alt ? 8 : 0) | (opts.ctrl ? 16 : 0);
  const code = (opts.direction === "up" ? 64 : 65) | mods;
  const col = Math.max(1, Math.floor(opts.col));
  const row = Math.max(1, Math.floor(opts.row));
  if (opts.sgr) {
    return `\x1b[<${code};${col};${row}M`;
  }
  const cx = Math.min(223, col) + 32;
  const cy = Math.min(223, row) + 32;
  return `\x1b[M${String.fromCharCode(code + 32, cx, cy)}`;
}
