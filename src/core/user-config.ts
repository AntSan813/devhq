import { existsSync, mkdirSync, readFileSync } from "fs";
import { basename, dirname, join } from "path";
import yaml from "js-yaml";
import { writeFileAtomically } from "./atomic-file";
import { normalizePreviewDomains } from "./chrome-protocol";
import { takeFileLock } from "./file-lock";
import { devhqDir } from "./paths";
import { setYamlValue, YamlEditError, type YamlScalar } from "./yaml-edit";
import { DevhqError } from "../ui";

const DEFAULT_USER_CONFIG_PATH = join(devhqDir(), "config.yaml");

/** Default base domain used when ~/.devhq/config.yaml is absent or doesn't
 *  set base_domain. RFC 6761-reserved and resolves to loopback in every
 *  major browser/OS, which is fine for single-machine dev but unreachable
 *  from other devices on the LAN — override via config to use a real
 *  domain (e.g. dev.example.com) or another reserved TLD (e.g. dev.test). */
export const DEFAULT_BASE_DOMAIN = "dev.localhost";

/** The free memory devhq keeps by default when it starts something (core/memory-gate.ts). */
export const DEFAULT_MIN_FREE_MEMORY_MB = 1024;

/** Default bind address for `devhq serve` / `devhq ui` when `--host` and config.yaml omit it. */
export const DEFAULT_SERVE_HOST = "127.0.0.1";

export type OrchestratorHarnessId = "claude" | "codex" | "pi" | "agy";

export const DEFAULT_ORCHESTRATOR_HARNESS: OrchestratorHarnessId = "claude";

const ORCHESTRATOR_HARNESSES = new Set<string>(["claude", "codex", "pi", "agy"]);

export interface UserConfig {
  /** Identifier used as the slug prefix for new tickets and shown in
   *  user-facing labels (help greeting, status messages). Default "devhq". */
  org: string;
  /** Suffix Caddy uses for addressable services:
   *  `<hostname>.<workspace-slug>.<base_domain>`. Default "dev.localhost". */
  base_domain: string;
  /**
   * If true, the merged-workspaces nudge (printed at the bottom of the help
   * banner and `svc ps`) is suppressed. Same intent as the DEVHQ_QUIET_NUDGES=1 env var; the env
   * var still wins so per-shell overrides still work.
   */
  quiet_nudges: boolean;
  /**
   * Whether a change from another device needs that device paired with
   * `devhq pair`. Off by default: on a home network you trust, any device
   * on it may make changes from devhq's page. The Host and Origin checks
   * hold either way, since they stop other web pages, not other devices.
   */
  require_pairing: boolean;
  /**
   * The free memory (MB, the kernel's MemAvailable) devhq keeps when it
   * starts services or an agent: below it, a start is refused unless forced
   * (core/memory-gate.ts). 0 turns the gate off.
   */
  min_free_memory_mb: number;
  /**
   * Phone previews (core/previews.ts, decision #38): a ticket's running
   * services reached from his phone at `<ticket>--<service>.<domain>`, on the
   * home network only. Off by default. Like require_pairing, it changes only
   * in this file: turning it on puts every ticket's running services on the
   * network, which no device's page may decide.
   */
  previews: boolean;
  /**
   * The domain previews are served under, with a wildcard DNS record
   * pointing `*.<domain>` at this machine and https through Cloudflare's
   * DNS. Empty: `<a-b-c-d>.sslip.io`, from this machine's LAN address, over
   * plain http.
   */
  preview_domain: string;
  /**
   * The port previews are served on, on this machine's LAN address. Null:
   * 443 with a domain, 8580 without (previews.ts DEFAULT_PREVIEW_PORT).
   * Kept as written, so previews.ts says when it isn't a port.
   */
  preview_port: number | null;
  /**
   * Bind address for `devhq serve` / `devhq ui` when `--host` is not passed
   * (default "127.0.0.1"). Set to "0.0.0.0" (or this box's LAN IP) on a
   * private home server so the Deck and Chrome Canvas bridge are reachable
   * from your laptop without SSH port forwarding. File-only, like
   * require_pairing and previews.
   */
  serve_host: string;
  /**
   * Domains another tool serves workspaces under (`dev.example.com`), unlike
   * preview_domain, which is devhq's own phone previews': a Chrome tab on one's
   * subdomain binds to the live session whose folder its first label names,
   * and may be annotated (chrome-protocol.ts isWorkspaceTabUrl). Normalized,
   * anything not a domain dropped (normalizePreviewDomains). File-only, like
   * require_pairing: it widens the pages the extension works on, which no
   * device's page may decide.
   */
  preview_domains: string[];
  /**
   * Additional local directories allowed for the Chrome Side Panel's read-only
   * file preview (`/chrome/file`). Empty by default — registered projects,
   * local workspaces, active session folders, and Canvas feedback remain
   * previewable automatically. File-only, like `preview_domains`, so no remote
   * page can widen local file access.
   */
  preview_roots: string[];
  /**
   * Coding-agent CLI harness used by `devhq orchestrator start` (default `"claude"`).
   * Accepts `"claude"`, `"codex"`, `"pi"`, or `"agy"`.
   */
  orchestrator_harness: OrchestratorHarnessId;
  /**
   * Optional model override passed to the orchestrator harness (empty = harness default).
   */
  orchestrator_model: string;
}

let _cached: UserConfig | null = null;
let _path = DEFAULT_USER_CONFIG_PATH;

export function setUserConfigPath(path: string): void {
  _path = path;
  _cached = null;
}

export function resetUserConfigPath(): void {
  _path = DEFAULT_USER_CONFIG_PATH;
  _cached = null;
}

/** Where the user-config is currently being read from. Mostly for the
 *  Settings UI to display the source-of-truth path. */
export function userConfigPath(): string {
  return _path;
}

export function loadUserConfig(): UserConfig {
  if (_cached) return _cached;
  _cached = readUserConfig(_path);
  return _cached;
}

/**
 * Keys an older devhq read from config.yaml, ignored now, so a file that
 * still has them reads as before: its rules and schedules (decision #44),
 * and the thresholds of the fuel check `devhq start` no longer makes.
 */
const RETIRED_KEYS = ["rules", "schedules", "fuel_warn_pct", "fuel_refuse_pct"] as const;

/** Which of them config.yaml still has, for doctor to say so; none when there is no file, or it doesn't read as a mapping. */
export function retiredSettings(): string[] {
  try {
    const raw = yaml.load(readFileSync(_path, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? RETIRED_KEYS.filter((k) => k in raw) : [];
  } catch {
    return [];
  }
}

/** Every setting's value when config.yaml doesn't set it, or sets it to something devhq can't use. */
const DEFAULTS: Readonly<UserConfig> = {
  org: "devhq",
  base_domain: DEFAULT_BASE_DOMAIN,
  quiet_nudges: false,
  require_pairing: false,
  min_free_memory_mb: DEFAULT_MIN_FREE_MEMORY_MB,
  previews: false,
  preview_domain: "",
  preview_port: null,
  serve_host: DEFAULT_SERVE_HOST,
  preview_domains: [],
  preview_roots: [],
  orchestrator_harness: DEFAULT_ORCHESTRATOR_HARNESS,
  orchestrator_model: "",
};

const defaults = (): UserConfig => ({ ...DEFAULTS, preview_domains: [], preview_roots: [] });

function readUserConfig(path: string): UserConfig {
  if (!existsSync(path)) return defaults();
  try {
    return parseUserConfig(yaml.load(readFileSync(path, "utf8")));
  } catch {
    return defaults();
  }
}

/** The settings a parsed config.yaml holds, each the default when missing or unusable. */
function parseUserConfig(parsed: unknown): UserConfig {
  const raw = parsed as
    | {
        org?: unknown;
        base_domain?: unknown;
        quiet_nudges?: unknown;
        require_pairing?: unknown;
        min_free_memory_mb?: unknown;
        previews?: unknown;
        preview_domain?: unknown;
        preview_port?: unknown;
        serve_host?: unknown;
        preview_domains?: unknown;
        preview_roots?: unknown;
        orchestrator_harness?: unknown;
        orchestrator_model?: unknown;
      }
    | null;
  const org = typeof raw?.org === "string" && raw.org.trim() ? sanitizeOrg(raw.org) : "devhq";
  const base_domain = typeof raw?.base_domain === "string" && raw.base_domain.trim()
    ? sanitizeBaseDomain(raw.base_domain)
    : DEFAULT_BASE_DOMAIN;
  const quiet_nudges = raw?.quiet_nudges === true;
  const require_pairing = raw?.require_pairing === true;
  const min_free_memory_mb = sanitizeMemoryMb(raw?.min_free_memory_mb);
  const previews = raw?.previews === true;
  // Kept as written: previews.ts says when it isn't a domain, rather than quietly serving sslip.io names instead.
  const preview_domain = typeof raw?.preview_domain === "string" ? raw.preview_domain.trim() : "";
  // Kept as written too; anything but a number is NaN, which previews.ts refuses.
  const preview_port = raw?.preview_port === undefined || raw.preview_port === null ? null : typeof raw.preview_port === "number" ? raw.preview_port : NaN;
  const serve_host = sanitizeServeHost(raw?.serve_host);
  const preview_domains = normalizePreviewDomains(raw?.preview_domains);
  const preview_roots = normalizePreviewRoots(raw?.preview_roots);
  const orchestrator_harness = sanitizeOrchestratorHarness(raw?.orchestrator_harness);
  const orchestrator_model = typeof raw?.orchestrator_model === "string" ? raw.orchestrator_model.trim() : "";
  return {
    org,
    base_domain,
    quiet_nudges,
    require_pairing,
    min_free_memory_mb,
    previews,
    preview_domain,
    preview_port,
    serve_host,
    preview_domains,
    preview_roots,
    orchestrator_harness,
    orchestrator_model,
  };
}

/** How long a save waits for another to finish with the file, which takes it a moment. */
const LOCK_WAIT_MS = 5_000;

/** The lock a save holds, beside the file: `~/.devhq/locks/config.yaml.lock`. */
const lockFileOf = (path: string): string => join(dirname(path), "locks", `${basename(path)}.lock`);

/**
 * Change ~/.devhq/config.yaml's text by `edit`: the one writer of the file.
 * Holding a lock, it reads the file afresh and hands the settings it holds to
 * `check` (which refuses by throwing), so a check sees the values the save
 * will change, not ones this process read earlier. `edit` changes only its
 * own lines (yaml-edit.ts setYamlValue), so his comments and keys devhq
 * doesn't know stay as written. The whole file is then written
 * atomically (atomic-file.ts): two saves at once each keep the other's
 * change, and a save that fails partway (a full disk) leaves the file as it
 * was; truncating it in place once left it empty, and require_pairing with
 * it. A file that isn't a mapping, or an edit that can't be made in place, is
 * refused, naming why, and nothing is written.
 */
function editUserConfigFile(edit: (text: string) => string, check?: (current: UserConfig) => void): void {
  const path = _path;
  mkdirSync(dirname(path), { recursive: true });
  const got = takeFileLock(lockFileOf(path), { waitMs: LOCK_WAIT_MS, what: "devhq config set" });
  if (!("held" in got)) {
    const by = got.heldBy;
    throw new DevhqError(`Another devhq is changing ${path}${by ? ` (\`${by.what ?? "devhq"}\`, pid ${by.pid})` : ""}, so this one left it alone.`, "CONFIG_BUSY", {
      hint: "Make the change again once that one has finished.",
    });
  }
  try {
    const before = existsSync(path) ? readFileSync(path, "utf8") : "";
    // Read as a mapping whether or not there is a check: a file that isn't one is refused, never written over.
    const current = parseUserConfig(mappingOf(path, before));
    check?.(current);
    let after: string;
    try {
      after = edit(before);
    } catch (err) {
      if (!(err instanceof YamlEditError)) throw err;
      throw new DevhqError(`devhq can't change ${path}: ${err.message}`, "CONFIG_NOT_EDITABLE", {
        hint: "Nothing was changed. Edit the file by hand, or fix what it says and try again.",
      });
    }
    if (after !== before) writeFileAtomically(path, after);
    _cached = null;
  } finally {
    got.held.release();
  }
}

/** The settings written as one line of config.yaml; list settings are only ever written by hand. */
type ScalarSetting = Exclude<keyof UserConfig, "preview_domains" | "preview_roots">;

/**
 * Change `updates`' fields of config.yaml, and nothing else in it. Each is
 * sanitized, and one set back to its default loses its line, so the file
 * holds only what he chose.
 */
export function saveUserConfig(updates: Partial<Pick<UserConfig, ScalarSetting>>, check?: (current: UserConfig) => void): UserConfig {
  const fields = Object.keys(SANITIZE) as ScalarSetting[];
  editUserConfigFile(
    (text) =>
      fields.reduce((t, k) => {
        if (updates[k] === undefined) return t;
        const value = (SANITIZE[k] as (v: unknown) => YamlScalar | null)(updates[k]);
        return setYamlValue(t, k, value === DEFAULTS[k] || value === null ? undefined : value);
      }, text),
    check,
  );
  _cached = readUserConfig(_path);
  return _cached;
}

/** config.yaml's text as a mapping: {} when empty; refused, rather than written over, when it isn't a mapping. */
function mappingOf(path: string, text: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = yaml.load(text);
  } catch {
    raw = "unparsable";
  }
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new DevhqError(`${path} isn't a mapping of settings devhq can read, so it left the file alone.`, "CONFIG_UNREADABLE", {
      hint: `Fix ${path} by hand, then make the change again.`,
    });
  }
  return raw as Record<string, unknown>;
}

/** What each setting is saved as, for a value given it. */
const SANITIZE: { readonly [K in ScalarSetting]: (v: UserConfig[K]) => UserConfig[K] } = {
  org: sanitizeOrg,
  base_domain: sanitizeBaseDomain,
  quiet_nudges: (v) => !!v,
  require_pairing: (v) => !!v,
  min_free_memory_mb: sanitizeMemoryMb,
  previews: (v) => !!v,
  preview_domain: (v) => v.trim(),
  preview_port: (v) => v,
  serve_host: sanitizeServeHost,
  orchestrator_harness: sanitizeOrchestratorHarness,
  orchestrator_model: (v) => v.trim(),
};

/** The settings devhq's pages and `devhq config set` may change: every one but require_pairing (decision #30), the previews', which put services on the network, serve_host, and preview_domains, which widens the pages the extension works on. */
export const EDITABLE_SETTINGS = ["org", "base_domain", "quiet_nudges", "min_free_memory_mb"] as const;
export type EditableSetting = (typeof EDITABLE_SETTINGS)[number];
export type SettingsEdit = Partial<Pick<UserConfig, EditableSetting>>;

/** Why require_pairing changes only in the file (decision #30), and how. */
export const PAIRING_SET_IN_FILE = {
  said: "require_pairing changes only in ~/.devhq/config.yaml, on this machine: devhq's pages and commands don't change who may change things.",
  how: "Edit ~/.devhq/config.yaml on this machine: require_pairing: true (or false), then restart devhq serve.",
};

/**
 * Check an edit of the settings, refusing the first value that isn't one,
 * naming its field: a value that would be saved as something else (an org
 * with capitals) is refused, never quietly changed.
 */
export function checkSettingsEdit(e: SettingsEdit): void {
  const refuse = (field: EditableSetting, message: string): never => {
    throw new DevhqError(message, "SETTING_INVALID", { field });
  };
  if (e.org !== undefined && !/^[a-z0-9-]+$/.test(e.org)) refuse("org", `org takes lowercase letters, digits and dashes, like devhq; not "${e.org}".`);
  if (e.base_domain !== undefined && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(e.base_domain)) {
    refuse("base_domain", `base_domain is a domain name, like dev.localhost; not "${e.base_domain}".`);
  }
  if (e.min_free_memory_mb !== undefined && !(Number.isInteger(e.min_free_memory_mb) && e.min_free_memory_mb >= 0)) {
    refuse("min_free_memory_mb", "min_free_memory_mb is a whole number of MB, 0 or more (0 turns the gate off).");
  }
}

/**
 * Restrict to lowercase alphanumeric + dash. Slugs need to be safe in URLs,
 * filenames, and shell args. We don't auto-correct silently — invalid chars
 * are stripped, and an empty result falls back to "devhq".
 */
export function sanitizeOrg(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9-]/g, "");
  return cleaned || "devhq";
}

/**
 * Lowercase, strip anything that's not a domain-label char or dot. Result
 * goes straight into Caddyfile hostnames, so we keep it conservative — a
 * fully-stripped value falls back to the default rather than emitting an
 * empty hostname that Caddy would reject loudly.
 */
export function sanitizeBaseDomain(raw: string): string {
  const cleaned = raw.toLowerCase().trim().replace(/[^a-z0-9.-]/g, "");
  return cleaned || DEFAULT_BASE_DOMAIN;
}

/** A whole number of MB, 0 or more; anything else is the default, since a threshold misread must not turn the gate off. */
export function sanitizeMemoryMb(raw: unknown): number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : DEFAULT_MIN_FREE_MEMORY_MB;
}

/** A bind address (`127.0.0.1`, `0.0.0.0`, `localhost`, `::1`, `::`, or an IP literal). Falls back to 127.0.0.1. */
export function sanitizeServeHost(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_SERVE_HOST;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === "localhost" || cleaned === "0.0.0.0" || cleaned === "::" || cleaned === "::1") return cleaned;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(cleaned)) {
    const octets = cleaned.split(".").map(Number);
    if (octets.every((n) => n >= 0 && n <= 255)) return cleaned;
  }
  if (/^[0-9a-f:]+$/.test(cleaned) && cleaned.includes(":")) return cleaned;
  return DEFAULT_SERVE_HOST;
}

/** Normalize opt-in `preview_roots` from config.yaml: non-empty string paths, deduplicated. */
export function normalizePreviewRoots(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

/** Validate `orchestrator_harness`; falls back to `"claude"`. */
export function sanitizeOrchestratorHarness(raw: unknown): OrchestratorHarnessId {
  if (typeof raw !== "string") return DEFAULT_ORCHESTRATOR_HARNESS;
  const cleaned = raw.trim().toLowerCase();
  return ORCHESTRATOR_HARNESSES.has(cleaned) ? (cleaned as OrchestratorHarnessId) : DEFAULT_ORCHESTRATOR_HARNESS;
}
