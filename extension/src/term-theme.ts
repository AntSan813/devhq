/**
 * The Terminal tab's color themes: devhq's own Sea (the default), a paper
 * Light one in devhq's colors, Slate, and five well-known dark schemes. Pure:
 * the side panel stores the chosen id in its prefs and hands
 * `terminalThemeOptions` to xterm, live, without reconnecting the terminal.
 */
import type { ITheme } from "@xterm/xterm";

export const TERM_THEME_IDS = [
  "sea",
  "light",
  "slate",
  "tokyo-night",
  "catppuccin-mocha",
  "dracula",
  "one-dark",
  "gruvbox-dark",
] as const;

export type TermThemeId = (typeof TERM_THEME_IDS)[number];

export const TERM_THEME_DEFAULT: TermThemeId = "sea";

interface TermThemeDef {
  label: string;
  /** Drawn on a light ground: xterm then holds text to a stricter contrast, and the scrollbars turn dark. */
  isLight: boolean;
  theme: ITheme;
}

const DARK_SCROLLBAR = {
  scrollbarSliderBackground: "rgba(148, 163, 184, 0.28)",
  scrollbarSliderHoverBackground: "rgba(148, 163, 184, 0.46)",
  scrollbarSliderActiveBackground: "rgba(148, 163, 184, 0.56)",
} as const;

const LIGHT_SCROLLBAR = {
  scrollbarSliderBackground: "rgba(47, 69, 80, 0.26)",
  scrollbarSliderHoverBackground: "rgba(47, 69, 80, 0.44)",
  scrollbarSliderActiveBackground: "rgba(47, 69, 80, 0.56)",
} as const;

const THEMES: Record<TermThemeId, TermThemeDef> = {
  // devhq's Sea Chart screen (sidepanel.css --screen), unchanged from before themes existed.
  sea: {
    label: "Sea (devhq)",
    isLight: false,
    theme: {
      background: "#10181c",
      foreground: "#eaf2f5",
      cursor: "#f5e8b4",
      cursorAccent: "#10181c",
      selectionBackground: "#3d5360",
      scrollbarSliderBackground: "rgba(142, 195, 224, 0.28)",
      scrollbarSliderHoverBackground: "rgba(142, 195, 224, 0.52)",
      scrollbarSliderActiveBackground: "rgba(142, 195, 224, 0.68)",
      black: "#10181c",
      brightBlack: "#73838d",
      red: "#f08a8a",
      brightRed: "#ffb0ae",
      green: "#8fd19e",
      brightGreen: "#b4e6bf",
      yellow: "#f5e8b4",
      brightYellow: "#fff3c4",
      blue: "#8ec3e0",
      brightBlue: "#b5daee",
      magenta: "#e39ad6",
      brightMagenta: "#f2bde9",
      cyan: "#8fd6cf",
      brightCyan: "#b8e8e3",
      white: "#cfe3ec",
      brightWhite: "#fdfdf8",
    },
  },
  // devhq's paper surface and ink. On a light ground "white" is drawn as text far more often than as a
  // fill, so both whites are readable slates rather than near-invisible light ones.
  light: {
    label: "Light (paper)",
    isLight: true,
    theme: {
      background: "#fdfdf8",
      foreground: "#0c0c0c",
      cursor: "#a3238e",
      cursorAccent: "#fdfdf8",
      selectionBackground: "rgba(111, 151, 171, 0.32)",
      selectionForeground: "#0c0c0c",
      ...LIGHT_SCROLLBAR,
      black: "#0c0c0c",
      brightBlack: "#56646c",
      red: "#b91c1c",
      brightRed: "#991b1b",
      green: "#216e3a",
      brightGreen: "#166534",
      yellow: "#8a5a00",
      brightYellow: "#713f12",
      blue: "#1d4ed8",
      brightBlue: "#1e40af",
      magenta: "#a3238e",
      brightMagenta: "#86198f",
      cyan: "#0f766e",
      brightCyan: "#115e59",
      white: "#475569",
      brightWhite: "#2f4550",
    },
  },
  // Tailwind Slate dark palette.
  slate: {
    label: "Slate",
    isLight: false,
    theme: {
      background: "#0b1120",
      foreground: "#f8fafc",
      cursor: "#38bdf8",
      cursorAccent: "#0b1120",
      selectionBackground: "rgba(56, 189, 248, 0.3)",
      selectionForeground: "#ffffff",
      ...DARK_SCROLLBAR,
      black: "#1e293b",
      red: "#f87171",
      green: "#4ade80",
      yellow: "#fbbf24",
      blue: "#60a5fa",
      magenta: "#c084fc",
      cyan: "#22d3ee",
      white: "#e2e8f0",
      brightBlack: "#94a3b8",
      brightRed: "#fca5a5",
      brightGreen: "#86efac",
      brightYellow: "#fde047",
      brightBlue: "#93c5fd",
      brightMagenta: "#d8b4fe",
      brightCyan: "#67e8f9",
      brightWhite: "#ffffff",
    },
  },
  // folke/tokyonight.nvim, night.
  "tokyo-night": {
    label: "Tokyo Night",
    isLight: false,
    theme: {
      background: "#1a1b26",
      foreground: "#c0caf5",
      cursor: "#c0caf5",
      cursorAccent: "#1a1b26",
      selectionBackground: "#283457",
      selectionForeground: "#c0caf5",
      ...DARK_SCROLLBAR,
      black: "#15161e",
      red: "#f7768e",
      green: "#9ece6a",
      yellow: "#e0af68",
      blue: "#7aa2f7",
      magenta: "#bb9af7",
      cyan: "#7dcfff",
      white: "#a9b1d6",
      brightBlack: "#414868",
      brightRed: "#f7768e",
      brightGreen: "#9ece6a",
      brightYellow: "#e0af68",
      brightBlue: "#7aa2f7",
      brightMagenta: "#bb9af7",
      brightCyan: "#7dcfff",
      brightWhite: "#c0caf5",
    },
  },
  // catppuccin, Mocha.
  "catppuccin-mocha": {
    label: "Catppuccin Mocha",
    isLight: false,
    theme: {
      background: "#1e1e2e",
      foreground: "#cdd6f4",
      cursor: "#f5e0dc",
      cursorAccent: "#1e1e2e",
      selectionBackground: "#585b70",
      selectionForeground: "#cdd6f4",
      ...DARK_SCROLLBAR,
      black: "#45475a",
      red: "#f38ba8",
      green: "#a6e3a1",
      yellow: "#f9e2af",
      blue: "#89b4fa",
      magenta: "#f5c2e7",
      cyan: "#94e2d5",
      white: "#bac2de",
      brightBlack: "#585b70",
      brightRed: "#f38ba8",
      brightGreen: "#a6e3a1",
      brightYellow: "#f9e2af",
      brightBlue: "#89b4fa",
      brightMagenta: "#f5c2e7",
      brightCyan: "#94e2d5",
      brightWhite: "#a6adc8",
    },
  },
  // draculatheme.com.
  dracula: {
    label: "Dracula",
    isLight: false,
    theme: {
      background: "#282a36",
      foreground: "#f8f8f2",
      cursor: "#f8f8f2",
      cursorAccent: "#282a36",
      selectionBackground: "#44475a",
      selectionForeground: "#f8f8f2",
      ...DARK_SCROLLBAR,
      black: "#21222c",
      red: "#ff5555",
      green: "#50fa7b",
      yellow: "#f1fa8c",
      blue: "#bd93f9",
      magenta: "#ff79c6",
      cyan: "#8be9fd",
      white: "#f8f8f2",
      brightBlack: "#6272a4",
      brightRed: "#ff6e6e",
      brightGreen: "#69ff94",
      brightYellow: "#ffffa5",
      brightBlue: "#d6acff",
      brightMagenta: "#ff92df",
      brightCyan: "#a4ffff",
      brightWhite: "#ffffff",
    },
  },
  // Atom's One Dark syntax colors, as terminal ports carry them.
  "one-dark": {
    label: "One Dark",
    isLight: false,
    theme: {
      background: "#282c34",
      foreground: "#abb2bf",
      cursor: "#528bff",
      cursorAccent: "#282c34",
      selectionBackground: "#3e4451",
      selectionForeground: "#dcdfe4",
      ...DARK_SCROLLBAR,
      black: "#3f4451",
      red: "#e06c75",
      green: "#98c379",
      yellow: "#e5c07b",
      blue: "#61afef",
      magenta: "#c678dd",
      cyan: "#56b6c2",
      white: "#abb2bf",
      brightBlack: "#5c6370",
      brightRed: "#e06c75",
      brightGreen: "#98c379",
      brightYellow: "#e5c07b",
      brightBlue: "#61afef",
      brightMagenta: "#c678dd",
      brightCyan: "#56b6c2",
      brightWhite: "#dcdfe4",
    },
  },
  // morhetz/gruvbox, dark with medium contrast.
  "gruvbox-dark": {
    label: "Gruvbox Dark",
    isLight: false,
    theme: {
      background: "#282828",
      foreground: "#ebdbb2",
      cursor: "#ebdbb2",
      cursorAccent: "#282828",
      selectionBackground: "#504945",
      selectionForeground: "#ebdbb2",
      ...DARK_SCROLLBAR,
      black: "#282828",
      red: "#cc241d",
      green: "#98971a",
      yellow: "#d79921",
      blue: "#458588",
      magenta: "#b16286",
      cyan: "#689d6a",
      white: "#a89984",
      brightBlack: "#928374",
      brightRed: "#fb4934",
      brightGreen: "#b8bb26",
      brightYellow: "#fabd2f",
      brightBlue: "#83a598",
      brightMagenta: "#d3869b",
      brightCyan: "#8ec07c",
      brightWhite: "#ebdbb2",
    },
  },
};

/** Settings' theme choices, in `TERM_THEME_IDS` order. */
export const TERM_THEME_CHOICES: readonly (readonly [TermThemeId, string])[] = TERM_THEME_IDS.map((id) => [id, THEMES[id].label] as const);

/** A stored or typed theme id, or the default when it names no theme (an old build's prefs, a hand edit). */
export function normalizeTermThemeId(raw: unknown): TermThemeId {
  return typeof raw === "string" && (TERM_THEME_IDS as readonly string[]).includes(raw) ? (raw as TermThemeId) : TERM_THEME_DEFAULT;
}

export interface ResolvedTermTheme {
  id: TermThemeId;
  isLight: boolean;
  /** A fresh object every call: xterm applies a theme only when `options.theme` is assigned a new one. */
  theme: ITheme;
  /**
   * xterm lifts any foreground color under this ratio against its cell's background, so the authors'
   * dimmest grays (comments, Claude Code's secondary text) stay legible. Stricter on a light ground.
   */
  minimumContrastRatio: number;
  /** The ground, for what surrounds the grid (its padding, the status strip's edge) to match. */
  background: string;
  foreground: string;
  cursor: string;
}

export function resolveTermTheme(id: TermThemeId): ResolvedTermTheme {
  const { isLight, theme } = THEMES[id];
  const background = theme.background as string;
  return {
    id,
    isLight,
    theme: { ...theme, overviewRulerBorder: background },
    minimumContrastRatio: isLight ? 4.5 : 3,
    background,
    foreground: theme.foreground as string,
    cursor: theme.cursor as string,
  };
}
