/**
 * Settings at /settings/<tab> (ui-spec 2.8): a page with tabs, not a
 * dialog. config (~/.devhq/config.yaml's settings), projects (list, add,
 * archive), devices (only while pairing is required), doctor (each check
 * passed, failed with its fix, or unknown), logs (devhq's own), and stats.
 *
 * Every change is a form post to a verb and a redirect back to its tab
 * (F1): config.set, project.add, project.archive, project.unarchive,
 * device.revoke, which asks twice (N3), as Stop does. With scripts on,
 * Config saves as he edits (data-autosave, devhq.js): the same post,
 * answered as JSON, its state said at the form's head.
 * A project's name, repo folder and files, under its row's Edit, and the
 * agent primer template (his copy of it), are edited on Projects' own
 * pages (web/project-files.ts).
 * require_pairing is never changed here (decision #30): these pages can't
 * change who may change things. Config doesn't show it either; it is set
 * in config.yaml alone, and Devices says whether pairing is required.
 * Pure: a view in, HTML out.
 */
import type { ExtensionBuildInfo } from "../core/chrome-extension-pkg";
import type { Device } from "../core/devices";
import { fixParts, type CheckResult, type CheckState } from "../core/doctor";
import type { LogEntry, LogLevel } from "../core/logger";
import { projectChartHref } from "../core/sea-snapshot";
import type { StatsRange, StatsResponse } from "../core/stats";
import { DEFAULT_VIEW } from "../core/views";
import { formatWhen } from "../core/when";
import { EDITABLE_SETTINGS, PAIRING_SET_IN_FILE, type EditableSetting, type UserConfig } from "../core/user-config";
import { chartAddress } from "./chart";
import { REVOKE_ARMED } from "./confirm";
import { html, raw, type Html } from "./html";
import { autofocusIf, notSavedSaid, ROUTE_ORDER, statusHeading, tilde, typedSpans, when } from "./parts";
import type { TicketStatus } from "../core/tickets";
import { bannersRegion, page } from "./shell";
import type { Frame } from "./view";

export const SETTINGS_TABS = ["config", "projects", "chrome", "devices", "doctor", "logs", "stats"] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

const TAB_LABEL: Readonly<Record<SettingsTab, string>> = {
  config: "Config",
  projects: "Projects",
  chrome: "Chrome",
  devices: "Devices",
  doctor: "Doctor",
  logs: "Logs",
  stats: "Stats",
};

export const isSettingsTab = (t: string): t is SettingsTab => (SETTINGS_TABS as readonly string[]).includes(t);

export interface SettingsProject {
  name: string;
  repo: string;
  present: boolean;
  archived: boolean;
  workspaces: number;
}

/** What each tab shows. Doctor's checks are null until doctor has answered once. */
export type SettingsBody =
  | { tab: "config"; config: UserConfig; path: string }
  | { tab: "projects"; projects: SettingsProject[] }
  | { tab: "chrome"; build: ExtensionBuildInfo | null; host: string; port: string; token: string | null }
  | { tab: "devices"; devices: Device[]; requirePairing: boolean }
  | { tab: "doctor"; checks: CheckResult[] | null }
  | { tab: "logs"; entries: LogEntry[]; level: LogLevel | null }
  | { tab: "stats"; stats: StatsResponse; range: StatsRange };

export interface SettingsView {
  body: SettingsBody;
  frame: Frame;
  /** Devices is a tab only while pairing is required. */
  requirePairing: boolean;
  now: number;
  /** What the redirect after a change says (F1). */
  done: { what: SettingsDone; name: string | null } | null;
  /** Why a change was refused, and the field it was about, so it is said beside it (A7). */
  refused: { why: string; field: string | null } | null;
  /** Revoke's first press came without the script (N3): the device, the token for the second, how long it has left. */
  armed: { id: number; token: string; ms: number } | null;
}

export const SETTINGS_DONE = ["saved", "unchanged", "added", "archived", "unarchived", "revoked"] as const;
export type SettingsDone = (typeof SETTINGS_DONE)[number];

const DONE_SAID: Readonly<Record<SettingsDone, (name: string | null) => string>> = {
  saved: () => "Saved. devhq reads it from now on.",
  unchanged: () => "Nothing changed: each setting was already so.",
  added: (n) => `Registered ${n}.`,
  archived: (n) => `Archived ${n}. Its workspaces and tickets are kept.`,
  unarchived: (n) => `${n} is back.`,
  revoked: (n) => `Revoked ${n}. It can read, and no longer change anything.`,
};

export const settingsPath = (tab: SettingsTab): string => `/settings/${tab}`;

/** A time inside a sentence: "Wed 12:32", on one line (the time column's stacked weekday is for columns, R8). */
const inline = (at: number, now: number): Html => html`<time datetime="${new Date(at).toISOString()}">${formatWhen(at, now)}</time>`;

const tabsOf = (requirePairing: boolean): SettingsTab[] => SETTINGS_TABS.filter((t) => t !== "devices" || requirePairing);

/** A control that changes something, or "Pair this device" where this device can't (1.4). */
const changing = (v: SettingsView, control: Html): Html => (v.frame.canChange ? control : html`<a class="btn ghost sm" href="/pair">Pair this device</a>`);

/** The error beside a field (A7), when the refusal was about it. */
const errorFor = (v: SettingsView, field: string): Html | null =>
  v.refused?.field === field ? html`<p class="field-error" id="err-${field}">${v.refused.why}</p>` : null;

const focusIf = (v: SettingsView, field: string): Html | "" => autofocusIf(v.refused?.field === field);

const isEditable = (field: string): field is EditableSetting => (EDITABLE_SETTINGS as readonly string[]).includes(field);

/** A refused field as the toast names it (notSavedSaid): one of those `tab` says a refusal beside, else null. */
function refusedWord(tab: SettingsTab, field: string): string | null {
  if (tab === "projects") return field === "source" ? "the git URL or path" : null;
  if (tab !== "config" || !isEditable(field)) return null;
  const label = FIELD_LABEL[field];
  return `the ${label[0].toLowerCase()}${label.slice(1)}`;
}

// ── config ──────────────────────────────────────────────────────────────────

/** Each setting by what it does; its key, which config.yaml and `devhq config set` use, is said quietly beside it. */
const FIELD_LABEL: Readonly<Record<EditableSetting, string>> = {
  org: "Ticket prefix",
  base_domain: "Service base domain",
  quiet_nudges: "Hide merged workspace nudges",
  min_free_memory_mb: "Minimum free memory (MB)",
};

const fieldLabel = (k: EditableSetting): Html => html`<label for="f-${k}">${FIELD_LABEL[k]} <span class="typed field-key">${k}</span></label>`;

/** One line of help per setting; org's example is its own value (S8). */
const FIELD_HELP: Readonly<Record<EditableSetting, (c: UserConfig) => string>> = {
  org: (c) => `The prefix of new tickets' slugs, like ${c.org}-12.`,
  base_domain: () => "The domain services are routed under: <service>.<workspace>.<this>.",
  quiet_nudges: () => "Hide the nudge about merged workspaces in devhq help and svc ps.",
  min_free_memory_mb: () => "The free memory a start keeps. 0 turns the check off.",
};

function configField(v: SettingsView, c: UserConfig, k: EditableSetting): Html {
  const describedBy = raw(` aria-describedby="help-${k}${v.refused?.field === k ? ` err-${k}` : ""}"`);
  const help = html`<p class="field-help" id="help-${k}">${FIELD_HELP[k](c)}</p>`;
  if (k === "quiet_nudges") {
    return html`<div class="field check"><input type="checkbox" id="f-${k}" name="${k}" value="true"${c.quiet_nudges ? raw(" checked") : ""}${describedBy}${focusIf(v, k)}>${fieldLabel(k)}${help}${errorFor(v, k)}</div>`;
  }
  // Saving base_domain rewrites the Caddyfile, reloads Caddy and changes the names this page is served at, so autosave
  // (devhq.js) saves it as he leaves it, never at a pause in typing a name half typed.
  const saveOn = k === "base_domain" ? raw(' data-save-on="leave"') : "";
  const input =
    k === "min_free_memory_mb"
      ? html`<input type="number" inputmode="numeric" min="0" step="1" required id="f-${k}" name="${k}" value="${String(c[k])}"${describedBy}${focusIf(v, k)}>`
      : html`<input type="text" id="f-${k}" name="${k}" value="${String(c[k])}" spellcheck="false" autocapitalize="off" required${describedBy}${saveOn}${focusIf(v, k)}>`;
  return html`<div class="field">${fieldLabel(k)}${input}${help}${errorFor(v, k)}</div>`;
}

function configTab(v: SettingsView, b: Extract<SettingsBody, { tab: "config" }>): Html {
  const c = b.config;
  return html`<section class="sec" aria-labelledby="h-config">
  <div class="sec-h"><h2 id="h-config">Config</h2><p>From <span class="typed">${tilde(b.path)}</span>.</p></div>
  <form method="post" action="/settings/config" class="pad settings-form"${v.frame.canChange ? raw(" data-autosave") : ""}>
    ${
      // True only with scripts on, which show it; with them off, Save saves.
      v.frame.canChange &&
      html`<div class="save-row" hidden><p class="field-help">Changes save automatically.</p><span class="save-state" data-save-state role="status" aria-live="polite"></span></div>`
    }
    ${EDITABLE_SETTINGS.map((k) => configField(v, c, k))}
    <div>${changing(v, html`<button type="submit" class="btn">Save</button>`)}</div>
  </form>
</section>`;
}

// ── projects ────────────────────────────────────────────────────────────────

function projectRow(v: SettingsView, p: SettingsProject): Html {
  const move = p.archived
    ? html`<form method="post" action="/settings/projects/${encodeURIComponent(p.name)}/unarchive"><button type="submit" class="btn ghost sm">Bring back</button></form>`
    : html`<form method="post" action="/settings/projects/${encodeURIComponent(p.name)}/archive"><button type="submit" class="btn ghost sm">Archive</button></form>`;
  // Its name, repo folder and files, on its own page (web/project-files.ts): there when its repo isn't too, to point it at where the repo went.
  const edit = !p.archived && html`<a class="btn ghost sm" href="/settings/projects/${encodeURIComponent(p.name)}">Edit<span class="sr"> ${p.name}</span></a>`;
  const workspaces = p.workspaces === 1 ? "1 workspace" : `${p.workspaces} workspaces`;
  return html`<li class="srow"><div><b>${p.name}</b>${p.archived && html` <span class="tag">archived</span>`}<p class="typed">${tilde(p.repo)}${
    p.present ? "" : html` <span class="tag">not on disk</span>`
  }</p><p class="sub">${workspaces}${!p.archived && html` · <a href="${projectChartHref(p.name)}">Tickets<span class="sr"> of ${p.name}</span></a>`}</p></div><div class="acts">${edit}${changing(v, move)}</div></li>`;
}

function projectsTab(v: SettingsView, b: Extract<SettingsBody, { tab: "projects" }>): Html {
  const live = b.projects.filter((p) => !p.archived);
  const archived = b.projects.filter((p) => p.archived);
  return html`<section class="sec" aria-labelledby="h-projects">
  <div class="sec-h"><h2 id="h-projects">Projects</h2><p>${live.length === 1 ? "1 registered" : `${live.length} registered`}.</p></div>
  ${live.length === 0 ? html`<div class="pad"><p>No projects yet. Add one below.</p></div>` : html`<ul class="srows">${live.map((p) => projectRow(v, p))}</ul>`}
  ${archived.length > 0 && html`<details class="fold"><summary>${archived.length} archived</summary><ul class="srows">${archived.map((p) => projectRow(v, p))}</ul></details>`}
  <div class="pad"><p class="field-help">Every folder workspace's primer, what its agents read first, is made from <a href="/settings/primer">the agent primer</a>: devhq's own, or your copy of it.</p></div>
  <form method="post" action="/settings/projects/add" class="pad settings-form" aria-labelledby="h-add">
    <h3 id="h-add">Add a project</h3>
    <div class="field"><label for="f-source">Git URL or path</label><input type="text" id="f-source" name="source" required spellcheck="false" autocapitalize="off" aria-describedby="help-source${v.refused?.field === "source" ? " err-source" : ""}"${focusIf(v, "source")}><p class="field-help" id="help-source">A URL is cloned into ~/projects/ (or the folder below); a path must already be a git repo.</p>${errorFor(v, "source")}</div>
    <div class="field"><label for="f-name">Name <span class="sub">(optional)</span></label><input type="text" id="f-name" name="name" spellcheck="false" autocapitalize="off" aria-describedby="help-name"><p class="field-help" id="help-name">Default: its devhq.yaml's, else its folder's.</p></div>
    <div class="field"><label for="f-dir">Clone into <span class="sub">(optional)</span></label><input type="text" id="f-dir" name="dir" spellcheck="false" autocapitalize="off"></div>
    <div>${changing(v, html`<button type="submit" class="btn">Add</button>`)}</div>
  </form>
</section>`;
}

// ── devices ─────────────────────────────────────────────────────────────────

/** A revoked device is paired again only at a desk, so Revoke asks twice (N3), as Stop does; armed, it says so. */
function revokeControl(v: SettingsView, d: Device): Html {
  const armed = v.armed?.id === d.id ? v.armed : null;
  return html`<form method="post" action="/settings/devices/${d.id}/revoke" data-confirm="${REVOKE_ARMED}"${armed && html` data-armed="1" data-armed-ms="${armed.ms}" data-label="Revoke"`}><input type="hidden" name="token" value="${armed?.token ?? ""}"><button type="submit" class="${armed ? "btn sm" : "btn ghost sm"}">${armed ? REVOKE_ARMED : "Revoke"}</button></form>`;
}

function devicesTab(v: SettingsView, b: Extract<SettingsBody, { tab: "devices" }>): Html {
  if (!b.requirePairing) {
    return html`<section class="sec" aria-labelledby="h-devices"><div class="sec-h"><h2 id="h-devices">Devices</h2></div><div class="pad"><p>Pairing isn't required, so there are no devices to manage: any device on your network may change things from devhq's page.</p><p class="field-help">${PAIRING_SET_IN_FILE.how}</p></div></section>`;
  }
  const live = b.devices.filter((d) => d.revoked_at === null);
  return html`<section class="sec" aria-labelledby="h-devices">
  <div class="sec-h"><h2 id="h-devices">Devices</h2><p>Paired with <span class="typed">devhq pair</span> on ${v.frame.machine}.</p></div>
  ${b.devices.length === 0 && html`<div class="pad"><p>No device is paired. To pair one, run <span class="typed">devhq pair</span> on ${v.frame.machine}.</p></div>`}
  <ul class="srows">${b.devices.map(
    (d) => html`<li class="srow"><div><b>${d.name}</b>${d.revoked_at !== null && html` <span class="tag">revoked</span>`}<p class="sub">Paired ${inline(d.paired_at, v.now)}${
      d.last_seen_at === null ? html`, never seen since` : html`, last seen ${inline(d.last_seen_at, v.now)}`
    }</p></div>${
      d.revoked_at === null &&
      changing(v, revokeControl(v, d))
    }</li>`,
  )}</ul>
  ${live.length > 0 && html`<div class="pad"><p class="field-help">A revoked device can still read the pages. To pair it again, run <span class="typed">devhq pair</span>.</p></div>`}
</section>`;
}

/** "Newest first, the last 12.": the count only when there is one (S7). */
const newestFirst = (n: number): string => (n === 0 ? "Newest first." : `Newest first, the last ${n}.`);

// ── chrome ──────────────────────────────────────────────────────────────────

function copyRow(label: string, value: string): Html {
  return html`<div class="chrome-kv-row"><dt class="label">${label}</dt><dd><code class="typed">${value}</code> <button type="button" class="btn ghost sm" data-copy="${value}">Copy</button></dd></div>`;
}

function chromeTab(v: SettingsView, b: Extract<SettingsBody, { tab: "chrome" }>): Html {
  const aside = b.build ? `${b.build.versionName} · build ${b.build.buildId}` : "Not built yet on this server.";
  const hubUrl = `http://${b.host}:${b.port}`;
  return html`<section class="sec" aria-labelledby="h-chrome">
  <div class="sec-h"><h2 id="h-chrome">Chrome extension</h2><p>${aside}</p></div>
  <div class="pad chrome-install">
    <div class="chrome-hero">
      ${
        b.build
          ? html`<p>Install the unpacked extension on any desktop or laptop browser on your network to annotate live workspaces, view Tasks, and attach terminals in Chrome's Side Panel.</p>
          <div class="acts"><a class="btn" href="/chrome/extension.zip" download="devhq-canvas-extension.zip">Download extension (.zip)</a>${b.build.extensionId && html`<span class="sub">Extension ID <span class="typed">${b.build.extensionId}</span></span>`}</div>`
          : html`<p>The extension bundle hasn't been built yet on this machine. Run this in the devhq repo, then reload this page:</p>
          <code class="cmd">bun run ext:build</code>`
      }
    </div>

    <h3>1. Install in Chrome</h3>
    <ol class="chrome-steps">
      <li>Download and unzip <span class="typed">devhq-canvas-extension.zip</span> into a folder you won't delete (Chrome loads it directly from disk — e.g. <span class="typed">~/devhq-extension</span> on macOS/Linux or <span class="typed">C:\\devhq-extension</span> on Windows; you can also customize the folder inside the Side Panel's update card).</li>
      <li>Open <span class="typed">chrome://extensions</span> in Chrome and turn on <b>Developer mode</b> (top right).</li>
      <li>Click <b>Load unpacked</b> and pick the unzipped folder (the one containing <span class="typed">manifest.json</span>).</li>
      <li>Pin <b>devhq</b> to your Chrome toolbar and click the icon to open the Side Panel.</li>
    </ol>

    <h3>2. Connect the Side Panel to this server</h3>
    <p class="sub">Click the <b>⚙</b> button in the Side Panel's top right, fill in <b>Bridge Connection</b>, and click <b>Save &amp; Connect</b>. Chrome will prompt once to allow private-LAN access to <span class="typed">${hubUrl}/*</span> — click <b>Allow</b>.</p>
    <dl class="chrome-kv">
      ${copyRow("Host", b.host)}
      ${copyRow("Port", b.port)}
      <div class="chrome-kv-row"><dt class="label">Bearer token</dt><dd>${
        v.frame.canChange && b.token
          ? html`<details class="chrome-token-fold"><summary>Reveal bearer token</summary><div class="chrome-token-box"><code class="cmd">${b.token}</code><button type="button" class="btn ghost sm" data-copy="${b.token}">Copy token</button></div></details><p class="sub">Or run <span class="typed">devhq chrome token</span> on the server.</p>`
          : html`<p>Run <span class="typed">devhq chrome token</span> on the server${!v.frame.canChange ? html`, or <a href="/pair">pair this device</a> to reveal it here` : ""}.</p>`
      }</dd></div>
    </dl>

    <h3>Updating later</h3>
    <p class="sub">Download the fresh zip, extract it over the same folder, and click <b>Reload</b> in <span class="typed">chrome://extensions</span> (or <b>Reload</b> inside the Side Panel Settings). Your Host, token, and saved hubs stay intact.</p>
  </div>
</section>`;
}

// ── doctor ──────────────────────────────────────────────────────────────────

const CHECK_WORD: Readonly<Record<CheckState, string>> = { passed: "passed", failed: "failed", unknown: "unknown" };

const CONCERN: Readonly<Record<CheckState, number>> = { failed: 0, unknown: 1, passed: 2 };

/** Checks as Doctor lists them: what failed first, then what it couldn't tell, then what passed, each in doctor's own order. */
export const byConcern = (checks: readonly CheckResult[]): CheckResult[] => [...checks].sort((a, b) => CONCERN[a.state] - CONCERN[b.state]);

function doctorTab(b: Extract<SettingsBody, { tab: "doctor" }>): Html {
  if (b.checks === null) {
    return html`<section class="sec" aria-labelledby="h-doctor"><div class="sec-h"><h2 id="h-doctor">Doctor</h2></div><div class="pad"><p><span class="unknown">unknown</span>: doctor hasn't answered yet. It runs behind the pages; <a href="/settings/doctor">read again</a> in a moment.</p></div></section>`;
  }
  const failed = b.checks.filter((c) => c.state === "failed").length;
  return html`<section class="sec" aria-labelledby="h-doctor">
  <div class="sec-h"><h2 id="h-doctor">Doctor</h2><p>${failed === 0 ? "Nothing failed." : failed === 1 ? "1 check failed." : `${failed} checks failed.`} It changes nothing.</p></div>
  <ul class="srows checks">${byConcern(b.checks).map((c) => {
    const fix = c.state === "failed" && c.fix ? fixParts(c.fix) : null;
    return html`<li class="srow check is-${c.state}"><div><p><span class="tag state">${CHECK_WORD[c.state]}</span> <b>${c.name}</b></p><p class="sub">${typedSpans(c.detail.split("\n")[0])}</p>${
      fix && html`<p>${typedSpans(fix.say)}</p>${fix.run && html`<code class="cmd">${fix.run}</code>`}`
    }</div></li>`;
  })}</ul>
</section>`;
}

// ── logs ────────────────────────────────────────────────────────────────────

const LEVEL_FILTERS: readonly (LogLevel | null)[] = [null, "info", "warn", "error"];

function logLine(e: LogEntry, now: number): Html {
  // A stack is for the file, where it is kept whole; here it would bury the entries around it.
  const { ts, level, source, event, stack: _stack, ...rest } = e;
  const fields = Object.entries(rest);
  return html`<li class="ev">${when(Date.parse(ts), now)}<p><span class="tag lvl lvl-${level}">${level}</span> <span class="typed">${source} · ${event}</span>${
    fields.length > 0 && html`<span class="typed fields">${fields.map(([k, val]) => `${k}=${typeof val === "string" ? val : JSON.stringify(val)}`).join("  ")}</span>`
  }</p></li>`;
}

function logsTab(v: SettingsView, b: Extract<SettingsBody, { tab: "logs" }>): Html {
  return html`<section class="sec" aria-labelledby="h-logs">
  <div class="sec-h"><h2 id="h-logs">Logs</h2><p>devhq's own. ${newestFirst(b.entries.length)} Whole, with stacks, in <span class="typed">~/.devhq/logs/</span>.</p></div>
  <nav class="ranges" aria-label="Which entries"><span class="label" aria-hidden="true">Showing</span>${LEVEL_FILTERS.map(
    (l) => html`<a href="/settings/logs${l ? `?level=${l}` : ""}"${l === b.level ? raw(' aria-current="true"') : ""}>${l === null ? "All" : `${l} and up`}</a>`,
  )}</nav>
  ${b.entries.length === 0 ? html`<div class="pad"><p>Nothing logged in the last week${b.level ? ` at ${b.level} or above` : ""}.</p></div>` : html`<ol class="evs logs">${b.entries.map((e) => logLine(e, v.now))}</ol>`}
</section>`;
}

// ── stats ───────────────────────────────────────────────────────────────────

const STATS_RANGES: readonly StatsRange[] = ["7d", "30d", "90d", "all"];

/**
 * Rows by status, in route order, named as the interface names them (S6),
 * with the status when devhq knows it; one it doesn't is left as it is, last.
 */
function inRouteOrder<T extends { status: string }>(rows: readonly T[]): { row: T; name: string; status: TicketStatus | null }[] {
  const at = (s: string) => (ROUTE_ORDER as readonly string[]).indexOf(s);
  return [...rows]
    .sort((a, b) => (at(a.status) === -1 ? Infinity : at(a.status)) - (at(b.status) === -1 ? Infinity : at(b.status)))
    .map((row) => {
      const status = at(row.status) === -1 ? null : (row.status as TicketStatus);
      return { row, name: status === null ? row.status : statusHeading(status), status };
    });
}

/** A status's tickets on the Chart: the default view, filtered to it. */
const chartOf = (status: TicketStatus): string => chartAddress({ ...DEFAULT_VIEW, filters: { status: [status] } });

function statsTab(b: Extract<SettingsBody, { tab: "stats" }>): Html {
  const s = b.stats;
  const t = s.totals;
  const days = (ms: number) => (ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : ms < 86_400_000 ? `${(ms / 3_600_000).toFixed(1)} h` : `${(ms / 86_400_000).toFixed(1)} d`);
  return html`<section class="sec" aria-labelledby="h-stats">
  <div class="sec-h"><h2 id="h-stats">Stats</h2><p>What devhq's ledger has seen.</p></div>
  <nav class="ranges" aria-label="Range"><span class="label" aria-hidden="true">Over</span>${STATS_RANGES.map(
    (r) => html`<a href="/settings/stats?range=${r}"${r === b.range ? raw(' aria-current="true"') : ""}>${r === "all" ? "All time" : `${r.replace("d", "")} days`}</a>`,
  )}</nav>
  <dl class="glance stats">
    <div><dt class="label">Tickets made</dt><dd>${t.tickets_created}</dd></div>
    <div><dt class="label">Tickets done</dt><dd>${t.tickets_done}</dd></div>
    <div><dt class="label">Workspaces made</dt><dd>${t.workspaces_created}</dd></div>
    <div><dt class="label">Workspaces removed</dt><dd>${t.workspaces_cleaned}</dd></div>
    <div><dt class="label">Projects added</dt><dd>${t.projects_added}</dd></div>
  </dl>
  <div class="pad">
    <h3>Time in each status</h3>
    ${s.time_in_state.length === 0 ? html`<p class="sub">No ticket has moved in this range.</p>` : html`<table class="stab"><thead><tr><th scope="col">Status</th><th scope="col">Half took under</th><th scope="col">Nine in ten under</th><th scope="col">Tickets</th></tr></thead><tbody>${inRouteOrder(s.time_in_state).map(
      ({ row: r, name }) => html`<tr><th scope="row">${name}</th><td>${days(r.p50_ms)}</td><td>${days(r.p90_ms)}</td><td>${r.count}</td></tr>`,
    )}</tbody></table>`}
    <h3>Tickets now</h3>
    ${s.current_status_mix.length === 0 ? html`<p class="sub">No tickets.</p>` : html`<p>${inRouteOrder(s.current_status_mix).map(({ row: r, name, status }, i) => {
      const said = html`${name} <span class="typed">${r.count}</span>`;
      return html`${i > 0 ? " · " : ""}${status === null ? said : html`<a href="${chartOf(status)}">${said}</a>`}`;
    })}</p>`}
  </div>
</section>`;
}

// ── The page ────────────────────────────────────────────────────────────────

function body(v: SettingsView): Html {
  const b = v.body;
  switch (b.tab) {
    case "config":
      return configTab(v, b);
    case "projects":
      return projectsTab(v, b);
    case "chrome":
      return chromeTab(v, b);
    case "devices":
      return devicesTab(v, b);
    case "doctor":
      return doctorTab(b);
    case "logs":
      return logsTab(v, b);
    case "stats":
      return statsTab(b);
  }
}

/**
 * A Settings page: its tabs, `current` marked, then `body`. The Projects
 * tab's own pages, a project's files and each file's editor, are drawn in
 * it too (web/project-files.ts). Its browser tab names the Settings tab,
 * after `titleName`, a file's or project's, when there is one.
 */
export function settingsShell(s: { current: SettingsTab; requirePairing: boolean; frame: Frame; now: number; titleName: string | null; body: Html; toast: Html | null }): string {
  return page({
    heading: "Settings",
    current: "settings",
    waiting: s.frame.waiting,
    titleName: `${s.titleName ? `${s.titleName} · ` : ""}${TAB_LABEL[s.current]} · Settings`,
    banners: bannersRegion(s.frame, "settings.banners", s.now),
    main: html`<nav class="settabs" aria-label="Settings">${tabsOf(s.requirePairing)
      .concat(s.current === "devices" && !s.requirePairing ? ["devices"] : [])
      .map((t) => html`<a href="${settingsPath(t)}"${t === s.current ? raw(' aria-current="page"') : ""}>${TAB_LABEL[t]}</a>`)}</nav>
<div class="settings">${s.body}</div>`,
    toast: s.toast,
    gen: null,
  });
}

export function settingsPage(v: SettingsView): string {
  const r = v.refused;
  const word = r?.field ? refusedWord(v.body.tab, r.field) : null;
  const toast = r ? html`<span>${word === null ? r.why : notSavedSaid(word)}</span>` : v.done ? html`<span>${DONE_SAID[v.done.what](v.done.name)}</span>` : null;
  return settingsShell({ current: v.body.tab, requirePairing: v.requirePairing, frame: v.frame, now: v.now, titleName: null, body: body(v), toast });
}
