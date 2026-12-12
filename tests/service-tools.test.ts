import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "fs";
import { join } from "path";
import { resetConfigCache } from "../src/core/config";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { eventsSince } from "../src/core/ledger/events";
import { createRun } from "../src/core/ledger/runs";
import { processStartTicks, writeServiceProcess } from "../src/core/process";
import { registerWorkspace } from "../src/core/registry";
import { SERVICE_TOOLS, serviceLogsTool, serviceStatusTool, serviceWaitTool, serviceWhyTool } from "../src/core/service-tools";
import { SILENT, startServices, stopServices } from "../src/core/services";
import { createTicket } from "../src/core/tickets";
import { cleanupTmpDirs, freePort, PORT_SERVER, tmpDir } from "./helpers";

beforeEach(() => {
  resetConfigCache();
  setDbPath(join(tmpDir(), "test.db"));
});

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

/** A workspace whose `web` is the port-server with an http check. */
function workspace(): { ws: string; port: number } {
  const ws = realpathSync(tmpDir());
  const port = freePort();
  mkdirSync(join(ws, "web"));
  writeFileSync(
    join(ws, "devhq.yaml"),
    `project:\n  name: tools\n  workspaces_dir: ${ws}/..\nservices:\n  web:\n    path: ./web\n    port: ${port}\n    start: "${process.execPath} ${PORT_SERVER} {{port}}"\n    health:\n      http: /\n      interval: 100ms\n`,
  );
  return { ws, port };
}

describe("the service tools", () => {
  test("each is listed with its schema, and answers as svc … --json does, printing nothing", async () => {
    expect(SERVICE_TOOLS.map((t) => [t.name, t.inputSchema.required ?? []])).toEqual([
      ["service_status", []],
      ["service_wait", ["name"]],
      ["service_why", ["name"]],
      ["service_logs", ["name"]],
    ]);
    const { ws, port } = workspace();
    const printed: unknown[] = [];
    const [log, error, write] = [console.log, console.error, process.stdout.write];
    try {
      await startServices(ws, undefined, { say: SILENT });
      console.log = (...a: unknown[]) => void printed.push(a);
      console.error = (...a: unknown[]) => void printed.push(a);
      process.stdout.write = ((d: unknown) => (printed.push(d), true)) as typeof process.stdout.write;

      resetConfigCache();
      const status = await serviceStatusTool(ws);
      expect(status).toMatchObject({ ok: true, workspace: ws, services: [{ name: "web", state: "healthy", port }] });

      resetConfigCache();
      expect(await serviceWaitTool(ws, { name: "web", timeout: "5s" })).toMatchObject({ ok: true, name: "web", state: "healthy" });
      expect(await serviceWaitTool(ws, { name: "web", timeout: 5 })).toMatchObject({ ok: true });

      resetConfigCache();
      expect(await serviceWhyTool(ws, { name: "web" })).toMatchObject({ ok: true, state: "healthy", answer: `web is healthy: GET / → 200 on :${port}.` });

      resetConfigCache();
      expect(await serviceLogsTool(ws, { name: "web", since: "10m" })).toMatchObject({ ok: true, name: "web", lines: [`port-server listening on ${port}`] });
      expect(await serviceLogsTool(ws, { name: "web", lines: 1 })).toMatchObject({ lines: [`port-server listening on ${port}`], truncated: false });
    } finally {
      console.log = log;
      console.error = error;
      process.stdout.write = write;
      resetConfigCache();
      await stopServices(ws, undefined, { say: SILENT });
    }
    expect(printed).toEqual([]);
  }, 30_000);

  test("a failure devhq can name comes back as {ok: false, error}, never thrown", async () => {
    const { ws } = workspace();
    expect(await serviceWhyTool(ws, { name: "nope" })).toEqual({
      ok: false,
      error: { code: "SERVICE_NOT_FOUND", message: "Unknown service: nope.", hint: "Run 'devhq svc ps' to see the configured services for this workspace." },
    });
    expect(await serviceWaitTool(ws, {})).toEqual({ ok: false, error: { code: "USAGE", message: "service_wait needs name." } });
    expect(await serviceWaitTool(ws, { name: "web", timeout: "soon" })).toMatchObject({ ok: false, error: { code: "USAGE" } });
    expect(await serviceLogsTool(ws, { name: "web", lines: 0 })).toMatchObject({ ok: false, error: { message: "service_logs's lines must be a whole number above 0." } });
    expect(await serviceLogsTool(ws, { name: "web", since: "whenever" })).toMatchObject({ ok: false, error: { code: "USAGE" } });
    expect(await serviceLogsTool(ws, { name: "web" })).toMatchObject({ ok: false, error: { code: "NO_LOGS", hint: "devhq svc start web" } });
    expect(await serviceStatusTool(ws, { verbose: true })).toEqual({ ok: false, error: { code: "USAGE", message: 'service_status takes no argument "verbose".' } });
    // Waiting on a service that isn't running is an answer, not an error.
    expect(await serviceWaitTool(ws, { name: "web" })).toMatchObject({ ok: false, state: "stopped", detail: "isn't running" });
  });

  test("a death service_status finds under a live run is recorded as the agent's sighting", async () => {
    const { ws } = workspace();
    const ticket = createTicket({ project: "tools", title: "t" });
    registerWorkspace("tools", "/repo/tools", { dir: ws, branch: "b", index: 1, created_at: "2026-11-25", ticket_id: ticket.id });
    const uid = (getDb().query("SELECT uid FROM workspaces WHERE dir = ?").get(ws) as { uid: string }).uid;
    createRun({ ticket_id: ticket.id, workspace_uid: uid, project: "tools", folder: ws, harness: "claude", terminal_backend: "hc", trust: "ask", started_by: "you" });
    const gone = Bun.spawn(["sleep", "60"], { stdout: "ignore" });
    // Started under the run, as svc start writes it: its start time is after the run's.
    writeServiceProcess(ws, "web", { pid: gone.pid, sid: gone.pid, port: 1, start: processStartTicks(gone.pid) ?? undefined, started_at: Date.now() });
    gone.kill("SIGKILL");
    await gone.exited;

    expect(await serviceStatusTool(ws)).toMatchObject({ ok: true, services: [{ name: "web", state: "stopped" }] });
    expect(eventsSince(0).filter((e) => e.kind === "service.died").map((e) => [e.actor, e.ticket_id])).toEqual([["agent", ticket.id]]);
  });
});
