// Peek's terminal (ui-spec 2.6.1, F2's fifth use of script). The pane is a reading the server
// rendered until he presses Type here; then it is his terminal: a WebSocket to devhq, which attaches
// through Herdr, and xterm.js (vendored, served by devhq) drawing it. While he holds it every key and
// paste goes to the agent; clicks, the wheel and touch never do. Nothing else on the page sends a byte
// to a session, and this sends none until Type here is pressed (T3). He lets go with Let go or Ctrl+.,
// and devhq lets go for him when he hides or leaves the page, after 2 min without a key, when the
// session ends and when the connection drops, saying which (T5). Loaded by Peek, after devhq.js.
//
// A pane marked data-auto-connect="1" (the Ticket page's live terminal) connects by itself once the page is in view,
// to watch: it attaches and draws the stream, and sends nothing, no key, focus or size, so it takes the terminal from
// no other viewer (Herdr attaches it resumed). It becomes his terminal only when he clicks into it and types: that
// first key takes the size and goes, as Type here would. Ctrl . (or 2 min without a key) gives the keys back and it
// watches again. It lets go when the page is hidden, and watches again when it is shown; Let go disconnects it
// until he presses Reconnect. It sits outside every region a live update replaces, so no update touches it.
(function () {
  "use strict";
  if (!window.Terminal || !window.FitAddon || !window.WebSocket) return;

  var IDLE_MS = 2 * 60 * 1000;
  var FOOT_HELD = "Every key goes to the agent. Ctrl C interrupts it; copy with Ctrl Shift C. Let go with Ctrl . or the button.";
  // Why no key goes for now (the server's "waiting", and before its first "attached"), and keys it couldn't pass on.
  var FOOT_ASKING = "Asking Herdr for the terminal.";
  var FOOT_WAITING = { lost: "Its program was lost. Herdr is starting a new shell.", herdr: "Herdr went away. devhq is asking it again." };
  var FOOT_DROPPED = "What you just typed didn't reach the agent: Herdr's terminal changed under it. Type it again.";
  // The watching pane's words (data-auto-connect).
  var FOOT_WATCHING = "Watching live. Nothing reaches the agent until you click into it and type.";
  var FOOT_TYPING = "Every key goes to the agent. Ctrl C interrupts it; copy with Ctrl Shift C. Ctrl . gives the keys back.";
  var FOOT_OFF = "Not connected. Reconnect to watch it live.";
  // ui-spec 11.1: the sixteen colours, plain then bright, on --screen; the cursor in his yellow (T6).
  var THEME = {
    background: "#10181c", foreground: "#eaf2f5", cursor: "#f5e8b4", cursorAccent: "#10181c", selectionBackground: "#3d5360",
    black: "#10181c", brightBlack: "#73838d", red: "#f08a8a", brightRed: "#ffb0ae", green: "#8fd19e", brightGreen: "#b4e6bf",
    yellow: "#f5e8b4", brightYellow: "#fff3c4", blue: "#8ec3e0", brightBlue: "#b5daee", magenta: "#e39ad6", brightMagenta: "#f2bde9",
    cyan: "#8fd6cf", brightCyan: "#b8e8e3", white: "#cfe3ec", brightWhite: "#fdfdf8",
  };
  var FONT = '"Courier Prime", ui-monospace, "DejaVu Sans Mono", Menlo, Consolas, monospace';
  // The mouse modes a program may ask for: refused, so a click or the wheel is never sent to the agent (T4).
  var MOUSE_MODES = [9, 1000, 1001, 1002, 1003];
  // What a program asks its terminal, which xterm answers through onData as if he had typed the answer: the agent
  // would get it as input from him, and as a key it would take the terminal's size from whoever has it. Herdr's core
  // answers these itself, so the page answers none: each is swallowed whole, since answering is all xterm does with it.
  var QUERIES = [
    { final: "c" }, // DA1, the primary device attributes
    { prefix: ">", final: "c" }, // DA2, the secondary
    { prefix: "=", final: "c" }, // DA3, the tertiary
    { final: "n" }, // DSR: the terminal's status, the cursor's position
    { prefix: "?", final: "n" }, // DEC's DSR
    { intermediates: "$", final: "p" }, // DECRQM: a mode's state
    { prefix: "?", intermediates: "$", final: "p" }, // DECRQM: a DEC mode's state
    { prefix: ">", final: "q" }, // XTVERSION: the terminal's name and version
  ];
  // OSC 4 asks for a palette entry, and OSC 10, 11 and 12 for the foreground, background and cursor, with "?".
  var COLOUR_QUERIES = [4, 10, 11, 12];
  // The phone's keys (T7): the stop keys at the left, Enter at the right.
  var KEYS = [
    { label: "^C", name: "Control C, interrupt", bytes: "\x03" },
    { label: "Esc", name: "Escape", bytes: "\x1b" },
    { label: "Tab", name: "Tab", bytes: "\t" },
    { label: "←", name: "Left arrow", arrow: "D" },
    { label: "↓", name: "Down arrow", arrow: "B" },
    { label: "↑", name: "Up arrow", arrow: "A" },
    { label: "→", name: "Right arrow", arrow: "C" },
    { label: "⏎", name: "Enter", bytes: "\r" },
  ];
  var enc = new TextEncoder();
  var announceEl = document.getElementById("announce");
  var held = null; // the one terminal held on this page
  // Why devhq last let go for him (T5): the footer keeps saying it, through the readings after, until he takes the keyboard again.
  var lastWord = null;

  function announce(text) {
    if (!announceEl) return;
    announceEl.textContent = "";
    // A fresh text node, so the same words said twice are said twice.
    setTimeout(function () {
      announceEl.textContent = text;
    }, 30);
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function pane() {
    return document.querySelector("section.screen[data-hold]");
  }
  function foot(section) {
    return section.querySelector("[data-foot]");
  }
  /** A reading the server drew: Type here shows, and the footer says what it does, or why devhq let go (T8: without the script it says typing needs it). */
  function ready(section) {
    if (!section || section.hasAttribute("data-held")) return;
    var b = section.querySelector("[data-type-here]");
    if (b) b.hidden = false;
    var f = foot(section);
    if (f && f.dataset.scripted) f.textContent = lastWord || f.dataset.scripted;
  }
  function wide() {
    return window.matchMedia("(min-width: 900px)").matches;
  }
  function touch() {
    return window.matchMedia("(pointer: coarse)").matches;
  }

  /** A colour to set, as a colour sequence gives one: anything with "?" in it asks, and a control could end the sequence written. */
  function settable(spec) {
    return spec !== "" && spec.indexOf("?") === -1 && !/[\u0000-\u001f\u007f-\u009f]/.test(spec);
  }
  /**
   * The parts of colour sequence `ident` (split at ";") that set a colour, each written as a sequence of its own;
   * the parts that ask, and any it can't read as a colour to set, are dropped. So nothing written back asks, and
   * none of it comes back to the handler that wrote it.
   */
  function colourSettings(ident, parts) {
    var sets = "";
    if (ident === 4) {
      // index;spec pairs, the index one of the palette's 256
      for (var i = 0; i + 1 < parts.length; i += 2) {
        if (/^\d{1,3}$/.test(parts[i]) && Number(parts[i]) <= 255 && settable(parts[i + 1])) sets += "\x1b]4;" + parts[i] + ";" + parts[i + 1] + "\x1b\\";
      }
    } else {
      // a spec for this colour, then for each after it, up to the cursor's (12)
      for (var k = 0; k < parts.length && ident + k <= 12; k++) if (settable(parts[k])) sets += "\x1b]" + (ident + k) + ";" + parts[k] + "\x1b\\";
    }
    return sets;
  }
  /**
   * The queries in QUERIES, DECRQSS (DCS $ q, a setting's state) and the colour queries go unanswered (xterm answers
   * no window report while its windowOptions are off, as they are). A colour sequence may set some colours and ask
   * for others: the asking parts go, and the setting parts are written again on their own, so they still apply.
   */
  function answerNothing(term) {
    QUERIES.forEach(function (q) {
      term.parser.registerCsiHandler(q, function () {
        return true;
      });
    });
    term.parser.registerDcsHandler({ intermediates: "$", final: "q" }, function () {
      return true;
    });
    COLOUR_QUERIES.forEach(function (ident) {
      term.parser.registerOscHandler(ident, function (data) {
        var parts = data.split(";");
        if (parts.indexOf("?") === -1) return false;
        var sets = colourSettings(ident, parts);
        if (sets) term.write(sets);
        return true;
      });
    });
  }

  /** What xterm emits that isn't his: focus reports (sent as FOCUS frames instead) and mouse reports (never sent). */
  function notHis(d) {
    return d === "\x1b[I" || d === "\x1b[O" || /^\x1b\[<\d+;\d+;\d+[Mm]$/.test(d) || /^\x1b\[M[\s\S]{3}$/.test(d);
  }

  function Held(section) {
    var self = this;
    this.section = section;
    this.region = section.dataset.region;
    this.id = section.dataset.term;
    // Connected on its own, to watch; his once he types (the file's head).
    this.auto = section.dataset.autoConnect === "1";
    this.watching = this.auto;
    // Below 900 px Peek's terminal takes the screen; the watching pane stays in its page.
    this.full = !this.auto && !wide();
    this.stream = 0;
    this.grid = null; // the terminal's real size, from Herdr
    this.mine = null; // the size this pane would have it
    this.ended = false;
    this.gone = false;
    this.pending = 0;
    this.ackTimer = null;
    this.paused = false; // Herdr has no stream for him: not attached yet, waiting for a new shell, or for Herdr
    this.why = null; // what the footer says while paused
    this.droppedSaid = false; // the footer says keys didn't reach the agent, until his next key goes

    // Held from live updates (devhq.js) either way.
    section.setAttribute("data-held", "");
    var bar = section.querySelector(".barline");
    this.h3 = section.querySelector("h3");
    this.sizeNote = el("span", "size-note");
    if (this.auto) {
      // Watching: its bar keeps its heading and Pop out link; its state says how it stands, its button lets go.
      this.h3.append(this.sizeNote);
      this.stateEl = section.querySelector("[data-term-state]");
      this.toggle = section.querySelector("[data-term-toggle]");
      if (this.toggle) {
        this.toggle.textContent = "Let go";
        this.toggle.hidden = false;
      }
    } else {
      // The held look (T6): his yellow bar and edge, "Typing into t1h", Let go named with its key.
      // Typing: the keys and the palette stand down for it alone (palette.js).
      section.setAttribute("data-typing", "");
      section.classList.add("held");
      this.reading = this.h3.innerHTML;
      this.h3.replaceChildren(el("span", "held-word", "Typing"), document.createTextNode(" "), el("span", "into", "into "), el("span", "typed", this.id), this.sizeNote);
      Array.prototype.forEach.call(bar.querySelectorAll("a, [data-type-here]"), function (x) {
        x.hidden = true;
      });
      this.letGoButton = el("button", "btn sm let-go", "Let go");
      this.letGoButton.type = "button";
      this.letGoButton.setAttribute("aria-keyshortcuts", "Control+Period");
      this.letGoButton.addEventListener("click", function () {
        self.letGo(null);
      });
      var kbd = el("kbd", "keyname", "Ctrl .");
      kbd.setAttribute("aria-hidden", "true");
      bar.append(kbd, this.letGoButton);
      this.kbd = kbd;
    }
    var r = section.querySelector(".reading");
    if (r) r.hidden = true;
    this.box = el("div", "term");
    bar.after(this.box);
    if (this.full || touch()) this.box.after(this.keyRow());

    // Below 900 px the terminal takes the whole screen (T7), in the top layer, so nothing of the page shows round it.
    if (this.full && section.showPopover) {
      section.setAttribute("popover", "manual");
      section.classList.add("full");
      section.showPopover();
      history.pushState({ devhqHeld: true }, "");
      this.pushed = true;
      this.onPop = function () {
        self.pushed = false;
        self.letGo(null);
      };
      window.addEventListener("popstate", this.onPop);
      this.onViewport = function () {
        var vv = window.visualViewport;
        if (!vv) return;
        section.style.top = vv.offsetTop + "px";
        section.style.height = vv.height + "px";
      };
      if (window.visualViewport) window.visualViewport.addEventListener("resize", this.onViewport);
      this.onViewport();
    }

    var term = (this.term = new window.Terminal({
      fontFamily: FONT,
      fontSize: this.full ? 12 : 14,
      lineHeight: 1.15,
      theme: THEME,
      cursorBlink: true,
      cursorStyle: "block",
      cursorInactiveStyle: "outline",
      scrollback: 5000,
      allowProposedApi: false,
      screenReaderMode: false,
      // An Alt-click would move the cursor by sending arrow keys: a click never types (T4).
      altClickMovesCursor: false,
    }));
    this.fit = new window.FitAddon.FitAddon();
    term.loadAddon(this.fit);
    term.open(this.box);
    var ta = term.textarea;
    if (ta) {
      // T7: no autocorrect, automatic capitals or suggestions.
      ["autocorrect", "autocapitalize", "autocomplete"].forEach(function (a) {
        ta.setAttribute(a, "off");
      });
      ta.setAttribute("spellcheck", "false");
      ta.setAttribute("aria-label", "Terminal " + this.id + (this.auto ? ": watching; what you type goes to the agent" : ": every key goes to the agent"));
    }
    // A program that asks for the mouse is refused it: clicks select and the wheel scrolls back (T4).
    term.parser.registerCsiHandler({ prefix: "?", final: "h" }, function (params) {
      var asked = params.map(function (p) {
        return typeof p === "number" ? p : p[0];
      });
      var rest = asked.filter(function (p) {
        return MOUSE_MODES.indexOf(p) === -1;
      });
      if (rest.length === asked.length) return false;
      if (rest.length > 0) term.write("\x1b[?" + rest.join(";") + "h");
      return true;
    });
    answerNothing(term);
    // On the alternate screen xterm turns the wheel into arrow keys; there it does nothing instead.
    term.attachCustomWheelEventHandler(function () {
      return term.buffer.active.type === "normal";
    });
    term.attachCustomKeyEventHandler(function (e) {
      if (e.type !== "keydown") return true;
      // Ctrl+. lets go: a plain terminal can't send it, so no agent waits for it (T5). Watching, it gives the keys
      // back and watches again; with none taken, it does nothing.
      if (e.ctrlKey && !e.altKey && !e.metaKey && (e.key === "." || e.code === "Period")) {
        e.preventDefault();
        if (!self.auto) self.letGo(null);
        else if (!self.watching) self.letGo("Gave the keys back.", "now");
        return false;
      }
      if (e.ctrlKey && e.shiftKey && (e.key === "C" || e.key === "c")) {
        e.preventDefault();
        self.copy();
        return false;
      }
      return true;
    });
    term.onData(function (d) {
      if (!notHis(d)) self.keys(enc.encode(d));
    });
    // Watching, his focus is his alone: no focus report and no size go until he types (take).
    this.onFocus = function () {
      if (self.auto) section.setAttribute("data-typing", "");
      if (self.watching) return;
      self.json({ type: "focus", focused: true });
      if (self.mine && !same(self.grid, self.mine)) self.takeSize();
    };
    this.onBlur = function () {
      if (self.auto) section.removeAttribute("data-typing");
      if (self.watching) return;
      self.json({ type: "focus", focused: false });
    };
    if (ta) {
      ta.addEventListener("focus", this.onFocus);
      ta.addEventListener("blur", this.onBlur);
    }
    this.observer = new ResizeObserver(function () {
      clearTimeout(self.fitTimer);
      self.fitTimer = setTimeout(function () {
        self.refit();
      }, 60);
    });
    this.observer.observe(this.box);
    this.mine = this.fit.proposeDimensions() || { cols: 80, rows: 24 };
    term.resize(this.mine.cols, this.mine.rows);

    // Hidden, or left for the back-forward cache, the watching pane watches again once it is shown (the listener below the class).
    this.onHidden = function () {
      if (document.visibilityState === "hidden") self.letGo(self.said("the page was hidden."), "visible");
    };
    this.onLeave = function () {
      self.letGo(self.said("you left the page."), "visible");
    };
    document.addEventListener("visibilitychange", this.onHidden);
    window.addEventListener("pagehide", this.onLeave);
    // Watching, nothing is held to give back: the 2 min without a key run once he types.
    if (!this.watching) this.idle();
    // No key goes until Herdr has attached it, and the footer says why.
    this.waiting(FOOT_ASKING);

    this.ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + section.dataset.hold);
    this.ws.binaryType = "arraybuffer";
    this.ws.onopen = function () {
      // A watch says so: the server logs no keyboard taken (T9) until his first key arrives.
      var hold = { type: "hold", cols: self.mine.cols, rows: self.mine.rows, display: self.display() };
      if (self.watching) hold.watch = true;
      self.json(hold);
    };
    this.ws.onmessage = function (e) {
      self.heard(e.data);
    };
    this.ws.onclose = function () {
      if (!self.gone) self.letGo(self.ended ? null : self.said("the connection to devhq dropped."));
    };
    if (this.auto) {
      this.state("Connecting");
      return;
    }
    term.focus();
    announce("Typing into " + this.id + ". Control period lets go.");
  }

  /** Why devhq let go, as the pane says it: Peek "let go", the watching pane disconnected. */
  Held.prototype.said = function (why) {
    return (this.auto ? "Disconnected: " : "Let go: ") + why;
  };
  /** The watching pane's state, in its bar: Connecting, Live, Waiting, Typing, Not connected, Ended. */
  Held.prototype.state = function (word) {
    if (this.stateEl) this.stateEl.textContent = word;
    this.section.setAttribute("data-term-live", word === "Live" || word === "Typing" ? "1" : "0");
  };
  /** What the footer says while a stream is attached. */
  Held.prototype.footing = function () {
    return this.watching ? FOOT_WATCHING : this.auto ? FOOT_TYPING : FOOT_HELD;
  };
  /**
   * He typed into the terminal he was watching (T3): it is his now, as Type here would make it, its size and focus
   * taken before his first key goes, the held look on, and the 2 min without a key running.
   */
  Held.prototype.take = function () {
    this.watching = false;
    this.section.classList.add("held");
    this.state("Typing");
    this.takeSize();
    this.idle();
    var f = foot(this.section);
    if (f) f.textContent = FOOT_TYPING;
    announce("Typing into " + this.id + ". Control period gives the keys back.");
  };

  /** Text with every control character taken out, so a terminal shows it as it is. */
  function plain(text) {
    return String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
  }
  function same(a, b) {
    return !!a && !!b && a.cols === b.cols && a.rows === b.rows;
  }

  Held.prototype.json = function (m) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  };
  /**
   * His keys, and only his: a key, a paste, or one of the phone's keys. None while Herdr has no stream for him
   * (waiting); each goes after the stream it was typed for, so the server drops keys meant for one that is gone.
   */
  Held.prototype.keys = function (bytes) {
    if (this.gone || this.ended || this.paused || !this.stream || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.watching) this.take();
    var frame = new Uint8Array(4 + bytes.length);
    new DataView(frame.buffer).setUint32(0, this.stream, true);
    frame.set(bytes, 4);
    this.ws.send(frame);
    this.idle();
    if (!this.droppedSaid) return;
    this.droppedSaid = false;
    var f = foot(this.section);
    if (f) f.textContent = this.footing();
  };
  Held.prototype.idle = function () {
    var self = this;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(function () {
      // The watching pane gives the keys (and so the size) back and watches again.
      if (self.auto) self.letGo("Gave the keys back: nothing typed for 2 min.", "now");
      else self.letGo("Let go: nothing typed for 2 min.");
    }, IDLE_MS);
  };
  Held.prototype.display = function () {
    var screen = this.term.element && this.term.element.querySelector(".xterm-screen");
    var cell = screen && this.term.cols && this.term.rows ? [Math.round(screen.clientWidth / this.term.cols), Math.round(screen.clientHeight / this.term.rows)] : null;
    return { fg: THEME.foreground, bg: THEME.background, cursor: THEME.cursor, cell: cell && cell[0] > 0 && cell[1] > 0 ? cell : null };
  };
  /** Credit Herdr for what xterm has parsed, in batches: flow control end to end. */
  Held.prototype.ack = function (stream, n) {
    var self = this;
    if (stream !== this.stream) return;
    this.pending += n;
    if (this.ackTimer) return;
    this.ackTimer = setTimeout(function () {
      self.ackTimer = null;
      if (self.pending > 0) self.json({ type: "credit", stream: self.stream, bytes: self.pending });
      self.pending = 0;
    }, 10);
  };
  Held.prototype.heard = function (data) {
    var self = this;
    if (typeof data !== "string") {
      var u8 = new Uint8Array(data);
      var stream = this.stream;
      this.term.write(u8, function () {
        self.ack(stream, u8.length);
      });
      return;
    }
    var m;
    try {
      m = JSON.parse(data);
    } catch (_) {
      return;
    }
    if (m.kind === "attached") {
      // A fresh paint follows, the screen and its history: what was drawn before goes.
      if (this.stream) this.term.reset();
      this.stream = m.stream;
      this.pending = 0;
      this.waiting(null);
      this.follow(m);
      // Watching, it is drawn at the terminal's own size, taken from no one.
      if (!this.watching) this.takeSize();
    } else if (m.kind === "size") this.follow(m);
    else if (m.kind === "waiting") {
      var why = FOOT_WAITING[m.why] || FOOT_WAITING.herdr;
      if (why !== this.why) announce(why);
      this.waiting(why);
    } else if (m.kind === "dropped") this.dropped();
    else if (m.kind === "ended") {
      this.ended = true;
      var code = m.exitCode != null ? m.exitCode : m.signal;
      // Herdr's words, written as plain text: nothing in them reaches the terminal as a sequence of its own.
      this.term.write("\r\n\x1b[2m[" + plain(this.id + " " + m.reason + (code != null ? " " + code : "")) + "]\x1b[0m\r\n");
      this.letGo(this.auto ? "The session ended." : "Let go: the session ended.");
    } else if (m.kind === "refused") {
      // Herdr wouldn't attach (the session may still be there): a reading again, saying why.
      this.letGo(this.said(m.why));
    }
  };
  /** No stream for now (why), or one again (null): while there is none, no key of his goes, the key row's included, and the footer says why. */
  Held.prototype.waiting = function (why) {
    var paused = (this.paused = why !== null);
    this.why = why;
    this.droppedSaid = false;
    this.term.options.disableStdin = paused;
    Array.prototype.forEach.call(this.section.querySelectorAll(".keyrow button"), function (b) {
      b.disabled = paused;
    });
    var f = foot(this.section);
    if (f) f.textContent = why === null ? this.footing() : why;
    if (this.auto) this.state(why !== null ? "Waiting" : this.watching ? "Live" : "Typing");
  };
  /** Keys he typed reached no stream (sent as it went, or for one gone): he is told, to type them again. */
  Held.prototype.dropped = function () {
    this.droppedSaid = true;
    var f = foot(this.section);
    if (f) f.textContent = (this.why ? this.why + " " : "") + FOOT_DROPPED;
    announce(FOOT_DROPPED);
  };
  /** Draw at the terminal's real size, whoever set it, and say when it is another viewer's. */
  Held.prototype.follow = function (grid) {
    this.grid = { cols: grid.cols, rows: grid.rows };
    if (this.term.cols !== grid.cols || this.term.rows !== grid.rows) this.term.resize(grid.cols, grid.rows);
    // Watching, its size is always another's: said only once he has taken it and lost it.
    var theirs = !this.watching && this.mine && !same(this.grid, this.mine);
    this.sizeNote.textContent = theirs ? " · another viewer has its size; type to take it back" : "";
    this.section.classList.toggle("theirs", !!theirs);
  };
  /** This pane's size for the terminal while he holds it (T4): focus, then the size. */
  Held.prototype.takeSize = function () {
    this.json({ type: "focus", focused: true });
    this.json({ type: "resize", cols: this.mine.cols, rows: this.mine.rows });
    if (this.term.cols !== this.mine.cols || this.term.rows !== this.mine.rows) this.term.resize(this.mine.cols, this.mine.rows);
  };
  Held.prototype.refit = function () {
    var d = this.fit.proposeDimensions();
    if (!d || !d.cols || !d.rows || same(d, this.mine)) return;
    var owned = same(this.grid, this.mine);
    this.mine = { cols: d.cols, rows: d.rows };
    // Watching takes no size, however the pane changes.
    if (owned && !this.watching && this.stream && !this.ended) this.takeSize();
  };
  Held.prototype.copy = function () {
    var text = this.term.getSelection();
    if (!text) return;
    if (navigator.clipboard && window.isSecureContext) return void navigator.clipboard.writeText(text).catch(function () {});
    // A plain http address on the network has no clipboard API: the old way.
    var t = el("textarea");
    t.value = text;
    t.setAttribute("readonly", "");
    t.style.position = "fixed";
    t.style.opacity = "0";
    document.body.append(t);
    t.select();
    try {
      document.execCommand("copy");
    } catch (_) {}
    t.remove();
    this.term.focus();
  };
  Held.prototype.keyRow = function () {
    var self = this;
    var row = el("div", "keyrow");
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", "Keys a phone's keyboard lacks");
    KEYS.forEach(function (k) {
      var b = el("button", "key", k.label);
      b.type = "button";
      b.setAttribute("aria-label", k.name);
      // The keyboard stays up: a press here never takes the focus from the terminal.
      b.addEventListener("pointerdown", function (e) {
        e.preventDefault();
      });
      b.addEventListener("click", function () {
        var bytes = k.arrow ? "\x1b" + (self.term.modes.applicationCursorKeysMode ? "O" : "[") + k.arrow : k.bytes;
        self.keys(enc.encode(bytes));
      });
      row.append(b);
    });
    return row;
  };
  /**
   * Back to a reading (T5): the socket closes, so Herdr detaches and gives the size back; the pane is
   * read afresh, the footer says why when devhq let go for him, and the focus returns to Type here.
   * The watching pane disconnects instead (disconnected), watching again `again`: "now", once "visible", or
   * not until he presses Reconnect.
   */
  Held.prototype.letGo = function (why, again) {
    if (this.gone) return;
    this.gone = true;
    held = null;
    var self = this;
    clearTimeout(this.idleTimer);
    clearTimeout(this.fitTimer);
    clearTimeout(this.ackTimer);
    document.removeEventListener("visibilitychange", this.onHidden);
    window.removeEventListener("pagehide", this.onLeave);
    if (this.onPop) window.removeEventListener("popstate", this.onPop);
    if (this.onViewport && window.visualViewport) window.visualViewport.removeEventListener("resize", this.onViewport);
    if (this.pushed) history.back();
    this.observer.disconnect();
    this.ws.onclose = null;
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) this.ws.close(1000, "let go");
    var section = this.section;
    if (section.matches(":popover-open")) section.hidePopover();
    section.removeAttribute("popover");
    section.classList.remove("full", "held", "theirs");
    section.style.top = "";
    section.style.height = "";
    section.removeAttribute("data-held");
    section.removeAttribute("data-typing");
    announce(why ? why : "Let go.");
    if (this.auto) return void this.disconnected(why, again);
    if (this.ended) {
      // The session is over: what it left stays in view, frozen, with no Type here (T8).
      this.term.options.disableStdin = true;
      this.term.options.cursorBlink = false;
      this.letGoButton.remove();
      this.kbd.remove();
      var keys = section.querySelector(".keyrow");
      if (keys) keys.remove();
      this.h3.innerHTML = this.reading;
      var f = foot(section);
      if (f) f.textContent = why;
      return;
    }
    this.term.dispose();
    lastWord = why;
    var name = this.region;
    var fresh = window.devhq && window.devhq.refresh ? window.devhq.refresh([name]) : Promise.resolve();
    fresh.then(function () {
      var now = document.querySelector('[data-region="' + CSS.escape(name) + '"]');
      if (now === section) {
        // The read failed: put the reading back as it was.
        self.box.remove();
        var row = section.querySelector(".keyrow");
        if (row) row.remove();
        self.letGoButton.remove();
        self.kbd.remove();
        self.h3.innerHTML = self.reading;
        var r = section.querySelector(".reading");
        if (r) r.hidden = false;
        Array.prototype.forEach.call(section.querySelectorAll(".barline a"), function (x) {
          x.hidden = false;
        });
      }
      if (!now) return;
      ready(now);
      var b = now.querySelector("[data-type-here]");
      if (b) b.focus();
    });
  };

  /**
   * The watching pane let go (letGo): what the session left stays in view once it ended; otherwise the terminal
   * goes, the bar says Not connected and offers Reconnect, and it watches again when `again` says.
   */
  Held.prototype.disconnected = function (why, again) {
    var section = this.section;
    this.sizeNote.remove();
    var keys = section.querySelector(".keyrow");
    if (keys) keys.remove();
    var f = foot(section);
    if (this.ended) {
      this.term.options.disableStdin = true;
      this.term.options.cursorBlink = false;
      this.state("Ended");
      if (this.toggle) this.toggle.hidden = true;
      if (f) f.textContent = why || "The session ended.";
      return;
    }
    this.term.dispose();
    this.box.remove();
    this.state("Not connected");
    if (this.toggle) {
      this.toggle.textContent = "Reconnect";
      this.toggle.hidden = false;
    }
    if (f) f.textContent = why ? why + " " + FOOT_OFF : FOOT_OFF;
    section.devhqAgain = again || null;
    if (again === "now") watchWhenReady(section);
  };

  /** Watch `section` (data-auto-connect) once its font is in, if the page is in view and the pane still there, and nothing is held. */
  function watchWhenReady(section) {
    var go = function () {
      if (held || document.visibilityState === "hidden" || !document.contains(section)) {
        if (!held && document.visibilityState === "hidden") section.devhqAgain = "visible";
        return;
      }
      section.devhqAgain = null;
      held = new Held(section);
    };
    // The cell size is measured from the font, so it must be there before the terminal opens.
    if (document.fonts && document.fonts.load) document.fonts.load('14px "Courier Prime"').then(go, go);
    else go();
  }
  function watchingPanes() {
    return Array.prototype.slice.call(document.querySelectorAll('section.screen[data-hold][data-auto-connect="1"]'));
  }
  // Let go, or Reconnect: his to press, whatever devhq did meanwhile.
  document.addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("[data-term-toggle]");
    var section = b && b.closest('section.screen[data-hold][data-auto-connect="1"]');
    if (!section) return;
    e.preventDefault();
    if (held && held.section === section) held.letGo(null);
    else watchWhenReady(section);
  });
  // A pane hidden while it watched, or loaded hidden, watches once the page is shown.
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") return;
    watchingPanes().forEach(function (section) {
      if (section.devhqAgain === "visible") watchWhenReady(section);
    });
  });

  document.addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("[data-type-here]");
    if (!b || held) return;
    var section = b.closest("section.screen[data-hold]");
    if (!section) return;
    e.preventDefault();
    var go = function () {
      // Asked again as the hold starts, once the font is in: a page hidden meanwhile, or a pane a live update
      // replaced, holds nothing and opens no socket (T5).
      if (held || document.visibilityState !== "visible" || !document.contains(section)) return;
      lastWord = null;
      held = new Held(section);
    };
    // The cell size is measured from the font, so it must be there before the terminal opens.
    if (document.fonts && document.fonts.load) document.fonts.load('14px "Courier Prime"').then(go, go);
    else go();
  });
  // A reading the stream or "read again" put in, or the page's own.
  document.addEventListener("devhq:region", function (e) {
    if (e.detail && e.detail.el && e.detail.el.matches("section.screen[data-hold]")) ready(e.detail.el);
  });
  ready(pane());
  // The watching panes connect on their own, once the page is in view (T3: to watch; nothing is sent).
  watchingPanes().forEach(function (section) {
    if (document.visibilityState === "hidden") section.devhqAgain = "visible";
    else watchWhenReady(section);
  });
})();
