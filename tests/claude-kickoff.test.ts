import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { resetDbPath, setDbPath } from "../src/core/db";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { registerWorkspace } from "../src/core/registry";
import { createTicket } from "../src/core/tickets";
import { stateDir } from "../src/core/layout";
import { claudeKickoff } from "../src/commands/claude";

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "user-config.yaml"));
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

function workspace(ticketId?: number): string {
  const dir = tmpDir();
  registerWorkspace("app", "/repo/app", {
    dir,
    branch: `b-${Math.random().toString(36).slice(2)}`,
    index: 1,
    created_at: "2026-01-01T00:00:00.000Z",
    ticket_id: ticketId,
  });
  return dir;
}

describe("devhq claude's first message", () => {
  test("points Claude at the workspace's ticket, read live", () => {
    const t = createTicket({ project: "app", title: "Wire it up" });
    const prompt = claudeKickoff(workspace(t.id));
    expect(prompt).toContain(`devhq ticket view ${t.slug}`);
    expect(prompt).not.toContain("ticket.md");
  });

  test("is nothing without a linked ticket, even when a v1 ticket.md is still there", () => {
    const dir = workspace();
    mkdirSync(join(dir, ".devhq"), { recursive: true });
    // v1's snapshot, written by its bundled template; nothing reads it now.
    writeFileSync(join(stateDir(dir), "ticket.md"), "---\nslug: devhq-1\n---\nstale snapshot\n");
    expect(claudeKickoff(dir)).toBeUndefined();
  });
});
