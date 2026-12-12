/**
 * A service's install and setup steps (devloop §19), and what the workspace
 * keeps of them in `<state>/setup.json`:
 *
 *   install: bun install                 # or { run: bun install, inputs: [bun.lock, package.json] }
 *   setup: bun run migrate               # once it is up, on its first start
 *
 * `svc start` runs install before a service starts only when its inputs
 * changed since the last install that succeeded: the install command and
 * the files it reads (its lockfiles and manifests), hashed. It runs setup once
 * the service is up on its first start, that is while no setup has succeeded
 * in this workspace. Both are recorded, failures too, so a failed step runs
 * again next time. `svc setup` runs them on demand.
 */
import { createHash } from "crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { DevhqError } from "../ui";

export interface InstallSpec {
  run: string;
  /** Files, relative to the service's path, whose change means install again. Null: the known lockfiles and manifests there. */
  inputs: string[] | null;
}

/** What a package manager reads, so a change to any means its install is stale. */
export const DEFAULT_INSTALL_INPUTS = [
  "package.json",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "requirements.txt",
  "pyproject.toml",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "Gemfile",
  "Gemfile.lock",
  "go.mod",
  "go.sum",
  "Cargo.lock",
  "composer.json",
  "composer.lock",
] as const;

export function parseInstall(raw: unknown, service: string, configPath: string): InstallSpec {
  const refuse = (what: string): never => {
    throw new DevhqError(`services.${service}.install ${what}`, "CONFIG_INVALID", {
      why:
        "install is a command (`install: bun install`), or `{ run: <command>, inputs: [<file>, …] }` " +
        "naming the files, relative to the service's path, whose change means it runs again.",
      hint: `Edit ${configPath}: services.${service}.install.`,
    });
  };
  if (typeof raw === "string") return raw.trim() ? { run: raw, inputs: null } : refuse("is empty.");
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) refuse("must be a command or a mapping with run.");
  const block = raw as Record<string, unknown>;
  for (const key of Object.keys(block)) if (key !== "run" && key !== "inputs") refuse(`has an unknown key: ${key}.`);
  if (typeof block.run !== "string" || !block.run.trim()) refuse("needs run: the command.");
  if (block.inputs !== undefined && !(Array.isArray(block.inputs) && block.inputs.every((i) => typeof i === "string" && i.trim()))) {
    refuse("inputs must be a list of file paths.");
  }
  return { run: block.run as string, inputs: (block.inputs as string[] | undefined) ?? null };
}

/** The files whose content decides whether install is stale: those declared, else the known ones present. */
export function installInputs(svcDir: string, spec: InstallSpec): string[] {
  return spec.inputs ?? DEFAULT_INSTALL_INPUTS.filter((f) => existsSync(join(svcDir, f)));
}

/**
 * What an install was run against: the command as it runs and each input's
 * content (a missing one is part of the answer too). Equal hashes, nothing
 * to install.
 */
export function installHash(svcDir: string, command: string, inputs: readonly string[]): string {
  const h = createHash("sha256").update(command).update("\0");
  for (const file of [...inputs].sort()) {
    h.update(file).update("\0");
    const path = resolve(svcDir, file);
    h.update(existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "missing").update("\0");
  }
  return h.digest("hex");
}

// ── The record ──────────────────────────────────────────────────────────────

export interface StepRecord {
  at: number;
  ok: boolean;
  /** Exit code; null when it couldn't run or was killed. */
  code: number | null;
  /** install only: the inputs it ran against. */
  hash?: string;
}

export interface SetupRecord {
  install?: StepRecord;
  setup?: StepRecord;
}

const recordPath = (state: string) => join(state, "setup.json");

/** Every service's record in the workspace whose state folder is `state`; {} when there is none or it is unreadable. */
export function readSetupRecords(state: string): Record<string, SetupRecord> {
  try {
    const parsed = JSON.parse(readFileSync(recordPath(state), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Keep one step's outcome, written whole so a crash mid-write leaves the old record. */
export function recordStep(state: string, service: string, step: keyof SetupRecord, rec: StepRecord): void {
  const all = readSetupRecords(state);
  all[service] = { ...all[service], [step]: rec };
  mkdirSync(state, { recursive: true });
  const tmp = `${recordPath(state)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n");
  renameSync(tmp, recordPath(state));
}

/** Install again unless the last one succeeded against these inputs. */
export const installStale = (rec: SetupRecord | undefined, hash: string): boolean => !(rec?.install?.ok && rec.install.hash === hash);

/** Setup on start until one has succeeded here. */
export const setupPending = (rec: SetupRecord | undefined): boolean => !rec?.setup?.ok;

// ── Running a step ──────────────────────────────────────────────────────────

/** Where a service's install and setup output goes, each run under a heading, so a failure can be read back. */
export const setupLogPath = (logFile: string): string => logFile.replace(/\.log$/, ".setup.log");

/**
 * Run a step's command to the end in `cwd`, its output (stdout and stderr as
 * they interleave) appended to `log` under a heading. Its exit code, or null
 * when it couldn't run or was killed.
 */
export function runStep(step: keyof SetupRecord, command: string, cwd: string, env: Record<string, string>, log: string, at = Date.now()): number | null {
  appendFileSync(log, `── ${step}: ${command} (${new Date(at).toISOString()}) ──\n`);
  const fd = openSync(log, "a");
  try {
    const result = Bun.spawnSync(["bash", "-c", command], { cwd, env: { ...process.env, ...env }, stdin: "ignore", stdout: fd, stderr: fd });
    return result.exitCode;
  } catch (err) {
    appendFileSync(log, `couldn't run: ${err instanceof Error ? err.message : String(err)}\n`);
    return null;
  } finally {
    closeSync(fd);
  }
}
