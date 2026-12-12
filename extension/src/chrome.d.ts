/** Minimal ambient Chrome Extension MV3 types used by extension/src/*.ts. */
declare const __DEVHQ_EXT_BUILD_ID__: string | undefined;
declare const __DEVHQ_EXT_VERSION__: string | undefined;

declare namespace chrome {
  namespace runtime {
    const id: string;
    const lastError: { message?: string } | undefined;
    function reload(): void;
    function getManifest(): { version: string; version_name?: string; host_permissions?: string[] };
    function getURL(path: string): string;
    interface MessageSender {
      tab?: tabs.Tab;
    }
    interface Port {
      name: string;
      sender?: { url?: string };
      postMessage(message: unknown): void;
      onMessage: { addListener(cb: (msg: any) => void): void };
      onDisconnect: { addListener(cb: () => void): void };
    }
    function sendMessage(message: unknown, callback?: (response: any) => void): void;
    function connect(info: { name: string }): Port;
    const onConnect: { addListener(cb: (port: Port) => void): void };
    const onInstalled: { addListener(cb: (details: { reason: string }) => void): void } | undefined;
    const onMessage: {
      addListener(cb: (msg: any, sender: MessageSender, sendResponse: (res: unknown) => void) => boolean | void): void;
    };
  }
  namespace tabs {
    interface Tab {
      id?: number;
      windowId?: number;
      url?: string;
      pendingUrl?: string;
      title?: string;
      active?: boolean;
      status?: string;
      groupId?: number;
    }
    function query(queryInfo: { active?: boolean; lastFocusedWindow?: boolean; windowId?: number }): Promise<Tab[]>;
    function get(tabId: number): Promise<Tab>;
    function create(createProperties: { url: string; active?: boolean }): Promise<Tab>;
    function update(tabId: number, updateProperties: { url?: string; active?: boolean }): Promise<Tab>;
    function sendMessage(tabId: number, message: unknown): Promise<unknown>;
    function group(options: { tabIds: number[]; groupId?: number; createProperties?: { windowId?: number } }): Promise<number>;
    function captureVisibleTab(windowId: number, options: { format: "png" | "jpeg" }): Promise<string>;
    const onActivated: { addListener(cb: (info: { tabId: number; windowId?: number }) => void): void };
    const onRemoved: { addListener(cb: (tabId: number) => void): void };
    const onUpdated: {
      addListener(cb: (tabId: number, changeInfo: { url?: string; status?: string; title?: string }, tab?: Tab) => void): void;
    };
  }
  namespace windows {
    const WINDOW_ID_NONE: number;
    function update(windowId: number, updateInfo: { focused?: boolean }): Promise<unknown>;
    const onFocusChanged: { addListener(cb: (windowId: number) => void): void };
  }
  namespace tabGroups {
    type Color = "blue" | "cyan" | "green" | "orange" | "pink" | "purple" | "red" | "yellow" | "grey";
    interface TabGroup {
      id: number;
      windowId: number;
      title?: string;
      color: Color;
      collapsed: boolean;
    }
    function query(queryInfo: { windowId?: number; title?: string }): Promise<TabGroup[]>;
    function update(groupId: number, updateProperties: { title?: string; color?: Color; collapsed?: boolean }): Promise<TabGroup | undefined>;
  }
  namespace scripting {
    type ExecutionWorld = "ISOLATED" | "MAIN";
    interface RegisteredContentScript {
      id: string;
      js?: string[];
      matches?: string[];
      runAt?: "document_start" | "document_end" | "document_idle";
      world?: ExecutionWorld;
      allFrames?: boolean;
      persistAcrossSessions?: boolean;
    }
    interface InjectionResult {
      documentId?: string;
      frameId?: number;
      result?: unknown;
    }
    function executeScript(injection: {
      target: { tabId: number; documentIds?: string[] };
      files?: string[];
      func?: (...args: any[]) => unknown;
      args?: unknown[];
      world?: ExecutionWorld;
      injectImmediately?: boolean;
    }): Promise<InjectionResult[]>;
    function getRegisteredContentScripts(filter?: { ids?: string[] }): Promise<RegisteredContentScript[]>;
    function registerContentScripts(scripts: RegisteredContentScript[]): Promise<void>;
    function updateContentScripts(scripts: RegisteredContentScript[]): Promise<void>;
  }
  namespace storage {
    interface Area {
      get(keys: string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
    }
    const local: Area;
    const session: Area | undefined;
  }
  namespace sidePanel {
    interface PanelOptions {
      tabId?: number;
      path?: string;
      enabled?: boolean;
    }
    function setPanelBehavior(options: { openPanelOnActionClick: boolean }): Promise<void>;
    const setOptions: ((options: PanelOptions) => Promise<void>) | undefined;
    /** Echoes `tabId` only when that tab has options of its own. */
    const getOptions: ((options: { tabId?: number }) => Promise<PanelOptions>) | undefined;
    const open: ((options: { tabId?: number; windowId?: number }) => Promise<void>) | undefined;
  }
  namespace contextMenus {
    type ContextType = "all" | "page" | "frame" | "selection" | "link" | "editable" | "image" | "video" | "audio";
    interface OnClickData {
      menuItemId: string | number;
      pageUrl?: string;
      frameUrl?: string;
      selectionText?: string;
      linkUrl?: string;
      srcUrl?: string;
    }
    function create(
      props: { id: string; title: string; contexts: ContextType[]; documentUrlPatterns?: string[] },
      callback?: () => void,
    ): string | number;
    function removeAll(): Promise<void>;
    const onClicked: { addListener(cb: (info: OnClickData, tab?: tabs.Tab) => void): void };
  }
  namespace action {
    const onClicked: { addListener(cb: (tab: tabs.Tab) => void): void } | undefined;
    /** `text: null` with a `tabId` drops the tab's own text, so the tab shows the global badge again. */
    function setBadgeText(details: { tabId?: number; text: string | null }): Promise<void>;
    function setBadgeBackgroundColor(details: { color: string }): Promise<void>;
    function setBadgeTextColor(details: { color: string }): Promise<void>;
    function setTitle(details: { title: string }): Promise<void>;
  }
  namespace notifications {
    interface NotificationOptions {
      type: "basic";
      iconUrl: string;
      title: string;
      message: string;
    }
    function create(notificationId: string, options: NotificationOptions): Promise<string>;
    function clear(notificationId: string): Promise<boolean>;
    const onClicked: { addListener(cb: (notificationId: string) => void): void };
  }
  namespace commands {
    const onCommand: { addListener(cb: (command: string, tab?: tabs.Tab) => void): void };
  }
  namespace alarms {
    function create(name: string, info: { periodInMinutes: number }): void;
    const onAlarm: { addListener(cb: (alarm: { name: string }) => void): void };
  }
  namespace permissions {
    function contains(permissions: { origins: string[] }): Promise<boolean>;
    function request(permissions: { origins: string[] }): Promise<boolean>;
    const onAdded: { addListener(cb: (permissions: { origins?: string[]; permissions?: string[] }) => void): void } | undefined;
    const onRemoved: { addListener(cb: (permissions: { origins?: string[]; permissions?: string[] }) => void): void } | undefined;
  }
}

/** `chrome.debugger`: a reserved word, so declared under another name and exported as it (as @types/chrome does), in a block of its own because an export statement hides a namespace block's other members. */
declare namespace chrome {
  export namespace _debugger {
    interface Debuggee {
      tabId?: number;
    }
    function attach(target: Debuggee, requiredVersion: string): Promise<void>;
    function detach(target: Debuggee): Promise<void>;
    function sendCommand(target: Debuggee, method: string, commandParams?: Record<string, unknown>): Promise<any>;
    const onEvent: { addListener(cb: (source: Debuggee, method: string, params?: unknown) => void): void };
    const onDetach: { addListener(cb: (source: Debuggee, reason: string) => void): void };
  }
  export { _debugger as debugger };
}
