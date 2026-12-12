import { describe, expect, test, afterEach } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import {
  applyTemplate,
  findTemplate,
  listTemplates,
  resetTemplatesDirs,
  setTemplatesDirs,
  substitute,
  type TemplateContext,
} from "../src/core/templates";

afterEach(() => {
  resetTemplatesDirs();
  cleanupTmpDirs();
});

function ctx(over: Partial<TemplateContext> = {}): TemplateContext {
  return {
    branch: "feature/auth",
    slug: "feature-auth",
    ...over,
  };
}

describe("substitute", () => {
  test("replaces known tokens", () => {
    const out = substitute("Branch {{branch}} slug {{slug}}", ctx());
    expect(out).toBe("Branch feature/auth slug feature-auth");
  });

  test("ticket fields render when present", () => {
    const out = substitute("{{ticket.slug}}: {{ticket.title}}", ctx({
      ticket: {
        slug: "devhq-1",
        title: "Add login",
        description: "",
        project: "myapp",
        status: "in_progress",
      },
    }));
    expect(out).toBe("devhq-1: Add login");
  });

  test("ticket fields render empty when no ticket", () => {
    const out = substitute("[{{ticket.slug}}] {{ticket.title}}", ctx());
    expect(out).toBe("[] ");
  });

  test("unknown tokens left in place verbatim", () => {
    const out = substitute("hello {{nope.bogus}}", ctx());
    expect(out).toBe("hello {{nope.bogus}}");
  });
});

describe("findTemplate / listTemplates", () => {
  test("returns null when template not found", () => {
    setTemplatesDirs({ user: tmpDir(), bundled: tmpDir() });
    expect(findTemplate("missing")).toBeNull();
  });

  test("project template wins over user wins over bundled", () => {
    const project = tmpDir();
    const user = tmpDir();
    const bundled = tmpDir();
    mkdirSync(join(project, ".devhq", "templates", "starter"), { recursive: true });
    mkdirSync(join(user, "starter"), { recursive: true });
    mkdirSync(join(bundled, "starter"), { recursive: true });

    setTemplatesDirs({ user, bundled });
    const t1 = findTemplate("starter", project);
    expect(t1?.source).toBe("project");

    const t2 = findTemplate("starter");
    expect(t2?.source).toBe("user");
  });

  test("listTemplates aggregates and dedups by name", () => {
    const user = tmpDir();
    const bundled = tmpDir();
    mkdirSync(join(user, "alpha"), { recursive: true });
    mkdirSync(join(user, "beta"), { recursive: true });
    mkdirSync(join(bundled, "beta"), { recursive: true });
    mkdirSync(join(bundled, "gamma"), { recursive: true });

    setTemplatesDirs({ user, bundled });
    const all = listTemplates();
    expect(all.map((t) => t.name).sort()).toEqual(["alpha", "beta", "gamma"]);
    // beta should resolve to user (higher priority)
    expect(all.find((t) => t.name === "beta")!.source).toBe("user");
  });
});

describe("applyTemplate", () => {
  test("copies files with substitution into a fresh target", () => {
    const tplDir = tmpDir();
    writeFileSync(join(tplDir, "README.md"), "# {{branch}}\n");
    mkdirSync(join(tplDir, ".claude"), { recursive: true });
    writeFileSync(
      join(tplDir, ".claude", "notes.md"),
      "Slug: {{slug}}\n",
    );

    setTemplatesDirs({ user: "", bundled: tplDir + "/.." }); // findTemplate not needed
    const target = tmpDir();
    const result = applyTemplate(
      { source: "user", path: tplDir, name: "test" },
      target,
      ctx({ branch: "x", slug: "x" }),
    );

    expect(result.written.sort()).toEqual([".claude/notes.md", "README.md"]);
    expect(result.skipped).toEqual([]);
    expect(readFileSync(join(target, "README.md"), "utf8")).toBe("# x\n");
    expect(readFileSync(join(target, ".claude/notes.md"), "utf8")).toBe("Slug: x\n");
  });

  test("skips files that already exist in the target", () => {
    const tplDir = tmpDir();
    writeFileSync(join(tplDir, "a.md"), "from template");
    writeFileSync(join(tplDir, "b.md"), "from template");

    const target = tmpDir();
    writeFileSync(join(target, "a.md"), "user-edited content");

    const result = applyTemplate(
      { source: "user", path: tplDir, name: "x" },
      target,
      ctx(),
    );

    expect(result.written).toEqual(["b.md"]);
    expect(result.skipped).toEqual(["a.md"]);
    expect(readFileSync(join(target, "a.md"), "utf8")).toBe("user-edited content");
  });

  test("creates nested directories", () => {
    const tplDir = tmpDir();
    mkdirSync(join(tplDir, "deep", "nested"), { recursive: true });
    writeFileSync(join(tplDir, "deep", "nested", "x.txt"), "content");

    const target = tmpDir();
    applyTemplate(
      { source: "user", path: tplDir, name: "x" },
      target,
      ctx(),
    );
    expect(existsSync(join(target, "deep", "nested", "x.txt"))).toBe(true);
  });

  test("substitutes in filenames too", () => {
    const tplDir = tmpDir();
    writeFileSync(join(tplDir, "{{slug}}.md"), "hello");

    const target = tmpDir();
    applyTemplate(
      { source: "user", path: tplDir, name: "x" },
      target,
      ctx({ slug: "myslug" }),
    );
    expect(existsSync(join(target, "myslug.md"))).toBe(true);
  });
});

describe("bundled default template", () => {
  test("ships and is discoverable", () => {
    // Resets to real bundled path
    resetTemplatesDirs();
    const t = findTemplate("default");
    expect(t).not.toBeNull();
    expect(t!.source).toBe("bundled");
  });

  test("the folders shipped beside it that aren't workspace templates (the primer's source, the service unit) are neither listed nor found", () => {
    resetTemplatesDirs();
    expect(listTemplates().map((t) => t.name)).toEqual(["default"]);
    expect(findTemplate("agents")).toBeNull();
    expect(findTemplate("systemd")).toBeNull();
  });

  test("his own copy of the primer's source (~/.devhq/templates/agents/) is no workspace template either; a project's own agents/ is", () => {
    const user = tmpDir();
    const project = tmpDir();
    mkdirSync(join(user, "agents"), { recursive: true });
    writeFileSync(join(user, "agents", "AGENTS.md"), "# Mine\n");
    mkdirSync(join(user, "mine"));
    writeFileSync(join(user, "mine", "x.md"), "x\n");
    mkdirSync(join(project, ".devhq", "templates", "agents"), { recursive: true });
    setTemplatesDirs({ user, bundled: tmpDir() });
    expect(listTemplates().map((t) => t.name)).toEqual(["mine"]);
    expect(findTemplate("agents")).toBeNull();
    expect(findTemplate("agents", project)?.source).toBe("project");
  });

  test("writes no ticket snapshot, and points at the live ticket instead", () => {
    resetTemplatesDirs();
    const target = tmpDir();
    const result = applyTemplate(findTemplate("default")!, target, {
      branch: "feat",
      slug: "feat",
      ticket: { slug: "devhq-7", title: "T", description: "first draft", project: "app", status: "inbox" },
    });
    expect(result.written.sort()).toEqual([join(".claude", "README.md"), "CLAUDE.md"]);
    expect(existsSync(join(target, ".devhq", "ticket.md"))).toBe(false);
    const claudeMd = readFileSync(join(target, "CLAUDE.md"), "utf8");
    expect(claudeMd).toContain("devhq ticket view devhq-7");
    expect(claudeMd).not.toContain("first draft");
  });
});
