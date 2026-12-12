/**
 * The devhq user unit (templates/systemd/devhq.service): a systemd user
 * service that runs `devhq serve`. The unit commands (`devhq watch|serve
 * install|uninstall|status`) write, remove and read files and print systemctl
 * lines rather than running systemctl themselves; `install.sh` and `devhq
 * upgrade` invoke systemctl only for a unit whose ExecStart owns that install.
 *
 * Everything lives under devhq's home (DEVHQ_HOME, else HOME), so a scratch
 * home gets its own unit that systemd never sees.
 */
import { existsSync, lstatSync, readFileSync } from "fs";
import { userInfo } from "os";
import { dirname, join, resolve } from "path";
import { homeDir } from "../core/paths";
import { DevhqError } from "../ui";

export const UNIT_NAME = "devhq.service";
const TEMPLATE = resolve(import.meta.dir, "../../templates/systemd", UNIT_NAME);
const REPO_ROOT = resolve(import.meta.dir, "../..");
const SYSTEM_PATH = ["/usr/local/bin", "/usr/bin", "/bin"];

/** What systemctl lines to run; printed, never run. */
export const ENABLE_LINE = "systemctl --user daemon-reload && systemctl --user enable --now devhq";
export const DISABLE_LINE = "systemctl --user disable --now devhq";
export const RESTART_LINE = "systemctl --user daemon-reload && systemctl --user restart devhq";

function userUnitDir(home = homeDir()): string {
  return join(home, ".config", "systemd", "user");
}

export function unitPath(home = homeDir()): string {
  return join(userUnitDir(home), UNIT_NAME);
}

/** Where `systemctl --user enable` puts its link: the file that says the unit starts at login. */
export function enabledLink(home = homeDir()): string {
  return join(userUnitDir(home), "default.target.wants", UNIT_NAME);
}

export interface UnitValues {
  /** This devhq's own launcher. */
  devhq: string;
  /** bun's folder, hc's, then the system's. */
  path: string;
  /** devhq's home: where the watcher finds the ledger. */
  home: string;
}

/** The values for this devhq, from where it runs now, and whether hc was on the PATH to put in. */
export function unitValues(): { values: UnitValues; hcFound: boolean } {
  const hc = Bun.which("hc", { PATH: process.env.PATH ?? "" });
  const dirs = [dirname(process.execPath), ...(hc ? [dirname(hc)] : []), ...SYSTEM_PATH];
  return {
    values: { devhq: join(REPO_ROOT, "bin", "devhq"), path: [...new Set(dirs)].join(":"), home: homeDir() },
    hcFound: hc !== null,
  };
}

// Inside a quoted unit-file word these would be escapes, specifiers or variables; no real path has them.
const UNQUOTABLE = /["\\$%\n\r\t]/;

/** The template with each {{name}} filled. Refuses a value systemd would read as something else. */
export function renderUnit(template: string, values: UnitValues): string {
  for (const [name, value] of Object.entries(values)) {
    if (UNQUOTABLE.test(value)) {
      throw new DevhqError(`Can't write ${name} "${value}" into a systemd unit: it holds a quote, backslash, $, % or a line break.`, "UNIT_UNQUOTABLE");
    }
  }
  return template.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => {
    if (!(name in values)) throw new DevhqError(`The unit template asks for {{${name}}}, which devhq doesn't fill.`, "UNIT_TEMPLATE");
    return values[name as keyof UnitValues];
  });
}

export function unitTemplate(): string {
  return readFileSync(TEMPLATE, "utf8");
}

export interface UnitState {
  path: string;
  installed: boolean;
  /** Whether the file is what install would write now. */
  current: boolean;
  /** Whether systemctl --user enable linked it to start at login. */
  enabled: boolean;
}

export function unitState(expected: string, home = homeDir()): UnitState {
  const path = unitPath(home);
  const installed = existsSync(path);
  let enabled = true;
  try {
    // lstat: the link counts even when it points nowhere, as it does to systemctl.
    lstatSync(enabledLink(home));
  } catch {
    enabled = false;
  }
  return { path, installed, current: installed && readFileSync(path, "utf8") === expected, enabled };
}

/** Whether systemd keeps this user's services running while they're logged out, or null when this machine can't say. */
export function lingers(user = userInfo().username): boolean | null {
  if (!existsSync("/var/lib/systemd")) return null;
  return existsSync(join("/var/lib/systemd/linger", user));
}
