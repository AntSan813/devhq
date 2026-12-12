/**
 * The content script's side of page diagnostics: asks the page's recorder
 * (`page-diagnostics-recorder.ts`, in the page's own world) for its buffers
 * over a pair of window events and sanitizes the answer before anything else
 * in the extension sees it. The page can read the request and forge the
 * answer, so nothing secret is ever sent and nothing received is trusted:
 * it is size-checked, parsed, then clamped and redacted field by field.
 *
 * The page's listeners run inside `dispatchEvent`, so a read is synchronous:
 * no answer by the time it returns means no recorder in this page.
 */
import {
  DIAGNOSTICS_REQUEST_EVENT,
  DIAGNOSTICS_RESPONSE_EVENT,
  MAX_DIAGNOSTICS_RESPONSE_CHARS,
  notCapturing,
  sanitizePageDiagnostics,
  type DiagnosticsClear,
  type PageDiagnostics,
} from "../../src/core/chrome-diagnostics";

let requestSeq = 0;

/** This page's buffers, sanitized; `clear` empties one of them (or both) once read. */
export function readPageDiagnostics(win: Window, clear: DiagnosticsClear | null = null): PageDiagnostics {
  const url = win.location.href;
  const id = `r${++requestSeq}-${Math.random().toString(36).slice(2)}`;
  // A holder, not a `let`: the listener fills it during dispatchEvent, which flow analysis can't see.
  const got: { answer: Record<string, unknown> | null } = { answer: null };
  const onResponse = (event: Event) => {
    const detail: unknown = (event as CustomEvent).detail;
    if (got.answer || typeof detail !== "string" || detail.length > MAX_DIAGNOSTICS_RESPONSE_CHARS) return;
    try {
      const parsed: unknown = JSON.parse(detail);
      if (parsed && typeof parsed === "object" && (parsed as { id?: unknown }).id === id) got.answer = parsed as Record<string, unknown>;
    } catch {
      // Not ours, or not JSON: wait for the real answer.
    }
  };
  win.addEventListener(DIAGNOSTICS_RESPONSE_EVENT, onResponse);
  try {
    win.dispatchEvent(new CustomEvent(DIAGNOSTICS_REQUEST_EVENT, { detail: JSON.stringify({ id, clear }) }));
  } finally {
    win.removeEventListener(DIAGNOSTICS_RESPONSE_EVENT, onResponse);
  }
  return (got.answer && sanitizePageDiagnostics({ ...got.answer, url })) ?? notCapturing(url);
}
