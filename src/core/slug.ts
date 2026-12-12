/**
 * Convert a branch name into a DNS-safe slug.
 *
 *   feature/auth-refactor → feature-auth-refactor
 *   FIX_404               → fix-404
 *   foo bar               → foo-bar
 *
 * The slug must:
 *   - Be a valid DNS label (lowercase, alphanumeric + hyphens, max 63 chars)
 *   - Have no leading/trailing hyphen
 *   - Be safe in URLs and shell args
 *
 * Used as `<service-hostname>.<workspace-slug>.dev.localhost` in Caddy.
 */
export function branchToSlug(branch: string): string {
  let s = dnsLabel(branch);
  // DNS labels can't start with a digit per RFC 1035 (some resolvers tolerate
  // it, but we prefix with 'w-' to stay safe). Empty fallback uses the same
  // prefix so callers always get a non-empty slug.
  if (!s || /^[0-9]/.test(s)) s = `w-${s}`;
  return truncate(s, 63);
}

/**
 * The slug for a new workspace: its branch's slug, unless another workspace
 * (in any project, archived ones included) already has it. Then the
 * project's name is added, `<branch>-<project>`, and after that a number,
 * `<branch>-<project>-2`. A slug is part of every hostname the workspace
 * gets (`<service>.<slug>.<domain>`), so two workspaces sharing one would
 * give Caddy two site blocks for one host, and it refuses the whole file.
 * Existing workspaces keep the slug they have.
 */
export function uniqueSlug(branch: string, project: string, taken: ReadonlySet<string>): string {
  const base = branchToSlug(branch);
  if (!taken.has(base)) return base;
  const projectLabel = dnsLabel(project, 30) || "project";
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? projectLabel : `${projectLabel}-${n}`;
    const candidate = `${truncate(base, 62 - suffix.length)}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Lowercase letters, digits and inner hyphens, at most `max` characters. */
function dnsLabel(s: string, max = 63): string {
  const label = s
    .toLowerCase()
    .replace(/[\/_\s.]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return truncate(label, max);
}

function truncate(label: string, max: number): string {
  return label.length > max ? label.slice(0, max).replace(/-+$/, "") : label;
}
