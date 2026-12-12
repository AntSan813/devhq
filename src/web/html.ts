/**
 * HTML as values. `html` is a tagged template that escapes every
 * interpolated string, so text from a ticket, a transcript or hc can never
 * become markup; only an `Html` value (another `html` result, or `raw`)
 * passes through as it is. Arrays are joined, and null, undefined and false
 * render as nothing, so a template can say `${cond && html`…`}`.
 */
import { renderMarkdownHtml } from "../core/markdown";

export class Html {
  constructor(readonly text: string) {}
  toString(): string {
    return this.text;
  }
}

export type Value = Html | string | number | null | undefined | false | readonly Value[];

const ENTITIES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ENTITIES[c]);

/** Markup that is already safe: devhq's own, never anything it was told. */
export const raw = (text: string): Html => new Html(text);

function render(v: Value): string {
  if (v === null || v === undefined || v === false) return "";
  if (v instanceof Html) return v.text;
  if (Array.isArray(v)) return (v as readonly Value[]).map(render).join("");
  return escapeHtml(String(v));
}

export function html(strings: TemplateStringsArray, ...values: Value[]): Html {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += render(values[i]) + strings[i + 1];
  return new Html(out);
}

/** Text read as markdown and drawn as HTML: every value in it escaped, the only links http(s). For an `md-body` container. */
export const markdown = (text: string): Html => raw(renderMarkdownHtml(text));

/** Class names, leaving out the false ones. */
export const cls = (...names: (string | false | null | undefined)[]): string => names.filter(Boolean).join(" ");
