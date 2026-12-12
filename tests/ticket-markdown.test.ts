import { describe, expect, test } from "bun:test";
import {
  parseTicketBody,
  parseTicketMarkdown,
  renderTicketMarkdown,
} from "../src/core/ticket-markdown";
import type { Ticket } from "../src/core/tickets";

function makeTicket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: 1,
    slug: "devhq-1",
    project: "myapp",
    title: "Sample title",
    description: "Sample body",
    technical_details: "",
    requirements: "",
    story: "",
    assignee: null,
    is_epic: false,
    filed_by: "you",
    filed_reason: null,
    status: "inbox",
    external_ref: null,
    blocked_reason: null,
    archived_reason: null,
    rank: null,
    created_at: 1000,
    updated_at: 2000,
    ...overrides,
  };
}

describe("renderTicketMarkdown", () => {
  test("includes title and status in frontmatter", () => {
    const md = renderTicketMarkdown(makeTicket());
    expect(md).toContain("title: Sample title");
    expect(md).toContain("status: inbox");
    expect(md.endsWith("\n")).toBe(true);
  });

  test("renders the overview section with the description body", () => {
    const md = renderTicketMarkdown(makeTicket({ description: "Hello world" }));
    expect(md).toContain("## Overview");
    expect(md).toContain("Hello world");
  });

  test("omits null/false optional fields from frontmatter", () => {
    const md = renderTicketMarkdown(makeTicket());
    expect(md).not.toContain("is_epic");
    expect(md).not.toContain("assignee");
    expect(md).not.toContain("blocked_reason");
    expect(md).not.toContain("external_ref");
  });

  test("includes optional fields when set", () => {
    const md = renderTicketMarkdown(
      makeTicket({
        is_epic: true,
        assignee: "dev@example.com",
        blocked_reason: "waiting",
        external_ref: "ISSUE-1",
      }),
    );
    expect(md).toContain("is_epic: true");
    expect(md).toContain("assignee: dev@example.com");
    expect(md).toContain("blocked_reason: waiting");
    expect(md).toContain("external_ref: ISSUE-1");
  });
});

describe("parseTicketMarkdown", () => {
  test("parses frontmatter and body", () => {
    const { meta, body } = parseTicketMarkdown(
      `---\ntitle: Hello\nstatus: refined\n---\n\nThis is the body.\n`,
    );
    expect(meta.title).toBe("Hello");
    expect(meta.status).toBe("refined");
    expect(body).toBe("This is the body.");
  });

  test("handles empty body", () => {
    const { body } = parseTicketMarkdown(`---\ntitle: x\nstatus: inbox\n---\n`);
    expect(body).toBe("");
  });

  test("throws on missing frontmatter", () => {
    expect(() => parseTicketMarkdown("just a body, no frontmatter")).toThrow(
      /missing.*frontmatter|expected leading/i,
    );
  });

  test("handles CRLF line endings", () => {
    const src = `---\r\ntitle: x\r\nstatus: inbox\r\n---\r\n\r\nBody\r\n`;
    const { meta, body } = parseTicketMarkdown(src);
    expect(meta.title).toBe("x");
    expect(body).toBe("Body");
  });
});

describe("structured body sections", () => {
  test("round-trips the four fields through render+parse", () => {
    const original = makeTicket({
      title: "Round trip",
      description: "An overview.",
      story: "As a user I want X.",
      requirements: "- must do A\n- must do B",
      technical_details: "Use the Foo module.",
      status: "in_progress",
    });
    const rendered = renderTicketMarkdown(original);
    const { meta, body } = parseTicketMarkdown(rendered);
    const sections = parseTicketBody(body);
    expect(meta.title).toBe("Round trip");
    expect(meta.status).toBe("in_progress");
    expect(sections.description).toBe("An overview.");
    expect(sections.story).toBe("As a user I want X.");
    expect(sections.requirements).toBe("- must do A\n- must do B");
    expect(sections.technical_details).toBe("Use the Foo module.");
  });

  test("text before the first header maps to overview", () => {
    const sections = parseTicketBody("just some loose text\n\nmore text");
    expect(sections.description).toBe("just some loose text\n\nmore text");
    expect(sections.story).toBe("");
  });

  test("headers are matched case-insensitively", () => {
    const sections = parseTicketBody("## technical details\n\nlow level");
    expect(sections.technical_details).toBe("low level");
  });

  test("empty sections parse to empty strings", () => {
    const sections = parseTicketBody("## Overview\n\n## Story\n\n## Requirements\n\n## Technical Details\n");
    expect(sections.description).toBe("");
    expect(sections.story).toBe("");
    expect(sections.requirements).toBe("");
    expect(sections.technical_details).toBe("");
  });
});
