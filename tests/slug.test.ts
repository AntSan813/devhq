import { describe, expect, test } from "bun:test";
import { branchToSlug, uniqueSlug } from "../src/core/slug";

describe("branchToSlug", () => {
  test("simple branch passes through lowercased", () => {
    expect(branchToSlug("auth")).toBe("auth");
    expect(branchToSlug("Auth")).toBe("auth");
  });

  test("slashes become dashes", () => {
    expect(branchToSlug("feature/auth")).toBe("feature-auth");
    expect(branchToSlug("a/b/c")).toBe("a-b-c");
  });

  test("underscores and spaces become dashes", () => {
    expect(branchToSlug("FIX_404")).toBe("fix-404");
    expect(branchToSlug("foo bar")).toBe("foo-bar");
  });

  test("collapses repeated dashes", () => {
    expect(branchToSlug("a//b__c  d")).toBe("a-b-c-d");
  });

  test("trims leading/trailing dashes", () => {
    expect(branchToSlug("---abc---")).toBe("abc");
  });

  test("strips invalid chars", () => {
    expect(branchToSlug("hello!@#$world")).toBe("helloworld");
  });

  test("truncates to 63 chars (DNS label max)", () => {
    const long = "a".repeat(80);
    const s = branchToSlug(long);
    expect(s.length).toBeLessThanOrEqual(63);
  });

  test("prefixes leading-digit slugs to stay RFC-1035 safe", () => {
    expect(branchToSlug("404-page")).toBe("w-404-page");
    expect(branchToSlug("2024-feature")).toBe("w-2024-feature");
  });

  test("falls back to 'w-' for empty input", () => {
    expect(branchToSlug("")).toBe("w-");
    expect(branchToSlug("!!!")).toBe("w-");
  });
});

describe("branchToSlug length", () => {
  test("stays within 63 chars even with the leading-digit prefix", () => {
    expect(branchToSlug("1" + "a".repeat(80)).length).toBeLessThanOrEqual(63);
  });
});

describe("uniqueSlug", () => {
  test("is the branch's slug when no workspace has it", () => {
    expect(uniqueSlug("feature/auth", "app", new Set(["other"]))).toBe("feature-auth");
  });

  test("adds the project when another workspace (any project) has the slug", () => {
    expect(uniqueSlug("feat", "My App", new Set(["feat"]))).toBe("feat-my-app");
  });

  test("then a number", () => {
    expect(uniqueSlug("feat", "app", new Set(["feat", "feat-app"]))).toBe("feat-app-2");
    expect(uniqueSlug("feat", "app", new Set(["feat", "feat-app", "feat-app-2"]))).toBe("feat-app-3");
  });

  test("stays a valid DNS label for long branches and projects", () => {
    const long = "b".repeat(70);
    const slug = uniqueSlug(long, "p".repeat(50), new Set([branchToSlug(long)]));
    expect(slug.length).toBeLessThanOrEqual(63);
    expect(slug).toMatch(/^[a-z][a-z0-9-]*[a-z0-9]$/);
    expect(slug.endsWith("-" + "p".repeat(30))).toBe(true);
  });
});
