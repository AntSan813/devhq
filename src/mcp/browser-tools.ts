/**
 * Localhost Chrome bridge tools exposed over `devhq mcp <workspace folder>`:
 *   - browser_tabs()                        list localhost tabs & bound tab
 *   - browser_connect(tab_id)               bind this agent session to a tab
 *   - browser_snapshot(tab_id?, include_dom?) capture DOM summary (with element refs) + PNG file path
 *   - browser_click / browser_type / browser_scroll / browser_hover / browser_press
 *                                           drive the tab by element ref, selector, or viewport point
 *   - browser_console(tab_id?, level?, limit?, clear?)       the page's recent console errors and warnings
 *   - browser_network(tab_id?, failed_only?, limit?, clear?) the page's recent failed (or all) requests
 *   - browser_threads(status?, url?, ticketSlug?) list persistent Chrome Canvas annotation threads
 *   - browser_thread_create(body, ticketSlug?, pageUrl?, reply?, status?) create a non-pinned note thread synced live to Canvas & /t/:slug
 *   - browser_reply(threadId, message, ticketSlug?, status?, author?, userReply?) attach an agent or terminal-user reply to an annotation thread
 *
 * Every call goes strictly to `127.0.0.1:<port>/chrome/rpc` via `core/chrome-client.ts`.
 */
import { parseBrowserAction, type BrowserActionMethod } from "../core/chrome-actions";
import { callChromeRpc, resolveChromeCaller } from "../core/chrome-client";
import { DEFAULT_DIAGNOSTICS_LIMIT, MAX_DIAGNOSTICS_LIMIT, parseDiagnosticsQuery, type DiagnosticsMethod } from "../core/chrome-diagnostics";
import { normalizeThreadStatus, type AnnotationThreadAuthor, type AnnotationThreadStatus } from "../core/chrome-protocol";
import { answer, type ToolResult } from "../core/service-tools";
import { DevhqError } from "../ui";
import type { Tool, ToolAnswer } from "./protocol";

const toAnswer = (result: ToolResult): ToolAnswer => ({
  result,
  isError: result.ok === false && "error" in result,
});

function checkAllowedKeys(tool: string, args: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      throw new DevhqError(`${tool} takes no argument "${key}".`, "USAGE");
    }
  }
}

const TAB_ID_PROP = {
  tab_id: {
    type: "integer",
    description: "Chrome tab ID. Defaults to the tab bound to this session; pass it for a non-local site the user allowed.",
  },
};
const TARGET_PROPS = {
  ref: { type: "string", description: 'Element ref from your latest browser_snapshot, like "e12" (preferred).' },
  selector: { type: "string", description: "CSS selector; its first match is the target." },
  x: { type: "number", description: "Viewport x in CSS pixels (give y too)." },
  y: { type: "number", description: "Viewport y in CSS pixels (give x too)." },
};
const ACCESS_NOTE =
  "Works on localhost and private-LAN tabs, and on other sites only after the user turns on \"Allow agent on this site\" for that tab in the Side Panel. " +
  "The person sees your pointer and a glow around the page; Stop (or Esc) revokes your control and fails the call with USER_STOPPED.";

const ACTION_TOOLS: { name: BrowserActionMethod; description: string; properties: Record<string, unknown>; required?: string[] }[] = [
  {
    name: "browser_click",
    description: `Click an element: by ref from browser_snapshot, CSS selector, or viewport x/y. ${ACCESS_NOTE}`,
    properties: {
      ...TARGET_PROPS,
      button: { type: "string", enum: ["left", "middle", "right"], description: 'Mouse button (default "left").' },
      double_click: { type: "boolean", description: "Double-click instead (default false)." },
    },
  },
  {
    name: "browser_type",
    description:
      "Type text into a field (the target, or the focused field) with real key and input events, so React/Vue controlled inputs update. " +
      "clear empties it first; submit presses Enter afterwards (submitting its form). Returns the field's value, except a password field's, which is never read back. " +
      `Refuses payment card fields. ${ACCESS_NOTE}`,
    properties: {
      ...TARGET_PROPS,
      text: { type: "string", description: "Text to type." },
      clear: { type: "boolean", description: "Empty the field before typing (default false)." },
      submit: { type: "boolean", description: "Press Enter after typing (default false)." },
    },
    required: ["text"],
  },
  {
    name: "browser_scroll",
    description:
      "Scroll by direction (with an optional amount in px; default ~80% of the visible height or width), the page or the scrollable container holding a target; " +
      `or, with a target and no direction, bring it smoothly into view. ${ACCESS_NOTE}`,
    properties: {
      ...TARGET_PROPS,
      direction: { type: "string", enum: ["up", "down", "left", "right"], description: "Which way to scroll." },
      amount: { type: "number", description: "How far, in CSS pixels." },
    },
  },
  {
    name: "browser_hover",
    description:
      "Move the pointer onto an element, firing pointer and mouse over/enter/move events for script-driven menus and tooltips (CSS :hover can't be triggered from a script). " +
      ACCESS_NOTE,
    properties: { ...TARGET_PROPS },
  },
  {
    name: "browser_press",
    description:
      'Press a key ("Enter", "Escape", "Tab", "ArrowDown", "Backspace", "PageDown", a character, ...) with optional modifiers, on the focused element or a target. ' +
      `As on a keyboard, Tab moves focus, Enter submits a field's form or activates a button or link, and Space activates. ${ACCESS_NOTE}`,
    properties: {
      ...TARGET_PROPS,
      key: { type: "string", description: "Key to press." },
      modifiers: {
        type: "array",
        items: { type: "string", enum: ["Alt", "Control", "Meta", "Shift"] },
        description: "Modifier keys held during the press.",
      },
    },
    required: ["key"],
  },
];

const READ_NOTE =
  "Captured through Chrome's debugger from the moment devhq first reads or drives the tab (nothing to set up), with what devhq's in-page recorder caught before then " +
  "(on localhost from the page's first script); the answer's note says when that missed something. Fails with USER_STOPPED once the person has stopped agent control on the tab.";
const LIMIT_PROP = {
  limit: {
    type: "integer",
    description: `How many of the newest entries to return (default ${DEFAULT_DIAGNOSTICS_LIMIT}, at most ${MAX_DIAGNOSTICS_LIMIT}).`,
  },
};
const CLEAR_PROP = {
  clear: { type: "boolean", description: "Empty this buffer after reading, so your next call shows only what happens from now on (default false)." },
};

const DIAGNOSTICS_TOOLS: { name: DiagnosticsMethod; description: string; properties: Record<string, unknown> }[] = [
  {
    name: "browser_console",
    description:
      "Read the page's recent console errors and warnings, uncaught exceptions, and unhandled promise rejections, oldest first, " +
      "each with its time, a repeat count, and the first stack frames. Use it when a page looks broken or after an action, before guessing. " +
      READ_NOTE,
    properties: {
      level: { type: "string", enum: ["all", "error", "warn"], description: '"error" (errors, exceptions, rejections), "warn", or "all" (default).' },
      ...LIMIT_PROP,
      ...CLEAR_PROP,
    },
  },
  {
    name: "browser_network",
    description:
      "Read the page's recent failed requests: fetch and XHR answered 4xx/5xx, network errors and timeouts, and scripts, stylesheets, or images that failed to load, " +
      "each with method, URL, status, duration, and the start of a failed text response. Secrets in URLs are redacted; headers, cookies, and request bodies are never captured. " +
      READ_NOTE,
    properties: {
      failed_only: { type: "boolean", description: "Only failed requests (default true); false adds the most recent successful ones." },
      ...LIMIT_PROP,
      ...CLEAR_PROP,
    },
  },
];

export function browserTools(wsDir: string, _launchId: string | null, env: NodeJS.ProcessEnv = process.env): Tool[] {
  const actionTools: Tool[] = ACTION_TOOLS.map(({ name, description, properties, required }) => ({
    name,
    description,
    inputSchema: {
      type: "object",
      properties: { ...TAB_ID_PROP, ...properties },
      ...(required ? { required } : {}),
      additionalProperties: false,
    },
    call: async (args) =>
      toAnswer(
        await answer(async () => {
          const parsed = parseBrowserAction(name, args);
          if (!parsed.ok) throw new DevhqError(parsed.error, "USAGE");
          return callChromeRpc(name, resolveChromeCaller(wsDir, env), args, env);
        }),
      ),
  }));
  const diagnosticsTools: Tool[] = DIAGNOSTICS_TOOLS.map(({ name, description, properties }) => ({
    name,
    description,
    inputSchema: { type: "object", properties: { ...TAB_ID_PROP, ...properties }, additionalProperties: false },
    call: async (args) =>
      toAnswer(
        await answer(async () => {
          const parsed = parseDiagnosticsQuery(name, args);
          if (!parsed.ok) throw new DevhqError(parsed.error, "USAGE");
          return callChromeRpc(name, resolveChromeCaller(wsDir, env), args, env);
        }),
      ),
  }));
  return [
    {
      name: "browser_tabs",
      description:
        "List open localhost tabs reported by the connected devhq Chrome extension, active tab-to-session bindings, " +
        "and `boundTabId` if a tab is already connected to this agent session.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      call: async (args) =>
        toAnswer(
          await answer(async () => {
            checkAllowedKeys("browser_tabs", args, []);
            return callChromeRpc("browser_tabs", resolveChromeCaller(wsDir, env), {}, env);
          }),
        ),
    },
    {
      name: "browser_connect",
      description:
        "Bind this agent session to an open localhost Chrome tab (by tab_id from browser_tabs). " +
        "The extension Side Panel updates live to show the connection.",
      inputSchema: {
        type: "object",
        properties: {
          tab_id: { type: "integer", description: "Chrome tab ID from browser_tabs." },
        },
        required: ["tab_id"],
        additionalProperties: false,
      },
      call: async (args) =>
        toAnswer(
          await answer(async () => {
            checkAllowedKeys("browser_connect", args, ["tab_id"]);
            if (typeof args.tab_id !== "number" || !Number.isInteger(args.tab_id) || args.tab_id < 0) {
              throw new DevhqError("browser_connect needs a non-negative integer tab_id.", "USAGE");
            }
            return callChromeRpc("browser_connect", resolveChromeCaller(wsDir, env), { tab_id: args.tab_id }, env);
          }),
        ),
    },
    {
      name: "browser_snapshot",
      description:
        "Capture the live URL, viewport, headings, interactive elements, text summary, and a PNG screenshot file path " +
        "from the localhost Chrome tab bound to this session (or a specific tab_id). Open `screenshotPath` from disk to inspect visually.",
      inputSchema: {
        type: "object",
        properties: {
          tab_id: { type: "integer", description: "Optional Chrome tab ID. Defaults to the tab bound to this session." },
          include_dom: { type: "boolean", description: "Include headings, interactive controls, and text preview (default true)." },
        },
        additionalProperties: false,
      },
      call: async (args) =>
        toAnswer(
          await answer(async () => {
            checkAllowedKeys("browser_snapshot", args, ["tab_id", "include_dom"]);
            if (args.tab_id !== undefined && (typeof args.tab_id !== "number" || !Number.isInteger(args.tab_id) || args.tab_id < 0)) {
              throw new DevhqError("browser_snapshot's tab_id must be a non-negative integer.", "USAGE");
            }
            if (args.include_dom !== undefined && typeof args.include_dom !== "boolean") {
              throw new DevhqError("browser_snapshot's include_dom must be a boolean.", "USAGE");
            }
            return callChromeRpc("browser_snapshot", resolveChromeCaller(wsDir, env), args, env);
          }),
        ),
    },
    ...actionTools,
    ...diagnosticsTools,
    {
      name: "browser_threads",
      description:
        "List persistent Chrome Canvas annotation threads anchored to pages (open, acknowledged, done, or resolved feedback pins). " +
        "Defaults to active (open + acknowledged + done) threads.",
      inputSchema: {
        type: "object",
        properties: {
          status: {
            type: "string",
            enum: ["open", "acknowledged", "done", "resolved", "active", "all"],
            description: 'Filter by thread status (default: "active", i.e. open + acknowledged + done).',
          },
          url: {
            type: "string",
            description: "Optional page URL to filter threads matching its origin + pathname.",
          },
          ticketSlug: {
            type: "string",
            description: "Optional devhq ticket slug (e.g. devhq-42) to filter linked threads.",
          },
        },
        additionalProperties: false,
      },
      call: async (args) =>
        toAnswer(
          await answer(async () => {
            checkAllowedKeys("browser_threads", args, ["status", "url", "ticketSlug"]);
            if (args.url !== undefined && typeof args.url !== "string") {
              throw new DevhqError("browser_threads's url must be a string.", "USAGE");
            }
            if (args.ticketSlug !== undefined && typeof args.ticketSlug !== "string") {
              throw new DevhqError("browser_threads's ticketSlug must be a string.", "USAGE");
            }
            if (args.status !== undefined) {
              const s = typeof args.status === "string" ? args.status.trim().toLowerCase() : "";
              const valid = s === "active" || s === "all" || normalizeThreadStatus(s) !== null;
              if (!valid) {
                throw new DevhqError(
                  'browser_threads\'s status must be one of "open", "acknowledged", "done", "resolved", "active", or "all".',
                  "USAGE",
                );
              }
            }
            return callChromeRpc("browser_threads", resolveChromeCaller(wsDir, env), args, env);
          }),
        ),
    },
    {
      name: "browser_thread_create",
      description:
        "Create a non-pinned note thread (for issues, requests, or decisions reported directly in chat/terminal) and sync it live to Chrome Canvas and /t/:slug. " +
        "When pageUrl is omitted, infers the app origin from this session's bound Chrome tab (or creates a global note if unbound). Optionally appends an immediate agent ack via `reply`.",
      inputSchema: {
        type: "object",
        properties: {
          body: { type: "string", description: "Opening message describing the issue, request, or note." },
          ticketSlug: {
            type: "string",
            description: "Optional devhq ticket slug (e.g. devhq-42) to link this note thread to.",
          },
          pageUrl: {
            type: "string",
            description: 'Optional local/LAN page or app origin URL (e.g. "http://localhost:8558/"). Omit to auto-infer from the bound tab, or pass "" for a global note.',
          },
          reply: {
            type: "string",
            description: "Optional immediate agent acknowledgement reply inserted atomically in the same call.",
          },
          status: {
            type: "string",
            enum: ["open", "acknowledged", "done"],
            description: 'Optional initial thread status (defaults to "acknowledged" when reply is provided, else "open").',
          },
        },
        required: ["body"],
        additionalProperties: false,
      },
      call: async (args) =>
        toAnswer(
          await answer(async () => {
            checkAllowedKeys("browser_thread_create", args, ["body", "ticketSlug", "pageUrl", "reply", "status"]);
            if (typeof args.body !== "string" || !args.body.trim()) {
              throw new DevhqError("browser_thread_create needs a non-empty body.", "USAGE");
            }
            if (args.ticketSlug !== undefined && (typeof args.ticketSlug !== "string" || !args.ticketSlug.trim())) {
              throw new DevhqError("browser_thread_create's ticketSlug must be a non-empty string.", "USAGE");
            }
            if (args.pageUrl !== undefined && typeof args.pageUrl !== "string") {
              throw new DevhqError("browser_thread_create's pageUrl must be a string.", "USAGE");
            }
            if (args.reply !== undefined && (typeof args.reply !== "string" || !args.reply.trim())) {
              throw new DevhqError("browser_thread_create's reply must be a non-empty string.", "USAGE");
            }
            let status: Exclude<AnnotationThreadStatus, "resolved"> | undefined;
            if (args.status !== undefined) {
              if (typeof args.status !== "string") {
                throw new DevhqError('browser_thread_create\'s status must be "open", "acknowledged", or "done".', "USAGE");
              }
              const normalized = normalizeThreadStatus(args.status);
              if (normalized !== "open" && normalized !== "acknowledged" && normalized !== "done") {
                throw new DevhqError('browser_thread_create\'s status must be "open", "acknowledged", or "done".', "USAGE");
              }
              status = normalized;
            }
            return callChromeRpc(
              "browser_thread_create",
              resolveChromeCaller(wsDir, env),
              {
                body: args.body,
                ...(typeof args.ticketSlug === "string" ? { ticket_slug: args.ticketSlug.trim() } : {}),
                ...(typeof args.pageUrl === "string" ? { page_url: args.pageUrl } : {}),
                ...(typeof args.reply === "string" ? { reply: args.reply.trim() } : {}),
                ...(status !== undefined ? { status } : {}),
              },
              env,
            );
          }),
        ),
    },
    {
      name: "browser_reply",
      description:
        "Attach an agent or terminal-user reply to a Chrome Canvas thread by threadId (e.g. tsk-a1b2c3), optionally linking it to a ticketSlug or atomically recording the user's terminal reply via `userReply` before the agent response. " +
        'Transitions agent replies to "acknowledged" (default, in progress) or "done" (ready for verification), and standalone user replies (`author: "user"`) to "open".',
      inputSchema: {
        type: "object",
        properties: {
          threadId: { type: "string", description: "Annotation thread ID (e.g. tsk-a1b2c3)." },
          message: { type: "string", description: "Reply text to display on the browser annotation card." },
          ticketSlug: {
            type: "string",
            description: "Optional devhq ticket slug (e.g. devhq-42) to link this thread to while replying.",
          },
          status: {
            type: "string",
            enum: ["open", "acknowledged", "done"],
            description: 'Target status after replying: "acknowledged" (default for agent), "done" (ready for verification), or "open" (default for author: "user").',
          },
          author: {
            type: "string",
            enum: ["agent", "user"],
            description: 'Message author: "agent" (default) or "user" (to record a standalone user reply spoken in the terminal).',
          },
          userReply: {
            type: "string",
            description: 'Optional user terminal reply inserted atomically right before the agent reply (only when author is "agent").',
          },
        },
        required: ["threadId", "message"],
        additionalProperties: false,
      },
      call: async (args) =>
        toAnswer(
          await answer(async () => {
            checkAllowedKeys("browser_reply", args, ["threadId", "message", "ticketSlug", "status", "author", "userReply"]);
            if (typeof args.threadId !== "string" || !args.threadId.trim()) {
              throw new DevhqError("browser_reply needs a non-empty threadId.", "USAGE");
            }
            if (typeof args.message !== "string" || !args.message.trim()) {
              throw new DevhqError("browser_reply needs a non-empty message.", "USAGE");
            }
            if (args.ticketSlug !== undefined && (typeof args.ticketSlug !== "string" || !args.ticketSlug.trim())) {
              throw new DevhqError("browser_reply's ticketSlug must be a non-empty string.", "USAGE");
            }
            let author: AnnotationThreadAuthor = "agent";
            if (args.author !== undefined) {
              if (typeof args.author !== "string") {
                throw new DevhqError('browser_reply\'s author must be "agent" or "user".', "USAGE");
              }
              const a = args.author.trim().toLowerCase();
              if (a !== "agent" && a !== "user") {
                throw new DevhqError('browser_reply\'s author must be "agent" or "user".', "USAGE");
              }
              author = a;
            }
            let userReply: string | undefined;
            if (args.userReply !== undefined) {
              if (typeof args.userReply !== "string" || !args.userReply.trim()) {
                throw new DevhqError("browser_reply's userReply must be a non-empty string.", "USAGE");
              }
              if (author === "user") {
                throw new DevhqError('Cannot combine author "user" with userReply.', "USAGE");
              }
              userReply = args.userReply.trim();
            }
            let replyStatus: Exclude<AnnotationThreadStatus, "resolved"> | undefined;
            if (args.status !== undefined) {
              if (typeof args.status !== "string") {
                throw new DevhqError(
                  author === "user"
                    ? 'browser_reply\'s status must be "open", "acknowledged", or "done".'
                    : 'browser_reply\'s status must be "acknowledged" or "done".',
                  "USAGE",
                );
              }
              const normalized = normalizeThreadStatus(args.status);
              if (normalized === null || normalized === "resolved" || (author === "agent" && normalized === "open")) {
                throw new DevhqError(
                  author === "user"
                    ? 'browser_reply\'s status must be "open", "acknowledged", or "done".'
                    : 'browser_reply\'s status must be "acknowledged" or "done".',
                  "USAGE",
                );
              }
              replyStatus = normalized;
            }
            return callChromeRpc(
              "browser_reply",
              resolveChromeCaller(wsDir, env),
              {
                thread_id: args.threadId.trim(),
                message: args.message,
                ...(author !== "agent" ? { author } : {}),
                ...(userReply !== undefined ? { user_reply: userReply } : {}),
                ...(typeof args.ticketSlug === "string" ? { ticket_slug: args.ticketSlug.trim() } : {}),
                ...(replyStatus !== undefined ? { status: replyStatus } : {}),
              },
              env,
            );
          }),
        ),
    },
  ];
}
