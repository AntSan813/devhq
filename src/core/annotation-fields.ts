/**
 * The stored fields of a Chrome annotation, read back from their columns:
 * its anchor, its messages' screenshots and the briefs a queued one waits
 * to send. Shared by chrome-threads.db's store and devhq.db's tasks, which
 * keep them in the same shape. Pure: a malformed value never throws.
 */
import type { AnnotationThreadAnchor, AnnotationThreadAttachment } from "./chrome-protocol";

/** `raw` on one line, its whitespace collapsed, cut to `max` characters with an ellipsis. */
export function clampSnippet(raw: string, max: number): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1)}…`;
}

export function defaultAnchor(): AnnotationThreadAnchor {
  return {
    selector: null,
    tag: null,
    textSnippet: null,
    docX: 0,
    docY: 0,
    rect: { x: 0, y: 0, width: 0, height: 0 },
    viewport: { width: 1280, height: 800, dpr: 1 },
  };
}

export function parseAnchor(raw: string): AnnotationThreadAnchor {
  try {
    const parsed = JSON.parse(raw) as Partial<AnnotationThreadAnchor>;
    if (!parsed || typeof parsed !== "object") return defaultAnchor();
    return {
      selector: typeof parsed.selector === "string" ? parsed.selector : null,
      tag: typeof parsed.tag === "string" ? parsed.tag : null,
      textSnippet: typeof parsed.textSnippet === "string" ? parsed.textSnippet : null,
      ...(parsed.pinKind === "element" || parsed.pinKind === "group" || parsed.pinKind === "region"
        ? { pinKind: parsed.pinKind }
        : {}),
      docX: typeof parsed.docX === "number" && Number.isFinite(parsed.docX) ? parsed.docX : 0,
      docY: typeof parsed.docY === "number" && Number.isFinite(parsed.docY) ? parsed.docY : 0,
      rect:
        parsed.rect && typeof parsed.rect === "object"
          ? {
              x: Number(parsed.rect.x) || 0,
              y: Number(parsed.rect.y) || 0,
              width: Number(parsed.rect.width) || 0,
              height: Number(parsed.rect.height) || 0,
            }
          : { x: 0, y: 0, width: 0, height: 0 },
      viewport:
        parsed.viewport && typeof parsed.viewport === "object"
          ? {
              width: Number(parsed.viewport.width) || 1280,
              height: Number(parsed.viewport.height) || 800,
              dpr: Number(parsed.viewport.dpr) || 1,
              ...(typeof parsed.viewport.scrollX === "number" ? { scrollX: parsed.viewport.scrollX } : {}),
              ...(typeof parsed.viewport.scrollY === "number" ? { scrollY: parsed.viewport.scrollY } : {}),
            }
          : { width: 1280, height: 800, dpr: 1 },
      ...(Array.isArray(parsed.reactComponents)
        ? { reactComponents: parsed.reactComponents.filter((c): c is string => typeof c === "string") }
        : {}),
    };
  } catch {
    return defaultAnchor();
  }
}

/** Stored attachments, dropping any malformed entry (never throws on a bad row). */
export function parseAttachments(raw: string | null): AnnotationThreadAttachment[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((a): AnnotationThreadAttachment[] =>
      a && typeof a === "object" && (a.kind === "crop" || a.kind === "viewport") && typeof a.relPath === "string" && a.relPath
        ? [{ kind: a.kind, relPath: a.relPath }]
        : [],
    );
  } catch {
    return [];
  }
}

export function attachmentsJson(attachments: readonly AnnotationThreadAttachment[] | undefined): string | null {
  return attachments && attachments.length > 0
    ? JSON.stringify(attachments.map((a) => ({ kind: a.kind, relPath: a.relPath })))
    : null;
}

/** The briefs a queued annotation's prompt names, from their stored JSON array. */
export function parseBriefPaths(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string" && p !== "") : [];
  } catch {
    return [];
  }
}
