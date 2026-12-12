/**
 * Preloaded before every test file (bunfig.toml), after tests/home.ts has
 * given the run a home of its own. It keeps the run away from the
 * developer's own tools:
 *
 * - The stand-in executables go first on PATH, so nothing in the suite can
 *   reach the real claude, codex, pi, agy, hc, gh, tmux or trufflehog (which
 *   devhq's pre-commit hook runs). Bun.spawn hands a child spawned without
 *   `env` the environment this process started with (child_process too,
 *   before bun 1.4), so it is the explicit env that carries this PATH: tests
 *   pass `{ ...process.env, … }` to the devhqs they run, and devhq's own
 *   default tmux, gh and `which` calls pass `env: process.env`.
 */
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { standinPath } from "./standins";

const standins = mkdtempSync(join(tmpdir(), "devhq-standins-"));
process.env.PATH = standinPath();
process.env.DEVHQ_STANDIN_DIR = standins;
process.on("exit", () => rmSync(standins, { recursive: true, force: true }));
