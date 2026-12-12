/**
 * The Side Panel annotating itself (extension/src/panel-annotator.ts,
 * acme-196): where its threads live, what the agent is told, who they go
 * to, and where the comment box sits. The thread it files end to end is
 * tested against the real bridge in chrome-bridge.test.ts.
 */
import { describe, expect, test } from "bun:test";
import {
  PANEL_HOME_PROJECT,
  panelAnnotationMessage,
  panelAnnotationTargets,
  panelPageUrl,
  pickPanelAnnotationTarget,
  placePanelPopover,
} from "../extension/src/panel-annotator";
import { isLocalOrLanUrl, normalizePageKey, type ChromeSessionSummary } from "../src/core/chrome-protocol";

const session = (key: string, over: Partial<ChromeSessionSummary> = {}): ChromeSessionSummary =>
  ({
    key,
    target: key.slice(3),
    name: key,
    harness: "claude",
    machine: "dev-server",
    folder: "/ws",
    ticketSlug: null,
    ticketTitle: null,
    status: "idle",
    blockedKind: null,
    message: null,
    controllable: true,
    reachable: true,
    project: null,
    ...over,
  }) as ChromeSessionSummary;

describe("panel annotation threads", () => {
  test("live on the hub's own /devhq-sidepanel/<view> path: a local URL the bridge accepts that no Deck page shares", () => {
    expect(panelPageUrl("http://192.168.0.10:8558", "sea")).toBe("http://192.168.0.10:8558/devhq-sidepanel/sea");
    expect(panelPageUrl("http://127.0.0.1:8558/", "Settings")).toBe("http://127.0.0.1:8558/devhq-sidepanel/settings");
    expect(panelPageUrl("http://[fd00::1]:8558", " ")).toBe("http://[fd00::1]:8558/devhq-sidepanel/panel");
    const url = panelPageUrl("http://192.168.0.10:8558", "threads");
    expect(isLocalOrLanUrl(url)).toBe(true);
    expect(normalizePageKey(url)).not.toBe(normalizePageKey("http://192.168.0.10:8558/"));
  });

  test("tell the agent his words first, where they came from, and honestly why there's no screenshot", () => {
    const msg = panelAnnotationMessage("  Count sits 1px low  ", "sea");
    expect(msg.startsWith("Count sits 1px low\n\n")).toBe(true);
    expect(msg).toContain("devhq Chrome Side Panel, sea view");
    expect(msg).toContain("captureVisibleTab can't capture an extension's side panel");
  });
});

describe("who a panel annotation goes to", () => {
  const shell = session("hc:sh", { kind: "shell", harness: "shell" as ChromeSessionSummary["harness"], project: PANEL_HOME_PROJECT });
  const dead = session("hc:dead", { controllable: false, project: PANEL_HOME_PROJECT });
  const cafe = session("hc:cafe", { project: "cafe" });
  const devhqAgent = session("hc:dv", { project: PANEL_HOME_PROJECT });
  const devhqOrch = session("hc:orch", { project: PANEL_HOME_PROJECT, role: "orchestrator" });

  test("only AI agents whose terminal takes prompts", () => {
    expect(panelAnnotationTargets([shell, dead, cafe, devhqAgent]).map((s) => s.key)).toEqual(["hc:cafe", "hc:dv"]);
  });

  test("the chosen devhq session, else devhq's orchestrator, else any devhq agent, else the chosen one, else the first; null when none", () => {
    expect(pickPanelAnnotationTarget([cafe, devhqOrch, devhqAgent], "hc:dv")).toBe("hc:dv");
    expect(pickPanelAnnotationTarget([cafe, devhqAgent, devhqOrch], "hc:cafe")).toBe("hc:orch");
    expect(pickPanelAnnotationTarget([cafe, devhqAgent], "hc:cafe")).toBe("hc:dv");
    expect(pickPanelAnnotationTarget([cafe, shell], "hc:cafe")).toBe("hc:cafe");
    expect(pickPanelAnnotationTarget([cafe], null)).toBe("hc:cafe");
    expect(pickPanelAnnotationTarget([shell, dead], "hc:sh")).toBeNull();
  });
});

describe("the comment box's place", () => {
  const viewport = { width: 420, height: 860 };
  const box = { width: 300, height: 160 };

  test("below the element when it fits, above when it doesn't, clamped inside the panel", () => {
    expect(placePanelPopover({ x: 20, y: 100, width: 80, height: 20 }, box, viewport)).toEqual({ x: 20, y: 128 });
    expect(placePanelPopover({ x: 20, y: 780, width: 80, height: 20 }, box, viewport)).toEqual({ x: 20, y: 612 });
    expect(placePanelPopover({ x: 380, y: 100, width: 30, height: 20 }, box, viewport)).toEqual({ x: 112, y: 128 });
    // An element filling the panel: neither below nor above fits, so the box sits at the bottom edge.
    expect(placePanelPopover({ x: 0, y: 4, width: 420, height: 850 }, box, viewport)).toEqual({ x: 8, y: 692 });
  });
});
