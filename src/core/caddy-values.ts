/**
 * What devhq may write into a Caddyfile (caddy.ts). A Caddyfile is code: a
 * newline, a brace or a quote in a name devhq copies into it (a service's
 * name or hostname from a devhq.yaml, a ticket's slug, a port written as a
 * string) can end the line it was in and open a site of its own. And Caddy
 * replaces every `{$VAR}` with its environment's value before it reads the
 * file, comments included, so even a comment could carry the Cloudflare
 * token into a site. So each value is checked against what it must be,
 * and one that isn't is refused, never escaped and never written. Pure.
 */

/** A hostname's label: letters, digits, dashes and underscores, at most 63, no dash first or last. */
const LABEL = "[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?";
const HOST = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`, "i");

/** A host devhq may write as a site's address or a host matcher. */
export const isCaddyHost = (s: unknown): s is string => typeof s === "string" && s.length <= 253 && HOST.test(s);

/** A TCP port: a whole number from 1 to 65535, never a string that reads as one. */
export const isPort = (p: unknown): p is number => typeof p === "number" && Number.isInteger(p) && p >= 1 && p <= 65535;

/** An IPv4 address in dotted quads, as a `bind` takes it. */
export const isIPv4 = (s: unknown): s is string =>
  typeof s === "string" && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(s) && s.split(".").every((n) => Number(n) <= 255);

/** Text a comment may hold: no line break or other control character, and no brace, since Caddy substitutes `{$VAR}` in comments too. */
const COMMENT_TEXT = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}{}]*$/u;

/** `# <text>`, or `# <instead>` when `text` holds what a comment mustn't. */
export const commentLine = (text: string, instead: string): string => `# ${COMMENT_TEXT.test(text) ? text : instead}`;
