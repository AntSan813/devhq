import yaml from "js-yaml";
import type { Ticket } from "./tickets";
import { DevhqError } from "../ui";

/**
 * A ticket as the markdown buffer `devhq ticket edit` opens in $EDITOR and
 * `devhq ticket export` writes: frontmatter for its short fields, then its
 * four long ones as labelled sections.
 */

export function renderTicketMarkdown(t: Ticket): string {
  const meta: Record<string, unknown> = {
    title: t.title,
    status: t.status,
  };
  if (t.is_epic) meta.is_epic = true;
  if (t.assignee !== null) meta.assignee = t.assignee;
  if (t.external_ref !== null) meta.external_ref = t.external_ref;
  if (t.blocked_reason !== null) meta.blocked_reason = t.blocked_reason;
  if (t.archived_reason !== null) meta.archived_reason = t.archived_reason;
  return `---\n${yaml.dump(meta).trim()}\n---\n\n${renderTicketBody(t)}\n`;
}

export function parseTicketMarkdown(content: string): {
  meta: Record<string, unknown>;
  body: string;
} {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) {
    throw new DevhqError(
      "Invalid ticket format: expected leading --- frontmatter block",
      "INVALID_TICKET_FORMAT",
    );
  }
  const meta = (yaml.load(m[1]) || {}) as Record<string, unknown>;
  const body = m[2].replace(/^\r?\n+/, "").replace(/\r?\n+$/, "");
  return { meta, body };
}

// ── structured body sections ────────────────────────────────────────────────
//
// The four long-text ticket fields are serialized as labeled `##` sections in
// the markdown body so they round-trip through `$EDITOR`. Section order is fixed
// and the header set is closed; any text before the first known header is
// treated as overview (lenient — a hand-typed body without headers still maps
// to `description`).

interface TicketBody {
  description: string;
  story: string;
  requirements: string;
  technical_details: string;
}

/** field → section header, in render order. */
const BODY_SECTIONS: ReadonlyArray<[keyof TicketBody, string]> = [
  ["description", "Overview"],
  ["story", "Story"],
  ["requirements", "Requirements"],
  ["technical_details", "Technical Details"],
];

export function renderTicketBody(t: Ticket): string {
  return BODY_SECTIONS.map(
    ([field, header]) => `## ${header}\n\n${t[field].trim()}`,
  )
    .join("\n\n")
    .trim();
}

export function parseTicketBody(body: string): TicketBody {
  const out: TicketBody = {
    description: "",
    story: "",
    requirements: "",
    technical_details: "",
  };
  const headerToField = new Map(
    BODY_SECTIONS.map(([field, header]) => [header.toLowerCase(), field]),
  );

  let current: keyof TicketBody = "description";
  const buffers: Record<keyof TicketBody, string[]> = {
    description: [],
    story: [],
    requirements: [],
    technical_details: [],
  };

  for (const line of body.split(/\r?\n/)) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    const field = h ? headerToField.get(h[1].trim().toLowerCase()) : undefined;
    if (field) {
      current = field;
      continue;
    }
    buffers[current].push(line);
  }

  for (const field of Object.keys(buffers) as (keyof TicketBody)[]) {
    out[field] = buffers[field].join("\n").trim();
  }
  return out;
}
