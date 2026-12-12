/**
 * A project's memory, read only (decisions #8, #19; ui-spec 2.8; S4 ruling
 * 7): which `~/.agents/memory/<name>/` projects.json maps it to, its notes
 * fenced (no link followed, no hidden file, each cut at 256 KB), MEMORY.md
 * first, rendered as escaped text at /memory/:project, the unmapped and
 * unreadable states, and devhq writing nothing there. A scratch login home
 * for each test; never the real ~/.agents.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import type { Terminal } from "../src/core/agents/terminal";
import { resetDbPath, setDbPath } from "../src/core/db";
import { findDevice } from "../src/core/devices";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { inPageOrder, latestNote, linkMemoryCommand, memoryKeyOf, NOTE_LIMIT, noteLine, readProjectMemory, type MemoryNote } from "../src/core/memory-view";
import { registerProject } from "../src/core/registry";
import { createTicket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { handleRequest } from "../src/server/app";
import type { GuardContext, ServedHosts } from "../src/server/guard";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { cleanupTmpDirs, tmpDir } from "./helpers";

const SERVED: ServedHosts = { names: new Set(["localhost", "127.0.0.1"]), domain: "dev.localhost", machine: "devbox" };
const guard: GuardContext = { served: SERVED, requirePairing: false, findDevice };
const HOST = "127.0.0.1:18807";

let web: WebContext;
let home: string;
const realHome = process.env.HOME;

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "config.yaml"));
  setLogPath(join(dir, "logs"));
  home = tmpDir();
  process.env.HOME = home;
  // No terminals anywhere: the memory pages ask Herdr nothing that matters.
  const none = { id: "hc", can: { status: true, machines: false, events: false }, list: async () => [], get: async () => null } as unknown as Terminal;
  web = webContext({ backends: { hc: none, tmux: none }, openTranscripts: () => null, tidy: { doctor: () => [] }, readFuel: async () => [], supervising: true, regions: regionsNow });
});

afterEach(() => {
  web.stop();
  process.env.HOME = realHome;
  resetDbPath();
  resetUserConfigPath();
  resetLogPath();
  cleanupTmpDirs();
});

const call = async (path: string) => (await handleRequest(new Request(`http://${HOST}${path}`, { headers: { host: HOST } }), "::ffff:127.0.0.1", guard, () => web))!;

/** A scratch ~/.agents/memory: projects.json as given, and the notes of `key`. */
function agents(mapping: Record<string, string[]>, key: string | null, notes: Record<string, string> = {}): string {
  const memory = join(home, ".agents", "memory");
  mkdirSync(memory, { recursive: true });
  writeFileSync(join(memory, "projects.json"), `${JSON.stringify(mapping, null, 2)}\n`);
  if (key === null) return memory;
  const dir = join(memory, key);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(notes)) writeFileSync(join(dir, name), text);
  return dir;
}

const note = (name: string, at: number, text = ""): MemoryNote => ({ name, path: `~/${name}`, text, bytes: text.length, cut: false, at });

describe("the memory's notes (pure)", () => {
  test("the name it maps to: the one its repo falls under, nearest ancestor first; none when nothing maps it", () => {
    const p = { name: "meal-plan", repo: "/h/projects/meal-plan", workspacesDir: "/h/workspaces/meal-plan" };
    expect(memoryKeyOf(p, [], { hearth: ["~/projects/meal-plan", "~/workspaces/meal-plan"] }, "/h")).toEqual({ key: "hearth", missing: [] });
    expect(memoryKeyOf(p, [], { hearth: ["~/projects"] }, "/h")).toEqual({ key: "hearth", missing: ["~/workspaces/meal-plan"] });
    expect(memoryKeyOf(p, [], { other: ["~/elsewhere"] }, "/h")).toEqual({ key: null, missing: [] });
    // A name that would lead out of ~/.agents/memory is no name.
    expect(memoryKeyOf(p, [], { "../x": ["~/projects/meal-plan"] }, "/h").key).toBeNull();
  });

  test("MEMORY.md first, then by name; the latest is the newest note but the index", () => {
    const notes = [note("b.md", 3), note("MEMORY.md", 9), note("a.md", 1)];
    expect(inPageOrder(notes).map((n) => n.name)).toEqual(["MEMORY.md", "a.md", "b.md"]);
    expect(latestNote(notes)?.name).toBe("b.md");
    expect(latestNote([note("MEMORY.md", 1)])).toBeNull();
  });

  test("a note's line: its frontmatter's description, else its first line, a heading's marks off", () => {
    expect(noteLine("---\nname: vite\ndescription: Vite needs --host behind Caddy\nmetadata:\n  type: project\n---\n\nBody")).toBe("Vite needs --host behind Caddy");
    expect(noteLine('---\ndescription: "quoted"\n---\n')).toBe("quoted");
    expect(noteLine("\n# Heading here\nmore")).toBe("Heading here");
    expect(noteLine("")).toBeNull();
  });

  test("doctor's command for an unmapped project, quoted for a shell", () => {
    expect(linkMemoryCommand("meal-plan")).toBe("devhq project link-memory meal-plan");
    expect(linkMemoryCommand("it's")).toBe("devhq project link-memory 'it'\\''s'");
  });
});

describe("reading it (the edge)", () => {
  test("the mapped folder's notes, fenced: no link followed, no hidden file, no folder; each cut at 256 KB", () => {
    registerProject("meal-plan", join(home, "projects", "meal-plan"));
    const dir = agents({ hearth: ["~/projects/meal-plan"] }, "hearth", { "MEMORY.md": "- [Vite](vite.md)\n", "vite.md": "---\ndescription: Vite needs --host\n---\n", ".hidden.md": "no" });
    const secret = join(tmpDir(), "id_rsa");
    writeFileSync(secret, "PRIVATE KEY");
    symlinkSync(secret, join(dir, "linked.md"));
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "big.md"), "x".repeat(NOTE_LIMIT + 10));
    const m = readProjectMemory("meal-plan", home)!;
    expect(m.kind).toBe("mapped");
    if (m.kind !== "mapped") return;
    expect(m.key).toBe("hearth");
    expect(m.dir).toBe("~/.agents/memory/hearth");
    expect(m.notes.map((n) => n.name)).toEqual(["MEMORY.md", "big.md", "vite.md"]);
    expect(JSON.stringify(m.notes)).not.toContain("PRIVATE KEY");
    const big = m.notes.find((n) => n.name === "big.md")!;
    expect([big.cut, big.text.length, big.bytes]).toEqual([true, NOTE_LIMIT, NOTE_LIMIT + 10]);
  });

  test("a memory folder that is a link is read as none", () => {
    registerProject("meal-plan", join(home, "projects", "meal-plan"));
    const memory = agents({ hearth: ["~/projects/meal-plan"] }, null);
    const elsewhere = tmpDir();
    writeFileSync(join(elsewhere, "note.md"), "elsewhere");
    symlinkSync(elsewhere, join(memory, "hearth"));
    const m = readProjectMemory("meal-plan", home)!;
    expect(m).toMatchObject({ kind: "mapped", notes: [], folderMissing: true });
  });

  test("review G3: ~/.agents or its memory folder a link, or projects.json one, is never followed out of ~/.agents", () => {
    registerProject("meal-plan", join(home, "projects", "meal-plan"));
    // ~/.agents/memory is a link to a folder elsewhere that holds a hearth/ of notes.
    const outside = tmpDir();
    mkdirSync(join(outside, "hearth"), { recursive: true });
    writeFileSync(join(outside, "hearth", "secret.md"), "PRIVATE");
    writeFileSync(join(outside, "projects.json"), JSON.stringify({ hearth: ["~/projects/meal-plan"] }));
    mkdirSync(join(home, ".agents"), { recursive: true });
    symlinkSync(outside, join(home, ".agents", "memory"));
    expect(JSON.stringify(readProjectMemory("meal-plan", home))).not.toContain("PRIVATE");

    // ~/.agents itself a link.
    const elsewhere = tmpDir();
    mkdirSync(join(elsewhere, "memory", "hearth"), { recursive: true });
    writeFileSync(join(elsewhere, "memory", "projects.json"), JSON.stringify({ hearth: ["~/projects/meal-plan"] }));
    writeFileSync(join(elsewhere, "memory", "hearth", "secret.md"), "PRIVATE");
    const second = tmpDir();
    symlinkSync(elsewhere, join(second, ".agents"));
    expect(JSON.stringify(readProjectMemory("meal-plan", second))).not.toContain("PRIVATE");

    // projects.json a link to a file elsewhere: unreadable, saying why.
    const third = tmpDir();
    mkdirSync(join(third, ".agents", "memory", "hearth"), { recursive: true });
    writeFileSync(join(third, ".agents", "memory", "hearth", "note.md"), "mine");
    const mapping = join(tmpDir(), "projects.json");
    writeFileSync(mapping, JSON.stringify({ hearth: ["~/projects/meal-plan"] }));
    symlinkSync(mapping, join(third, ".agents", "memory", "projects.json"));
    expect(readProjectMemory("meal-plan", third)).toMatchObject({ kind: "unreadable" });
  });

  test("review G8: a project named like an object's own property is no project, never a 500", async () => {
    for (const name of ["toString", "constructor", "valueOf", "__proto__"]) expect([name, (await call(`/memory/${name}`)).status]).toEqual([name, 404]);
  });

  test("unmapped, unreadable, and a project devhq doesn't have", () => {
    registerProject("meal-plan", join(home, "projects", "meal-plan"));
    expect(readProjectMemory("meal-plan", home)).toMatchObject({ kind: "unreadable" });
    agents({ other: ["~/elsewhere"] }, null);
    expect(readProjectMemory("meal-plan", home)).toEqual({ kind: "unmapped", project: "meal-plan", path: "~/.agents/memory/projects.json" });
    expect(readProjectMemory("nope", home)).toBeNull();
  });
});

describe("/memory/:project (2.8)", () => {
  test("its notes, MEMORY.md first, as escaped text with the path to open; a note's <script> is text", async () => {
    registerProject("meal-plan", join(home, "projects", "meal-plan"));
    const dir = agents({ "meal-plan": ["~/projects/meal-plan"] }, "meal-plan", {
      "MEMORY.md": "- [Hostile](hostile.md) — careful\n",
      "hostile.md": '<script>alert("x")</script><img src=x onerror=alert(1)>',
    });
    const before = readdirSync(dir).map((n) => [n, statSync(join(dir, n)).mtimeMs]);
    const res = await call("/memory/meal-plan");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<h1>Memory</h1>");
    expect(html).toContain('Read only, from <span class="typed">~/.agents/memory/meal-plan</span>. devhq never writes there.');
    expect(html.indexOf("MEMORY.md")).toBeLessThan(html.indexOf("hostile.md</h3>"));
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    // devhq wrote nothing there.
    expect(readdirSync(dir).map((n) => [n, statSync(join(dir, n)).mtimeMs])).toEqual(before);
  });

  test("unmapped: says so, with doctor's link-memory command", async () => {
    registerProject("meal-plan", join(home, "projects", "meal-plan"));
    agents({}, null);
    const html = await (await call("/memory/meal-plan")).text();
    expect(html).toContain('No memory is mapped for meal-plan: <span class="typed">~/.agents/memory/projects.json</span> lists none of its folders');
    expect(html).toContain('<code class="cmd">devhq project link-memory meal-plan</code>');
  });

  test("no projects.json: says why; a project devhq doesn't have is a 404", async () => {
    registerProject("meal-plan", join(home, "projects", "meal-plan"));
    expect(await (await call("/memory/meal-plan")).text()).toContain("this account has no shared memory in ~/.agents");
    const missing = await call("/memory/nope");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("devhq has no project called nope.");
  });
});
