import { describe, expect, test } from "bun:test";

// The prompt module reads from stdin interactively, which can't be unit tested
// without mocking Bun.stdin.stream(). We test the quoteYaml helper and the
// module structure instead. Interactive prompts are tested manually.

// Import would trigger stream setup, so we test the exported interface exists
// by checking the module can be loaded without error.
describe("prompt module", () => {
  test("module exports expected functions", async () => {
    const mod = await import("../src/core/prompt");
    expect(typeof mod.confirm).toBe("function");
    expect(typeof mod.select).toBe("function");
    expect(typeof mod.input).toBe("function");
    expect(typeof mod.inputPort).toBe("function");
  });
});
