/**
 * The frame every page shares (ui-spec 1.2): a skip link, the top bar
 * (with, from S4, the palette's hint), banners when true, main, the bottom
 * bar on narrow screens, a toast region and a polite live region; and last,
 * outside every region, the palette and the key list (keys.ts). The
 * banners sit at the top of main, so they are inside a landmark and the
 * skip link lands on them. Pure.
 */
import { LEDGER_BEHIND } from "../core/db";
import { assetUrl } from "./assets";
import { html, raw, type Html } from "./html";
import { KEY_DIALOGS, PALETTE_HINT } from "./keys";
import { SYMBOLS } from "./marks";
import { when } from "./parts";
import type { Frame } from "./view";

/** F5: at most three page links, where he works. Settings is none of them (F11). The palette finds each. */
export const PAGES = [
  { page: "deck", label: "Deck", href: "/" },
  { page: "chart", label: "Chart", href: "/chart" },
  { page: "fleet", label: "Fleet", href: "/fleet" },
] as const;

export type PageName = (typeof PAGES)[number]["page"] | "settings";

const LOGO = html`<svg viewBox="0 0 28 28" aria-hidden="true"><circle class="i-sea" cx="14" cy="14" r="12" stroke-width="2"/><path class="i-attn" d="M14 4l3 10-3 10-3-10z"/><path class="i-paper" d="M4 14l10-3 10 3-10 3z" stroke-width="1.2" stroke-linejoin="round"/></svg>`;

const links = (current: PageName | null, cls: string) =>
  PAGES.map((p) => html`<a class="${cls}" href="${p.href}"${p.page === current ? raw(' aria-current="page"') : ""}>${p.label}</a>`);

const GEAR = html`<svg viewBox="0 0 24 24" aria-hidden="true"><path class="i-gear" d="M19.5 9.7 22 10.1v3.8l-2.5.4-.6 1.4 1.6 2-2.8 2.8-2-1.6-1.4.6-.4 2.5h-3.8l-.4-2.5-1.4-.6-2 1.6-2.8-2.8 1.6-2-.6-1.4-2.5-.4v-3.8l2.5-.4.6-1.4-1.6-2 2.8-2.8 2 1.6 1.4-.6.4-2.5h3.8l.4 2.5 1.4.6 2-1.6 2.8 2.8-1.6 2z" stroke-width="1.7" stroke-linejoin="round"/><circle class="i-gear" cx="12" cy="12" r="3.2" stroke-width="1.7"/></svg>`;

/**
 * F11: Settings is the shell's one utility link, at the top bar's right end
 * at every width: the word as a flat button from 900 px, a gear in a 44 px
 * target below it, named "Settings" for assistive technology and in its
 * tooltip. Never in the bottom bar.
 */
const settingsLink = (current: PageName | null): Html =>
  html`<a class="util" href="/settings/config" aria-label="Settings" title="Settings"${current === "settings" ? raw(' aria-current="page"') : ""}>${GEAR}<span class="util-word">Settings</span></a>`;

/**
 * W14: "(n) devhq", n every card including those behind "more"; "devhq"
 * with none, the Deck's. A page names what it is after the count, so
 * tabs can be told apart: "(8) Chart · devhq", "Doctor · Settings · devhq",
 * "Peek: Weekly planner · devhq".
 */
export const titleOf = (waiting: number, name: string | null = null): string =>
  `${waiting > 0 ? `(${waiting}) ` : ""}${name ? `${name} · ` : ""}devhq`;

/**
 * W20: the favicon is the mark, with the attention dot while any card
 * waits. A PNG for a browser that takes no SVG favicon, then the SVG, which
 * a browser that takes both prefers. Each link names both of its marks, so
 * the script can swap them as the count changes.
 */
const ICONS = [
  { type: "image/png", sizes: "32x32", plain: "mark.png", attention: "mark-attention.png" },
  { type: "image/svg+xml", sizes: null, plain: "mark.svg", attention: "mark-attention.svg" },
] as const;

export const iconLinks = (waiting: number): Html =>
  html`${ICONS.map(
    (i) =>
      html`<link rel="icon" type="${i.type}"${i.sizes && raw(` sizes="${i.sizes}"`)} href="${assetUrl(waiting > 0 ? i.attention : i.plain)}" data-plain="${assetUrl(i.plain)}" data-attention="${assetUrl(i.attention)}">\n`,
  )}`;

/**
 * What a region that carries the count tells the script: the count, for the
 * title and the favicon (W14, W20). Every page with live regions has one
 * such region.
 */
export const signalAttrs = (s: Pick<Frame, "waiting">): Html => raw(` data-count="${s.waiting}"`);

/**
 * What an action's redirect writes into a page's address to say what it
 * did (the toast's words, scripts off), which the page's script takes out
 * of the address once the page has said it, on every page, live regions or
 * none, so neither a reload nor Back says it again. A page whose address
 * also says how it is drawn (the Chart's view) names its own
 * (ShellInput.said), so none of its own keys is taken.
 */
export const REDIRECT_SAID: readonly string[] = ["done", "event", "ticket", "name", "harness", "on", "failed", "why", "stop", "armed", "token", "branch", "missing"];

export interface ShellInput {
  /** The page's own name, its h1. */
  heading: string;
  current: PageName | null;
  /** Cards waiting: the tab title and the favicon's mark (W14, W20). */
  waiting: number;
  /** What the tab names after the count (W14), which the script keeps as the count changes; null for plain "devhq", the Deck's. */
  titleName?: string | null;
  /** Files only this page loads, after devhq's own (Peek's terminal), and the licence they come under. */
  extra?: { styles: readonly string[]; scripts: readonly string[]; license: string };
  banners: Html;
  main: Html;
  toast: Html | null;
  /** The live hub's generation, for the event stream; null on a page with no live regions, where the script does only what needs none. */
  gen: number | null;
  /** Dialogs that sit outside every region, so a swap never closes them. */
  dialogs?: Html;
  /** The keys of its address an action's redirect wrote: REDIRECT_SAID unless the page says. */
  said?: readonly string[];
}

export function page(s: ShellInput): string {
  return `<!doctype html>${html`<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${titleOf(s.waiting, s.titleName ?? null)}</title>
${iconLinks(s.waiting)}<link rel="stylesheet" href="${assetUrl("devhq.css")}">
${s.extra?.styles.map((n) => html`<link rel="stylesheet" href="${assetUrl(n)}">\n`)}<script src="${assetUrl("devhq.js")}" defer></script>
<script src="${assetUrl("palette.js")}" defer></script>
${s.extra?.scripts.map((n) => html`<script src="${assetUrl(n)}" defer></script>\n`)}${s.extra && html`<link rel="license" href="${assetUrl(s.extra.license)}">`}
</head>
<body${s.gen !== null ? html` data-gen="${s.gen}"` : ""} data-said="${(s.said ?? REDIRECT_SAID).join(" ")}"${s.titleName ? html` data-title-name="${s.titleName}"` : ""}>
<a class="skip" href="#main">Skip to main content</a>
<div class="page">
<div class="app">
  <header class="top">
    <a class="logo" href="/" aria-label="devhq, the Deck">${LOGO}<span class="logo-word">devhq</span></a>
    <h1>${s.heading}</h1>
    <nav aria-label="Pages">${links(s.current, "navlink")}</nav>
    ${PALETTE_HINT}
    ${settingsLink(s.current)}
  </header>
  <main id="main" tabindex="-1">
  <div class="banner stale" id="stale" role="status" hidden></div>
  ${s.banners}
  ${s.main}
  </main>
  <nav class="tabs" aria-label="Pages">${links(s.current, "")}</nav>
</div>
</div>
<div class="toast" id="toast" role="status">${s.toast}</div>
<div class="sr" id="announce" aria-live="polite"></div>
${SYMBOLS}
${s.dialogs}
${KEY_DIALOGS}
</body>
</html>`}`;
}

// ── Banners (1.4) ───────────────────────────────────────────────────────────

/**
 * Only when true, and only about devhq itself (F10): the database is older
 * than the code, the service is down, hc isn't answering it, GitHub isn't
 * (gh logged out, or not answering, twice running), this device can't
 * change anything. The old database takes Service down's place, whose
 * start command would fail. A machine out of reach is no banner: the Deck
 * names it where its boats are drawn (V8). `region` is the page's name for it.
 */
export function bannersRegion(f: Frame, region: string, now: number): Html {
  const s = f.service;
  return html`<div class="banners" id="banners" data-region="${region}">${[
    s.oldDatabase && html`<div class="banner"><p>${LEDGER_BEHIND.said}</p><code>${LEDGER_BEHIND.fix}</code></div>`,
    !s.running &&
      !s.oldDatabase &&
      html`<div class="banner"><p>The devhq service isn't running. Everything you do still works. Live pages and PR checks are paused.</p><code>${s.start}</code></div>`,
    s.running &&
      s.hcQuiet &&
      html`<div class="banner"><p>Herdr isn't answering. devhq has heard nothing from it since ${
        s.hcQuiet.heardAt === null ? "it started" : when(s.hcQuiet.heardAt, now)
      }.</p></div>`,
    s.running && s.githubQuiet && !s.githubQuiet.loggedOut && githubBanner(s.githubQuiet, now),
    !f.canChange &&
      html`<div class="banner"><p>This device can read but not change anything. To pair it, run <code>devhq pair</code> on ${f.machine}.</p></div>`,
  ]}</div>`;
}

/** GitHub quiet (1.4): since when it was last checked, dropped when devhq doesn't know (V8's rule). Logged-out gh stays in Doctor rather than nagging at the top of every page. */
function githubBanner(q: { loggedOut: boolean; since: number | null }, now: number): Html | null {
  if (q.loggedOut) return null;
  const since = q.since === null ? "" : html` since ${when(q.since, now)}`;
  return html`<div class="banner"><p>GitHub isn't answering, so reviews and pull requests haven't been checked${since}.</p></div>`;
}
