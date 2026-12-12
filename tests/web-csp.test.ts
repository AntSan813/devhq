import { describe, expect, test } from "bun:test";
import { CSP } from "../src/web/routes";

/** The directives of a Content-Security-Policy, by name. */
function directives(csp: string): Map<string, string[]> {
  return new Map(
    csp
      .split(";")
      .map((d) => d.trim().split(/\s+/))
      .filter((parts) => parts[0])
      .map(([name, ...sources]) => [name, sources]),
  );
}

describe("the pages' Content-Security-Policy (F3)", () => {
  test("forms may land only on devhq itself, a Remote Control chat on claude.ai, or a pull request on github.com (W5)", () => {
    expect(directives(CSP).get("form-action")).toEqual(["'self'", "https://claude.ai", "https://github.com"]);
  });

  test("nothing loads from elsewhere and nothing frames the pages", () => {
    const d = directives(CSP);
    for (const name of ["default-src", "script-src", "font-src", "connect-src"]) expect(d.get(name)).toEqual(["'self'"]);
    expect(d.get("frame-ancestors")).toEqual(["'none'"]);
    expect(d.get("base-uri")).toEqual(["'none'"]);
  });
});
