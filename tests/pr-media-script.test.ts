/**
 * skills/pr-media/scripts/pr_media.py, the script the pr-media skill turns
 * screenshots into a pull request's GIFs and before/after pairs with. The
 * skill runs it with `uv run --script`, which fetches Pillow on first use;
 * the suite runs it with this machine's python3 and the Pillow this account
 * has instead, so no test reaches the network, and skips where there is
 * none. The run's HOME is a temp folder (tests/home.ts), so python3 is told
 * where the account's own packages are, and writes no bytecode there.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync } from "fs";
import { join, resolve } from "path";
import { cleanupTmpDirs, tmpDir } from "./helpers";

const SCRIPT = resolve(import.meta.dir, "..", "skills", "pr-media", "scripts", "pr_media.py");
// The account's home from its passwd entry: bun's os.userInfo() answers with HOME, the run's temp folder.
const ACCOUNT_HOME = spawnSync("python3", ["-c", "import os, pwd; print(pwd.getpwuid(os.getuid()).pw_dir)"], { encoding: "utf8", env: process.env }).stdout?.trim() ?? "";
const PYTHON_ENV = { ...process.env, PYTHONUSERBASE: join(ACCOUNT_HOME, ".local"), PYTHONDONTWRITEBYTECODE: "1" };
const HAS_PILLOW = spawnSync("python3", ["-c", "import PIL"], { env: PYTHON_ENV }).status === 0;

afterEach(() => cleanupTmpDirs());

/** Python with Pillow; its stdout as JSON. */
function pillow(code: string): unknown {
  const r = spawnSync("python3", ["-c", code], { encoding: "utf8", env: PYTHON_ENV });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

/** Flat-colour PNGs: [name, width, height, [r, g, b]]. */
function draw(dir: string, frames: [string, number, number, number[]][]): void {
  mkdirSync(dir, { recursive: true });
  pillow(`
import os
from PIL import Image
for name, w, h, fill in ${JSON.stringify(frames)}:
    Image.new("RGB", (w, h), tuple(fill)).save(os.path.join(${JSON.stringify(dir)}, name))
print("null")
`);
}

function run(...args: string[]) {
  const r = spawnSync("python3", [SCRIPT, ...args], { encoding: "utf8", env: PYTHON_ENV });
  return { status: r.status, stderr: r.stderr, json: r.status === 0 ? JSON.parse(r.stdout) : null };
}

describe.skipIf(!HAS_PILLOW)("pr_media.py", () => {
  test("gif: frames in name order, identical neighbours folded into one hold, the last held 3 s, with a contact sheet", () => {
    const dir = tmpDir();
    const frames = join(dir, "frames");
    draw(frames, [
      ["01-empty-week.png", 1200, 700, [200, 30, 30]],
      ["02-recipe-dragged@2000.png", 1200, 700, [30, 200, 30]],
      ["03-recipe-dragged.png", 1200, 700, [30, 200, 30]],
      ["04-saved-after-reload.png", 1200, 700, [30, 30, 200]],
    ]);
    const out = join(dir, "drag.gif");
    const r = run("gif", frames, out, "--sheet", join(dir, "sheet.png"));
    expect(r.json).toMatchObject({ out, frames: 3, seconds: 8, width: 1200, scale: 1 });
    expect(existsSync(join(dir, "sheet.png"))).toBe(true);
    const gif = pillow(`
import json
from PIL import Image, ImageSequence
g = Image.open(${JSON.stringify(out)})
print(json.dumps({"durations": [f.info["duration"] for f in ImageSequence.Iterator(g)], "size": g.size}))
`) as { durations: number[]; size: number[] };
    // 1.5 s by default, 2 s + 1.5 s folded, and the end state at least 3 s; a caption strip under each.
    expect(gif).toEqual({ durations: [1500, 3500, 3000], size: [1200, 744] });
  });

  test("pair: two halves side by side under their labels; a folder with no frames is refused", () => {
    const dir = tmpDir();
    draw(dir, [["before.png", 800, 500, [240, 240, 240]], ["after.png", 800, 500, [20, 20, 20]]]);
    const r = run("pair", join(dir, "before.png"), join(dir, "after.png"), join(dir, "pair.png"), "--labels", "The menu", "Its printout");
    expect(r.json).toMatchObject({ width: 1612, height: 544 });
    const empty = join(dir, "none");
    mkdirSync(empty);
    const refused = run("gif", empty, join(dir, "x.gif"));
    expect([refused.status, refused.stderr.trim()]).toEqual([1, `pr_media: no .png frames in ${empty}`]);
  });
});
