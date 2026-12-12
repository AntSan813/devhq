/**
 * The Terminal tab's color themes (term-theme.ts) and how the side panel
 * stores and applies them: every theme complete and legible, an unknown
 * stored id falling back to Sea, and a switch recoloring the live terminal
 * without reconnecting it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { resolve } from "path";
import {
  normalizeTermThemeId,
  resolveTermTheme,
  TERM_THEME_CHOICES,
  TERM_THEME_DEFAULT,
  TERM_THEME_IDS,
  type TermThemeId,
} from "../extension/src/term-theme";

const EXT = resolve(import.meta.dir, "..", "extension", "src");

const ANSI = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
] as const;

/** WCAG relative luminance of a #rrggbb color. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe("terminal themes", () => {
  test("Sea stays the default, so nothing changes for anyone who never opens the setting", () => {
    expect(TERM_THEME_DEFAULT).toBe("sea");
    const sea = resolveTermTheme("sea");
    // devhq's --screen and --screen-text (sidepanel.css), the terminal's colors before themes existed.
    expect(sea.background).toBe("#10181c");
    expect(sea.foreground).toBe("#eaf2f5");
    expect(sea.cursor).toBe("#f5e8b4");
    expect(sea.theme.overviewRulerBorder).toBe("#10181c");
  });

  test("offers the brief's schemes, each with a label, in the order Settings lists them", () => {
    expect([...TERM_THEME_IDS]).toEqual(["sea", "light", "slate", "tokyo-night", "catppuccin-mocha", "dracula", "one-dark", "gruvbox-dark"]);
    expect(TERM_THEME_CHOICES.map(([id]) => id)).toEqual([...TERM_THEME_IDS]);
    expect(TERM_THEME_CHOICES.map(([, label]) => label)).toEqual([
      "Sea (devhq)",
      "Light (paper)",
      "Slate",
      "Tokyo Night",
      "Catppuccin Mocha",
      "Dracula",
      "One Dark",
      "Gruvbox Dark",
    ]);
  });

  test.each([...TERM_THEME_IDS])("%s defines all sixteen ANSI colors, the ground, the text and the cursor as hex", (id) => {
    const { theme } = resolveTermTheme(id);
    for (const key of [...ANSI, "background", "foreground", "cursor", "cursorAccent"] as const) {
      expect(theme[key], `${id}.${key}`).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(theme.selectionBackground, `${id}.selectionBackground`).toBeTruthy();
  });

  // WCAG AA for body text; the published schemes run 6.5:1 (One Dark) to 18:1 (Light).
  test.each([...TERM_THEME_IDS])("%s: plain text reads at 4.5:1 or better on its ground", (id) => {
    const t = resolveTermTheme(id);
    expect(contrast(t.foreground, t.background)).toBeGreaterThanOrEqual(4.5);
  });

  test("the light theme's every text color reads at 4.5:1 on its paper without xterm's help", () => {
    const light = resolveTermTheme("light");
    expect(light.isLight).toBe(true);
    for (const key of ANSI) {
      expect(contrast(light.theme[key] as string, light.background), `light.${key}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("xterm lifts dim colors to 3:1 on the dark grounds and to 4.5:1 on the light one", () => {
    for (const id of TERM_THEME_IDS) {
      const t = resolveTermTheme(id);
      expect(t.minimumContrastRatio, id).toBe(t.isLight ? 4.5 : 3);
      expect(t.isLight, id).toBe(id === "light");
    }
  });

  test("every resolve hands xterm a fresh theme object, since xterm reapplies only on a new one", () => {
    const a = resolveTermTheme("dracula");
    const b = resolveTermTheme("dracula");
    expect(a.theme).not.toBe(b.theme);
    expect(a.theme).toEqual(b.theme);
    a.theme.background = "#000000";
    expect(resolveTermTheme("dracula").background).toBe("#282a36");
  });

  test("a stored id that names no theme falls back to Sea", () => {
    for (const id of TERM_THEME_IDS) expect(normalizeTermThemeId(id)).toBe(id);
    for (const raw of [undefined, null, "", "solarized", "SEA", 3, { id: "dracula" }]) {
      expect(normalizeTermThemeId(raw)).toBe("sea" satisfies TermThemeId);
    }
  });
});

describe("side panel wiring", () => {
  const panel = readFileSync(resolve(EXT, "sidepanel.ts"), "utf8");
  const html = readFileSync(resolve(EXT, "sidepanel.html"), "utf8");
  const css = readFileSync(resolve(EXT, "sidepanel.css"), "utf8");

  test("the theme is stored with the panel's other prefs in chrome.storage.local, and read back through normalizeTermThemeId", () => {
    expect(panel).toContain("[STORAGE_PANEL_PREFS]: { termFontSize, termTheme: termThemeId, threadViewMode, extInstallDir }");
    expect(panel).toContain("applyTermTheme(normalizeTermThemeId(prefs?.termTheme), false)");
  });

  test("a switch recolors the live terminal in place, never by reattaching it", () => {
    const apply = panel.slice(panel.indexOf("function applyTermTheme"), panel.indexOf("function setWorkspaceTab"));
    expect(apply).toContain("liveTerm.term.options.theme = resolved.theme");
    expect(apply).toContain("liveTerm.term.options.minimumContrastRatio = resolved.minimumContrastRatio");
    expect(apply).not.toMatch(/attachLiveTerminal|detachLiveTerminal|refitLiveTerminal/);
    // The grid's padding and the viewport follow the theme's ground through --term-bg.
    expect(apply).toContain('termWrap.style.setProperty("--term-bg", resolved.background)');
    expect(css).toContain("background: var(--term-bg, var(--screen));");
    expect(css).toContain("background-color: var(--term-bg, var(--screen)) !important;");
    expect(css).toContain('.term-wrap[data-term-light="true"]');
  });

  test("a new terminal starts in the chosen theme, and tells the hub its colors on attach", () => {
    expect(panel).toContain("theme: colors.theme,");
    expect(panel).toContain("minimumContrastRatio: colors.minimumContrastRatio,");
    expect(panel).toMatch(/fg: shown\.foreground,\s*bg: shown\.background,\s*cursor: shown\.cursor,/);
    expect(panel).not.toContain("TERM_THEME.");
  });

  test("Settings lists the themes from TERM_THEME_CHOICES, so the list has one source", () => {
    expect(html).toContain('data-settings-section="terminal"');
    expect(html).toMatch(/<select class="dk-input dk-select" data-term-theme-select><\/select>/);
    expect(panel).toContain("termThemeSelect.replaceChildren(...TERM_THEME_CHOICES.map(([id, label]) => new Option(label, id)))");
  });
});
