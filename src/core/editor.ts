import { spawnSync } from "child_process";
import { readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { DevhqError } from "../ui";

/**
 * Open `text` in $VISUAL or $EDITOR (default vi) and return what was saved,
 * with the temp file's path, which is left for the caller to point at or
 * ignore. The editor runs through the shell, as git runs it, so the variable
 * may carry arguments (`code --wait`).
 *
 * `stdout: "stderr"` sends the editor's output to stderr, for a command whose
 * stdout is promised to one JSON line.
 */
export function editInEditor(
  text: string,
  fileName: string,
  opts: { stdout?: "stdout" | "stderr" } = {},
): { path: string; text: string } {
  const editor = process.env.VISUAL || process.env.EDITOR || "vi";
  const path = join(tmpdir(), `devhq-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${fileName}`);
  writeFileSync(path, text);
  const result = spawnSync("sh", ["-c", `${editor} "$1"`, "sh", path], {
    stdio: ["inherit", opts.stdout === "stderr" ? 2 : "inherit", "inherit"],
  });
  if (result.status !== 0) {
    throw new DevhqError(`Editor (${editor}) exited with code ${result.status}; nothing changed.`, "EDITOR_FAILED");
  }
  return { path, text: readFileSync(path, "utf8") };
}
