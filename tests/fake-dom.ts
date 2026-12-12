/**
 * Just enough of a browser to run devhq's one script (src/web/assets/
 * devhq.js) in a test: an element tree parsed from simple, well-formed HTML,
 * the selectors the script uses (tag, .class, #id, [attr], [attr="v"],
 * :not(…), a descendant or child combinator, :scope), a select's value,
 * events, and the
 * globals it reads, each handed to it in place of the real one: fetch,
 * EventSource and the timers are the test's to drive, and FormData reads a
 * form's fields as a browser's does. Not a DOM: what the
 * script doesn't touch isn't here.
 */
import { readFileSync } from "fs";
import { join } from "path";

const VOID = new Set(["br", "img", "input", "link", "meta", "hr"]);

export class FakeText {
  parent: FakeElement | null = null;
  constructor(public text: string) {}
}

type Node = FakeElement | FakeText;
type Listener = (e: FakeEvent) => void;

export class FakeEvent {
  defaultPrevented = false;
  target: FakeElement | null = null;
  button = 0;
  metaKey = false;
  ctrlKey = false;
  shiftKey = false;
  altKey = false;
  relatedTarget: FakeElement | null = null;
  constructor(
    public type: string,
    public data?: string,
  ) {}
  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

export class FakeElement {
  attrs = new Map<string, string>();
  children: Node[] = [];
  parent: FakeElement | null = null;
  listeners = new Map<string, Listener[]>();
  /** A template's parsed content. */
  content: FakeElement | null = null;
  constructor(
    public tag: string,
    public doc: FakeDocument,
  ) {}

  // ── attributes ──
  getAttribute(n: string): string | null {
    return this.attrs.get(n) ?? null;
  }
  setAttribute(n: string, v: string): void {
    this.attrs.set(n, String(v));
  }
  removeAttribute(n: string): void {
    this.attrs.delete(n);
  }
  hasAttribute(n: string): boolean {
    return this.attrs.has(n);
  }
  get id(): string {
    return this.getAttribute("id") ?? "";
  }
  get className(): string {
    return this.getAttribute("class") ?? "";
  }
  set className(v: string) {
    this.setAttribute("class", v);
  }
  /** Whether it is editable text: its nearest contenteditable says so, "false" saying no. */
  get isContentEditable(): boolean {
    for (let n: FakeElement | null = this; n; n = n.parent) {
      const v = n.getAttribute("contenteditable");
      if (v !== null) return v !== "false";
    }
    return false;
  }
  get hidden(): boolean {
    return this.hasAttribute("hidden");
  }
  set hidden(v: boolean) {
    if (v) this.setAttribute("hidden", "");
    else this.removeAttribute("hidden");
  }
  /** A details' open, reflected as a browser's is. */
  get open(): boolean {
    return this.hasAttribute("open");
  }
  set open(v: boolean) {
    if (v) this.setAttribute("open", "");
    else this.removeAttribute("open");
  }
  get checked(): boolean {
    return this.hasAttribute("checked");
  }
  set checked(v: boolean) {
    if (v) this.setAttribute("checked", "");
    else this.removeAttribute("checked");
  }
  get href(): string {
    return this.getAttribute("href") ?? "";
  }
  set href(v: string) {
    this.setAttribute("href", v);
  }
  get action(): string {
    return this.getAttribute("action") ?? "";
  }
  set action(v: string) {
    this.setAttribute("action", v);
  }
  get method(): string {
    return this.getAttribute("method") ?? "get";
  }
  set method(v: string) {
    this.setAttribute("method", v);
  }
  get type(): string {
    return this.getAttribute("type") ?? "";
  }
  set type(v: string) {
    this.setAttribute("type", v);
  }
  get name(): string {
    return this.getAttribute("name") ?? "";
  }
  /** Reflects the attribute, as a browser's does: the server's disabled option, or a button the script disabled. */
  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }
  set disabled(v: boolean) {
    if (v) this.setAttribute("disabled", "");
    else this.removeAttribute("disabled");
  }
  /** A select's options. */
  get options(): FakeElement[] {
    return this.querySelectorAll("option");
  }
  /** A select's value is its selected option's (the first's when none is); an option's, its value or its text; a textarea's, its text until one is set. */
  get value(): string {
    if (this.tag === "select") {
      const o = this.options.find((x) => x.hasAttribute("selected")) ?? this.options[0];
      return o ? o.value : "";
    }
    return this.getAttribute("value") ?? (this.tag === "option" || this.tag === "textarea" ? this.textContent : "");
  }
  set value(v: string) {
    if (this.tag !== "select") return void this.setAttribute("value", v);
    for (const o of this.options) {
      if (o.value === v) o.setAttribute("selected", "");
      else o.removeAttribute("selected");
    }
  }
  get tabIndex(): number {
    const t = this.getAttribute("tabindex");
    return t === null ? (["a", "button", "input"].includes(this.tag) ? 0 : -1) : Number(t);
  }
  get dataset(): Record<string, string | undefined> {
    const el = this;
    const key = (p: string) => `data-${p.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
    return new Proxy({} as Record<string, string | undefined>, {
      get: (_, p) => (typeof p === "string" ? (el.getAttribute(key(p)) ?? undefined) : undefined),
      set: (_, p, v) => (el.setAttribute(key(String(p)), String(v)), true),
      has: (_, p) => typeof p === "string" && el.hasAttribute(key(p)),
    });
  }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    const write = (list: string[]) => this.setAttribute("class", list.join(" "));
    return {
      add: (...c: string[]) => write([...new Set([...names(), ...c])]),
      remove: (...c: string[]) => write(names().filter((n) => !c.includes(n))),
      contains: (c: string) => names().includes(c),
      toggle: (c: string, on?: boolean) => {
        const yes = on ?? !names().includes(c);
        write(yes ? [...new Set([...names(), c])] : names().filter((n) => n !== c));
        return yes;
      },
    };
  }
  /** Inline style, as the script sets it: read back, never laid out. */
  style: Record<string, string> = {};
  /** In the top layer (showPopover), matching :popover-open. */
  popoverOpen = false;
  showPopover(): void {
    this.popoverOpen = true;
  }
  hidePopover(): void {
    this.popoverOpen = false;
  }

  // ── the tree ──
  get childElementCount(): number {
    return this.children.filter((c) => c instanceof FakeElement).length;
  }
  get firstElementChild(): FakeElement | null {
    return (this.children.find((c) => c instanceof FakeElement) as FakeElement | undefined) ?? null;
  }
  get nextElementSibling(): FakeElement | null {
    const sibs = this.parent?.children ?? [];
    return (sibs.slice(sibs.indexOf(this) + 1).find((c) => c instanceof FakeElement) as FakeElement | undefined) ?? null;
  }
  get previousElementSibling(): FakeElement | null {
    const sibs = this.parent?.children ?? [];
    return (sibs.slice(0, sibs.indexOf(this)).findLast((c) => c instanceof FakeElement) as FakeElement | undefined) ?? null;
  }
  append(...nodes: (Node | string)[]): void {
    for (const n of nodes) {
      const node = typeof n === "string" ? new FakeText(n) : n;
      node.parent?.children.splice(node.parent.children.indexOf(node), 1);
      node.parent = this;
      this.children.push(node);
    }
  }
  prepend(...nodes: Node[]): void {
    for (const node of [...nodes].reverse()) {
      node.parent?.children.splice(node.parent.children.indexOf(node), 1);
      node.parent = this;
      this.children.unshift(node);
    }
  }
  /** `node` put right after this one, among its parent's children. */
  after(node: Node): void {
    const p = this.parent;
    if (!p) return;
    node.parent?.children.splice(node.parent.children.indexOf(node), 1);
    p.children.splice(p.children.indexOf(this) + 1, 0, node);
    node.parent = p;
  }
  /** `node` put right before `ref` among this one's children, or last when `ref` is null. */
  insertBefore(node: Node, ref: Node | null): void {
    if (ref === null || ref.parent !== this) return void this.append(node);
    node.parent?.children.splice(node.parent.children.indexOf(node), 1);
    this.children.splice(this.children.indexOf(ref), 0, node);
    node.parent = this;
  }
  get parentNode(): FakeElement | null {
    return this.parent;
  }
  /** Where a test says it is drawn: never laid out. */
  rect = { top: 0, height: 0 };
  getBoundingClientRect() {
    return { top: this.rect.top, height: this.rect.height, bottom: this.rect.top + this.rect.height, left: 0, right: 0, width: 0 };
  }
  replaceChildren(...nodes: Node[]): void {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.append(...nodes);
  }
  remove(): void {
    if (!this.parent) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  replaceWith(next: FakeElement): void {
    const p = this.parent;
    if (!p) return;
    next.parent?.children.splice(next.parent.children.indexOf(next), 1);
    p.children[p.children.indexOf(this)] = next;
    next.parent = p;
    this.parent = null;
  }
  contains(other: FakeElement | null): boolean {
    for (let n: FakeElement | null = other; n; n = n.parent) if (n === this) return true;
    return false;
  }
  get textContent(): string {
    return this.children.map((c) => (c instanceof FakeText ? c.text : c.textContent)).join("");
  }
  set textContent(v: string) {
    this.replaceChildren(new FakeText(String(v)));
  }
  get innerHTML(): string {
    return this.children.map(serialize).join("");
  }
  set innerHTML(html: string) {
    const nodes = parseHTML(html, this.doc);
    if (this.tag === "template") {
      this.content = new FakeElement("#fragment", this.doc);
      this.content.append(...nodes);
    } else this.replaceChildren(...nodes);
  }
  get outerHTML(): string {
    return serialize(this);
  }

  // ── selectors ──
  descendants(): FakeElement[] {
    return this.children.flatMap((c) => (c instanceof FakeElement ? [c, ...c.descendants()] : []));
  }
  matches(selector: string, scope?: FakeElement): boolean {
    return selector.split(",").some((s) => matchesComplex(this, s.trim(), scope ?? null));
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.descendants().filter((d) => d.matches(selector, this));
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  closest(selector: string): FakeElement | null {
    for (let n: FakeElement | null = this; n; n = n.parent) if (n.tag !== "#fragment" && n.matches(selector)) return n;
    return null;
  }

  // ── events and focus ──
  addEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  removeEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((x) => x !== fn));
  }
  focus(): void {
    this.doc.activeElement = this;
  }
  blur(): void {
    if (this.doc.activeElement === this) this.doc.activeElement = this.doc.body;
  }
  /** How many times a script pressed it (click()): heard by its own listeners and its ancestors', then the document's, as a real one bubbles. */
  clicks = 0;
  click(): void {
    this.clicks++;
    const e = Object.assign(new FakeEvent("click"), { target: this });
    for (let n: FakeElement | null = this; n; n = n.parent) for (const fn of n.listeners.get("click") ?? []) fn(e);
    for (const fn of this.doc.listeners.get("click") ?? []) fn(e);
  }
  /** An event at this element alone (a popover's toggle), heard by its own listeners. */
  fire(type: string, init: Record<string, unknown> = {}): void {
    const e = Object.assign(new FakeEvent(type), init, { target: this });
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
}

/** A form, so the script's `instanceof HTMLFormElement` holds. */
export class FakeFormElement extends FakeElement {
  get target(): string {
    return this.getAttribute("target") ?? "";
  }
}

/**
 * A form's fields as a browser's FormData reads them: each named input,
 * select and textarea in order, a box only while ticked, none disabled. It
 * iterates as [name, value] pairs, so `new URLSearchParams(new
 * FormData(form))` is the form's post, as in a browser.
 */
export class FakeFormData {
  private readonly pairs: [string, string][];
  constructor(form?: FakeElement) {
    this.pairs = (form?.querySelectorAll("input[name], select[name], textarea[name]") ?? [])
      .filter((c) => !c.disabled && !((c.type === "checkbox" || c.type === "radio") && !c.checked))
      .map((c) => [c.name, c.value]);
  }
  [Symbol.iterator](): Iterator<[string, string]> {
    return this.pairs[Symbol.iterator]();
  }
  get(name: string): string | null {
    return this.pairs.find(([n]) => n === name)?.[1] ?? null;
  }
}

const make = (tag: string, doc: FakeDocument): FakeElement => (tag === "form" ? new FakeFormElement(tag, doc) : new FakeElement(tag, doc));

function serialize(n: Node): string {
  if (n instanceof FakeText) return n.text;
  const attrs = [...n.attrs].map(([k, v]) => (v === "" ? ` ${k}` : ` ${k}="${escapeAttr(v)}"`)).join("");
  return VOID.has(n.tag) ? `<${n.tag}${attrs}>` : `<${n.tag}${attrs}>${n.children.map(serialize).join("")}</${n.tag}>`;
}

/** Simple, well-formed HTML as nodes: tags with quoted or bare attributes, text, void tags, and tags closed in themselves. */
export function parseHTML(html: string, doc: FakeDocument): Node[] {
  const root = new FakeElement("#fragment", doc);
  let at: FakeElement = root;
  // A tag closed in itself (`<use href="#v"/>`, as SVG writes one) holds nothing.
  const re = /<\/([a-z0-9]+)\s*>|<([a-z0-9]+)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/gi;
  for (const m of html.matchAll(re)) {
    if (m[1]) {
      at = at.parent ?? root;
    } else if (m[2]) {
      const el = make(m[2].toLowerCase(), doc);
      for (const a of m[3].matchAll(/([^\s=>/]+)(?:="([^"]*)")?/g)) el.attrs.set(a[1], unescape(a[2] ?? ""));
      at.append(el);
      if (!VOID.has(el.tag) && m[4] !== "/") at = el;
    } else if (m[5]) {
      at.append(new FakeText(unescape(m[5])));
    }
  }
  return [...root.children];
}

/** One compound selector: tag, #id, .class, [attr], [attr="v"], :not(compound), :scope. */
function matchesCompound(el: FakeElement, sel: string, scope: FakeElement | null): boolean {
  let rest = sel;
  const take = (re: RegExp) => {
    const m = re.exec(rest);
    if (m) rest = rest.slice(m[0].length);
    return m;
  };
  const tag = take(/^[a-z][a-z0-9]*/i);
  if (tag && el.tag !== tag[0].toLowerCase()) return false;
  while (rest.length > 0) {
    let m: RegExpExecArray | null;
    if ((m = take(/^#([\w-]+)/))) {
      if (el.id !== m[1]) return false;
    } else if ((m = take(/^\.([\w-]+)/))) {
      if (!el.classList.contains(m[1])) return false;
    } else if ((m = take(/^\[([\w-]+)(?:(\^?)="((?:[^"\\]|\\.)*)")?\]/))) {
      // A quoted value may hold CSS escapes, as CSS.escape writes them; ^= is a prefix.
      const value = m[3]?.replace(/\\(.)/g, "$1");
      const has = el.getAttribute(m[1]);
      if (has === null || (value !== undefined && (m[2] === "^" ? !has.startsWith(value) : has !== value))) return false;
    } else if ((m = take(/^:not\(([^)]*)\)/))) {
      if (matchesCompound(el, m[1], scope)) return false;
    } else if ((m = take(/^:scope/))) {
      if (el !== scope) return false;
    } else if ((m = take(/^:popover-open/))) {
      if (!el.popoverOpen) return false;
    } else throw new SyntaxError(`fake-dom: no selector ${rest}`);
  }
  return true;
}

/** A compound, or compounds joined by descendant (space) and child (>) combinators. */
function matchesComplex(el: FakeElement, sel: string, scope: FakeElement | null): boolean {
  const parts = sel.replace(/\s*>\s*/g, " > ").split(/\s+/).filter(Boolean);
  const walk = (node: FakeElement | null, i: number): boolean => {
    if (!node || !matchesCompound(node, parts[i], scope)) return false;
    if (i === 0) return true;
    if (parts[i - 1] === ">") return walk(node.parent, i - 2);
    for (let p = node.parent; p; p = p.parent) if (walk(p, i - 1)) return true;
    return false;
  };
  return walk(el, parts.length - 1);
}

export class FakeDocument {
  title = "";
  /** Whether the tab is shown: a test hides it, then dispatches visibilitychange. */
  visibilityState: "visible" | "hidden" = "visible";
  activeElement: FakeElement | null = null;
  listeners = new Map<string, Listener[]>();
  root: FakeElement;
  body: FakeElement;
  constructor(bodyHtml: string, bodyAttrs: Record<string, string>) {
    this.root = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    for (const [k, v] of Object.entries(bodyAttrs)) this.body.setAttribute(k, v);
    this.root.append(this.body);
    this.body.append(...parseHTML(bodyHtml, this));
    this.activeElement = this.body;
  }
  createElement(tag: string): FakeElement {
    return make(tag.toLowerCase(), this);
  }
  createTextNode(text: string): FakeText {
    return new FakeText(text);
  }
  get documentElement(): FakeElement {
    return this.root;
  }
  getElementById(id: string): FakeElement | null {
    return this.root.querySelector(`#${id}`);
  }
  querySelector(s: string): FakeElement | null {
    return this.root.querySelector(s);
  }
  querySelectorAll(s: string): FakeElement[] {
    return this.root.querySelectorAll(s);
  }
  addEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  /** An event the script sends itself (devhq:region), heard by the document's listeners. */
  dispatchEvent(e: { type: string }): boolean {
    for (const fn of this.listeners.get(e.type) ?? []) fn(e as unknown as FakeEvent);
    return true;
  }
  removeEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((x) => x !== fn));
  }
  contains(el: FakeElement | null): boolean {
    return this.root.contains(el);
  }
  /** An event at `target`, heard by the document's listeners, as a bubbling event would be. */
  dispatch(type: string, target: FakeElement, init: Partial<FakeEvent> = {}): FakeEvent {
    const e = Object.assign(new FakeEvent(type), init, { target });
    for (const fn of this.listeners.get(type) ?? []) fn(e);
    return e;
  }
}

/** The event stream's stand-in: the test says what arrives. */
export class FakeEventSource {
  static last: FakeEventSource | null = null;
  listeners = new Map<string, Listener[]>();
  constructor(public url: string) {
    FakeEventSource.last = this;
  }
  addEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  emit(type: string, data = ""): void {
    for (const fn of this.listeners.get(type) ?? []) fn(new FakeEvent(type, data));
  }
}

export interface Page {
  doc: FakeDocument;
  stream: FakeEventSource;
  /** Where the script sent the page (location.assign), in order. */
  assigned: string[];
  /** The page's address as it stands, after any history.replaceState the script made. */
  address(): string;
  /** Every fetch the script made, with the means to answer it. */
  fetches: { url: string; init: RequestInit | undefined; answer(res: Response): void; fail(err: Error): void }[];
  /** Run the timers whose time has come, `ms` from now. */
  advance(ms: number): void;
}

const script = (name: string): string => readFileSync(join(import.meta.dir, "..", "src", "web", "assets", name), "utf8");

/**
 * Load devhq.js into a page whose body is `bodyHtml`, at `search`. A page
 * drawn with `gen: null` has no live regions. `window` adds to what the
 * script finds on window. `body` adds to the
 * body's attributes. `scripts` are the files under src/web/assets/ it
 * runs, in order: devhq.js alone unless it says.
 */
export function loadPage(
  bodyHtml: string,
  o: { gen?: number | null; search?: string; pathname?: string; hash?: string; window?: Record<string, unknown>; body?: Record<string, string>; scripts?: readonly string[] } = {},
): Page {
  const doc = new FakeDocument(bodyHtml, { ...(o.gen === null ? {} : { "data-gen": String(o.gen ?? 0) }), ...o.body });
  // A page with no live regions opens no stream: its `stream` is then null.
  FakeEventSource.last = null;
  const fetches: Page["fetches"] = [];
  const timers: { at: number; fn: () => void; every: number | null; id: number }[] = [];
  let clock = 0;
  let nextId = 1;
  const schedule = (fn: () => void, ms: number, every: boolean) => {
    const id = nextId++;
    timers.push({ at: clock + Math.max(0, ms), fn, every: every ? Math.max(1, ms) : null, id });
    return id;
  };
  const cancel = (id: number) => {
    const i = timers.findIndex((t) => t.id === id);
    if (i >= 0) timers.splice(i, 1);
  };
  const fakeFetch = (url: string, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => fetches.push({ url, init, answer: resolve, fail: reject }));
  const assigned: string[] = [];
  const location = { search: o.search ?? "", pathname: o.pathname ?? "/", hash: o.hash ?? "", assign: (url: string) => void assigned.push(url) };
  // As a browser's: the address it is given becomes the page's, which what the script reads next (location.search) sees.
  const history = {
    replaceState: (_state: unknown, _title: string, url: string) => {
      const u = new URL(url, `http://devhq.test${location.pathname}${location.search}`);
      location.pathname = u.pathname;
      location.search = u.search;
      location.hash = u.hash;
    },
  };
  // The script's own window: what it sets on it (window.devhq) a test can read back.
  const window: Record<string, unknown> = o.window ?? {};
  if (!("EventSource" in window)) window.EventSource = FakeEventSource;
  const FakeDate = class extends Date {
    static now() {
      return clock;
    }
  };
  for (const name of o.scripts ?? ["devhq.js"]) {
    const run = new Function(
      "window", "document", "location", "history", "fetch", "EventSource", "setTimeout", "clearTimeout", "setInterval", "CSS", "HTMLFormElement", "FormData", "Date",
      script(name),
    );
    run(
      window,
      doc,
      location,
      history,
      fakeFetch,
      FakeEventSource,
      (fn: () => void, ms: number) => schedule(fn, ms, false),
      cancel,
      (fn: () => void, ms: number) => schedule(fn, ms, true),
      // CSS.escape as the browser's, for what a quoted value can hold: a quote or a backslash, escaped.
      { escape: (s: string) => s.replace(/["\\]/g, "\\$&") },
      FakeFormElement,
      FakeFormData,
      FakeDate,
    );
  }
  return {
    doc,
    assigned,
    address: () => `${location.pathname}${location.search}${location.hash}`,
    stream: FakeEventSource.last!,
    fetches,
    advance(ms) {
      const until = clock + ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        clock = due.at;
        if (due.every) due.at += due.every;
        else cancel(due.id);
        due.fn();
      }
      clock = until;
    },
  };
}

/** Let the script's promise chains run. */
export const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
