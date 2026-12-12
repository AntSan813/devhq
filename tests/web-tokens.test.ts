/**
 * The tokens' contrast (ui-spec 11.1, 11.2, A4), computed from devhq.css as
 * it ships rather than by hand: text at least 4.5:1, the edges of controls
 * and boats at least 3:1. Round 7 changed --fog to #5c6c76, so a quiet
 * boat's hull letter (--surface on --fog) reads at 4.5:1 or more.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

const css = readFileSync(join(import.meta.dir, "../src/web/assets/devhq.css"), "utf8");
const root = /:root\{([^}]*)\}/.exec(css)![1];
const token = (name: string): string => {
  const m = new RegExp(`--${name}:(#[0-9a-f]{6})`).exec(root);
  if (!m) throw new Error(`no --${name} in :root`);
  return m[1];
};

/** WCAG 2's relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(n >> 16) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe("contrast pairs (11.2), from the stylesheet", () => {
  test("the ratio is WCAG's: black on white is 21:1, a colour on itself 1:1", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#5c6c76", "#5c6c76")).toBe(1);
  });

  test("--fog is #5c6c76: a quiet boat is 4.5:1 or more on the water, and its hull letter 4.5:1 or more on it (ruling 2)", () => {
    expect(token("fog")).toBe("#5c6c76");
    expect(contrast(token("fog"), token("bg"))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token("surface"), token("fog"))).toBeGreaterThanOrEqual(4.5);
  });

  const PAIRS: [string, string, number][] = [
    ["ink", "surface", 4.5],
    ["ink-2", "surface", 4.5],
    ["ink-2", "bg", 4.5],
    ["ink-2", "band", 4.5],
    ["ink-3", "band", 4.5],
    ["attention", "surface", 4.5],
    ["attention", "bg", 4.5],
    ["ink", "amber", 4.5],
    ["teal-ink", "teal-bg", 4.5],
    ["teal-ink", "surface", 4.5],
    ["hair", "surface", 3],
    ["fog", "bg", 3],
    ["surface", "fog", 4.5],
  ];
  for (const [fg, bg, needs] of PAIRS) {
    test(`--${fg} on --${bg} is at least ${needs}:1`, () => {
      expect(contrast(token(fg), token(bg))).toBeGreaterThanOrEqual(needs);
    });
  }

  test("white on --attention, and the screen's muted text on --screen, are at least 4.5:1", () => {
    expect(contrast("#ffffff", token("attention"))).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#9fb6c2", token("screen"))).toBeGreaterThanOrEqual(4.5);
  });

  test("F11: the gear is a 44 px target; from 900 px the word replaces it; below 360 px the word beside the mark hides", () => {
    expect(css).toContain(".util{display:inline-grid;place-items:center;flex:none;width:44px;height:44px;");
    expect(css).toContain("@container page (max-width: 359px){.logo-word{display:none}}");
  });

  test("no text is set in fog: --fog colours only the quiet boat's drawing", () => {
    const uses = [...css.matchAll(/([^{}]+)\{[^}]*var\(--fog\)[^}]*\}/g)].map((m) => m[1].trim());
    expect(uses).toEqual([".sea-boat.fog", ".v.fog,.pic.fog"]);
  });
});

describe("the stylesheet's blocks", () => {
  test("every section starts at the top level: no block left open swallows the sections after it (two merges dropped a closing brace)", () => {
    const lines = css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).split("\n");
    const sections = css.split("\n").flatMap((l, i) => (l.startsWith("/* ── ") ? [i] : []));
    let depth = 0;
    const open: string[] = [];
    lines.forEach((l, i) => {
      if (sections.includes(i) && depth !== 0) open.push(css.split("\n")[i]!.slice(0, 40));
      depth += (l.match(/\{/g) ?? []).length - (l.match(/\}/g) ?? []).length;
    });
    expect(open).toEqual([]);
    expect(depth).toBe(0);
  });
});
