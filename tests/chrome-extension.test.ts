/**
 * Unit tests for the Manifest V3 Chrome extension (`extension/`):
 * - Enforces strictly localhost-only host_permissions in manifest.json.
 * - Verifies `extension/build.ts` produces a complete unpacked MV3 dist.
 * - Tests pure DOM extraction & crop geometry helpers.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { tmpdir } from "os";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { annotationBadgeCenter, computeCropBox } from "../extension/src/annotate-image";
import { compactOuterHtml, extractReactComponents, rectsIntersect, resolvePinMarkerPosition, unionRect } from "../extension/src/dom-extract";
import { formatLineRange, splitDisplayPath, tintLine } from "../extension/src/file-drawer";
import { extractFileLinks, formatFileLocation, parseFileTarget, segmentFileLinks, terminalFileLinksAt } from "../extension/src/file-links";
import {
  ANNOTATION_DRAFT_TTL_MS,
  annotateHostGrant,
  clearAnnotationDraft,
  computeBindingsToResync,
  decideLiveTermAttachAction,
  draftStorageKey,
  enqueuePanelMessage,
  formatScreenshotCaptureWarning,
  getAnnotationDraft,
  lanHostGrant,
  normalizeAnnotationDraft,
  parseDraftStorageKey,
  PORT_RECONNECT_DELAYS_MS,
  portReconnectDelayMs,
  pruneAnnotationDrafts,
  pruneClosedTabSessions,
  SCREENSHOT_PERMISSION_ORIGINS,
  selectActiveTabCandidate,
  shouldAutoReconnectTerminal,
  shouldRestoreDraftOnComplete,
  shouldSendTermResize,
  TERM_RECONNECT_DELAYS_MS,
  termReconnectDelayMs,
  termReconnectStatusTone,
  upsertAnnotationDraft,
  WS_READY_CLOSED,
  WS_READY_CLOSING,
  WS_READY_CONNECTING,
  WS_READY_OPEN,
} from "../extension/src/resilience";
import {
  blockedPromptSig,
  clampTermFontSize,
  extensionUpdateCommands,
  findMatchingSavedHub,
  findProjectOrchestrator,
  formatInstalledVersion,
  formatTabHost,
  formatUpdateRange,
  groupAndFilterSessions,
  guessProjectForTab,
  isHostAuthSession,
  isOrchestratorSession,
  isPlainShellSession,
  isRemoteSession,
  normalizeSavedHubs,
  ORCHESTRATOR_GROUP_NAME,
  promptOptionClass,
  promptRespondNotice,
  REMOTE_GROUP_PREFIX,
  removeSavedHub,
  resolveTabSessionKey,
  sessionBadgeKind,
  sessionMachineLabel,
  sessionSpace,
  sessionSubtitle,
  sessionTitle,
  SHELLS_GROUP_NAME,
  tabRouteLabel,
  TERM_FONT_DEFAULT,
  TERM_FONT_MAX,
  TERM_FONT_MIN,
  upsertSavedHub,
} from "../extension/src/session-format";
import {
  encodeTerminalPaste,
  extractClipboardImage,
  extractDroppedImage,
  formatPastedFilePath,
  hasDraggedImageFile,
  MAX_PASTE_IMAGE_BYTES,
  resolvePasteImageMeta,
} from "../extension/src/term-paste";
import {
  accumulateWheelSteps,
  applyPrivateModeSequence,
  computeWheelCell,
  createMouseModeStreamFilter,
  createProgramMouseState,
  encodeMouseWheelSequence,
  filterTerminalOutputChunk,
  isMouseTrackingActive,
  resetMouseModeStreamFilter,
  resetProgramMouseState,
} from "../extension/src/term-wheel";
import {
  activeThreadsForPage,
  clampFloatingCard,
  filterThreadsByScope,
  filterThreadsForPanel,
  formatThreadMessageAuthor,
  formatTicketStatusLabel,
  groupThreadsByTicket,
  isQueuedThread,
  pageThreadIndexMap,
  orbitSpinnerSize,
  QUEUED_HINT,
  QUEUED_SEND_BLOCKED_TITLE,
  queuedReadyText,
  queuedSendBlocked,
  queuedThreadsForSession,
  resolveActivityTagPlacement,
  summarizeThreadBadge,
  agentPlanLabel,
  humanTaskActions,
  taskStatusLabel,
  tasksScopeTicket,
  ticketTaskBoard,
} from "../extension/src/thread-format";
import { selectionTarget } from "../extension/src/context-menus";
import { openTabIndex } from "../extension/src/tab-focus";
import { buildDiagnosticsScriptMatches } from "../src/core/chrome-diagnostics";
import {
  computeChromeExtensionId,
  computeExtensionBuildId,
  EXTENSION_SHARED_INPUTS,
  packExtensionDistZip,
  readExtensionBuildInfo,
} from "../src/core/chrome-extension-pkg";
import {
  isLocalhostUrl,
  isLocalOrLanUrl,
  type AnnotationThread,
  type ChromeSessionSummary,
  type ChromeWorkspaceEntry,
  type ChromeTaskSummary,
  type ChromeTicketSummary,
} from "../src/core/chrome-protocol";

const ROOT = resolve(import.meta.dir, "..");
const EXT = resolve(ROOT, "extension");
const src = (name: string) => readFileSync(resolve(EXT, "src", name), "utf8");
/** The text of `text` from `from` up to the next `to`, asserting both are there. */
const between = (text: string, from: string, to: string) => {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start + from.length);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end);
};

describe("Chrome extension manifest & build", () => {
  test("manifest.json is MV3, pins a deterministic public key, keeps default host_permissions strictly localhost, and uses optional_host_permissions for private LAN", () => {
    const manifest = JSON.parse(readFileSync(resolve(EXT, "manifest.json"), "utf8")) as {
      manifest_version: number;
      version: string;
      version_name?: string;
      key: string;
      permissions: string[];
      host_permissions: string[];
      optional_host_permissions: string[];
      side_panel?: { default_path: string };
      background: { service_worker: string };
      commands: Record<string, unknown>;
    };
    expect(manifest.manifest_version).toBe(3);
    // acme-196: the extension is called plain "devhq".
    const branded = manifest as unknown as { name: string; description: string; action: { default_title: string } };
    expect(branded.name).toBe("devhq");
    expect(branded.action.default_title).toBe("Open devhq");
    expect(branded.description.length).toBeLessThanOrEqual(132);
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.version_name).toContain("beta");
    expect(typeof manifest.key).toBe("string");
    expect(computeChromeExtensionId(manifest.key)).toMatch(/^[a-p]{32}$/);
    // acme-209: "Group tabs" in the Sea tab needs chrome.tabGroups; focusing a tab needs only "tabs".
    // acme-207: "notifications" for the opt-in desktop alerts; no API permission beyond these ships upfront.
    // acme-208: "contextMenus" for right-click "Send selection to devhq" and "Annotate with devhq".
    expect([...manifest.permissions].sort()).toEqual(["activeTab", "alarms", "contextMenus", "debugger", "notifications", "scripting", "sidePanel", "storage", "tabGroups", "tabs"]);
    expect(manifest.host_permissions.length).toBeGreaterThan(0);
    for (const pattern of manifest.host_permissions) {
      // Every upfront host permission stays strictly on localhost / loopback (including *.localhost).
      const sampleUrl = pattern.replace("://*.", "://sub.").replace(/\*$/, "test");
      expect(isLocalOrLanUrl(sampleUrl)).toBe(true);
      if (!pattern.includes("*.localhost")) {
        expect(isLocalhostUrl(sampleUrl)).toBe(true);
      }
    }
    expect(manifest.optional_host_permissions).toContain("http://*/*");
    expect(manifest.optional_host_permissions).toContain("https://*/*");
    expect(manifest.optional_host_permissions).toContain("<all_urls>");
    // acme-205: no window-wide default panel. Per-tab panels are opened at runtime and
    // global mode sets its path (sidepanel-mode.ts), so nothing leaks across tabs before the worker runs.
    expect(manifest.side_panel).toBeUndefined();
    expect(manifest.background.service_worker).toBe("background.js");
    expect(manifest.commands["toggle-picker"]).toBeDefined();
    expect(manifest.commands["toggle-panel"]).toEqual({
      suggested_key: { default: "Alt+Shift+D", mac: "Alt+Shift+D" },
      description: "Open or close devhq on the current tab",
    });
  });

  test("desktop alerts are opt-in: off by default, toggled in Settings, with a Test alert beside the switch", () => {
    const html = readFileSync(resolve(EXT, "src", "sidepanel.html"), "utf8");
    const toggle = html.match(/<input[^>]*data-waiting-alerts-toggle[^>]*>/)?.[0] ?? "";
    expect(toggle).toContain('role="switch"');
    expect(toggle).not.toContain("checked");
    expect(html).toContain("Desktop alerts when an agent waits on you");
    expect(html).toMatch(/<button[^>]*data-waiting-alerts-test[^>]*hidden[^>]*>Test alert<\/button>/);
    const bgSrc = readFileSync(resolve(EXT, "src", "background.ts"), "utf8");
    expect(bgSrc).toContain("let waitingAlertsEnabled = false;");
    expect(bgSrc).toContain('const STORAGE_WAITING_ALERTS = "waitingNotificationsEnabled";');
    expect(bgSrc).toContain("chrome.notifications?.onClicked.addListener");
  });

  test("extension/build.ts produces every unpacked asset cleanly", () => {
    const res = Bun.spawnSync([process.execPath, resolve(EXT, "build.ts")], { cwd: ROOT });
    expect(res.exitCode).toBe(0);
    for (const file of [
      "manifest.json",
      "background.js",
      "content.js",
      "page-diagnostics-main.js",
      "agent-world.js",
      "sidepanel.js",
      "sidepanel.html",
      "sidepanel.css",
      "xterm.css",
      "icons/icon.png",
      "LICENSE",
      "THIRD_PARTY_LICENSES.txt",
      "build-info.json",
    ]) {
      expect(existsSync(resolve(EXT, "dist", file))).toBe(true);
    }
    const distLicense = readFileSync(resolve(EXT, "dist", "LICENSE"), "utf8");
    expect(distLicense).toContain("MIT License");
    const distThirdParty = readFileSync(resolve(EXT, "dist", "THIRD_PARTY_LICENSES.txt"), "utf8");
    expect(distThirdParty).toContain("@xterm/xterm");
    expect(distThirdParty).toContain("@xterm/addon-fit");
    expect(distThirdParty).toContain("@xterm/addon-unicode11");
    expect(distThirdParty).toContain("SourceLair Private Company");
    expect(distThirdParty).toContain("Christopher Jeffrey");
    const info = readExtensionBuildInfo(resolve(EXT, "dist"));
    expect(info?.buildId).toMatch(/^[0-9a-f]{12}$/);
    expect(info?.versionName).toContain("beta");
    expect(info?.extensionId).toMatch(/^[a-p]{32}$/);
    const distManifest = JSON.parse(readFileSync(resolve(EXT, "dist", "manifest.json"), "utf8")) as {
      version_name?: string;
    };
    expect(distManifest.version_name).toBe(`${info!.versionName} (${info!.buildId.slice(0, 7)})`);

    // Pure PKZIP packager outputs a valid archive that passes CRC verification cleanly.
    const packed = packExtensionDistZip(resolve(EXT, "dist"));
    expect(packed).not.toBeNull();
    expect(packed!.buildId).toBe(info!.buildId);
    expect(packed!.zip[0]).toBe(0x50); // 'P'
    expect(packed!.zip[1]).toBe(0x4b); // 'K'
    const pyCheck = Bun.spawnSync(
      [
        "python3",
        "-c",
        "import sys, zipfile, io; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); assert z.testzip() is None; names=set(z.namelist()); assert {'manifest.json','background.js','sidepanel.js','content.js','page-diagnostics-main.js','agent-world.js','icons/icon.png','LICENSE','THIRD_PARTY_LICENSES.txt','build-info.json'}.issubset(names)",
      ],
      { stdin: packed!.zip },
    );
    expect(pyCheck.exitCode).toBe(0);
  });

  test("computeExtensionBuildId fingerprints shared security/protocol modules and bun.lock", () => {
    const scratch = join(tmpdir(), `devhq-ext-fp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      for (const rel of EXTENSION_SHARED_INPUTS) {
        const dst = join(scratch, rel);
        mkdirSync(dirname(dst), { recursive: true });
        writeFileSync(dst, `initial:${rel}\n`);
      }
      mkdirSync(join(scratch, "extension/src"), { recursive: true });
      writeFileSync(join(scratch, "extension/src/content.ts"), "export const x = 1;\n");
      const baseline = computeExtensionBuildId(scratch);
      for (const watched of [
        "src/core/chrome-actions.ts",
        "src/core/chrome-diagnostics.ts",
        "src/core/chrome-protocol.ts",
        "src/core/markdown.ts",
        "bun.lock",
        "LICENSE",
      ]) {
        const target = join(scratch, watched);
        const before = readFileSync(target, "utf8");
        writeFileSync(target, `${before}// changed\n`);
        expect(computeExtensionBuildId(scratch)).not.toBe(baseline);
        writeFileSync(target, before);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
  test("content script enforces closed Shadow DOM, isTrusted immediate-send, and slim Canvas v2 layout", () => {
    const contentSrc = readFileSync(resolve(EXT, "src", "content.ts"), "utf8");
    expect(contentSrc).toContain('attachShadow({ mode: "closed" })');
    expect(contentSrc).not.toContain('attachShadow({ mode: "open" })');
    expect(contentSrc).toContain("data-pop-send");
    expect(contentSrc).toContain("data-pop-shot");
    expect(contentSrc).toContain("ANNOTATION_SEND");
    expect(contentSrc).toContain("OPEN_TICKET");
    // Every interactive DOM listener checks e.isTrusted so page JS cannot synthesize clicks/keys into the overlay.
    expect(contentSrc.match(/e\.isTrusted/g)?.length ?? 0).toBeGreaterThanOrEqual(10);
    // The overlay's own key, pointer and focus events stop at its layer, so host-page shortcuts (e.g. `o`) never steal
    // typing and a page's focus trap never pulls focus out of the comment box (tests/chrome-overlay-focus.test.ts).
    expect(contentSrc).toContain("isolateOverlayEvents(layer, signal)");
    expect(contentSrc).toContain("installFocusIsolation(window, { host, shadow }, signal)");

    const bgSrc = readFileSync(resolve(EXT, "src", "background.ts"), "utf8");
    expect(bgSrc).toContain("handleAnnotationSend");
    expect(bgSrc).toContain("resolveTabSessionKey");
    expect(bgSrc).toContain("annotateViewportPng");
    expect(bgSrc).toContain("cropElementPng");
    // Visible-tab capture is gated by before/after allowed-origin active-tab verification.
    expect(bgSrc).toContain("captureAllowedTabPng");
    expect(bgSrc.match(/captureVisibleTab\(/g)?.length ?? 0).toBe(1);
    expect(bgSrc).toContain("diagnoseHandshakeFailure");
    expect(bgSrc).toContain("ORCHESTRATOR_START");
    expect(bgSrc).toContain("orchestrator.start.result");
    expect(bgSrc).toContain("STORAGE_TAB_SESSIONS");
    expect(bgSrc).toContain("chrome.storage?.session");
    expect(bgSrc).toContain("backend.refresh");
    expect(bgSrc).not.toContain("SESSION_READ");

    const panelHtml = readFileSync(resolve(EXT, "src", "sidepanel.html"), "utf8");
    // Compact view, Pins staging drawer, bottom Composer footer, and push-down Settings/Update drawers are gone.
    expect(panelHtml).not.toContain("compact-view");
    expect(panelHtml).not.toContain("pins-card");
    expect(panelHtml).not.toContain("data-composer");
    expect(panelHtml).not.toContain("term-foot");
    expect(panelHtml).not.toContain("data-update-drawer");
    expect(panelHtml).not.toContain('class="settings"');
    expect(panelHtml).toContain('data-workspace-tab="terminal"');
    expect(panelHtml).toContain('data-workspace-tab="threads"');
    expect(panelHtml).toContain("data-settings-pane");
    expect(panelHtml).toContain('data-settings-section="bridge"');
    expect(panelHtml).toContain('data-settings-section="updates"');
    expect(panelHtml).toContain('data-settings-section="backend"');
    expect(panelHtml).toContain("data-saved-hubs");
    expect(panelHtml).toContain("data-picker-btn");
    expect(panelHtml).toContain("data-session-orch");
    expect(panelHtml).toContain("data-orch-launch");
    expect(panelHtml).toContain("data-orch-project");
    expect(panelHtml).toContain("data-orch-start");
    expect(panelHtml).toContain("data-menu-orch-toggle");
    expect(panelHtml).toContain('data-thread-scope="page"');
    expect(panelHtml).toContain('data-thread-scope="app"');
    // acme-196: Threads scope is strictly Page | App; every app stays isolated.
    expect(panelHtml).not.toContain('data-thread-scope="all"');
    expect(panelHtml).toMatch(/data-workspace-tab="terminal"[\s\S]*data-workspace-tab="threads"[\s\S]*data-workspace-tab="sea"/);

    const panelSrc = readFileSync(resolve(EXT, "src", "sidepanel.ts"), "utf8");
    expect(panelSrc).toContain("resolveTabSessionKey");
    expect(panelSrc).toContain("summarizeThreadBadge");
    expect(panelSrc).toContain("filterThreadsByScope");
    expect(panelSrc).toContain("Show this app");
    expect(panelSrc).not.toContain("Show all apps");
    expect(bgSrc).toContain("refreshTabsSeq");
    expect(bgSrc).toContain("onFocusChanged");
    expect(bgSrc).toContain("const ready = bootstrap()");
    expect(bgSrc).toContain("computeBindingsToResync");
    expect(bgSrc).toContain("selectActiveTabCandidate");
    expect(bgSrc).toContain("pruneClosedTabSessions");
    expect(bgSrc).toContain("waitForWsConnected");
    expect(panelSrc).toContain("connectBgPort");
    expect(panelSrc).toContain("decideLiveTermAttachAction");
    expect(panelSrc).toContain("shouldAutoReconnectTerminal");
    expect(panelSrc).toContain("Terminal disconnected — reconnecting…");
    expect(panelSrc).toContain("dataset.termReconnect");
    expect(panelSrc).toContain("ORCHESTRATOR_START");
    expect(panelSrc).toContain("ORCHESTRATOR_START_RESULT");
    expect(panelSrc).toContain("Start Orchestrator");
    expect(panelSrc).toContain("Attach Orchestrator");
    expect(panelSrc).toContain("data-host-input");
    expect(panelSrc).toContain("ensureHostPermission");
    expect(panelSrc).toContain("chrome.permissions.request");
    expect(panelSrc).toContain("data-zoom-in");
    expect(panelSrc).toContain("data-zoom-out");
    expect(panelSrc).toContain("data-session-search");
    expect(panelSrc).toContain("applyTermFontSize");
    expect(panelSrc).toContain("refitLiveTerminal");
    expect(panelSrc).not.toContain("SESSION_READ");
    expect(panelSrc).not.toContain("compactView");
    // Terminal grid stays locked to Herdr's PTY size (`attached`/`size`) so spinner redraws never wrap into duplicate lines.
    expect(panelSrc).toContain("followTermGrid");
    expect(panelSrc).toContain("takeTermSize");
    expect(panelSrc).toContain('m.kind === "size"');
    // In-panel full-page Settings, beta version display, capability-driven backend section, & 1-click Reload.
    expect(panelSrc).toContain("data-update-toggle");
    expect(panelSrc).toContain("data-install-status");
    expect(panelSrc).toContain("formatInstalledVersion");
    expect(panelSrc).toContain("data-reload-ext");
    expect(panelSrc).toContain("chrome.runtime?.reload");
    expect(panelSrc).toContain("renderTerminalBackend");
    expect(panelSrc).toContain("renderSavedHubs");
    expect(panelSrc).toContain("Bound to this tab");
    // Clickable ticket pill links open /t/<slug> on devhq serve.
    expect(panelSrc).toContain("ticket-pill");
    expect(panelSrc).toContain("ticketPageUrl");

    expect(contentSrc).toContain("resolvePinMarkerPosition");
    expect(contentSrc).toContain("declusterMarkerPositions");
    // Navigation & post-layout lifecycle resilience (acme-175): never inject/wipe while loading,
    // ignore stale cross-page syncs via pageKey, and re-layout after BFCache/load/view-transitions/reflow.
    expect(bgSrc).toContain('if (effectiveStatus === "loading") return;');
    expect(contentSrc).toContain('window.addEventListener("pageshow"');
    expect(contentSrc).toContain('window.addEventListener("load"');
    expect(contentSrc).toContain('window.addEventListener("pagereveal"');
    expect(contentSrc).toContain('document.addEventListener("visibilitychange"');
    expect(contentSrc).toContain("ResizeObserver");
    expect(contentSrc).toContain("msg.pageKey && msg.pageKey !== currentPageKey");
    // acme-188: persistent drafts, #N pin sync, persistent selection highlight & hover preview.
    expect(contentSrc).toContain("ensureHostAttached");
    expect(contentSrc).toContain("DRAFT_SAVE");
    expect(contentSrc).toContain("DRAFT_CLEAR");
    expect(contentSrc).toContain("pageThreadIndexMap");
    expect(contentSrc).toContain("thread-select-box");
    expect(contentSrc).toContain("THREAD_SELECTED");
    expect(contentSrc).toContain("THREAD_HOVER");
    expect(bgSrc).toContain("STORAGE_ANNOTATION_DRAFTS");
    expect(bgSrc).toContain("shouldRestoreDraftOnComplete");
    expect(bgSrc).toContain("THREAD_SELECT_PAGE");
    expect(bgSrc).toContain("THREAD_HOVER_PAGE");
    expect(panelSrc).toContain("pageThreadIndexMap");
    expect(panelSrc).toContain("threadHeadline");
    expect(panelSrc).toContain("THREAD_SELECT_PAGE");
    expect(panelSrc).toContain("THREAD_HOVER_PAGE");
    expect(panelSrc).toContain("Open page →");
    // acme-189: live ticket summaries, By ticket grouping with progress bar, and 1-click split/reassign.
    expect(panelHtml).toContain('data-thread-view="list"');
    expect(panelHtml).toContain('data-thread-view="ticket"');
    expect(bgSrc).toContain("THREAD_SPLIT");
    expect(bgSrc).toContain("thread.split");
    expect(panelSrc).toContain("groupThreadsByTicket");
    expect(panelSrc).toContain("formatTicketStatusLabel");
    expect(panelSrc).toContain("thread-ticket-bar");
    expect(panelSrc).toContain("THREAD_SPLIT");
    expect(panelSrc).toContain("Split to new");
  });

  test("agent control (PR 4b): chrome.debugger only behind the access check, closed Shadow DOM overlay, trusted-only Stop/Esc, one-origin permission asks, session-only grants", () => {
    const manifest = JSON.parse(readFileSync(resolve(EXT, "manifest.json"), "utf8")) as { permissions: string[]; host_permissions: string[] };
    // CDP input is trusted, so the debugger is attached only once agents may use the tab (agent-control.test.ts runs that flow).
    expect(manifest.permissions).toContain("debugger");
    expect(manifest.host_permissions).not.toContain("<all_urls>");
    // Only the background touches chrome.debugger; the driver, controller, page world, overlay, and content script never do.
    for (const file of ["content.ts", "agent-control.ts", "cdp-driver.ts", "agent-page.ts", "agent-world.ts", "agent-overlay.ts", "sidepanel.ts"]) {
      expect(/chrome\.debugger\??\.\w+(?:\?\.\w+)*\(/.test(src(file))).toBe(false);
    }
    const bg = src("background.ts");
    expect([...bg.matchAll(/chrome\.debugger\.attach\(/g)].length).toBe(1);
    expect(bg).toMatch(/const agentControl = createAgentControl\(\{\s*async assertAllowed\(tabId\) \{\s*assertAgentTab\(tabId, \(await chrome\.tabs\.get\(tabId\)\)\.url \?\? ""\);\s*\},\s*async attach\(tabId\) \{\s*await chrome\.debugger\.attach/);
    expect(src("agent-control.ts")).toMatch(/await deps\.assertAllowed\(s\.tabId\);\s*if \(s\.ended\) throw s\.ended;\s*const transport = await deps\.attach\(s\.tabId\)/);
    // The bundle loads before the attach, so a failed load never leaves a debugger attached.
    const control = src("agent-control.ts");
    expect(control.indexOf("await deps.worldSource()")).toBeLessThan(control.indexOf("await deps.attach(s.tabId)"));
    // Every RPC still checks access before and after, against the live tab.
    for (const method of ["tab.snapshot", "tab.act", "tab.diagnostics"]) {
      expect(bg).toMatch(new RegExp(`method === "${method.replace(".", "\\.")}"[\\s\\S]*?assertAgentTab\\(tabId, tab\\.url \\?\\? ""\\);\\s*const \\w+ = await agentControl\\.`));
    }
    // Let go on tab close, a revoking navigation, the Side Panel's off, and Chrome's own detach.
    expect(bg).toMatch(/chrome\.tabs\.onRemoved\.addListener\(\(tabId\) => \{\s*bumpWindowSeq\(\);\s*agentControl\.tabClosed\(tabId\);/);
    expect(bg).toMatch(/agentControl\.isAttached\(tabId\) && !isAgentOpen\(agentAccessState\(agentPolicy, tabId, changeInfo\.url\)\)\) \{\s*void agentControl\.release\(tabId, new AgentActionError\("PAGE_NAVIGATED"/);
    expect(bg).toMatch(/\} else \{\s*await agentControl\.release\(tabId\);\s*\}/);
    expect(bg).toMatch(/chrome\.debugger\?\.onDetach\?\.addListener\(\(source, reason\) => \{\s*if \(typeof source\.tabId === "number"\) agentControl\.detached\(source\.tabId, reason\);/);
    const overlay = src("agent-overlay.ts");
    expect(overlay).toContain('attachShadow({ mode: "closed" })');
    expect(overlay).not.toContain('mode: "open"');
    // Stop takes any real click; Escape is the kill switch unless the agent itself is pressing it.
    expect(overlay).toMatch(/stopBtn\.addEventListener\("click", \(e\) => \{\s*if \(!e\.isTrusted\) return;/);
    expect(overlay).toMatch(/return event\.isTrusted && event\.key === "Escape" && !agentPressing;/);
    expect(overlay).not.toContain("data-agent-input");
    // devhq's closed shadow roots carry the marker a snapshot leaves out, where a page can't remove it.
    expect(overlay).toContain("<style ${DEVHQ_UI_MARKER}>");
    expect(src("content.ts")).toContain("style.setAttribute(DEVHQ_UI_MARKER, \"\");");
    // The Side Panel asks Chrome for the one origin, inside the click; the background never asks for anything.
    const ui = src("agent-access-ui.ts");
    expect(ui).toMatch(/\.request\(\{ origins: \[originPermissionPattern\(origin\)\] \}\)/);
    expect(ui).not.toMatch(/request\([^)]*<all_urls>/);
    expect(bg).not.toMatch(/permissions\s*\.request/);
    // Grants live in session storage only, so none survives a browser restart.
    expect(bg).toMatch(/async function loadAgentPolicy\(\)[\s\S]*?chrome\.storage\?\.session[\s\S]*?STORAGE_AGENT_ACCESS/);
    expect(bg).not.toMatch(/storage\.local\.set\(\{[^}]*STORAGE_AGENT_ACCESS/);
    // The content script is annotations only now: the overlay mounts at load on localhost/LAN, elsewhere only when the
    // background sends it an overlay message (it sends those to workspace tabs alone).
    const content = src("content.ts");
    expect(content).not.toContain("installAgentControl");
    expect(content).toMatch(/installCanvasMessages\(\);\s*if \(isLocalOrLanUrl\(window\.location\.href\)\) \{\s*ensureCanvasOverlay\(\);\s*installWorkspaceTabLinks\(\);\s*\}/);
    expect(content).toContain("canvasHandler ??= initCanvasOverlay();");
    expect(content).toMatch(/CANVAS_MESSAGE_TYPES\.has\(msg\.type\) \? ensureCanvasOverlay\(\)\(msg, sendResponse\) : false/);
    const overlayInit = content.slice(content.indexOf("function initCanvasOverlay"));
    expect(overlayInit).not.toContain("chrome.runtime.onMessage.addListener");
    expect(overlayInit).toMatch(/requestThreadsFromBg\(\);\s*return handleMessage;\s*\}/);
    for (const t of ["DOM_SNAPSHOT", "DIAGNOSTICS_READ", "AGENT_ACT", "AGENT_STOP", "AGENT_RESUME", "AGENT_STOPPED"]) {
      expect(src("messages.ts")).not.toContain(`"${t}"`);
      expect(content).not.toContain(`"${t}"`);
    }
    const canvasTypes = content.slice(content.indexOf("const CANVAS_MESSAGE_TYPES"), content.indexOf("let canvasHandler"));
    for (const t of ["PICKER_SET", "THREADS_SYNC", "THREAD_SELECTED", "THREAD_HOVER", "THREAD_FOCUS", "THREAD_RECT", "PICKER_CONTEXT", "ANNOTATION_CAPTURE_DONE", "TAB_HIGHLIGHT"]) {
      expect(canvasTypes).toContain(`"${t}"`);
    }
    // The links that open a workspace tab stay on localhost/LAN pages only.
    expect(content.slice(content.indexOf("function installWorkspaceTabLinks"))).toMatch(/if \(!isLocalOrLanUrl\(window\.location\.href\)\) return;/);
  });

  test("page diagnostics (acme-206): a recorder in the page's own world, only where agents may read; agents read through CDP", () => {
    const manifest = JSON.parse(readFileSync(resolve(EXT, "manifest.json"), "utf8")) as { permissions: string[] };
    for (const p of ["webRequest", "webNavigation"]) expect(manifest.permissions).not.toContain(p);
    for (const file of ["page-diagnostics.ts", "page-diagnostics-recorder.ts", "page-diagnostics-main.ts"]) {
      expect(src(file)).not.toContain("chrome.debugger");
    }
    // Headers, cookies, and request bodies are never read.
    expect(src("page-diagnostics-recorder.ts")).not.toMatch(/getAllResponseHeaders|setRequestHeader|document\.cookie|init\.body|\.headers\.get\("(?!content-type)/i);
    expect(src("page-diagnostics-recorder.ts")).toContain('Symbol.for("devhq.diagnostics.v1")');

    const bg = src("background.ts");
    // Registered at document_start in the page's world, for the manifest's localhost hosts plus a granted LAN hub host
    // and granted preview domains (what that adds is pinned in chrome-diagnostics.test.ts and the registration harnesses below).
    expect(bg).toMatch(/matches: buildDiagnosticsScriptMatches\(manifestMatches, candidates\.filter\(\(_, i\) => granted\[i\]\), previewDomains\),\s*runAt: "document_start",\s*world: "MAIN",/);
    // Injected elsewhere only on tabs agents may read (localhost/LAN, or a site the user allowed for that tab), judged
    // by the URL of the document actually there and injected into exactly that document.
    expect(bg).toMatch(
      /isCapturableTab\(tabId, here\.result\)\) return;\s*await chrome\.scripting\.executeScript\(\{\s*target: \{ tabId, documentIds: \[here\.documentId\] \},\s*files: \[PAGE_DIAGNOSTICS_SCRIPT\],\s*world: "MAIN",\s*injectImmediately: true,/,
    );
    const injections = [...bg.matchAll(/void injectPageDiagnostics\(tabId\)/g)].length;
    expect(injections).toBe(2);
    expect(bg).toMatch(/isCapturableTab\(tabId, navigatedUrl\)\) \{\s*void injectPageDiagnostics\(tabId\);/);
    expect(bg).toMatch(/if \(allowed\) \{[^}]*void injectPageDiagnostics\(tabId\);/);
    // Reads go through the same access check as snapshots, before and after.
    expect(bg).toMatch(/method === "tab\.diagnostics"[\s\S]*?assertAgentTab\(tabId, tab\.url \?\? ""\);[\s\S]*?assertAgentTab\(tabId, diagnostics\.url\);/);
    // What the page did while the agent was off is forgotten when the person lets it back (agent-control.test.ts pins the floors).
    expect(bg).toMatch(/if \(allowed\) \{\s*agentControl\.reopened\(tabId\);/);
    // Captured console and requests pass through the shared sanitizers as they are recorded.
    expect(src("cdp-driver.ts")).toMatch(/const entry = sanitizeConsoleEntry\(/);
    expect(src("cdp-driver.ts")).toMatch(/const entry = sanitizeNetworkEntry\(/);
    // An annotation carries the page's recent errors.
    expect(src("content.ts")).toMatch(/\{ type: "ANNOTATION_SEND", draft, includeScreenshot, pageErrors \}/);
  });

  test("page diagnostics bundle: small, ignore-listed for DevTools, no source text or build paths", () => {
    const res = Bun.spawnSync([process.execPath, resolve(EXT, "build.ts")], { cwd: ROOT });
    expect(res.exitCode).toBe(0);
    const js = readFileSync(resolve(EXT, "dist", "page-diagnostics-main.js"), "utf8");
    expect(existsSync(resolve(EXT, "dist", "page-diagnostics-main.js.map"))).toBe(false);
    const inline = /\/\/# sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)\s*$/.exec(js);
    expect(inline).not.toBeNull();
    const map = JSON.parse(Buffer.from(inline![1], "base64").toString("utf8")) as { sources: string[]; sourcesContent?: unknown; x_google_ignoreList: number[] };
    expect(map.x_google_ignoreList).toEqual(map.sources.map((_, i) => i));
    expect(map.sourcesContent).toBeUndefined();
    expect(map.sources.every((s) => s.startsWith("devhq-extension/"))).toBe(true);
    expect(js).not.toContain(ROOT);
    expect(js.slice(0, inline!.index).length).toBeLessThan(16_000);
  });
});

describe("right-click menu (acme-208)", () => {
  test("asks only for contextMenus, keeps default host access localhost-only, and wires both items without reaching into the page", () => {
    const manifest = JSON.parse(readFileSync(resolve(EXT, "manifest.json"), "utf8")) as { permissions: string[]; host_permissions: string[] };
    expect(manifest.permissions).toContain("contextMenus");
    for (const pattern of manifest.host_permissions) {
      expect(pattern).toMatch(/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|\*\.localhost)\/\*$/);
    }
    const bg = readFileSync(resolve(EXT, "src", "background.ts"), "utf8");
    // Registered on install/update only: Chrome keeps menu items across worker restarts.
    expect(bg).toMatch(/chrome\.runtime\.onInstalled\?\.addListener\(\(\) => \{\s*void registerContextMenus\(\)/);
    expect(bg).toMatch(/if \(info\.menuItemId === MENU_SEND_SELECTION\) sendSelectionFromMenu\(info, tab\);\s*else if \(info\.menuItemId === MENU_ANNOTATE_PAGE\) annotateFromMenu\(tab\);/);
    // The panel opens before any await, while Chrome still counts the user's click.
    expect(bg).toMatch(/function openPanelWithToast\([^)]*\): void \{\s*runPanelOps\(openPanelOps\(sidePanelMode, tabId\)\);\s*postToTabPanels\(tabId, /);
    // Toast or badge is decided by this tab's own panel, not by any panel open in another tab.
    expect(bg).toContain("if (panelsShowingTab(tabId).length > 0) return;");
    // A selection is Chrome's own `selectionText`: nothing is injected into or read from the page to send it.
    const selection = bg.slice(bg.indexOf("function sendSelectionFromMenu"), bg.indexOf("function annotateFromMenu"));
    expect(selection).toContain('type: "selection.send"');
    expect(selection).toContain("info.selectionText");
    expect(selection).not.toMatch(/executeScript|sendToContent|tabs\.sendMessage|captureVisibleTab/);
    // The picker opens only on workspace tabs (localhost/LAN, or the hub's preview domains), through the same path as Annotate and Alt+Shift+P.
    const annotate = bg.slice(bg.indexOf("function annotateFromMenu"));
    expect(annotate).toMatch(/if \(!isWorkspaceTab\(tab\.url \?\? ""\)\) \{\s*openPanelWithToast\(tab\.id, "info", ANNOTATE_NON_LOCAL_HINT\);\s*return;\s*\}\s*void ready\.then\(\(\) => setPickerMode\(true\)\);/);
  });

  test("the built dist manifest carries the contextMenus permission", () => {
    const dist = JSON.parse(readFileSync(resolve(EXT, "dist", "manifest.json"), "utf8")) as { permissions: string[] };
    expect(dist.permissions).toContain("contextMenus");
  });
});

describe("extension pure DOM & image helpers", () => {
  test("annotationBadgeCenter blooms the screenshot #N pin up-right of the callout's top-right corner, clamped inside the image", () => {
    // "show drafts (5)" button at (40, 100) 120x28 on a 2x capture: the pin's bottom-left tip sits on (320, 200), off the text.
    expect(annotationBadgeCenter({ x: 40, y: 100, width: 120, height: 28 }, 2, 2400, 1600, 26)).toEqual({ cx: 346, cy: 174 });
    // Full-width banner flush with the top-right of the image keeps the whole circle inside.
    expect(annotationBadgeCenter({ x: 0, y: 0, width: 1200, height: 80 }, 2, 2400, 1600, 26)).toEqual({ cx: 2372, cy: 28 });
  });

  test("computeCropBox scales by DPR, adds context padding, and clamps to image bounds", () => {
    expect(computeCropBox({ x: 100, y: 50, width: 80, height: 30 }, 2, 2000, 1200, 20)).toEqual({
      sx: 160,
      sy: 60,
      sw: 240,
      sh: 140,
    });
    // Clamped at top-left and bottom-right edges.
    expect(computeCropBox({ x: 5, y: 5, width: 500, height: 400 }, 2, 800, 600, 24)).toEqual({
      sx: 0,
      sy: 0,
      sw: 800,
      sh: 600,
    });
  });

  test("unionRect and rectsIntersect compute group and marquee bounds accurately", () => {
    expect(
      unionRect([
        { x: 10, y: 20, width: 40, height: 10 },
        { x: 30, y: 5, width: 100, height: 50 },
      ]),
    ).toEqual({ x: 10, y: 5, width: 120, height: 50 });
    expect(rectsIntersect({ x: 0, y: 0, width: 20, height: 20 }, { x: 15, y: 15, width: 20, height: 20 })).toBe(true);
    expect(rectsIntersect({ x: 0, y: 0, width: 10, height: 10 }, { x: 20, y: 20, width: 10, height: 10 })).toBe(false);
  });

  test("extractReactComponents reads component names from React fiber chains and ignores host tags", () => {
    const fakeEl = {
      __reactFiber$xyz: {
        type: "button",
        return: {
          type: { displayName: "ActionButton" },
          return: {
            type: function TicketCard() {},
            return: { type: "div", return: null },
          },
        },
      },
    } as unknown as Element;
    expect(extractReactComponents(fakeEl)).toEqual(["TicketCard", "ActionButton"]);
  });

  test("compactOuterHtml strips verbose SVG paths and data URIs cleanly", () => {
    const fakeEl = {
      outerHTML: '<button class="icon"><svg viewBox="0 0 24 24"><path d="M0 0 L999 999"/></svg><img src="data:image/png;base64,AAAA"/> Save</button>',
    } as unknown as Element;
    const html = compactOuterHtml(fakeEl);
    expect(html).toContain("<svg>…</svg>");
    expect(html).toContain('src="data:…"');
    expect(html).not.toContain("M0 0 L999 999");
  });

  test("resolvePinMarkerPosition anchors to the top-right corner via document scroll and live element rects, hiding when off-screen", () => {
    const vp = { width: 1200, height: 800 };
    // Pinned at viewport (100, 500) while scrolled 200px down -> docY = 700.
    const marker = { docX: 100, docY: 700 };
    // Scrolling further down to 500px moves badge up to viewport y = 200 (does NOT stick at 500!).
    expect(resolvePinMarkerPosition(marker, { x: 0, y: 500 }, vp)).toEqual({ x: 100, y: 200 });
    // Scrolling past it (y = 800 -> viewport y = -100) hides it instead of clamping to top edge.
    expect(resolvePinMarkerPosition(marker, { x: 0, y: 800 }, vp)).toBeNull();
    // Without a live rect, the saved anchor width shifts the pin to the target's top-right corner.
    expect(resolvePinMarkerPosition({ ...marker, width: 80 }, { x: 0, y: 500 }, vp)).toEqual({ x: 180, y: 200 });
    // When a live element rect is resolved, prefer its exact current top-right corner.
    expect(resolvePinMarkerPosition(marker, { x: 0, y: 500 }, vp, { x: 42, y: 310, width: 200, height: 40 })).toEqual({ x: 242, y: 310 });
    // Collapsed zero-height or zero-width live rects at (0, 0) must fall back to saved document coords, never cluster at top-left.
    expect(resolvePinMarkerPosition(marker, { x: 0, y: 500 }, vp, { x: 0, y: 0, width: 240, height: 0 })).toEqual({ x: 100, y: 200 });
    expect(resolvePinMarkerPosition(marker, { x: 0, y: 500 }, vp, { x: 0, y: 0, width: 0, height: 40 })).toEqual({ x: 100, y: 200 });
    // Full-width elements at (0, 0) keep the up-right pill (~34x24 past its tip) fully inside the viewport.
    expect(resolvePinMarkerPosition({ docX: 0, docY: 0 }, { x: 0, y: 0 }, vp, { x: 0, y: 0, width: 1200, height: 900 })).toEqual({ x: 1158, y: 28 });
    // Scrolling a tall corner-anchored element well past the top edge still hides it cleanly.
    expect(resolvePinMarkerPosition({ docX: 0, docY: 0 }, { x: 0, y: 200 }, vp, { x: 0, y: -200, width: 1200, height: 900 })).toBeNull();
  });
});

describe("Side Panel session formatting, search filtering, and terminal zoom", () => {
  const sampleSessions: ChromeSessionSummary[] = [
    {
      key: "hc:t1h",
      target: "t1h",
      backend: "hc",
      terminalAddress: "t1h",
      hcAddress: "t1h",
      name: "devhq v2",
      where: "Projects / devhq v2",
      harness: "claude",
      machine: "dev-server",
      folder: "/home/dev/devhq-redesign",
      ticketSlug: null,
      ticketTitle: null,
      status: "done",
      blockedKind: null,
      message: null,
      controllable: true,
      reachable: true,
    },
    {
      key: "hc:t3w",
      target: "t3w",
      backend: "hc",
      terminalAddress: "t3w",
      hcAddress: "t3w",
      name: "Payroll Engine — Billing integration",
      where: "Projects / Payroll Engine",
      harness: "claude",
      machine: "dev-server",
      folder: "/home/dev/projects/payroll-api",
      ticketSlug: null,
      ticketTitle: null,
      status: "done",
      blockedKind: null,
      message: null,
      controllable: true,
      reachable: true,
    },
    {
      key: "hc:t3v",
      target: "t3v",
      backend: "hc",
      terminalAddress: "t3v",
      hcAddress: "t3v",
      name: "UX triage bottleneck",
      where: "main / UX triage bottleneck",
      harness: "agy",
      machine: "dev-server",
      folder: "/home/dev/ledger-api",
      ticketSlug: null,
      ticketTitle: null,
      status: "working",
      blockedKind: null,
      message: null,
      controllable: true,
      reachable: true,
    },
  ];

  test("clamps terminal font size safely within bounds", () => {
    expect(clampTermFontSize(undefined)).toBe(TERM_FONT_DEFAULT);
    expect(clampTermFontSize("bad")).toBe(TERM_FONT_DEFAULT);
    expect(clampTermFontSize(2)).toBe(TERM_FONT_MIN);
    expect(clampTermFontSize(40)).toBe(TERM_FONT_MAX);
    expect(clampTermFontSize(14.4)).toBe(14);
  });

  test("groups sessions by Herdr space, shows human names, and filters by multi-token search", () => {
    expect(sessionSpace(sampleSessions[0])).toBe("Projects");
    expect(sessionSpace(sampleSessions[2])).toBe("main");
    expect(sessionTitle(sampleSessions[1])).toBe("Payroll Engine — Billing integration");
    expect(sessionSubtitle(sampleSessions[0])).toBe("claude · t1h · ~/devhq-redesign");

    const all = groupAndFilterSessions(sampleSessions, "");
    expect(all.map((g) => g.space)).toEqual(["main", "Projects"]);
    expect(all[1].items.map((s) => s.hcAddress)).toEqual(["t1h", "t3w"]);

    // Substring match by name, harness, ID, or status
    const billing = groupAndFilterSessions(sampleSessions, "billing claude");
    expect(billing).toHaveLength(1);
    expect(billing[0].items.map((s) => s.hcAddress)).toEqual(["t3w"]);

    const working = groupAndFilterSessions(sampleSessions, "working agy");
    expect(working).toHaveLength(1);
    expect(working[0].items.map((s) => s.hcAddress)).toEqual(["t3v"]);

    expect(groupAndFilterSessions(sampleSessions, "nonexistent")).toEqual([]);
  });

  test("pins live Orchestrators first in Session Picker, searches by orch/project, and matches project for tab", () => {
    const orchPayroll: ChromeSessionSummary = {
      key: "hc:t9a",
      target: "t9a",
      backend: "hc",
      terminalAddress: "t9a",
      hcAddress: "t9a",
      name: "payroll-api Orchestrator",
      where: "Orchestrators / payroll-api Orchestrator",
      role: "orchestrator",
      project: "payroll-api",
      harness: "agy",
      machine: "dev-server",
      folder: "/home/dev/projects/payroll-api",
      ticketSlug: null,
      ticketTitle: null,
      status: "idle",
      blockedKind: null,
      message: null,
      controllable: true,
      reachable: true,
    };
    const orchDevhq: ChromeSessionSummary = {
      ...orchPayroll,
      key: "hc:t9b",
      target: "t9b",
      hcAddress: "t9b",
      name: "devhq Orchestrator",
      where: "Orchestrators / devhq Orchestrator",
      project: "devhq",
      folder: "/home/dev/projects/devhq",
    };

    expect(isOrchestratorSession(orchPayroll)).toBe(true);
    expect(isOrchestratorSession(sampleSessions[0])).toBe(false);
    expect(sessionSpace(orchPayroll)).toBe(ORCHESTRATOR_GROUP_NAME);

    const grouped = groupAndFilterSessions([...sampleSessions, orchPayroll, orchDevhq], "");
    // Orchestrators group is always pinned first ahead of main & Projects.
    expect(grouped.map((g) => g.space)).toEqual(["Orchestrators", "main", "Projects"]);
    expect(grouped[0].items.map((s) => s.project)).toEqual(["devhq", "payroll-api"]);

    // Multi-token search matches `orch` keyword and project name.
    const found = groupAndFilterSessions([...sampleSessions, orchPayroll, orchDevhq], "orch payroll-api");
    expect(found).toHaveLength(1);
    expect(found[0].items.map((s) => s.key)).toEqual(["hc:t9a"]);

    expect(findProjectOrchestrator([...sampleSessions, orchPayroll], "payroll-api")?.key).toBe("hc:t9a");
    expect(findProjectOrchestrator([...sampleSessions, orchPayroll], "docs-site")).toBeNull();

    const projects = [
      { name: "devhq", path: "/home/dev/projects/devhq" },
      { name: "payroll-api", path: "/home/dev/projects/payroll-api" },
    ];
    expect(guessProjectForTab({ url: "http://192.168.0.10:8169/claims", title: "payroll-api — Dashboard" }, projects)).toBe("payroll-api");
    expect(guessProjectForTab({ url: "http://ui.feat.devhq.localhost/", title: "App" }, projects)).toBe("devhq");
    expect(guessProjectForTab({ url: "http://localhost:3000/", title: "Unrelated" }, projects)).toBe("devhq");
    expect(guessProjectForTab(null, [])).toBeNull();
  });

  test("generates copyable macOS/Linux and Windows PowerShell in-place update commands", () => {
    const cmds = extensionUpdateCommands("192.168.0.10", 8558);
    expect(cmds.zipUrl).toBe("http://192.168.0.10:8558/chrome/extension.zip");
    expect(cmds.macLinux).toContain("curl -fsSL http://192.168.0.10:8558/chrome/extension.zip");
    expect(cmds.macLinux).toContain("unzip -oq /tmp/devhq-ext.zip -d ~/devhq-extension");
    expect(cmds.windows).toContain("curl.exe -fsSL http://192.168.0.10:8558/chrome/extension.zip");
    expect(cmds.windows).toContain("Expand-Archive -LiteralPath");
    expect(cmds.windows).toContain("'C:\\devhq-extension'");
    expect(cmds.windows).not.toContain("$HOME\\devhq-extension");

    // Custom install folders (including spaces) are safely quoted; unsafe roots fall back to defaults.
    const custom = extensionUpdateCommands("192.168.0.10", 8558, {
      macLinuxDir: "~/My Extensions/devhq",
      windowsDir: "D:\\Tools\\My Extensions\\devhq\\",
    });
    expect(custom.macLinux).toContain('"$HOME"/\'My Extensions/devhq\'');
    expect(custom.windows).toContain("'D:\\Tools\\My Extensions\\devhq'");
    expect(custom.windows).toContain("Remove-Item 'D:\\Tools\\My Extensions\\devhq\\*'");

    const unsafe = extensionUpdateCommands("192.168.0.10", 8558, {
      macLinuxDir: "/",
      windowsDir: "C:\\",
    });
    expect(unsafe.macLinux).toContain("~/devhq-extension");
    expect(unsafe.windows).toContain("'C:\\devhq-extension'");
  });

  test("formats installed beta version and update ranges cleanly", () => {
    expect(formatInstalledVersion("0.2.0-beta", "9fed4d62165e")).toBe("v0.2.0-beta · build 9fed4d6");
    expect(formatInstalledVersion("v0.2.0-beta", "dev")).toBe("v0.2.0-beta");
    expect(formatUpdateRange("0.2.0-beta", "1111111aaaa", "0.2.0-beta", "2222222bbbb")).toBe("v0.2.0-beta (1111111 → 2222222)");
    expect(formatUpdateRange("0.2.0-beta", "1111111aaaa", "0.3.0-beta", "2222222bbbb")).toBe("v0.2.0-beta → v0.3.0-beta (2222222)");
  });

  test("resolveTabSessionKey enforces per-tab isolation on BOTH local and non-local tabs via tabSessions", () => {
    const bindings = [
      { tabId: 10, sessionKey: "hc:t1h", boundBy: "user" as const },
      { tabId: 20, sessionKey: "hc:t3v", boundBy: "agent" as const },
    ];
    const preferredSessions = {
      "http://127.0.0.1:8558": "hc:t1h",
      "http://192.168.0.10:8169": "hc:t3w",
    };
    const tabSessions: Record<number, string> = {
      40: "hc:t1h",
      42: "hc:gone",
    };

    // 1. Direct tabSessions entry wins on local tabs too.
    expect(
      resolveTabSessionKey({
        tab: { tabId: 10, url: "http://127.0.0.1:8558/chart" },
        tabAllowed: true,
        tabSessions: { 10: "hc:t3v" },
        bindings,
        preferredSessions,
        sessions: sampleSessions,
        currentSessionKey: "hc:t3w",
      }),
    ).toBe("hc:t3v");

    // 2. User binding on the active local tab wins when tabSessions has no entry.
    expect(
      resolveTabSessionKey({
        tab: { tabId: 10, url: "http://127.0.0.1:8558/chart" },
        tabAllowed: true,
        tabSessions,
        bindings,
        preferredSessions,
        sessions: sampleSessions,
        currentSessionKey: "hc:t3w",
      }),
    ).toBe("hc:t1h");

    // 3. Switching to another local project origin uses that origin's preferred session even while another terminal is open.
    expect(
      resolveTabSessionKey({
        tab: { tabId: 20, url: "http://192.168.0.10:8169/claims" },
        tabAllowed: true,
        tabSessions,
        bindings, // tab 20 has an agent binding to hc:t3v; user origin pref hc:t3w must win over agent binding!
        preferredSessions,
        sessions: sampleSessions,
        currentSessionKey: "hc:t1h",
      }),
    ).toBe("hc:t3w");

    // 4. Switching to a brand-new local origin with no binding or preference returns null (NEVER leaks :8558's session!).
    expect(
      resolveTabSessionKey({
        tab: { tabId: 30, url: "http://localhost:3000/dashboard" },
        tabAllowed: true,
        tabSessions,
        bindings,
        preferredSessions,
        sessions: sampleSessions,
        currentSessionKey: "hc:t1h",
      }),
    ).toBeNull();

    // 5. Non-local tab bound in tabSessions resolves its exact bound session across tab switches.
    expect(
      resolveTabSessionKey({
        tab: { tabId: 40, url: "https://github.com/AntSan813/devhq" },
        tabAllowed: false,
        tabSessions,
        bindings,
        preferredSessions,
        sessions: sampleSessions,
        currentSessionKey: "hc:t3w",
      }),
    ).toBe("hc:t1h");

    // 6. Unbound non-local tab (e.g. Gmail, docs, chrome://newtab) returns null — NEVER leaks another tab's terminal!
    expect(
      resolveTabSessionKey({
        tab: { tabId: 41, url: "https://docs.anthropic.com/" },
        tabAllowed: false,
        tabSessions,
        bindings,
        preferredSessions,
        sessions: sampleSessions,
        currentSessionKey: "hc:t1h",
      }),
    ).toBeNull();

    // 7. Switching back to bound non-local tab 40 restores its bound session cleanly.
    expect(
      resolveTabSessionKey({
        tab: { tabId: 40, url: "https://github.com/AntSan813/devhq" },
        tabAllowed: false,
        tabSessions,
        bindings,
        preferredSessions,
        sessions: sampleSessions,
        currentSessionKey: null,
      }),
    ).toBe("hc:t1h");

    // 8. Dead/exited session keys in tabSessions never resolve.
    expect(
      resolveTabSessionKey({
        tab: { tabId: 42, url: "chrome://newtab/" },
        tabAllowed: false,
        tabSessions,
        bindings,
        preferredSessions,
        sessions: sampleSessions,
        currentSessionKey: "hc:t1h",
      }),
    ).toBeNull();

    // 9. Only when no active tab is detected (`tab: null`) does currentSessionKey stay preserved if live.
    expect(
      resolveTabSessionKey({
        tab: null,
        tabAllowed: false,
        tabSessions,
        bindings,
        preferredSessions,
        sessions: sampleSessions,
        currentSessionKey: "hc:t1h",
      }),
    ).toBe("hc:t1h");
    expect(
      resolveTabSessionKey({
        tab: null,
        tabAllowed: false,
        tabSessions,
        bindings,
        preferredSessions,
        sessions: sampleSessions,
        currentSessionKey: "hc:gone",
      }),
    ).toBeNull();

    expect(formatTabHost("http://192.168.0.10:8169/claims")).toBe("192.168.0.10:8169");
    expect(formatTabHost("https://github.com/AntSan813/devhq")).toBe("github.com");
    expect(formatTabHost("chrome://newtab/")).toBe("this tab");
    expect(formatTabHost(null)).toBe("this tab");
  });

  test("saved hub profile helpers validate local/LAN hosts, upsert without duplicates, match active hub, and remove cleanly", () => {
    const clean = normalizeSavedHubs([
      { id: "h1", name: "dev-server", host: "192.168.0.10", port: 8558, token: "abc", updatedAt: 100 },
      { id: "h1", name: "dup-id", host: "127.0.0.1", port: 8558, token: "xyz", updatedAt: 200 },
      { id: "bad-public", name: "Evil", host: "8.8.8.8", port: 8558, token: "nope", updatedAt: 300 },
      { id: "bad-port", name: "Bad port", host: "127.0.0.1", port: 99999, token: "nope", updatedAt: 400 },
    ]);
    expect(clean).toEqual([
      { id: "h1", name: "dev-server", host: "192.168.0.10", port: 8558, token: "abc", updatedAt: 100 },
    ]);

    const added = upsertSavedHub(clean, { name: "Local Dev", host: "127.0.0.1", port: 8558, token: "tok-local" }, 500);
    expect(added).toHaveLength(2);
    expect(added[0]).toMatchObject({ name: "Local Dev", host: "127.0.0.1", port: 8558, token: "tok-local", updatedAt: 500 });

    // Upserting same host+port updates existing entry in place instead of duplicating.
    const updated = upsertSavedHub(added, { name: "Dev Server", host: "192.168.0.10", port: 8558, token: "abc2" }, 600);
    expect(updated).toHaveLength(2);
    expect(updated[0]).toEqual({ id: "h1", name: "Dev Server", host: "192.168.0.10", port: 8558, token: "abc2", updatedAt: 600 });

    // Refuses public internet hosts cleanly.
    expect(upsertSavedHub(updated, { name: "Public", host: "example.com", port: 8558, token: "x" }, 700)).toEqual(updated);

    expect(findMatchingSavedHub(updated, { host: "192.168.0.10", port: 8558, token: "abc2" })?.id).toBe("h1");
    expect(findMatchingSavedHub(updated, { host: "127.0.0.1", port: 9000 })).toBeNull();

    const afterRemove = removeSavedHub(updated, "h1");
    expect(afterRemove).toHaveLength(1);
    expect(afterRemove[0].host).toBe("127.0.0.1");
  });

  test("groups multi-machine sessions cleanly: Orchestrators -> local spaces -> remote Machine groups -> local Shells, with SHELL/AUTH/host badges", () => {
    const orch: ChromeSessionSummary = {
      key: "hc:t9a",
      target: "t9a",
      backend: "hc",
      kind: "agent",
      isHome: true,
      terminalAddress: "t9a",
      hcAddress: "t9a",
      name: "devhq Orchestrator",
      where: "Orchestrators / devhq Orchestrator",
      role: "orchestrator",
      project: "devhq",
      harness: "agy",
      machine: "dev-server",
      folder: "/home/dev/projects/devhq",
      ticketSlug: null,
      ticketTitle: null,
      status: "idle",
      blockedKind: null,
      message: null,
      controllable: true,
      reachable: true,
    };
    const homeShell: ChromeSessionSummary = {
      key: "hc:t15",
      target: "t15",
      backend: "hc",
      kind: "shell",
      isHome: true,
      terminalAddress: "t15",
      hcAddress: "t15",
      name: "zsh",
      where: "Shells / zsh",
      role: null,
      project: null,
      harness: "shell",
      machine: "dev-server",
      folder: "/home/dev",
      ticketSlug: null,
      ticketTitle: null,
      status: "unknown",
      blockedKind: null,
      message: null,
      controllable: true,
      reachable: true,
    };
    const hostAuth: ChromeSessionSummary = {
      ...homeShell,
      key: "hc:t22",
      target: "t22",
      terminalAddress: "t22",
      hcAddress: "t22",
      name: "Login alpha-box",
      where: "Host Auth / Login alpha-box",
      role: "host-auth",
    };
    const remoteAgent: ChromeSessionSummary = {
      key: "hc:alpha-box/t2",
      target: "alpha-box/t2",
      backend: "hc",
      kind: "agent",
      isHome: false,
      terminalAddress: "alpha-box/t2",
      hcAddress: "alpha-box/t2",
      name: "Home network backup",
      where: "~ / main",
      role: null,
      project: null,
      harness: "claude",
      machine: "alpha-box",
      folder: "/root",
      ticketSlug: null,
      ticketTitle: null,
      status: "idle",
      blockedKind: null,
      message: null,
      controllable: true,
      reachable: true,
    };
    const remoteShell: ChromeSessionSummary = {
      ...remoteAgent,
      key: "hc:alpha-box/t3",
      target: "alpha-box/t3",
      terminalAddress: "alpha-box/t3",
      hcAddress: "alpha-box/t3",
      kind: "shell",
      harness: "shell",
      name: "bash",
      status: "unknown",
    };

    expect(isPlainShellSession(homeShell)).toBe(true);
    expect(isPlainShellSession(remoteAgent)).toBe(false);
    expect(isHostAuthSession(hostAuth)).toBe(true);
    expect(isRemoteSession(remoteAgent)).toBe(true);
    expect(isRemoteSession(remoteShell)).toBe(true);
    expect(isRemoteSession(homeShell)).toBe(false);

    expect(sessionBadgeKind(orch)).toBe("orch");
    expect(sessionBadgeKind(hostAuth)).toBe("auth");
    expect(sessionBadgeKind(homeShell)).toBe("shell");
    expect(sessionBadgeKind(remoteShell)).toBe("shell");
    expect(sessionBadgeKind(remoteAgent)).toBeNull();

    expect(sessionSpace(remoteAgent)).toBe(`${REMOTE_GROUP_PREFIX}alpha-box`);
    expect(sessionSpace(remoteShell)).toBe(`${REMOTE_GROUP_PREFIX}alpha-box`);
    expect(sessionSpace(homeShell)).toBe(SHELLS_GROUP_NAME);
    expect(sessionMachineLabel(homeShell)).toBe("dev-server");
    expect(sessionMachineLabel(remoteAgent)).toBe("alpha-box");
    expect(sessionMachineLabel({ machine: "" })).toBe("home");

    const groups = groupAndFilterSessions(
      [homeShell, remoteShell, sampleSessions[0], remoteAgent, hostAuth, orch],
      "",
    );
    expect(groups.map((g) => [g.space, g.kind])).toEqual([
      [ORCHESTRATOR_GROUP_NAME, "orchestrators"],
      ["Projects", "local"],
      ["Machine · alpha-box", "remote"],
      [SHELLS_GROUP_NAME, "shells"],
    ]);
    // Inside remote machine group, agents appear before plain shells so both stay grouped under their host.
    expect(groups[2].items.map((s) => s.key)).toEqual(["hc:alpha-box/t2", "hc:alpha-box/t3"]);

    // Search filters cleanly by remote + machine name + shell keyword.
    const alphaBoxShells = groupAndFilterSessions([homeShell, remoteShell, remoteAgent], "remote alpha-box shell");
    expect(alphaBoxShells).toHaveLength(1);
    expect(alphaBoxShells[0].items.map((s) => s.key)).toEqual(["hc:alpha-box/t3"]);
  });
});

describe("Canvas disconnect resilience & MV3 bootstrap helpers", () => {
  test("terminal reconnect backoff follows 400ms -> 1s -> 2s -> 4s cap and escalates tone after retries", () => {
    expect(Array.from(TERM_RECONNECT_DELAYS_MS)).toEqual([400, 1000, 2000, 4000]);
    expect(termReconnectDelayMs(-1)).toBe(400);
    expect(termReconnectDelayMs(0)).toBe(400);
    expect(termReconnectDelayMs(1)).toBe(1000);
    expect(termReconnectDelayMs(2)).toBe(2000);
    expect(termReconnectDelayMs(3)).toBe(4000);
    expect(termReconnectDelayMs(99)).toBe(4000);

    expect(termReconnectStatusTone(0)).toBe("warn");
    expect(termReconnectStatusTone(1)).toBe("warn");
    expect(termReconnectStatusTone(2)).toBe("warn");
    expect(termReconnectStatusTone(3)).toBe("error");
    expect(termReconnectStatusTone(10)).toBe("error");
  });

  test("decideLiveTermAttachAction never short-circuits CLOSING/CLOSED sockets, yet avoids tight-looping refused/ended", () => {
    // No existing terminal -> attach
    expect(
      decideLiveTermAttachAction({ existing: null, nextSessionKey: "hc:t1", nextTarget: "t1" }),
    ).toBe("attach");

    // Active OPEN or CONNECTING socket for same session/target -> reuse
    expect(
      decideLiveTermAttachAction({
        existing: { sessionKey: "hc:t1", target: "t1", readyState: WS_READY_OPEN, autoReconnectBlocked: false },
        nextSessionKey: "hc:t1",
        nextTarget: "t1",
      }),
    ).toBe("reuse");
    expect(
      decideLiveTermAttachAction({
        existing: { sessionKey: "hc:t1", target: "t1", readyState: WS_READY_CONNECTING, autoReconnectBlocked: false },
        nextSessionKey: "hc:t1",
        nextTarget: "t1",
      }),
    ).toBe("reuse");

    // Zombie CLOSING / CLOSED socket for same session -> MUST re-attach, never short-circuit!
    expect(
      decideLiveTermAttachAction({
        existing: { sessionKey: "hc:t1", target: "t1", readyState: WS_READY_CLOSING, autoReconnectBlocked: false },
        nextSessionKey: "hc:t1",
        nextTarget: "t1",
      }),
    ).toBe("attach");
    expect(
      decideLiveTermAttachAction({
        existing: { sessionKey: "hc:t1", target: "t1", readyState: WS_READY_CLOSED, autoReconnectBlocked: false },
        nextSessionKey: "hc:t1",
        nextTarget: "t1",
      }),
    ).toBe("attach");

    // Server refused/ended -> do NOT tight-loop on render(), unless user clicks Reconnect (force: true)
    expect(
      decideLiveTermAttachAction({
        existing: { sessionKey: "hc:t1", target: "t1", readyState: WS_READY_CLOSED, autoReconnectBlocked: true },
        nextSessionKey: "hc:t1",
        nextTarget: "t1",
      }),
    ).toBe("skip_blocked");
    expect(
      decideLiveTermAttachAction({
        existing: { sessionKey: "hc:t1", target: "t1", readyState: WS_READY_CLOSED, autoReconnectBlocked: true },
        nextSessionKey: "hc:t1",
        nextTarget: "t1",
        force: true,
      }),
    ).toBe("attach");

    // Switching sessions or targets always attaches even if prior socket was open or blocked
    expect(
      decideLiveTermAttachAction({
        existing: { sessionKey: "hc:t1", target: "t1", readyState: WS_READY_OPEN, autoReconnectBlocked: false },
        nextSessionKey: "hc:t2",
        nextTarget: "t2",
      }),
    ).toBe("attach");
    expect(
      decideLiveTermAttachAction({
        existing: { sessionKey: "hc:t1", target: "t1", readyState: WS_READY_CLOSED, autoReconnectBlocked: true },
        nextSessionKey: "hc:t2",
        nextTarget: "t2",
      }),
    ).toBe("attach");
  });

  test("shouldAutoReconnectTerminal rejects intentional detaches, refused/ended sessions, offline state, and switched sessions", () => {
    const base = {
      detached: false,
      autoReconnectBlocked: false,
      connection: "connected" as const,
      selectedSessionKey: "hc:t1",
      selectedSessionControllable: true,
      termSessionKey: "hc:t1",
    };
    expect(shouldAutoReconnectTerminal(base)).toBe(true);
    expect(shouldAutoReconnectTerminal({ ...base, detached: true })).toBe(false);
    expect(shouldAutoReconnectTerminal({ ...base, autoReconnectBlocked: true })).toBe(false);
    expect(shouldAutoReconnectTerminal({ ...base, connection: "disconnected" })).toBe(false);
    expect(shouldAutoReconnectTerminal({ ...base, connection: "connecting" })).toBe(false);
    expect(shouldAutoReconnectTerminal({ ...base, selectedSessionKey: "hc:t2" })).toBe(false);
    expect(shouldAutoReconnectTerminal({ ...base, selectedSessionKey: null })).toBe(false);
    expect(shouldAutoReconnectTerminal({ ...base, selectedSessionControllable: false })).toBe(false);
  });

  test("MV3 port reconnect backoff and outbound queue deduplicate STATE_GET and bound queue size", () => {
    expect(Array.from(PORT_RECONNECT_DELAYS_MS)).toEqual([150, 500, 1500]);
    expect(portReconnectDelayMs(0)).toBe(150);
    expect(portReconnectDelayMs(1)).toBe(500);
    expect(portReconnectDelayMs(2)).toBe(1500);
    expect(portReconnectDelayMs(8)).toBe(1500);

    let q: { type: string; id?: number }[] = [];
    q = enqueuePanelMessage(q, { type: "STATE_GET" });
    q = enqueuePanelMessage(q, { type: "STATE_GET" });
    q = enqueuePanelMessage(q, { type: "THREAD_REPLY", id: 1 });
    q = enqueuePanelMessage(q, { type: "SESSION_BIND", id: 2 });
    expect(q).toEqual([
      { type: "STATE_GET" },
      { type: "THREAD_REPLY", id: 1 },
      { type: "SESSION_BIND", id: 2 },
    ]);

    // Caps queue length by keeping the newest messages
    let capped: { type: string; id: number }[] = [];
    for (let i = 1; i <= 5; i++) {
      capped = enqueuePanelMessage(capped, { type: "THREAD_REPLY", id: i }, 3);
    }
    expect(capped.map((m) => m.id)).toEqual([3, 4, 5]);
  });

  test("selectActiveTabCandidate prefers preferredWindowId first and preserves previous activeTab during DevTools/Side Panel focus shifts", () => {
    const win1Tab = { id: 10, windowId: 1, url: "http://127.0.0.1:8558/", active: true };
    const win2Tab = { id: 20, windowId: 2, url: "http://192.168.0.10:8169/", active: true };
    const win1Bg = { id: 11, windowId: 1, url: "https://example.com/", active: false };

    // 1. preferredWindowId beats stale lastFocusedTabs
    expect(
      selectActiveTabCandidate({
        allTabs: [win1Tab, win1Bg, win2Tab],
        lastFocusedTabs: [win1Tab],
        preferredWindowId: 2,
        previousActiveTabId: 10,
      })?.id,
    ).toBe(20);

    // 2. DevTools windowId has no normal tabs and lastFocusedTabs is empty -> keep previous activeTab if still open!
    expect(
      selectActiveTabCandidate({
        allTabs: [win1Tab, win1Bg],
        lastFocusedTabs: [],
        preferredWindowId: 999,
        previousActiveTabId: 10,
      })?.id,
    ).toBe(10);

    // 3. When focus shifts away from Chrome and no preferredWindowId is given -> keep previous activeTab if still open
    expect(
      selectActiveTabCandidate({
        allTabs: [win1Tab, win2Tab],
        lastFocusedTabs: [],
        previousActiveTabId: 20,
      })?.id,
    ).toBe(20);

    // 4. If previous activeTab was closed and lastFocusedTabs is empty -> fall back to any active tab
    expect(
      selectActiveTabCandidate({
        allTabs: [win1Tab, win1Bg],
        lastFocusedTabs: [],
        previousActiveTabId: 20,
      })?.id,
    ).toBe(10);

    // 5. Normal lastFocusedTabs wins when no preferredWindowId is set
    expect(
      selectActiveTabCandidate({
        allTabs: [win1Tab, win2Tab],
        lastFocusedTabs: [win2Tab],
        previousActiveTabId: 10,
      })?.id,
    ).toBe(20);
  });

  test("pruneClosedTabSessions never prunes before storage finishes loading", () => {
    const open = new Set([10]);
    const initial = { 10: "hc:t1", 20: "hc:t2" };

    // Before storageLoaded: MUST NOT prune
    expect(pruneClosedTabSessions(initial, open, false)).toEqual({
      tabSessions: { 10: "hc:t1", 20: "hc:t2" },
      pruned: false,
    });

    // Empty openTabIds: MUST NOT wipe
    expect(pruneClosedTabSessions(initial, new Set(), true)).toEqual({
      tabSessions: { 10: "hc:t1", 20: "hc:t2" },
      pruned: false,
    });

    // After storageLoaded with live tabs: prunes closed tab 20, keeps open tab 10
    expect(pruneClosedTabSessions(initial, open, true)).toEqual({
      tabSessions: { 10: "hc:t1" },
      pruned: true,
    });
  });

  test("computeBindingsToResync restores tabSessions and origin preferences after server restart without touching live user bindings or dead sessions", () => {
    const allowedTabs = [
      { tabId: 10, windowId: 1, url: "http://127.0.0.1:8558/chart", title: "devhq", active: true, updatedAt: 1 },
      { tabId: 20, windowId: 1, url: "http://192.168.0.10:8169/claims", title: "payroll-api", active: false, updatedAt: 1 },
      { tabId: 30, windowId: 1, url: "http://localhost:3000/app", title: "already bound", active: false, updatedAt: 1 },
      { tabId: 40, windowId: 1, url: "http://localhost:4000/dead", title: "dead session", active: false, updatedAt: 1 },
      { tabId: 50, windowId: 1, url: "https://github.com/AntSan813/devhq", title: "public", active: false, updatedAt: 1 },
    ];
    const resync = computeBindingsToResync({
      allowedTabs,
      serverBindings: [
        // Tab 30 already has a live user binding on the server -> skip
        { tabId: 30, sessionKey: "hc:t3", boundBy: "user" },
        // Tab 20 only has an agent binding -> local user preference must still resync
        { tabId: 20, sessionKey: "hc:t3", boundBy: "agent" },
      ],
      tabSessions: {
        10: "hc:t1",
        40: "hc:gone",
        50: "hc:t1",
      },
      preferredSessions: {
        "http://192.168.0.10:8169": "hc:t2",
      },
      sessions: [{ key: "hc:t1" }, { key: "hc:t2" }, { key: "hc:t3" }],
    });

    expect(resync).toEqual([
      { tabId: 10, sessionKey: "hc:t1", url: "http://127.0.0.1:8558/chart", title: "devhq" },
      { tabId: 20, sessionKey: "hc:t2", url: "http://192.168.0.10:8169/claims", title: "payroll-api" },
    ]);
  });

  test("background.ts gates early tab/port events on bootstrap() ready, keeps activeTab on DevTools focus, and resyncs bindings after server welcome", () => {
    const harness = `
      const listeners = {
        onActivated: [],
        onFocusChanged: [],
        onRemoved: [],
        onUpdated: [],
        onMessage: [],
        onConnect: [],
        onCommand: [],
        onAlarm: [],
      };
      let releaseStorage;
      const storageGate = new Promise((r) => { releaseStorage = r; });
      const localStore = {
        devhq_settings: { host: "127.0.0.1", port: 8558, token: "test-token" },
        devhq_preferred_sessions: { "http://192.168.0.10:8169": "hc:t2" },
        devhq_selected_session: "hc:t1",
      };
      let sessionStore = { devhq_tab_sessions: { 10: "hc:t1" } };
      let openTabs = [
        { id: 10, windowId: 1, url: "http://127.0.0.1:8558/chart", title: "devhq", active: true, status: "complete" },
        { id: 20, windowId: 2, url: "http://192.168.0.10:8169/claims", title: "payroll-api", active: true, status: "complete" },
      ];
      let lastFocusedTabs = [openTabs[0]];
      const sessionWrites = [];
      const wsInstances = [];
      const wsSent = [];

      class FakeWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;
        constructor(url) {
          this.url = url;
          this.readyState = FakeWebSocket.CONNECTING;
          this._listeners = new Map();
          wsInstances.push(this);
        }
        addEventListener(type, fn) {
          if (!this._listeners.has(type)) this._listeners.set(type, []);
          this._listeners.get(type).push(fn);
        }
        emit(type, ev = {}) {
          for (const fn of this._listeners.get(type) ?? []) fn(ev);
        }
        send(data) {
          wsSent.push(JSON.parse(data));
        }
        close(code = 1000, reason = "") {
          this.readyState = FakeWebSocket.CLOSED;
          this.emit("close", { code, reason });
        }
      }
      globalThis.WebSocket = FakeWebSocket;
      globalThis.__DEVHQ_EXT_BUILD_ID__ = "testbuild123";
      globalThis.__DEVHQ_EXT_VERSION__ = "0.2.0-beta";
      globalThis.chrome = {
        runtime: {
          id: "testext",
          getManifest: () => ({ version: "0.2.0", version_name: "0.2.0-beta" }),
          onConnect: { addListener: (fn) => listeners.onConnect.push(fn) },
          onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
        },
        tabs: {
          query: async (q) => (q && q.lastFocusedWindow ? lastFocusedTabs : openTabs),
          get: async (id) => openTabs.find((t) => t.id === id),
          sendMessage: async () => ({}),
          onActivated: { addListener: (fn) => listeners.onActivated.push(fn) },
          onRemoved: { addListener: (fn) => listeners.onRemoved.push(fn) },
          onUpdated: { addListener: (fn) => listeners.onUpdated.push(fn) },
        },
        windows: {
          WINDOW_ID_NONE: -1,
          onFocusChanged: { addListener: (fn) => listeners.onFocusChanged.push(fn) },
        },
        storage: {
          local: {
            get: async () => { await storageGate; return { ...localStore }; },
            set: async (items) => { Object.assign(localStore, items); },
          },
          session: {
            get: async () => { await storageGate; return { ...sessionStore }; },
            set: async (items) => { sessionWrites.push(items); Object.assign(sessionStore, items); },
          },
        },
        sidePanel: { setPanelBehavior: async () => {} },
        alarms: { create: () => {}, onAlarm: { addListener: (fn) => listeners.onAlarm.push(fn) } },
        commands: { onCommand: { addListener: (fn) => listeners.onCommand.push(fn) } },
        scripting: { executeScript: async () => {} },
      };

      await import(${JSON.stringify(resolve(EXT, "src", "background.ts"))});

      // Fire port connect + STATE_GET + tab activation BEFORE storage finishes loading!
      const snapshots = [];
      const portListeners = { msg: [], disc: [] };
      const fakePort = {
        name: "devhq-sidepanel",
        postMessage: (m) => snapshots.push(m),
        onMessage: { addListener: (fn) => portListeners.msg.push(fn) },
        onDisconnect: { addListener: (fn) => portListeners.disc.push(fn) },
      };
      listeners.onConnect[0](fakePort);
      portListeners.msg[0]({ type: "STATE_GET" });
      listeners.onActivated[0]({ tabId: 20, windowId: 2 });

      await new Promise((r) => setTimeout(r, 20));
      // Before storage loads, ZERO snapshots (no premature no_token / empty tabSessions!) and zero session prunes.
      if (snapshots.length !== 0) throw new Error("Expected 0 snapshots before bootstrap ready, got " + snapshots.length);
      if (sessionWrites.length !== 0) throw new Error("Expected 0 session writes before bootstrap ready");

      // Release storage -> bootstrap completes!
      releaseStorage();
      await new Promise((r) => setTimeout(r, 30));

      const connectionsSeen = snapshots.filter((m) => m.type === "STATE_SNAPSHOT").map((m) => m.state.connection);
      if (connectionsSeen.includes("no_token")) {
        throw new Error("Unexpected no_token snapshot with configured token: " + JSON.stringify(connectionsSeen));
      }
      const latestBeforeWelcome = snapshots[snapshots.length - 1].state;
      if (latestBeforeWelcome.activeTab?.tabId !== 20) {
        throw new Error("Expected preferredWindowId=2 active tab 20, got " + JSON.stringify(latestBeforeWelcome.activeTab));
      }
      if (latestBeforeWelcome.tabSessions[10] !== "hc:t1") {
        throw new Error("Expected loaded tabSessions[10]=hc:t1, got " + JSON.stringify(latestBeforeWelcome.tabSessions));
      }

      // Simulate DevTools focus shift: lastFocusedTabs=[] and unknown windowId=999 -> MUST keep activeTab=20!
      lastFocusedTabs = [];
      listeners.onFocusChanged[0](999);
      await new Promise((r) => setTimeout(r, 20));
      const afterDevToolsFocus = snapshots[snapshots.length - 1].state;
      if (afterDevToolsFocus.activeTab?.tabId !== 20) {
        throw new Error("Expected activeTab=20 preserved across DevTools focus, got " + JSON.stringify(afterDevToolsFocus.activeTab));
      }

      // Simulate server welcome with empty bindings (after devhq serve restart) -> MUST resync both tab 10 and tab 20!
      const sock = wsInstances[wsInstances.length - 1];
      sock.readyState = FakeWebSocket.OPEN;
      sock.emit("open");
      sock.emit("message", {
        data: JSON.stringify({
          type: "welcome",
          version: 1,
          sessions: [
            { key: "hc:t1", target: "t1", controllable: true, status: "idle", harness: "claude", machine: "home", folder: "/a", reachable: true },
            { key: "hc:t2", target: "t2", controllable: true, status: "idle", harness: "claude", machine: "home", folder: "/b", reachable: true },
          ],
          projects: [],
          bindings: [],
          threads: [],
        }),
      });
      await new Promise((r) => setTimeout(r, 20));

      const resyncedBinds = wsSent.filter((m) => m.type === "session.bind");
      if (resyncedBinds.length !== 2) {
        throw new Error("Expected 2 resynced session.bind messages, got " + JSON.stringify(resyncedBinds));
      }
      const latestAfterWelcome = snapshots[snapshots.length - 1].state;
      const boundTabIds = latestAfterWelcome.bindings.map((b) => b.tabId).sort((a, b) => a - b);
      if (JSON.stringify(boundTabIds) !== "[10,20]") {
        throw new Error("Expected optimistic bindings for [10,20], got " + JSON.stringify(latestAfterWelcome.bindings));
      }

      console.log(JSON.stringify({ ok: true, resyncedBinds: resyncedBinds.map((b) => [b.tabId, b.sessionKey]), activeTabId: afterDevToolsFocus.activeTab.tabId }));
    `;
    const res = Bun.spawnSync([process.execPath, "-e", harness], { cwd: ROOT });
    if (res.exitCode !== 0) {
      throw new Error(`background.ts MV3 harness failed:\nSTDOUT: ${res.stdout.toString()}\nSTDERR: ${res.stderr.toString()}`);
    }
    const parsed = JSON.parse(res.stdout.toString().trim()) as {
      ok: boolean;
      resyncedBinds: [number, string][];
      activeTabId: number;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.activeTabId).toBe(20);
    expect(parsed.resyncedBinds).toEqual([
      [10, "hc:t1"],
      [20, "hc:t2"],
    ]);
  });

  test("persists, validates, prunes, and restores per-(tabId, pageKey) annotation drafts cleanly", () => {
    const sampleEl = {
      selector: "#hero > button.cta",
      tag: "button",
      id: null,
      classes: ["cta"],
      role: "button",
      ariaLabel: "Save",
      text: "Save",
      outerHtml: "<button>Save</button>",
      rect: { x: 20, y: 40, width: 100, height: 36 },
      computedStyles: {},
    };
    const now = 1_700_000_000_000;
    const draft = normalizeAnnotationDraft({
      pageKey: "http://192.168.0.10:8558/chart/?filter=open#top",
      kind: "element",
      elements: [sampleEl],
      regionRect: { x: 20.4, y: 40.6, width: 100.2, height: 35.8 },
      note: "Keep this comment across HMR & reload!",
      includeScreenshot: true,
      updatedAt: now,
    });
    expect(draft).not.toBeNull();
    expect(draft!.pageKey).toBe("http://192.168.0.10:8558/chart");
    expect(draft!.regionRect).toEqual({ x: 20, y: 41, width: 100, height: 36 });

    // Malformed payloads are rejected cleanly.
    expect(normalizeAnnotationDraft(null)).toBeNull();
    expect(normalizeAnnotationDraft({ pageKey: "http://localhost:8558/", kind: "element", elements: [], regionRect: { x: 0, y: 0, width: 10, height: 10 } })).toBeNull();
    expect(normalizeAnnotationDraft({ pageKey: "http://localhost:8558/", kind: "region", elements: [], regionRect: { x: 0, y: 0, width: 50, height: 40 }, note: "Region ok", includeScreenshot: false, updatedAt: now })).not.toBeNull();

    // Key parsing round-trips cleanly.
    const k = draftStorageKey(42, "http://192.168.0.10:8558/chart/");
    expect(parseDraftStorageKey(k)).toEqual({ tabId: 42, pageKey: "http://192.168.0.10:8558/chart" });
    expect(parseDraftStorageKey("bad")).toBeNull();

    // Upsert, retrieve, and restore on matching local/LAN page complete.
    let store = upsertAnnotationDraft({}, 42, draft!);
    expect(getAnnotationDraft(store, 42, "http://192.168.0.10:8558/chart?other=1", now + 1000)?.note).toBe(
      "Keep this comment across HMR & reload!",
    );
    expect(shouldRestoreDraftOnComplete(store, 42, "http://192.168.0.10:8558/chart#hash", { now: now + 1000 })?.note).toBe(
      "Keep this comment across HMR & reload!",
    );
    // Different pageKey, different tab, non-local URL, or expired TTL do NOT restore.
    expect(shouldRestoreDraftOnComplete(store, 42, "http://192.168.0.10:8558/deck", { now: now + 1000 })).toBeNull();
    expect(shouldRestoreDraftOnComplete(store, 99, "http://192.168.0.10:8558/chart", { now: now + 1000 })).toBeNull();
    expect(shouldRestoreDraftOnComplete(store, 42, "https://example.com/chart", { now: now + 1000 })).toBeNull();
    expect(shouldRestoreDraftOnComplete(store, 42, "http://192.168.0.10:8558/chart", { now: now + ANNOTATION_DRAFT_TTL_MS + 1 })).toBeNull();

    // Pruning respects storageLoaded guard before dropping closed tabs, then prunes closed tabs & expired entries.
    const beforeLoad = pruneAnnotationDrafts(store, { openTabIds: new Set([99]), storageLoaded: false, now: now + 1000 });
    expect(beforeLoad.pruned).toBe(false);
    expect(Object.keys(beforeLoad.drafts)).toHaveLength(1);

    const afterLoadClosed = pruneAnnotationDrafts(store, { openTabIds: new Set([99]), storageLoaded: true, now: now + 1000 });
    expect(afterLoadClosed.pruned).toBe(true);
    expect(Object.keys(afterLoadClosed.drafts)).toHaveLength(0);

    // Clear by specific pageKey or entire tab.
    store = upsertAnnotationDraft(store, 42, { ...draft!, pageKey: "http://192.168.0.10:8558/deck", note: "Second page" });
    const clearedOne = clearAnnotationDraft(store, 42, "http://192.168.0.10:8558/chart");
    expect(clearedOne.changed).toBe(true);
    expect(Object.keys(clearedOne.drafts)).toEqual([draftStorageKey(42, "http://192.168.0.10:8558/deck")]);

    const clearedAllForTab = clearAnnotationDraft(clearedOne.drafts, 42);
    expect(clearedAllForTab.changed).toBe(true);
    expect(clearedAllForTab.drafts).toEqual({});
  });

  test("MV3 background restores saved annotation draft on full page reload (loading -> complete) and clears on DRAFT_CLEAR", () => {
    const bgPath = resolve(EXT, "src", "background.ts");
    const harness = `
      const listeners = { onConnect: [], onMessage: [], onUpdated: [], onRemoved: [] };
      const sessionData = {};
      const injected = [];
      const tabMessages = [];
      const tabs = [
        { id: 42, windowId: 1, url: "http://localhost:8558/chart", title: "Chart", active: true, status: "complete" },
      ];

      globalThis.__DEVHQ_EXT_BUILD_ID__ = "testbuild";
      globalThis.__DEVHQ_EXT_VERSION__ = "0.2.0-beta";
      globalThis.WebSocket = class {
        static OPEN = 1; static CONNECTING = 0; static CLOSING = 2; static CLOSED = 3;
        readyState = 0;
        addEventListener() {}
        send() {}
        close() { this.readyState = 3; }
      };
      globalThis.chrome = {
        runtime: {
          id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          getManifest: () => ({ version: "0.2.0", version_name: "0.2.0-beta" }),
          onConnect: { addListener: (fn) => listeners.onConnect.push(fn) },
          onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
        },
        sidePanel: { setPanelBehavior: async () => {} },
        alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
        commands: { onCommand: { addListener: () => {} } },
        windows: { WINDOW_ID_NONE: -1, onFocusChanged: { addListener: () => {} } },
        scripting: {
          // A probe for the document's URL answers like Chrome: which document, and its href.
          executeScript: async (arg) => { injected.push(arg); return arg.func ? [{ documentId: "doc-42", result: tabs[0].url }] : [{}]; },
        },
        tabs: {
          query: async () => tabs,
          get: async (id) => tabs.find((t) => t.id === id),
          sendMessage: async (tabId, msg) => { tabMessages.push({ tabId, msg }); return { ok: true }; },
          onActivated: { addListener: () => {} },
          onRemoved: { addListener: (fn) => listeners.onRemoved.push(fn) },
          onUpdated: { addListener: (fn) => listeners.onUpdated.push(fn) },
        },
        storage: {
          local: {
            get: async () => ({ devhq_settings: { host: "127.0.0.1", port: 8558, token: "" } }),
            set: async () => {},
          },
          session: {
            get: async () => ({ ...sessionData }),
            set: async (v) => { Object.assign(sessionData, v); },
          },
        },
      };

      await import(${JSON.stringify(bgPath)});
      await new Promise((r) => setTimeout(r, 25));

      const sendRuntime = (msg, tab) => new Promise((resolve) => {
        listeners.onMessage[0](msg, { tab }, resolve);
      });

      // 1. Save in-progress draft from content script.
      await sendRuntime({
        type: "DRAFT_SAVE",
        draft: {
          pageKey: "http://localhost:8558/chart",
          kind: "element",
          elements: [{ selector: "#cta", tag: "button", id: "cta", classes: [], role: null, ariaLabel: null, text: "Go", outerHtml: "<button id=cta>Go</button>", rect: { x: 10, y: 20, width: 80, height: 30 }, computedStyles: {} }],
          regionRect: { x: 10, y: 20, width: 80, height: 30 },
          note: "Survive reload test!",
          includeScreenshot: false,
          updatedAt: Date.now(),
        },
      }, tabs[0]);

      // 2. Simulate full reload: status = loading -> status = complete on same pageKey!
      tabs[0].status = "loading";
      listeners.onUpdated[0](42, { status: "loading" }, tabs[0]);
      await new Promise((r) => setTimeout(r, 20));
      // The overlay never lands in a loading document; the page diagnostics recorder should, in the page's world.
      const overlayInjections = () => injected.filter((a) => a.files?.includes("content.js")).length;
      const injectedWhileLoading = overlayInjections();
      const diagnosticsWhileLoading = injected.filter(
        (a) => a.files?.includes("page-diagnostics-main.js") && a.world === "MAIN" && a.injectImmediately && a.target.documentIds?.[0] === "doc-42",
      ).length;

      tabs[0].status = "complete";
      listeners.onUpdated[0](42, { status: "complete" }, tabs[0]);
      await new Promise((r) => setTimeout(r, 30));

      const restoredPicker = tabMessages.find((m) => m.tabId === 42 && m.msg.type === "PICKER_SET" && m.msg.restoreDraft);
      const reqRes = await sendRuntime({ type: "THREADS_REQUEST" }, tabs[0]);

      // 3. Explicit DRAFT_CLEAR removes it cleanly.
      await sendRuntime({ type: "DRAFT_CLEAR", pageKey: "http://localhost:8558/chart" }, tabs[0]);
      const reqAfterClear = await sendRuntime({ type: "THREADS_REQUEST" }, tabs[0]);

      console.log(JSON.stringify({
        injectedWhileLoading,
        diagnosticsWhileLoading,
        injectedAfterComplete: overlayInjections(),
        restoredNote: restoredPicker?.msg?.restoreDraft?.note ?? null,
        restoredShot: restoredPicker?.msg?.includeScreenshot ?? null,
        reqDraftNote: reqRes?.draft?.note ?? null,
        reqAfterClearDraft: reqAfterClear?.draft ?? null,
      }));
    `;
    const res = Bun.spawnSync([process.execPath, "-e", harness], { cwd: ROOT });
    if (res.exitCode !== 0) {
      throw new Error(`Draft reload harness failed:\nSTDOUT: ${res.stdout.toString()}\nSTDERR: ${res.stderr.toString()}`);
    }
    const parsed = JSON.parse(res.stdout.toString().trim()) as {
      injectedWhileLoading: number;
      diagnosticsWhileLoading: number;
      injectedAfterComplete: number;
      restoredNote: string | null;
      restoredShot: boolean | null;
      reqDraftNote: string | null;
      reqAfterClearDraft: unknown;
    };
    expect(parsed.injectedWhileLoading).toBe(0);
    expect(parsed.diagnosticsWhileLoading).toBe(1);
    expect(parsed.injectedAfterComplete).toBeGreaterThanOrEqual(1);
    expect(parsed.restoredNote).toBe("Survive reload test!");
    expect(parsed.restoredShot).toBe(false);
    expect(parsed.reqDraftNote).toBe("Survive reload test!");
    expect(parsed.reqAfterClearDraft).toBeNull();
  });

  test("annotation screenshots (acme-212): pins stay hidden until the background has the pixels, never on a timer", () => {
    const content = readFileSync(resolve(EXT, "src", "content.ts"), "utf8");
    const bg = readFileSync(resolve(EXT, "src", "background.ts"), "utf8");
    const send = content.slice(content.indexOf("function sendAnnotationFromPopover"), content.indexOf("function setPickerActive"));
    // The page's errors are read (synchronously) before any chrome is hidden for the capture.
    expect(send.indexOf("const pageErrors = recentPageErrorsNow();")).toBeGreaterThan(-1);
    expect(send.indexOf("const pageErrors = recentPageErrorsNow();")).toBeLessThan(send.indexOf("threadLayer.hidden = true;"));
    // No blind timer brings the pins back: only ANNOTATION_CAPTURE_DONE or the send's end does.
    expect(send).not.toMatch(/setTimeout/);
    expect(content).not.toContain("captureRestoreTimer");
    expect(content).toMatch(/msg\.type === "ANNOTATION_CAPTURE_DONE"\) \{\s*revealAfterCapture\(\);/);
    expect(content).toMatch(/function revealAfterCapture\(\): void \{\s*if \(!sendingAnnotation\) return;\s*threadLayer\.hidden = false;/);
    // The background says so right after captureVisibleTab returns, before crop, annotation, and the hub send.
    const handler = bg.slice(bg.indexOf("async function handleAnnotationSend"), bg.indexOf("const batch: FeedbackBatch"));
    const at = (needle: string) => handler.indexOf(needle);
    expect(at("await captureAllowedTabPng(")).toBeGreaterThan(-1);
    expect(at('{ type: "ANNOTATION_CAPTURE_DONE" }')).toBeGreaterThan(at("await captureAllowedTabPng("));
    expect(at('{ type: "ANNOTATION_CAPTURE_DONE" }')).toBeLessThan(at("cropElementPng("));
    expect(at('{ type: "ANNOTATION_CAPTURE_DONE" }')).toBeLessThan(at("annotateViewportPng("));
    expect(bg.indexOf('{ type: "ANNOTATION_CAPTURE_DONE" }')).toBeLessThan(bg.indexOf('type: "feedback.send"'));
  });

  test("MV3 background registers page diagnostics at document_start for a granted LAN hub host, and follows grants and settings (acme-212)", () => {
    const bgPath = resolve(EXT, "src", "background.ts");
    const manifestPath = resolve(EXT, "manifest.json");
    const harness = `
      const listeners = { onConnect: [], onMessage: [], onAdded: [], onRemoved: [] };
      const registered = new Map();
      let grants = new Set();
      let allUrls = false;

      globalThis.__DEVHQ_EXT_BUILD_ID__ = "testbuild";
      globalThis.__DEVHQ_EXT_VERSION__ = "0.2.0-beta";
      globalThis.WebSocket = class {
        static OPEN = 1; static CONNECTING = 0; static CLOSING = 2; static CLOSED = 3;
        readyState = 0;
        addEventListener() {}
        send() {}
        close() { this.readyState = 3; }
      };
      const manifest = JSON.parse(require("fs").readFileSync(${JSON.stringify(manifestPath)}, "utf8"));
      const noop = { addListener: () => {} };
      globalThis.chrome = {
        runtime: {
          id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          getManifest: () => ({ version: "0.2.0", version_name: "0.2.0-beta", host_permissions: manifest.host_permissions }),
          onConnect: { addListener: (fn) => listeners.onConnect.push(fn) },
          onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
        },
        permissions: {
          // Like Chrome: a pattern is contained when granted itself, or when <all_urls> was granted.
          contains: async ({ origins }) => origins.every((o) => allUrls || grants.has(o)),
          request: async () => false,
          onAdded: { addListener: (fn) => listeners.onAdded.push(fn) },
          onRemoved: { addListener: (fn) => listeners.onRemoved.push(fn) },
        },
        sidePanel: { setPanelBehavior: async () => {} },
        alarms: { create: () => {}, onAlarm: noop },
        commands: { onCommand: noop },
        windows: { WINDOW_ID_NONE: -1, onFocusChanged: noop },
        scripting: {
          executeScript: async () => [{}],
          getRegisteredContentScripts: async ({ ids }) => ids.filter((id) => registered.has(id)).map((id) => registered.get(id)),
          registerContentScripts: async (scripts) => {
            for (const sc of scripts) { if (registered.has(sc.id)) throw new Error("Duplicate script ID " + sc.id); registered.set(sc.id, sc); }
          },
          updateContentScripts: async (scripts) => { for (const sc of scripts) registered.set(sc.id, sc); },
        },
        tabs: { query: async () => [], get: async () => undefined, sendMessage: async () => ({ ok: true }), onActivated: noop, onRemoved: noop, onUpdated: noop },
        storage: {
          local: { get: async () => ({ devhq_settings: { host: "192.168.0.10", port: 8558, token: "" } }), set: async () => {} },
          session: { get: async () => ({}), set: async () => {} },
        },
      };

      await import(${JSON.stringify(bgPath)});
      const settle = () => new Promise((r) => setTimeout(r, 30));
      const matches = () => registered.get("devhq-page-diagnostics")?.matches ?? null;
      const extra = () => (matches() ?? []).filter((m) => !manifest.host_permissions.includes(m));
      await settle();
      const out = { boot: extra(), runAt: registered.get("devhq-page-diagnostics")?.runAt };

      grants = new Set(["http://192.168.0.10/*"]);
      listeners.onAdded.forEach((fn) => fn({ origins: ["http://192.168.0.10/*"] }));
      await settle();
      out.httpGranted = extra();

      // Enable screenshots grants <all_urls>; still only the hub's own host is added, twice over in parallel.
      allUrls = true;
      listeners.onAdded.forEach((fn) => fn({ origins: ["<all_urls>"] }));
      listeners.onAdded.forEach((fn) => fn({ origins: ["<all_urls>"] }));
      await settle();
      out.allUrls = extra();
      out.allMatches = matches();

      const port = { name: "devhq-sidepanel", sender: { url: "chrome-extension://x/sidepanel.html" }, postMessage() {}, onMessage: { addListener: (fn) => (port.send = fn) }, onDisconnect: noop };
      listeners.onConnect[0](port);
      port.send({ type: "SETTINGS_SAVE", settings: { host: "10.0.0.5", port: 8558, token: "" } });
      await settle();
      out.movedHub = extra();
      port.send({ type: "SETTINGS_SAVE", settings: { host: "example.com", port: 8558, token: "" } });
      await settle();
      out.publicHub = extra();

      allUrls = false; grants = new Set();
      port.send({ type: "SETTINGS_SAVE", settings: { host: "192.168.0.10", port: 8558, token: "" } });
      listeners.onRemoved.forEach((fn) => fn({ origins: ["<all_urls>"] }));
      await settle();
      out.revoked = extra();
      console.log(JSON.stringify(out));
    `;
    const res = Bun.spawnSync([process.execPath, "-e", harness], { cwd: ROOT });
    if (res.exitCode !== 0) {
      throw new Error(`Diagnostics registration harness failed:\nSTDOUT: ${res.stdout.toString()}\nSTDERR: ${res.stderr.toString()}`);
    }
    const lines = res.stdout.toString().trim().split("\n");
    const out = JSON.parse(lines[lines.length - 1]) as Record<string, unknown>;
    expect(out.runAt).toBe("document_start");
    // Nothing granted yet: no permission prompt, localhost only.
    expect(out.boot).toEqual([]);
    expect(out.httpGranted).toEqual(["http://192.168.0.10/*"]);
    expect(out.allUrls).toEqual(["http://192.168.0.10/*", "https://192.168.0.10/*"]);
    expect(out.allMatches).not.toContain("<all_urls>");
    expect(out.movedHub).toEqual(["http://10.0.0.5/*", "https://10.0.0.5/*"]);
    // A public host is refused as a hub (it falls back to 127.0.0.1), so nothing public is ever added.
    expect(out.publicHub).toEqual(["https://127.0.0.1/*"]);
    expect(out.revoked).toEqual([]);
  });
});

describe("Canvas ticket grouping & status formatting helpers (acme-189)", () => {
  const mkThread = (over: Partial<AnnotationThread> & { id: string }): AnnotationThread => ({
    id: over.id,
    pageUrl: over.pageUrl ?? "http://127.0.0.1:8558/",
    pageKey: over.pageKey ?? "http://127.0.0.1:8558/",
    pageTitle: over.pageTitle ?? "Deck",
    kind: over.kind ?? "element",
    selector: over.selector ?? "div.hero",
    targetText: over.targetText ?? null,
    anchor: over.anchor ?? {
      selector: "div.hero",
      tag: "div",
      textSnippet: null,
      docX: 10,
      docY: 20,
      rect: { x: 10, y: 20, width: 100, height: 40 },
      viewport: { width: 1280, height: 800, dpr: 1 },
    },
    sessionId: over.sessionId ?? "hc:t1",
    ticketSlug: over.ticketSlug !== undefined ? over.ticketSlug : null,
    status: over.status ?? "open",
    createdAt: over.createdAt ?? 1_700_000_000_000,
    updatedAt: over.updatedAt ?? 1_700_000_000_000,
    resolvedAt: over.resolvedAt ?? null,
    messages: over.messages ?? [
      {
        id: `m-${over.id}`,
        threadId: over.id,
        author: "user",
        body: `Note for ${over.id}`,
        authorLabel: null,
        createdAt: over.createdAt ?? 1_700_000_000_000,
      },
    ],
  });

  test("formatTicketStatusLabel formats every canonical devhq status cleanly", () => {
    expect(formatTicketStatusLabel("inbox")).toBe("Inbox");
    expect(formatTicketStatusLabel("refined")).toBe("Refined");
    expect(formatTicketStatusLabel("in_progress")).toBe("In progress");
    expect(formatTicketStatusLabel("in_review")).toBe("In review");
    expect(formatTicketStatusLabel("blocked")).toBe("Blocked");
    expect(formatTicketStatusLabel("done")).toBe("Done");
    expect(formatTicketStatusLabel("archived")).toBe("Archived");
    expect(formatTicketStatusLabel("custom_state")).toBe("Custom state");
  });

  test("groupThreadsByTicket orders linked groups by readiness/activity, counts done+resolved in readyCount, attaches live ticket summaries, and trails Unlinked last", () => {
    const tickets: ChromeTicketSummary[] = [
      { slug: "acme-187", title: "Lighthouse SVG polish", status: "done", project: "devhq" },
      { slug: "acme-189", title: "Tickets & Threads UX", status: "in_progress", project: "devhq" },
      { slug: "acme-191", title: "Open backlog item", status: "inbox", project: "devhq" },
    ];
    const threads: AnnotationThread[] = [
      mkThread({ id: "th-u1", ticketSlug: null, status: "done", updatedAt: 9_000 }),
      mkThread({ id: "th-o1", ticketSlug: "acme-191", status: "open", updatedAt: 8_000 }),
      mkThread({ id: "th-a1", ticketSlug: "acme-189", status: "acknowledged", updatedAt: 7_000 }),
      mkThread({ id: "th-a2", ticketSlug: "acme-189", status: "open", updatedAt: 6_000 }),
      mkThread({ id: "th-d1", ticketSlug: "acme-187", status: "done", updatedAt: 5_000 }),
      mkThread({ id: "th-d2", ticketSlug: "acme-187", status: "resolved", updatedAt: 4_000 }),
      mkThread({ id: "th-d3", ticketSlug: "acme-187", status: "open", updatedAt: 3_000 }),
      mkThread({ id: "th-u2", ticketSlug: null, status: "open", updatedAt: 2_000 }),
      mkThread({ id: "th-ghost", ticketSlug: "acme-999", status: "open", updatedAt: 1_000 }),
    ];

    const groups = groupThreadsByTicket(threads, tickets);
    // Linked ticket groups ordered by min thread status rank (done -> acknowledged -> open), then updatedAt DESC; Unlinked ALWAYS last!
    expect(groups.map((g) => g.ticketSlug)).toEqual([
      "acme-187",
      "acme-189",
      "acme-191",
      "acme-999",
      null,
    ]);

    // acme-187 has 1 done + 1 resolved + 1 open -> readyCount = 2, totalCount = 3
    expect(groups[0]).toMatchObject({
      ticketSlug: "acme-187",
      ticket: { slug: "acme-187", title: "Lighthouse SVG polish", status: "done", project: "devhq" },
      readyCount: 2,
      totalCount: 3,
    });
    expect(groups[0].threads.map((t) => t.id)).toEqual(["th-d1", "th-d2", "th-d3"]);

    // acme-189 has 1 acknowledged + 1 open -> readyCount = 0, totalCount = 2
    expect(groups[1]).toMatchObject({
      ticketSlug: "acme-189",
      ticket: { slug: "acme-189", status: "in_progress" },
      readyCount: 0,
      totalCount: 2,
    });

    // Unknown/deleted ticket slug keeps ticket: null cleanly without dropping threads
    expect(groups[3]).toMatchObject({
      ticketSlug: "acme-999",
      ticket: null,
      readyCount: 0,
      totalCount: 1,
    });

    // Unlinked trailing group counts done+resolved cleanly
    expect(groups[4]).toMatchObject({
      ticketSlug: null,
      ticket: null,
      readyCount: 1,
      totalCount: 2,
    });
    expect(groups[4].threads.map((t) => t.id)).toEqual(["th-u1", "th-u2"]);

    // Empty input returns empty array (no phantom Unlinked group)
    expect(groupThreadsByTicket([], tickets)).toEqual([]);
  });
});

describe("Canvas terminal layout, scrollbar & image paste/drop helpers (acme-191)", () => {
  test("extractClipboardImage distinguishes real image pastes from text-only pastes", () => {
    const png = new File([new Uint8Array([1, 2, 3])], "screenshot.png", { type: "image/png" });

    // OS screenshot: items has image/png, text/plain is empty -> image paste!
    expect(
      extractClipboardImage({
        items: [{ kind: "file", type: "image/png", getAsFile: () => png }],
        files: [png],
        getData: () => "",
      }),
    ).toBe(png);

    // Webpage "Copy image": files has image/png AND text/plain has URL -> image paste!
    expect(
      extractClipboardImage({
        items: [
          { kind: "string", type: "text/plain", getAsFile: () => null },
          { kind: "file", type: "image/png", getAsFile: () => png },
        ],
        files: [png],
        getData: (fmt) => (fmt === "text/plain" ? "https://example.com/a.png" : ""),
      }),
    ).toBe(png);

    // Plain text paste -> null so xterm handles normal text paste.
    expect(
      extractClipboardImage({
        items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
        files: [],
        getData: () => "ls -la",
      }),
    ).toBeNull();

    // Non-empty text with items-only image and empty files list -> keep text paste!
    expect(
      extractClipboardImage({
        items: [
          { kind: "string", type: "text/plain", getAsFile: () => null },
          { kind: "file", type: "image/png", getAsFile: () => png },
        ],
        files: [],
        getData: () => "col1\tcol2",
      }),
    ).toBeNull();

    expect(extractClipboardImage(null)).toBeNull();
  });

  test("drag-and-drop image detection & extraction support MIME and extension fallback", () => {
    const webp = new File([new Uint8Array([1, 2])], "mock.webp", { type: "image/webp" });
    const noMimePng = new File([new Uint8Array([1, 2])], "dropped.png", { type: "" });
    const txt = new File(["hello"], "notes.txt", { type: "text/plain" });

    expect(hasDraggedImageFile({ items: [{ kind: "file", type: "image/png", getAsFile: () => null }] })).toBe(true);
    expect(hasDraggedImageFile({ items: [{ kind: "file", type: "text/plain", getAsFile: () => null }] })).toBe(false);
    expect(hasDraggedImageFile({ types: ["Files"] })).toBe(true);
    expect(hasDraggedImageFile({ types: ["text/plain"] })).toBe(false);

    expect(extractDroppedImage({ files: [txt, webp] })).toBe(webp);
    expect(extractDroppedImage({ files: [noMimePng] })).toBe(noMimePng);
    expect(extractDroppedImage({ files: [txt] })).toBeNull();
  });

  test("resolvePasteImageMeta enforces MIME whitelist, 8 MB byte cap, and filename fallback", () => {
    expect(resolvePasteImageMeta({ name: "shot.png", type: "image/png", size: 128 }, 42)).toEqual({
      ok: true,
      mimeType: "image/png",
      filename: "shot.png",
    });
    expect(resolvePasteImageMeta({ name: "", type: "image/jpg", size: 128 }, 42)).toEqual({
      ok: true,
      mimeType: "image/jpeg",
      filename: "pasted-42.jpg",
    });
    expect(resolvePasteImageMeta({ name: "dropped.gif", type: "", size: 64 }, 42)).toEqual({
      ok: true,
      mimeType: "image/gif",
      filename: "dropped.gif",
    });
    expect(resolvePasteImageMeta({ name: "vec.svg", type: "image/svg+xml", size: 64 })).toMatchObject({
      ok: false,
      reason: "unsupported_type",
    });
    expect(resolvePasteImageMeta({ name: "empty.png", type: "image/png", size: 0 })).toMatchObject({
      ok: false,
      reason: "empty",
    });
    expect(
      resolvePasteImageMeta({ name: "huge.png", type: "image/png", size: MAX_PASTE_IMAGE_BYTES + 1 }),
    ).toMatchObject({
      ok: false,
      reason: "too_large",
    });
  });

  test("formatPastedFilePath quotes only when needed, strips control chars, and adds trailing space", () => {
    expect(formatPastedFilePath("/home/dev/.local/state/herdr-core/default/files/t1/shot.png")).toBe(
      "/home/dev/.local/state/herdr-core/default/files/t1/shot.png ",
    );
    expect(formatPastedFilePath("/tmp/my shots/pic 1.png")).toBe("'/tmp/my shots/pic 1.png' ");
    expect(formatPastedFilePath("/tmp/it's/a$b.png")).toBe("'/tmp/it'\\''s/a$b.png' ");
    expect(formatPastedFilePath("/tmp/safe\r\nname.png")).toBe("/tmp/safename.png ");
    expect(formatPastedFilePath("/tmp/a.png", { trailingSpace: false })).toBe("/tmp/a.png");
    expect(formatPastedFilePath("")).toBe("");
  });

  test("encodeTerminalPaste wraps in bracketed paste markers only when PTY enabled bracketed paste mode", () => {
    expect(encodeTerminalPaste("/tmp/a.png ", false)).toBe("/tmp/a.png ");
    expect(encodeTerminalPaste("/tmp/a.png ", true)).toBe("\x1b[200~/tmp/a.png \x1b[201~");
    expect(encodeTerminalPaste("", true)).toBe("");
  });

  test("sidepanel CSS & TS enforce zero-cutoff padding, slim dark scrollbar, font/status refit, and image paste/drop wiring", () => {
    const panelCss = readFileSync(resolve(EXT, "src", "sidepanel.css"), "utf8");
    expect(panelCss).toContain("height: 100dvh;");
    expect(panelCss).toContain("color-scheme: dark;");
    expect(panelCss).toContain("scrollbar-width: thin;");
    expect(panelCss).toContain("scrollbar-color: rgba(142, 195, 224, 0.30) transparent;");
    expect(panelCss).toContain("::-webkit-scrollbar");
    expect(panelCss).toContain(".term-box .xterm {");
    expect(panelCss).toContain(".term-box .xterm .xterm-viewport");
    expect(panelCss).toContain(".term-upload-pill");
    expect(panelCss).toContain(".term-drop-overlay");

    const panelSrc = readFileSync(resolve(EXT, "src", "sidepanel.ts"), "utf8");
    expect(panelSrc).toContain("TERM_SCROLLBAR_WIDTH = 6");
    expect(panelSrc).toContain("overviewRuler: { width: TERM_SCROLLBAR_WIDTH }");
    expect(panelSrc).toContain("document.fonts?.ready");
    expect(panelSrc).toContain("scheduleStatusRefit");
    expect(panelSrc).toContain("extractClipboardImage");
    expect(panelSrc).toContain("extractDroppedImage");
    expect(panelSrc).toContain("sendTerminalInput");
    expect(panelSrc).toContain("/paste-image");
    expect(panelSrc).toContain("attachCustomWheelEventHandler");
    expect(panelSrc).toContain("filterTerminalOutputChunk");
    expect(panelSrc).not.toContain("term.write(forwardSequence)");
    expect(panelSrc).toContain("encodeMouseWheelSequence");
    expect(panelSrc).toContain("ev.isTrusted");
  });

  test("DEC private mode tracker handles Claude Code mouse modes, mixed CSI params without dropping 2004/1006, and reset", () => {
    const st = createProgramMouseState();
    expect(isMouseTrackingActive(st)).toBe(false);

    // Claude Code's exact sequence: ?1000h, ?1002h, ?1003h, ?1006h, ?2004h, ?1049h
    expect(applyPrivateModeSequence(st, [1000], true)).toEqual({ handled: true, forwardSequence: null });
    expect(applyPrivateModeSequence(st, [1002], true)).toEqual({ handled: true, forwardSequence: null });
    expect(applyPrivateModeSequence(st, [1003], true)).toEqual({ handled: true, forwardSequence: null });
    expect(applyPrivateModeSequence(st, [1006], true)).toEqual({ handled: false, forwardSequence: null });
    expect(applyPrivateModeSequence(st, [2004], true)).toEqual({ handled: false, forwardSequence: null });
    expect(isMouseTrackingActive(st)).toBe(true);
    expect(st.sgr).toBe(true);

    // Mixed CSI sequence (?1000;1006;2004h) strips mouse tracking but forwards 1006 & 2004 intact!
    const mixed = createProgramMouseState();
    expect(applyPrivateModeSequence(mixed, [1000, 1006, 2004], true)).toEqual({
      handled: true,
      forwardSequence: "\x1b[?1006;2004h",
    });
    expect(isMouseTrackingActive(mixed)).toBe(true);
    expect(mixed.sgr).toBe(true);
    // Re-running the forwarded sequence does not re-trigger handling (zero loop).
    expect(applyPrivateModeSequence(mixed, [1006, 2004], true)).toEqual({
      handled: false,
      forwardSequence: null,
    });

    // Disabling modes clears tracking once all active modes are disabled.
    expect(applyPrivateModeSequence(st, [1003, 1002], false)).toEqual({ handled: true, forwardSequence: null });
    expect(isMouseTrackingActive(st)).toBe(true); // 1000 still on
    expect(applyPrivateModeSequence(st, [1000, 1006], false)).toEqual({
      handled: true,
      forwardSequence: "\x1b[?1006l",
    });
    expect(isMouseTrackingActive(st)).toBe(false);
    expect(st.sgr).toBe(false);

    // Reset clears everything.
    applyPrivateModeSequence(st, [1002, 1006], true);
    resetProgramMouseState(st);
    expect(isMouseTrackingActive(st)).toBe(false);
    expect(st.sgr).toBe(false);
  });

  test("computeWheelCell, accumulateWheelSteps, and encodeMouseWheelSequence produce exact SGR/X10 wheel frames", () => {
    const rect = { left: 10, top: 70, width: 360, height: 544 };
    expect(computeWheelCell(10, 70, rect, 50, 34)).toEqual({ col: 1, row: 1 });
    expect(computeWheelCell(369, 613, rect, 50, 34)).toEqual({ col: 50, row: 34 });
    expect(computeWheelCell(190, 342, rect, 50, 34)).toEqual({ col: 26, row: 18 });
    // Clamped when outside bounds.
    expect(computeWheelCell(-50, 9999, rect, 50, 34)).toEqual({ col: 1, row: 34 });

    // Discrete mouse wheel notch (100px) -> 1 step up/down cleanly.
    const acc = { remainder: 0 };
    expect(accumulateWheelSteps(acc, { deltaY: -100, deltaMode: 0 }, { cellHeight: 16, rows: 34 })).toEqual({
      direction: "up",
      steps: 1,
    });
    expect(accumulateWheelSteps(acc, { deltaY: 100, deltaMode: 0 }, { cellHeight: 16, rows: 34 })).toEqual({
      direction: "down",
      steps: 1,
    });

    // Smooth trackpad micro-events accumulate cleanly and reset on direction change.
    expect(accumulateWheelSteps(acc, { deltaY: -10, deltaMode: 0 }, { cellHeight: 16, rows: 34 })).toBeNull();
    expect(accumulateWheelSteps(acc, { deltaY: 10, deltaMode: 0 }, { cellHeight: 16, rows: 34 })).toBeNull();
    let fired = 0;
    for (let i = 0; i < 6; i++) {
      const r = accumulateWheelSteps(acc, { deltaY: -12, deltaMode: 0 }, { cellHeight: 16, rows: 34 });
      if (r) {
        expect(r.direction).toBe("up");
        fired += r.steps;
      }
    }
    expect(fired).toBeGreaterThanOrEqual(1);

    // Line-mode & page-mode events.
    expect(accumulateWheelSteps(acc, { deltaY: -3, deltaMode: 1 }, { cellHeight: 16, rows: 34 })).toEqual({
      direction: "up",
      steps: 1,
    });
    expect(accumulateWheelSteps(acc, { deltaY: 1, deltaMode: 2 }, { cellHeight: 16, rows: 34 })).toEqual({
      direction: "down",
      steps: 3,
    });

    // SGR 1006 encoding (Claude Code).
    expect(encodeMouseWheelSequence({ direction: "up", col: 26, row: 18, sgr: true })).toBe("\x1b[<64;26;18M");
    expect(encodeMouseWheelSequence({ direction: "down", col: 26, row: 18, sgr: true })).toBe("\x1b[<65;26;18M");
    expect(
      encodeMouseWheelSequence({ direction: "up", col: 5, row: 10, sgr: true, shift: true, ctrl: true }),
    ).toBe("\x1b[<84;5;10M");

    // Legacy X10 fallback.
    expect(encodeMouseWheelSequence({ direction: "up", col: 1, row: 1, sgr: false })).toBe(
      `\x1b[M${String.fromCharCode(64 + 32, 33, 33)}`,
    );
    expect(encodeMouseWheelSequence({ direction: "down", col: 300, row: 5, sgr: false })).toBe(
      `\x1b[M${String.fromCharCode(65 + 32, 255, 37)}`,
    );
  });
});

describe("Canvas screenshot capture, terminal stability, and .thread-card polish (acme-193)", () => {
  test("screenshot permission helpers & non-silent error propagation are wired cleanly", () => {
    expect([...SCREENSHOT_PERMISSION_ORIGINS]).toEqual(["<all_urls>"]);
    expect(
      formatScreenshotCaptureWarning("Either the '<all_urls>' or 'activeTab' permission is required."),
    ).toContain("Enable screenshots in Settings");
    expect(formatScreenshotCaptureWarning("Active tab changed during screenshot capture.")).toBe(
      "Active tab changed during screenshot capture.",
    );

    const bgSrc = readFileSync(resolve(EXT, "src", "background.ts"), "utf8");
    expect(bgSrc).toContain("CaptureTabResult");
    expect(bgSrc).toContain("formatScreenshotCaptureWarning");
    expect(bgSrc).toContain("screenshotWarning");
    expect(bgSrc).toContain("screenshotError");
    expect(bgSrc.match(/captureVisibleTab\(/g)?.length ?? 0).toBe(1);
    // Must never swallow captureVisibleTab exceptions silently into `return null`.
    expect(bgSrc).not.toMatch(/captureVisibleTab[\s\S]{0,160}catch\s*\{\s*return null;/);

    const panelHtml = readFileSync(resolve(EXT, "src", "sidepanel.html"), "utf8");
    expect(panelHtml).toContain("data-shot-perm-badge");
    expect(panelHtml).toContain("data-enable-screenshots");

    const panelSrc = readFileSync(resolve(EXT, "src", "sidepanel.ts"), "utf8");
    expect(panelSrc).toContain("ensureScreenshotPermission");
    expect(panelSrc).toContain("hasScreenshotPermission");
    expect(panelSrc).toContain("SCREENSHOT_PERMISSION_ORIGINS");
  });

  test("computeCropBox clamps tall, negative-y, and fully off-screen elements strictly within bitmap bounds", () => {
    // Tall element (div.chart 897x1712 at y=188 in 1130x896 viewport, dpr=1)
    const tall = computeCropBox({ x: 100, y: 188, width: 897, height: 1712 }, 1, 1130, 896);
    expect(tall).toEqual({ sx: 76, sy: 164, sw: 945, sh: 732 });
    expect(tall.sx + tall.sw).toBeLessThanOrEqual(1130);
    expect(tall.sy + tall.sh).toBeLessThanOrEqual(896);

    // Partially scrolled above viewport (negative rect.y)
    const negY = computeCropBox({ x: 20, y: -200, width: 400, height: 500 }, 1, 1130, 896);
    expect(negY.sy).toBe(0);
    expect(negY.sh).toBe(324);
    expect(negY.sy + negY.sh).toBeLessThanOrEqual(896);

    // Completely off-screen below/right of viewport — must stay strictly inside [0, imgWidth] x [0, imgHeight]
    const below = computeCropBox({ x: 2000, y: 2000, width: 100, height: 100 }, 1, 1130, 896);
    expect(below.sx).toBeGreaterThanOrEqual(0);
    expect(below.sy).toBeGreaterThanOrEqual(0);
    expect(below.sw).toBeGreaterThanOrEqual(1);
    expect(below.sh).toBeGreaterThanOrEqual(1);
    expect(below.sx + below.sw).toBeLessThanOrEqual(1130);
    expect(below.sy + below.sh).toBeLessThanOrEqual(896);

    // Completely above viewport
    const above = computeCropBox({ x: 40, y: -500, width: 100, height: 100 }, 2, 2260, 1792);
    expect(above.sy).toBe(0);
    expect(above.sh).toBe(1);
    expect(above.sy + above.sh).toBeLessThanOrEqual(1792);
  });

  test("Unicode11Addon measures modern emoji (📎, ⚡, ✨, ⏳, ✅) as width 2 and sidepanel wires Unicode 11 + textarea attrs + lockstep resize", () => {
    const addon = new Unicode11Addon();
    let provider: { version: string; wcwidth(cp: number): number } | null = null;
    addon.activate({
      unicode: {
        register(p: { version: string; wcwidth(cp: number): number }) {
          provider = p;
        },
      },
    } as never);
    expect(provider?.version).toBe("11");
    for (const ch of ["📎", "⚡", "✨", "⏳", "✅"]) {
      expect(provider!.wcwidth(ch.codePointAt(0)!)).toBe(2);
    }

    const panelSrc = readFileSync(resolve(EXT, "src", "sidepanel.ts"), "utf8");
    expect(panelSrc).toContain("Unicode11Addon");
    expect(panelSrc).toContain("allowProposedApi: true");
    expect(panelSrc).toContain('term.unicode.activeVersion = "11"');
    expect(panelSrc).toContain('ta.setAttribute("autocorrect", "off")');
    expect(panelSrc).toContain('ta.setAttribute("autocapitalize", "off")');
    expect(panelSrc).toContain('ta.setAttribute("autocomplete", "off")');
    expect(panelSrc).toContain('ta.setAttribute("spellcheck", "false")');
    expect(panelSrc).toContain("shouldSendTermResize");

    // takeTermSize() must NOT optimistically call followTermGrid() ahead of Herdr's `{ kind: "size" }` event.
    const takeFnMatch = /function takeTermSize\(\): void \{[\s\S]*?\n\}/.exec(panelSrc);
    expect(takeFnMatch).not.toBeNull();
    expect(takeFnMatch![0]).not.toContain("followTermGrid(");
  });

  test("shouldSendTermResize prevents spurious SIGWINCH on focus/refit when grid matches or resize is in flight", () => {
    expect(shouldSendTermResize({ cols: 60, rows: 35 }, { cols: 60, rows: 35 })).toBe(false);
    expect(shouldSendTermResize({ cols: 202, rows: 68 }, { cols: 60, rows: 35 }, { cols: 60, rows: 35 })).toBe(false);
    expect(shouldSendTermResize({ cols: 202, rows: 68 }, { cols: 60, rows: 35 }, null)).toBe(true);
    expect(shouldSendTermResize(null, { cols: 60, rows: 35 })).toBe(true);
    expect(shouldSendTermResize({ cols: 60, rows: 35 }, null)).toBe(false);
  });

  test("filterTerminalOutputChunk strips mouse modes in-place without reordering ?2026h/?2026l or corrupting split chunks & UTF-8", () => {
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const filter = createMouseModeStreamFilter();
    const mouse = createProgramMouseState();

    // Mixed sequence with Synchronized Output (?2026h) stays strictly BEFORE frame body & ?2026l!
    const input = enc.encode("\x1b[?1000;1006;2026h▸ 📎 1 image(s)\x1b[?2026l\x1b[?1002h");
    const out = filterTerminalOutputChunk(filter, mouse, input);
    expect(dec.decode(out)).toBe("\x1b[?1006;2026h▸ 📎 1 image(s)\x1b[?2026l");
    expect(isMouseTrackingActive(mouse)).toBe(true);
    expect(mouse.sgr).toBe(true);

    // 1-byte-at-a-time chunk streaming preserves exact output & UTF-8 emojis without corruption.
    resetMouseModeStreamFilter(filter);
    resetProgramMouseState(mouse);
    const stream = enc.encode("Hi \x1b[?1000;2026h✨ Thinking… 📎\x1b[?2026l\x1b[?1000l Done");
    const pieces: Uint8Array[] = [];
    for (let i = 0; i < stream.length; i++) {
      const part = filterTerminalOutputChunk(filter, mouse, stream.subarray(i, i + 1));
      if (part.length > 0) pieces.push(part);
    }
    const merged = new Uint8Array(pieces.reduce((n, p) => n + p.length, 0));
    let off = 0;
    for (const p of pieces) {
      merged.set(p, off);
      off += p.length;
    }
    expect(dec.decode(merged)).toBe("Hi \x1b[?2026h✨ Thinking… 📎\x1b[?2026l Done");
    expect(isMouseTrackingActive(mouse)).toBe(false);
  });

  test(".thread-card popover uses 360px 2-row header and sleek 6px light-mode scrollbar", () => {
    const contentSrc = readFileSync(resolve(EXT, "src", "content.ts"), "utf8");
    expect(contentSrc).toContain("THREAD_CARD_WIDTH = 360");
    expect(contentSrc).toContain("width: 360px");
    expect(contentSrc).toContain(".tc-head-top");
    expect(contentSrc).toContain(".tc-head-sub");
    expect(contentSrc).toContain("color-scheme: light;");
    expect(contentSrc).toContain("scrollbar-width: thin;");
    expect(contentSrc).toContain(".tc-msgs::-webkit-scrollbar { width: 6px; height: 6px; }");
    expect(contentSrc).toContain("width: THREAD_CARD_WIDTH");

    // Clamping a 360px card inside a 1280px viewport near right edge flips cleanly to the left of the pin.
    const placedRight = clampFloatingCard({ x: 1180, y: 200, width: 34, height: 24 }, { width: 360, height: 280 }, { width: 1280, height: 800 });
    expect(placedRight.left).toBe(1180 - 360 - 10);
    expect(placedRight.left + 360).toBeLessThanOrEqual(1280 - 12);
  });
});

describe("Tool-created note threads & terminal-to-thread reply UI helpers (acme-194)", () => {
  function mkThread(overrides: Partial<AnnotationThread>): AnnotationThread {
    const id = overrides.id ?? "th-1";
    const pageUrl = overrides.pageUrl ?? "http://192.168.0.10:8558/";
    return {
      id,
      pageUrl,
      pageKey: overrides.pageKey ?? pageUrl,
      pageTitle: overrides.pageTitle ?? "",
      kind: overrides.kind ?? "element",
      selector: overrides.selector === undefined ? "button.cta" : overrides.selector,
      targetText: overrides.targetText ?? null,
      anchor: overrides.anchor ?? {
        selector: null,
        tag: null,
        textSnippet: null,
        docX: 0,
        docY: 0,
        rect: { x: 0, y: 0, width: 0, height: 0 },
        viewport: { width: 1280, height: 800, dpr: 1 },
      },
      sessionId: overrides.sessionId ?? null,
      ticketSlug: overrides.ticketSlug ?? null,
      status: overrides.status ?? "open",
      createdAt: overrides.createdAt ?? 1_000,
      updatedAt: overrides.updatedAt ?? 1_000,
      resolvedAt: overrides.resolvedAt ?? null,
      messages: overrides.messages ?? [
        { id: `m-${id}`, threadId: id, author: "user", body: "Message", authorLabel: null, createdAt: 1_000 },
      ],
    };
  }

  test("activeThreadsForPage and pageThreadIndexMap exclude note threads so DOM pins and #1/#2 numbering never shift", () => {
    const noteEarly = mkThread({
      id: "th-note-early",
      kind: "note",
      selector: null,
      pageUrl: "http://192.168.0.10:8558/chart",
      pageKey: "http://192.168.0.10:8558/chart",
      createdAt: 500,
      updatedAt: 500,
    });
    const pin1 = mkThread({
      id: "th-pin-1",
      kind: "element",
      pageUrl: "http://192.168.0.10:8558/chart",
      pageKey: "http://192.168.0.10:8558/chart",
      createdAt: 1_000,
      updatedAt: 1_000,
    });
    const noteMid = mkThread({
      id: "th-note-mid",
      kind: "note",
      selector: null,
      pageUrl: "http://192.168.0.10:8558/",
      pageKey: "http://192.168.0.10:8558/",
      createdAt: 1_500,
      updatedAt: 1_500,
    });
    const pin2 = mkThread({
      id: "th-pin-2",
      kind: "region",
      selector: null,
      pageUrl: "http://192.168.0.10:8558/chart",
      pageKey: "http://192.168.0.10:8558/chart",
      createdAt: 2_000,
      updatedAt: 2_000,
    });
    const all = [noteEarly, pin1, noteMid, pin2];

    const onPage = activeThreadsForPage(all, "http://192.168.0.10:8558/chart?tab=1");
    expect(onPage.map((t) => t.id)).toEqual(["th-pin-1", "th-pin-2"]);

    const pinMap = pageThreadIndexMap(all, "http://192.168.0.10:8558/chart");
    expect(pinMap.has("th-note-early")).toBe(false);
    expect(pinMap.has("th-note-mid")).toBe(false);
    expect(pinMap.get("th-pin-1")).toBe(1);
    expect(pinMap.get("th-pin-2")).toBe(2);
  });

  test("filterThreadsByScope and summarizeThreadBadge keep devhq (:8558) notes visible across / and /chart under Page & App, isolate from :5054, and keep global notes everywhere", () => {
    const devhqRootPin = mkThread({
      id: "th-pin-root",
      kind: "element",
      pageUrl: "http://192.168.0.10:8558/",
      pageKey: "http://192.168.0.10:8558/",
      status: "open",
      updatedAt: 1_000,
    });
    const devhqChartPin = mkThread({
      id: "th-pin-chart",
      kind: "element",
      pageUrl: "http://192.168.0.10:8558/chart",
      pageKey: "http://192.168.0.10:8558/chart",
      status: "acknowledged",
      updatedAt: 1_100,
    });
    const devhqNote = mkThread({
      id: "th-note-devhq",
      kind: "note",
      selector: null,
      pageUrl: "http://192.168.0.10:8558/",
      pageKey: "http://192.168.0.10:8558/",
      status: "done",
      updatedAt: 1_200,
    });
    const globalNote = mkThread({
      id: "th-note-global",
      kind: "note",
      selector: null,
      pageUrl: "",
      pageKey: "",
      status: "open",
      updatedAt: 1_300,
    });
    const portfolioPin = mkThread({
      id: "th-pin-docs-site",
      kind: "element",
      pageUrl: "http://192.168.0.10:5054/",
      pageKey: "http://192.168.0.10:5054/",
      status: "open",
      updatedAt: 1_400,
    });
    const all = [devhqRootPin, devhqChartPin, devhqNote, globalNote, portfolioPin];

    // On devhq `/` under Page scope: root pin + devhq note + global note (no chart pin, no docs-site pin).
    expect(filterThreadsByScope(all, "page", "http://192.168.0.10:8558/").map((t) => t.id).sort()).toEqual(
      ["th-note-devhq", "th-note-global", "th-pin-root"].sort(),
    );

    // On devhq `/chart` under Page scope: chart pin + devhq note + global note!
    expect(filterThreadsByScope(all, "page", "http://192.168.0.10:8558/chart").map((t) => t.id).sort()).toEqual(
      ["th-note-devhq", "th-note-global", "th-pin-chart"].sort(),
    );

    // On devhq `/chart` under App scope: both devhq pins + devhq note + global note, zero docs-site leak.
    expect(filterThreadsByScope(all, "app", "http://192.168.0.10:8558/chart").map((t) => t.id).sort()).toEqual(
      ["th-note-devhq", "th-note-global", "th-pin-chart", "th-pin-root"].sort(),
    );

    // On docs-site `:5054` under Page & App scope: devhq note NEVER leaks onto :5054! Global note stays visible.
    expect(filterThreadsByScope(all, "page", "http://192.168.0.10:5054/").map((t) => t.id).sort()).toEqual(
      ["th-note-global", "th-pin-docs-site"].sort(),
    );
    expect(filterThreadsByScope(all, "app", "http://192.168.0.10:5054/about").map((t) => t.id).sort()).toEqual(
      ["th-note-global", "th-pin-docs-site"].sort(),
    );

    // Scope "all" includes every thread.
    expect(filterThreadsForPanel(all, { statusFilter: "active", scopeFilter: "all", activePageUrl: "http://192.168.0.10:5054/" })).toHaveLength(5);

    // Badge summary agrees strictly with scope filtering.
    expect(summarizeThreadBadge(all, "http://192.168.0.10:8558/chart")).toEqual({
      badgeCount: 4,
      badgeDoneCount: 1,
      badgeAcknowledgedCount: 1,
      pageActiveCount: 3,
      appActiveCount: 4,
      allActiveCount: 5,
      allDoneCount: 1,
      allAcknowledgedCount: 1,
      scopedToApp: true,
    });
    expect(summarizeThreadBadge(all, "http://192.168.0.10:5054/")).toEqual({
      badgeCount: 2,
      badgeDoneCount: 0,
      badgeAcknowledgedCount: 0,
      pageActiveCount: 2,
      appActiveCount: 2,
      allActiveCount: 5,
      allDoneCount: 1,
      allAcknowledgedCount: 1,
      scopedToApp: true,
    });
  });

  test("formatThreadMessageAuthor renders You · via terminal and Side Panel / content script wire NOTE badge & skip page hover/select for notes", () => {
    expect(formatThreadMessageAuthor({ author: "user", authorLabel: null })).toBe("You");
    expect(formatThreadMessageAuthor({ author: "user", authorLabel: "via terminal" })).toBe("You · via terminal");
    expect(formatThreadMessageAuthor({ author: "agent", authorLabel: null })).toBe("Agent");
    expect(formatThreadMessageAuthor({ author: "agent", authorLabel: "devhq orchestrator" })).toBe(
      "Agent · devhq orchestrator",
    );

    const sidepanelSrc = readFileSync(resolve(EXT, "src", "sidepanel.ts"), "utf8");
    const sidepanelCss = readFileSync(resolve(EXT, "src", "sidepanel.css"), "utf8");
    const contentSrc = readFileSync(resolve(EXT, "src", "content.ts"), "utf8");

    expect(sidepanelSrc).toContain("thread-note-badge");
    expect(sidepanelSrc).toContain('noteBadge.textContent = "NOTE"');
    expect(sidepanelSrc).toContain('t.kind !== "note"');
    expect(sidepanelSrc).toContain("formatThreadMessageAuthor(m)");
    expect(sidepanelCss).toContain(".thread-note-badge");
    expect(contentSrc).toContain('t.kind !== "note"');
    expect(contentSrc).toContain("formatThreadMessageAuthor(m)");
  });

  test("acme-195: In Progress live-activity target highlights, pins, Side Panel pills, tag placement, and reduced-motion guards", () => {
    const vp = { width: 1280, height: 800 };
    // Normal card (~360x100) and small button (~120x36) anchor cleanly above top-left, clear of the top-right #N pin.
    expect(resolveActivityTagPlacement({ x: 80, y: 120, width: 360, height: 100 }, vp)).toBe("top-left");
    expect(resolveActivityTagPlacement({ x: 80, y: 120, width: 120, height: 36 }, vp)).toBe("top-left");
    // Element flush at top of viewport flips cleanly below-left so the tag never clips off-screen.
    expect(resolveActivityTagPlacement({ x: 80, y: 6, width: 360, height: 100 }, vp)).toBe("bottom-left");
    // Tiny icon (<96px wide) drops below-left, where the top-right #N pin can't reach.
    expect(resolveActivityTagPlacement({ x: 80, y: 120, width: 19, height: 19 }, vp)).toBe("bottom-left");
    // Tiny icon near the bottom edge moves to the left side when there's room, else the right side (level with the box, below the up-right pin).
    expect(resolveActivityTagPlacement({ x: 200, y: 775, width: 19, height: 19 }, vp)).toBe("left-side");
    expect(resolveActivityTagPlacement({ x: 40, y: 775, width: 19, height: 19 }, vp)).toBe("right-side");
    expect(resolveActivityTagPlacement({ x: 40, y: 775, width: 19, height: 19 }, { width: 140, height: 800 })).toBe("top-left");
    // The orbit spinner square always exceeds the box diagonal, from tiny icons to wide banners.
    expect(orbitSpinnerSize({ width: 30, height: 30 })).toBe(Math.ceil(Math.hypot(30, 30) + 24));
    for (const r of [{ width: 30, height: 30 }, { width: 1200, height: 40 }, { width: 40, height: 900 }]) {
      expect(orbitSpinnerSize(r)).toBeGreaterThan(Math.hypot(r.width + 5, r.height + 5));
    }

    const contentSrc = readFileSync(resolve(EXT, "src", "content.ts"), "utf8");
    const sidepanelCss = readFileSync(resolve(EXT, "src", "sidepanel.css"), "utf8");
    const sidepanelSrc = readFileSync(resolve(EXT, "src", "sidepanel.ts"), "utf8");

    // Effect G: aurora wash + orbiting conic beam + blurred outer glow, corner Working pill, pulsing #N pin.
    expect(contentSrc).toContain("buildThreadHighlightBox");
    expect(contentSrc).toContain("thread-box-fx");
    expect(contentSrc).toContain("thread-box-wash");
    expect(contentSrc).toContain("thread-box-glow");
    expect(contentSrc).toContain("thread-box-ring");
    expect(contentSrc).toContain("thread-box-spinner");
    expect(contentSrc).toContain("thread-box-tag");
    expect(contentSrc).toContain('tagLabel.textContent = "Working"');
    expect(contentSrc).toContain("@keyframes devhq-work-orbit");
    expect(contentSrc).toContain("@keyframes devhq-work-aurora");
    expect(contentSrc).toContain("@keyframes devhq-work-dot-pulse");
    expect(contentSrc).toContain("@keyframes devhq-work-pin-radar");
    expect(contentSrc).toContain("devhq-work-orbit 2.4s linear infinite");
    expect(contentSrc).toContain("devhq-work-aurora 3.6s ease-in-out infinite");
    expect(contentSrc).toContain('box.style.setProperty("--orbit-size"');
    // Figma-style pin: pointed bottom-left tip on the target's top-right corner, scaling from that tip.
    expect(contentSrc).toContain("border-radius: 12px 12px 12px 3px;");
    expect(contentSrc).toContain("margin: -23px 0 0 -1px;");
    expect(contentSrc).toContain("transform-origin: bottom left;");
    // @property is ignored inside the closed shadow root, so the orbit must rotate via transform.
    expect(contentSrc).not.toContain("@property --");
    // The concentric oval ripples and outline sonar rings from the previous iteration are gone.
    expect(contentSrc).not.toContain("thread-box-ripple");
    expect(contentSrc).not.toContain("thread-box-wave");
    expect(contentSrc).not.toContain("devhq-work-inner-ripple");
    expect(contentSrc).not.toContain("devhq-work-outer-ripple");
    // Old marching-dashed perimeter and diagonal shimmer sweep are completely removed.
    expect(contentSrc).not.toContain("thread-box-shimmer");
    expect(contentSrc).not.toContain("thread-box-dash");
    expect(contentSrc).not.toContain("@keyframes devhq-work-march");
    expect(contentSrc).not.toContain("@keyframes devhq-work-shimmer");
    expect(contentSrc).toContain("@media (prefers-reduced-motion: no-preference)");
    expect(contentSrc).toContain("@media (prefers-reduced-motion: reduce)");

    // Side Panel unified In Progress indicator & reduced-motion guards.
    expect(sidepanelCss).toContain("@keyframes devhq-work-dot-pulse");
    expect(sidepanelCss).toContain("@keyframes devhq-work-pill-ripple");
    expect(sidepanelCss).toContain("@keyframes devhq-work-aurora");
    expect(sidepanelCss).not.toContain("devhq-work-pill-wave");
    expect(sidepanelCss).not.toContain("@keyframes devhq-work-pill-shimmer");
    expect(sidepanelCss).toContain('.thread-pin-badge[data-status="acknowledged"] .thread-pin-dot');
    expect(sidepanelCss).toContain('.thread-pill[data-status="acknowledged"]::before');
    expect(sidepanelCss).toContain('.thread-pill[data-status="acknowledged"]::after');
    expect(sidepanelCss).toContain("@media (prefers-reduced-motion: no-preference)");
    expect(sidepanelCss).toContain("@media (prefers-reduced-motion: reduce)");
    expect(sidepanelSrc).toContain('threadsAnsweredDot.dataset.tone = "working"');
  });
});

describe("file links in terminal and thread text (acme-202)", () => {
  const one = (text: string) => {
    const links = extractFileLinks(text);
    expect(links).toHaveLength(1);
    const [l] = links;
    expect(text.slice(l.start, l.end)).toBe(l.raw);
    return l;
  };
  const paths = (text: string) => extractFileLinks(text).map((l) => l.path);

  test("relative paths with a line, a range, a column, or a GitHub fragment", () => {
    expect(one("see src/core/chrome-bridge.ts:1263 for it")).toMatchObject({ path: "src/core/chrome-bridge.ts", line: 1263, raw: "src/core/chrome-bridge.ts:1263" });
    expect(one("extension/src/content.ts:442-480")).toMatchObject({ path: "extension/src/content.ts", line: 442, endLine: 480 });
    expect(one("at src/web/deck.ts:12:4.")).toMatchObject({ path: "src/web/deck.ts", line: 12, col: 4 });
    expect(one("(extension/src/sidepanel.ts#L10-L25)")).toMatchObject({ path: "extension/src/sidepanel.ts", line: 10, endLine: 25 });
    expect(one("extension/src/sidepanel.ts#L7")).toMatchObject({ line: 7 });
    expect(one("./scripts/x.sh")).toMatchObject({ path: "./scripts/x.sh" });
    expect(one("node_modules/@xterm/xterm/lib/xterm.d.ts")).toMatchObject({ path: "node_modules/@xterm/xterm/lib/xterm.d.ts" });
  });

  test("plain project files are linked when bounded cleanly, without a line", () => {
    expect(paths("edit extension/src/content.ts, then tests/chrome-extension.test.ts and package.json.")).toEqual([
      "extension/src/content.ts",
      "tests/chrome-extension.test.ts",
      "package.json",
    ]);
    expect(paths("the Makefile and docs/Dockerfile")).toEqual(["Makefile", "docs/Dockerfile"]);
    expect(one("x.ts:5")).toMatchObject({ path: "x.ts", line: 5 });
  });

  test("absolute, home and file:// paths", () => {
    expect(one("/home/dev/projects/devhq/src/core/sessions.ts:151-171")).toMatchObject({
      path: "/home/dev/projects/devhq/src/core/sessions.ts",
      line: 151,
      endLine: 171,
    });
    expect(one("open file:///home/dev/projects/devhq/src/core/sessions.ts#L151-L171 now")).toMatchObject({
      path: "/home/dev/projects/devhq/src/core/sessions.ts",
      line: 151,
      endLine: 171,
      raw: "file:///home/dev/projects/devhq/src/core/sessions.ts#L151-L171",
    });
    expect(one("file:///tmp/a%20b/c.md")).toMatchObject({ path: "/tmp/a b/c.md" });
    expect(one("~/notes/work/notes.md:3")).toMatchObject({ path: "~/notes/work/notes.md", line: 3 });
  });

  test("markdown links: the whole link is one match, the line comes from the target or the label", () => {
    const md = "[sessions.ts](file:///home/dev/projects/devhq/src/core/sessions.ts#L151-L171)";
    expect(one(`See ${md}.`)).toMatchObject({ raw: md, path: "/home/dev/projects/devhq/src/core/sessions.ts", line: 151, endLine: 171 });
    expect(one("[sessions.ts:151](file:///home/a/sessions.ts)")).toMatchObject({ path: "/home/a/sessions.ts", line: 151 });
    expect(one("[the parser](extension/src/file-links.ts#L40)")).toMatchObject({ path: "extension/src/file-links.ts", line: 40 });
    // A markdown link to a web page is not a file link, even when its label looks like one.
    expect(extractFileLinks("[src/a.ts](https://github.com/o/r/blob/main/src/a.ts)")).toEqual([]);
  });

  test("not files: URLs, timestamps, versions, prose, foo:bar", () => {
    for (const text of [
      "http://localhost:8558/deck",
      "https://example.com/src/app.ts:12",
      "at 20:22:44 and 19:50:29",
      "released v0.2.0 and 1.2.3",
      "Node.js and Next.js are frameworks, e.g. i.e.",
      "foo:bar baz:qux",
      "a ratio of 3:4",
      "the /chrome/file route",
      "example.com",
    ]) {
      expect({ text, links: extractFileLinks(text) }).toEqual({ text, links: [] });
    }
  });

  test("matches are ordered and never overlap", () => {
    const text = "a.json then /x/y.ts:1 then [z](file:///z.md#L2) then w/v.ts";
    const links = extractFileLinks(text);
    expect(links.map((l) => l.path)).toEqual(["a.json", "/x/y.ts", "/z.md", "w/v.ts"]);
    for (let i = 1; i < links.length; i++) expect(links[i].start).toBeGreaterThanOrEqual(links[i - 1].end);
  });

  test("parseFileTarget reads one whole location, and nothing else", () => {
    expect(parseFileTarget("src/a.ts:3-9")).toEqual({ path: "src/a.ts", line: 3, endLine: 9 });
    expect(parseFileTarget("file:///a/b.ts#L4")).toEqual({ path: "/a/b.ts", line: 4 });
    expect(parseFileTarget("https://x.dev/a.ts")).toBeNull();
    expect(parseFileTarget("not a path")).toBeNull();
    // An end before the start is dropped rather than trusted.
    expect(parseFileTarget("a.ts:9-3")).toEqual({ path: "a.ts", line: 9 });
  });

  test("segmentFileLinks splits a body into text and chips, showing a markdown link by its label", () => {
    const segs = segmentFileLinks("Fixed in [sessions.ts:151](file:///r/sessions.ts) and src/a.ts:2.");
    expect(segs.map((s) => [s.kind, s.text])).toEqual([
      ["text", "Fixed in "],
      ["file", "sessions.ts:151"],
      ["text", " and "],
      ["file", "src/a.ts:2"],
      ["text", "."],
    ]);
    expect(segmentFileLinks("no files here")).toEqual([{ kind: "text", text: "no files here" }]);
  });

  test("formatFileLocation", () => {
    expect(formatFileLocation("a.ts")).toBe("a.ts");
    expect(formatFileLocation("a.ts", 3)).toBe("a.ts:3");
    expect(formatFileLocation("a.ts", 3, 9)).toBe("a.ts:3-9");
  });
});

describe("terminal file links across wrapped rows and wide characters (acme-202)", () => {
  /** A fake xterm buffer: each row is [text, isWrapped]; "＊" stands for a width-2 character. */
  function buffer(rows: [string, boolean][], cols: number) {
    const lines = rows.map(([text, isWrapped]) => {
      const cells: { chars: string; width: number }[] = [];
      for (const ch of text) {
        if (ch === "＊") cells.push({ chars: ch, width: 2 }, { chars: "", width: 0 });
        else cells.push({ chars: ch, width: 1 });
      }
      while (cells.length < cols) cells.push({ chars: "", width: 1 });
      return {
        isWrapped,
        getCell: (x: number) => {
          const c = cells[x];
          return c && { getChars: () => c.chars, getWidth: () => c.width };
        },
      };
    });
    return { length: lines.length, getLine: (y: number) => lines[y] } as never;
  }

  test("a path wrapped across two rows is one link spanning both, found from either row", () => {
    const cols = 20;
    const b = buffer([["see /home/a/devhq/sr", false], ["c/core/x.ts:42 ok", true]], cols);
    for (const y of [1, 2]) {
      const [hit] = terminalFileLinksAt(b, y, cols);
      expect(hit.link).toMatchObject({ path: "/home/a/devhq/src/core/x.ts", line: 42 });
      expect(hit.range).toEqual({ start: { x: 5, y: 1 }, end: { x: 14, y: 2 } });
    }
  });

  test("a wide character before a path keeps the link on the right cells", () => {
    const cols = 30;
    const [hit] = terminalFileLinksAt(buffer([["＊ src/a.ts:3", false]], cols), 1, cols);
    expect(hit.range).toEqual({ start: { x: 4, y: 1 }, end: { x: 13, y: 1 } });
  });

  test("rows without paths give nothing", () => {
    expect(terminalFileLinksAt(buffer([["12:30:01 done", false]], 20), 1, 20)).toEqual([]);
  });
});

describe("file drawer formatting helpers (acme-202)", () => {
  test("line range pill, display path split", () => {
    expect(formatLineRange(151, 171)).toBe("L151–171");
    expect(formatLineRange(151)).toBe("L151");
    expect(formatLineRange(null)).toBe("");
    expect(splitDisplayPath("src/core/sessions.ts")).toEqual({ dir: "src/core/", name: "sessions.ts" });
    expect(splitDisplayPath("README.md")).toEqual({ dir: "", name: "README.md" });
  });

  test("tintLine marks comments, strings, keywords and numbers and loses no text", () => {
    const line = 'const x = "a//b" + 42; // done';
    const runs = tintLine(line, "typescript");
    expect(runs.map((r) => r.text).join("")).toBe(line);
    expect(runs.filter((r) => r.kind).map((r) => [r.kind, r.text])).toEqual([
      ["kw", "const"],
      ["str", '"a//b"'],
      ["num", "42"],
      ["com", "// done"],
    ]);
    // A keyword inside a hyphenated name (`devhq-select-pulse`) is not a keyword.
    expect(tintLine("@keyframes devhq-select-pulse {", "typescript").some((r) => r.kind === "kw")).toBe(false);
    expect(tintLine("# heading", "markdown")).toEqual([{ kind: null, text: "# heading" }]);
    expect(tintLine("x = 1  # note", "python").at(-1)).toEqual({ kind: "com", text: "# note" });
  });
});

describe("blocked prompt approval and queued comments (#48: nothing goes past a prompt without his click)", () => {
  const thread = (id: string, over: Partial<AnnotationThread> = {}): AnnotationThread => ({
    id,
    pageUrl: "http://localhost:8558/chart",
    pageKey: "http://localhost:8558/chart",
    pageTitle: "Chart",
    kind: "element",
    selector: "#cta",
    targetText: null,
    anchor: {
      selector: "#cta",
      tag: "button",
      textSnippet: null,
      docX: 1,
      docY: 2,
      rect: { x: 1, y: 2, width: 30, height: 20 },
      viewport: { width: 1000, height: 800, dpr: 1 },
    },
    sessionId: "hc:t1",
    ticketSlug: null,
    status: "open",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    resolvedAt: null,
    messages: [],
    ...over,
  });

  test("queued threads are a session's, oldest first, and their Send waits while that session is blocked", () => {
    const threads = [
      thread("th-3", { deliveryState: "queued", createdAt: 3 }),
      thread("th-1", { deliveryState: "queued", createdAt: 1 }),
      thread("th-sent", { deliveryState: "sent", createdAt: 2 }),
      thread("th-plain", { createdAt: 2 }),
      thread("th-other", { deliveryState: "queued", sessionId: "hc:t9", createdAt: 0 }),
    ];
    expect(isQueuedThread(threads[0])).toBe(true);
    expect(isQueuedThread(threads[2])).toBe(false);
    expect(isQueuedThread(threads[3])).toBe(false);
    expect(queuedThreadsForSession(threads, "hc:t1").map((t) => t.id)).toEqual(["th-1", "th-3"]);
    expect(queuedThreadsForSession(threads, "hc:t2")).toEqual([]);

    const blocked = [{ key: "hc:t1", status: "blocked" as const }];
    expect(queuedSendBlocked(threads[0], blocked)).toBe(true);
    expect(queuedSendBlocked(threads[0], [{ key: "hc:t1", status: "working" as const }])).toBe(false);
    expect(queuedSendBlocked(threads[4], blocked)).toBe(false);
    expect(QUEUED_SEND_BLOCKED_TITLE).toBe("Approve the blocked prompt first");

    expect(queuedReadyText(1)).toBe("Prompt answered — 1 queued comment ready");
    expect(queuedReadyText(3)).toBe("Prompt answered — 3 queued comments ready");
    expect(QUEUED_HINT).toBe("Saved & queued — approve the prompt in the Side Panel to send.");
  });

  test("the banner reads a prompt again when its session or message changes, and words each answer's outcome", () => {
    expect(blockedPromptSig(null)).toBeNull();
    expect(blockedPromptSig({ key: "hc:t1", status: "working", message: null })).toBeNull();
    const sig = blockedPromptSig({ key: "hc:t1", status: "blocked", message: "Approve edit?" });
    expect(sig).not.toBeNull();
    expect(blockedPromptSig({ key: "hc:t1", status: "blocked", message: "Approve edit?" })).toBe(sig);
    expect(blockedPromptSig({ key: "hc:t1", status: "blocked", message: "Run tests?" })).not.toBe(sig);
    expect(blockedPromptSig({ key: "hc:t2", status: "blocked", message: "Approve edit?" })).not.toBe(sig);

    expect(promptOptionClass("primary")).toBe("btn sm blocked-option");
    expect(promptOptionClass("default")).toBe("btn ghost sm blocked-option");
    expect(promptOptionClass("danger")).toBe("btn sm danger-ghost blocked-option");

    expect(promptRespondNotice({ ok: true, status: "sent" })).toEqual({ tone: "info", text: "Answered the prompt." });
    expect(promptRespondNotice({ ok: false, status: "stale" }).tone).toBe("warn");
    expect(promptRespondNotice({ ok: false, status: "not_blocked", message: "Session is no longer waiting on a prompt." })).toEqual({
      tone: "info",
      text: "Session is no longer waiting on a prompt.",
    });
    expect(promptRespondNotice({ ok: false, status: "gone", message: "Session terminal is gone." })).toEqual({
      tone: "error",
      text: "Session terminal is gone.",
    });
    expect(promptRespondNotice(null).tone).toBe("error");
  });

  test("MV3 background: a comment to a blocked session goes to the hub, resolves as queued, is never delivered on its own, and prompt / deliver requests round-trip by requestId", () => {
    const bgPath = resolve(EXT, "src", "background.ts");
    const harness = `
      const listeners = { onConnect: [], onMessage: [] };
      const sockets = [];
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      globalThis.__DEVHQ_EXT_BUILD_ID__ = "testbuild";
      globalThis.__DEVHQ_EXT_VERSION__ = "0.2.0-beta";
      globalThis.WebSocket = class {
        static OPEN = 1; static CONNECTING = 0; static CLOSING = 2; static CLOSED = 3;
        readyState = 0;
        sent = [];
        handlers = {};
        constructor(url) { this.url = url; sockets.push(this); }
        addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); }
        emit(type, ev = {}) { for (const fn of this.handlers[type] ?? []) fn(ev); }
        serve(msg) { this.emit("message", { data: JSON.stringify(msg) }); }
        send(data) { this.sent.push(JSON.parse(data)); }
        close() { this.readyState = 3; }
      };
      const tab = { id: 42, windowId: 1, url: "http://localhost:8558/chart", title: "Chart", active: true, status: "complete" };
      const noop = { addListener: () => {} };
      globalThis.chrome = {
        runtime: {
          id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          getManifest: () => ({ version: "0.2.0", version_name: "0.2.0-beta" }),
          onConnect: { addListener: (fn) => listeners.onConnect.push(fn) },
          onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
        },
        sidePanel: { setPanelBehavior: async () => {} },
        alarms: { create: () => {}, onAlarm: noop },
        commands: { onCommand: noop },
        windows: { WINDOW_ID_NONE: -1, onFocusChanged: noop },
        scripting: { executeScript: async (arg) => (arg.func ? [{ documentId: "doc-42", result: tab.url }] : [{}]) },
        tabs: {
          query: async () => [tab],
          get: async () => tab,
          sendMessage: async () => ({ ok: true }),
          onActivated: noop,
          onRemoved: noop,
          onUpdated: noop,
        },
        storage: {
          local: { get: async () => ({ devhq_settings: { host: "127.0.0.1", port: 8558, token: "tok" } }), set: async () => {} },
          session: { get: async () => ({}), set: async () => {} },
        },
      };

      await import(${JSON.stringify(bgPath)});
      await sleep(25);
      const ws = sockets.at(-1);
      ws.readyState = 1;
      ws.emit("open");
      const session = {
        key: "hc:t1", target: "t1", backend: "hc", kind: "agent", terminalAddress: "t1", hcAddress: "t1",
        harness: "claude", machine: "home", folder: "/w", ticketSlug: null, ticketTitle: null,
        status: "blocked", blockedKind: "permission", message: "Approve edit?", controllable: true, reachable: true,
      };
      ws.serve({
        type: "welcome", protocolVersion: 1, serverVersion: "test", sessions: [session], threads: [],
        bindings: [{ tabId: 42, sessionKey: "hc:t1", boundBy: "user", boundAt: 1, url: tab.url, title: "Chart" }],
      });
      await sleep(10);

      const panelMsgs = [];
      const portMsg = [];
      listeners.onConnect[0]({
        name: "devhq-sidepanel",
        sender: { url: "chrome-extension://x/sidepanel.html" },
        postMessage: (m) => panelMsgs.push(m),
        onMessage: { addListener: (fn) => portMsg.push(fn) },
        onDisconnect: noop,
      });
      await sleep(10);
      const fromPanel = (m) => portMsg[0](m);

      // 1. A comment to the blocked session still goes to the hub, which queues it.
      const sent = new Promise((resolve) => listeners.onMessage[0]({
        type: "ANNOTATION_SEND",
        includeScreenshot: false,
        draft: {
          draftId: "d-q1", kind: "element", url: tab.url, title: "Chart", note: "Fix the padding",
          viewport: { width: 1000, height: 800, dpr: 1 }, elements: [], regionRect: { x: 1, y: 2, width: 30, height: 20 },
        },
      }, { tab }, resolve));
      await sleep(20);
      const feedback = ws.sent.find((m) => m.type === "feedback.send");
      ws.serve({ type: "feedback.result", requestId: feedback?.requestId, status: "queued", threadIds: ["th-q1"], briefPath: null, message: "Saved & queued." });
      const annotation = await sent;
      const queuedToast = panelMsgs.find((m) => m.type === "TOAST" && m.message === "Saved & queued.");

      // 2. The hub says it's queued and the session moves on: nothing is delivered without his click.
      ws.serve({ type: "threads.updated", threads: [{
        id: "th-q1", pageUrl: tab.url, pageKey: tab.url, pageTitle: "Chart", kind: "element", selector: "#cta", targetText: null,
        anchor: { selector: "#cta", tag: "button", textSnippet: null, docX: 1, docY: 2, rect: { x: 1, y: 2, width: 30, height: 20 }, viewport: { width: 1000, height: 800, dpr: 1 } },
        sessionId: "hc:t1", ticketSlug: null, status: "open", createdAt: 1, updatedAt: 1, resolvedAt: null, messages: [], deliveryState: "queued",
      }] });
      ws.serve({ type: "sessions.updated", sessions: [{ ...session, status: "working", message: null }] });
      await sleep(30);
      const autoDeliveries = ws.sent.filter((m) => m.type === "thread.deliver").length;

      // 3. His Send: THREAD_DELIVER becomes thread.deliver, and its result comes back by requestId.
      fromPanel({ type: "THREAD_DELIVER", requestId: "deliver-1", threadId: "th-q1" });
      await sleep(10);
      const deliverWire = ws.sent.filter((m) => m.type === "thread.deliver");
      ws.serve({ type: "thread.deliver.result", requestId: "deliver-1", ok: true, status: "sent" });
      // A result nobody waits for (another client's, or a repeat) reaches no panel.
      ws.serve({ type: "thread.deliver.result", requestId: "deliver-1", ok: true, status: "sent" });
      await sleep(5);
      const deliverResults = panelMsgs.filter((m) => m.type === "THREAD_DELIVER_RESULT");

      // 4. Reading and answering the prompt.
      fromPanel({ type: "PROMPT_READ", requestId: "read-1", sessionKey: "hc:t1" });
      fromPanel({ type: "PROMPT_RESPOND", requestId: "answer-1", sessionKey: "hc:t1", action: "keys", keys: ["down", "enter"], expectedMessage: "Approve edit?" });
      await sleep(10);
      const readWire = ws.sent.find((m) => m.type === "session.prompt.read");
      const respondWire = ws.sent.find((m) => m.type === "session.prompt.respond");
      const prompt = { kind: "permission", message: "Approve edit?", title: "Edit file?", excerpt: "Do you want to edit?", options: [], allowsFreeText: false, freeTextKeys: [] };
      ws.serve({ type: "session.prompt.result", requestId: "read-1", ok: true, sessionKey: "hc:t1", prompt });
      await sleep(5);
      const readResult = panelMsgs.find((m) => m.type === "PROMPT_READ_RESULT");

      // 5. The socket closes with the answer unanswered: the panel hears it failed.
      ws.readyState = 3;
      ws.emit("close", { code: 1008, reason: "" });
      await sleep(5);
      const respondResult = panelMsgs.find((m) => m.type === "PROMPT_RESPOND_RESULT");

      console.log(JSON.stringify({
        feedbackSent: Boolean(feedback),
        annotation,
        queuedToastTone: queuedToast?.tone ?? null,
        autoDeliveries,
        deliverWire,
        deliverResults,
        readWire,
        respondWire,
        readResult,
        respondResult,
      }));
    `;
    const res = Bun.spawnSync([process.execPath, "-e", harness], { cwd: ROOT });
    if (res.exitCode !== 0) {
      throw new Error(`Queued-comment harness failed:\nSTDOUT: ${res.stdout.toString()}\nSTDERR: ${res.stderr.toString()}`);
    }
    const out = JSON.parse(res.stdout.toString().trim().split("\n").at(-1)!) as Record<string, unknown>;
    expect(out.feedbackSent).toBe(true);
    expect(out.annotation).toEqual({ ok: true, status: "queued", threadIds: ["th-q1"], briefPath: null, message: "Saved & queued." });
    expect(out.queuedToastTone).toBe("warn");
    expect(out.autoDeliveries).toBe(0);
    expect(out.deliverWire).toEqual([{ type: "thread.deliver", requestId: "deliver-1", threadId: "th-q1" }]);
    expect(out.deliverResults).toEqual([{ type: "THREAD_DELIVER_RESULT", requestId: "deliver-1", ok: true, status: "sent" }]);
    expect(out.readWire).toEqual({ type: "session.prompt.read", requestId: "read-1", sessionKey: "hc:t1" });
    expect(out.respondWire).toEqual({
      type: "session.prompt.respond",
      requestId: "answer-1",
      sessionKey: "hc:t1",
      action: "keys",
      keys: ["down", "enter"],
      expectedMessage: "Approve edit?",
    });
    expect((out.readResult as { ok: boolean; prompt: { title: string } }).ok).toBe(true);
    expect((out.readResult as { prompt: { title: string } }).prompt.title).toBe("Edit file?");
    expect(out.respondResult).toMatchObject({ type: "PROMPT_RESPOND_RESULT", requestId: "answer-1", ok: false, status: "error" });
  });

  test("background.ts sends thread.deliver only for a panel's THREAD_DELIVER, and no longer refuses a blocked session client-side", () => {
    const bg = src("background.ts");
    expect(bg.match(/type: "thread\.deliver"/g)?.length).toBe(1);
    expect(between(bg, "function hubRequestWire", "function hubRequestFailure")).toContain('type: "thread.deliver"');
    expect(bg.match(/forwardHubRequest\(/g)?.length).toBe(2);
    expect(bg).toMatch(/case "PROMPT_READ":\s*case "PROMPT_RESPOND":\s*case "THREAD_DELIVER":\s*void forwardHubRequest\(msg\);/);
    const send = between(bg, "async function handleAnnotationSend", "async function dispatchUserSend");
    expect(send).not.toContain('status: "blocked"');
    expect(send).not.toContain('target.status === "blocked"');
  });

  test("sidepanel.ts posts THREAD_DELIVER only from Send now / Send queued clicks", () => {
    const panel = src("sidepanel.ts");
    expect(panel.match(/type: "THREAD_DELIVER"/g)?.length).toBe(1);
    expect(between(panel, "async function deliverQueued", "function renderQueuedReady")).toContain('type: "THREAD_DELIVER"');
    // The definition plus exactly the two click handlers.
    expect(panel.match(/deliverQueued\(/g)?.length).toBe(3);
    expect(panel).toContain('sendNowBtn.addEventListener("click", () => void deliverQueued([t.id]));');
    expect(between(panel, 'queuedReadySendBtn.addEventListener("click"', "});")).toContain("void deliverQueued(");
  });

  test("the banner sits above every tab, builds its DOM without innerHTML, and replaces the passive Blocked strip", () => {
    const html = src("sidepanel.html");
    const banner = between(html, "<section class=\"blocked-banner\"", "</section>");
    expect(banner).toContain("<pre class=\"blocked-excerpt\" data-blocked-excerpt hidden></pre>");
    expect(html.indexOf("data-blocked-banner")).toBeLessThan(html.indexOf("data-workspace>"));
    expect(html.indexOf("data-queued-ready")).toBeLessThan(html.indexOf("data-workspace>"));

    const panel = src("sidepanel.ts");
    const bannerCode = between(panel, "// ── Blocked Prompt Banner & queued comments", "// ── First-class Threads workspace");
    expect(bannerCode).not.toContain("innerHTML");
    expect(bannerCode).toContain("blockedExcerptEl.textContent = prompt?.excerpt");
    expect(bannerCode).toContain("expectedMessage: prompt.message");
    expect(panel).toContain("renderBlockedBanner(state.connection === \"connected\" ? currentSession : null);");
    expect(between(panel, "function updateTermStatus", "function clearPendingTermResize")).not.toContain("Blocked:");
  });

  test("content.ts closes the composer on queued like a send, says so in amber, and marks queued pins", () => {
    const content = src("content.ts");
    const send = between(content, "function sendAnnotationFromPopover", "function setPickerActive");
    expect(send).toContain("if (res && res.ok) {");
    expect(send).toContain("flashHudSent(res);");
    const flash = between(content, "function flashHudSent", "function resetHudHint");
    expect(flash).toContain('const queued = res.status === "queued";');
    expect(flash).toContain("hud.dataset.warn = \"true\";");
    expect(flash).toContain("QUEUED_HINT");
    expect(between(content, "function renderThreadBadges", "if (openThreadId)")).toContain("if (queued) {");
    expect(between(content, "function openThreadCard", "function renderThreadBadges")).toContain("if (isQueuedThread(t)) {");
    expect(content).toMatch(/\.queued-pill \{[^}]*background: #fef3c7;/);
  });
});

describe("acme-227: a workspace's tab binds itself, and Open workspace in Chrome", () => {
  const planner = {
    uid: "w1",
    slug: "feat-planner",
    project: "app",
    branch: "feat-planner",
    dir: "/ws/app/feat-planner",
    ticketSlug: "app-7",
    ticketTitle: "Weekly planner",
    sessionId: "hc:t4",
    ports: [30401],
    hosts: ["web.feat-planner.dev.localhost"],
  };
  const live = [{ key: "hc:t1" }, { key: "hc:t4" }, { key: "hc:t9" }];
  const resolve4 = (over: Partial<Parameters<typeof resolveTabSessionKey>[0]> = {}) =>
    resolveTabSessionKey({
      tab: { tabId: 7, url: "http://localhost:30401/plan" },
      tabAllowed: true,
      tabSessions: {},
      bindings: [],
      workspaces: [planner],
      preferredSessions: { "http://localhost:30401": "hc:t9" },
      sessions: live,
      currentSessionKey: null,
      ...over,
    });

  test("resolveTabSessionKey: a tab on a workspace's port or Caddy host resolves to its live agent; his own choice for the tab still wins", () => {
    expect(resolve4()).toBe("hc:t4");
    expect(resolve4({ tab: { tabId: 7, url: "https://web.feat-planner.dev.localhost/plan" }, preferredSessions: {} })).toBe("hc:t4");
    // His choice for this tab, or his binding of it, wins over the workspace's agent.
    expect(resolve4({ tabSessions: { 7: "hc:t1" } })).toBe("hc:t1");
    expect(resolve4({ bindings: [{ tabId: 7, sessionKey: "hc:t1", boundBy: "user" }] })).toBe("hc:t1");
    // The workspace's agent gone, or none: the origin's preference, as before.
    expect(resolve4({ sessions: [{ key: "hc:t1" }, { key: "hc:t9" }] })).toBe("hc:t9");
    expect(resolve4({ workspaces: [{ ...planner, sessionId: null }] })).toBe("hc:t9");
    // Off any workspace, or with no map (an older hub): nothing changes.
    expect(resolve4({ tab: { tabId: 7, url: "http://localhost:5173/" }, preferredSessions: {} })).toBeNull();
    expect(resolve4({ workspaces: undefined, preferredSessions: {} })).toBeNull();
  });

  test("tabRouteLabel: the composer's pill says where a pin is filed", () => {
    expect(tabRouteLabel(planner)).toBe("Workspace · app-7 · adds Task");
    expect(tabRouteLabel({ ...planner, ticketSlug: null })).toBe("Workspace · feat-planner");
    expect(tabRouteLabel(null)).toBe("Main tab · Orchestrator");
  });

  test("content.ts: the Ticket page's link is taken only on a trusted, unmodified click on a local page, to a local URL, before any default; the pill is built without innerHTML", () => {
    const content = src("content.ts");
    const links = between(content, "function installWorkspaceTabLinks", "function recentPageErrorsNow");
    expect(links).toContain('closest("a[data-open-workspace-tab]")');
    const order = ["if (!e.isTrusted) return;", "if (!isLocalOrLanUrl(window.location.href)) return;", "!isLocalOrLanUrl(url)", "e.preventDefault();", 'type: "OPEN_WORKSPACE_TAB"'].map((s) => links.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(links).toMatch(/e\.metaKey \|\| e\.ctrlKey \|\| e\.shiftKey \|\| e\.altKey/);
    expect(links).toContain("link.dataset.workspaceUrl || link.href");
    expect(links).toMatch(/\},\s*true,\s*\);/);
    expect(content).toContain('const popRoute = document.createElement("span");');
    expect(content).toContain("popRoute.textContent = tabRouteLabel(routeWorkspace);");
    expect(content).not.toMatch(/popRoute\.innerHTML/);
  });

  test("MV3 background: OPEN_WORKSPACE_TAB opens the panel inside the click, brings the open workspace tab forward or opens one, binds it to the workspace's agent, and refuses public URLs; a pin there goes to that agent as a task of its ticket", () => {
    const bgPath = resolve(EXT, "src", "background.ts");
    const harness = `
      const listeners = { onConnect: [], onMessage: [], onRemoved: [] };
      const sockets = [];
      const calls = [];
      let inClick = false;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      globalThis.__DEVHQ_EXT_BUILD_ID__ = "testbuild";
      globalThis.__DEVHQ_EXT_VERSION__ = "0.2.0-beta";
      globalThis.WebSocket = class {
        static OPEN = 1; static CONNECTING = 0; static CLOSING = 2; static CLOSED = 3;
        readyState = 0;
        sent = [];
        handlers = {};
        constructor(url) { this.url = url; sockets.push(this); }
        addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); }
        emit(type, ev = {}) { for (const fn of this.handlers[type] ?? []) fn(ev); }
        serve(msg) { this.emit("message", { data: JSON.stringify(msg) }); }
        send(data) { this.sent.push(JSON.parse(data)); }
        close() { this.readyState = 3; }
      };
      const ticketTab = { id: 7, windowId: 1, url: "http://127.0.0.1:8558/t/app-7", title: "app-7", active: true, status: "complete" };
      const wsTab = { id: 9, windowId: 1, url: "http://localhost:30401/plan", title: "Planner", active: false, status: "complete" };
      let open = [ticketTab, wsTab];
      let nextId = 50;
      const noop = { addListener: () => {} };
      const record = (op) => (arg) => { calls.push({ op, arg, inClick }); return Promise.resolve({ id: nextId }); };
      globalThis.chrome = {
        runtime: {
          id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          getManifest: () => ({ version: "0.2.0", version_name: "0.2.0-beta" }),
          onConnect: { addListener: (fn) => listeners.onConnect.push(fn) },
          onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
        },
        sidePanel: { setPanelBehavior: async () => {}, setOptions: record("sidePanel.setOptions"), open: record("sidePanel.open") },
        alarms: { create: () => {}, onAlarm: noop },
        commands: { onCommand: noop },
        windows: { WINDOW_ID_NONE: -1, onFocusChanged: noop, update: async (id, info) => { calls.push({ op: "windows.update", arg: { id, ...info }, inClick }); } },
        scripting: { executeScript: async (arg) => (arg.func ? [{ documentId: "doc", result: ticketTab.url }] : [{}]) },
        tabs: {
          query: async () => open,
          get: async (id) => open.find((t) => t.id === id),
          sendMessage: async () => ({ ok: true }),
          create: async (props) => { calls.push({ op: "tabs.create", arg: props, inClick }); const t = { id: nextId++, windowId: 1, url: props.url, title: "", active: true, status: "loading" }; open = [...open, t]; return t; },
          update: async (id, props) => { calls.push({ op: "tabs.update", arg: { id, ...props }, inClick }); return open.find((t) => t.id === id); },
          onActivated: noop,
          onRemoved: { addListener: (fn) => listeners.onRemoved.push(fn) },
          onUpdated: noop,
        },
        storage: {
          local: { get: async () => ({ devhq_settings: { host: "127.0.0.1", port: 8558, token: "tok" } }), set: async () => {} },
          session: { get: async () => ({}), set: async () => {} },
        },
      };

      await import(${JSON.stringify(bgPath)});
      await sleep(25);
      const ws = sockets.at(-1);
      ws.readyState = 1;
      ws.emit("open");
      const agent = (key) => ({
        key, target: key.slice(3), backend: "hc", kind: "agent", terminalAddress: key.slice(3), hcAddress: key.slice(3),
        harness: "claude", machine: "home", folder: "/w", ticketSlug: null, ticketTitle: null,
        status: "idle", blockedKind: null, message: null, controllable: true, reachable: true,
      });
      const planner = ${JSON.stringify(planner)};
      ws.serve({ type: "welcome", protocolVersion: 1, serverVersion: "test", sessions: [agent("hc:t1"), agent("hc:t4")], threads: [], bindings: [], tasks: [], workspaces: [planner] });
      await sleep(10);
      const panelMsgs = [];
      listeners.onConnect[0]({
        name: "devhq-sidepanel",
        sender: { url: "chrome-extension://x/sidepanel.html" },
        postMessage: (m) => panelMsgs.push(m),
        onMessage: { addListener: () => {} },
        onDisconnect: noop,
      });
      await sleep(10);
      calls.splice(0);
      const click = (sender, msg) => {
        let answer;
        inClick = true;
        listeners.onMessage[0]({ type: "OPEN_WORKSPACE_TAB", workspaceSlug: "feat-planner", ticketSlug: "app-7", sessionId: "hc:t1", ...msg }, { tab: sender }, (r) => { answer = r; });
        inClick = false;
        return answer;
      };
      const lastState = () => panelMsgs.filter((m) => m.type === "STATE_SNAPSHOT").at(-1).state;

      // 1. The workspace's tab is open: its panel opens inside the click, then the tab comes forward, bound to the workspace's agent.
      const existing = { answer: click(ticketTab, { url: "http://localhost:30401/" }) };
      await sleep(30);
      existing.calls = calls.splice(0);
      existing.tabSessions = lastState().tabSessions;
      existing.showTasks = panelMsgs.filter((m) => m.type === "SHOW_TASKS");

      // 2. Not open: per-tab mode can't open a panel for a tab not made yet, so nothing opens inside the click; the new tab is made and bound.
      open = [ticketTab];
      for (const fn of listeners.onRemoved) fn(9, { windowId: 1, isWindowClosing: false });
      await sleep(20);
      calls.splice(0);
      const created = { answer: click(ticketTab, { url: "http://localhost:30401/" }) };
      await sleep(30);
      created.calls = calls.splice(0);
      created.tabSessions = lastState().tabSessions;

      // 3. Public URLs, and clicks from public pages, are refused: no panel, no tab.
      const refused = [
        click(ticketTab, { url: "https://example.com/" }),
        click(ticketTab, { url: "javascript:alert(1)" }),
        click({ ...ticketTab, url: "https://evil.example/t/app-7" }, { url: "http://localhost:30401/" }),
      ];
      await sleep(20);
      const refusedCalls = calls.splice(0);

      // 4. A pin on the workspace's tab, with nothing bound by hand: to the workspace's agent, as a task of its ticket.
      open = [ticketTab, wsTab];
      const sent = new Promise((resolve) => listeners.onMessage[0]({
        type: "ANNOTATION_SEND",
        includeScreenshot: false,
        draft: { draftId: "d-ws1", kind: "element", url: "http://localhost:30401/plan", title: "Planner", note: "Start weeks on Monday", viewport: { width: 1000, height: 800, dpr: 1 }, elements: [], regionRect: { x: 1, y: 2, width: 30, height: 20 } },
      }, { tab: { ...wsTab, id: 77 } }, resolve));
      await sleep(20);
      const feedback = ws.sent.find((m) => m.type === "feedback.send");
      ws.serve({ type: "feedback.result", requestId: feedback?.requestId, status: "sent", threadIds: ["tsk-1"], briefPath: null });
      await sent;

      console.log(JSON.stringify({ existing, created, refused, refusedCalls, feedback: feedback?.batch, activeWorkspace: lastState().activeWorkspace, workspaces: lastState().workspaces }));
    `;
    const res = Bun.spawnSync([process.execPath, "-e", harness], { cwd: ROOT });
    if (res.exitCode !== 0) {
      throw new Error(`OPEN_WORKSPACE_TAB harness failed:\nSTDOUT: ${res.stdout.toString()}\nSTDERR: ${res.stderr.toString()}`);
    }
    type Call = { op: string; arg: Record<string, unknown>; inClick: boolean };
    const out = JSON.parse(res.stdout.toString().trim().split("\n").at(-1)!) as {
      existing: { answer: unknown; calls: Call[]; tabSessions: Record<string, string>; showTasks: unknown[] };
      created: { answer: unknown; calls: Call[]; tabSessions: Record<string, string> };
      refused: unknown[];
      refusedCalls: Call[];
      feedback: { sessionKey: string; ticketSlug?: string };
      workspaces: unknown[];
    };
    const ops = (calls: Call[]) => calls.map((c) => [c.op, c.inClick]);

    // 1. Existing tab: setOptions + open on tab 9 inside the click, before anything async.
    expect(out.existing.answer).toEqual({ ok: true });
    expect(out.existing.calls.filter((c) => c.inClick)).toEqual([
      { op: "sidePanel.setOptions", arg: { tabId: 9, path: "sidepanel.html?tabId=9", enabled: true }, inClick: true },
      { op: "sidePanel.open", arg: { tabId: 9 }, inClick: true },
    ]);
    expect(ops(out.existing.calls.filter((c) => !c.inClick))).toEqual([
      ["windows.update", false],
      ["tabs.update", false],
    ]);
    expect(out.existing.calls.find((c) => c.op === "tabs.update")?.arg).toEqual({ id: 9, active: true });
    // The hub's agent for the workspace (hc:t4), not the page's word for it (hc:t1).
    expect(out.existing.tabSessions["9"]).toBe("hc:t4");
    expect(out.existing.showTasks).toEqual([{ type: "SHOW_TASKS", ticketSlug: "app-7" }]);

    // 2. New tab: nothing inside the click in per-tab mode; the tab is made, then its panel is asked for and the tab bound.
    expect(out.created.answer).toEqual({ ok: true });
    expect(out.created.calls.filter((c) => c.inClick)).toEqual([]);
    expect(out.created.calls[0]).toEqual({ op: "tabs.create", arg: { url: "http://localhost:30401/", active: true }, inClick: false });
    expect(ops(out.created.calls.slice(1, 3))).toEqual([
      ["sidePanel.setOptions", false],
      ["sidePanel.open", false],
    ]);
    expect(out.created.tabSessions["50"]).toBe("hc:t4");

    // 3. Refused: no panel, no tab.
    expect(out.refused).toEqual([{ ok: false }, { ok: false }, { ok: false }]);
    expect(out.refusedCalls).toEqual([]);

    // 4. The pin goes to the workspace's agent, as a task of its ticket.
    expect(out.feedback).toMatchObject({ sessionKey: "hc:t4", ticketSlug: "app-7" });
    expect(out.workspaces).toEqual([planner]);
  });
});

describe("acme-227: the Side Panel's Tasks tab (his pins and tasks first, the agent's plan folded below)", () => {
  const task = (id: string, over: Partial<ChromeTaskSummary> = {}): ChromeTaskSummary => ({
    id,
    ticketSlug: "app-7",
    title: id,
    source: "human",
    kind: "task",
    status: "todo",
    blockedReason: null,
    position: 0,
    sessionId: null,
    pageUrl: null,
    pageTitle: "",
    createdAt: 1,
    updatedAt: 1,
    resolvedAt: null,
    messages: [],
    ...over,
  });
  const pin = (id: string, over: Partial<AnnotationThread> = {}): AnnotationThread =>
    ({
      id,
      pageUrl: "http://localhost:30401/plan",
      pageKey: "http://localhost:30401/plan",
      pageTitle: "Planner",
      kind: "element",
      selector: "#cta",
      targetText: null,
      anchor: { selector: "#cta", tag: "button", textSnippet: null, docX: 1, docY: 2, rect: { x: 1, y: 2, width: 30, height: 20 }, viewport: { width: 1000, height: 800, dpr: 1 } },
      sessionId: "hc:t4",
      ticketSlug: "app-7",
      status: "open",
      createdAt: 1,
      updatedAt: 1,
      resolvedAt: null,
      messages: [],
      ...over,
    }) as AnnotationThread;

  test("ticketTaskBoard: one ticket's pins and plain tasks of his in the filtered status, and the agent's whole plan with its tally", () => {
    const threads = [pin("p-open"), pin("p-done", { status: "resolved" }), pin("p-other", { ticketSlug: "app-8" })];
    const tasks = [
      task("a-1", { source: "agent", status: "done" }),
      task("h-todo"),
      task("pin-as-task", { kind: "element" }),
      task("a-2", { source: "agent", status: "doing" }),
      task("h-done", { status: "done" }),
      task("a-3", { source: "agent" }),
      task("elsewhere", { ticketSlug: "app-8" }),
    ];
    const active = ticketTaskBoard("app-7", threads, tasks, "active");
    expect(active.pins.map((t) => t.id)).toEqual(["p-open"]);
    // A pin is drawn once, as its thread card: its task row is not repeated among his plain tasks.
    expect(active.humanTasks.map((t) => t.id)).toEqual(["h-todo"]);
    expect(active.agentPlan.map((t) => t.id)).toEqual(["a-1", "a-2", "a-3"]);
    expect([active.agentDone, active.agentPlanOpen]).toEqual([1, true]);
    expect(agentPlanLabel(active.agentDone, active.agentPlan.length)).toBe("Agent plan · 1/3 done");

    const done = ticketTaskBoard("app-7", threads, tasks, "resolved");
    expect(done.pins.map((t) => t.id)).toEqual(["p-done"]);
    expect(done.humanTasks.map((t) => t.id)).toEqual(["h-done"]);
    // The plan is the same whichever status he filters by.
    expect(done.agentPlan).toEqual(active.agentPlan);
  });

  test("the agent plan opens while a step is doing or blocked, and folds when it is neither", () => {
    const board = (steps: ChromeTaskSummary[]) => ticketTaskBoard("app-7", [], steps, "active");
    expect(board([task("a", { source: "agent" }), task("b", { source: "agent", status: "done" })]).agentPlanOpen).toBe(false);
    expect(board([task("a", { source: "agent", blockedReason: "Needs the API key" })]).agentPlanOpen).toBe(true);
    expect(board([task("a", { source: "agent", status: "doing" })]).agentPlanOpen).toBe(true);
    expect(board([]).agentPlan).toEqual([]);
  });

  test("a task of his: its pill and its moves (Start/Done/Reopen, Unblock first while blocked)", () => {
    expect(humanTaskActions(task("t"))).toEqual(["start", "done"]);
    expect(humanTaskActions(task("t", { status: "doing" }))).toEqual(["done"]);
    expect(humanTaskActions(task("t", { status: "review" }))).toEqual(["done", "reopen"]);
    expect(humanTaskActions(task("t", { status: "done" }))).toEqual(["reopen"]);
    expect(humanTaskActions(task("t", { status: "doing", blockedReason: "why" }))).toEqual(["unblock", "done"]);
    expect(taskStatusLabel(task("t", { status: "doing" }))).toBe("Doing");
    expect(taskStatusLabel(task("t", { status: "doing", blockedReason: "why" }))).toBe("Blocked");
    expect(taskStatusLabel(task("t", { status: "done", blockedReason: "why" }))).toBe("Done");
  });

  test("the tab is scoped to the shown tab's workspace's ticket, unless he asks for every ticket", () => {
    expect(tasksScopeTicket({ ticketSlug: "app-7" }, false)).toBe("app-7");
    expect(tasksScopeTicket({ ticketSlug: "app-7" }, true)).toBeNull();
    expect(tasksScopeTicket({ ticketSlug: null }, false)).toBeNull();
    expect(tasksScopeTicket(null, false)).toBeNull();
  });

  test("sidepanel: the tab says Tasks (selectors unchanged); the banner, pins-then-plan order, the <details> plan and + Add task are built without innerHTML and sent as TASK_CHANGE", () => {
    const html = readFileSync(resolve(EXT, "src", "sidepanel.html"), "utf8");
    expect(html).toMatch(/data-workspace-tab="threads"[^>]*>\s*<span>Tasks<\/span>/);
    expect(html).not.toContain("<span>Threads</span>");
    expect(html).toMatch(/<section class="threads-pane" data-threads-pane aria-label="Tasks" hidden>\s*<div class="ws-banner" data-ws-banner hidden><\/div>/);

    const panel = src("sidepanel.ts");
    const tasksUi = between(panel, "function renderWorkspaceBanner", "// ── Event wiring");
    expect(tasksUi).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML/);
    expect(tasksUi).toContain('link.textContent = "Open ticket ↗";');
    expect(tasksUi).toContain('scopeBtn.textContent = scopeTicket ? "All tickets" : `Back to ${slug}`;');
    const board = between(panel, "function renderTicketTaskBoard", "// ── Event wiring");
    // His section (pins, then his tasks, then + Add task) is appended before the agent's plan.
    const order = ["for (const pin of board.pins)", "for (const task of board.humanTasks)", '"+ Add task"', "threadsListEl.appendChild(mine);", 'document.createElement("details")', "threadsListEl.appendChild(plan);"].map((s) => board.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(board).toContain("summary.textContent = agentPlanLabel(board.agentDone, board.agentPlan.length);");
    expect(board).toContain("plan.open = open;");
    // Every change goes through the hub as TASK_CHANGE: never a Send, a thread reply or a delivery.
    expect(tasksUi).toContain('askHub({ type: "TASK_CHANGE", requestId: hubRequestId("task"), change })');
    expect(tasksUi).not.toMatch(/THREAD_REPLY|THREAD_DELIVER|PANEL_ANNOTATION_SEND|feedback\.send/);
    // Scoped while on a workspace's tab; SHOW_TASKS from Open workspace in Chrome lands on its ticket's tasks.
    expect(panel).toMatch(/if \(msg\.type === "SHOW_TASKS"\) \{\s*\/\/[^\n]*\n\s*tasksShowAllTickets = false;\s*setWorkspaceTab\("threads"\);/);
  });

  test("MV3 background: a panel's TASK_CHANGE becomes task.create / task.status / task.reply (and nothing that types into a terminal); results return by requestId, and a closed socket fails them", () => {
    const bgPath = resolve(EXT, "src", "background.ts");
    const harness = `
      const listeners = { onConnect: [], onMessage: [] };
      const sockets = [];
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      globalThis.__DEVHQ_EXT_BUILD_ID__ = "testbuild";
      globalThis.__DEVHQ_EXT_VERSION__ = "0.2.0-beta";
      globalThis.WebSocket = class {
        static OPEN = 1; static CONNECTING = 0; static CLOSING = 2; static CLOSED = 3;
        readyState = 0;
        sent = [];
        handlers = {};
        constructor(url) { this.url = url; sockets.push(this); }
        addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); }
        emit(type, ev = {}) { for (const fn of this.handlers[type] ?? []) fn(ev); }
        serve(msg) { this.emit("message", { data: JSON.stringify(msg) }); }
        send(data) { this.sent.push(JSON.parse(data)); }
        close() { this.readyState = 3; }
      };
      const tab = { id: 9, windowId: 1, url: "http://localhost:30401/plan", title: "Planner", active: true, status: "complete" };
      const noop = { addListener: () => {} };
      globalThis.chrome = {
        runtime: {
          id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          getManifest: () => ({ version: "0.2.0", version_name: "0.2.0-beta" }),
          onConnect: { addListener: (fn) => listeners.onConnect.push(fn) },
          onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
        },
        sidePanel: { setPanelBehavior: async () => {} },
        alarms: { create: () => {}, onAlarm: noop },
        commands: { onCommand: noop },
        windows: { WINDOW_ID_NONE: -1, onFocusChanged: noop },
        scripting: { executeScript: async (arg) => (arg.func ? [{ documentId: "doc", result: tab.url }] : [{}]) },
        tabs: { query: async () => [tab], get: async () => tab, sendMessage: async () => ({ ok: true }), onActivated: noop, onRemoved: noop, onUpdated: noop },
        storage: {
          local: { get: async () => ({ devhq_settings: { host: "127.0.0.1", port: 8558, token: "tok" } }), set: async () => {} },
          session: { get: async () => ({}), set: async () => {} },
        },
      };

      await import(${JSON.stringify(bgPath)});
      await sleep(25);
      const ws = sockets.at(-1);
      ws.readyState = 1;
      ws.emit("open");
      const step = { id: "tsk-a1", ticketSlug: "app-7", title: "Write the migration", source: "agent", kind: "task", status: "doing", blockedReason: null, position: 0, sessionId: "hc:t4", pageUrl: null, pageTitle: "", createdAt: 1, updatedAt: 1, resolvedAt: null, messages: [] };
      const planner = { uid: "w1", slug: "feat-planner", project: "app", branch: "feat-planner", dir: "/w", ticketSlug: "app-7", ticketTitle: "Weekly planner", sessionId: "hc:t4", ports: [30401], hosts: [] };
      ws.serve({ type: "welcome", protocolVersion: 1, serverVersion: "test", sessions: [], threads: [], bindings: [], tasks: [step], workspaces: [planner] });
      await sleep(10);
      const panelMsgs = [];
      const portMsg = [];
      listeners.onConnect[0]({
        name: "devhq-sidepanel",
        sender: { url: "chrome-extension://x/sidepanel.html" },
        postMessage: (m) => panelMsgs.push(m),
        onMessage: { addListener: (fn) => portMsg.push(fn) },
        onDisconnect: noop,
      });
      await sleep(10);
      const welcomed = panelMsgs.filter((m) => m.type === "STATE_SNAPSHOT").at(-1).state;
      const fromPanel = (m) => portMsg[0](m);

      fromPanel({ type: "TASK_CHANGE", requestId: "t-1", change: { op: "create", ticketSlug: "app-7", title: "Show week numbers" } });
      fromPanel({ type: "TASK_CHANGE", requestId: "t-2", change: { op: "status", taskId: "tsk-h1", action: "start" } });
      fromPanel({ type: "TASK_CHANGE", requestId: "t-3", change: { op: "reply", taskId: "tsk-h1", body: "Use ISO weeks" } });
      await sleep(10);
      const wire = ws.sent.filter((m) => m.type.startsWith("task."));
      const human = { ...step, id: "tsk-h1", source: "human", title: "Show week numbers", status: "todo" };
      ws.serve({ type: "task.mutation.result", requestId: "t-1", ok: true, task: human });
      ws.serve({ type: "task.mutation.result", requestId: "t-2", ok: false, error: 'No task "tsk-h1".' });
      // One nobody waits for (a repeat, or another client's) reaches no panel.
      ws.serve({ type: "task.mutation.result", requestId: "t-1", ok: true, task: human });
      ws.serve({ type: "threads.updated", threads: [], tasks: [human, step] });
      await sleep(10);
      const results = panelMsgs.filter((m) => m.type === "TASK_CHANGE_RESULT");
      const pushed = panelMsgs.filter((m) => m.type === "STATE_SNAPSHOT").at(-1).state;

      ws.readyState = 3;
      ws.emit("close", { code: 1008, reason: "" });
      await sleep(5);
      const failed = panelMsgs.filter((m) => m.type === "TASK_CHANGE_RESULT" && m.requestId === "t-3");
      const typedIntoTerminal = ws.sent.filter((m) => ["feedback.send", "selection.send", "thread.reply", "thread.deliver", "session.prompt.respond"].includes(m.type));

      console.log(JSON.stringify({ welcomedTasks: welcomed.tasks.map((t) => t.id), activeWorkspace: welcomed.activeWorkspace?.ticketSlug ?? null, wire, results, pushedTasks: pushed.tasks.map((t) => t.id), failed, typedIntoTerminal }));
    `;
    const res = Bun.spawnSync([process.execPath, "-e", harness], { cwd: ROOT });
    if (res.exitCode !== 0) {
      throw new Error(`TASK_CHANGE harness failed:\nSTDOUT: ${res.stdout.toString()}\nSTDERR: ${res.stderr.toString()}`);
    }
    const out = JSON.parse(res.stdout.toString().trim().split("\n").at(-1)!) as Record<string, unknown>;
    // The panel has every task, and the workspace the shown tab is on.
    expect(out.welcomedTasks).toEqual(["tsk-a1"]);
    expect(out.activeWorkspace).toBe("app-7");
    expect(out.wire).toEqual([
      { type: "task.create", requestId: "t-1", ticketSlug: "app-7", title: "Show week numbers" },
      { type: "task.status", requestId: "t-2", taskId: "tsk-h1", action: "start" },
      { type: "task.reply", requestId: "t-3", taskId: "tsk-h1", body: "Use ISO weeks" },
    ]);
    expect(out.results).toEqual([
      { type: "TASK_CHANGE_RESULT", requestId: "t-1", ok: true, task: expect.objectContaining({ id: "tsk-h1", source: "human" }) },
      { type: "TASK_CHANGE_RESULT", requestId: "t-2", ok: false, error: 'No task "tsk-h1".' },
    ]);
    expect(out.pushedTasks).toEqual(["tsk-h1", "tsk-a1"]);
    expect(out.failed).toEqual([expect.objectContaining({ type: "TASK_CHANGE_RESULT", requestId: "t-3", ok: false })]);
    expect(out.typedIntoTerminal).toEqual([]);
  });
});

describe("preview domains in the extension: tabs on another tool's workspace hosts", () => {
  const DOMAINS = ["dev.example.com"];
  const PREVIEW = "https://proj123-ui.box.dev.example.com/plan";
  const ext = (sessionId: string, hostPrefixes: string[]): ChromeWorkspaceEntry => ({
    uid: `ext:${sessionId}`,
    slug: hostPrefixes[0]!,
    project: "",
    branch: hostPrefixes[0]!,
    dir: `/home/user/workspaces/${hostPrefixes[0]}`,
    ticketSlug: null,
    ticketTitle: null,
    sessionId,
    ports: [],
    hosts: [],
    hostPrefixes,
  });
  const workspaces = [ext("hc:t5", ["proj123-some-feature", "proj123"]), ext("hc:box2/t6", ["acme1444-run", "acme1444"])];
  const sessions = [{ key: "hc:t5" }, { key: "hc:box2/t6" }, { key: "hc:t1" }];
  const tabKey = (url: string, over: Partial<Parameters<typeof resolveTabSessionKey>[0]> = {}) =>
    resolveTabSessionKey({ tab: { tabId: 30, url }, tabAllowed: true, bindings: [], workspaces, previewDomains: DOMAINS, preferredSessions: {}, sessions, currentSessionKey: null, ...over });

  test("resolveTabSessionKey auto-binds a preview tab to the live session its host prefix names, a remote machine's included", () => {
    expect(tabKey(PREVIEW)).toBe("hc:t5");
    expect(tabKey("https://acme1444-web.box.dev.example.com/")).toBe("hc:box2/t6");
    // Not without the hub's preview domains, not off them, and not to a session that ended.
    expect(tabKey(PREVIEW, { previewDomains: [] })).toBeNull();
    expect(tabKey(PREVIEW, { previewDomains: undefined })).toBeNull();
    expect(tabKey("https://proj123-ui.example.org/")).toBeNull();
    expect(tabKey(PREVIEW, { sessions: [{ key: "hc:t1" }] })).toBeNull();
  });

  test("a session he picked for the tab, or bound it to, still wins over the host prefix", () => {
    expect(tabKey(PREVIEW, { tabSessions: { 30: "hc:t1" } })).toBe("hc:t1");
    expect(tabKey(PREVIEW, { bindings: [{ tabId: 30, sessionKey: "hc:box2/t6", boundBy: "user" }] })).toBe("hc:box2/t6");
    // An agent's binding doesn't outrank the workspace's own agent.
    expect(tabKey(PREVIEW, { bindings: [{ tabId: 30, sessionKey: "hc:t1", boundBy: "agent" }] })).toBe("hc:t5");
  });

  test("a selection and Group tabs follow the same resolution", () => {
    const agents = sessions.map((s) => ({ ...s, controllable: true, kind: "agent", project: s.key === "hc:t5" ? "acme" : null })) as unknown as ChromeSessionSummary[];
    const tab = { tabId: 30, windowId: 1, url: PREVIEW, title: "Preview", active: true, updatedAt: 1 };
    expect(selectionTarget({ tab, tabSessions: {}, bindings: [], workspaces, previewDomains: DOMAINS, preferredSessions: {}, selectedSessionKey: null, sessions: agents })?.key).toBe("hc:t5");
    const index = openTabIndex({ tabs: [tab], tabSessions: {}, bindings: [], workspaces, previewDomains: DOMAINS, preferredSessions: {}, sessions: agents, sea: null, hubOrigin: "http://127.0.0.1:8558" });
    expect(index.bySession.get("hc:t5")?.map((t) => t.tabId)).toEqual([30]);
    expect(index.byProject.get("acme")?.map((t) => t.tabId)).toEqual([30]);
  });

  test("computeBindingsToResync and draft restore take preview tabs only with the hub's preview domains", () => {
    const allowedTabs = [{ tabId: 30, windowId: 1, url: PREVIEW, title: "Preview", active: true, updatedAt: 1 }];
    const base = { allowedTabs, serverBindings: [], tabSessions: { 30: "hc:t5" }, preferredSessions: {}, sessions };
    expect(computeBindingsToResync({ ...base, previewDomains: DOMAINS })).toEqual([{ tabId: 30, sessionKey: "hc:t5", url: PREVIEW, title: "Preview" }]);
    expect(computeBindingsToResync(base)).toEqual([]);
    const now = Date.now();
    const draft = normalizeAnnotationDraft({ pageKey: PREVIEW, kind: "region", elements: [], regionRect: { x: 0, y: 0, width: 50, height: 40 }, note: "Tighter", includeScreenshot: true, updatedAt: now });
    const drafts = upsertAnnotationDraft({}, 30, draft!);
    expect(shouldRestoreDraftOnComplete(drafts, 30, PREVIEW, { previewDomains: DOMAINS, now })?.note).toBe("Tighter");
    expect(shouldRestoreDraftOnComplete(drafts, 30, PREVIEW, { now })).toBeNull();
  });

  test("annotateHostGrant asks for a LAN host's own origins, or every subdomain of the preview domain a tab is on", () => {
    expect(annotateHostGrant("http://192.168.0.10:8169/claims", DOMAINS)).toEqual(lanHostGrant("192.168.0.10"));
    expect(annotateHostGrant("https://[fd00::1]:8443/", DOMAINS)).toEqual({ label: "fd00::1", preferred: "https://[fd00::1]/*", origins: ["http://[fd00::1]/*", "https://[fd00::1]/*"] });
    expect(annotateHostGrant(PREVIEW, DOMAINS)).toEqual({
      label: "*.dev.example.com",
      preferred: "https://*.dev.example.com/*",
      origins: ["https://*.dev.example.com/*", "http://*.dev.example.com/*"],
    });
    expect(annotateHostGrant("http://a.box.dev.example.com/", ["dev.example.com", "box.dev.example.com"])?.preferred).toBe("http://*.box.dev.example.com/*");
    for (const url of ["https://github.com/", "https://dev.example.com/", "https://evil-dev.example.com/", "chrome://settings", "not a url"]) {
      expect(annotateHostGrant(url, DOMAINS)).toBeNull();
    }
  });

  test("the diagnostics recorder adds a preview domain's patterns only when that domain is configured and granted", () => {
    const manifest = ["http://localhost/*"];
    const granted = ["https://*.dev.example.com/*", "https://*.example.org/*", "<all_urls>", "https://*/*", "http://192.168.0.10/*"];
    expect(buildDiagnosticsScriptMatches(manifest, granted, DOMAINS)).toEqual(["http://localhost/*", "https://*.dev.example.com/*", "http://192.168.0.10/*"]);
    expect(buildDiagnosticsScriptMatches(manifest, granted)).toEqual(["http://localhost/*", "http://192.168.0.10/*"]);
  });

  test("the Side Panel asks for the preview domain's grant inside the Annotate click, and the hub host input stays LAN-only", () => {
    const panel = src("sidepanel.ts");
    const click = between(panel, 'pickerBtn.addEventListener("click"', 'zoomOutBtn.addEventListener');
    expect(click).toContain("annotateHostGrant(state.activeTab.url, state.previewDomains)");
    expect(click).toContain("await ensureHostPermission(grant)");
    expect(between(panel, "async function ensureHostPermission", "\n}\n")).toContain("chrome.permissions.request({ origins: grant.origins })");
    expect(between(panel, "function parseHostInput", "\n}\n")).toContain("if (!isLocalOrLanHost(host)) return null;");
  });

  test("MV3 background: the hub's preview domains make preview tabs workspace tabs after welcome; the hub itself stays strictly loopback/LAN", () => {
    const bgPath = resolve(EXT, "src", "background.ts");
    const manifestPath = resolve(EXT, "manifest.json");
    const harness = `
      const listeners = { onConnect: [], onMessage: [], onAdded: [], onPermRemoved: [] };
      const noop = { addListener: () => {} };
      const PREVIEW = ${JSON.stringify(PREVIEW)};
      const manifest = JSON.parse(require("fs").readFileSync(${JSON.stringify(manifestPath)}, "utf8"));
      const localStore = { devhq_settings: { host: "127.0.0.1", port: 8558, token: "test-token" } };
      const sessionStore = { devhq_tab_sessions: { 31: "hc:box2/t6" } };
      const openTabs = [
        { id: 30, windowId: 1, url: PREVIEW, title: "Preview", active: true, status: "complete" },
        { id: 31, windowId: 1, url: "https://proj123-api.box.dev.example.com/", title: "API", active: false, status: "complete" },
        { id: 32, windowId: 1, url: "https://evil-dev.example.com/", title: "Lookalike", active: false, status: "complete" },
        { id: 33, windowId: 1, url: "http://127.0.0.1:8558/t/x", title: "Hub", active: false, status: "complete" },
      ];
      const grants = new Set(["https://*.dev.example.com/*"]);
      const registered = new Map();
      const wsInstances = [];
      const wsSent = [];
      class FakeWebSocket {
        static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
        constructor(url) { this.url = url; this.readyState = 0; this._l = new Map(); wsInstances.push(this); }
        addEventListener(type, fn) { if (!this._l.has(type)) this._l.set(type, []); this._l.get(type).push(fn); }
        emit(type, ev = {}) { for (const fn of this._l.get(type) ?? []) fn(ev); }
        send(data) { wsSent.push(JSON.parse(data)); }
        close(code = 1000, reason = "") { this.readyState = 3; this.emit("close", { code, reason }); }
      }
      globalThis.WebSocket = FakeWebSocket;
      globalThis.__DEVHQ_EXT_BUILD_ID__ = "testbuild";
      globalThis.__DEVHQ_EXT_VERSION__ = "0.2.0-beta";
      globalThis.chrome = {
        runtime: {
          id: "testext",
          getManifest: () => ({ version: "0.2.0", version_name: "0.2.0-beta", host_permissions: manifest.host_permissions }),
          onConnect: { addListener: (fn) => listeners.onConnect.push(fn) },
          onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
        },
        permissions: {
          contains: async ({ origins }) => origins.every((o) => grants.has(o)),
          request: async () => { throw new Error("the background must never prompt"); },
          onAdded: { addListener: (fn) => listeners.onAdded.push(fn) },
          onRemoved: { addListener: (fn) => listeners.onPermRemoved.push(fn) },
        },
        tabs: {
          query: async (q) => (q && q.lastFocusedWindow ? [openTabs[0]] : openTabs),
          get: async (id) => openTabs.find((t) => t.id === id),
          sendMessage: async () => ({ ok: true }),
          onActivated: noop, onRemoved: noop, onUpdated: noop,
        },
        windows: { WINDOW_ID_NONE: -1, onFocusChanged: noop },
        storage: {
          local: { get: async () => ({ ...localStore }), set: async (items) => { Object.assign(localStore, items); } },
          session: { get: async () => ({ ...sessionStore }), set: async (items) => { Object.assign(sessionStore, items); } },
        },
        sidePanel: { setPanelBehavior: async () => {}, setOptions: async () => {}, open: async () => {} },
        alarms: { create: () => {}, onAlarm: noop },
        commands: { onCommand: noop },
        scripting: {
          executeScript: async () => [{}],
          getRegisteredContentScripts: async ({ ids }) => ids.filter((id) => registered.has(id)).map((id) => registered.get(id)),
          registerContentScripts: async (scripts) => { for (const sc of scripts) registered.set(sc.id, sc); },
          updateContentScripts: async (scripts) => { for (const sc of scripts) registered.set(sc.id, sc); },
        },
      };

      await import(${JSON.stringify(bgPath)});
      const settle = () => new Promise((r) => setTimeout(r, 40));
      const extraMatches = () => (registered.get("devhq-page-diagnostics")?.matches ?? []).filter((m) => !manifest.host_permissions.includes(m));
      const snapshots = [];
      const port = { name: "devhq-sidepanel", sender: { url: "chrome-extension://x/sidepanel.html" }, postMessage: (m) => snapshots.push(m), onMessage: { addListener: (fn) => (port.send = fn) }, onDisconnect: noop };
      await settle();
      listeners.onConnect[0](port);
      port.send({ type: "STATE_GET" });
      await settle();
      const state = () => snapshots.filter((m) => m.type === "STATE_SNAPSHOT").at(-1).state;
      const lastSync = () => wsSent.filter((m) => m.type === "tabs.sync").at(-1)?.tabs.map((t) => t.tabId) ?? null;
      const out = {};
      out.before = { allowed: state().activeTabAllowed, previewDomains: state().previewDomains, tabs: state().tabs.map((t) => t.tabId), diag: extraMatches() };

      const sock = wsInstances.at(-1);
      sock.readyState = 1;
      sock.emit("open");
      const sessions = [
        { key: "hc:t5", target: "t5", controllable: true, status: "idle", harness: "claude", machine: "home", folder: "/home/user/workspaces/PROJ123-some-feature", reachable: true },
        { key: "hc:box2/t6", target: "box2/t6", controllable: true, status: "working", harness: "claude", machine: "box2", folder: "/home/user/workspaces/ACME1444-run", reachable: true },
      ];
      const workspaces = [{ uid: "ext:hc:t5", slug: "proj123-some-feature", project: "", branch: "PROJ123-some-feature", dir: "/home/user/workspaces/PROJ123-some-feature", ticketSlug: null, ticketTitle: null, sessionId: "hc:t5", ports: [], hosts: [], hostPrefixes: ["proj123-some-feature", "proj123"] }];
      sock.emit("message", { data: JSON.stringify({ type: "welcome", protocolVersion: 1, serverVersion: "0", sessions, projects: [], bindings: [], threads: [], tasks: [], workspaces, previewDomains: ["*.Dev.Example.com", "com"] }) });
      await settle();
      out.afterWelcome = {
        allowed: state().activeTabAllowed,
        previewDomains: state().previewDomains,
        activeWorkspace: state().activeWorkspace?.uid ?? null,
        tabs: state().tabs.map((t) => t.tabId),
        synced: lastSync(),
        binds: wsSent.filter((m) => m.type === "session.bind").map((b) => [b.tabId, b.sessionKey]),
        diag: extraMatches(),
      };

      // A Ticket page's "Open workspace in Chrome" is honored only from and to loopback/LAN pages, never a preview tab.
      await new Promise((r) => listeners.onMessage[0]({ type: "OPEN_WORKSPACE_TAB", url: PREVIEW, workspaceSlug: "", ticketSlug: "", sessionId: "" }, { tab: openTabs[0] }, (res) => { out.openWorkspaceTab = res; r(); }));

      // An older hub (no previewDomains) turns them off again.
      const sea = { at: 0, summary: { waiting: 0, sailing: 0, anchored: 0, shippedToday: 0 }, liveNow: [], projects: [], harbor: [], availableProjects: [] };
      sock.emit("message", { data: JSON.stringify({ type: "sea.updated", sea, workspaces }) });
      await settle();
      out.afterReset = { allowed: state().activeTabAllowed, previewDomains: state().previewDomains, synced: lastSync(), diag: extraMatches() };

      // The hub's host can't be a preview host: it falls back to loopback, and the socket goes there.
      port.send({ type: "SETTINGS_SAVE", settings: { host: "proj123-ui.box.dev.example.com", port: 8558, token: "test-token" } });
      await settle();
      out.hub = { host: state().settings.host, wsUrl: wsInstances.at(-1).url };
      console.log(JSON.stringify(out));
    `;
    const res = Bun.spawnSync([process.execPath, "-e", harness], { cwd: ROOT });
    if (res.exitCode !== 0) {
      throw new Error(`Preview-domain background harness failed:\nSTDOUT: ${res.stdout.toString()}\nSTDERR: ${res.stderr.toString()}`);
    }
    const lines = res.stdout.toString().trim().split("\n");
    const out = JSON.parse(lines[lines.length - 1]!) as Record<string, Record<string, unknown>>;
    // Before the hub says, a preview tab is just another site.
    expect(out.before).toEqual({ allowed: false, previewDomains: [], tabs: [33], diag: [] });
    expect(out.afterWelcome).toEqual({
      allowed: true,
      previewDomains: ["dev.example.com"],
      activeWorkspace: "ext:hc:t5",
      tabs: [30, 31, 33],
      synced: [30, 31, 33],
      // His pick for tab 31 survives a hub restart like a local tab's.
      binds: [[31, "hc:box2/t6"]],
      // Granted by Chrome already, so recorded from document_start; the ungranted http pattern is not asked for.
      diag: ["https://*.dev.example.com/*"],
    });
    expect(out.openWorkspaceTab).toEqual({ ok: false });
    expect(out.afterReset).toEqual({ allowed: false, previewDomains: [], synced: [33], diag: [] });
    expect(out.hub!.host).toBe("127.0.0.1");
    expect(String(out.hub!.wsUrl)).toStartWith("ws://127.0.0.1:8558/");
  });
});
