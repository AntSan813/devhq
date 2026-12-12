/**
 * Preview domains (config.yaml `preview_domains`): which hosts count as
 * workspace tabs, the host prefixes a live session's folder gives, and how a
 * preview-domain tab is matched to the workspace (and so the live session) it
 * belongs to, beside the hub's own loopback/LAN rules, which stay as they are.
 */
import { describe, expect, test } from "bun:test";
import {
  isLocalOrLanHost,
  isLocalOrLanUrl,
  isPreviewDomainHost,
  isWorkspaceTabHost,
  isWorkspaceTabUrl,
  matchPreviewDomain,
  matchWorkspaceForUrl,
  normalizePreviewDomains,
  previewDomainPatterns,
  type ChromeWorkspaceEntry,
} from "../src/core/chrome-protocol";
import { chromeWorkspaceEntries, workspaceHostPrefixes, type ChromeWorkspaceInputs } from "../src/core/chrome-workspaces";
import type { TicketFact, WorkspaceFact } from "../src/core/facts";
import type { Session } from "../src/core/sessions";

const DOMAINS = ["dev.example.com"];

describe("normalizePreviewDomains", () => {
  test("lowercases, strips a leading *. or . and a trailing dot, dedupes in order, and drops anything not a multi-label domain", () => {
    expect(normalizePreviewDomains(["*.Dev.Example.COM", "dev.example.com", ".box.dev.example.com", "box.dev.example.com.", " x.example.org "])).toEqual([
      "dev.example.com",
      "box.dev.example.com",
      "x.example.org",
    ]);
    for (const bad of ["com", "*", "*.com", "dev.*.example.com", "dev.example.com:443", "dev.example.com/x", "a b.com", "-a.example.com", "a-.example.com", "a..example.com", "10.0.0.5", "", "https://dev.example.com"]) {
      expect(normalizePreviewDomains([bad])).toEqual([]);
    }
    expect(normalizePreviewDomains(undefined)).toEqual([]);
    expect(normalizePreviewDomains("dev.example.com")).toEqual([]);
    expect(normalizePreviewDomains([42, null, { d: 1 }, "dev.example.com"])).toEqual(["dev.example.com"]);
  });
});

describe("isPreviewDomainHost / matchPreviewDomain", () => {
  test("true only for a proper subdomain of a configured domain", () => {
    expect(isPreviewDomainHost("proj123-ui.box.dev.example.com", DOMAINS)).toBe(true);
    expect(isPreviewDomainHost("a.dev.example.com", DOMAINS)).toBe(true);
    // Never the apex itself, a lookalike suffix, or another domain.
    expect(isPreviewDomainHost("dev.example.com", DOMAINS)).toBe(false);
    expect(isPreviewDomainHost("evil-dev.example.com", DOMAINS)).toBe(false);
    expect(isPreviewDomainHost("dev.example.com.evil.org", DOMAINS)).toBe(false);
    expect(isPreviewDomainHost("example.com", DOMAINS)).toBe(false);
    expect(isPreviewDomainHost("a.dev.example.com", [])).toBe(false);
  });

  test("normalizes the host like isLocalOrLanHost does (case, whitespace, a port, a trailing dot), never accepting a malformed one", () => {
    expect(isPreviewDomainHost(" PROJ123-UI.Box.Dev.Example.Com ", DOMAINS)).toBe(true);
    expect(isPreviewDomainHost("proj123-ui.box.dev.example.com:8443", DOMAINS)).toBe(true);
    expect(isPreviewDomainHost("proj123-ui.box.dev.example.com.", DOMAINS)).toBe(true);
    for (const bad of ["", ".dev.example.com", "a..dev.example.com", "a b.dev.example.com", "a_b.dev.example.com", "*.dev.example.com", "a.dev.example.com:", "[::1]", "a.dev.example.com/x"]) {
      expect(isPreviewDomainHost(bad, DOMAINS)).toBe(false);
    }
  });

  test("the longest configured domain a host is under", () => {
    expect(matchPreviewDomain("a.box.dev.example.com", ["dev.example.com", "box.dev.example.com"])).toBe("box.dev.example.com");
    expect(matchPreviewDomain("a.other.dev.example.com", ["dev.example.com", "box.dev.example.com"])).toBe("dev.example.com");
    expect(matchPreviewDomain("a.example.org", DOMAINS)).toBeNull();
  });

  test("its Chrome match patterns cover every subdomain under both schemes", () => {
    expect(previewDomainPatterns("dev.example.com")).toEqual(["https://*.dev.example.com/*", "http://*.dev.example.com/*"]);
  });
});

describe("isWorkspaceTabHost / isWorkspaceTabUrl", () => {
  test("loopback and the private LAN, plus configured preview subdomains; http(s) only", () => {
    expect(isWorkspaceTabUrl("http://localhost:3000/", DOMAINS)).toBe(true);
    expect(isWorkspaceTabUrl("http://192.168.0.10:8169/claims")).toBe(true);
    expect(isWorkspaceTabUrl("https://proj123-ui.box.dev.example.com/plan?x=1#top", DOMAINS)).toBe(true);
    expect(isWorkspaceTabUrl("https://proj123-ui.box.dev.example.com/")).toBe(false);
    expect(isWorkspaceTabUrl("https://dev.example.com/", DOMAINS)).toBe(false);
    expect(isWorkspaceTabUrl("https://evil-dev.example.com/", DOMAINS)).toBe(false);
    expect(isWorkspaceTabUrl("https://github.com/", DOMAINS)).toBe(false);
    expect(isWorkspaceTabUrl("ftp://a.dev.example.com/", DOMAINS)).toBe(false);
    expect(isWorkspaceTabUrl("chrome://settings", DOMAINS)).toBe(false);
    expect(isWorkspaceTabUrl("not a url", DOMAINS)).toBe(false);
    expect(isWorkspaceTabHost("a.dev.example.com", DOMAINS)).toBe(true);
    expect(isWorkspaceTabHost("10.0.0.5")).toBe(true);
  });

  test("the hub's own rules stay strictly loopback and the private LAN", () => {
    expect(isLocalOrLanHost("proj123-ui.box.dev.example.com")).toBe(false);
    expect(isLocalOrLanUrl("https://proj123-ui.box.dev.example.com/")).toBe(false);
  });
});

describe("workspaceHostPrefixes", () => {
  test("a folder's whole slug, then its issue key", () => {
    expect(workspaceHostPrefixes("/home/user/workspaces/PROJ123-some-feature")).toEqual(["proj123-some-feature", "proj123"]);
    expect(workspaceHostPrefixes("/home/user/workspaces/ACME1444-run-inspector-timing-breakdown")).toEqual(["acme1444-run-inspector-timing-breakdown", "acme1444"]);
    expect(workspaceHostPrefixes("/home/user/workspaces/PROJ-42-fix-login")).toEqual(["proj-42-fix-login", "proj-42", "proj42"]);
    expect(workspaceHostPrefixes("/home/user/workspaces/PROJ123")).toEqual(["proj123"]);
  });

  test("a hyphenated name with no issue key gives its first word, unless that word is generic", () => {
    expect(workspaceHostPrefixes("/home/user/workspaces/alpha-research")).toEqual(["alpha-research", "alpha"]);
    expect(workspaceHostPrefixes("/home/user/workspaces/feat-billing")).toEqual(["feat-billing"]);
    // Beside an issue key, its tracker's word would name every issue in it.
    expect(workspaceHostPrefixes("/srv/PROJ-42-fix")).not.toContain("proj");
  });

  test("folders that say where workspaces live, the user's own home folder, hidden and generic folders give none; deepest named first", () => {
    expect(workspaceHostPrefixes("/home/alice/workspaces/ACME1444-run/app")).toEqual(["acme1444-run", "acme1444"]);
    expect(workspaceHostPrefixes("/home/alice/acme-workspaces/ACME1444-run")).toEqual(["acme1444-run", "acme1444"]);
    expect(workspaceHostPrefixes("/Users/alice/projects/alpha-research/frontend")).toEqual(["frontend", "alpha-research", "alpha"]);
    expect(workspaceHostPrefixes("/home/alice")).toEqual([]);
    expect(workspaceHostPrefixes("/root/repos/src")).toEqual([]);
    expect(workspaceHostPrefixes("/home/alice/.cache/web")).toEqual([]);
    expect(workspaceHostPrefixes("/tmp")).toEqual([]);
    expect(workspaceHostPrefixes("/srv/data/opt")).toEqual([]);
    // Only the last three named segments, each with its first word.
    expect(workspaceHostPrefixes("/mnt/one-a/two-b/three-c/four-d")).toEqual(["four-d", "four", "three-c", "three", "two-b", "two"]);
  });

  test("names become DNS labels; too-short prefixes are dropped; a terminal name adds its own after the folder's", () => {
    // "my", its first word, is too short to keep.
    expect(workspaceHostPrefixes("/srv/My_Feature Branch")).toEqual(["my-feature-branch"]);
    expect(workspaceHostPrefixes("/srv/v2-api")).toEqual(["v2-api"]);
    expect(workspaceHostPrefixes("/home/alice/workspaces/alpha-research", "PROJ-42 fix login")).toEqual(["alpha-research", "alpha", "proj-42-fix-login", "proj-42", "proj42"]);
    expect(workspaceHostPrefixes("/home/alice", "  ")).toEqual([]);
    expect(workspaceHostPrefixes("/home/alice", "shell")).toEqual([]);
    // Deduped, first spelling kept.
    expect(workspaceHostPrefixes("/srv/PROJ123-x", "PROJ123-x")).toEqual(["proj123-x", "proj123"]);
  });
});

describe("matchWorkspaceForUrl with preview domains", () => {
  const entry = (uid: string, over: Partial<ChromeWorkspaceEntry> = {}): ChromeWorkspaceEntry => ({
    uid,
    slug: uid,
    project: "app",
    branch: uid,
    dir: `/ws/${uid}`,
    ticketSlug: null,
    ticketTitle: null,
    sessionId: `hc:${uid}`,
    ports: [],
    hosts: [],
    ...over,
  });

  test("the longest host prefix wins, matched on the first label at a dash boundary", () => {
    const short = entry("short", { hostPrefixes: ["proj123"] });
    const long = entry("long", { hostPrefixes: ["proj123-api"] });
    const other = entry("other", { hostPrefixes: ["proj12"] });
    const all = [short, long, other];
    expect(matchWorkspaceForUrl("https://proj123-ui.box.dev.example.com/", all, DOMAINS)).toBe(short);
    expect(matchWorkspaceForUrl("https://proj123.box.dev.example.com/", all, DOMAINS)).toBe(short);
    expect(matchWorkspaceForUrl("https://proj123-api-v2.box.dev.example.com/", all, DOMAINS)).toBe(long);
    expect(matchWorkspaceForUrl("https://proj12-ui.box.dev.example.com/", all, DOMAINS)).toBe(other);
    // proj123 never names proj1234; proj12 never names proj123.
    expect(matchWorkspaceForUrl("https://proj1234-ui.box.dev.example.com/", [short, other], DOMAINS)).toBeNull();
    expect(matchWorkspaceForUrl("https://proj123-ui.box.dev.example.com/", [other], DOMAINS)).toBeNull();
  });

  test("an exact host comes first; a port never matches on a preview domain; nothing matches off the configured domains", () => {
    const byHost = entry("byhost", { hosts: ["proj123-ui.box.dev.example.com"] });
    const byPrefix = entry("byprefix", { hostPrefixes: ["proj123"], ports: [8443] });
    expect(matchWorkspaceForUrl("https://PROJ123-UI.box.dev.example.com./x", [byPrefix, byHost], DOMAINS)).toBe(byHost);
    expect(matchWorkspaceForUrl("https://other.box.dev.example.com:8443/", [byPrefix], DOMAINS)).toBeNull();
    expect(matchWorkspaceForUrl("https://proj123-ui.box.dev.example.com/", [byPrefix])).toBeNull();
    expect(matchWorkspaceForUrl("https://proj123-ui.example.org/", [byPrefix], DOMAINS)).toBeNull();
    expect(matchWorkspaceForUrl("https://dev.example.com/", [entry("apex", { hostPrefixes: ["dev"] })], DOMAINS)).toBeNull();
  });

  test("two workspaces tying for the longest prefix match neither: a tab is never bound to a guess", () => {
    const a = entry("a", { hostPrefixes: ["proj123-a", "proj123"] });
    const b = entry("b", { hostPrefixes: ["proj123-b", "proj123"] });
    expect(matchWorkspaceForUrl("https://proj123-ui.box.dev.example.com/", [a, b], DOMAINS)).toBeNull();
    expect(matchWorkspaceForUrl("https://proj123-a-ui.box.dev.example.com/", [a, b], DOMAINS)).toBe(a);
  });

  test("loopback and LAN keep their rules: exact host, then port; host prefixes never apply there", () => {
    const ws = entry("local", { ports: [30401], hosts: ["web.feat-x.dev.localhost"], hostPrefixes: ["web"] });
    expect(matchWorkspaceForUrl("https://web.feat-x.dev.localhost/", [ws], DOMAINS)).toBe(ws);
    expect(matchWorkspaceForUrl("http://localhost:30401/", [ws], DOMAINS)).toBe(ws);
    expect(matchWorkspaceForUrl("http://web-x.dev.localhost/", [ws], DOMAINS)).toBeNull();
  });
});

describe("chromeWorkspaceEntries: live sessions in folders devhq doesn't manage", () => {
  const ws = (uid: string, over: Partial<WorkspaceFact> = {}): WorkspaceFact =>
    ({ uid, dir: `/ws/app/${uid}`, machine: null, project: "app", branch: `feat-${uid}`, ticket_id: null, created_at: "", made: 0, present: true, readiness: null, ...over }) as WorkspaceFact;
  const ticket = { id: 7, slug: "app-7", project: "app", title: "Planner", status: "in_progress" } as TicketFact;
  const session = (key: string, over: Partial<Session> & { status?: string; name?: string } = {}): Session => {
    const { status = "idle", name, ...rest } = over;
    const address = key.slice(3);
    const [machine, id] = address.includes("/") ? address.split("/") : [null, address];
    return {
      key,
      run: null,
      terminal: { ref: { id, machine }, state: "live", status, labels: {}, ...(name ? { name } : {}) },
      attach: null,
      harness: "claude",
      machine,
      folder: "/elsewhere",
      ticket: null,
      role: null,
      project: null,
      reach: "reachable",
      lost: false,
      chat: null,
      ...rest,
    } as unknown as Session;
  };
  const inputs = (over: Partial<ChromeWorkspaceInputs>): ChromeWorkspaceInputs => ({
    workspaces: [],
    tickets: [],
    sessions: [],
    services: [],
    slugs: new Map(),
    previewDomains: DOMAINS,
    ...over,
  });

  test("each gives a read-only entry named by its folder, after devhq's own workspaces", () => {
    const entries = chromeWorkspaceEntries(
      inputs({
        workspaces: [ws("a", { ticket_id: 7 })],
        tickets: [ticket],
        services: [{ workspace: "a", url: null, port: 30401, addressable: true }],
        sessions: [session("hc:t1", { folder: "/ws/app/a" }), session("hc:t5", { folder: "/home/user/workspaces/PROJ123-some-feature", project: "acme", ticket })],
      }),
    );
    expect(entries.map((e) => e.uid)).toEqual(["a", "ext:hc:t5"]);
    expect(entries[1]).toEqual({
      uid: "ext:hc:t5",
      slug: "proj123-some-feature",
      project: "acme",
      branch: "PROJ123-some-feature",
      dir: "/home/user/workspaces/PROJ123-some-feature",
      ticketSlug: "app-7",
      ticketTitle: "Planner",
      sessionId: "hc:t5",
      ports: [],
      hosts: [],
      hostPrefixes: ["proj123-some-feature", "proj123"],
    });
  });

  test("none without preview domains, so nothing changes for anyone who hasn't configured them", () => {
    const sessions = [session("hc:t5", { folder: "/home/user/workspaces/PROJ123-x" })];
    expect(chromeWorkspaceEntries(inputs({ sessions, previewDomains: [] }))).toEqual([]);
    expect(chromeWorkspaceEntries(inputs({ sessions, previewDomains: undefined }))).toEqual([]);
  });

  test("never a session devhq already places (its run's workspace, or a folder a workspace holds), an orchestrator, a dead terminal, or a folder that names nothing", () => {
    const entries = chromeWorkspaceEntries(
      inputs({
        workspaces: [ws("a")],
        sessions: [
          session("hc:t1", { folder: "/ws/app/a/app" }),
          session("run:5", { run: { workspace_uid: "a" } as Session["run"], folder: "/srv/PROJ9-x" }),
          session("hc:t2", { folder: "/srv/PROJ7-x", role: "orchestrator" }),
          session("hc:t3", { folder: "/srv/PROJ8-x", terminal: null }),
          session("hc:t4", { folder: "/home/user" }),
          session("hc:t6", { folder: "/srv/PROJ6-x", reach: "out-of-reach" } as Partial<Session>),
        ],
      }),
    );
    expect(entries).toEqual([]);
  });

  test("two sessions in one folder give one entry, the active one's; the same folder on another machine is its own", () => {
    const folder = "/home/user/workspaces/PROJ123-x";
    const entries = chromeWorkspaceEntries(
      inputs({
        sessions: [
          session("hc:t1", { folder, status: "idle" }),
          session("hc:t2", { folder, status: "working" }),
          session("hc:t3", { folder, status: "done" }),
          session("hc:box2/t5", { folder }),
        ],
      }),
    );
    expect(entries.map((e) => [e.uid, e.sessionId])).toEqual([
      ["ext:hc:t2", "hc:t2"],
      ["ext:hc:box2/t5", "hc:box2/t5"],
    ]);
    // Blocked counts as active too; with none active, the first stays.
    const blocked = chromeWorkspaceEntries(inputs({ sessions: [session("hc:t1", { folder }), session("hc:t2", { folder, status: "blocked" })] }));
    expect(blocked.map((e) => e.sessionId)).toEqual(["hc:t2"]);
    const anchored = chromeWorkspaceEntries(inputs({ sessions: [session("hc:t1", { folder }), session("hc:t2", { folder, status: "done" })] }));
    expect(anchored.map((e) => e.sessionId)).toEqual(["hc:t1"]);
  });

  test("a remote machine's session is matched by its folder, and a terminal name adds prefixes", () => {
    const entries = chromeWorkspaceEntries(inputs({ sessions: [session("hc:box2/t5", { folder: "/home/user/code/alpha-research", name: "ACME1444 timing" })] }));
    expect(entries[0]!.hostPrefixes).toEqual(["alpha-research", "alpha", "acme1444-timing", "acme1444"]);
    expect(matchWorkspaceForUrl("https://acme1444-ui.box.dev.example.com/", entries, DOMAINS)?.sessionId).toBe("hc:box2/t5");
    expect(matchWorkspaceForUrl("https://alpha-research.box.dev.example.com/", entries, DOMAINS)?.sessionId).toBe("hc:box2/t5");
  });
});
