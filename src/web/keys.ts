/**
 * The keys (ui-spec §6) as every page draws them: the palette's hint in
 * the top bar, the palette's frame, and the key list. Each is HTML the
 * server renders; only the script (assets/palette.js) shows the hint and
 * opens either dialog, so with scripts off there are no keys and no
 * palette, and every action is in the tab order (F2, I2). Modifier keys
 * are named Ctrl here, and the script names them ⌘ on a Mac (I3). Pure.
 */
import { html, raw, type Html } from "./html";
import { moveName } from "./moves";

/** The modifier's name off a Mac; the script writes ⌘ over each [data-mod] on one (I3). */
const MOD = "Ctrl";

/** Keys pressed together, or one after another: each a kbd. */
const keys = (...k: string[]): Html => html`${k.map((x, i) => html`${i > 0 && " "}<kbd${x === MOD ? raw(" data-mod") : ""}>${x}</kbd>`)}`;

/**
 * Every key, where it works and what it does, as the key list says them
 * (§6): what each presses is named as the page names it, from the one table
 * of names (Y2, I4: "+ Ticket", "Undo", never "Take it back"). palette.js
 * binds the same keys; its tests press each of them.
 */
export const KEY_LIST: readonly { keys: readonly Html[]; where: string; does: string }[] = [
  { keys: [keys(MOD, "K"), keys("/")], where: "Anywhere", does: "Find: a page, a ticket, a view, or something to do" },
  { keys: [html`${keys("g")} then ${keys("d")}, ${keys("c")} or ${keys("f")}`], where: "Anywhere", does: "The Deck, the Chart, Fleet" },
  { keys: [keys("j"), keys("k")], where: "Deck, Chart", does: "The next card or row, the one before" },
  { keys: [keys("Enter")], where: "A card or a row", does: "A card's move; a row's ticket" },
  { keys: [keys("o")], where: "A card, a row, a boat", does: "Its chat" },
  { keys: [keys("u")], where: "After a change", does: `${moveName("undo")}, while the toast shows` },
  { keys: [keys("m")], where: "Deck", does: "The map key" },
  { keys: [keys("n")], where: "Chart", does: moveName("ticket.new") },
  { keys: [keys("e")], where: "Chart, on a row", does: "Its Edit" },
  { keys: [keys("s")], where: "Chart, on a row", does: "Its Start" },
  { keys: [keys("Esc")], where: "A dialog, a field", does: "Close it, or leave the field, back to its row" },
  { keys: [keys("?")], where: "Anywhere", does: "This list" },
];

const SEARCH = html`<svg viewBox="0 0 24 24" aria-hidden="true"><circle class="i-gear" cx="10.5" cy="10.5" r="6.5" stroke-width="2"/><path class="i-gear" d="m15.5 15.5 5 5" stroke-width="2.2" stroke-linecap="round"/></svg>`;

/**
 * The palette's hint (TopBar), after the page links and before Settings
 * (F11): a magnifier in a 44 px target below 900 px, named Find for
 * assistive technology and in its tooltip; from 900 px the word and its
 * key. Drawn hidden: the script shows it.
 */
export const PALETTE_HINT: Html = html`<button type="button" class="find" data-palette-open hidden aria-label="Find" aria-keyshortcuts="Control+K /" title="Find (Ctrl K)">${SEARCH}<span class="find-word">Find</span>${keys(MOD, "K")}</button>`;

/** The palette's frame: its field, which drives the results' list (a combobox), the results the server sends, and the polite region that says how many. */
const palette = html`<div popover id="palette" role="dialog" aria-labelledby="pal-t" class="sheet-dialog palette">
  <div class="hd"><label id="pal-t" for="pal-q">Find</label><button type="button" class="btn ghost flat" popovertarget="palette" popovertargetaction="hide">Close</button></div>
  <div class="pal-f"><input id="pal-q" type="text" placeholder="Search pages, tickets, projects, or actions…" role="combobox" aria-expanded="false" aria-controls="pal-list" aria-autocomplete="list" aria-describedby="pal-help" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go"><p id="pal-help" class="from">A page, a ticket, a project, a view, or something to do. Up and down choose; Enter goes.</p></div>
  <div class="pal-results" id="pal-results" data-count="0" data-said=""></div>
  <p class="sr" id="pal-said" role="status" aria-live="polite"></p>
</div>`;

/** The key list, opened with ?, or from the palette. */
const keyList = html`<div popover id="keylist" role="dialog" aria-labelledby="keylist-t" class="sheet-dialog keylist">
  <div class="hd"><b id="keylist-t">Keys</b><button type="button" class="btn ghost flat" popovertarget="keylist" popovertargetaction="hide" autofocus>Close</button></div>
  <ul class="keyrows">${KEY_LIST.map((k) => html`<li><span class="kk">${k.keys.map((x, i) => html`${i > 0 && html`<span class="or"> or </span>`}${x}`)}</span><span class="kd">${k.does}</span><span class="kw">${k.where}</span></li>`)}</ul>
  <p class="from">No single letter does anything while you type in a field, and while you type into an agent's terminal on Peek every key goes to the agent.</p>
</div>`;

/** Both dialogs, outside every region, so a live update never closes them. */
export const KEY_DIALOGS: Html = html`${palette}
${keyList}`;
