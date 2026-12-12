// devhq's one script (ui-spec F2). It adds three things to pages that work
// without it: live region refresh, changes without a full reload, and undo.
// Every region it swaps is HTML the server rendered; nothing is built here
// from JSON.

// ── For every page, live regions or none ──
// What a redirect said, kept out of a reload; the toast; what a form holds against what was drawn; F12's marks; and
// what a refusal says.
// F12, what he typed or chose and hasn't saved, marked one way on every page: the Chart's forms and the file editors
// alike, each field holding it wears his colour (K2), a box ticked by its label, and its form says "not saved" once,
// beside the button that saves it, or at its end (devhq.css .unsaved, .not-saved).
(function () {
  var body = document.body;

  // What an action's redirect said has been said: keep it out of a reload, and out of Back, on every page, live
  // regions or none. The page names those keys (shell.ts REDIRECT_SAID, or its own), so a key its address draws by
  // (the Chart's harness filter) stays.
  (function () {
    var q = new URLSearchParams(location.search);
    var said = ((body && body.dataset.said) || "").split(" ").filter(function (k) {
      return k && q.has(k);
    });
    if (said.length === 0) return;
    said.forEach(function (k) {
      q.delete(k);
    });
    var rest = q.toString();
    history.replaceState(null, "", location.pathname + (rest ? "?" + rest : "") + location.hash);
  })();

  function reducedMotion() {
    return !!(typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }
  window.devhqReducedMotion = reducedMotion;

  // ── The toast (W12) ──
  // It goes 5 s after it is said, on every page, unless the pointer is over it or the focus in it: its Undo never
  // leaves under his press. He leaves it, and it has its 5 s again.
  var toastEl = document.getElementById("toast");
  var toastTimer = null;
  var toastLeaveTimer = null;
  var toastHovered = false;
  var toastFocused = false;
  function hideToastLater() {
    clearTimeout(toastLeaveTimer);
    clearTimeout(toastTimer);
    if (!toastEl || toastEl.childElementCount === 0 || toastHovered || toastFocused) return;
    toastLeaveTimer = setTimeout(function () {
      if (!reducedMotion() && toastEl.childElementCount > 0) toastEl.classList.add("leaving");
    }, 4820);
    toastTimer = setTimeout(function () {
      toastEl.classList.remove("leaving");
      toastEl.replaceChildren();
    }, 5000);
  }
  function keepToast() {
    clearTimeout(toastLeaveTimer);
    clearTimeout(toastTimer);
    toastEl.classList.remove("leaving");
  }
  function inToast(el) {
    return !!(toastEl && el && toastEl.contains(el));
  }
  window.devhqToast = function (text, undoAction) {
    if (!toastEl) return;
    toastEl.classList.remove("leaving");
    toastEl.replaceChildren();
    var span = document.createElement("span");
    span.textContent = text;
    toastEl.append(span);
    if (undoAction) {
      var form = document.createElement("form");
      form.method = "post";
      form.action = undoAction;
      form.setAttribute("data-undo", "");
      var b = document.createElement("button");
      b.type = "submit";
      b.textContent = "Undo";
      form.append(b);
      toastEl.append(form);
    }
    // What held the last one went with it; a browser need not say the pointer left an element it took away.
    toastHovered = false;
    toastFocused = inToast(document.activeElement);
    hideToastLater();
  };
  hideToastLater();
  document.addEventListener("pointerover", function (e) {
    if (!inToast(e.target)) return;
    toastHovered = true;
    keepToast();
  });
  document.addEventListener("pointerout", function (e) {
    if (!inToast(e.target) || inToast(e.relatedTarget)) return;
    toastHovered = false;
    hideToastLater();
  });
  document.addEventListener("focusin", function (e) {
    if (!inToast(e.target)) return;
    toastFocused = true;
    keepToast();
  });
  document.addEventListener("focusout", function (e) {
    if (!inToast(e.target) || inToast(e.relatedTarget)) return;
    toastFocused = false;
    hideToastLater();
  });

  // ── What a form holds against what the page drew (F8, F12) ──
  // What he typed or chose and hasn't posted is what differs from what the page drew it with, or it last saved: so a
  // page can hold a live update off it, mark it, and put it back. The Chart's rows and the regions that hold his edits
  // (below) each ask it.
  /** What he can change in a form, in order. */
  function editables(form) {
    return Array.prototype.slice.call(form.querySelectorAll('input[name]:not([type="hidden"]), select[name], textarea[name]'));
  }
  function valueOf(c) {
    return c.type === "checkbox" ? c.checked : c.value;
  }
  function valuesOf(form) {
    return editables(form).map(valueOf);
  }
  window.devhqDrawn = {
    editables: editables,
    valuesOf: valuesOf,
    /** What the form holds now, or `values`, is what was drawn: drawn afresh, or just saved. */
    take: function (form, values) {
      form.devhqAsDrawn = values || valuesOf(form);
    },
    /** Whether `c`, the form's `i`th field, differs from what was drawn. */
    changed: function (form, c, i) {
      var d = form.devhqAsDrawn;
      return !!d && valueOf(c) !== d[i];
    },
    /** Whether the form holds something of his it hasn't posted. */
    unsaved: function (form) {
      var d = form.devhqAsDrawn;
      if (!d) return false;
      var now = valuesOf(form);
      return now.length !== d.length || now.some(function (x, i) {
        return x !== d[i];
      });
    },
    /** The form as it was drawn. */
    putBack: function (form) {
      var d = form.devhqAsDrawn;
      if (!d) return;
      editables(form).forEach(function (c, i) {
        if (c.type === "checkbox") c.checked = d[i];
        else c.value = d[i];
      });
    },
  };

  window.devhqNotSaved = function (form, marks, button) {
    var mine = false;
    marks.forEach(function (m) {
      var el = m.field.type === "checkbox" ? m.field.closest("label") || m.field : m.field;
      el.classList.toggle("unsaved", m.his);
      mine = mine || m.his;
    });
    var note = form.querySelector(".not-saved");
    if (mine && !note) {
      note = document.createElement("span");
      note.className = "not-saved";
      note.textContent = "not saved";
      if (button) button.after(note);
      else form.append(note);
    } else if (!mine && note) note.remove();
  };

  /**
   * What a refusal says, in either shape a server gives one: a verb's
   * {ok: false, error: {message}}, or the guard's {reason, message}. The
   * guard's not_paired means this device can read but not change anything.
   * Here, not with the live regions below, so a page with none (Settings) reads one too.
   */
  window.devhqRefusal = function (answer) {
    var said = (answer && answer.error && answer.error.message) || (answer && answer.message);
    return { message: said || "devhq refused that and didn't say why. Reload and try again.", unpaired: !!answer && answer.reason === "not_paired" };
  };

  // Cross-document View Transitions direction: top-level sections glide along their
  // tab order (Deck -> Chart -> Fleet -> Settings), drilling into a ticket/Peek slides forward,
  // returning slides back, and sub-tabs or filter queries cross-fade cleanly in place.
  function routeRank(pathname) {
    var p = (pathname || "/").replace(/\/+$/, "") || "/";
    if (p === "/") return { depth: 0, order: 0, group: "deck" };
    if (p === "/chart" || p.indexOf("/chart/") === 0) return { depth: 0, order: 1, group: "chart" };
    if (p === "/fleet") return { depth: 0, order: 2, group: "fleet" };
    if (p === "/settings" || p.indexOf("/settings/") === 0) return { depth: 0, order: 3, group: "settings" };
    if (p.indexOf("/t/") === 0 || p.indexOf("/run/") === 0) {
      return { depth: 1, order: 0, group: "detail" };
    }
    return { depth: 0, order: 4, group: "other" };
  }
  function navDirection(fromPath, toPath) {
    var a = (fromPath || "/").replace(/\/+$/, "") || "/";
    var b = (toPath || "/").replace(/\/+$/, "") || "/";
    if (a === b) return "fade";
    var from = routeRank(a);
    var to = routeRank(b);
    if (from.group === to.group && (from.group === "settings" || from.group === "chart")) return "fade";
    if (to.depth > from.depth) return "forward";
    if (to.depth < from.depth) return "back";
    if (to.order > from.order) return "forward";
    if (to.order < from.order) return "back";
    return "fade";
  }
  window.devhqNavDirection = navDirection;
  if (typeof window.addEventListener === "function") {
    window.addEventListener("pageswap", function (e) {
      var root = document.documentElement;
      if (!root || !e || !e.viewTransition || !e.activation || !e.activation.entry || !e.activation.entry.url) return;
      try {
        var toPath = new URL(e.activation.entry.url).pathname;
        root.setAttribute("data-nav", navDirection(location.pathname, toPath));
      } catch (_) {}
    });
    window.addEventListener("pagereveal", function (e) {
      var root = document.documentElement;
      if (!root || !e || !e.viewTransition) return;
      var nav = window.navigation;
      var fromUrl = nav && nav.activation && nav.activation.from && nav.activation.from.url;
      if (fromUrl) {
        try {
          root.setAttribute("data-nav", navDirection(new URL(fromUrl).pathname, location.pathname));
        } catch (_) {}
      }
      var clear = function () {
        root.removeAttribute("data-nav");
      };
      if (e.viewTransition.finished && typeof e.viewTransition.finished.then === "function") {
        e.viewTransition.finished.then(clear, clear);
      }
    });
  }
})();

// ── Two presses (P3, N3), on every page, live regions or none ──
(function () {
  // A form with data-confirm acts only on a second press within 10 s: Stop,
  // a Remove in Tidy, Settings' Revoke. The first asks the server for its
  // token, which the second must bring back, and arms the button with it: solid, saying
  // what the second press does, with what else goes beneath when the server
  // says (a [data-also] line). The second is the browser's own post, or,
  // for a form that clears in place, the post below. When the token lapses
  // it goes back to its outline: the server says how long it is good for,
  // counted from when the press that asked for it was sent, so the page is
  // never armed after the server has let it go. Without the script, the
  // server answers the first press with the page asking for the second,
  // armed already, and saying how long it has left; that page disarms too.
  // While a form asks, is armed, or has its second press out, its region
  // isn't swapped (held, below): a refresh would put the unarmed button back.
  // One press at a time: another while one is out does nothing.
  var CONFIRM_MS = 10000;
  var toast = window.devhqToast;
  var refusal = window.devhqRefusal;
  /** Any swap held for a press put in, on a page with live regions. */
  function settle() {
    if (window.devhq) window.devhq.settle();
  }
  function pressParts(form) {
    var item = form.closest("li") || form.closest(".pad");
    return { button: form.querySelector('button[type="submit"]'), token: form.querySelector('input[name="token"]'), also: item ? item.querySelector("[data-also]") : null };
  }
  /** Out of the armed state, as it is: its second press answered, or its form gone. */
  function dropArmed(form) {
    clearTimeout(form.devhqDisarm);
    form.removeAttribute("data-armed");
    form.removeAttribute("data-armed-ms");
    form.removeAttribute("data-posting");
  }
  /** Back to its outline, saying nothing of what else goes, and any swap held for it put in. */
  function disarm(form) {
    dropArmed(form);
    var p = pressParts(form);
    if (p.token) p.token.setAttribute("value", "");
    if (p.button) {
      if (form.dataset.label !== undefined) p.button.textContent = form.dataset.label;
      p.button.classList.add("ghost");
    }
    if (p.also) {
      p.also.textContent = "";
      p.also.hidden = true;
    }
    settle();
  }
  /** Disarm `form` once `ms` have passed since `sent`, when the press that asked was sent. */
  function disarmAfter(form, ms, sent) {
    clearTimeout(form.devhqDisarm);
    form.devhqDisarm = setTimeout(function () {
      disarm(form);
    }, Math.max(0, ms - (Date.now() - sent)));
  }
  /** Armed with the server's answer to a press sent at `sent`: its token, how long it is good for, what else goes. */
  function armPress(form, answer, sent) {
    var p = pressParts(form);
    if (p.button && form.dataset.label === undefined) form.dataset.label = p.button.textContent;
    form.removeAttribute("data-posting");
    if (p.token) p.token.setAttribute("value", answer.confirm);
    form.dataset.armed = "1";
    if (p.button) {
      p.button.textContent = form.dataset.confirm;
      p.button.classList.remove("ghost");
    }
    if (p.also && answer.also) {
      p.also.textContent = answer.also;
      p.also.hidden = false;
    }
    disarmAfter(form, typeof answer.ms === "number" ? answer.ms : CONFIRM_MS, sent);
  }
  /** An answer that is the server asking again: a token, and nothing done. */
  function asksAgain(answer) {
    return !!answer && answer.ok === true && typeof answer.confirm === "string" && answer.toast === undefined;
  }
  // Armed by the server (scripts were off for the first press): it lapses when the server said, from when this page was asked for.
  document.querySelectorAll('form[data-confirm][data-armed="1"]').forEach(function (form) {
    var perf = window.performance;
    var since = perf && typeof perf.now === "function" ? perf.now() : 0;
    var ms = Number(form.dataset.armedMs);
    disarmAfter(form, isFinite(ms) ? ms : CONFIRM_MS, Date.now() - since);
  });
  document.addEventListener("submit", function (e) {
    var form = e.target;
    if (!(form instanceof HTMLFormElement) || form.dataset.confirm === undefined) return;
    if (form.dataset.asking === "1" || form.dataset.posting === "1") return void e.preventDefault();
    if (form.dataset.armed === "1") {
      // The second press: the browser's post, or the one below. Once.
      form.dataset.posting = "1";
      return;
    }
    e.preventDefault();
    form.dataset.asking = "1";
    var sent = Date.now();
    fetch(form.getAttribute("action") || "", { method: "POST", body: new FormData(form), headers: { accept: "application/json" } })
      .then(function (res) {
        return res.json();
      })
      .catch(function (err) {
        return { ok: false, error: { message: "devhq didn't answer: " + err.message + ". Try again." } };
      })
      .then(function (answer) {
        form.removeAttribute("data-asking");
        if (asksAgain(answer)) return void armPress(form, answer, sent);
        var why = refusal(answer);
        // A Tidy line says it beneath its fact (the live regions' script, below); anything else, the toast.
        if (!(window.devhq && window.devhq.refuseBeneath(form, why))) toast(why.message, null);
        settle();
      });
  });
  window.devhqPress = { arm: armPress, drop: dropArmed, disarm: disarm, asksAgain: asksAgain };
})();

(function () {
  "use strict";
  var body = document.body;
  // Everything here is for a page with live regions.
  if (!body || body.dataset.gen === undefined) return;

  var toast = window.devhqToast;
  var reducedMotion = window.devhqReducedMotion;
  var announceEl = document.getElementById("announce");
  var staleEl = document.getElementById("stale");
  var icons = Array.prototype.slice.call(document.querySelectorAll('link[rel="icon"]'));
  var SWAP_HOLD_MS = 5000; // W19
  var STALE_MS = 30000; // ui-spec 1.4
  var trueAt = new Date();

  function region(name) {
    return document.querySelector('[data-region="' + CSS.escape(name) + '"]');
  }
  /** The regions the stream keeps fresh; one read on demand (a screen) is fetched only when asked for. */
  function liveRegions() {
    return Array.prototype.map.call(document.querySelectorAll("[data-region]:not([data-on-demand])"), function (el) {
      return el.dataset.region;
    });
  }

  // ── The title and the favicon (W14, W20) ─────────────────────────────────
  // Each is touched only when it changes (M1): a favicon set again, even to the same mark, is fetched
  // and drawn again by some browsers.
  var titleName = body.dataset.titleName || "";
  function count(n) {
    n = Number(n) || 0;
    var title = (n > 0 ? "(" + n + ") " : "") + (titleName ? titleName + " · " : "") + "devhq";
    if (document.title !== title) document.title = title;
    icons.forEach(function (link) {
      var href = n > 0 ? link.dataset.attention : link.dataset.plain;
      if (href && link.getAttribute("href") !== href) link.setAttribute("href", href);
    });
  }

  /** What a region carrying the count tells the page: the title and favicon. */
  function signals(el) {
    if (el.dataset.count !== undefined) count(el.dataset.count);
  }

  // ── Holding a swap (F8, W19) ─────────────────────────────────────────────
  var pressed = null; // the element a pointer is pressed on
  var inListSince = 0; // when a pointer went into the waiting list
  var pending = {}; // region name -> HTML waiting to be put in
  var keptAt = {}; // region name -> when a hold first kept an update back from it, until one goes in
  var flushTimer = null;

  document.addEventListener("pointerdown", function (e) {
    pressed = e.target;
  }, true);
  ["pointerup", "pointercancel"].forEach(function (t) {
    document.addEventListener(t, function () {
      pressed = null;
      later(0);
    }, true);
  });
  document.addEventListener("pointerover", function (e) {
    var inList = e.target.closest && e.target.closest('[data-region="deck.waiting"]');
    if (inList && !inListSince) inListSince = Date.now();
  });
  document.addEventListener("pointerout", function (e) {
    var to = e.relatedTarget;
    if (!(to && to.closest && to.closest('[data-region="deck.waiting"]'))) {
      inListSince = 0;
      later(0);
    }
  });
  document.addEventListener("focusout", function () {
    later(0);
  });
  document.addEventListener("toggle", function () {
    later(0);
  }, true);

  function dialogOpen() {
    try {
      return document.querySelector(":popover-open") !== null;
    } catch (_) {
      return false;
    }
  }
  function held(el) {
    // His terminal while he holds it (T6), or a form holding what he typed and hasn't posted (F8): no update replaces it.
    if (el.hasAttribute("data-held")) return true;
    var a = document.activeElement;
    // A field he is in, or the hold's own Go to it (F12), which leads back to one.
    if (a && el.contains(a) && a.matches("input, textarea, select, [contenteditable], [data-go-held]")) return true;
    // A button asking for its token, armed for its second press, or that press out (N3): the region's own copy would be unarmed.
    if (el.querySelector('form[data-asking="1"], form[data-armed="1"], form[data-posting="1"]')) return true;
    if (dialogOpen()) return true;
    if (pressed && el.contains(pressed)) return true;
    return false;
  }
  function later(ms) {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flush, ms);
  }
  /** A hold kept an update back from `name` (F8): told to the page once, with when, for it to say so (F12). */
  function kept(name) {
    if (keptAt[name] !== undefined) return;
    keptAt[name] = Date.now();
    if (typeof CustomEvent === "function" && document.dispatchEvent) document.dispatchEvent(new CustomEvent("devhq:kept", { detail: { name: name, at: keptAt[name] } }));
  }

  function parse(html) {
    var t = document.createElement("template");
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  }
  function keys(el) {
    var out = {};
    el.querySelectorAll("[data-key]").forEach(function (x) {
      out[x.dataset.key] = true;
    });
    return out;
  }

  /** How to find the focused element again in the new region. */
  function focusSelector(el) {
    if (!el || el === document.body) return null;
    if (el.id) return "#" + CSS.escape(el.id);
    var keyed = el.closest("[data-key]");
    var scope = keyed ? '[data-key="' + CSS.escape(keyed.dataset.key) + '"] ' : "";
    if (el.getAttribute("popovertarget")) return scope + '[popovertarget="' + CSS.escape(el.getAttribute("popovertarget")) + '"]';
    if (el.getAttribute("href")) return scope + 'a[href="' + CSS.escape(el.getAttribute("href")) + '"]';
    if (el.matches("button")) return scope + "button";
    return null;
  }

  function arrive(next, before) {
    next.querySelectorAll("[data-key]").forEach(function (x) {
      if (before[x.dataset.key]) return;
      x.classList.add("arrive");
      // A6: a new Blocked card is said once, politely.
      if (x.classList.contains("blocked") && x.getAttribute("aria-label")) announceEl.textContent = x.getAttribute("aria-label");
    });
  }

  // ── Live region FLIP & motion ────────────────────────────────────────────
  // Region swaps replace whole server-rendered subtrees, so CSS transitions alone
  // can't animate boats gliding between stops, cards shifting up, or fuel bars
  // filling. Measure before swap and play Web Animations after, skipped cleanly
  // under prefers-reduced-motion.
  var MOTION_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

  function laneKeyOf(el) {
    var lane = el.closest && el.closest(".lane");
    if (lane) {
      var b = lane.querySelector(".lane-h b");
      return (b ? b.textContent : "") + (lane.classList.contains("loose") ? "::loose" : "");
    }
    var card = el.closest && el.closest(".proj-card");
    if (card) return card.getAttribute("data-route-key") || "";
    var tier = el.closest && el.closest(".sea-tier");
    if (tier) return tier.getAttribute("aria-label") || "";
    return "";
  }

  function markKeyOf(mk) {
    return (mk.getAttribute && mk.getAttribute("data-mk-key")) || mk.getAttribute("popovertarget");
  }

  function snapshotSea(root) {
    if (reducedMotion() || !root || typeof root.getBoundingClientRect !== "function") return null;
    var seaRect = root.getBoundingClientRect();
    var marks = {};
    root.querySelectorAll(".mk[popovertarget]").forEach(function (mk) {
      var id = markKeyOf(mk);
      if (!id || typeof mk.getBoundingClientRect !== "function") return;
      var rect = mk.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) return;
      var lane = mk.closest && (mk.closest(".lane") || mk.closest(".proj-card") || mk.closest(".sea-tier"));
      var laneRect = lane && typeof lane.getBoundingClientRect === "function" ? lane.getBoundingClientRect() : seaRect;
      marks[id] = {
        lane: laneKeyOf(mk),
        lx: rect.left - laneRect.left,
        ly: rect.top - laneRect.top,
        sx: rect.left - seaRect.left,
        sy: rect.top - seaRect.top,
        marks: mk.getAttribute("data-marks") || "",
      };
    });
    return { kind: "sea", marks: marks };
  }

  function animateSea(next, snap) {
    if (!snap || reducedMotion() || typeof next.getBoundingClientRect !== "function") return;
    var seaRect = next.getBoundingClientRect();
    var prev = snap.marks;
    next.querySelectorAll(".mk[popovertarget]").forEach(function (mk) {
      if (typeof mk.animate !== "function" || typeof mk.getBoundingClientRect !== "function") return;
      var id = markKeyOf(mk);
      if (!id) return;
      var rect = mk.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) return;
      var old = prev[id];
      if (!old) {
        mk.animate(
          [
            { opacity: 0, transform: "translateY(8px) scale(0.86)" },
            { opacity: 1, transform: "translateY(0) scale(1)" },
          ],
          { duration: 300, easing: MOTION_EASE },
        );
        return;
      }
      var lane = mk.closest && (mk.closest(".lane") || mk.closest(".proj-card") || mk.closest(".sea-tier"));
      var laneRect = lane && typeof lane.getBoundingClientRect === "function" ? lane.getBoundingClientRect() : seaRect;
      var sameLane = old.lane === laneKeyOf(mk);
      var dx = sameLane ? old.lx - (rect.left - laneRect.left) : old.sx - (rect.left - seaRect.left);
      var dy = sameLane ? old.ly - (rect.top - laneRect.top) : old.sy - (rect.top - seaRect.top);
      var dist = Math.hypot(dx, dy);
      if (dist > 1.5) {
        var dur = Math.round(Math.min(720, Math.max(360, 320 + dist * 0.45)));
        mk.setAttribute("data-gliding", "");
        var glide = mk.animate(
          [{ transform: "translate(" + dx + "px," + dy + "px)" }, { transform: "translate(0,0)" }],
          { duration: dur, easing: MOTION_EASE },
        );
        var clearGlide = function () {
          mk.removeAttribute("data-gliding");
        };
        if (glide && glide.finished && typeof glide.finished.then === "function") {
          glide.finished.then(clearGlide, clearGlide);
        } else if (glide && typeof glide.addEventListener === "function") {
          glide.addEventListener("finish", clearGlide);
          glide.addEventListener("cancel", clearGlide);
        } else {
          setTimeout(clearGlide, dur + 40);
        }
        // Gentle heel into the direction of horizontal travel + bow lift on the drawing alone (M2).
        var art = mk.querySelector(".art");
        if (art && typeof art.animate === "function" && Math.abs(dx) > 10) {
          var lean = dx < 0 ? 5.5 : -5.5;
          try {
            art.animate(
              [
                { transform: "translateY(0) rotate(0deg)" },
                { transform: "translateY(-3px) rotate(" + lean + "deg)", offset: 0.3 },
                { transform: "translateY(-1px) rotate(" + lean * 0.35 + "deg)", offset: 0.72 },
                { transform: "translateY(0) rotate(0deg)" },
              ],
              { duration: dur, easing: "ease-out", composite: "add" },
            );
          } catch (_) {}
        }
      }
      var curMarks = mk.getAttribute("data-marks") || "";
      if (old.marks !== curMarks) {
        var pulse = mk.querySelector(".bdg") || mk.querySelector(".art") || mk.querySelector(".sdot") || mk;
        if (pulse && typeof pulse.animate === "function") {
          pulse.animate(
            [{ transform: "scale(0.75)" }, { transform: "scale(1.14)", offset: 0.55 }, { transform: "scale(1)" }],
            { duration: 260, easing: MOTION_EASE },
          );
        }
      }
    });
  }

  function snapshotWaiting(root) {
    if (reducedMotion() || !root) return null;
    var list = root.querySelector(".sigs");
    if (!list || typeof list.getBoundingClientRect !== "function") return null;
    var listRect = list.getBoundingClientRect();
    var tops = {};
    list.querySelectorAll(".sig[data-key]").forEach(function (card) {
      if (typeof card.getBoundingClientRect !== "function") return;
      var r = card.getBoundingClientRect();
      if (r && r.height > 0) tops[card.dataset.key] = r.top - listRect.top;
    });
    return { kind: "waiting", tops: tops };
  }

  function animateWaiting(next, snap) {
    if (!snap || reducedMotion()) return;
    var list = next.querySelector(".sigs");
    if (!list || typeof list.getBoundingClientRect !== "function") return;
    var listRect = list.getBoundingClientRect();
    list.querySelectorAll(".sig[data-key]").forEach(function (card) {
      var prevTop = snap.tops[card.dataset.key];
      if (prevTop === undefined || typeof card.getBoundingClientRect !== "function" || typeof card.animate !== "function") return;
      var dy = prevTop - (card.getBoundingClientRect().top - listRect.top);
      if (Math.abs(dy) > 1.5) {
        card.animate(
          [{ transform: "translateY(" + dy + "px)" }, { transform: "translateY(0)" }],
          { duration: 260, easing: MOTION_EASE },
        );
      }
    });
  }

  function gaugeWidthOf(bar) {
    var style = bar.getAttribute("style") || "";
    var m = /--v\s*:\s*([^;]+)/.exec(style);
    return m ? m[1].trim() : null;
  }

  function gaugeKeyOf(bar, idx) {
    var g = bar.closest && bar.closest(".gauge");
    var span = g && g.querySelector("span");
    var word = span ? (span.textContent || "").trim().split(/\s+/)[0] : "";
    return word ? word + ":" + idx : String(idx);
  }

  /**
   * The counts a meter region shows, each by a key that survives the swap: a ledger box's by its place,
   * a Deck rail pill's by its kind, since a pill at zero is left out and the rest move along.
   */
  function meterCounts(root) {
    var out = [];
    root.querySelectorAll("dd").forEach(function (dd, i) {
      if (dd.closest && dd.closest(".fuel")) return;
      out.push({ key: "dd:" + i, el: dd });
    });
    root.querySelectorAll(".rail-pill > b").forEach(function (b) {
      out.push({ key: "rail:" + b.parentNode.className, el: b });
    });
    return out;
  }

  function snapshotMeters(root) {
    if (reducedMotion() || !root) return null;
    var counts = {};
    meterCounts(root).forEach(function (m) {
      counts[m.key] = (m.el.textContent || "").trim();
    });
    var gauges = {};
    root.querySelectorAll(".gauge i").forEach(function (bar, i) {
      var w = gaugeWidthOf(bar);
      if (w) gauges[gaugeKeyOf(bar, i)] = w;
    });
    return { kind: "meters", counts: counts, gauges: gauges };
  }

  function animateMeters(next, snap) {
    if (!snap || reducedMotion()) return;
    meterCounts(next).forEach(function (m) {
      var cur = (m.el.textContent || "").trim();
      var was = snap.counts[m.key];
      if (was !== undefined && was !== cur && typeof m.el.animate === "function") {
        m.el.animate(
          [
            { opacity: 0.45, transform: "translateY(-4px)" },
            { opacity: 1, transform: "translateY(0)" },
          ],
          { duration: 220, easing: MOTION_EASE },
        );
      }
    });
    next.querySelectorAll(".gauge i").forEach(function (bar, i) {
      var oldW = snap.gauges[gaugeKeyOf(bar, i)];
      var curW = gaugeWidthOf(bar);
      if (oldW && curW && oldW !== curW && typeof bar.animate === "function") {
        bar.animate(
          [{ backgroundSize: oldW + " 100%" }, { backgroundSize: curW + " 100%" }],
          { duration: 420, easing: MOTION_EASE },
        );
      }
    });
  }

  function snapshotMotion(name, el) {
    if (name === "deck.sea") return snapshotSea(el);
    if (name === "deck.waiting") return snapshotWaiting(el);
    if (name === "deck.glance" || name === "fleet.fuel" || name === "fleet.room") return snapshotMeters(el);
    return null;
  }

  function playMotion(next, snap) {
    if (!snap) return;
    if (snap.kind === "sea") animateSea(next, snap);
    else if (snap.kind === "waiting") animateWaiting(next, snap);
    else if (snap.kind === "meters") animateMeters(next, snap);
  }

  function apply(name, html) {
    var el = region(name);
    var next = parse(html);
    if (!el || !next) return;
    delete keptAt[name];
    var before = keys(el);
    var motion = snapshotMotion(name, el);
    var sel = el.contains(document.activeElement) ? focusSelector(document.activeElement) : null;
    // A fold he opened stays open.
    var open = Array.prototype.map.call(el.querySelectorAll("details[open][data-key]"), function (d) {
      return d.dataset.key;
    });
    next.querySelectorAll("details[data-key]").forEach(function (d) {
      if (open.indexOf(d.dataset.key) !== -1) d.open = true;
    });
    el.replaceWith(next);
    playMotion(next, motion);
    arrive(next, before);
    refusalsIn(name, next);
    if (sel) {
      var again = next.querySelector(sel);
      if (again) {
        if (again.tabIndex < 0 && !again.hasAttribute("tabindex")) again.setAttribute("tabindex", "-1");
        again.focus({ preventScroll: true });
      }
    }
    signals(next);
    trueAt = new Date();
    // Peek's pane script readies a reading put in (Type here, its footer).
    if (typeof CustomEvent === "function" && document.dispatchEvent) document.dispatchEvent(new CustomEvent("devhq:region", { detail: { name: name, el: next } }));
    // T2: a session's status changing reads its screen again.
    var peekHead = /^run\.(.+)\.head$/.exec(name);
    if (peekHead) readScreen("run." + peekHead[1] + ".screen");
  }

  /** While a pointer is in the list, new cards are added at its end and nothing else moves (W19). */
  function addOnly(el, html) {
    var next = parse(html);
    var list = el.querySelector(".sigs");
    var fresh = next && next.querySelector(".sigs");
    if (!list || !fresh) return;
    var have = keys(el);
    fresh.querySelectorAll(":scope > .sig").forEach(function (card) {
      if (have[card.dataset.key]) return;
      card.classList.add("arrive");
      list.append(card);
      if (card.classList.contains("blocked")) announceEl.textContent = card.getAttribute("aria-label");
    });
    signals(next);
  }

  function flush() {
    Object.keys(pending).forEach(function (name) {
      var el = region(name);
      if (!el) return void delete pending[name];
      if (held(el)) return void kept(name);
      if (name === "deck.waiting" && inListSince && Date.now() - inListSince < SWAP_HOLD_MS) {
        addOnly(el, pending[name]);
        later(SWAP_HOLD_MS - (Date.now() - inListSince) + 10);
        return;
      }
      var html = pending[name];
      delete pending[name];
      apply(name, html);
    });
  }

  // Each ask for a region is numbered; an answer older than one already in hand is dropped, so a slow
  // answer can't put back what a newer one replaced.
  var asked = {};
  var landed = {};
  var inFlight = {}; // region name -> asks not yet answered

  /** The page's own query, which says how it is drawn, and `extra` on top: the Deck's range, the Chart's filter, Peek's lines. */
  function query(extra) {
    var q = new URLSearchParams(location.search);
    Object.keys(extra || {}).forEach(function (k) {
      q.set(k, extra[k]);
    });
    var s = q.toString();
    return s ? "?" + s : "";
  }

  function refresh(names, extra) {
    return Promise.all(
      names.map(function (name) {
        var el = region(name);
        if (!el) return null;
        var n = (asked[name] = (asked[name] || 0) + 1);
        inFlight[name] = (inFlight[name] || 0) + 1;
        // ui-spec 1.4: a swap that takes over 400 ms dims the old content; no spinner.
        var slow = setTimeout(function () {
          var now = region(name);
          if (now) now.classList.add("loading");
        }, 400);
        return fetch("/region/" + encodeURIComponent(name) + query(extra), { headers: { accept: "text/html" }, cache: "no-store" })
          .then(function (res) {
            return res.ok ? res.text() : null;
          })
          .then(function (html) {
            if (html === null || n <= (landed[name] || 0)) return;
            landed[name] = n;
            pending[name] = html;
          })
          .catch(function () {})
          .finally(function () {
            inFlight[name]--;
            clearTimeout(slow);
            var now = region(name);
            if (now) now.classList.remove("loading");
          });
      }),
    ).then(flush);
  }

  // ── The stream (ui-spec 1.5) ─────────────────────────────────────────────
  var lastHeard = Date.now();
  // The stale banner (ui-spec 1.4) holds its words only while it shows: the time it names is known once the
  // stream has gone quiet, and hidden, "Not live" would be untrue to whatever reads the page's text.
  function heard() {
    lastHeard = Date.now();
    staleEl.hidden = true;
    staleEl.textContent = "";
  }
  function two(n) {
    return (n < 10 ? "0" : "") + n;
  }
  setInterval(function () {
    if (Date.now() - lastHeard < STALE_MS || !staleEl.hidden) return;
    var at = document.createElement("time");
    at.setAttribute("datetime", trueAt.toISOString());
    at.textContent = two(trueAt.getHours()) + ":" + two(trueAt.getMinutes());
    var said = document.createElement("p");
    said.append("Not live. Showing what was true at ", at, ".");
    var reload = document.createElement("a");
    reload.className = "btn ghost sm";
    reload.setAttribute("href", "");
    reload.textContent = "Reload";
    staleEl.textContent = "";
    staleEl.append(said, reload);
    staleEl.hidden = false;
  }, 5000);

  if (window.EventSource) {
    var q = new URLSearchParams({ gen: body.dataset.gen });
    liveRegions().forEach(function (name) {
      q.append("r", name);
    });
    var es = new EventSource("/api/events?" + q.toString());
    es.addEventListener("hello", heard);
    es.addEventListener("ping", heard);
    es.addEventListener("region", function (e) {
      heard();
      refresh(e.data === "*" ? liveRegions() : e.data.split(" ").filter(Boolean));
    });
  }

  // ── Reads on demand: "read again", and a screen hc hadn't read yet ───────
  // One read at a time: "read again" while one is in flight is ignored, never a second read beside it
  // (the server joins any it is sent anyway).
  document.addEventListener("click", function (e) {
    var a = e.target.closest && e.target.closest("a[data-refresh]");
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    var names = a.dataset.refresh.split(" ");
    if (names.some(function (name) { return inFlight[name] > 0; })) return;
    refresh(names);
  });
  // A screen still to come asks for the very read the page started, which the server has kept going.
  document.querySelectorAll("[data-pending][data-region]").forEach(function (el) {
    refresh([el.dataset.region], el.dataset.pending ? { read: el.dataset.pending } : null);
  });
  /** A reading of `name` again, unless one is in flight or he holds the terminal there. */
  function readScreen(name) {
    var el = region(name);
    if (!el || el.hasAttribute("data-held") || inFlight[name] > 0) return;
    refresh([name]);
  }
  // T2: while the agent sails and the page is in view, its screen is read every 5 s.
  setInterval(function () {
    if (document.visibilityState === "hidden") return;
    document.querySelectorAll("[data-sailing][data-region]").forEach(function (el) {
      readScreen(el.dataset.region);
    });
  }, 5000);
  // Peek's pane script asks for a fresh reading when he lets go (T5); Fleet's Launch (below) posts as a form here does.
  window.devhq = {
    refresh: function (names) {
      return refresh(names);
    },
    toast: function (text, undoAction) {
      toast(text, undoAction);
    },
    refusal: function (answer) {
      return refusal(answer);
    },
    /** Put in any swap held for a form that is no longer held. */
    settle: function () {
      later(0);
    },
    /** A refusal `why` of a press of `form`, said beneath its Tidy line, unless it is the guard's (Pair this device): whether it was. */
    refuseBeneath: function (form, why) {
      var line = form.closest(".tidy li");
      if (!line || why.unpaired) return false;
      refuseLine(line, why.message);
      return true;
    },
  };

  // ── Changes without a reload, and undo (W11, W12) ────────────────────────

  var refusal = window.devhqRefusal;

  /** A device the guard no longer knows: the card's moves become "Pair this device", as the page draws them for one. */
  function pairInstead(card) {
    card.querySelectorAll("form").forEach(function (form) {
      var a = document.createElement("a");
      a.className = "btn ghost";
      a.href = "/pair";
      a.textContent = "Pair this device";
      form.replaceWith(a);
    });
  }

  // A refusal of a Tidy line's press is said beneath its fact, as the page says it with scripts off, and the line
  // stays. The server keeps no record of it, so the page says it again in each update of the line's region, by the
  // line's key (its form's card field), until a press of that line goes through. An update that takes the line away
  // (it stands no more) says the refusal in the toast instead, once, as the Deck does with scripts off.
  var lineRefusals = {};
  function lineKey(line) {
    var card = line.querySelector('input[name="card"]');
    return card ? card.value : null;
  }
  function sayBeneath(line, message) {
    var old = line.querySelector(":scope > .field-error");
    if (old) old.remove();
    var p = document.createElement("p");
    p.className = "field-error";
    p.setAttribute("role", "alert");
    p.textContent = message;
    line.querySelector(":scope > p").after(p);
  }
  function refuseLine(line, message) {
    var key = lineKey(line);
    if (key) lineRefusals[key] = message;
    sayBeneath(line, message);
  }
  /** The refusals of the Tidy lines a region just put in holds; the Deck's waiting region, which holds Tidy, toasts one whose line is gone. */
  function refusalsIn(name, el) {
    Object.keys(lineRefusals).forEach(function (key) {
      var card = el.querySelector('.tidy input[name="card"][value="' + CSS.escape(key) + '"]');
      var line = card && card.closest("li");
      if (line) return void sayBeneath(line, lineRefusals[key]);
      if (name !== "deck.waiting") return;
      toast(lineRefusals[key], null);
      delete lineRefusals[key];
    });
  }

  function showError(card, message) {
    var old = card.querySelector(".err");
    if (old) old.remove();
    var p = document.createElement("p");
    p.className = "err";
    p.setAttribute("role", "alert");
    p.textContent = message;
    card.querySelector(".sig-b").append(p);
  }

  /** A5: after a card clears, focus moves to the next card, or to the list's heading. */
  function focusAfter(next) {
    var target = next || document.getElementById("h-wait");
    if (!target) return;
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: false });
  }

  /**
   * W11: the card is stamped at once and leaves within 900 ms whatever the
   * server's pace; if the server refuses, it comes back with the reason.
   */
  function clearCard(card, stamp, answered) {
    var hadFocus = card.contains(document.activeElement);
    var next = card.nextElementSibling;
    card.dataset.stamp = stamp;
    card.classList.add("stamped");
    var leaving = setTimeout(function () {
      card.classList.add("gone");
    }, 400);
    var hidden = false;
    var hiding = setTimeout(function () {
      hidden = true;
      card.hidden = true;
      if (hadFocus) focusAfter(next && next.classList.contains("sig") ? next : null);
    }, 760);
    answered.then(function (answer) {
      if (answer.ok) {
        var gone = function () {
          card.remove();
          refresh(["deck.waiting", "deck.glance", "deck.sea", "deck.logbook"]);
        };
        return hidden ? gone() : void setTimeout(gone, 800);
      }
      clearTimeout(leaving);
      clearTimeout(hiding);
      card.hidden = false;
      card.classList.remove("stamped", "gone");
      var why = refusal(answer);
      showError(card, why.message);
      if (why.unpaired) pairInstead(card);
      if (hidden && hadFocus) focusAfter(card);
    });
  }

  document.addEventListener("submit", function (e) {
    var form = e.target;
    // A first press of two was asked (devhqPress, above), and does nothing more.
    if (!(form instanceof HTMLFormElement) || e.defaultPrevented) return;
    var stamp = form.dataset.clear;
    var isUndo = form.hasAttribute("data-undo");
    if (stamp === undefined && !isUndo) return;
    var card = stamp !== undefined ? form.closest(".sig") : null;
    var line = stamp !== undefined ? form.closest(".tidy li") : null;
    // A move that leaves devhq (a chat, a pull request) posts in a new tab, as the browser does it, and
    // the server sends that tab on. Here the card is stamped and leaves; the refresh after shows what the
    // server made of it, so a refusal brings the card back.
    if (form.target === "_blank") {
      if (card) clearCard(card, stamp, new Promise(function (r) { setTimeout(function () { r({ ok: true }); }, 300); }));
      return;
    }
    e.preventDefault();
    var twoPress = form.dataset.confirm !== undefined;
    var sent = Date.now();
    var asked = fetch(form.action, { method: "POST", body: new FormData(form), headers: { accept: "application/json" } })
      .then(function (res) {
        return res.json();
      })
      .catch(function (err) {
        return { ok: false, error: { message: "devhq didn't answer: " + err.message + ". Try again." } };
      });
    // A second press whose token had lapsed, or had been used, is asked again: armed once more, nothing done.
    var press = window.devhqPress;
    var answered = asked.then(function (answer) {
      if (!twoPress) return answer;
      if (press.asksAgain(answer)) {
        press.arm(form, answer, sent);
        if (answer.why) toast(answer.why, null);
        return null;
      }
      if (answer.ok) press.drop(form);
      else press.disarm(form);
      return answer;
    });
    answered = answered.then(function (answer) {
      if (!answer) return null;
      if (answer.ok) toast(answer.toast, answer.undo);
      else if (line && !refusal(answer).unpaired) refuseLine(line, refusal(answer).message);
      else if (!card || refusal(answer).unpaired) toast(refusal(answer).message, null);
      return answer;
    });
    if (card && !twoPress) return clearCard(card, stamp, answered);
    // A Tidy line is stamped with what he did (ruling 8), then the refresh takes it away.
    answered.then(function (answer) {
      if (!answer || !answer.ok) return;
      if (line) {
        delete lineRefusals[lineKey(line)];
        line.dataset.stamp = stamp;
        line.classList.add("stamped");
      }
      refresh(["deck.waiting", "deck.glance", "deck.sea", "deck.logbook"]);
    });
  });
})();

// ── Fleet's Launch (S4 C): it starts what he chose, once ──
// What he chose (or the form showed him, which is what he would start) stays chosen when a live update
// swaps the form. One no longer offered (the ticket started elsewhere, the harness can't now) is never
// replaced by another: the select asks him to choose again, and Start posts nothing until he has. The
// form is held while its post is out (F8, and no second start), and then Fleet's own regions are read
// again; a refusal is said beneath the form, as it is with scripts off.
(function () {
  var devhq = window.devhq;
  if (!devhq) return;
  var WHAT = { ticket: "ticket", harness: "harness", on: "machine" };
  var chosen = {};
  var lost = {};
  // The last refusal, said beneath the form until he chooses again or posts: a live update brings a form without it.
  var refused = null;
  function launchForm(root) {
    return (root || document).querySelector(".launch-form");
  }
  function selects(form) {
    return Array.prototype.slice.call(form.querySelectorAll("select"));
  }
  function remember(form) {
    if (form) selects(form).forEach(function (s) {
      if (s.value !== "") chosen[s.name] = s.value;
    });
  }
  /** The select asks for a choice: a choice of none, which posts nothing, and a line saying what went. */
  function askAgain(s, was) {
    var none = document.createElement("option");
    none.setAttribute("value", "");
    none.textContent = "Choose a " + (WHAT[s.name] || s.name);
    s.prepend(none);
    s.value = "";
    var field = s.closest(".field") || s;
    var p = document.createElement("p");
    p.className = "dest";
    p.setAttribute("data-lost", s.name);
    p.textContent = was + " isn't offered any more. Choose again.";
    field.after(p);
  }
  remember(launchForm());
  document.addEventListener("change", function (e) {
    var s = e.target;
    if (!(s && s.matches && s.matches(".launch-form select"))) return;
    chosen[s.name] = s.value;
    delete lost[s.name];
    refused = null;
    var form = s.closest(".launch-form");
    var line = form && form.querySelector('[data-lost="' + s.name + '"]');
    if (line && s.value !== "") line.remove();
  });
  document.addEventListener("devhq:region", function (e) {
    if (!e.detail || e.detail.name !== "fleet.launch") return;
    var form = launchForm(e.detail.el);
    if (!form) return;
    Object.keys(chosen).forEach(function (name) {
      var s = form.querySelector('select[name="' + name + '"]');
      if (!s) return;
      var still = Array.prototype.some.call(s.options, function (o) {
        return o.value === chosen[name] && !o.disabled;
      });
      if (still) {
        s.value = chosen[name];
        return;
      }
      lost[name] = lost[name] || chosen[name];
      askAgain(s, lost[name]);
    });
    remember(form);
    if (refused) sayBeneath(form, refused);
  });
  /** Fleet's own regions on this page: what a start changes. */
  function regions() {
    return Array.prototype.map.call(document.querySelectorAll('[data-region^="fleet."]'), function (el) {
      return el.dataset.region;
    });
  }
  function sayBeneath(form, message) {
    var old = form.querySelector(".err");
    if (old) old.remove();
    var p = document.createElement("p");
    p.className = "err";
    p.setAttribute("role", "alert");
    p.textContent = message;
    (form.querySelector(".go") || form).after(p);
  }
  document.addEventListener("submit", function (e) {
    var form = e.target;
    if (!(form instanceof HTMLFormElement) || !form.matches(".launch-form")) return;
    e.preventDefault();
    // One start at a time: a press while one is out, or after one started (the swap brings a fresh form), does nothing.
    if (form.dataset.posting === "1" || form.dataset.started === "1") return;
    var unchosen = selects(form).filter(function (s) {
      return s.value === "";
    })[0];
    if (unchosen) return void unchosen.focus();
    var button = form.querySelector('button[type="submit"]');
    refused = null;
    form.dataset.posting = "1";
    if (button) button.setAttribute("aria-disabled", "true");
    fetch(form.getAttribute("action") || "", { method: "POST", body: new FormData(form), headers: { accept: "application/json" } })
      .then(function (res) {
        return res.json();
      })
      .catch(function (err) {
        return { ok: false, error: { message: "devhq didn't answer: " + err.message + ". Try again." } };
      })
      .then(function (answer) {
        form.removeAttribute("data-posting");
        if (button) button.removeAttribute("aria-disabled");
        if (answer.ok) {
          // The fresh form shows the queue as it is now: the ticket he started has left it.
          form.dataset.started = "1";
          delete chosen.ticket;
          delete lost.ticket;
          devhq.toast(answer.toast, answer.undo);
          return void devhq.refresh(regions());
        }
        var why = devhq.refusal(answer);
        refused = why.message;
        sayBeneath(form, why.message);
        if (why.unpaired && button) {
          var a = document.createElement("a");
          a.className = "btn ghost";
          a.href = "/pair";
          a.textContent = "Pair this device";
          button.replaceWith(a);
        }
        devhq.settle();
      });
  });
})();

// ── What he typed holds its region (F8): the Ticket page's, Peek's Track it ──
// A live update brings a region as the server drew it, and a form in it as it was saved. While a form in one of these
// regions holds what he typed or chose and hasn't posted (devhqDrawn), the region is held, as his terminal is, so
// nothing he typed is lost to a swap, though he has left the field. Put back as it was drawn, or its fold shut, which
// puts it back, it is let go, and any update kept from it goes in. A post lets it go too: most reload the page, and
// one posted in place (a Blocked card's answer) is read again. A refused Ticket post's page comes back with its region
// drawn held (web/ticket.ts heldIf), his text and the refusal in it: that hold stands until the page is left. The
// Chart's rows hold the same way, and for more besides (below).
(function () {
  var devhq = window.devhq;
  if (!devhq) return;
  var drawn = window.devhqDrawn;
  function holdsEdits(el) {
    var name = el && el.getAttribute("data-region");
    return !!name && (/^ticket\./.test(name) || /^run\..+\.now$/.test(name) || name === "deck.waiting");
  }
  function regionOf(el) {
    var region = el && el.closest ? el.closest("[data-region]") : null;
    return holdsEdits(region) ? region : null;
  }
  function formsIn(root) {
    return Array.prototype.slice.call(root.querySelectorAll("form"));
  }
  function takeDrawn(region) {
    formsIn(region).forEach(function (form) {
      drawn.take(form);
    });
  }
  function hold(region) {
    if (region.devhqRefused) return;
    if (formsIn(region).some(drawn.unsaved)) region.setAttribute("data-held", "");
    else if (region.hasAttribute("data-held")) {
      region.removeAttribute("data-held");
      devhq.settle();
    }
  }
  document.querySelectorAll("[data-region]").forEach(function (region) {
    if (!holdsEdits(region)) return;
    if (region.hasAttribute("data-held")) region.devhqRefused = true;
    takeDrawn(region);
  });
  function edited(e) {
    var region = e.target && e.target.closest && e.target.closest("form") ? regionOf(e.target) : null;
    if (region) hold(region);
  }
  document.addEventListener("input", edited);
  document.addEventListener("change", edited);
  document.addEventListener("submit", function (e) {
    var region = regionOf(e.target);
    if (!region) return;
    drawn.take(e.target);
    hold(region);
  });
  document.addEventListener("toggle", function (e) {
    var fold = e.target;
    if (!fold || !fold.matches || !fold.matches("details") || fold.hasAttribute("open")) return;
    var region = regionOf(fold);
    if (!region) return;
    formsIn(fold).forEach(drawn.putBack);
    hold(region);
  }, true);
  document.addEventListener("devhq:region", function (e) {
    var el = e.detail && e.detail.el;
    if (holdsEdits(el)) takeDrawn(el);
  });
})();

// ── The file editors (S16, F12): unsaved text is marked, and leaving with it asks first ──
// An editor's page has no live region, so nothing swaps his text away; what could lose it is leaving the page. Once
// the box holds something other than what it opened with, it is marked as the Chart's forms mark his text (F12,
// devhqNotSaved), and leaving asks, through the browser's own prompt; its own Save, which posts what he typed, doesn't.
// A refused save comes back marked (web/project-files.ts): the text in its box is his, and isn't saved.
(function () {
  var form = document.querySelector("form[data-file-editor]");
  var box = form && form.querySelector("textarea");
  if (!box) return;
  var opened = box.value;
  var refused = box.classList.contains("unsaved");
  var saving = false;
  var unsaved = function () {
    return refused || box.value !== opened;
  };
  box.addEventListener("input", function () {
    window.devhqNotSaved(form, [{ field: box, his: unsaved() }], form.querySelector('button[type="submit"]'));
  });
  // On the desk the box is as tall as the window leaves (2.8): the page ends at the window's foot, never under 240 px.
  // Without the script, devhq.css's estimate stands.
  var desk = window.matchMedia("(min-width: 900px)");
  var sheet = document.querySelector(".page") || document.documentElement;
  function fit() {
    if (!desk.matches) return void (box.style.height = "");
    var end = sheet.getBoundingClientRect().bottom + window.scrollY;
    box.style.height = Math.max(240, box.offsetHeight + window.innerHeight - end) + "px";
  }
  fit();
  window.addEventListener("resize", fit);
  form.addEventListener("submit", function () {
    saving = true;
  });
  window.addEventListener("beforeunload", function (e) {
    if (saving || !unsaved()) return;
    e.preventDefault();
    e.returnValue = "";
  });
})();

// ── The full Chart (S4 F): edits in place, drag and drop, and their undo ──
// Every Chart form (data-chart) posts here and stays on the page: a change toasts with its Undo (C3) and the Chart is
// read again; a refusal is said beside its field (A7), with what the field holds now as its `was`, so his next press is
// made on that, as with scripts off. A status select (data-auto) posts as it changes; the view form's grouping and sort
// (data-go) go as they change. A drag is the same move as its row's own form, with what the row showed: across status
// groups or a board's columns ticket.status, within a group sorted by his order ticket.rank. Once a change lands, the row's forms and what it carries for a drag say what it set, so the next change is
// made on it though no live update has come yet.
// The region is held (F8, M4) while a drag or a post is out, for 5 s after a pointer comes over the rows, and while any
// form in it holds what he typed or chose and hasn't posted: until he posts it, puts it back as it was drawn, or shuts
// its fold, which puts it back. Nothing he typed is lost to a live update, and nothing moves under the pointer.
// The hold shows itself (F12): a field holding what he typed or chose wears his colour, with "not saved" beside its
// form's button; and once the hold has kept an update back for 10 s while he edits, one line pinned over the rows' top
// edge says so, with Go to it, said once in the polite region. It goes with the rows when the kept update goes in.
(function () {
  var devhq = window.devhq;
  if (!devhq || !document.querySelector(".chart-rows")) return;
  if (document.documentElement) document.documentElement.classList.add("js-on");
  var HOVER_MS = 5000;
  var refused = {}; // form key -> { field, message }: said beside its field until he posts it again, puts it back or shuts its fold
  var lost = {}; // slug -> why its drag was refused, said beneath its row until it moves again
  var drawn = window.devhqDrawn; // what each form held as the page drew it, or as it last saved
  var holds = { drag: false, post: 0, hover: null, own: 0 }; // hover: when a pointer came over the rows, or null
  var OWN_MS = 3000;
  var LINE_MS = 10000; // how long a hold keeps an update back before its line shows (F12)
  var keptSince = null; // when the rows' hold first kept an update back; null once one goes in
  var lineTimer = null;
  var lineFor = null; // the field the line was drawn for: Go to it leads there, though its press took the focus
  var lineSaid = false; // the line is said once in the polite region, for each update kept back
  var hoverTimer = null;
  var errors = 0;

  function region() {
    return document.querySelector(".chart-rows[data-region]");
  }
  /** The forms that can hold what he typed or chose: the Chart's own, and the view form (+ Filter). */
  function formsIn(root) {
    return Array.prototype.slice.call(root.querySelectorAll("form[data-chart], form.vf"));
  }
  var editables = drawn.editables;
  var unsaved = drawn.unsaved;
  var putBack = drawn.putBack;
  var changed = drawn.changed;
  function takeDrawn(root) {
    formsIn(root).forEach(function (form) {
      drawn.take(form);
    });
  }

  /** Held while any reason stands (devhq.js's held() reads data-held); let go, any swap held for it goes in. */
  function hold() {
    var el = region();
    if (!el) return;
    markUnsaved(el);
    var on = holds.drag || holds.post > 0 || (holds.hover !== null && Date.now() - holds.hover < HOVER_MS) || formsIn(el).some(unsaved);
    if (on) el.setAttribute("data-held", "");
    else if (el.hasAttribute("data-held")) {
      el.removeAttribute("data-held");
      devhq.settle();
    }
    holdLine();
  }

  // ── F12: the hold shows itself ──
  /** The button "not saved" sits beside: the form's own, as the script shows it (not Set or the hidden Apply), else none. */
  function saveButton(form) {
    var all = Array.prototype.slice.call(form.querySelectorAll('button[type="submit"]')).filter(function (b) {
      return !b.matches(".apply") && (!b.matches(".set") || form.classList.contains("refused"));
    });
    return all[all.length - 1] || null;
  }
  /** Each field holding what he typed or chose and hasn't saved is marked so, its form saying "not saved" (devhqNotSaved). */
  function markUnsaved(root) {
    formsIn(root).forEach(function (form) {
      var out = form.dataset.posting === "1";
      window.devhqNotSaved(
        form,
        editables(form).map(function (c, i) {
          return { field: c, his: !out && changed(form, c, i) };
        }),
        saveButton(form),
      );
    });
  }
  /**
   * The field the hold is his for: the first holding what he typed or chose, else the field he is in, or the one the
   * line was drawn for while he is on its Go to it; none for a hold that isn't his editing.
   */
  function heldField() {
    var el = region();
    if (!el) return null;
    var forms = formsIn(el);
    for (var f = 0; f < forms.length; f++) {
      var fields = editables(forms[f]);
      for (var i = 0; i < fields.length; i++) if (changed(forms[f], fields[i], i)) return fields[i];
    }
    var a = document.activeElement;
    if (!a || !el.contains(a) || !a.matches) return null;
    if (a.matches("[data-go-held]")) return lineFor && el.contains(lineFor) ? lineFor : null;
    return a.matches("input, select, textarea") ? a : null;
  }
  function two(n) {
    return (n < 10 ? "0" : "") + n;
  }
  /**
   * The line, as it stands now (F12): over the rows' top edge, and said once, whenever an update has been kept back
   * 10 s while he edits, however the hold began (a popover's, then his field's); gone at once when he leaves his edit,
   * though a pointer over the rows may hold them a moment longer. Asked whenever the hold, the focus or a fold changes.
   */
  function holdLine() {
    var el = region();
    if (!el) return;
    var field = keptSince !== null && Date.now() - keptSince >= LINE_MS ? heldField() : null;
    var pin = el.querySelector(".holdline-at");
    if (!field) {
      if (pin) pin.remove();
      lineFor = null;
      return;
    }
    lineFor = field;
    if (pin) return;
    var at = new Date(keptSince);
    var hhmm = two(at.getHours()) + ":" + two(at.getMinutes());
    pin = document.createElement("div");
    pin.className = "holdline-at";
    var line = document.createElement("p");
    line.className = "holdline";
    line.setAttribute("role", "note");
    var said = document.createElement("span");
    said.textContent = "Not live while you edit. Showing what was true at ";
    var time = document.createElement("time");
    time.setAttribute("datetime", at.toISOString());
    time.textContent = hhmm;
    said.append(time, ".");
    var go = document.createElement("button");
    go.type = "button";
    go.className = "btn sm ghost";
    go.setAttribute("data-go-held", "");
    go.textContent = "Go to it";
    line.append(said, go);
    pin.append(line);
    el.insertBefore(pin, el.firstElementChild);
    if (!lineSaid) {
      lineSaid = true;
      var polite = document.getElementById("announce");
      if (polite) polite.textContent = "Not live while you edit. Showing what was true at " + hhmm + ".";
    }
  }
  document.addEventListener("devhq:kept", function (e) {
    var el = region();
    if (!el || !e.detail || e.detail.name !== el.dataset.region) return;
    keptSince = e.detail.at;
    clearTimeout(lineTimer);
    lineTimer = setTimeout(holdLine, Math.max(0, LINE_MS - (Date.now() - keptSince)) + 10);
  });
  // The focus moving (the palette closed onto his field, his field left) or a fold shut changes what the line says.
  document.addEventListener("focusin", holdLine);
  document.addEventListener("focusout", function () {
    setTimeout(holdLine, 0);
  });
  // Go to it: the fold around his field opened, and the focus in it.
  document.addEventListener("click", function (e) {
    var go = e.target && e.target.closest ? e.target.closest("[data-go-held]") : null;
    if (!go) return;
    var field = heldField();
    if (!field) return;
    for (var d = field.closest("details"); d; d = d.parentNode && d.parentNode.closest ? d.parentNode.closest("details") : null) d.open = true;
    field.focus();
    if (field.scrollIntoView) field.scrollIntoView({ block: "center" });
  });
  document.addEventListener("pointerover", function (e) {
    var inRows = e.target && e.target.closest && e.target.closest(".chart-rows .tbl, .chart-rows .board");
    // A change he just made moves rows he expects to move: the pointer holds nothing for a moment after it.
    if (!inRows || holds.hover !== null || Date.now() < holds.own) return;
    holds.hover = Date.now();
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(hold, HOVER_MS + 10);
    hold();
  });
  document.addEventListener("pointerout", function (e) {
    var to = e.relatedTarget;
    if (to && to.closest && to.closest(".chart-rows .tbl, .chart-rows .board")) return;
    holds.hover = null;
    hold();
  });

  /** A form's fields as a form posts them: hidden and typed ones, selects, the boxes ticked. */
  function fieldsOf(form) {
    var q = new URLSearchParams();
    form.querySelectorAll("input[name], select[name], textarea[name]").forEach(function (c) {
      if (c.type === "checkbox" && !c.checked) return;
      q.append(c.name, c.value);
    });
    return q;
  }
  function hiddenValue(form, name) {
    var c = form.querySelector('input[type="hidden"][name="' + name + '"]');
    return c ? c.value : "";
  }
  function setHidden(form, name, value) {
    var c = form.querySelector('input[type="hidden"][name="' + name + '"]');
    if (c) c.setAttribute("value", value);
  }
  /** One form among the page's: its action, and which of its kind (up or down, an add row's group, a view saved over). */
  function keyOf(form) {
    return [form.getAttribute("action"), form.dataset.move || "", hiddenValue(form, "form"), hiddenValue(form, "view")].join("|");
  }
  function formOf(root, key) {
    var all = root.querySelectorAll("form[data-chart]");
    for (var i = 0; i < all.length; i++) if (keyOf(all[i]) === key) return all[i];
    return null;
  }

  function clearError(form) {
    form.classList.remove("refused");
    form.querySelectorAll(".err").forEach(function (p) {
      p.remove();
    });
    form.querySelectorAll("[aria-describedby]").forEach(function (c) {
      if (/^e-/.test(c.getAttribute("aria-describedby"))) c.removeAttribute("aria-describedby");
    });
  }
  function dropRefusal(form) {
    delete refused[keyOf(form)];
    clearError(form);
  }
  /** Why, beside the field it is about, else at the form's end; its fold opened. A refused status shows Set again (CSS). */
  function showError(form, field, message) {
    clearError(form);
    form.classList.add("refused");
    var control = field ? form.querySelector('[name="' + field + '"]:not([type="hidden"])') : null;
    var p = document.createElement("p");
    p.className = "err";
    p.setAttribute("role", "alert");
    p.id = "e-chart-" + ++errors;
    p.textContent = message;
    if (control) {
      var beside = control.parentNode && control.parentNode.classList && control.parentNode.classList.contains("ed-row") ? control.parentNode : control;
      var after = beside.nextElementSibling && beside.nextElementSibling.matches && beside.nextElementSibling.matches("button.set") ? beside.nextElementSibling : beside;
      after.after(p);
      control.setAttribute("aria-describedby", p.id);
    } else form.append(p);
    var fold = form.closest("details");
    if (fold && !fold.hasAttribute("open")) fold.setAttribute("open", "");
  }

  function refreshChart() {
    var el = region();
    if (el) devhq.refresh([el.dataset.region]);
  }

  /** His own change: what it moves isn't held for the pointer. */
  function own() {
    holds.own = Date.now() + OWN_MS;
    holds.hover = null;
    hold();
  }
  // A toast's Undo (devhq.js posts it): what it puts back comes with the next live update, not held for the pointer.
  document.addEventListener("submit", function (e) {
    if (e.target && e.target.hasAttribute && e.target.hasAttribute("data-undo")) own();
  });

  /** A move or an edit, posted as its form would be; the answer, once he has its toast or its refusal. */
  function send(action, body) {
    holds.post++;
    hold();
    return fetch(action, { method: "POST", body: body, headers: { accept: "application/json" } })
      .then(function (res) {
        return res.json();
      })
      .catch(function (err) {
        return { ok: false, error: { message: "devhq didn't answer: " + err.message + ". Try again." } };
      })
      .then(function (answer) {
        holds.post--;
        own();
        if (answer.ok) devhq.toast(answer.toast, answer.undo);
        return answer;
      });
  }

  // What a row's forms change, by the end of their action, and the field each posts it in.
  var ASPECT_FIELD = { status: "status", title: "value" };
  function aspectOf(form) {
    var m = /\/(status|title|rank)$/.exec(form.getAttribute("action") || "");
    return m ? m[1] : null;
  }
  /** The place a ticket.rank answer says it gave, as a form writes it. */
  function rankOf(answer) {
    var r = answer.result && answer.result.rank;
    return r === undefined ? null : r === null ? "none" : String(r);
  }
  /**
   * A change landed: the row says what it set, in what it carries for a drag and in its forms' `was` (and their
   * field, unless he has changed it since), so his next change is made on it, live update or not.
   */
  function took(item, aspect, value) {
    if (!item || value === null) return;
    if (item.hasAttribute("data-" + aspect)) item.setAttribute("data-" + aspect, value);
    item.querySelectorAll("form[data-chart]").forEach(function (form) {
      if (aspectOf(form) !== aspect) return;
      setHidden(form, "was", value);
      var c = editables(form)[0];
      if (!c) return;
      var mine = unsaved(form);
      drawn.take(form, [value]);
      if (!mine) c.value = value;
    });
  }

  function submitChart(form) {
    // A change made while the last is out goes once that lands, on what it set (the S4-F review's 3).
    if (form.dataset.posting === "1") return void (form.dataset.again = "1");
    var key = keyOf(form);
    dropRefusal(form);
    form.dataset.posting = "1";
    var item = form.closest("[data-slug]");
    if (item) delete lost[item.dataset.slug];
    var body = fieldsOf(form);
    var sent = drawn.valuesOf(form);
    send(form.getAttribute("action"), body).then(function (answer) {
      form.removeAttribute("data-posting");
      var again = form.dataset.again === "1";
      form.removeAttribute("data-again");
      if (answer.ok) {
        drawn.take(form, sent);
        var aspect = aspectOf(form);
        if (aspect) took(item, aspect, aspect === "rank" ? rankOf(answer) : body.get(ASPECT_FIELD[aspect]));
        // A ticket made or a view saved: its field empties, so a second Enter doesn't make it again.
        if (/^\/chart\/(tickets|views)$/.test(form.getAttribute("action"))) {
          form.querySelectorAll('input[name="title"]:not([type="hidden"]), input[name="name"]:not([type="hidden"])').forEach(function (c) {
            c.value = "";
          });
          drawn.take(form);
        }
        if (again && unsaved(form)) return void submitChart(form);
        hold();
        return void refreshChart();
      }
      var why = devhq.refusal(answer);
      var field = answer.error && answer.error.field ? answer.error.field : null;
      refused[key] = { field: field, message: why.message };
      showError(form, field, why.message);
      var closedFold = form.closest && form.closest("details.ed");
      if (closedFold && !closedFold.hasAttribute("open")) closedFold.open = true;
      // What the field holds now, though its ticket left this view: the next press is made on it.
      if (answer.error && typeof answer.error.was === "string") setHidden(form, "was", answer.error.was);
      if (why.unpaired) devhq.toast(why.message, null);
      // Nothing of his to keep (a move up or down, a view removed): it comes back as the page is now, the reason with it.
      if (!unsaved(form)) refreshChart();
      hold();
    });
  }

  document.addEventListener("submit", function (e) {
    var form = e.target;
    if (!(form instanceof HTMLFormElement) || !form.hasAttribute("data-chart") || e.defaultPrevented) return;
    e.preventDefault();
    submitChart(form);
  });
  // A status select posts as it changes: at once when chosen with the pointer; chosen with the keyboard, whose arrows
  // change it one status at a time, once he has stopped for a second or left it, so it posts the one he stopped on.
  var KEYED_MS = 1000;
  var keyed = null; // { form, at, timer }
  document.addEventListener("keydown", function (e) {
    var c = e.target;
    if (c && c.matches && c.matches("form[data-auto] select")) keyed = { form: c.closest("form"), at: Date.now(), timer: keyed && keyed.form === c.closest("form") ? keyed.timer : null };
  }, true);
  function postKeyed() {
    if (!keyed) return;
    clearTimeout(keyed.timer);
    var form = keyed.form;
    keyed = null;
    var select = form.querySelector('select[name="status"]');
    // Back on the status it has: nothing to post, unless a refusal stands, which the post answers (the S4-F review's 4).
    if (select && (select.value !== hiddenValue(form, "was") || refused[keyOf(form)])) submitChart(form);
  }
  document.addEventListener("focusout", function (e) {
    if (keyed && e.target && keyed.form.contains(e.target)) postKeyed();
  }, true);
  document.addEventListener("change", function (e) {
    var c = e.target;
    if (!c || !c.matches) return;
    if (c.matches("form[data-auto] select")) {
      var form = c.closest("form");
      if (keyed && keyed.form === form && Date.now() - keyed.at < KEYED_MS) {
        clearTimeout(keyed.timer);
        keyed.timer = setTimeout(postKeyed, KEYED_MS);
        return;
      }
      return void submitChart(form);
    }
    if (c.matches(".chart-rows select[data-go]")) {
      var form = c.closest("form");
      if (form && typeof form.submit === "function") form.submit();
    }
  });
  // What he types or chooses holds the region (the S4-F review's 2); put back as it was drawn, it holds nothing, and a
  // refusal of what he no longer asks goes with it.
  function edited(e) {
    var form = e.target && e.target.closest ? e.target.closest(".chart-rows form[data-chart], .chart-rows form.vf") : null;
    if (!form) return;
    if (refused[keyOf(form)] && !form.hasAttribute("data-auto") && !unsaved(form)) dropRefusal(form);
    hold();
  }
  document.addEventListener("input", edited);
  document.addEventListener("change", edited);
  // Floating + Filter popover: clamp inside the sheet/viewport, cap height to visible room,
  // dismiss on outside click or Escape (returning focus to + Filter), and keep scroll across live updates.
  var filtTop = 0;
  function popoverOpen() {
    try {
      return document.querySelector(":popover-open") !== null;
    } catch (_) {
      return false;
    }
  }
  function positionFilterPopover(fold) {
    if (!fold) return;
    var panel = fold.querySelector(".filt-b");
    if (!panel || !panel.style) return;
    if (!fold.hasAttribute("open")) {
      panel.style.left = "";
      panel.style.maxHeight = "";
      return;
    }
    panel.style.left = "0px";
    panel.style.maxHeight = "";
    if (typeof panel.getBoundingClientRect !== "function") return;
    var boundEl = fold.closest(".app") || document.documentElement;
    var bound = boundEl && typeof boundEl.getBoundingClientRect === "function" ? boundEl.getBoundingClientRect() : null;
    var rect = panel.getBoundingClientRect();
    if (bound && bound.width > 0 && rect.width > 0) {
      var pad = 12;
      var vw = window.innerWidth || bound.right;
      var minLeft = Math.max(8, bound.left + pad);
      var maxRight = Math.min(vw - 8, bound.right - pad);
      var shift = 0;
      if (rect.right > maxRight) shift = maxRight - rect.right;
      if (rect.left + shift < minLeft) shift = minLeft - rect.left;
      if (shift !== 0) panel.style.left = Math.round(shift) + "px";
    }
    var vh = window.innerHeight || 0;
    var anchorRect = typeof fold.getBoundingClientRect === "function" ? fold.getBoundingClientRect() : null;
    var topY = anchorRect && anchorRect.height > 0 ? anchorRect.bottom + 6 : rect.top;
    if (vh > 0 && topY > 0) {
      var tabs = document.querySelector(".tabs");
      var tabsRect = tabs && typeof tabs.getBoundingClientRect === "function" ? tabs.getBoundingClientRect() : null;
      var bottomEdge = tabsRect && tabsRect.height > 0 && tabsRect.top > topY + 260 ? Math.min(vh, tabsRect.top) : vh;
      var avail = Math.floor(bottomEdge - topY - 14);
      if (avail > 0) panel.style.maxHeight = Math.max(220, Math.min(620, avail)) + "px";
    }
  }
  function cleanupClosedFold(fold) {
    if (fold.classList.contains("filt")) {
      fold.removeAttribute("data-settled");
      positionFilterPopover(fold);
    }
    var within = formsIn(fold);
    var around = fold.closest("form[data-chart], form.vf");
    if (around) within.push(around);
    within.forEach(function (form) {
      putBack(form);
      dropRefusal(form);
    });
    hold();
  }
  function closeFilterPopover(fold, restoreFocus) {
    if (!fold || !fold.hasAttribute("open")) return;
    fold.open = false;
    cleanupClosedFold(fold);
    if (restoreFocus) {
      var sum = fold.querySelector(":scope > summary");
      if (sum && typeof sum.focus === "function") sum.focus();
    }
  }
  document.addEventListener("click", function (e) {
    var fold = document.querySelector(".chart-rows details.filt[open]");
    if (!fold) return;
    var t = e.target;
    if (t && (fold.contains(t) || (t.closest && t.closest("[data-go-held], .holdline")))) return;
    closeFilterPopover(fold, false);
  });
  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape" || e.defaultPrevented || popoverOpen()) return;
    var fold = document.querySelector(".chart-rows details.filt[open]");
    if (!fold) return;
    e.preventDefault();
    closeFilterPopover(fold, true);
  });
  if (typeof window.addEventListener === "function") {
    window.addEventListener("resize", function () {
      var fold = document.querySelector(".chart-rows details.filt[open]");
      if (fold) positionFilterPopover(fold);
    });
  }

  // A fold he shuts puts back what it held, and its refusal goes: no live update opens it again (the S4-F review's 12).
  // Opening + Filter positions its floating popover; opening a column header + quick-add form focuses its title input right away.
  document.addEventListener("toggle", function (e) {
    var fold = e.target;
    if (!fold || !fold.matches || !fold.matches(".chart-rows details")) return;
    if (fold.hasAttribute("open")) {
      if (fold.classList.contains("filt")) {
        positionFilterPopover(fold);
      } else if (fold.classList.contains("col-add")) {
        var titleInput = fold.querySelector('input[name="title"]');
        var cards = fold.classList.contains("col-add-foot") ? fold.closest("ul.cards") : null;
        var revealFoot = function () {
          if (!fold.hasAttribute("open")) return;
          if (cards && cards.scrollHeight > cards.clientHeight) cards.scrollTop = cards.scrollHeight;
          else if (fold.classList.contains("col-add-foot") && typeof fold.scrollIntoView === "function") fold.scrollIntoView({ block: "nearest" });
        };
        var tries = 0;
        var focusTitle = function () {
          if (!fold.hasAttribute("open")) return;
          if (titleInput && typeof titleInput.focus === "function") titleInput.focus();
          revealFoot();
          // While details::details-content transitions content-visibility (allow-discrete), focus waits until it flips visible.
          if (titleInput && document.activeElement !== titleInput && ++tries < 15 && typeof requestAnimationFrame === "function") {
            requestAnimationFrame(focusTitle);
          }
        };
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(focusTitle);
        else focusTitle();
        if (fold.classList.contains("col-add-foot")) {
          // Match the 200 ms ::details-content block-size transition so the full open card (including Add and shadow) stays in view.
          setTimeout(revealFoot, 220);
        }
      }
      return;
    }
    cleanupClosedFold(fold);
  }, true);

  // Inline click-to-edit on Board card titles: clicking the title edits it inline and submits
  // through the card's existing title form (preserving `was` stale checks, toast, and Undo); Escape cancels;
  // Cmd/Ctrl-click or clicking the slug/card opens the full ticket page.
  function startInlineTitleEdit(card, link, titleForm, field) {
    if (card.querySelector(".kc-inline-title")) return;
    var original = (link.textContent || "").trim();
    var ta = document.createElement("textarea");
    ta.className = "kc-inline-title";
    ta.rows = 1;
    ta.value = original;
    ta.setAttribute("aria-label", "Edit title of " + (card.dataset.slug || "ticket"));
    function fit() {
      if (!ta.style) return;
      ta.style.height = "auto";
      if (ta.scrollHeight > 0) ta.style.height = ta.scrollHeight + "px";
    }
    link.hidden = true;
    link.after(ta);
    card.setAttribute("draggable", "false");
    fit();
    if (typeof ta.focus === "function") ta.focus();
    if (typeof ta.setSelectionRange === "function") ta.setSelectionRange(original.length, original.length);
    hold();
    var done = false;
    function finish(next) {
      if (done) return;
      done = true;
      ta.remove();
      link.hidden = false;
      if (card.hasAttribute("data-drag")) card.setAttribute("draggable", "true");
      if (next !== null) {
        link.textContent = next;
        field.value = next;
        submitChart(titleForm);
      } else {
        hold();
      }
    }
    ta.addEventListener("input", fit);
    ta.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        var next = (ta.value || "").trim();
        finish(next && next !== original ? next : null);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        finish(null);
      }
    });
    ta.addEventListener("blur", function () {
      var next = (ta.value || "").trim();
      finish(next && next !== original ? next : null);
    });
  }
  document.addEventListener("click", function (e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var link = e.target && e.target.closest ? e.target.closest(".chart-rows .kc[data-drag] > a.open") : null;
    if (!link) return;
    var card = link.closest(".kc");
    var field = card && card.querySelector('form.ed-f input[name="value"]');
    var titleForm = field && field.closest("form");
    if (!titleForm || !field) return;
    e.preventDefault();
    startInlineTitleEdit(card, link, titleForm, field);
  });

  // ── Drag and drop ──
  var drag = null; // { item, slug, group, home: { list, next } }

  function rowsIn(group) {
    return Array.prototype.slice.call(group.querySelectorAll("[data-slug]"));
  }
  /** What a drop into `group` would do from the dragged row's own: a move across, a place within, or nothing. */
  function moveInto(group) {
    var el = region();
    if (!drag || !el || !group || !el.contains(group)) return null;
    if (group !== drag.group) {
      // Archived takes a reason, on the ticket's page: no drop puts one away (the S4-F review's 13). A ticket's project is
      // fixed, so a drop across project groups does nothing.
      if (el.dataset.groupBy === "status" && group.dataset.status && group.dataset.status !== "archived") return { kind: "status", to: group.dataset.status };
      return null;
    }
    return el.dataset.sort === "rank" ? { kind: "rank" } : null;
  }
  function unmark() {
    document.querySelectorAll(".drop-before, .drop-after, .drop-into").forEach(function (x) {
      x.classList.remove("drop-before", "drop-after", "drop-into");
    });
  }
  /**
   * Where in its group a drop at `e` puts the row: before the row it is over (its upper half) or after it; over the
   * group's head, before its first row; anywhere else, after its last. Over itself, nowhere: it stays where it is.
   */
  function placeAt(e, group) {
    var over = e.target && e.target.closest ? e.target.closest("[data-slug]") : null;
    if (over === drag.item) return null;
    if (!over || !group.contains(over)) {
      var others = rowsIn(group).filter(function (r) {
        return r !== drag.item;
      });
      var first = others[0];
      var top = first && first.getBoundingClientRect ? first.getBoundingClientRect().top : null;
      if (first && top !== null && e.clientY < top) return { before: first, after: null };
      return { before: null, after: others[others.length - 1] || null };
    }
    var box = over.getBoundingClientRect ? over.getBoundingClientRect() : null;
    var upper = !box || e.clientY < box.top + box.height / 2;
    return upper ? { before: over, after: null } : { before: null, after: over };
  }

  function draggables(root) {
    // Only a row he can change (data-drag; unpaired, none), whatever columns the view shows (the S4-F review's 11).
    (root || document).querySelectorAll(".chart-rows .trow[data-drag], .chart-rows .kc[data-drag]").forEach(function (item) {
      item.setAttribute("draggable", "true");
      item.querySelectorAll("a").forEach(function (a) {
        a.setAttribute("draggable", "false");
      });
    });
  }
  draggables();
  takeDrawn(region());
  // A row that can be dragged takes the mouse from its fields: while one is pressed or has focus, the row can't be.
  document.addEventListener("pointerdown", function (e) {
    var field = e.target && e.target.closest ? e.target.closest("input, select, textarea, summary, button") : null;
    var item = field && field.closest('.chart-rows [data-slug][draggable="true"]');
    if (item) item.setAttribute("draggable", "false");
  }, true);
  ["pointerup", "focusout"].forEach(function (type) {
    document.addEventListener(type, function () {
      setTimeout(function () {
        var a = document.activeElement;
        document.querySelectorAll('.chart-rows [data-slug][draggable="false"]').forEach(function (item) {
          if (!(a && item.contains(a) && a.matches && a.matches("input, select, textarea"))) item.setAttribute("draggable", "true");
        });
      }, 0);
    }, true);
  });

  document.addEventListener("dragstart", function (e) {
    var item = e.target && e.target.closest ? e.target.closest('.chart-rows [data-slug][draggable="true"]') : null;
    if (!item) return;
    // A drag that starts in a field or a fold is the browser's own (selecting text), not a move.
    if (e.target.closest("input, select, textarea, details[open] form")) return;
    // One change at a time: while one is out, the rows don't yet say where it put them (the S4-F review's 7).
    if (holds.post > 0) return void e.preventDefault();
    var group = item.closest("[data-group]");
    drag = { item: item, slug: item.dataset.slug, group: group, home: { list: item.parentNode, next: item.nextElementSibling } };
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", item.dataset.slug);
    }
    item.classList.add("dragging");
    holds.drag = true;
    hold();
  });
  document.addEventListener("dragover", function (e) {
    if (!drag) return;
    var group = e.target && e.target.closest ? e.target.closest(".chart-rows [data-group]") : null;
    var move = moveInto(group);
    unmark();
    if (!move) return;
    var at = move.kind === "rank" ? placeAt(e, group) : null;
    if (move.kind === "rank" && !at) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    if (!at) return void group.classList.add("drop-into");
    if (at.before) at.before.classList.add("drop-before");
    else if (at.after) at.after.classList.add("drop-after");
  });
  function endDrag() {
    if (!drag) return;
    drag.item.classList.remove("dragging");
    drag = null;
    unmark();
    holds.drag = false;
    hold();
  }
  document.addEventListener("dragend", endDrag);

  /** A row put back where it was, with why beneath its title (1.4: the thing returns to its place with one line beneath). */
  function returnHome(item, home, why) {
    if (home.next && home.next.parentNode === home.list) home.list.insertBefore(item, home.next);
    else if (home.list) home.list.insertBefore(item, home.list.querySelector(":scope > .add"));
    sayBeneath(item, why);
  }
  function sayBeneath(item, why) {
    var old = item.querySelector(":scope > .err, .c-title > .err");
    if (old) old.remove();
    var p = document.createElement("p");
    p.className = "err";
    p.setAttribute("role", "alert");
    p.textContent = why;
    (item.querySelector(".c-title") || item).append(p);
  }

  document.addEventListener("drop", function (e) {
    if (!drag) return;
    var group = e.target && e.target.closest ? e.target.closest(".chart-rows [data-group]") : null;
    var move = moveInto(group);
    if (!move) return endDrag();
    var item = drag.item;
    var home = drag.home;
    var slug = drag.slug;
    var list = group.querySelector("ul.rows, ul.cards");
    var body = new URLSearchParams();
    var action = "/chart/t/" + encodeURIComponent(slug) + "/";
    if (move.kind === "rank") {
      var at = placeAt(e, group);
      var anchor = at && (at.before || at.after);
      // Dropped on itself, or where it was: nothing to move (the S4-F review's 8).
      if (!anchor || (at.before && at.before === item.nextElementSibling) || (at.after && at.after.nextElementSibling === item)) return endDrag();
      e.preventDefault();
      body.append(at.before ? "before" : "after", anchor.dataset.slug);
      body.append("was", item.dataset.rank);
      body.append("anchor-was", anchor.dataset.rank);
      action += "rank";
      if (at.before) list.insertBefore(item, at.before);
      else list.insertBefore(item, at.after.nextElementSibling);
    } else {
      e.preventDefault();
      body.append(move.kind, move.to);
      body.append("was", item.dataset.status);
      action += move.kind;
      if (list) list.insertBefore(item, list.querySelector(":scope > .add"));
    }
    delete lost[slug];
    var old = item.querySelector(".c-title > .err, :scope > .err");
    if (old) old.remove();
    item.classList.add("posting");
    endDrag();
    send(action, body).then(function (answer) {
      item.classList.remove("posting");
      if (answer.ok) {
        took(item, move.kind, move.kind === "rank" ? rankOf(answer) : move.to);
        return void refreshChart();
      }
      var why = devhq.refusal(answer);
      lost[slug] = why.message;
      returnHome(item, home, why.message);
      refreshChart();
    });
  });

  // Where he scrolled the board, each column list, or the filter popover to: a live update puts them back there.
  var boardLeft = 0;
  var colTop = {};
  document.addEventListener("scroll", function (e) {
    if (e.target && e.target.classList) {
      if (e.target.classList.contains("board")) boardLeft = e.target.scrollLeft;
      else if (e.target.classList.contains("filt-b")) filtTop = e.target.scrollTop;
      else if (e.target.classList.contains("cards")) {
        var col = e.target.closest && e.target.closest("[data-group]");
        if (col) colTop[col.dataset.group] = e.target.scrollTop;
      }
    }
  }, true);

  // A live update: rows it brings can be dragged, what its forms hold is what the page drew, and every refusal still
  // standing is said again where it was; one whose form or row the update no longer has, in the toast (the S4-F
  // review's 5).
  document.addEventListener("devhq:region", function (e) {
    var el = e.detail && e.detail.el;
    if (!el || !el.matches || !el.matches(".chart-rows")) return;
    // The kept update went in, and the line with the rows it lay over.
    keptSince = null;
    lineSaid = false;
    lineFor = null;
    clearTimeout(lineTimer);
    var board = el.querySelector(".board");
    if (board) board.scrollLeft = boardLeft;
    el.querySelectorAll(".col[data-group] > .cards").forEach(function (cards) {
      var key = cards.parentNode && cards.parentNode.dataset && cards.parentNode.dataset.group;
      if (key && colTop[key]) cards.scrollTop = colTop[key];
    });
    var openFilt = el.querySelector("details.filt[open]");
    if (openFilt) {
      openFilt.setAttribute("data-settled", "");
      positionFilterPopover(openFilt);
      var filtBody = openFilt.querySelector(".filt-b");
      if (filtBody) filtBody.scrollTop = filtTop;
    }
    draggables(el);
    takeDrawn(el);
    Object.keys(refused).forEach(function (key) {
      var r = refused[key];
      var form = formOf(el, key);
      if (form) return void showError(form, r.field, r.message);
      delete refused[key];
      devhq.toast(r.message, null);
    });
    Object.keys(lost).forEach(function (slug) {
      var item = el.querySelector('[data-slug="' + CSS.escape(slug) + '"]');
      if (item) return void sayBeneath(item, lost[slug]);
      devhq.toast(lost[slug], null);
      delete lost[slug];
    });
  });
})();

// ── Settings › Config autosave ──
// A form marked data-autosave saves itself through the post it makes with scripts off, asked for JSON: a box as it
// is ticked, a typed field once he stops typing for a moment or leaves it (one marked data-save-on="leave" only as
// he leaves it), and only when the form differs from what was last saved (or last refused). One save is out at a
// time. An edit made while one is out is saved once it answers, and an answer about values he has since changed is
// passed over for a save of what the form holds now, so no older answer is ever drawn over a newer edit. As the page
// goes out of sight (left, or its tab hidden), what the form holds goes at once, a save still out or not: the answer
// that would have sent it may never come; every post is keepalive, so leaving doesn't drop it. Its Save button is
// hidden (Enter still saves, at once), and the form's head, drawn hidden as it is true only with scripts on, shows:
// that changes save themselves, and beside it Saving…, then Saved (which fades), or Couldn't save with the refusal
// beneath the field it was about (A7), as the page draws one with scripts off; one about no field goes beneath the head.
(function () {
  var TYPING_MS = 500; // a pause in typing long enough to save on
  var FADE_MS = 2000; // how long Saved shows before it fades
  var refusal = window.devhqRefusal;

  /** The form's fields as it posts them, the box only when ticked. */
  function fieldsOf(form) {
    return new URLSearchParams(new FormData(form));
  }

  function autosave(form) {
    var state = form.querySelector("[data-save-state]");
    var head = state ? state.parentNode : null;
    if (head) head.hidden = false;
    var button = form.querySelector('button[type="submit"]');
    if (button) button.hidden = true;
    var saved = fieldsOf(form).toString(); // what devhq holds, as this form would post it
    var refused = null; // the last post refused: not sent again until the form changes, or he presses Enter
    var out = null; // the newest post out now
    var sent = 0; // how many posts it has made: an answer to any but the newest is passed over
    var typing = null;
    var fading = null;

    function say(text, kind) {
      clearTimeout(fading);
      if (!state) return;
      state.textContent = text;
      state.removeAttribute("data-faded");
      if (kind) state.setAttribute("data-state", kind);
      else state.removeAttribute("data-state");
      if (kind === "saved") {
        fading = setTimeout(function () {
          state.setAttribute("data-faded", "");
        }, FADE_MS);
      }
    }

    /** Every refusal said in the form, the server's drawn ones too, taken back. */
    function unsay() {
      form.querySelectorAll(".field-error").forEach(function (p) {
        p.remove();
      });
      form.querySelectorAll("input[name], select[name], textarea[name]").forEach(function (c) {
        c.removeAttribute("aria-invalid");
        var by = c.getAttribute("aria-describedby");
        if (by && by.indexOf("err-") !== -1) c.setAttribute("aria-describedby", "help-" + c.name);
      });
    }

    function refuse(answer) {
      unsay();
      var field = answer && answer.error && answer.error.field;
      var control = field ? form.querySelector('[name="' + CSS.escape(field) + '"]') : null;
      var holder = control && control.closest(".field");
      var p = document.createElement("p");
      p.className = "field-error";
      p.textContent = refusal(answer).message;
      if (holder) {
        p.setAttribute("id", "err-" + field);
        holder.append(p);
        control.setAttribute("aria-invalid", "true");
        control.setAttribute("aria-describedby", "help-" + field + " err-" + field);
      } else {
        p.setAttribute("role", "alert");
        if (head) head.after(p);
        else form.append(p);
      }
      say("Couldn't save", "failed");
    }

    function post(fields, body) {
      var mine = ++sent;
      out = body;
      say("Saving…", "saving");
      fetch(form.action, { method: "POST", body: fields, headers: { Accept: "application/json" }, keepalive: true })
        .then(function (res) {
          return res.json();
        })
        .catch(function (err) {
          return { ok: false, unanswered: true, error: { message: "devhq didn't answer: " + err.message + ". Try again." } };
        })
        .then(function (answer) {
          // A newer post went out while this one was (the page went out of sight): its answer is the one to draw.
          if (mine !== sent) return;
          out = null;
          // No answer, or none it can read: whether it saved is unknown, so the next save goes, whatever it holds.
          if (answer.unanswered) saved = refused = null;
          else if (answer.ok) {
            saved = body;
            refused = null;
          } else refused = body;
          // He changed the form while it was out: what it answered is about values no longer there.
          if (fieldsOf(form).toString() !== body) return save(false);
          if (!answer.ok) return refuse(answer);
          unsay();
          say("Saved", "saved");
        });
    }

    function save(force) {
      clearTimeout(typing);
      if (out !== null) return;
      var fields = fieldsOf(form);
      var body = fields.toString();
      if (body === saved) {
        // Back to what is saved: a refusal about a value no longer there, and a Saving… for one, are taken back.
        unsay();
        if (state && state.getAttribute("data-state") !== "saved") say("", null);
        return;
      }
      if (body === refused && !force) return;
      post(fields, body);
    }

    function flush() {
      clearTimeout(typing);
      var fields = fieldsOf(form);
      var body = fields.toString();
      if (body !== saved && body !== refused && body !== out) post(fields, body);
    }

    return {
      save: save,
      flush: flush,
      typed: function () {
        clearTimeout(typing);
        typing = setTimeout(function () {
          save(false);
        }, TYPING_MS);
      },
    };
  }

  function autosaving(t) {
    var form = t && t.closest ? t.closest("form[data-autosave]") : null;
    return form && form.devhqAutosave;
  }
  document.addEventListener("change", function (e) {
    var saver = autosaving(e.target);
    if (saver && e.target.type === "checkbox") saver.save(false);
  });
  document.addEventListener("input", function (e) {
    var saver = autosaving(e.target);
    if (saver && e.target.type !== "checkbox" && e.target.dataset.saveOn !== "leave") saver.typed();
  });
  document.addEventListener("focusout", function (e) {
    var saver = autosaving(e.target);
    if (saver && e.target.type !== "checkbox") saver.save(false);
  });
  document.addEventListener("submit", function (e) {
    var saver = autosaving(e.target);
    if (!saver) return;
    e.preventDefault();
    saver.save(true);
  });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState !== "hidden") return;
    document.querySelectorAll("form[data-autosave]").forEach(function (form) {
      if (form.devhqAutosave) form.devhqAutosave.flush();
    });
  });
  document.querySelectorAll("form[data-autosave]").forEach(function (form) {
    form.devhqAutosave = autosave(form);
  });
})();

// ── The sea's project picker: one change maps a chat to a project ──
// Choosing a project posts at once, as Map does with scripts off; the toast says what it did, and the sea is read
// again so the chat moves to its project's card. A refusal is said in the toast, and the read puts the old choice back.
(function () {
  var devhq = window.devhq;
  if (!devhq) return;
  // Scripts are on: the picker posts on change, so Map (its no-script button) steps aside.
  if (document.documentElement) document.documentElement.classList.add("js-on");
  function post(form) {
    var select = form.querySelector("select");
    var body = new FormData(form);
    if (select) select.disabled = true;
    form.classList.add("busy");
    fetch(form.action, { method: "POST", body: body, headers: { accept: "application/json" } })
      .then(function (res) {
        return res.json();
      })
      .catch(function (err) {
        return { ok: false, error: { message: "devhq didn't answer: " + err.message + ". Try again." } };
      })
      .then(function (answer) {
        if (answer.ok) devhq.toast(answer.toast, null);
        else devhq.toast(devhq.refusal(answer).message, null);
        if (select) select.disabled = false;
        form.classList.remove("busy");
        devhq.refresh(["deck.sea", "deck.glance"]);
      });
  }
  function pickerOf(t) {
    return t && t.closest ? t.closest("form[data-pmap]") : null;
  }
  document.addEventListener("change", function (e) {
    var form = pickerOf(e.target);
    if (form && e.target.tagName === "SELECT") post(form);
  });
  document.addEventListener("submit", function (e) {
    var form = pickerOf(e.target);
    if (!form) return;
    e.preventDefault();
    post(form);
  });
})();

// ── Ticket page status select: auto-save on change, except Archived (which asks why) ──
(function () {
  var devhq = window.devhq;
  if (!devhq) return;
  var drawn = window.devhqDrawn;
  function statusFormOf(t) {
    return t && t.closest ? t.closest("form[data-status-auto]") : null;
  }
  function ticketRegions() {
    return Array.prototype.map.call(document.querySelectorAll('[data-region^="ticket."]'), function (el) {
      return el.dataset.region;
    });
  }
  function postStatus(form) {
    if (form.dataset.posting === "1") return;
    var select = form.querySelector('select[name="status"]');
    var region = form.closest("[data-region]");
    var body = new FormData(form);
    form.dataset.posting = "1";
    form.classList.add("busy");
    if (select) select.disabled = true;
    fetch(form.getAttribute("action") || "", { method: "POST", body: body, headers: { accept: "application/json" } })
      .then(function (res) {
        return res.json();
      })
      .catch(function (err) {
        return { ok: false, error: { message: "devhq didn't answer: " + err.message + ". Try again." } };
      })
      .then(function (answer) {
        form.removeAttribute("data-posting");
        form.classList.remove("busy");
        if (select) select.disabled = false;
        if (answer.ok) {
          form.classList.remove("refused");
          if (drawn) drawn.take(form);
          if (region) {
            region.devhqRefused = false;
            region.removeAttribute("data-held");
          }
          devhq.toast(answer.toast, answer.undo);
          return void devhq.refresh(ticketRegions());
        }
        var why = devhq.refusal(answer);
        form.classList.add("refused");
        var err = form.querySelector("#t-status-err");
        if (!err) {
          err = document.createElement("p");
          err.className = "err";
          err.id = "t-status-err";
          err.setAttribute("role", "alert");
          form.append(err);
        }
        err.textContent = why.message;
        devhq.toast(why.message, null);
      });
  }
  document.addEventListener("change", function (e) {
    var select = e.target;
    if (!(select && select.matches && select.matches('form[data-status-auto] select[name="status"]'))) return;
    var form = statusFormOf(select);
    if (!form) return;
    if (select.value === "archived") {
      var reason = form.querySelector('input[name="reason"]');
      if (reason && typeof reason.focus === "function") reason.focus();
      return;
    }
    var was = form.querySelector('input[name="was"]');
    if (was && select.value === was.value && !form.classList.contains("refused")) return;
    postStatus(form);
  });
})();

// ── A blocked prompt's answers (web/prompt.ts): on a Blocked card and in Peek ──
// One answer at a time: its buttons wait while it posts. The toast says how it went, and the region it is in is read
// again, so the card leaves (or the prompt that changed shows) without a reload. With scripts off the form posts and
// comes back.
(function () {
  var devhq = window.devhq;
  if (!devhq) return;
  document.addEventListener("submit", function (e) {
    var form = e.target;
    if (!(form instanceof HTMLFormElement) || !form.hasAttribute("data-prompt-respond")) return;
    e.preventDefault();
    var group = form.closest("[data-prompt]") || form;
    if (group.getAttribute("data-posting") === "1") return;
    group.setAttribute("data-posting", "1");
    var buttons = Array.prototype.slice.call(group.querySelectorAll("button"));
    buttons.forEach(function (b) {
      b.disabled = true;
    });
    // Use getAttribute("action") — the form holds `<input name="action">`, which shadows `form.action`.
    fetch(form.getAttribute("action") || "", { method: "POST", body: new FormData(form), headers: { accept: "application/json" } })
      .then(function (res) {
        return res.json();
      })
      .catch(function (err) {
        return { ok: false, error: { message: "devhq didn't answer: " + err.message + ". Try again." } };
      })
      .then(function (answer) {
        group.removeAttribute("data-posting");
        if (!answer.ok) {
          buttons.forEach(function (b) {
            b.disabled = false;
          });
        }
        devhq.toast(answer.ok ? answer.toast : devhq.refusal(answer).message, null);
        var region = form.closest("[data-region]");
        var name = region && region.getAttribute("data-region");
        if (name) {
          var targets = name === "deck.waiting" ? ["deck.waiting", "deck.glance", "deck.sea"] : [name];
          if (answer.ok) {
            // Wait a beat so the program's post-answer OSC 7501 status lands before reading fresh facts.
            setTimeout(function () {
              devhq.refresh(targets);
            }, 400);
          } else {
            devhq.refresh(targets);
          }
        }
      });
  });
})();

// One-click Copy buttons (Settings › Chrome): standalone IIFE so it runs on non-live pages like Settings where window.devhq is absent,
// and falls back to execCommand on plain-HTTP LAN origins where navigator.clipboard is unavailable.
(function () {
  document.addEventListener("click", function (e) {
    var btn = e.target && e.target.closest ? e.target.closest("button[data-copy]") : null;
    if (!btn) return;
    var text = btn.getAttribute("data-copy") || "";
    if (!text) return;
    function done() {
      var prev = btn.getAttribute("data-copy-label") || btn.textContent || "Copy";
      btn.setAttribute("data-copy-label", prev);
      btn.textContent = "Copied";
      clearTimeout(btn._copyTimer);
      btn._copyTimer = setTimeout(function () {
        btn.textContent = prev;
      }, 1500);
    }
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard.writeText(text).then(done, function () {
        fallbackCopy(text) && done();
      });
    } else if (fallbackCopy(text)) {
      done();
    }
  });

  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (_e) {
      ok = false;
    }
    document.body.removeChild(ta);
    return ok;
  }
})();
