import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { dirname, join, relative } from "path";
import { devhqDir } from "./paths";

const USER_TEMPLATES_DIR = join(devhqDir(), "templates");
/** Bundled templates ship with the devhq install; resolved relative to this
 *  source file. import.meta.dir → src/core/, so ../../templates lands at
 *  the repo root. */
const BUNDLED_TEMPLATES_DIR = join(import.meta.dir, "..", "..", "templates");

/**
 * Folders devhq ships beside its workspace templates that aren't one: the
 * agent primer's source (core/primer.ts) and the service unit. His own
 * templates folder mirrors it, so there `agents/` is his copy of the
 * primer's source, and no template either.
 */
const NOT_TEMPLATES: ReadonlySet<string> = new Set(["agents", "systemd"]);

let _userTemplatesDir = USER_TEMPLATES_DIR;
let _bundledTemplatesDir = BUNDLED_TEMPLATES_DIR;

export function setTemplatesDirs(opts: {
  user?: string;
  bundled?: string;
}): void {
  if (opts.user !== undefined) _userTemplatesDir = opts.user;
  if (opts.bundled !== undefined) _bundledTemplatesDir = opts.bundled;
}

export function resetTemplatesDirs(): void {
  _userTemplatesDir = USER_TEMPLATES_DIR;
  _bundledTemplatesDir = BUNDLED_TEMPLATES_DIR;
}

// ── Types ────────────────────────────────────────────────────────────────────

export interface TemplateLocation {
  source: "project" | "user" | "bundled";
  path: string;
  name: string;
}

export interface TemplateContext {
  branch: string;
  slug: string;
  ticket?: {
    slug: string;
    title: string;
    description: string;
    project: string;
    status: string;
  };
}

export interface ApplyResult {
  written: string[];
  skipped: string[];
}

// ── Discovery ────────────────────────────────────────────────────────────────

/**
 * Resolve a template by name. Search order:
 *   1. <projectRoot>/.devhq/templates/<name>   (project override)
 *   2. ~/.devhq/templates/<name>               (user templates)
 *   3. <bundled>/<name>                         (shipped with devhq)
 *
 * Returns the first match, or null.
 */
export function findTemplate(name: string, projectRoot?: string): TemplateLocation | null {
  if (projectRoot) {
    const projectDir = join(projectRoot, ".devhq", "templates", name);
    if (isTemplateDir(projectDir)) {
      return { source: "project", path: projectDir, name };
    }
  }
  const userDir = join(_userTemplatesDir, name);
  if (!NOT_TEMPLATES.has(name) && isTemplateDir(userDir)) {
    return { source: "user", path: userDir, name };
  }
  const bundledDir = join(_bundledTemplatesDir, name);
  if (!NOT_TEMPLATES.has(name) && isTemplateDir(bundledDir)) {
    return { source: "bundled", path: bundledDir, name };
  }
  return null;
}

/**
 * Aggregate every available template across all three sources. Templates
 * with the same name from a higher-priority source mask lower-priority ones
 * (project > user > bundled).
 */
export function listTemplates(projectRoot?: string): TemplateLocation[] {
  const seen = new Map<string, TemplateLocation>();
  const sources: { dir: string; source: TemplateLocation["source"] }[] = [
    ...(projectRoot
      ? [{ dir: join(projectRoot, ".devhq", "templates"), source: "project" as const }]
      : []),
    { dir: _userTemplatesDir, source: "user" as const },
    { dir: _bundledTemplatesDir, source: "bundled" as const },
  ];

  for (const { dir, source } of sources) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (!isTemplateDir(path) || (source !== "project" && NOT_TEMPLATES.has(entry))) continue;
      if (!seen.has(entry)) {
        seen.set(entry, { source, path, name: entry });
      }
    }
  }

  return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function isTemplateDir(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// ── Substitution ─────────────────────────────────────────────────────────────

/**
 * Substitute placeholder tokens in template content. Recognized tokens:
 *
 *   {{branch}}              workspace branch (e.g. feature/auth)
 *   {{slug}}                DNS-safe slug (e.g. feature-auth)
 *   {{ticket.slug}}         devhq-42  (empty if no linked ticket)
 *   {{ticket.title}}        Ticket title  (empty if none)
 *   {{ticket.description}}  Ticket body   (empty if none)
 *   {{ticket.project}}      Ticket project name  (empty if none)
 *   {{ticket.status}}       Ticket status  (empty if none)
 *
 * Unknown tokens are left in place verbatim — easier to spot accidental
 * placeholders than silent empty replacement.
 */
export function substitute(content: string, ctx: TemplateContext): string {
  const map: Record<string, string> = {
    branch: ctx.branch,
    slug: ctx.slug,
    "ticket.slug": ctx.ticket?.slug ?? "",
    "ticket.title": ctx.ticket?.title ?? "",
    "ticket.description": ctx.ticket?.description ?? "",
    "ticket.project": ctx.ticket?.project ?? "",
    "ticket.status": ctx.ticket?.status ?? "",
  };
  return content.replace(/\{\{([\w.]+)\}\}/g, (match, key) => {
    return key in map ? map[key] : match;
  });
}

// ── Application ──────────────────────────────────────────────────────────────

/**
 * Copy a template into `targetDir`. Existing files in the target are left
 * alone (skipped) — the caller can rerun safely without trampling user
 * edits. File contents are substituted; filenames may also contain
 * placeholders.
 */
export function applyTemplate(
  template: TemplateLocation,
  targetDir: string,
  ctx: TemplateContext,
): ApplyResult {
  const written: string[] = [];
  const skipped: string[] = [];
  walk(template.path, "", (relPath, srcPath, isDir) => {
    const subbedRel = substitute(relPath, ctx);
    const destPath = join(targetDir, subbedRel);

    if (isDir) {
      mkdirSync(destPath, { recursive: true });
      return;
    }

    if (existsSync(destPath)) {
      skipped.push(subbedRel);
      return;
    }

    mkdirSync(dirname(destPath), { recursive: true });
    const content = readFileSync(srcPath, "utf8");
    writeFileSync(destPath, substitute(content, ctx));
    written.push(subbedRel);
  });
  return { written, skipped };
}

function walk(
  base: string,
  rel: string,
  visit: (rel: string, abs: string, isDir: boolean) => void,
): void {
  const dir = join(base, rel);
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry);
    const next = rel ? join(rel, entry) : entry;
    const isDir = statSync(abs).isDirectory();
    if (isDir) {
      visit(next, abs, true);
      walk(base, next, visit);
    } else {
      visit(next, abs, false);
    }
  }
}
