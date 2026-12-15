/**
 * Agent browser control (acme-197):
 * - the action argument contract shared by MCP, CLI, serve, and extension
 * - which tabs agents may use: localhost/LAN by default, other sites per
 *   `(tabId, origin)` grant, revoked on close, cross-origin navigation, and
 *   Stop; browser pages and the Web Store never
 * - the CDP driver (PR 4b) against a scripted `chrome.debugger` transport:
 *   trusted input that stops the moment an action is aborted, the agent's own
 *   Escape bracketed so it never trips the kill switch, refs from the accessibility tree with
 *   devhq's overlay left out (no ref to its own Stop), screenshots, and
 *   console/network capture sanitized as it is recorded
 * - the controller: never attaching before access is allowed, nothing running
 *   before the attach finishes, and letting go (promptly, even from a wedged
 *   page) on Stop, tab close, Chrome's detach, and the Side Panel
 * - the overlay's kill switches: real Stop and Escape only, never the agent's
 *   Escape; clicks aimed off the Stop pill; devhq's own UI never listed
 * - devhq serve relaying `tab.act` to the extension, refusing tabs it may not
 *   use before anything runs, and surfacing a user's Stop
 *
 * Real Chromium behavior (CDP input reaching a page, the overlay rendering)
 * is not exercised here: see the PR 4b report's caveats.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "path";
import {
  agentAccessDeniedMessage,
  agentAccessState,
  agentAccessStripView,
  followAgentNavigation,
  forgetAgentTab,
  isAgentOpen,
  normalizeAgentPolicy,
  originPermissionPattern,
  pruneAgentPolicy,
  setAgentAccess,
  type AgentAccessPolicy,
} from "../extension/src/agent-access";
import { createAgentControl, OVERLAY_REMOVAL_TIMEOUT_MS, type AgentControlDeps } from "../extension/src/agent-control";
import { AGENT_IDLE_FADE_MS, createAgentOverlay, glideDurationMs, isKillKey } from "../extension/src/agent-overlay";
import {
  AGENT_HANDLE,
  AGENT_STOP_BINDING,
  AGENT_WORLD,
  createAgentPage,
  installAgentPage,
  isInsideDevhqUi,
  landingPoint,
  scrollDelta,
  visibleCenter,
  type AgentPage,
} from "../extension/src/agent-page";
import {
  AgentActionError,
  CdpDriver,
  interactiveAxNodes,
  keyEventsFor,
  mergeDiagnostics,
  typingDelayMs,
  type AxNode,
  type CdpTransport,
} from "../extension/src/cdp-driver";
import { elementLabel, sensitiveFieldKind } from "../extension/src/dom-extract";
import type { ActionTarget, BrowserAction } from "../src/core/chrome-actions";
import type { ConsoleEntry, NetworkEntry, PageDiagnostics } from "../src/core/chrome-diagnostics";
import { startServer } from "../src/commands/ui";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import {
  agentTabAccess,
  BROWSER_ACTION_METHODS,
  isAgentHardBlockedUrl,
  isBrowserActionMethod,
  normalizeKey,
  parseBrowserAction,
  UNTRUSTED_PAGE_DATA_NOTICE,
} from "../src/core/chrome-actions";
import { ensureChromeToken } from "../src/core/chrome-token";
import { resetDbPath, setDbPath } from "../src/core/db";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { eventually, makeStandins, type Standins } from "./standins";

// ── The action contract ─────────────────────────────────────────────────────

describe("parseBrowserAction: one argument contract for every agent action", () => {
  const ok = (method: Parameters<typeof parseBrowserAction>[0], args: Record<string, unknown>) => {
    const parsed = parseBrowserAction(method, args);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.value;
  };
  const error = (method: Parameters<typeof parseBrowserAction>[0], args: Record<string, unknown>) => {
    const parsed = parseBrowserAction(method, args);
    if (parsed.ok) throw new Error(`expected ${method} ${JSON.stringify(args)} to be refused`);
    return parsed.error;
  };

  test("the five methods, and nothing else, are actions", () => {
    expect([...BROWSER_ACTION_METHODS]).toEqual(["browser_click", "browser_type", "browser_scroll", "browser_hover", "browser_press"]);
    expect(isBrowserActionMethod("browser_click")).toBe(true);
    expect(isBrowserActionMethod("browser_snapshot")).toBe(false);
    expect(isBrowserActionMethod(42)).toBe(false);
  });

  test("click takes one target (ref, selector, or a point), a button, and double_click", () => {
    expect(ok("browser_click", { ref: "e12" })).toEqual({
      tabId: null,
      action: { kind: "click", target: { ref: "e12" }, button: "left", doubleClick: false },
    });
    expect(ok("browser_click", { tab_id: 4, selector: " button.save ", button: "right", double_click: true })).toEqual({
      tabId: 4,
      action: { kind: "click", target: { selector: "button.save" }, button: "right", doubleClick: true },
    });
    expect(ok("browser_click", { x: 10.4, y: 20.6 }).action).toMatchObject({ target: { x: 10, y: 21 } });
    expect(error("browser_click", {})).toContain("needs a target");
    expect(error("browser_click", { ref: "e1", selector: "a" })).toContain("one target");
    expect(error("browser_click", { x: 3 })).toContain("both x and y");
    expect(error("browser_click", { x: -1, y: 3 })).toContain("non-negative");
    expect(error("browser_click", { ref: "button" })).toContain('like "e12"');
    expect(error("browser_click", { ref: "e0" })).toContain('like "e12"');
    expect(error("browser_click", { ref: "e1", button: "back" })).toContain('"left", "middle", or "right"');
    expect(error("browser_click", { ref: "e1", double_click: "yes" })).toContain("boolean");
    expect(error("browser_click", { ref: "e1", tab_id: -2 })).toContain("tab_id");
    expect(error("browser_click", { ref: "e1", doubleClick: true })).toBe('browser_click takes no argument "doubleClick".');
  });

  test("type needs text (or clear/submit) and may target the focused field", () => {
    expect(ok("browser_type", { text: "hi" }).action).toEqual({ kind: "type", target: null, text: "hi", clear: false, submit: false });
    expect(ok("browser_type", { ref: "e3", text: "", clear: true }).action).toMatchObject({ clear: true, text: "" });
    expect(ok("browser_type", { text: "", submit: true }).action).toMatchObject({ submit: true });
    expect(error("browser_type", { text: "" })).toContain("non-empty text");
    expect(error("browser_type", {})).toContain("needs text");
    expect(error("browser_type", { text: "x".repeat(10_001) })).toContain("at most");
  });

  test("scroll needs a direction, a target to reveal, or both; amount only with a direction", () => {
    expect(ok("browser_scroll", { direction: "down" }).action).toEqual({ kind: "scroll", target: null, direction: "down", amount: null });
    expect(ok("browser_scroll", { ref: "e9" }).action).toEqual({ kind: "scroll", target: { ref: "e9" }, direction: null, amount: null });
    expect(ok("browser_scroll", { selector: ".list", direction: "up", amount: 300.7 }).action).toMatchObject({ amount: 301 });
    expect(error("browser_scroll", {})).toContain("needs a direction");
    expect(error("browser_scroll", { direction: "sideways" })).toContain('"up", "down"');
    expect(error("browser_scroll", { ref: "e1", amount: 100 })).toContain("amount needs a direction");
    expect(error("browser_scroll", { direction: "down", amount: 0 })).toContain("positive");
  });

  test("hover needs a target; press normalizes key names and modifiers", () => {
    expect(ok("browser_hover", { selector: "nav .menu" }).action).toEqual({ kind: "hover", target: { selector: "nav .menu" } });
    expect(error("browser_hover", {})).toContain("needs a target");
    expect(ok("browser_press", { key: "esc", modifiers: ["ctrl", "Shift", "shift"] }).action).toEqual({
      kind: "press",
      target: null,
      key: "Escape",
      modifiers: ["Control", "Shift"],
    });
    expect(ok("browser_press", { key: "a" }).action).toMatchObject({ key: "a" });
    expect(error("browser_press", { key: "Hyper" })).toContain("needs a key");
    expect(error("browser_press", { key: "Enter", modifiers: ["Fn"] })).toContain("modifiers");
    expect(error("browser_press", { key: "Enter", modifiers: "Shift" })).toContain("list");
  });

  test("normalizeKey: characters pass through, names map to KeyboardEvent.key", () => {
    expect(normalizeKey("Enter")).toBe("Enter");
    expect(normalizeKey("return")).toBe("Enter");
    expect(normalizeKey("page_down")).toBe("PageDown");
    expect(normalizeKey("Arrow Down")).toBe("ArrowDown");
    expect(normalizeKey("space")).toBe(" ");
    expect(normalizeKey("F12")).toBe("F12");
    expect(normalizeKey("é")).toBe("é");
    expect(normalizeKey("Hyper")).toBeNull();
  });
});

// ── Which tabs agents may use ───────────────────────────────────────────────

describe("agent tab access: localhost/LAN by default, other sites per (tabId, origin) grant", () => {
  test("browser pages, local files, and the Chrome Web Store are never open to agents", () => {
    for (const url of [
      "chrome://extensions",
      "chrome-extension://abcdefghijklmnopabcdefghijklmnop/sidepanel.html",
      "edge://settings",
      "about:blank",
      "file:///etc/passwd",
      "https://chrome.google.com/webstore/detail/x",
      "https://chromewebstore.google.com/detail/y",
      "not a url",
    ]) {
      expect(isAgentHardBlockedUrl(url)).toBe(true);
      expect(agentTabAccess(url, url)).toBeNull();
    }
    expect(isAgentHardBlockedUrl("https://chrome.google.com/search")).toBe(false);
    expect(isAgentHardBlockedUrl("https://example.com/webstore")).toBe(false);
  });

  test("devhq serve's rule: local always, a public site only under a grant for exactly its origin", () => {
    expect(agentTabAccess("http://localhost:5173/x", null)).toBe("local");
    expect(agentTabAccess("http://192.168.0.10:8558/", null)).toBe("local");
    expect(agentTabAccess("https://example.com/a", null)).toBeNull();
    expect(agentTabAccess("https://example.com/a", "https://example.com")).toBe("granted");
    expect(agentTabAccess("https://EXAMPLE.com/b?q", "https://example.com")).toBe("granted");
    expect(agentTabAccess("http://example.com/a", "https://example.com")).toBeNull();
    expect(agentTabAccess("https://example.com:8443/a", "https://example.com")).toBeNull();
    expect(agentTabAccess("https://evil.example.com/a", "https://example.com")).toBeNull();
  });

  test("the extension's policy: grant, cross-origin navigation, tab close, Stop, and allow-again", () => {
    let policy: AgentAccessPolicy = {};
    const shop = "https://shop.example.com/cart";
    expect(agentAccessState(policy, 5, shop)).toBe("off");
    expect(agentAccessState(policy, 5, "http://localhost:3000/")).toBe("local");
    expect(agentAccessState(policy, 5, "chrome://settings")).toBe("unavailable");

    // Opt-in is per tab and per origin.
    policy = setAgentAccess(policy, 5, shop, true);
    expect(policy).toEqual({ 5: { origin: "https://shop.example.com", allowed: true } });
    expect(agentAccessState(policy, 5, "https://shop.example.com/checkout")).toBe("granted");
    expect(agentAccessState(policy, 6, shop)).toBe("off");
    expect(agentAccessState(policy, 5, "https://other.example.com/")).toBe("off");
    expect(isAgentOpen(agentAccessState(policy, 5, shop))).toBe(true);

    // Same-origin navigation keeps the grant; another origin forgets it for good.
    expect(followAgentNavigation(policy, 5, "https://shop.example.com/done")).toBe(policy);
    const moved = followAgentNavigation(policy, 5, "https://news.example.org/");
    expect(moved).toEqual({});
    expect(agentAccessState(moved, 5, shop)).toBe("off");

    // Closing the tab forgets it, whether one at a time or by pruning against open tabs.
    expect(forgetAgentTab(policy, 5)).toEqual({});
    expect(forgetAgentTab(policy, 99)).toBe(policy);
    expect(pruneAgentPolicy(policy, new Set([5]))).toBe(policy);
    expect(pruneAgentPolicy(policy, new Set([6]))).toEqual({});

    // Stop on a granted site closes it; Stop on a local tab blocks it until allowed again.
    expect(setAgentAccess(policy, 5, shop, false)).toEqual({});
    let local = setAgentAccess({}, 7, "http://localhost:8558/deck", false);
    expect(local).toEqual({ 7: { origin: "http://localhost:8558", allowed: false } });
    expect(agentAccessState(local, 7, "http://localhost:8558/other")).toBe("stopped");
    expect(isAgentOpen("stopped")).toBe(false);
    expect(agentAccessDeniedMessage("stopped")).toContain("User stopped agent control");
    expect(agentAccessDeniedMessage("off")).toContain("Allow agent on this site");
    // A local tab that moves to another local app starts fresh.
    expect(agentAccessState(followAgentNavigation(local, 7, "http://localhost:5173/"), 7, "http://localhost:5173/")).toBe("local");
    local = setAgentAccess(local, 7, "http://localhost:8558/deck", true);
    expect(local).toEqual({});

    // Browser pages can't be opened, whatever is asked.
    expect(setAgentAccess({}, 3, "chrome://extensions", true)).toEqual({});
  });

  test("stored policies are read defensively, and Chrome is asked for one origin, never <all_urls>", () => {
    expect(
      normalizeAgentPolicy({
        5: { origin: "https://shop.example.com", allowed: true },
        6: { origin: "https://Shop.example.com/path", allowed: true },
        7: { origin: "https://x.dev", allowed: "yes" },
        "-1": { origin: "https://x.dev", allowed: true },
        abc: { origin: "https://x.dev", allowed: true },
        8: null,
      }),
    ).toEqual({ 5: { origin: "https://shop.example.com", allowed: true } });
    expect(normalizeAgentPolicy(null)).toEqual({});
    expect(normalizeAgentPolicy([1, 2])).toEqual({});
    expect(originPermissionPattern("https://shop.example.com")).toBe("https://shop.example.com/*");
  });

  test("the Side Panel switch shows only on a non-local site or a stopped local tab", () => {
    expect(agentAccessStripView("local", "http://localhost:8558/")).toBeNull();
    expect(agentAccessStripView("unavailable", "chrome://extensions")).toBeNull();
    expect(agentAccessStripView(null, null)).toBeNull();
    expect(agentAccessStripView("off", "https://shop.example.com/cart")).toEqual({
      on: false,
      tone: "off",
      host: "shop.example.com",
      status: "agent off",
    });
    expect(agentAccessStripView("granted", "https://shop.example.com:8443/")).toMatchObject({ on: true, tone: "on", host: "shop.example.com:8443" });
    expect(agentAccessStripView("stopped", "http://localhost:8558/")).toMatchObject({ on: false, tone: "stopped" });
  });
});

// ── The CDP driver (PR 4b) ──────────────────────────────────────────────────

type Call = { method: string; params?: Record<string, any> };
type PageFake = Record<string, (el: string | null, ...args: any[]) => unknown>;

const OVERLAY_HOST = 99;
const STOP_BUTTON = 100;

/** A tab behind a scripted `chrome.debugger`: CDP answers, devhq's isolated world as plain functions, every call recorded. */
class FakeTab {
  calls: Call[] = [];
  /** Backend node IDs still in the page. */
  live = new Set<number>([10, 11, 12, OVERLAY_HOST, STOP_BUTTON]);
  hosts = [OVERLAY_HOST];
  ax: AxNode[] = [];
  /** Holds (or fails) a call before CDP answers it, to stage what happens meanwhile. */
  hold: ((call: Call) => Promise<void> | void) | null = null;
  page: PageFake = {
    page: () => ({ url: "http://localhost:3000/app", title: "App", viewport: { width: 800, height: 600, dpr: 2 }, headings: [], textPreview: "Hello" }),
    describe: (_el, roles: (string | null)[], ...els: string[]) =>
      els.map((id, i) => ({ tag: "button", role: roles[i], label: `node ${id.slice(5)}`, selector: `#${id}`, rect: { x: 0, y: 0, width: 10, height: 10 } })),
    approach: (el) => ({ point: { x: 50, y: 60 }, target: { tag: "button", label: `node ${el!.slice(5)}`, rect: { x: 40, y: 50, width: 20, height: 20 } }, described: "<button#save>", disabled: false, coveredBy: null }),
    watched: () => ({ keyPrevented: false, wheelPrevented: false, submitted: false }),
    value: () => ({ value: "typed" }),
    isEditable: () => false,
    isPageRoot: () => false,
    prepareTyping: () => ({ clearing: false }),
    preparePress: () => true,
    summary: () => ({ tag: "input", label: "Email", rect: { x: 0, y: 0, width: 10, height: 10 } }),
    query: (_el, selector: string) => (selector === "#save" ? "node-10" : selector === "[" ? "bad-selector" : null),
    elementAt: () => "node-11",
    focused: () => null,
    recorded: () => ({ url: "http://localhost:3000/app", capturing: false, startedAt: null, lateStart: false, console: [], network: [], dropped: { console: 0, network: 0 } }),
  };

  readonly transport: CdpTransport = {
    send: async (method, params) => {
      const call = { method, params };
      this.calls.push(call);
      await this.hold?.(call);
      return this.answer(method, params ?? {});
    },
  };

  private async answer(method: string, params: Record<string, any>): Promise<any> {
    switch (method) {
      case "Page.getFrameTree":
        return { frameTree: { frame: { id: "main", loaderId: "L1" } } };
      case "Page.addScriptToEvaluateOnNewDocument":
        return { identifier: "script-1" };
      case "Page.createIsolatedWorld":
        return { executionContextId: 7 };
      case "Runtime.callFunctionOn": {
        expect(params.executionContextId).toBe(7);
        const [m, el, ...rest] = params.arguments as { value?: any; objectId?: string }[];
        if (m.value === "hosts") return { result: { type: "object", subtype: "array", objectId: "hosts-list" } };
        const value = await this.page[m.value]?.(el.objectId ?? null, ...rest.map((a) => a.objectId ?? a.value));
        if (params.returnByValue) return { result: { value } };
        if (typeof value === "string" && value.startsWith("node-")) return { result: { type: "object", subtype: "node", objectId: value } };
        return { result: value === null || value === undefined ? { type: "object", subtype: "null", value: null } : { type: typeof value, value } };
      }
      case "Runtime.getProperties":
        return { result: [...this.hosts.map((id, i) => ({ name: String(i), value: { objectId: `node-${id}` } })), { name: "length", value: { value: 1 } }] };
      case "DOM.describeNode":
        return { node: { backendNodeId: Number(String(params.objectId).slice(5)) } };
      case "DOM.resolveNode":
        if (!this.live.has(params.backendNodeId)) throw new Error("No node with given id found");
        return { object: { objectId: `node-${params.backendNodeId}` } };
      case "Accessibility.getFullAXTree":
        return { nodes: this.ax };
      case "Page.captureScreenshot":
        return { data: "iVBORw0KGgo=" };
      default:
        return {};
    }
  }

  /** The handle methods devhq's world was asked for, in order. */
  worldCalls(): string[] {
    return this.calls.filter((c) => c.method === "Runtime.callFunctionOn").map((c) => c.params!.arguments[0].value);
  }

  /** CDP's report of the page's own context in the main frame, which the driver reads the console of. */
  pageContext(id = 3) {
    return { context: { id, name: "", auxData: { frameId: "main", isDefault: true } } };
  }
}

/** A page with one Save button and devhq's overlay holding its Stop button, as Chrome's accessibility tree reports it. */
const AX_PAGE: AxNode[] = [
  { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2", "5", "6", "7", "8"], backendDOMNodeId: 1 },
  { nodeId: "2", role: { value: "generic" }, parentId: "1", childIds: ["3", "4"], backendDOMNodeId: 2 },
  { nodeId: "3", role: { value: "button" }, name: { value: "Save" }, parentId: "2", backendDOMNodeId: 10 },
  { nodeId: "4", role: { value: "StaticText" }, name: { value: "Welcome" }, parentId: "2" },
  { nodeId: "5", role: { value: "generic" }, parentId: "1", childIds: ["9"], backendDOMNodeId: OVERLAY_HOST },
  { nodeId: "9", role: { value: "button" }, name: { value: "Stop Esc" }, parentId: "5", backendDOMNodeId: STOP_BUTTON },
  { nodeId: "6", role: { value: "link" }, name: { value: "Hidden" }, parentId: "1", ignored: true, backendDOMNodeId: 13 },
  { nodeId: "7", role: { value: "generic" }, parentId: "1", properties: [{ name: "focusable", value: { value: true } }], backendDOMNodeId: 11 },
  { nodeId: "8", role: { value: "textbox" }, name: { value: "Email" }, parentId: "1", backendDOMNodeId: 12 },
];

async function startedDriver(tab: FakeTab, onStop: () => void = () => {}): Promise<CdpDriver> {
  const driver = new CdpDriver(tab.transport, { worldSource: "/* agent-world.js */", onStop, now: () => 1_000_000, sleep: async () => {} });
  await driver.start();
  return driver;
}

const click = (target: ActionTarget): BrowserAction => ({ kind: "click", target, button: "left", doubleClick: false });

describe("CDP driver: trusted input, accessibility refs, screenshots, sanitized capture", () => {
  test("starting enables the domains, adds the Stop binding, and runs devhq's world on this page and every later one", async () => {
    const tab = new FakeTab();
    await startedDriver(tab);
    expect(tab.calls.map((c) => c.method)).toEqual([
      "Page.enable",
      "Page.getFrameTree",
      "Runtime.enable",
      "Log.enable",
      "Network.enable",
      "Runtime.addBinding",
      "Page.addScriptToEvaluateOnNewDocument",
      "Page.createIsolatedWorld",
      "Runtime.evaluate",
    ]);
    expect(tab.calls[5].params).toEqual({ name: AGENT_STOP_BINDING, executionContextName: AGENT_WORLD });
    expect(tab.calls[6].params).toEqual({ source: "/* agent-world.js */", worldName: AGENT_WORLD });
    expect(tab.calls[8].params).toEqual({ expression: "/* agent-world.js */", contextId: 7 });
  });

  test("keys: typing carries text, shortcuts and named keys don't, modifiers become CDP's bits", () => {
    expect(keyEventsFor("a", [])).toEqual([
      { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 0, text: "a", unmodifiedText: "a" },
      { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 0 },
    ]);
    expect(keyEventsFor("a", ["Shift"])[0]).toMatchObject({ type: "keyDown", key: "A", text: "A", modifiers: 8 });
    expect(keyEventsFor("a", ["Control"])[0]).toEqual({ type: "rawKeyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
    expect(keyEventsFor("Enter", [])[0]).toMatchObject({ type: "keyDown", text: "\r", windowsVirtualKeyCode: 13 });
    expect(keyEventsFor("Escape", [])[0]).toEqual({ type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27, modifiers: 0 });
    expect(keyEventsFor("Tab", ["Shift"])[0]).toMatchObject({ type: "rawKeyDown", key: "Tab", modifiers: 8 });
    expect(keyEventsFor(" ", [])[0]).toMatchObject({ type: "keyDown", code: "Space", text: " ", windowsVirtualKeyCode: 32 });
    expect(keyEventsFor("7", ["Alt", "Meta"])[0]).toMatchObject({ type: "rawKeyDown", code: "Digit7", modifiers: 5 });
  });

  test("the accessibility tree's controls become candidates in document order; devhq's overlay and ignored nodes never do", () => {
    expect(interactiveAxNodes(AX_PAGE, new Set([OVERLAY_HOST]))).toEqual([
      { backendNodeId: 10, role: "button" },
      { backendNodeId: 11, role: null },
      { backendNodeId: 12, role: "textbox" },
    ]);
    // Without the exclusion the Stop button would be a control like any other: that is the bug the exclusion fixes.
    expect(interactiveAxNodes(AX_PAGE, new Set()).map((n) => n.backendNodeId)).toContain(STOP_BUTTON);
    expect(interactiveAxNodes(AX_PAGE, new Set([OVERLAY_HOST]), 1)).toHaveLength(1);
  });

  test("a snapshot hands out refs for the page's controls only: never one for devhq's own Stop, asked of devhq's world", async () => {
    const tab = new FakeTab();
    tab.ax = AX_PAGE;
    const driver = await startedDriver(tab);
    const snap = await driver.snapshot(5, true);
    expect(snap).toMatchObject({ tabId: 5, url: "http://localhost:3000/app", title: "App", viewport: { width: 800, height: 600, dpr: 2 }, textPreview: "Hello" });
    expect(snap.interactive.map((e) => [e.ref, e.selector, e.role])).toEqual([
      ["e1", "#node-10", "button"],
      ["e2", "#node-11", null],
      ["e3", "#node-12", "textbox"],
    ]);
    expect(JSON.stringify(snap)).not.toContain(`node-${STOP_BUTTON}`);
    // The overlay's host came from devhq's world (by reference), before the tree was read.
    const order = tab.calls.map((c) => c.method);
    expect(order.indexOf("Runtime.getProperties")).toBeLessThan(order.indexOf("Accessibility.getFullAXTree"));
    expect(tab.calls.some((c) => c.method === "DOM.resolveNode" && c.params!.backendNodeId === STOP_BUTTON)).toBe(false);
    expect(tab.calls.filter((c) => c.method === "DOM.resolveNode").every((c) => c.params!.executionContextId === 7)).toBe(true);
    expect(tab.calls.at(-1)).toEqual({ method: "Runtime.releaseObjectGroup", params: { objectGroup: "devhq-agent" } });
    // An agent pointing at a ref the snapshot never gave (the Stop button's would have been e2) gets nothing to click.
    await expect(driver.act(click({ ref: "e9" }), "agent", new AbortController().signal)).rejects.toMatchObject({ code: "REF_NOT_FOUND" });
  });

  test("a click is real mouse input at the target's point, with no kill-switch bracket around it", async () => {
    const tab = new FakeTab();
    tab.ax = AX_PAGE;
    const driver = await startedDriver(tab);
    await driver.snapshot(5, true);
    tab.calls = [];
    const result = await driver.act({ kind: "click", target: { ref: "e1" }, button: "left", doubleClick: true }, "Claude · fix-login", new AbortController().signal);
    expect(result).toEqual({ action: "click", target: { ref: "e1", tag: "button", label: "node 10", rect: { x: 40, y: 50, width: 20, height: 20 } } });
    const sequence = tab.calls
      .filter((c) => c.method === "Input.dispatchMouseEvent" || c.method === "Runtime.callFunctionOn")
      .map((c) => (c.method === "Input.dispatchMouseEvent" ? `${c.params!.type}:${c.params!.clickCount ?? ""}` : c.params!.arguments[0].value));
    expect(sequence).toEqual([
      "activate",
      "approach",
      "glideTo",
      "ripple",
      "mouseMoved:",
      "mousePressed:1",
      "mouseReleased:1",
      "mousePressed:2",
      "mouseReleased:2",
    ]);
    // Aimed off the Stop pill: the page's approach was told this is a click.
    const approach = tab.calls.find((c) => c.method === "Runtime.callFunctionOn" && c.params!.arguments[0].value === "approach")!;
    expect(approach.params!.arguments.at(-1)).toEqual({ value: true });
    const pressed = tab.calls.find((c) => c.params?.type === "mousePressed")!.params!;
    expect(pressed).toMatchObject({ x: 50, y: 60, button: "left", buttons: 1 });
  });

  test("the agent's own Escape, and only that key, is bracketed with agentKey, so it never trips the person's kill switch", async () => {
    const tab = new FakeTab();
    const driver = await startedDriver(tab);
    tab.calls = [];
    const result = await driver.act({ kind: "press", target: null, key: "Escape", modifiers: [] }, "agent", new AbortController().signal);
    expect(result).toEqual({ action: "press", defaultPrevented: false, emulated: null });
    const around = tab.calls
      .filter((c) => c.method === "Input.dispatchKeyEvent" || (c.method === "Runtime.callFunctionOn" && c.params!.arguments[0].value === "agentKey"))
      .map((c) => (c.method === "Input.dispatchKeyEvent" ? `${c.params!.type}:${c.params!.key}` : `agentKey(${c.params!.arguments[2].value})`));
    expect(around).toEqual(["agentKey(true)", "rawKeyDown:Escape", "keyUp:Escape", "agentKey(false)"]);
    tab.calls = [];
    await driver.act({ kind: "press", target: null, key: "Enter", modifiers: [] }, "agent", new AbortController().signal);
    expect(tab.worldCalls()).not.toContain("agentKey");
  });

  test("typing sends each character as a real keystroke, clears with a real Backspace, and reports a submit", async () => {
    const tab = new FakeTab();
    tab.page.focused = () => "node-12";
    tab.page.prepareTyping = (_el, clear) => ({ clearing: clear });
    tab.page.watched = () => ({ keyPrevented: false, wheelPrevented: false, submitted: true });
    const driver = await startedDriver(tab);
    tab.calls = [];
    const result = await driver.act({ kind: "type", target: null, text: "hi\n", clear: true, submit: true }, "agent", new AbortController().signal);
    expect(result).toMatchObject({ action: "type", value: "typed", submitted: true, target: { ref: null, tag: "button" } });
    const keys = tab.calls.filter((c) => c.method === "Input.dispatchKeyEvent" && c.params!.type !== "keyUp").map((c) => c.params!.key);
    expect(keys).toEqual(["Backspace", "h", "i", "Enter", "Enter"]);
    expect(tab.worldCalls()).toContain("commitTyping");
  });

  test("the page's refusals keep their codes: payment fields, disabled targets, bad selectors, gone elements", async () => {
    const tab = new FakeTab();
    tab.ax = AX_PAGE;
    const driver = await startedDriver(tab);
    await driver.snapshot(5, true);
    const signal = new AbortController().signal;
    tab.page.prepareTyping = () => ({ refused: { code: "SENSITIVE_FIELD", message: "Refusing to type into a payment card field." } });
    await expect(driver.act({ kind: "type", target: { ref: "e3" }, text: "4242", clear: false, submit: false }, "agent", signal)).rejects.toMatchObject({ code: "SENSITIVE_FIELD" });
    expect(tab.calls.some((c) => c.method === "Input.dispatchKeyEvent")).toBe(false);
    // browser_press must also refuse payment fields (both targeted and already focused) before any key event is dispatched.
    tab.page.preparePress = () => ({ refused: { code: "SENSITIVE_FIELD", message: "Refusing to enter input into a payment card field." } });
    await expect(driver.act({ kind: "press", target: { ref: "e3" }, key: "4", modifiers: [] }, "agent", signal)).rejects.toMatchObject({ code: "SENSITIVE_FIELD" });
    tab.page.focused = () => "node-12";
    await expect(driver.act({ kind: "press", target: null, key: "4", modifiers: [] }, "agent", signal)).rejects.toMatchObject({ code: "SENSITIVE_FIELD" });
    expect(tab.calls.some((c) => c.method === "Input.dispatchKeyEvent")).toBe(false);
    tab.page.preparePress = () => true;
    tab.page.focused = () => null;
    tab.page.approach = () => ({ point: { x: 1, y: 1 }, target: { tag: "button", label: "Pay", rect: { x: 0, y: 0, width: 1, height: 1 } }, described: "<button#pay>", disabled: true, coveredBy: null });
    await expect(driver.act(click({ ref: "e1" }), "agent", signal)).rejects.toEqual(new AgentActionError("TARGET_DISABLED", "<button#pay> is disabled."));
    await expect(driver.act(click({ selector: "[" }), "agent", signal)).rejects.toMatchObject({ code: "BAD_SELECTOR" });
    await expect(driver.act(click({ selector: ".missing" }), "agent", signal)).rejects.toMatchObject({ code: "TARGET_NOT_FOUND" });
    tab.live.delete(10);
    await expect(driver.act(click({ ref: "e1" }), "agent", signal)).rejects.toEqual(new AgentActionError("STALE_REF", "Element e1 has left the page. Take a new browser_snapshot."));
    // A navigation clears every ref.
    driver.handleEvent("Page.frameNavigated", { frame: { id: "main", loaderId: "L2" } });
    await expect(driver.act(click({ ref: "e3" }), "agent", signal)).rejects.toMatchObject({ code: "REF_NOT_FOUND" });
  });

  test("a selector target names its snapshot ref; a covered target is clicked as a person would, with a warning", async () => {
    const tab = new FakeTab();
    tab.ax = AX_PAGE;
    const driver = await startedDriver(tab);
    await driver.snapshot(5, true);
    tab.page.approach = () => ({ point: { x: 5, y: 5 }, target: { tag: "button", label: "Save", rect: { x: 0, y: 0, width: 9, height: 9 } }, described: "<button#save>", disabled: false, coveredBy: "<div.modal-backdrop>" });
    const result = await driver.act(click({ selector: "#save" }), "agent", new AbortController().signal);
    expect(result.target?.ref).toBe("e1");
    expect(result.warning).toContain("<div.modal-backdrop> covers the target's center");
  });

  test("the person's Stop aborts the action in flight: USER_STOPPED, and no input after it", async () => {
    const tab = new FakeTab();
    tab.ax = AX_PAGE;
    const driver = await startedDriver(tab);
    await driver.snapshot(5, true);
    const ctrl = new AbortController();
    let releaseGlide!: () => void;
    tab.page.glideTo = () => new Promise<void>((resolve) => (releaseGlide = resolve));
    const acting = driver.act(click({ ref: "e1" }), "agent", ctrl.signal);
    await Bun.sleep(5);
    ctrl.abort();
    releaseGlide();
    await expect(acting).rejects.toMatchObject({ code: "USER_STOPPED" });
    expect(tab.calls.some((c) => c.method === "Input.dispatchMouseEvent")).toBe(false);
  });

  test("Stop from devhq's own world reaches onStop; the same binding name from any other context does nothing", async () => {
    const tab = new FakeTab();
    let stops = 0;
    const driver = await startedDriver(tab, () => stops++);
    driver.handleEvent("Runtime.bindingCalled", { name: AGENT_STOP_BINDING, executionContextId: 3, payload: "stop" });
    driver.handleEvent("Runtime.bindingCalled", { name: "somethingElse", executionContextId: 7 });
    expect(stops).toBe(0);
    driver.handleEvent("Runtime.bindingCalled", { name: AGENT_STOP_BINDING, executionContextId: 7, payload: "stop" });
    expect(stops).toBe(1);
    // After a navigation the new page's world takes over, by name and frame.
    driver.handleEvent("Runtime.executionContextsCleared", {});
    driver.handleEvent("Runtime.executionContextCreated", { context: { id: 21, name: AGENT_WORLD, auxData: { frameId: "main", isDefault: false } } });
    driver.handleEvent("Runtime.bindingCalled", { name: AGENT_STOP_BINDING, executionContextId: 7 });
    driver.handleEvent("Runtime.bindingCalled", { name: AGENT_STOP_BINDING, executionContextId: 21 });
    expect(stops).toBe(2);
  });

  test("once an action is aborted, not one more input event is sent", async () => {
    const tab = new FakeTab();
    tab.ax = AX_PAGE;
    const driver = await startedDriver(tab);
    await driver.snapshot(5, true);
    let resume!: () => void;
    tab.hold = (c) => (c.method === "Input.dispatchMouseEvent" && c.params!.type === "mouseMoved" ? new Promise<void>((r) => (resume = r)) : undefined);
    const ctrl = new AbortController();
    const acting = driver.act({ kind: "click", target: { ref: "e1" }, button: "left", doubleClick: true }, "agent", ctrl.signal);
    await Bun.sleep(5);
    ctrl.abort();
    resume();
    await expect(acting).rejects.toMatchObject({ code: "USER_STOPPED" });
    await Bun.sleep(5);
    // The event already on its way finishes; neither press of the double click follows it.
    expect(tab.calls.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params!.type)).toEqual(["mouseMoved"]);
  });

  test("a page navigating under a read is PAGE_NAVIGATED, for snapshots, diagnostics, and screenshots alike", async () => {
    const tab = new FakeTab();
    tab.ax = AX_PAGE;
    const driver = await startedDriver(tab);
    const failing = (method: string, message: string) => (tab.hold = (c) => (c.method === method ? Promise.reject(new Error(message)) : undefined));
    failing("Accessibility.getFullAXTree", "Cannot find context with specified id");
    await expect(driver.snapshot(5, true)).rejects.toMatchObject({ code: "PAGE_NAVIGATED" });
    failing("Runtime.callFunctionOn", "Execution context was destroyed.");
    await expect(driver.diagnostics(null, { console: 0, network: 0 })).rejects.toMatchObject({ code: "PAGE_NAVIGATED" });
    failing("Accessibility.getFullAXTree", "Internal error");
    await expect(driver.snapshot(5, true)).rejects.toMatchObject({ code: "ACTION_FAILED", message: "Internal error" });
    // A capture that straddles a navigation may hold either page's pixels: refused.
    let resume!: () => void;
    tab.hold = (c) => (c.method === "Page.captureScreenshot" ? new Promise<void>((r) => (resume = r)) : undefined);
    const shot = driver.screenshot();
    await Bun.sleep(5);
    driver.handleEvent("Page.frameNavigated", { frame: { id: "main", loaderId: "L9" } });
    resume();
    await expect(shot).rejects.toMatchObject({ code: "PAGE_NAVIGATED" });
  });

  test("screenshots are CDP captures of exactly this tab, as a PNG data URL", async () => {
    const tab = new FakeTab();
    const driver = await startedDriver(tab);
    expect(await driver.screenshot()).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(tab.calls.at(-1)).toEqual({ method: "Page.captureScreenshot", params: { format: "png" } });
  });

  test("console and network capture: the page's own context only, secrets redacted as recorded, cancelled requests not failures", async () => {
    const tab = new FakeTab();
    const driver = await startedDriver(tab);
    driver.handleEvent("Runtime.executionContextCreated", tab.pageContext(3));
    const at = 1_000_500;
    driver.handleEvent("Runtime.consoleAPICalled", { type: "error", executionContextId: 3, timestamp: at, args: [{ type: "string", value: "GET /api?token=abc123 failed" }], stackTrace: { callFrames: [{ functionName: "load", url: "http://localhost:3000/app.js", lineNumber: 9, columnNumber: 4 }] } });
    driver.handleEvent("Runtime.consoleAPICalled", { type: "error", executionContextId: 3, timestamp: at + 1, args: [{ type: "string", value: "GET /api?token=abc123 failed" }], stackTrace: { callFrames: [{ functionName: "load", url: "http://localhost:3000/app.js", lineNumber: 9, columnNumber: 4 }] } });
    driver.handleEvent("Runtime.consoleAPICalled", { type: "log", executionContextId: 3, timestamp: at, args: [{ type: "string", value: "just info" }] });
    driver.handleEvent("Runtime.consoleAPICalled", { type: "error", executionContextId: 7, timestamp: at, args: [{ type: "string", value: "devhq's own world" }] });
    driver.handleEvent("Runtime.exceptionThrown", { timestamp: at + 2, exceptionDetails: { executionContextId: 3, text: "Uncaught (in promise)", exception: { description: "Error: Bearer abcdefgh12345678 rejected" } } });
    driver.handleEvent("Log.entryAdded", { entry: { level: "warning", text: "slow", timestamp: at + 3 } });
    const request = (requestId: string, url: string) => driver.handleEvent("Network.requestWillBeSent", { requestId, loaderId: "L1", wallTime: (at + 4) / 1000, timestamp: 10, type: "Fetch", request: { url, method: "post" } });
    request("r1", "http://localhost:3000/api/login?password=hunter2");
    driver.handleEvent("Network.responseReceived", { requestId: "r1", response: { status: 401, statusText: "Unauthorized" } });
    driver.handleEvent("Network.loadingFinished", { requestId: "r1", timestamp: 10.25 });
    request("r2", "http://localhost:3000/api/poll");
    driver.handleEvent("Network.loadingFailed", { requestId: "r2", timestamp: 10.5, canceled: true, errorText: "net::ERR_ABORTED" });
    request("r3", "data:image/png;base64,AAAA");

    const diag = await driver.diagnostics(null, { console: 0, network: 0 });
    expect(diag.capturing).toBe(true);
    expect(diag.lateStart).toBe(true);
    expect(diag.console.map((e) => [e.level, e.message, e.count])).toEqual([
      ["error", "GET /api?token=[REDACTED] failed", 2],
      ["rejection", "Error: Bearer [REDACTED] rejected", undefined],
      ["warn", "slow", undefined],
    ]);
    expect(diag.console[0]).toMatchObject({ source: "http://localhost:3000/app.js", line: 10, col: 5 });
    expect(diag.console[0].stack).toContain("at load (http://localhost:3000/app.js:10:5)");
    expect(diag.network.map((e) => [e.transport, e.method, e.url, e.status, e.failed, e.durationMs])).toEqual([
      ["fetch", "POST", "http://localhost:3000/api/login?password=[REDACTED]", 401, true, 250],
      ["fetch", "POST", "http://localhost:3000/api/poll", 0, false, 500],
    ]);
    expect(JSON.stringify(diag)).not.toMatch(/hunter2|abc123|abcdefgh12345678|just info|devhq's own world/);

    // Clearing empties that buffer only; a navigation starts both over, captured from the page's start.
    expect((await driver.diagnostics("console", { console: 0, network: 0 })).console).toHaveLength(3);
    expect((await driver.diagnostics(null, { console: 0, network: 0 })).console).toHaveLength(0);
    driver.handleEvent("Page.frameNavigated", { frame: { id: "main", loaderId: "L2" } });
    const fresh = await driver.diagnostics(null, { console: 0, network: 0 });
    expect(fresh).toMatchObject({ lateStart: false, console: [], network: [], startedAt: 1_000_000 });
  });

  test("a page loaded before devhq attached keeps the recorder's earlier entries; later ones come from CDP, numbered in time order", () => {
    const entry = (id: number, ts: number, message: string): ConsoleEntry => ({ id, ts, level: "error", message });
    const req = (id: number, ts: number, url: string): NetworkEntry => ({ id, ts, transport: "fetch", method: "GET", url, status: 500, durationMs: 5, failed: true });
    const recorded: PageDiagnostics = {
      url: "http://localhost/",
      capturing: true,
      startedAt: 100,
      lateStart: false,
      console: [entry(1, 150, "boot error"), entry(2, 250, "agent was off"), entry(3, 650, "recorder after attach")],
      network: [req(1, 160, "/boot"), req(2, 700, "/dup")],
      dropped: { console: 1, network: 0 },
    };
    const captured = { console: [entry(40, 150, "replayed boot error"), entry(41, 700, "after attach")], network: [req(42, 700, "/dup")], dropped: { console: 0, network: 2 } };
    const view = mergeDiagnostics({ url: "http://localhost/", captured, since: 600, fromStart: false, recorded, floors: { console: 200, network: 0 } });
    expect(view.console.map((e) => [e.id, e.message])).toEqual([
      [1, "agent was off"],
      [2, "after attach"],
    ]);
    expect(view.network.map((e) => [e.id, e.url])).toEqual([
      [1, "/boot"],
      [2, "/dup"],
    ]);
    expect(view).toMatchObject({ capturing: true, startedAt: 100, lateStart: false, dropped: { console: 1, network: 2 } });
    // No recorder there: Chrome's replayed console is the only history, and the page's start is missing.
    const alone = mergeDiagnostics({ url: "x", captured, since: 600, fromStart: false, recorded: null, floors: { console: 0, network: 0 } });
    expect(alone.console.map((e) => e.message)).toEqual(["replayed boot error", "after attach"]);
    expect(alone).toMatchObject({ lateStart: true, startedAt: 600 });
    // A page loaded while attached: CDP has it all, and the recorder is not consulted.
    const whole = mergeDiagnostics({ url: "x", captured, since: 100, fromStart: true, recorded, floors: { console: 0, network: 0 } });
    expect(whole.console.map((e) => e.message)).toEqual(["replayed boot error", "after attach"]);
    expect(whole.lateStart).toBe(false);
  });
});

// ── The controller ──────────────────────────────────────────────────────────

function controlHarness(opts: { allowed?: () => boolean; worldSource?: () => Promise<string>; prepare?: (tab: FakeTab) => void } = {}) {
  const tabs = new Map<number, FakeTab>();
  const events: string[] = [];
  let now = 5_000;
  const deps: AgentControlDeps = {
    async assertAllowed(tabId) {
      events.push(`check:${tabId}`);
      if (opts.allowed && !opts.allowed()) throw new AgentActionError("TAB_NOT_ALLOWED", "not open to agents");
    },
    async attach(tabId) {
      events.push(`attach:${tabId}`);
      const tab = new FakeTab();
      tab.ax = AX_PAGE;
      opts.prepare?.(tab);
      tabs.set(tabId, tab);
      return tab.transport;
    },
    async detach(tabId) {
      events.push(`detach:${tabId}`);
    },
    worldSource: opts.worldSource ?? (async () => "/* world */"),
    userStopped: (tabId) => events.push(`userStopped:${tabId}`),
    clearOverlay: async (tabId) => void events.push(`clear:${tabId}`),
    now: () => now,
  };
  return { control: createAgentControl(deps), tabs, events, advance: (ms: number) => (now += ms) };
}

describe("agent control: access before attaching, one pair of hands, letting go", () => {
  test("chrome.debugger is never attached to a tab agents may not use", async () => {
    let allowed = false;
    const { control, events } = controlHarness({ allowed: () => allowed });
    await expect(control.snapshot(4, true)).rejects.toMatchObject({ code: "TAB_NOT_ALLOWED" });
    await expect(control.act(4, click({ ref: "e1" }), "agent")).rejects.toMatchObject({ code: "TAB_NOT_ALLOWED" });
    await expect(control.diagnostics(4, null)).rejects.toMatchObject({ code: "TAB_NOT_ALLOWED" });
    expect(events).toEqual(["check:4", "check:4", "check:4"]);
    expect(control.isAttached(4)).toBe(false);
    allowed = true;
    await control.snapshot(4, true);
    expect(events.slice(3)).toEqual(["check:4", "attach:4"]);
    await control.release(4);
  });

  test("concurrent calls share one attach, and a tab's actions run one at a time", async () => {
    const { control, events, tabs } = controlHarness();
    await Promise.all([control.snapshot(4, true), control.snapshot(4, true)]);
    expect(events.filter((e) => e.startsWith("attach"))).toEqual(["attach:4"]);
    const tab = tabs.get(4)!;
    const order: string[] = [];
    let releaseFirst!: () => void;
    tab.page.glideTo = () => {
      order.push("glide");
      return order.length === 1 ? new Promise<void>((resolve) => (releaseFirst = resolve)) : Promise.resolve();
    };
    const first = control.act(4, click({ ref: "e1" }), "agent").then(() => order.push("first done"));
    const second = control.act(4, click({ ref: "e3" }), "agent").then(() => order.push("second done"));
    await Bun.sleep(5);
    expect(order).toEqual(["glide"]);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(["glide", "first done", "glide", "second done"]);
    await control.release(4);
  });

  test("the person's Stop on the page aborts the action in flight, refuses the queued one, takes the overlay off, and detaches", async () => {
    const { control, events, tabs } = controlHarness();
    await control.snapshot(4, true);
    const tab = tabs.get(4)!;
    tab.page.glideTo = () => new Promise<void>(() => {});
    const inflight = control.act(4, click({ ref: "e1" }), "agent");
    const queued = control.act(4, click({ ref: "e3" }), "agent");
    await Bun.sleep(5);
    tab.calls = [];
    // What the overlay's Stop (or a real Escape) does: the binding in devhq's world fires.
    control.cdpEvent(4, "Runtime.bindingCalled", { name: AGENT_STOP_BINDING, executionContextId: 7 });
    const settled = await Promise.allSettled([inflight, queued]);
    expect(settled.map((r) => (r.status === "rejected" ? (r.reason as AgentActionError).code : "fulfilled"))).toEqual(["USER_STOPPED", "USER_STOPPED"]);
    await Bun.sleep(5);
    expect(events).toContain("userStopped:4");
    expect(events.at(-1)).toBe("detach:4");
    expect(tab.worldCalls()).toContain("remove");
    expect(tab.calls.some((c) => c.method === "Page.removeScriptToEvaluateOnNewDocument")).toBe(true);
    expect(control.isAttached(4)).toBe(false);
  });

  test("the Side Panel's off and a closed tab detach; Chrome's own detach forgets the session, its Cancel counting as Stop", async () => {
    const { control, events, tabs } = controlHarness();
    await control.snapshot(1, true);
    await control.release(1);
    expect(events.slice(-1)).toEqual(["detach:1"]);

    await control.snapshot(2, true);
    tabs.get(2)!.page.glideTo = () => new Promise<void>(() => {});
    const cut = control.act(2, click({ ref: "e1" }), "agent");
    await Bun.sleep(5);
    control.tabClosed(2);
    // A closed tab is not the person's Stop: the agent hears the tab is gone.
    await expect(cut).rejects.toMatchObject({ code: "TAB_NOT_FOUND" });
    await Bun.sleep(5);
    expect(events.slice(-1)).toEqual(["detach:2"]);

    await control.snapshot(3, true);
    control.detached(3, "target_closed");
    expect(control.isAttached(3)).toBe(false);
    expect(events).not.toContain("userStopped:3");
    // Already detached by Chrome: nothing to detach, and the next call checks access and attaches again.
    expect(events).not.toContain("detach:3");
    await control.snapshot(3, true);
    expect(events.slice(-2)).toEqual(["check:3", "attach:3"]);
    control.detached(3, "canceled_by_user");
    // Chrome detached already, so the overlay comes off without the debugger, and access is revoked like Stop.
    expect(events.slice(-2)).toEqual(["clear:3", "userStopped:3"]);
    expect(events.filter((e) => e === "detach:3")).toEqual([]);
  });

  test("nothing runs before the attach finishes; a release during it refuses what is queued and still detaches", async () => {
    let finishEnable!: () => void;
    const { control, events, tabs } = controlHarness({
      prepare: (tab) => (tab.hold = (c) => (c.method === "Page.enable" ? new Promise<void>((r) => (finishEnable = r)) : undefined)),
    });
    const shot = control.screenshot(4);
    const snap = control.snapshot(4, true);
    await Bun.sleep(5);
    expect(control.isAttached(4)).toBe(true);
    const releasing = control.release(4);
    expect(control.isAttached(4)).toBe(false);
    finishEnable();
    const settled = await Promise.allSettled([shot, snap]);
    expect(settled.map((r) => (r.status === "rejected" ? (r.reason as AgentActionError).code : "fulfilled"))).toEqual(["USER_STOPPED", "USER_STOPPED"]);
    await releasing;
    await Bun.sleep(5);
    expect(tabs.get(4)!.calls.some((c) => c.method === "Page.captureScreenshot" || c.method === "Accessibility.getFullAXTree")).toBe(false);
    expect(events).toEqual(["check:4", "attach:4", "detach:4"]);
  });

  test("a read that a Stop lands on is withheld, even once Chrome has answered it", async () => {
    let finishCapture!: () => void;
    const { control, tabs } = controlHarness();
    await control.snapshot(4, true);
    tabs.get(4)!.hold = (c) => (c.method === "Page.captureScreenshot" ? new Promise<void>((r) => (finishCapture = r)) : undefined);
    const shot = control.screenshot(4);
    await Bun.sleep(5);
    const releasing = control.release(4);
    finishCapture();
    await expect(shot).rejects.toMatchObject({ code: "USER_STOPPED" });
    await releasing;
  });

  test("the bundle loads before attaching: a failed load never leaves a debugger attached, and the next call tries again", async () => {
    let fail = true;
    const { control, events } = controlHarness({
      worldSource: async () => {
        if (fail) throw new Error("agent-world.js: HTTP 404");
        return "/* world */";
      },
    });
    await expect(control.snapshot(4, true)).rejects.toMatchObject({ code: "ATTACH_FAILED", message: expect.stringContaining("HTTP 404") });
    expect(events).toEqual([]);
    expect(control.isAttached(4)).toBe(false);
    fail = false;
    await control.snapshot(4, true);
    expect(events).toEqual(["check:4", "attach:4"]);
    await control.release(4);
  });

  test("Chrome's Cancel while devhq is still starting revokes access like Stop, with nothing left attached", async () => {
    let finishEnable!: () => void;
    const { control, events } = controlHarness({
      prepare: (tab) => (tab.hold = (c) => (c.method === "Page.enable" ? new Promise<void>((r) => (finishEnable = r)) : undefined)),
    });
    const snap = control.snapshot(4, true);
    await Bun.sleep(5);
    control.detached(4, "canceled_by_user");
    finishEnable();
    await expect(snap).rejects.toMatchObject({ code: "USER_STOPPED" });
    await Bun.sleep(5);
    expect(events).toEqual(["check:4", "attach:4", "clear:4", "userStopped:4"]);
    expect(control.isAttached(4)).toBe(false);
  });

  test("a page that won't answer can't hold up a Stop: the debugger detaches within the overlay-removal limit", async () => {
    const { control, events, tabs } = controlHarness();
    await control.snapshot(4, true);
    tabs.get(4)!.hold = (c) => (c.method === "Runtime.callFunctionOn" ? new Promise<void>(() => {}) : undefined);
    const started = Date.now();
    await control.release(4);
    expect(events.at(-1)).toBe("detach:4");
    expect(Date.now() - started).toBeLessThan(OVERLAY_REMOVAL_TIMEOUT_MS + 500);
  });

  test("what the page logged while the agent was off never reaches it once it is allowed back", async () => {
    const { control, tabs, advance } = controlHarness();
    await control.snapshot(4, true);
    const tab = tabs.get(4)!;
    control.cdpEvent(4, "Runtime.executionContextCreated", tab.pageContext(3));
    control.cdpEvent(4, "Runtime.consoleAPICalled", { type: "error", executionContextId: 3, timestamp: 5_100, args: [{ type: "string", value: "while off" }] });
    advance(1_000);
    control.reopened(4);
    control.cdpEvent(4, "Runtime.consoleAPICalled", { type: "error", executionContextId: 3, timestamp: 6_500, args: [{ type: "string", value: "after" }] });
    expect((await control.diagnostics(4, null)).console.map((e) => e.message)).toEqual(["after"]);
    // Clearing raises that buffer's floor, so Chrome's replay on a later attach can't bring it back.
    advance(1_000);
    await control.diagnostics(4, "console");
    control.cdpEvent(4, "Runtime.consoleAPICalled", { type: "error", executionContextId: 3, timestamp: 6_600, args: [{ type: "string", value: "replayed" }] });
    expect((await control.diagnostics(4, null)).console).toEqual([]);
    await control.release(4);
  });

  test("pacing: brisk typing and pointer glides, an idle glow that outlasts an agent's think time", () => {
    expect(typingDelayMs(0)).toBe(0);
    expect(typingDelayMs(5)).toBe(24);
    expect(typingDelayMs(600)).toBe(1);
    expect(typingDelayMs(5000)).toBe(0);
    expect(glideDurationMs(0)).toBe(200);
    expect(glideDurationMs(400)).toBe(330);
    expect(glideDurationMs(5000)).toBe(560);
    expect(scrollDelta("down", null, { width: 1000, height: 500 })).toEqual({ left: 0, top: 400 });
    expect(scrollDelta("left", 120, { width: 1000, height: 500 })).toEqual({ left: -120, top: 0 });
    expect(visibleCenter({ x: -40, y: 100, width: 100, height: 40 }, { width: 800, height: 600 })).toEqual({ x: 30, y: 120 });
  });
});

// ── The overlay's kill switches ─────────────────────────────────────────────

/** Just enough DOM for the overlay: a shadow root whose parts are recorded stubs, and a window's key listeners. */
function overlayDom() {
  const part = () => ({
    dataset: {} as Record<string, string>,
    style: { setProperty() {} },
    textContent: "",
    offsetWidth: 120,
    listeners: {} as Record<string, (e: unknown) => void>,
    addEventListener(type: string, fn: (e: unknown) => void) {
      this.listeners[type] = fn;
    },
    rect: {} as Record<string, number>,
    getBoundingClientRect() {
      return this.rect;
    },
    appendChild() {},
  });
  const parts: Record<string, ReturnType<typeof part>> = {};
  const host = { id: "", style: { cssText: "" }, isConnected: false, attachShadow: () => ({ innerHTML: "", querySelector: (sel: string) => (parts[sel] ??= part()) }), remove() {
    this.isConnected = false;
  } };
  const body = { appendChild: (h: typeof host) => void (h.isConnected = true) };
  const keyListeners: ((e: unknown) => void)[] = [];
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  const win = {
    innerWidth: 800,
    innerHeight: 600,
    matchMedia: () => ({ matches: true }),
    setTimeout: (fn: () => void) => (timers.set(nextTimer, fn), nextTimer++),
    clearTimeout: (id: number) => void timers.delete(id),
    addEventListener: (_type: string, fn: (e: unknown) => void) => keyListeners.push(fn),
    removeEventListener: (_type: string, fn: (e: unknown) => void) => keyListeners.splice(keyListeners.indexOf(fn), 1),
  };
  const doc = { createElement: () => host, body, documentElement: body };
  /** Fire every pending timer: time enough has passed. */
  const elapse = () => {
    for (const [id, fn] of [...timers]) {
      timers.delete(id);
      fn();
    }
  };
  return { doc: doc as unknown as Document, win: win as unknown as Window, parts, host, keyListeners, elapse };
}

const keyEvent = (key: string, isTrusted: boolean) => {
  const e = { key, isTrusted, prevented: false, preventDefault() {
    e.prevented = true;
  }, stopImmediatePropagation() {}, stopPropagation() {} };
  return e;
};

describe("agent overlay: the person's Stop and Escape halt control; the agent's own input never does", () => {
  test("isKillKey: a real Escape, unless the agent is pressing it", () => {
    expect(isKillKey({ key: "Escape", isTrusted: true }, false)).toBe(true);
    expect(isKillKey({ key: "Escape", isTrusted: true }, true)).toBe(false);
    expect(isKillKey({ key: "Escape", isTrusted: false }, false)).toBe(false);
    expect(isKillKey({ key: "Enter", isTrusted: true }, false)).toBe(false);
  });

  test("Stop always stops; Escape stops unless it is the agent's own; neither does once the overlay fades or leaves the page", () => {
    const { doc, win, parts, host, keyListeners, elapse } = overlayDom();
    let stops = 0;
    const overlay = createAgentOverlay(doc, win, () => stops++);
    const press = (key: string, trusted = true) => keyListeners.forEach((fn) => fn(keyEvent(key, trusted)));
    const clickStop = (isTrusted: boolean) => parts[".stop"].listeners.click({ isTrusted, preventDefault() {}, stopPropagation() {} });

    press("Escape");
    expect(stops).toBe(0);
    overlay.activate("Claude · fix-login");
    expect(overlay.host).toBe(host as unknown as HTMLElement);
    expect(host.isConnected).toBe(true);
    press("Escape", false);
    clickStop(false);
    expect(stops).toBe(0);

    // While the agent presses Escape, that key is not the kill switch; the person's Stop still is.
    overlay.agentKey(true);
    press("Escape");
    expect(stops).toBe(0);
    clickStop(true);
    expect(stops).toBe(1);
    overlay.agentKey(false);
    press("Escape");
    expect(stops).toBe(2);

    // Taken off the page from outside (after Chrome detached), it leaves Escape to the page.
    host.isConnected = false;
    press("Escape");
    expect(stops).toBe(2);
    host.isConnected = true;

    // Idle long enough, it fades by itself: no glow, no kill key, even if no one ever tells it to.
    elapse();
    expect(overlay.active).toBe(false);
    press("Escape");
    expect(stops).toBe(2);

    // Showing it again arms the fade by itself, with no other call to keep it up.
    overlay.activate("Claude · fix-login");
    expect(overlay.active).toBe(true);
    elapse();
    expect(overlay.active).toBe(false);
    overlay.remove();
    expect(host.isConnected).toBe(false);
    expect(keyListeners).toHaveLength(0);
    expect(AGENT_IDLE_FADE_MS).toBeGreaterThanOrEqual(5_000);
  });

  test("clicks are aimed off the Stop pill, and refused where it covers the whole target", () => {
    const viewport = { width: 800, height: 600 };
    const pill = { x: 284, y: 524, width: 232, height: 72 };
    expect(landingPoint({ x: 0, y: 0, width: 100, height: 40 }, pill, viewport)).toEqual({ x: 50, y: 20 });
    expect(landingPoint({ x: 0, y: 0, width: 100, height: 40 }, null, viewport)).toEqual({ x: 50, y: 20 });
    // A full-width chat bar under the pill: aimed beside it.
    expect(landingPoint({ x: 0, y: 540, width: 800, height: 48 }, pill, viewport)).toEqual({ x: 142, y: 564 });
    // A button the pill covers entirely: nowhere to aim.
    expect(landingPoint({ x: 350, y: 550, width: 100, height: 30 }, pill, viewport)).toBeNull();

    const { doc, win, parts } = overlayDom();
    const page = createAgentPage(Object.assign(doc, { querySelectorAll: () => [], elementsFromPoint: () => [] }), win, () => {});
    parts[".pill"].rect = { left: 300, top: 540, width: 200, height: 40 };
    const send = {
      isConnected: true,
      tagName: "BUTTON",
      id: "send",
      className: "",
      textContent: "Send",
      labels: null,
      getAttribute: () => null,
      matches: () => false,
      contains: () => false,
      getBoundingClientRect: () => ({ left: 350, top: 550, width: 100, height: 30, right: 450, bottom: 580 }),
      scrollIntoView() {},
    } as unknown as Element;
    expect(page.approach(send, null, "Element e7", true)).toMatchObject({ point: { x: 400, y: 565 } });
    page.activate(null, "agent");
    expect(page.approach(send, null, "Element e7", true)).toEqual({
      refused: { code: "TARGET_COVERED", message: "Element e7 is under devhq's Stop pill. Scroll it up out from under the pill, then try again." },
    });
    expect(page.approach(send, { x: 400, y: 560 }, "The element at (400, 560)", true)).toMatchObject({ refused: { code: "TARGET_COVERED" } });
    // Hovering there presses nothing.
    expect(page.approach(send, null, "Element e7", false)).toMatchObject({ point: { x: 400, y: 565 } });
  });

  test("removing the overlay clears devhq's handle, so a later attach on the same page builds one with its Escape listener", () => {
    const { doc, win, keyListeners } = overlayDom();
    const world: Record<string, unknown> = {};
    const page = Object.assign(doc, { querySelectorAll: () => [] });
    installAgentPage(world, page, win);
    const first = world[AGENT_HANDLE] as AgentPage;
    expect(keyListeners).toHaveLength(1);
    installAgentPage(world, page, win);
    expect(world[AGENT_HANDLE]).toBe(first);
    first.remove(null);
    expect(world[AGENT_HANDLE]).toBeUndefined();
    expect(keyListeners).toHaveLength(0);
    // Chrome reuses the named world, so the next attach finds no handle and installs a whole new overlay.
    installAgentPage(world, page, win);
    const second = world[AGENT_HANDLE] as AgentPage;
    expect(second).not.toBe(first);
    expect(keyListeners).toHaveLength(1);
    let stopped = 0;
    world[AGENT_STOP_BINDING] = () => stopped++;
    second.activate(null, "agent");
    keyListeners[0](keyEvent("Escape", true));
    expect(stopped).toBe(1);
  });

  test("devhq's world reports its own UI for a snapshot to leave out, and refuses what it must", () => {
    const { doc, win } = overlayDom();
    const page = createAgentPage(Object.assign(doc, { querySelectorAll: () => [] }), win, () => {});
    expect(page.hosts(null)).toEqual([]);
    page.activate(null, "agent");
    expect(page.hosts(null)).toHaveLength(1);
    const detached = { isConnected: false } as unknown as Element;
    expect(page.approach(detached, null, "Element e4", true)).toEqual({ refused: { code: "STALE_REF", message: "Element e4 has left the page. Take a new browser_snapshot." } });
  });

  test("controls inside devhq's own closed shadow roots are never listed, whatever the page renames their host to", () => {
    const shadow = (marked: boolean, host: Element) => ({ host, querySelector: (sel: string) => (marked && sel === "[data-devhq-ui]" ? ({} as Element) : null) });
    const pageDoc = {};
    const inPageShadow = { getRootNode: () => shadow(false, { getRootNode: () => pageDoc } as unknown as Element) } as unknown as Element;
    const canvasHost = { id: "renamed-by-page", getRootNode: () => pageDoc } as unknown as Element;
    const inCanvas = { id: "", getRootNode: () => shadow(true, canvasHost) } as unknown as Element;
    const pageWidgetInCanvas = { getRootNode: () => shadow(false, inCanvas) } as unknown as Element;
    expect(isInsideDevhqUi({ getRootNode: () => pageDoc } as unknown as Element)).toBe(false);
    expect(isInsideDevhqUi(inPageShadow)).toBe(false);
    expect(isInsideDevhqUi(inCanvas)).toBe(true);
    expect(isInsideDevhqUi(pageWidgetInCanvas)).toBe(true);
    const { doc, win } = overlayDom();
    const page = createAgentPage(Object.assign(doc, { querySelectorAll: () => [] }), win, () => {});
    expect(page.describe(null, ["button"], inCanvas)).toEqual([null]);
  });
});

// ── Snapshot refs, labels, and sensitive fields ─────────────────────────────

interface FakeElOpts {
  tag: string;
  id: string;
  attrs?: Record<string, string>;
  text?: string;
  rect?: { x: number; y: number; width: number; height: number };
  interactive?: boolean;
  disabled?: boolean;
  value?: string;
  scroll?: { scrollHeight: number; clientHeight: number; overflowY: string };
  connected?: boolean;
}

/** Just enough of an element for the snapshot's walk: matching, layout, attributes, and an id selector. */
class FakeEl {
  readonly tagName: string;
  readonly id: string;
  textContent: string;
  value: string;
  isConnected: boolean;
  labels = null;
  scrollWidth = 0;
  clientWidth = 0;
  scrollHeight: number;
  clientHeight: number;
  overflowY: string;
  ownerDocument!: FakeDoc;
  constructor(private readonly o: FakeElOpts) {
    this.tagName = o.tag.toUpperCase();
    this.id = o.id;
    this.textContent = o.text ?? "";
    this.value = o.value ?? "";
    this.isConnected = o.connected ?? true;
    this.scrollHeight = o.scroll?.scrollHeight ?? 0;
    this.clientHeight = o.scroll?.clientHeight ?? 0;
    this.overflowY = o.scroll?.overflowY ?? "visible";
  }
  getAttribute(n: string): string | null {
    return this.o.attrs?.[n] ?? null;
  }
  matches(sel: string): boolean {
    return sel === ":disabled" ? Boolean(this.o.disabled) : Boolean(this.o.interactive);
  }
  getBoundingClientRect() {
    const r = this.o.rect ?? { x: 0, y: 0, width: 40, height: 20 };
    return { left: r.x, top: r.y, width: r.width, height: r.height };
  }
  getRootNode() {
    return this.ownerDocument;
  }
}

class FakeDoc {
  constructor(readonly els: FakeEl[]) {
    for (const el of els) el.ownerDocument = this;
  }
  body = { getElementsByTagName: () => this.els };
  getElementById(id: string) {
    return this.els.find((e) => e.id === id) ?? null;
  }
  querySelectorAll(sel: string) {
    return this.els.filter((e) => `#${e.id}` === sel);
  }
}

const fakeWin = { getComputedStyle: (el: FakeEl) => ({ overflowY: el.overflowY, overflowX: "visible" }) } as unknown as Window;

describe("snapshot elements, labels, and sensitive fields", () => {
  test("a snapshot describes the controls the accessibility tree picked, skips empty boxes and devhq's UI, and never reads a password back", () => {
    const doc = new FakeDoc([
      new FakeEl({ tag: "button", id: "save", text: " Save  changes ", interactive: true, rect: { x: 10, y: 20, width: 90, height: 30 } }),
      new FakeEl({ tag: "div", id: "__devhq-agent-root", interactive: true }),
      new FakeEl({ tag: "input", id: "email", attrs: { type: "email", placeholder: "Email" }, value: "a@b.co", interactive: true }),
      new FakeEl({ tag: "input", id: "pw", attrs: { type: "password", "aria-label": "Password" }, value: "hunter2", interactive: true }),
      new FakeEl({ tag: "input", id: "card", attrs: { autocomplete: "cc-number", name: "card" }, value: "4242424242424242", interactive: true }),
      new FakeEl({ tag: "a", id: "hidden-link", text: "Gone", interactive: true, rect: { x: 0, y: 0, width: 0, height: 0 } }),
      new FakeEl({ tag: "button", id: "off", text: "Pay", interactive: true, disabled: true }),
      new FakeEl({ tag: "div", id: "focusable-div", text: "Not a control" }),
    ]);
    // The overlay is built (never shown) when devhq's world starts: it needs createElement and a window to listen on.
    const dom = overlayDom();
    const page = createAgentPage(Object.assign(doc, { createElement: dom.doc.createElement }) as unknown as Document, Object.assign(dom.win, fakeWin), () => {});
    const els = doc.els as unknown as Element[];
    const roles = ["button", "generic-host", "textbox", "textbox", "textbox", "link", "button", null];
    const listed = page.describe(null, roles, ...els);
    expect(listed.map((e) => e?.selector ?? null)).toEqual(["#save", null, "#email", "#pw", "#card", null, "#off", null]);
    expect(listed[0]).toEqual({ tag: "button", role: "button", label: "Save changes", selector: "#save", rect: { x: 10, y: 20, width: 90, height: 30 } });
    expect(listed[2]).toMatchObject({ label: "Email", type: "email", value: "a@b.co" });
    expect(listed[3]).toMatchObject({ label: "Password", type: "password", redacted: true });
    expect(listed[3]).not.toHaveProperty("value");
    expect(listed[4]).toMatchObject({ redacted: true });
    expect(JSON.stringify(listed)).not.toContain("hunter2");
    expect(JSON.stringify(listed)).not.toContain("4242");
    expect(listed[6]).toMatchObject({ disabled: true });
  });

  test("password and payment fields are recognized by type, autocomplete, or name", () => {
    const field = (tag: string, attrs: Record<string, string>) => ({ tagName: tag.toUpperCase(), getAttribute: (n: string) => attrs[n] ?? null });
    expect(sensitiveFieldKind(field("input", { type: "password" }))).toBe("password");
    expect(sensitiveFieldKind(field("input", { type: "PASSWORD" }))).toBe("password");
    expect(sensitiveFieldKind(field("input", { autocomplete: "billing cc-number" }))).toBe("payment");
    expect(sensitiveFieldKind(field("input", { autocomplete: "cc-csc" }))).toBe("payment");
    expect(sensitiveFieldKind(field("input", { name: "cardNumber" }))).toBe("payment");
    expect(sensitiveFieldKind(field("input", { id: "cvv" }))).toBe("payment");
    expect(sensitiveFieldKind(field("input", { name: "email" }))).toBeNull();
    expect(sensitiveFieldKind(field("input", { name: "discover-more" }))).toBeNull();
    expect(sensitiveFieldKind(field("div", { type: "password" }))).toBeNull();
  });

  test("preparePress refuses printable, edit, paste, and targeted key presses on payment fields while allowing Escape/Tab off focus", () => {
    const email = new FakeEl({ tag: "input", id: "email", attrs: { type: "email" }, interactive: true });
    const card = new FakeEl({ tag: "input", id: "card", attrs: { autocomplete: "cc-number", name: "cardNumber" }, interactive: true });
    let focusedEl: FakeEl | null = null;
    (email as unknown as { focus: () => void }).focus = () => { focusedEl = email; };
    (card as unknown as { focus: () => void }).focus = () => { focusedEl = card; };
    const doc = new FakeDoc([email, card]);
    const dom = overlayDom();
    const page = createAgentPage(
      Object.assign(doc, {
        createElement: dom.doc.createElement,
        get activeElement() { return focusedEl; },
      }) as unknown as Document,
      Object.assign(dom.win, fakeWin),
      () => {},
    );
    const cardEl = card as unknown as Element;
    const emailEl = email as unknown as Element;

    expect(page.preparePress(cardEl, false, "4", [])).toMatchObject({ refused: { code: "SENSITIVE_FIELD" } });
    expect(page.preparePress(cardEl, true, "4", [])).toMatchObject({ refused: { code: "SENSITIVE_FIELD" } });
    expect(focusedEl).toBeNull();
    expect(page.preparePress(cardEl, false, "v", ["Control"])).toMatchObject({ refused: { code: "SENSITIVE_FIELD" } });
    expect(page.preparePress(cardEl, false, "Backspace", [])).toMatchObject({ refused: { code: "SENSITIVE_FIELD" } });
    expect(page.preparePress(cardEl, true, "Tab", [])).toMatchObject({ refused: { code: "SENSITIVE_FIELD" } });
    // Escape and Tab/Shift+Tab on an already-focused payment field are permitted to leave focus.
    expect(page.preparePress(cardEl, false, "Escape", [])).toBe(true);
    expect(page.preparePress(cardEl, false, "Tab", ["Shift"])).toBe(true);
    // Normal input fields work and receive focus when targeted.
    expect(page.preparePress(emailEl, true, "a", [])).toBe(true);
    expect(focusedEl).toBe(email);
  });

  test("labels prefer aria-label, then labelledby, then placeholder, and never a field's own value", () => {
    const doc = new FakeDoc([
      new FakeEl({ tag: "span", id: "lbl", text: "Search  products" }),
      new FakeEl({ tag: "input", id: "q", attrs: { "aria-labelledby": "lbl" } }),
      new FakeEl({ tag: "textarea", id: "note", text: "secret draft", attrs: { name: "note" } }),
      new FakeEl({ tag: "button", id: "go", text: "Go", attrs: { "aria-label": "Run search" } }),
    ]);
    const [, q, note, go] = doc.els as unknown as Element[];
    expect(elementLabel(q)).toBe("Search products");
    expect(elementLabel(note)).toBe("note");
    expect(elementLabel(go)).toBe("Run search");
  });
});

// ── devhq serve relaying actions to the extension ───────────────────────────

const EXT_ORIGIN = "chrome-extension://cccccccccccccccccccccccccccccccc";

let savedDevhqHome: string | undefined;
let standins: Standins;
let web: WebContext;
let server: ReturnType<typeof startServer> | null = null;
let token: string;

describe("devhq serve: agent actions over /chrome/rpc", () => {
  beforeEach(() => {
    savedDevhqHome = process.env.DEVHQ_HOME;
    const home = tmpDir();
    process.env.DEVHQ_HOME = home;
    setDbPath(join(home, ".devhq", "devhq.db"));
    setUserConfigPath(join(home, ".devhq", "config.yaml"));
    setLogPath(join(home, ".devhq", "logs"));
    token = ensureChromeToken();
    standins = makeStandins({
      hc: { terminals: [{ address: "t1", argv: ["env", "--", "claude"], cwd: "/ws/app/a", status: { state: "idle", app: "claude-code" } }] },
    });
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    web = webContext({
      backends: { hc, tmux: { ...hc, id: "tmux", attach: undefined } },
      openTranscripts: () => null,
      tidy: { doctor: () => [] },
      supervising: true,
      regions: regionsNow,
    });
  });

  afterEach(() => {
    server?.stop(true);
    server = null;
    web.stop();
    resetDbPath();
    resetUserConfigPath();
    resetLogPath();
    if (savedDevhqHome === undefined) delete process.env.DEVHQ_HOME;
    else process.env.DEVHQ_HOME = savedDevhqHome;
    cleanupTmpDirs();
  });

  test("relays parsed actions, refuses tabs agents may not use before anything runs, and surfaces a user's Stop", async () => {
    server = startServer(0, "127.0.0.1", () => web);
    const base = `http://127.0.0.1:${server.port}`;
    const ext = new WebSocket(`ws://127.0.0.1:${server.port}/chrome/ws`, { headers: { Origin: EXT_ORIGIN } } as unknown as string[]);
    await new Promise<void>((resolve, reject) => {
      ext.addEventListener("open", () => resolve(), { once: true });
      ext.addEventListener("error", () => reject(new Error("ws failed")), { once: true });
    });

    const now = Date.now();
    const tab = (tabId: number, url: string, agentGrantOrigin?: string) => ({
      tabId,
      windowId: 1,
      url,
      title: `Tab ${tabId}`,
      active: tabId === 7,
      updatedAt: now,
      ...(agentGrantOrigin ? { agentGrantOrigin } : {}),
    });
    let tabs = [
      tab(7, "http://localhost:5173/settings"),
      tab(8, "https://shop.example.com/cart", "https://shop.example.com"),
      tab(9, "https://other.example.org/", "https://shop.example.com"),
      tab(10, "chrome://extensions/", "chrome://extensions"),
      tab(11, "https://chromewebstore.google.com/detail/x", "https://chromewebstore.google.com"),
    ];

    const requests: { method: string; params: Record<string, any> }[] = [];
    let actReply: (params: Record<string, any>) => Record<string, unknown> = () => ({ ok: true, result: {} });
    let welcomed = false;
    ext.addEventListener("message", (ev) => {
      const m = JSON.parse(String(ev.data)) as Record<string, any>;
      if (m.type === "welcome") welcomed = true;
      if (m.type !== "rpc.request") return;
      requests.push({ method: m.method, params: m.params });
      const reply = (body: Record<string, unknown>) => ext.send(JSON.stringify({ type: "rpc.response", id: m.id, ...body }));
      if (m.method === "tabs.list") reply({ ok: true, result: { tabs } });
      else if (m.method === "tab.act") reply(actReply(m.params));
      else if (m.method === "tab.snapshot") {
        reply({
          ok: true,
          result: {
            tabId: m.params.tabId,
            url: tabs.find((t) => t.tabId === m.params.tabId)?.url,
            title: "Cart",
            viewport: { width: 1280, height: 800, dpr: 1 },
            headings: [],
            interactive: [{ ref: "e1", tag: "button", role: null, label: "Checkout", selector: "#checkout", rect: { x: 0, y: 0, width: 80, height: 30 } }],
            textPreview: "Cart",
            screenshotPngBase64: null,
            screenshotError: "Either the '<all_urls>' or 'activeTab' permission is required.",
          },
        });
      }
    });
    ext.send(JSON.stringify({ type: "hello", token, version: 1 }));
    expect(await eventually(() => welcomed)).toBe(true);

    // Only localhost/LAN tabs and public sites under a matching grant reach devhq serve's tab list.
    ext.send(JSON.stringify({ type: "tabs.sync", tabs }));
    expect(await eventually(() => web.chrome.listTabs().length === 2)).toBe(true);
    expect(web.chrome.listTabs()).toEqual([
      expect.objectContaining({ tabId: 7, url: "http://localhost:5173/settings" }),
      expect.objectContaining({ tabId: 8, agentGrantOrigin: "https://shop.example.com" }),
    ]);
    expect(web.chrome.listTabs()[0]).not.toHaveProperty("agentGrantOrigin");

    const rpc = async (method: string, args: Record<string, unknown>) => {
      const res = await fetch(`${base}/chrome/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ method, caller: { hcTerminalId: "t1" }, args }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    const actsSent = () => requests.filter((r) => r.method === "tab.act").length;

    // 1. A click on a localhost tab reaches the extension as a parsed action, labeled with the calling agent.
    actReply = (p) => ({
      ok: true,
      result: { action: "click", url: "http://localhost:5173/settings#saved", title: "Settings", target: { ref: p.action.target.ref, tag: "button", label: "Save", rect: { x: 1, y: 2, width: 3, height: 4 } } },
    });
    const click = await rpc("browser_click", { tab_id: 7, ref: "e3", double_click: true });
    expect(click.status).toBe(200);
    expect(click.body).toEqual({
      ok: true,
      action: "click",
      tabId: 7,
      url: "http://localhost:5173/settings#saved",
      title: "Settings",
      target: { ref: "e3", tag: "button", label: "Save", rect: { x: 1, y: 2, width: 3, height: 4 } },
      dataNotice: UNTRUSTED_PAGE_DATA_NOTICE,
    });
    const sentClick = requests.find((r) => r.method === "tab.act")!;
    expect(sentClick.params).toMatchObject({
      tabId: 7,
      action: { kind: "click", target: { ref: "e3" }, button: "left", doubleClick: true },
    });
    expect(String(sentClick.params.label)).toContain("claude");

    // 2. A public site the user allowed for this tab: typing works, and a password never comes back.
    actReply = () => ({ ok: true, result: { action: "type", url: "https://shop.example.com/login", title: "Log in", value: null, redacted: true } });
    const typed = await rpc("browser_type", { tab_id: 8, selector: "#password", text: "hunter2", submit: true });
    expect(typed.status).toBe(200);
    expect(typed.body).toMatchObject({ ok: true, action: "type", tabId: 8, value: null, redacted: true });
    expect(requests.at(-1)!.params.action).toEqual({ kind: "type", target: { selector: "#password" }, text: "hunter2", clear: false, submit: true });

    // 3. If the page ends up on an origin the grant doesn't cover, the result is withheld.
    actReply = () => ({ ok: true, result: { action: "click", url: "https://evil.example.net/phish", title: "Phish" } });
    const escaped = await rpc("browser_click", { tab_id: 8, x: 40, y: 50 });
    expect(escaped.status).toBe(409);
    expect(escaped.body).toMatchObject({ ok: false, error: { code: "NON_LOCALHOST" } });

    // 4. The user's Stop fails the call cleanly with the extension's own words.
    actReply = () => ({ ok: false, error: { code: "USER_STOPPED", message: "User stopped agent control" } });
    const stopped = await rpc("browser_press", { tab_id: 7, key: "Enter" });
    expect(stopped.status).toBe(409);
    expect(stopped.body).toEqual({ ok: false, error: { code: "USER_STOPPED", message: "User stopped agent control" } });

    // 5. Tabs agents may not use, and bad arguments, are refused before the extension is asked to act.
    const before = actsSent();
    for (const tabId of [9, 10, 11, 404]) {
      const refused = await rpc("browser_click", { tab_id: tabId, ref: "e1" });
      expect(refused.status).toBe(404);
      expect(refused.body).toMatchObject({ ok: false, error: { code: "TAB_NOT_FOUND" } });
      expect(refused.body.error.hint).toContain("Allow agent on this site");
    }
    const noTarget = await rpc("browser_click", { tab_id: 7 });
    expect(noTarget.status).toBe(400);
    expect(noTarget.body).toMatchObject({ ok: false, error: { code: "USAGE" } });
    const extra = await rpc("browser_scroll", { tab_id: 7, direction: "down", smooth: true });
    expect(extra.body.error.message).toBe('browser_scroll takes no argument "smooth".');
    expect(actsSent()).toBe(before);

    // 6. Snapshots of an allowed site carry refs and the untrusted-data framing.
    const snap = await rpc("browser_snapshot", { tab_id: 8 });
    expect(snap.status).toBe(200);
    expect(snap.body).toMatchObject({
      ok: true,
      url: "https://shop.example.com/cart",
      interactive: [expect.objectContaining({ ref: "e1", label: "Checkout" })],
      dataNotice: UNTRUSTED_PAGE_DATA_NOTICE,
      screenshotPath: null,
    });

    // 7. Once the extension stops reporting the grant (closed, navigated away, Stop, switched off), the site is refused.
    tabs = tabs.map((t) => (t.tabId === 8 ? tab(8, "https://shop.example.com/cart") : t));
    ext.send(JSON.stringify({ type: "tabs.sync", tabs }));
    expect(await eventually(() => web.chrome.listTabs().length === 1)).toBe(true);
    const revoked = await rpc("browser_scroll", { tab_id: 8, direction: "down" });
    expect(revoked.body).toMatchObject({ ok: false, error: { code: "TAB_NOT_FOUND" } });
    const revokedSnap = await rpc("browser_snapshot", { tab_id: 8 });
    expect(revokedSnap.body).toMatchObject({ ok: false, error: { code: "TAB_NOT_FOUND" } });
    expect(actsSent()).toBe(before);

    // #48: driving a page never types into a terminal.
    expect(standins.calls("hc").filter((c) => c.argv[0] === "send")).toHaveLength(0);
    ext.close();
  });
});
