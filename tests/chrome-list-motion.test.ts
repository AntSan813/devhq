/**
 * The Tasks list's motion (list-motion.ts): which threads slide in and which
 * fold away when a redraw lands, given that every redraw builds the list
 * afresh; and the side panel's CSS and DOM hooks for it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import { diffListRows, THREAD_ENTER_MS, THREAD_EXIT_MS, type ListSnapshot } from "../extension/src/list-motion";

const EXT = resolve(import.meta.dir, "..", "extension", "src");
const rows = (view: string, ...ids: string[]): ListSnapshot => ({ view, ids });
const none = new Map<string, number>();

describe("diffListRows", () => {
  test("the first drawing moves nothing: those threads were already there", () => {
    expect(diffListRows(null, rows("page", "a", "b"), none, 1_000)).toEqual({ entering: new Map(), leaving: [] });
  });

  test("another view moves nothing: the developer switched to those threads, they did not arrive", () => {
    const motion = diffListRows(rows("page", "a"), rows("app", "a", "b"), new Map([["a", 990]]), 1_000);
    expect(motion).toEqual({ entering: new Map(), leaving: [] });
  });

  test("a thread new to the same view slides in from now; one gone from it folds away", () => {
    const motion = diffListRows(rows("page", "a", "b", "c"), rows("page", "a", "c", "d"), none, 5_000);
    expect([...motion.entering]).toEqual([["d", 5_000]]);
    expect(motion.leaving).toEqual(["b"]);
  });

  test("a redraw mid-slide keeps the slide's start, so it resumes rather than replays", () => {
    const first = diffListRows(rows("page", "a"), rows("page", "a", "b"), none, 1_000);
    const again = diffListRows(rows("page", "a", "b"), rows("page", "a", "b"), first.entering, 1_300);
    expect([...again.entering]).toEqual([["b", 1_000]]);
  });

  test("a slide is forgotten once it has run its course, and with its thread", () => {
    const sliding = new Map([["b", 1_000]]);
    expect([...diffListRows(rows("page", "a", "b"), rows("page", "a", "b"), sliding, 1_000 + THREAD_ENTER_MS).entering]).toEqual([]);
    const gone = diffListRows(rows("page", "a", "b"), rows("page", "a"), sliding, 1_100);
    expect([...gone.entering]).toEqual([]);
    expect(gone.leaving).toEqual(["b"]);
  });

  test("a thread back in the list after leaving slides in again", () => {
    const motion = diffListRows(rows("page", "a"), rows("page", "a", "b"), new Map([["b", 100]]), 50_000);
    expect([...motion.entering]).toEqual([["b", 50_000]]);
  });
});

describe("side panel hooks", () => {
  const panel = readFileSync(resolve(EXT, "sidepanel.ts"), "utf8");
  const css = readFileSync(resolve(EXT, "sidepanel.css"), "utf8");

  test("the CSS durations are the ones the module waits on", () => {
    expect(css).toContain(`devhq-thread-in 200ms ease-out var(--enter-offset, 0ms) backwards`);
    expect(css).toContain(`devhq-thread-glow ${THREAD_ENTER_MS}ms ease-out var(--enter-offset, 0ms)`);
    const leaving = css.slice(css.indexOf(".thread-item[data-leaving] {"));
    expect(leaving).toContain(`max-height ${THREAD_EXIT_MS}ms ease-out`);
  });

  test("slides only when motion is welcome; folds only then too", () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\) \{\s*\.thread-item\[data-entering="true"\]/);
    expect(panel).toContain('if (ids.length === 0 || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return [];');
  });

  test("the view a drawing belongs to includes the connection, filter, scope, page and ticket, so a switch never animates", () => {
    expect(panel).toContain(
      "view: JSON.stringify([state.connection, state.settings.host, state.settings.port, threadStatusFilter, effectiveScope, threadViewMode, activeKey, scopeTicket])",
    );
  });

  test("leaving rows are read before the list is cleared and put back inert once it is rebuilt", () => {
    const render = panel.slice(panel.indexOf("function renderThreads"), panel.indexOf("function renderWorkspaceBanner"));
    const capture = render.indexOf("captureLeavingThreadRows(motion.leaving)");
    const clear = render.indexOf('threadsListEl.innerHTML = ""');
    const fold = render.indexOf("foldAwayLeavingThreadRows(leavingRows)");
    expect(capture).toBeGreaterThan(-1);
    expect(capture).toBeLessThan(clear);
    expect(fold).toBeGreaterThan(clear);
    const folding = panel.slice(panel.indexOf("function foldAwayLeavingThreadRows"));
    expect(folding).toContain("el.inert = true;");
    expect(folding).toContain("setTimeout(() => el.remove(), THREAD_EXIT_MS)");
  });
});
