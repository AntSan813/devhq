import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname } from "path";
import { parseArgs } from "../core/args";
import { humanOut, withJsonErrors } from "../core/cli-json";
import { readCursors, HOME_CURSOR } from "../daemon/supervisor";
import { DISABLE_LINE, ENABLE_LINE, RESTART_LINE, UNIT_NAME, lingers, renderUnit, unitState, unitTemplate, unitValues } from "../daemon/unit";
import { DevhqError, dim, icons, timeSince } from "../ui";

/**
 * `devhq watch install|uninstall|status` (and `devhq serve install|uninstall|status`):
 * manages the devhq user unit, which runs `devhq serve`. These subcommands write,
 * remove and read files and print the systemctl lines for the developer to run rather
 * than invoking systemctl themselves.
 */

const usageOf = (sub: string, what: string) => `Usage: devhq watch ${sub} [--json]

  ${what}
  This command never runs systemctl: it prints the line to run.`;

const INSTALL_USAGE = usageOf(
  "install",
  `Write the devhq user unit to ~/.config/systemd/user/devhq.service. It runs
  this devhq's \`devhq serve\` with bun's and Herdr's folders on its PATH.
  Run it again after moving devhq or hc, to update the file.`,
);
const UNINSTALL_USAGE = usageOf(
  "uninstall",
  `Remove the devhq user unit. It refuses while systemd has the unit
  enabled, since systemctl can't disable a unit whose file is gone.`,
);
const STATUS_USAGE = usageOf(
  "status",
  `Whether the devhq user unit is installed, current and enabled, and when
  a watcher under this home last heard from Herdr.`,
);

function parse(args: string[], usage: string): boolean | null {
  const { flags } = parseArgs(args, { json: "boolean", help: { kind: "boolean", alias: "h" } }, usage, 0);
  if (flags.help) {
    console.log(usage);
    return null;
  }
  return flags.json === true;
}

const printJson = (value: Record<string, unknown>) => console.log(JSON.stringify({ ok: true, ...value }));

export async function install(args: string[]): Promise<void> {
  const json = parse(args, INSTALL_USAGE);
  if (json === null) return;
  await withJsonErrors(json, () => {
    const { values, hcFound } = unitValues();
    const text = renderUnit(unitTemplate(), values);
    const before = unitState(text);
    const change = before.current ? "unchanged" : before.installed ? "updated" : "written";
    if (change !== "unchanged") {
      mkdirSync(dirname(before.path), { recursive: true });
      writeFileSync(before.path, text);
    }
    const linger = lingers();
    // An enabled unit is already running the old file: systemd needs telling, and enable --now wouldn't restart it.
    const run = before.enabled && change === "updated" ? RESTART_LINE : ENABLE_LINE;
    if (json) printJson({ path: before.path, change, hcFound, run, lingers: linger });
    const say = humanOut(json);
    const verb = { written: "Wrote", updated: "Updated", unchanged: "Already current:" }[change];
    say(`${icons.check} ${verb} ${before.path}`);
    say(dim(`  It runs ${values.devhq} serve, for the data in ${values.home}.`));
    if (!hcFound) say(`${icons.warn} Herdr's command hc isn't on this PATH, so the unit's PATH lacks it: the watcher will retry until Herdr answers.`);
    say("");
    say(run === RESTART_LINE ? "systemd has the old file running. To run this one, run:" : "To start it now and at every login, run:");
    say(`  ${run}`);
    if (linger === false) say(dim(`To keep it running while you're logged out: loginctl enable-linger`));
  });
}

export async function uninstall(args: string[]): Promise<void> {
  const json = parse(args, UNINSTALL_USAGE);
  if (json === null) return;
  await withJsonErrors(json, () => {
    const state = unitState("");
    if (state.enabled) {
      throw new DevhqError("systemd has the devhq unit enabled.", "UNIT_ENABLED", {
        hint: `Run ${DISABLE_LINE} first, then devhq watch uninstall again.`,
      });
    }
    if (state.installed) rmSync(state.path);
    if (json) printJson({ path: state.path, removed: state.installed });
    humanOut(json)(
      state.installed ? `${icons.check} Removed ${state.path}` : `${icons.dot} ${state.path} ${dim("isn't there: nothing to remove")}`,
    );
  });
}

export async function status(args: string[]): Promise<void> {
  const json = parse(args, STATUS_USAGE);
  if (json === null) return;
  await withJsonErrors(json, () => {
    const unit = unitState(renderUnit(unitTemplate(), unitValues().values));
    const cursor = readCursors()[HOME_CURSOR] ?? null;
    if (json) printJson({ unit, cursor });
    const say = humanOut(json);
    if (!unit.installed) say(`${icons.dot} The devhq unit isn't installed. ${dim("devhq watch install writes it.")}`);
    else {
      say(`${icons.check} The devhq unit is at ${unit.path}`);
      say(unit.current ? dim("  It is what devhq watch install writes now.") : `${icons.warn} It differs from what devhq watch install writes now: run that to update it.`);
      say(unit.enabled ? dim("  systemd starts it at login.") : `${icons.dot} It isn't enabled: ${ENABLE_LINE}`);
    }
    say(
      cursor
        ? `${icons.dot} A watcher last heard from Herdr ${timeSince(cursor.at)} (seq ${cursor.seq}).`
        : `${icons.dot} No watcher has followed Herdr under this home yet.`,
    );
    say(dim("  Whether systemd runs it now: systemctl --user status devhq"));
  });
}

export const DEVHQ_UNIT_NAME = UNIT_NAME;

export interface LoadedUnitInfo {
  fragmentPath: string;
  dropInPaths: string[];
  execStartPath: string | null;
  execStartArgv: string | null;
  activeState: string;
  devhqHome: string | null;
  environmentFiles: string[];
}

function unitOwnsBin(unitText: string, binPath: string): boolean {
  const execLines = unitText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("ExecStart="));
  return execLines.some(
    (line) => line === `ExecStart="${binPath}" serve` || line === `ExecStart=${binPath} serve`,
  );
}

function extractDevhqHomeFromEnvLine(envVal: string): string | null {
  const quoted = /(?:^|\s)"DEVHQ_HOME=([^"]+)"(?:\s|$)/.exec(envVal);
  if (quoted) return quoted[1];
  const bare = /(?:^|\s)DEVHQ_HOME=(\S+)(?:\s|$)/.exec(envVal);
  return bare ? bare[1] : null;
}

function extractDevhqHomeFromUnitFile(unitText: string): string | null {
  for (const raw of unitText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("Environment=")) continue;
    const val = line.slice("Environment=".length);
    const found = extractDevhqHomeFromEnvLine(val);
    if (found) return found;
  }
  return null;
}

/**
 * Parse `systemctl --user show -p FragmentPath,DropInPaths,ExecStart,ActiveState,Environment,EnvironmentFiles devhq.service`.
 * Reads the real user systemd manager's loaded unit rather than trusting `$DEVHQ_HOME`.
 */
export function parseSystemdShow(stdout: string): LoadedUnitInfo {
  let fragmentPath = "";
  let dropInPaths: string[] = [];
  let execStartPath: string | null = null;
  let execStartArgv: string | null = null;
  let activeState = "";
  let devhqHome: string | null = null;
  let environmentFiles: string[] = [];

  for (const raw of stdout.split(/\r?\n/)) {
    const eq = raw.indexOf("=");
    if (eq === -1) continue;
    const key = raw.slice(0, eq).trim();
    const val = raw.slice(eq + 1).trim();
    if (key === "FragmentPath") {
      fragmentPath = val;
    } else if (key === "DropInPaths" && val) {
      dropInPaths = val.split(/\s+/).filter(Boolean);
    } else if (key === "ActiveState") {
      activeState = val;
    } else if (key === "ExecStart") {
      const pMatch = /\bpath=([^;]+?)\s*;/.exec(val);
      const aMatch = /\bargv\[\]=([^;]+?)\s*;/.exec(val);
      if (pMatch) execStartPath = pMatch[1].trim();
      if (aMatch) execStartArgv = aMatch[1].trim();
    } else if (key === "Environment" && val) {
      devhqHome = extractDevhqHomeFromEnvLine(val) ?? devhqHome;
    } else if (key === "EnvironmentFiles" && val) {
      environmentFiles = val.split(/\s+/).filter(Boolean);
    }
  }

  if (!devhqHome && fragmentPath && existsSync(fragmentPath)) {
    try {
      devhqHome = extractDevhqHomeFromUnitFile(readFileSync(fragmentPath, "utf8"));
    } catch {
      // Leave null if unreadable.
    }
  }

  return { fragmentPath, dropInPaths, execStartPath, execStartArgv, activeState, devhqHome, environmentFiles };
}

/**
 * True when systemd drop-ins (either loaded or waiting on disk in `<unit>.d/*.conf`)
 * or `EnvironmentFile=` directives could override `ExecStart` or `DEVHQ_HOME`.
 */
export function hasExternalUnitOverrides(info: LoadedUnitInfo): boolean {
  if (info.dropInPaths.length > 0 || info.environmentFiles.length > 0) return true;
  if (info.fragmentPath) {
    const dropInDir = `${info.fragmentPath}.d`;
    if (existsSync(dropInDir)) {
      try {
        if (readdirSync(dropInDir).some((f) => f.endsWith(".conf"))) return true;
      } catch {
        return true;
      }
    }
    try {
      const text = readFileSync(info.fragmentPath, "utf8");
      if (/^\s*EnvironmentFile=/m.test(text)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * True ONLY when systemd's actually loaded `devhq.service` (both its live
 * `ExecStart` property and the exact `ExecStart=` line in its `FragmentPath`
 * file on disk) runs `binPath serve`.
 */
export function loadedUnitOwnsBin(info: LoadedUnitInfo, binPath: string): boolean {
  if (!info.fragmentPath || !existsSync(info.fragmentPath)) return false;
  if (info.execStartPath !== binPath || info.execStartArgv !== `${binPath} serve`) return false;
  try {
    return unitOwnsBin(readFileSync(info.fragmentPath, "utf8"), binPath);
  } catch {
    return false;
  }
}

/**
 * Refresh the loaded `FragmentPath` unit file on disk if its template changed,
 * preserving the unit's own `DEVHQ_HOME` (falling back to the account's OS
 * `homedir()`, NEVER the upgrader process's `$DEVHQ_HOME`). Only operates when
 * `loadedUnitOwnsBin` is true and there are no external overrides.
 */
export function refreshLoadedUnit(info: LoadedUnitInfo, binPath: string): boolean {
  if (!loadedUnitOwnsBin(info, binPath) || hasExternalUnitOverrides(info)) return false;
  try {
    const existing = readFileSync(info.fragmentPath, "utf8");
    const { values } = unitValues();
    const expected = renderUnit(unitTemplate(), {
      ...values,
      devhq: binPath,
      home: info.devhqHome ?? homedir(),
    });
    if (expected !== existing) {
      writeFileSync(info.fragmentPath, expected);
      return true;
    }
  } catch {
    // Leave existing unit file untouched if rendering fails.
  }
  return false;
}
