import { describe, expect, test } from "bun:test";
import { chatDestination, isChatUrl, noChat, type ChatFacts } from "../src/core/agents/chat";
import { HARNESS } from "../src/core/agents/harness";
import { chat, claudeTerminal, terminal } from "./deck-fixtures";

const base = (over: Partial<ChatFacts>): ChatFacts => ({
  harness: HARNESS.claude,
  chat: null,
  terminal: claudeTerminal({ id: "t12", labels: { where: "Projects / devhq v2" } }),
  attach: ["hc", "attach", "t12"],
  machine: "devbox",
  reach: "reachable",
  ...over,
});

describe("open the chat (design §7, ui-spec W21)", () => {
  test("first, the Remote Control link from the transcript, named by its chat", () => {
    const linked = chat({ sessionId: "s", folder: "/p", chatUrl: "https://claude.ai/code/session_x", title: "devbox-claude-acme-126" });
    expect(chatDestination(base({ chat: linked }))).toEqual({
      kind: "remote",
      url: "https://claude.ai/code/session_x",
      line: "Remote Control · devbox-claude-acme-126",
    });
    expect(chatDestination(base({ chat: { ...linked, title: null } }))).toMatchObject({ kind: "remote", line: "Remote Control" });
  });

  test("a transcript's link is a chat only in a Remote Control session's exact shape: an agent can write its own transcript", () => {
    for (const url of ["https://evil.example/code/session_x", "https://claude.ai/code/session_x/../../x", "javascript:alert(1)", "https://claude.ai.evil.example/code/session_x", "https://claude.ai/code/session_x?next=https://evil.example"]) {
      const odd = chatDestination(base({ chat: chat({ sessionId: "s", folder: "/p", chatUrl: url }) }));
      expect([url, odd.kind, "why" in odd && odd.why]).toEqual([url, "herdr", "its chat link isn't a Remote Control address devhq opens"]);
    }
    expect(isChatUrl("https://claude.ai/code/session_01AbC-d_9")).toBe(true);
  });

  test("otherwise its place in Herdr, from the where label and machine, with the attach line and why there's no link", () => {
    expect(chatDestination(base({ chat: chat({ sessionId: "s", folder: "/p" }) }))).toEqual({
      kind: "herdr",
      machine: "devbox",
      place: ["Projects", "devhq v2"],
      attach: ["hc", "attach", "t12"],
      line: "Herdr · devbox › Projects › devhq v2",
      why: "claude wasn't started with Remote Control",
    });
    // ui-spec 9.5: "agy has no link devhq can open. At a desk · Herdr's command: hc attach devbox/t9".
    const agy = chatDestination(
      base({ harness: HARNESS.agy, machine: "thinkpad", terminal: terminal({ id: "t9", machine: "thinkpad", app: "antigravity", labels: { where: "Projects / pricing sim" } }), attach: ["hc", "attach", "thinkpad/t9"] }),
    );
    expect(agy).toMatchObject({ kind: "herdr", line: "Herdr · thinkpad › Projects › pricing sim", why: "agy has no link devhq can open", attach: ["hc", "attach", "thinkpad/t9"] });
    expect(chatDestination(base({}))).toMatchObject({ kind: "herdr", why: "devhq found no chat link for this session" });
  });

  test("otherwise no chat to open, and why, keeping the attach line where there is one", () => {
    expect(chatDestination(base({ terminal: claudeTerminal({ id: "t12" }) }))).toEqual({
      kind: "none",
      line: "No chat to open",
      why: "devhq found no chat link for this session, and it isn't in a Herdr tab",
      attach: ["hc", "attach", "t12"],
    });
    expect(chatDestination(base({ terminal: null, attach: null }))).toEqual(noChat("devhq found no chat link for this session, and its terminal is gone"));
    expect(chatDestination(base({ harness: HARNESS.pi, terminal: null, attach: null, reach: "out-of-reach", machine: "win-desk" }))).toMatchObject({
      kind: "none",
      why: "pi has no link devhq can open, and win-desk is out of reach",
    });
  });
});
