// Keys and the palette (ui-spec §6, F2's fourth use of script). Every page loads it after devhq.js.
// It shows the palette's hint and binds §6's keys; the palette is a field whose results the server
// renders as HTML (GET /palette?q=), which this swaps in, as live updates do (§1.5). Without it there
// are no keys and no palette, and every action is still in the tab order (I2).
//
// While Peek's terminal holds the keyboard ([data-typing], 2.6.1 T4) no key does anything here, Ctrl K
// included, and the palette doesn't open: every key goes to the agent (S4 ruling 11). A region held
// from live updates ([data-held]: a pointer over the Chart, his unsaved text) is no terminal, and the
// keys work there. Nothing here sends a byte to a session or presses Type here (T3, N1). No single
// letter acts while a field has focus (I1). Modifier names follow the platform: Ctrl off a Mac, ⌘ on
// one (I3).
(function () {
  "use strict";
  var body = document.body;
  if (!body) return;

  var nav = window.navigator || {};
  var MAC = /Mac|iPhone|iPad|iPod/.test(nav.platform || nav.userAgent || "");
  var G_MS = 1500; // how long g waits for the page's letter
  var ASK_MS = 120; // how long the field waits for him to stop typing before it asks
  var ITEMS = '[data-region="deck.waiting"] .sig, .chart-rows .trow, .chart-rows .kc';
  var ROWS = ".trow, .kc";

  var pal = document.getElementById("palette");
  var field = document.getElementById("pal-q");
  var said = document.getElementById("pal-said");
  var keyList = document.getElementById("keylist");
  var hint = document.querySelector("[data-palette-open]");
  var announceEl = document.getElementById("announce");

  // ── I3: the modifier's name ──────────────────────────────────────────────
  if (MAC) {
    document.querySelectorAll("[data-mod]").forEach(function (k) {
      k.textContent = "⌘";
    });
    if (hint) {
      hint.setAttribute("aria-keyshortcuts", "Meta+K /");
      hint.setAttribute("title", "Find (⌘ K)");
    }
  }
  if (hint && pal) hint.hidden = false;

  // ── What the page holds ──────────────────────────────────────────────────
  /** Peek's terminal, while he holds it (T4): every key is the agent's. peek-terminal.js marks it so. */
  function terminalHeld() {
    return document.querySelector("[data-typing]") !== null;
  }
  /** A field (I1): what he types into, an editable host's child included. A button or a link is no field. */
  function isField(el) {
    if (!el || !el.matches) return false;
    if (el.isContentEditable || el.matches("textarea, select")) return true;
    return el.matches("input") && !/^(button|submit|reset|image|hidden)$/.test(el.type || "");
  }
  /** An address's fragment as the id it names; none when its escapes are malformed (`#%`), which names nothing. */
  function idOf(fragment) {
    try {
      return decodeURIComponent(fragment);
    } catch (_) {
      return "";
    }
  }
  /** The dialog open over the page, if one is: a popover (boat card, map key, a word's meaning, the palette, the key list). */
  function openDialog() {
    try {
      return document.querySelector(":popover-open");
    } catch (_) {
      return null;
    }
  }
  function isOpen(el) {
    try {
      return !!el && el.matches(":popover-open");
    } catch (_) {
      return false;
    }
  }
  /** Say it once in the polite region (A6), so a key that does nothing here says why. */
  function announce(text) {
    if (!announceEl) return;
    announceEl.textContent = "";
    setTimeout(function () {
      announceEl.textContent = text;
    }, 30);
  }

  /** A dialog he opened, and the element he opened it from: closing it puts the focus back (A5). */
  var openers = [];
  function showDialog(el, focusEl) {
    var from = document.activeElement;
    // Opened from inside another (the palette's Keys result): back to where that one was opened from.
    openers.forEach(function (o) {
      if (o.dialog !== el && o.dialog.contains(from)) from = o.from;
    });
    openers.push({ dialog: el, from: from && from !== body ? from : null });
    el.showPopover();
    if (focusEl) focusEl.focus();
  }
  function onClosed(el) {
    var at = -1;
    openers.forEach(function (o, i) {
      if (o.dialog === el) at = i;
    });
    if (at === -1) return;
    var from = openers.splice(at, 1)[0].from;
    var a = document.activeElement;
    // Only when the focus went nowhere else: a click outside that closed it put the focus where he clicked.
    if (from && document.contains(from) && (!a || a === body || el.contains(a))) from.focus();
  }
  [pal, keyList].forEach(function (el) {
    if (!el) return;
    el.addEventListener("toggle", function (e) {
      if (e.newState === "closed") onClosed(el);
    });
  });

  // ── The palette ──────────────────────────────────────────────────────────
  var results = document.getElementById("pal-results");
  var asked = 0; // each ask is numbered; an answer older than the last asked is dropped
  var askTimer = null;

  function openPalette() {
    if (!pal || !field || terminalHeld()) return;
    if (isOpen(pal)) return void field.focus();
    showDialog(pal, field);
    field.value = "";
    ask("");
  }
  function closePalette() {
    if (isOpen(pal)) pal.hidePopover();
  }
  if (hint) hint.addEventListener("click", openPalette);

  function options() {
    return results ? Array.prototype.slice.call(results.querySelectorAll('[role="option"]')) : [];
  }
  function active() {
    var id = field && field.getAttribute("aria-activedescendant");
    return id ? document.getElementById(id) : null;
  }
  function choose(opt) {
    options().forEach(function (o) {
      o.setAttribute("aria-selected", o === opt ? "true" : "false");
      o.classList.toggle("on", o === opt);
    });
    if (opt) {
      field.setAttribute("aria-activedescendant", opt.id);
      if (opt.scrollIntoView) opt.scrollIntoView({ block: "nearest" });
    } else field.removeAttribute("aria-activedescendant");
  }
  function move(by) {
    var all = options();
    if (all.length === 0) return;
    var at = all.indexOf(active());
    choose(all[at === -1 ? 0 : Math.max(0, Math.min(all.length - 1, at + by))]);
  }

  function ask(q) {
    var n = ++asked;
    fetch("/palette?q=" + encodeURIComponent(q), { headers: { accept: "text/html" }, credentials: "same-origin" })
      .then(function (res) {
        if (!res.ok) throw new Error(String(res.status));
        return res.text();
      })
      .then(
        function (text) {
          if (n === asked) put(text);
        },
        function () {
          if (n === asked && said) said.textContent = "The search didn't answer. Reload the page and try again.";
        },
      );
  }
  /** The server's results in place of the last: the first chosen, and how many said politely. */
  function put(text) {
    var t = document.createElement("template");
    t.innerHTML = text.trim();
    var next = t.content.firstElementChild;
    if (!next || !results) return;
    results.replaceWith(next);
    results = next;
    var all = options();
    field.setAttribute("aria-expanded", all.length > 0 ? "true" : "false");
    choose(all[0] || null);
    if (said) said.textContent = next.getAttribute("data-said") || "";
  }

  // The field's own keys and typing, heard at the document like every key here (a swap never takes them with it).
  document.addEventListener("input", function (e) {
    if (!field || e.target !== field) return;
    clearTimeout(askTimer);
    askTimer = setTimeout(function () {
      ask(field.value);
    }, ASK_MS);
  });
  /** Up, down, Home and End choose a result; Enter takes the chosen. Says whether it was one of those. */
  function fieldKey(e) {
    var k = e.key;
    if (k === "ArrowDown" || k === "ArrowUp") {
      e.preventDefault();
      move(k === "ArrowDown" ? 1 : -1);
      return true;
    }
    if (k === "Home" || k === "End") {
      var all = options();
      if (all.length > 0) {
        e.preventDefault();
        choose(k === "Home" ? all[0] : all[all.length - 1]);
      }
      return true;
    }
    if (k === "Enter") {
      e.preventDefault();
      // What he typed may not have been asked for yet: Enter goes to the result he sees chosen.
      var opt = active();
      if (opt) take(opt);
      return true;
    }
    return false;
  }

  /**
   * A result taken here rather than by the browser: the key list, or a form on this very page, opened and focused
   * here so his view (the Chart's filters) is kept: a result on this page's path, whatever query its address names
   * (Save view's, the built default's), whose form is here. Says whether it was one of those.
   */
  function takeHere(opt) {
    if (opt.hasAttribute("data-keys")) {
      closePalette();
      openKeyList();
      return true;
    }
    var href = opt.getAttribute("href");
    var hash = href && !opt.getAttribute("target") ? href.indexOf("#") : -1;
    if (hash === -1 || href.slice(0, hash).split("?")[0] !== location.pathname) return false;
    var id = idOf(href.slice(hash + 1));
    var to = id ? document.getElementById(id) : null;
    if (!to) return false;
    closePalette();
    reach(to);
    return true;
  }
  /** A result taken with Enter: here, or the link or the first press, as the browser does it. */
  function take(opt) {
    if (!takeHere(opt)) opt.click();
  }
  // A result clicked: the same, so a click and Enter go the same way.
  document.addEventListener("click", function (e) {
    var t = e.target;
    var opt = t && t.closest && t.closest('#pal-results [role="option"]');
    if (opt && takeHere(opt)) e.preventDefault();
  });

  function openKeyList() {
    if (!keyList || terminalHeld()) return;
    if (isOpen(keyList)) return void keyList.hidePopover();
    showDialog(keyList, keyList.querySelector("[autofocus]"));
  }

  // ── Reaching a form: opened, its field focused ───────────────────────────
  /**
   * What a link named (`#nt-title`, `#piers`): every fold around it opened, and the focus on it, which brings it into
   * view; a section, which takes no focus of its own, is given it from script alone.
   */
  function reach(el) {
    for (var d = el.closest && el.closest("details"); d; d = d.parentElement && d.parentElement.closest("details")) d.open = true;
    if (!isField(el) && !el.matches("a[href], button, [tabindex]")) el.setAttribute("tabindex", "-1");
    el.focus();
  }
  function arrive() {
    // An address that names a field: the palette led here to a form (#nt-title).
    var name = location.hash ? idOf(location.hash.slice(1)) : "";
    var el = name ? document.getElementById(name) : null;
    if (el && isField(el)) return void reach(el);
    // A two-press control the server armed (N3): the palette's first press, or one made with scripts off, led here, and
    // the second press is his. The focus waits on it, so Enter is that press; nothing presses it for him.
    var armed = document.querySelector('form[data-armed="1"] button[type="submit"]');
    if (armed && (!document.activeElement || document.activeElement === body)) armed.focus();
  }
  arrive();
  if (window.addEventListener) window.addEventListener("hashchange", arrive);

  // ── The keys (§6) ────────────────────────────────────────────────────────
  /** The card or row the focus is on or in. */
  function current() {
    var a = document.activeElement;
    return a && a.closest ? a.closest(ITEMS) : null;
  }
  function shown(el) {
    return !el.hidden && !el.closest("details:not([open])") && !el.closest("[hidden]");
  }
  function items() {
    return Array.prototype.filter.call(document.querySelectorAll(ITEMS), shown);
  }
  function focusItem(el) {
    if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
    el.focus();
  }
  function step(by) {
    var all = items();
    if (all.length === 0) return;
    var at = all.indexOf(current());
    focusItem(all[at === -1 ? (by > 0 ? 0 : all.length - 1) : Math.max(0, Math.min(all.length - 1, at + by))]);
  }
  /**
   * Whether `el` is on show in `scope`: not hidden, nor in a closed fold, nor in a popover that isn't open (another
   * boat's card). `scope` itself may be a closed card: the boat he is on names it.
   */
  function onShow(el, scope) {
    if (el.closest("[hidden], details:not([open])")) return false;
    var pop = el.closest("[popover]");
    return !pop || pop === scope || isOpen(pop);
  }
  /**
   * The controls in `scope` named `name` that are on show, as Y2 names each move once everywhere ("Open the chat"). In
   * any case: a quiet link writes the same move in lower case mid-line (Fleet's "open the chat", FL2).
   */
  function allNamed(scope, name) {
    var want = name.toLowerCase();
    return scope ? Array.prototype.filter.call(scope.querySelectorAll("a[href], button"), function (c) {
      return c.textContent.trim().toLowerCase() === want && onShow(c, scope);
    }) : [];
  }
  function named(scope, name) {
    return allNamed(scope, name)[0] || null;
  }
  /** The thing a key about "its chat" means: a boat's card (the boat focused, or its card open), else the card or row. */
  function subject() {
    var a = document.activeElement;
    var dialog = openDialog();
    if (dialog && dialog.classList.contains("boatcard")) return dialog;
    if (a && a.getAttribute && a.getAttribute("popovertarget")) {
      var card = document.getElementById(a.getAttribute("popovertarget"));
      if (card && card.classList.contains("boatcard")) return card;
    }
    return current();
  }

  /** o: its chat. A card's or a boat's drawn Open the chat (a Review card's acknowledges its reviews as it goes, W5); a row's agent, through agent.open's page. */
  function openChat() {
    var s = subject();
    var chat = named(s, "Open the chat");
    if (!chat && !s && !document.querySelector(ITEMS)) {
      // On a page about one session (Peek, a ticket) its one chat on show; never a closed boat card's.
      var all = allNamed(document.getElementById("main"), "Open the chat");
      chat = all.length === 1 ? all[0] : null;
    }
    if (chat) return void chat.click();
    if (s && s.matches(ROWS) && s.getAttribute("data-slug") && s.querySelector('a[href^="/run/"]')) {
      window.open("/open/" + encodeURIComponent(s.getAttribute("data-slug")), "_blank", "noopener");
      return;
    }
    announce(!s && document.querySelector(ITEMS) ? "Move to a card or a row first, with j and k." : "No chat to open here.");
  }
  /** Enter on a card or row itself: a card's one move (its solid button), a row's ticket. */
  function press(item) {
    var go = item.matches(ROWS) ? item.querySelector("a.open") : item.querySelector(".acts .btn");
    if (go) go.click();
    else announce("This card's move is at a desk.");
  }
  function undo() {
    var b = document.querySelector("#toast form button");
    if (b) b.click();
    else announce("Nothing to undo.");
  }
  function chartKey(k) {
    if (k === "n") {
      var t = document.getElementById("nt-title");
      return t ? void reach(t) : announce("You can't make a ticket from this device.");
    }
    var row = current();
    if (!row || !row.matches(ROWS)) return announce("Move to a row first, with j and k.");
    if (k === "e") {
      var title = row.querySelector('details.ed input[name="value"]');
      return title ? void reach(title) : announce("This row can't be edited from this device.");
    }
    var start = row.querySelector('form[action^="/start/"] button');
    if (start) start.click();
    else announce("There's no Start on this row.");
  }

  var gAt = null; // when g was pressed, waiting for the page's letter
  var GO = { d: "/", c: "/chart", f: "/fleet" };

  document.addEventListener("keydown", function (e) {
    // T4, ruling 11: while he holds Peek's terminal, every key is the agent's.
    if (terminalHeld() || e.defaultPrevented || e.isComposing) return;
    var k = e.key;
    var a = document.activeElement;
    if (field && e.target === field && fieldKey(e)) return;
    if ((MAC ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey && (k === "k" || k === "K")) {
      e.preventDefault();
      return void (isOpen(pal) ? closePalette() : openPalette());
    }
    if (k === "Escape") {
      // A dialog closes itself; out of one, Esc leaves the field, back to its row or card, so j and k carry on from
      // there (A5); a field in neither is just left.
      if (!openDialog() && isField(a)) {
        var item = a.closest(ITEMS);
        if (item) focusItem(item);
        else a.blur();
      }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || isField(a)) return; // I1
    var g = gAt !== null && Date.now() - gAt < G_MS;
    gAt = null;
    if (g && GO[k]) {
      e.preventDefault();
      return void location.assign(GO[k]);
    }
    if (k === "/") {
      e.preventDefault();
      return void openPalette();
    }
    if (k === "?") {
      e.preventDefault();
      return void openKeyList();
    }
    var dialog = openDialog();
    if (k === "o" && (!dialog || dialog.classList.contains("boatcard"))) {
      e.preventDefault();
      return void openChat();
    }
    // The rest act on the page, never on what a dialog covers.
    if (dialog) return;
    if (k === "g") return void (gAt = Date.now());
    if (k === "j" || k === "k") {
      if (!document.querySelector(ITEMS)) return;
      e.preventDefault();
      return void step(k === "j" ? 1 : -1);
    }
    if (k === "Enter") {
      // Only on the card or row itself: on a control inside, Enter is the browser's own.
      if (a && a.matches && a.matches(ITEMS)) {
        e.preventDefault();
        press(a);
      }
      return;
    }
    if (k === "u") return void undo();
    if (k === "m") {
      var key = document.querySelector('[popovertarget="mapkey"]');
      if (key) key.click();
      return;
    }
    if ((k === "n" || k === "e" || k === "s") && document.querySelector(".chart-rows")) {
      e.preventDefault();
      chartKey(k);
    }
  });
})();
