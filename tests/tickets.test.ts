import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { setDbPath, resetDbPath } from "../src/core/db";
import {
  setUserConfigPath,
  resetUserConfigPath,
} from "../src/core/user-config";
import {
  createTicket,
  deleteTicket,
  getTicketBySlug,
  getTicketBySlugOrThrow,
  isValidStatus,
  listTickets,
  TICKET_STATUSES,
  updateTicket,
} from "../src/core/tickets";

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "user-config.yaml")); // defaults to org=devhq
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

describe("createTicket", () => {
  test("creates an inbox ticket with a generated slug", () => {
    const t = createTicket({ project: "myapp", title: "Add login" });
    expect(t.id).toBe(1);
    expect(t.slug).toBe("devhq-1");
    expect(t.project).toBe("myapp");
    expect(t.title).toBe("Add login");
    expect(t.description).toBe("");
    expect(t.status).toBe("inbox");
    expect(t.created_at).toBeGreaterThan(0);
    expect(t.updated_at).toBe(t.created_at);
  });

  test("autoincrements slug across creations", () => {
    const t1 = createTicket({ project: "a", title: "first" });
    const t2 = createTicket({ project: "b", title: "second" });
    expect(t1.slug).toBe("devhq-1");
    expect(t2.slug).toBe("devhq-2");
  });

  test("preserves slug numbering after deletion (AUTOINCREMENT)", () => {
    createTicket({ project: "a", title: "one" });
    createTicket({ project: "a", title: "two" });
    deleteTicket("devhq-2");
    const t3 = createTicket({ project: "a", title: "three" });
    expect(t3.slug).toBe("devhq-3");
  });

  test("uses configured org as slug prefix", () => {
    const dir = tmpDir();
    const cfg = join(dir, "user-config.yaml");
    writeFileSync(cfg, "org: acme\n");
    setUserConfigPath(cfg);

    const t = createTicket({ project: "a", title: "x" });
    expect(t.slug).toBe("acme-1");
  });

  test("throws when title is empty", () => {
    expect(() => createTicket({ project: "a", title: "" })).toThrow(/title is required/);
  });

  test("throws when project is empty", () => {
    expect(() => createTicket({ project: "", title: "x" })).toThrow(/project is required/);
  });

  test("accepts a custom initial status", () => {
    const t = createTicket({ project: "a", title: "x", status: "refined" });
    expect(t.status).toBe("refined");
  });

  test("rejects an invalid status", () => {
    // @ts-expect-error testing runtime guard
    expect(() => createTicket({ project: "a", title: "x", status: "bogus" })).toThrow(
      /Invalid status/,
    );
  });
});

describe("getTicketBySlug", () => {
  test("returns null for unknown slug", () => {
    expect(getTicketBySlug("devhq-999")).toBeNull();
  });

  test("returns the row for an existing slug", () => {
    const created = createTicket({ project: "a", title: "x" });
    const fetched = getTicketBySlug(created.slug);
    expect(fetched?.id).toBe(created.id);
  });
});

describe("getTicketBySlugOrThrow", () => {
  test("throws TICKET_NOT_FOUND for unknown slug", () => {
    expect(() => getTicketBySlugOrThrow("devhq-999")).toThrow(/No ticket with slug/);
  });
});

describe("listTickets", () => {
  test("returns all tickets sorted newest first", () => {
    const t1 = createTicket({ project: "a", title: "first" });
    const t2 = createTicket({ project: "a", title: "second" });
    const result = listTickets();
    expect(result.map((t) => t.id)).toEqual([t2.id, t1.id]);
  });

  test("filters by project", () => {
    createTicket({ project: "a", title: "x" });
    createTicket({ project: "b", title: "y" });
    expect(listTickets({ project: "a" }).map((t) => t.title)).toEqual(["x"]);
    expect(listTickets({ project: "b" }).map((t) => t.title)).toEqual(["y"]);
  });

  test("filters by status", () => {
    const t1 = createTicket({ project: "a", title: "x" });
    createTicket({ project: "a", title: "y" });
    updateTicket(t1.slug, { status: "in_progress" });
    expect(listTickets({ status: "in_progress" }).map((t) => t.id)).toEqual([t1.id]);
  });

  test("returns empty array when no tickets", () => {
    expect(listTickets()).toEqual([]);
  });
});

describe("updateTicket", () => {
  test("updates title and bumps updated_at", async () => {
    const t = createTicket({ project: "a", title: "old" });
    await new Promise((r) => setTimeout(r, 5));
    const updated = updateTicket(t.slug, { title: "new" });
    expect(updated.title).toBe("new");
    expect(updated.updated_at).toBeGreaterThan(t.updated_at);
  });

  test("preserves unchanged fields", () => {
    const t = createTicket({ project: "a", title: "x", description: "desc" });
    const updated = updateTicket(t.slug, { status: "refined" });
    expect(updated.title).toBe("x");
    expect(updated.description).toBe("desc");
    expect(updated.status).toBe("refined");
  });

  test("rejects invalid status", () => {
    const t = createTicket({ project: "a", title: "x" });
    // @ts-expect-error testing runtime guard
    expect(() => updateTicket(t.slug, { status: "bogus" })).toThrow(/Invalid status/);
  });

  test("can clear nullable fields by passing null", () => {
    const t = createTicket({ project: "a", title: "x" });
    updateTicket(t.slug, { blocked_reason: "waiting on api" });
    expect(getTicketBySlug(t.slug)?.blocked_reason).toBe("waiting on api");
    updateTicket(t.slug, { blocked_reason: null });
    expect(getTicketBySlug(t.slug)?.blocked_reason).toBeNull();
  });
});

describe("deleteTicket", () => {
  test("removes the ticket", () => {
    const t = createTicket({ project: "a", title: "x" });
    deleteTicket(t.slug);
    expect(getTicketBySlug(t.slug)).toBeNull();
  });

  test("throws when slug not found", () => {
    expect(() => deleteTicket("devhq-999")).toThrow(/No ticket with slug/);
  });
});

describe("isValidStatus", () => {
  test("accepts all defined statuses", () => {
    for (const s of TICKET_STATUSES) {
      expect(isValidStatus(s)).toBe(true);
    }
  });

  test("rejects unknown status", () => {
    expect(isValidStatus("unknown")).toBe(false);
    expect(isValidStatus("")).toBe(false);
  });
});
