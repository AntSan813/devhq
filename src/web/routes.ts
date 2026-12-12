/**
 * The pages' routes (ui-spec 1.3), behind the guard like every request.
 * A page is HTML rendered here from the verb table's results; an action is
 * a form post to a verb and a redirect back, or, when the page's script
 * asks for JSON, the verb's answer (F1, F2).
 */
import { isChatUrl } from "../core/agents/chat";
import { parseBlockedPrompt, type BlockedPromptSnapshot } from "../core/blocked-prompt";
import { readBlockedPrompt, respondToBlockedTerminal } from "../core/blocked-respond";
import { chart, readChartLedger } from "../core/chart";
import { readExtensionBuildInfo } from "../core/chrome-extension-pkg";
import type { AnnotationThread, BlockedRespondStatus } from "../core/chrome-protocol";
import { ensureChromeToken } from "../core/chrome-token";
import type { Device } from "../core/devices";
import { getEvent } from "../core/ledger/events";
import { listViews } from "../core/ledger/views";
import { alsoGoes, shownLine } from "../core/workspace-remove";
import type { Workspace } from "../core/workspaces";
import { readFacts, type Facts } from "../core/facts";
import { DEFAULT_RANGE, LOG_RANGES, type LogRange } from "../core/logbook";
import { toErrorPayload, logInfo, logWarn } from "../core/logger";
import { deck, type Card, type Route } from "../core/needs";
import { seaThreadCounts, type RouteThreadCounts } from "../core/sea-snapshot";
import { LINE_GONE } from "../core/merged";
import { peekOf, readScreen, trackChoices, type PeekFacts, type Screen } from "../core/peek";
import type { ProjectEdit } from "../core/project-edit";
import { listProjects } from "../core/registry";
import { hcAddress } from "../core/agents/terminal-hc";
import type { TerminalFacts, TerminalRef } from "../core/agents/terminal";
import { isPullRequestUrl } from "../core/pr-sync";
import { findTarget, holdOf, sessionsOf, type Session } from "../core/sessions";
import { buildStats, type StatsRange } from "../core/stats";
import { getTicketById, getTicketBySlug, STATUS_ROUTE } from "../core/tickets";
import { DEFAULT_VIEW, viewQuery, type ViewSpec } from "../core/views";
import { EDITABLE_SETTINGS, loadUserConfig, type UserConfig } from "../core/user-config";
import { readLogs, type LogLevel } from "../core/logger";
import { homeFacts, homeOf, readArgs, verbNamed, type VerbContext, type VerbResult } from "../core/verbs";
import { DevhqError } from "../ui";
import { assetResponse } from "./assets";
import { shotRoute } from "./shots";
import {
  chartAddress,
  chartBack,
  chartHome,
  chartPage,
  chartRegion,
  chartSpecOf,
  chartToast,
  fromOf,
  isChartChange,
  isChartRegion,
  parseChartRegion,
  ROW_FIELD,
  rowFormId,
  saidOf,
  sealed,
  shownWas,
  undoAction,
  undoOffered,
  type ChartFlash,
  type ChartRefused,
  type ChartView,
  type RowForm,
  type ToastNames,
} from "./chart";
import { alsoGoesLine, CONFIRM_MS, confirmedRun, confirmToken, spendToken } from "./confirm";
import { webContext, type WebContext } from "./context";
import { DECK_REGIONS, deckPage, isRegion } from "./deck";
import { eventStream, STREAM_HEADERS } from "./live";
import { FLEET_RENDER, fleetPage, fleetView, forgetFleet, isFleetRegion, LAUNCH_FIELDS, LAUNCH_PATH, type FleetRegion } from "./fleet";
import { MAX_LINES, parsePeekRegion, peekMissingPage, peekPage, peekRegion, peekRegions, TRACK_FIELDS, type PeekPart, type PeekView, type TrackAsked } from "./peek";
import { flashOf, rangeOf, rangeQuery, signalsOf, type DeckView, type Flash, type Frame, type HomeData } from "./view";
import { isSettingsTab, settingsPage, settingsPath, SETTINGS_DONE, type SettingsBody, type SettingsDone, type SettingsTab, type SettingsView } from "./settings";
import { memoryRoute } from "./memory";
import { detailsQuery, detailsSaid, filesHref, projectFilesRoute } from "./project-files";
import { paletteRoute } from "./palette";
import { respondBack } from "./prompt";
import { ticketHref } from "./parts";
import { ticketRegionsNow, ticketRoute, type RouteKit } from "./ticket";

export interface WebRequest {
  req: Request;
  url: URL;
  /** From this machine or a paired device, or pairing is off (the guard's changeRight). */
  canChange: boolean;
  device: Device | null;
  /** Where `devhq pair` is run. */
  machine: string;
  web: () => WebContext;
}

/**
 * F3: nothing from elsewhere. Inline style attributes place the marks on the
 * chart. A browser holds a form's redirect to form-action too, and a Review
 * card's move posts here and is sent on to its Remote Control chat, always
 * on claude.ai, or to its pull request, always on github.com (W5): allow
 * those two origins and no other.
 */
export const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self' https://claude.ai https://github.com; frame-ancestors 'none'";

const htmlHeaders = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": CSP, "referrer-policy": "same-origin" };

const htmlResponse = (body: string, status = 200) => new Response(body, { status, headers: htmlHeaders });

export function verbContext(web: WebContext, device: Device | null): VerbContext {
  return { ...web.verbs, actor: "you", actorRef: device ? String(device.id) : null, cwd: null, interactive: null };
}

// ── The Deck ────────────────────────────────────────────────────────────────

/**
 * The facts home reads, kept for a moment. When the hub sees a change it
 * reads once, and the page then fetches several regions at once: they share
 * that read instead of each asking hc again. Every range is worked out from
 * the one read, so a fresh read is fresh for all of them. An action forgets
 * it, so the page after a redirect shows what the action did.
 */
const RECENT_MS = 1_500;
const recent = new WeakMap<WebContext, { at: number; facts: Promise<Facts> }>();

function keptFacts(web: WebContext, o: { fresh: boolean }): Promise<Facts> {
  const hit = recent.get(web);
  const now = Date.now();
  if (!o.fresh && hit && now - hit.at < RECENT_MS) return hit.facts;
  const entry = { at: now, facts: homeFacts(web.verbs) };
  recent.set(web, entry);
  entry.facts.catch(() => recent.get(web) === entry && recent.delete(web));
  return entry.facts;
}

/** Something changed through this server: drop what was kept (the Deck's facts, Fleet's read) and have the hub look. */
export function changed(web: WebContext): void {
  recent.delete(web);
  forgetFleet(web);
  web.hub.poke();
  web.chrome.notifyTicketsChanged();
}

type DeckAsk = { range: LogRange; canChange: boolean; machine: string; flash: Flash | null; armed?: DeckView["armed"] };

/** Chrome annotation threads that aren't resolved, as many as the store lists; none when it can't answer. */
function activeThreads(web: WebContext): AnnotationThread[] {
  try {
    return web.chrome.listThreads({ status: "active", limit: 1_000 });
  } catch {
    return [];
  }
}

/** Active Chrome annotation threads per sea route (sea-snapshot.ts seaThreadCounts). */
const routeThreadsOf = (web: WebContext, facts: Facts, sea: readonly Route[]): Record<string, RouteThreadCounts> => seaThreadCounts(activeThreads(web), facts.tickets, sea);

// ── Blocked prompts ─────────────────────────────────────────────────────────

/** How long a page waits for a prompt's screen before drawing it from hc's message alone: a slow terminal never holds up the Deck. */
const PROMPT_READ_MS = 1_500;
/** A prompt read is kept as long as the Deck's facts, so a page and its regions share it. */
const promptReads = new WeakMap<WebContext, Map<string, { at: number; prompt: Promise<BlockedPromptSnapshot> }>>();

/** A blocked session's prompt, read from its screen at most once a moment, or from hc's message alone when the read is slow. */
function blockedPromptOf(web: WebContext, s: Session & { terminal: TerminalFacts }): Promise<BlockedPromptSnapshot> {
  const t = s.terminal;
  const reads = promptReads.get(web) ?? new Map<string, { at: number; prompt: Promise<BlockedPromptSnapshot> }>();
  promptReads.set(web, reads);
  const now = Date.now();
  for (const [k, r] of reads) if (now - r.at >= RECENT_MS) reads.delete(k);
  const key = `${hcAddress(t.ref)}\n${t.message ?? ""}`;
  const kept = reads.get(key);
  if (kept) return kept.prompt;
  const fromMessage = () => parseBlockedPrompt({ harness: s.harness, blockedKind: t.blockedKind, message: t.message, screenText: "" });
  const read = readBlockedPrompt(web.verbs.backends[s.run?.terminal_backend ?? "hc"], t.ref, t, s.harness);
  const prompt = Promise.race([read, Bun.sleep(PROMPT_READ_MS).then(fromMessage)]);
  reads.set(key, { at: now, prompt });
  return prompt;
}

/** Whether a session is blocked in a Herdr terminal within reach: one whose prompt devhq can answer. */
const answerable = (s: Session | null | undefined): s is Session & { terminal: TerminalFacts } => !!s && holdOf(s) === "herdr" && s.terminal?.status === "blocked";

/** Each Blocked card's prompt, by card key, for the sessions devhq can answer in Herdr. */
async function blockedPromptsOf(web: WebContext, facts: Facts, cards: readonly Card[]): Promise<Record<string, BlockedPromptSnapshot>> {
  const sessions = sessionsOf(facts);
  const read = cards.flatMap((c) => {
    const s = c.kind === "blocked" ? sessions.find((x) => x.key === c.session?.key) : undefined;
    return answerable(s) ? [blockedPromptOf(web, s).then((p) => [c.key, p] as const)] : [];
  });
  return Object.fromEntries(await Promise.all(read));
}

function deckViewOf(web: WebContext, facts: Facts, data: HomeData, o: DeckAsk, prompts: Readonly<Record<string, BlockedPromptSnapshot>> = {}): DeckView {
  return {
    prompts,
    data,
    range: o.range,
    query: rangeQuery(o.range),
    canChange: o.canChange,
    machine: o.machine,
    service: web.service(),
    flash: o.flash,
    armed: o.armed ?? null,
    gen: web.hub.gen(),
    routeThreads: routeThreadsOf(web, facts, data.sea),
    projects: Object.keys(listProjects()).sort(),
  };
}

export async function deckView(web: WebContext, o: DeckAsk & { fresh?: boolean }): Promise<DeckView> {
  const facts = await keptFacts(web, { fresh: o.fresh === true });
  const data = homeOf(facts, o.range);
  return deckViewOf(web, facts, data, o, await blockedPromptsOf(web, facts, [...data.shown, ...data.more]));
}

// ── The Chart and Peek ──────────────────────────────────────────────────────

/** Facts as a page reads them, fuel as the server last read it. */
const pageFacts = (web: WebContext): Promise<Facts> =>
  readFacts({ terminals: web.verbs.backends, transcripts: web.verbs.transcripts, fuel: web.verbs.fuel, now: web.verbs.now() });

interface Asker {
  canChange: boolean;
  machine: string;
}

/** The banners' facts and the tab title's count, from the same facts as the page. */
function frameFrom(web: WebContext, facts: Facts, sessions: readonly Session[], who: Asker): Frame {
  const d = deck(facts, sessions);
  return { service: web.service(), canChange: who.canChange, machine: who.machine, ...signalsOf(d) };
}

/** The names a Chart toast reads, as the ledger has them now. */
const toastNames = (): ToastNames => ({
  slug: (id) => (id === null ? "it" : (getTicketById(id)?.slug ?? `ticket ${id}`)),
  view: (id) => listViews().find((v) => v.id === id)?.name ?? `#${id}`,
});

/** What a Chart action's redirect said (saidOf: only what the server signed), as its toast: the change its event records, with Undo while it can be taken back (C3). */
function chartFlashOf(said: Readonly<Record<string, string>> | null): ChartFlash | null {
  const done = said?.done;
  if (done === "undone") return { text: "Undone.", undo: null };
  if (done === "same") return { text: "Nothing changed.", undo: null };
  const id = Number(said?.event);
  const e = done === "chart" && Number.isSafeInteger(id) && id > 0 ? getEvent(id) : null;
  return e && isChartChange(e) ? { text: chartToast(e, toastNames()), undo: undoAction(e) } : null;
}

/** What he sent in a Chart form, kept by a refusal's redirect under these keys, for the form to show again (A7). */
const CHART_SENT = ["value", "n-title", "n-project", "n-status", "v-name"] as const;

function chartRefusedOf(said: Readonly<Record<string, string>> | null): ChartRefused | null {
  if (said?.why === undefined) return null;
  return { form: said.form ?? "", field: said.field ?? null, why: said.why, sent: Object.fromEntries(CHART_SENT.flatMap((k) => (said[k] === undefined ? [] : [[k, said[k]]]))) };
}

/**
 * The Chart: the saved view `savedId` names, or the one the address `q`
 * writes; with what an action said there. Every saved view is listed with
 * how many tickets it holds now.
 */
function chartFrom(web: WebContext, facts: Facts, who: Asker, savedId: number | null, q: URLSearchParams): ChartView {
  const sessions = sessionsOf(facts);
  const views = listViews();
  const saved = savedId === null ? null : (views.find((x) => x.id === savedId) ?? null);
  const asked = savedId === null ? chartSpecOf(q) : { spec: saved ?? DEFAULT_VIEW, bad: null };
  const fromId = savedId === null ? fromOf(q.get("from")) : null;
  const from = fromId === null ? null : (views.find((x) => x.id === fromId) ?? null);
  const gone = savedId !== null && saved === null;
  const said = saidOf(q);
  return {
    chart: chart(facts, sessions, readChartLedger(activeThreads(web)), { spec: asked.spec, views, savedId: saved?.id ?? null, projects: Object.keys(listProjects()) }),
    frame: frameFrom(web, facts, sessions, who),
    now: facts.now,
    gen: web.hub.gen(),
    savedId,
    from: from && { id: from.id, name: from.name },
    here: saved ? `/chart/view/${saved.id}` : chartAddress(asked.spec, from?.id ?? null),
    bad: asked.bad,
    gone,
    flash: chartFlashOf(said),
    refused: chartRefusedOf(said),
  };
}

/** The hub's look at a Chart region: a view its address writes is drawn holding every ticket, so a change to any is a change to all. */
const EVERY_TICKET: ViewSpec = { ...DEFAULT_VIEW, filters: { status: STATUS_ROUTE } };

/** Peek of something that is no longer here: a terminal that went, say, while its page was open. */
const NOTHING: PeekFacts = {
  ticket: null,
  run: null,
  session: null,
  word: null,
  since: null,
  turn: null,
  blocked: null,
  error: null,
  chat: { kind: "none", line: "No chat to open", why: "there is no session", attach: null },
  todo: null,
  started: null,
  ended: null,
  attach: null,
  who: null,
  workspace: null,
  stopped: [],
  resumable: false,
  again: null,
  fuel: null,
  hold: null,
};

const notFound = (err: unknown): err is DevhqError => err instanceof DevhqError && err.code === "TARGET_NOT_FOUND";

/**
 * A target's Peek, and its screen read as `screen` says: "read" waits for
 * hc's answer, "wait" waits a moment and then shows the page with the
 * screen still to come, "skip" reads nothing (the live hub's look). A read
 * goes through the server's one-per-session reads; `pick` takes up the read
 * a pending page started.
 */
async function peekFrom(
  web: WebContext,
  facts: Facts,
  o: {
    target: string;
    lines: number | null;
    screen: "read" | "wait" | "skip";
    who: Asker;
    strict: boolean;
    pick?: number | null;
    stopArmed?: PeekView["stopArmed"];
    toast?: string | null;
    trackOpen?: boolean;
    trackAsked?: TrackAsked;
  },
): Promise<PeekView> {
  const sessions = sessionsOf(facts);
  let found: ReturnType<typeof peekOf> | null = null;
  try {
    found = peekOf(facts, sessions, o.target);
  } catch (err) {
    if (o.strict || !notFound(err)) throw err;
  }
  let screen: Screen | "pending" = { ok: false, why: "There is no session here." };
  let readId: number | null = null;
  const blocked = found?.session;
  const prompt = answerable(blocked) ? blockedPromptOf(web, blocked) : null;
  if (found && o.screen !== "skip") {
    const f = found;
    const r = web.screens.read(f.session?.key ?? `target:${o.target}`, o.lines, o.pick ?? null, () => readScreen(web.verbs, facts, f.session, f.why, o.lines ?? undefined));
    readId = r.id;
    screen = o.screen === "read" ? await r.screen : await Promise.race([r.screen, Bun.sleep(web.screenWaitMs).then(() => "pending" as const)]);
  }
  return {
    target: o.target,
    lines: o.lines,
    peek: found?.peek ?? NOTHING,
    screen,
    readId,
    frame: frameFrom(web, facts, sessions, o.who),
    now: facts.now,
    gen: web.hub.gen(),
    stopArmed: o.stopArmed ?? null,
    toast: o.toast ?? null,
    // Only a session on no ticket has Track it: the registry is read for one of those alone.
    track: found?.session && !found.session.run && !found.session.ticket ? trackChoices(facts, found.session) : null,
    trackOpen: o.trackOpen === true,
    trackAsked: o.trackAsked ?? {},
    prompt: prompt && (await prompt),
  };
}

function linesOf(params: URLSearchParams): number | null {
  const n = Number(params.get("lines"));
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, MAX_LINES) : null;
}

/**
 * The watched regions as they would render now, for the hub to compare: the
 * Deck's at the range a page opens at, with the logbook at every range (a
 * page open at another range shows a different logbook); the Chart's with
 * every ticket (an open ticket's change is a change to all); Fleet's; and
 * each watched agent's Peek but its screen. One read of facts serves them
 * all: the Deck's, with Tidy, when the Deck is watched, else a page's.
 */
export async function regionsNow(web: WebContext, names: ReadonlySet<string>): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const who: Asker = { canChange: true, machine: "" };
  const deckNames = [...names].filter(isRegion);
  let facts: Promise<Facts> | null = deckNames.length > 0 ? keptFacts(web, { fresh: true }) : null;
  const once = () => (facts ??= pageFacts(web));
  if (deckNames.length > 0) {
    const facts = await once();
    // Which cards wait is the same at every range: only the logbook changes with it.
    const waiting = homeOf(facts, DEFAULT_RANGE);
    const prompts = await blockedPromptsOf(web, facts, [...waiting.shown, ...waiting.more]);
    const at = (range: LogRange) => deckViewOf(web, facts, homeOf(facts, range), { range, canChange: true, machine: "", flash: null }, prompts);
    const v = at(DEFAULT_RANGE);
    for (const n of deckNames) out[n] = DECK_REGIONS[n](v).text;
    // The logbook at every range: a line only This week shows changes that page's logbook and no other.
    if (names.has("deck.logbook")) {
      out["deck.logbook"] += LOG_RANGES.filter((r) => r.range !== DEFAULT_RANGE).map((r) => DECK_REGIONS["deck.logbook"](at(r.range)).text).join("");
    }
  }
  for (const n of [...names].filter(isChartRegion)) {
    const p = parseChartRegion(n)!;
    const q = new URLSearchParams(p.banners || p.saved !== null ? "" : viewQuery(EVERY_TICKET));
    out[n] = chartRegion(n, chartFrom(web, await once(), who, p.banners ? null : p.saved, q)).text;
  }
  const fleetNames = [...names].filter(isFleetRegion);
  if (fleetNames.length > 0) {
    const v = await fleetView(web, who, { fresh: true, facts: once() });
    for (const n of fleetNames) out[n] = FLEET_RENDER[n](v).text;
  }
  // ── S4-G: each watched Ticket page's regions (web/ticket.ts) ──
  Object.assign(out, await ticketRegionsNow(web, S4G_KIT, names, once));
  const peeks = new Map<string, PeekPart[]>();
  for (const n of names) {
    const p = parsePeekRegion(n);
    if (p && p.part !== "screen") peeks.set(p.target, [...(peeks.get(p.target) ?? []), p.part]);
  }
  for (const [target, parts] of peeks) {
    const r = peekRegions(await peekFrom(web, await once(), { target, lines: null, screen: "skip", who, strict: false }));
    for (const part of parts) out[peekRegion(target, part)] = r[part].text;
  }
  return out;
}

let shared: WebContext | null = null;

/** The context for a server that made none of its own (`devhq ui`, and tests of the guard): made on first use. */
export const sharedWebContext = (): WebContext => (shared ??= webContext({ regions: regionsNow }));

// ── Actions ─────────────────────────────────────────────────────────────────

const wantsJson = (req: Request) => (req.headers.get("accept") ?? "").includes("application/json");

/**
 * The second presses of merged lines now removing their workspaces, by
 * workspace.ready, each settling to how it went: its refusal, or null once
 * it removed it. A press racing one (two tabs, a form posted twice) waits
 * for it and is told the same, so no press arms a line whose workspace is
 * going.
 */
const removing = new Map<number, Promise<DevhqError | null>>();

/** What goes with a workspace beyond its commits, read from its folder now (N3). */
const alsoOf = (ws: Workspace): string | null => alsoGoesLine(alsoGoes(ws));

/**
 * A first press's answer for the page's script (N3): the token the second
 * must bring back, how long it is good for from now, and, when a press
 * brought one that confirmed nothing, why it asks again. It has no toast:
 * nothing was done.
 */
const asksAgain = (token: string, why: string | null) => ({ ok: true, confirm: token, ms: CONFIRM_MS, ...(why ? { why } : {}) });

/** A refusal's status for a page's script: a malformed ask 400, a well-formed setting that isn't one 422 (Settings' autosave), a missing thing 404, else 409. */
const errorStatus = (code: string) => (code === "USAGE" ? 400 : code === "SETTING_INVALID" ? 422 : code.endsWith("NOT_FOUND") ? 404 : 409);

/**
 * Where a form's post goes back to: the page it came from, saying what
 * happened. The Deck, at the range it was on, by default; the Chart, or an
 * agent's Peek, when the action came from there (`from`). `at` is the id
 * on that page it lands at, rather than the page's top.
 */
function back(url: URL, said: Record<string, string>, from: string | null = null, at: string | null = null): Response {
  const range = rangeOf(url.searchParams);
  const hash = at === null ? "" : `#${at}`;
  if (from !== null) {
    const q = new URLSearchParams(said).toString();
    return new Response(null, { status: 303, headers: { location: `${q ? `${from}?${q}` : from}${hash}` } });
  }
  const q = new URLSearchParams(range === DEFAULT_RANGE ? said : { range, ...said });
  return new Response(null, { status: 303, headers: { location: `/?${q}${hash}` } });
}

interface Done {
  /** What the toast says. */
  toast: string;
  /** The undo form's action, when there is one (W12). */
  undo: string | null;
  /** What the redirect's query says, for the page to say it with scripts off. */
  said: Record<string, string>;
  /** Where the redirect goes instead of back to the page it came from: the chat a Review card opened, a renamed project's page. */
  to?: string;
}

/**
 * Run a verb for a form post and go back saying what happened. `args` are
 * the verb's own, or a thunk that reads them (and may refuse them, as a
 * verb would). The page `from` is gone back to with no word of success,
 * unless `say` asks for the redirect's said; a refusal always says why, and
 * which field it was about when it was one (`field`, for a form with one,
 * whatever the verb named), and carries back what `keep` holds: what he
 * sent, for the form to show again; and it lands at `at`, the section of
 * the form, so the page doesn't come back at its top with the refusal a
 * screen below. To a page's script it adds what `fresh` says the form's
 * hidden fields hold now; `seal` signs what it says, for a page that
 * believes only what the server wrote (the Chart).
 * `settled` is told how the verb went, its refusal or null, before the
 * answer is made.
 */
async function act(
  r: WebRequest,
  verb: string,
  args: Record<string, unknown> | (() => Record<string, unknown>),
  done: (result: VerbResult) => Done,
  from: string | null = null,
  o: {
    say?: boolean;
    keep?: Record<string, string>;
    at?: string;
    field?: string;
    fresh?: () => Record<string, string>;
    seal?: (said: Record<string, string>) => Record<string, string>;
    settled?: (refused: DevhqError | null) => void;
  } = {},
): Promise<Response> {
  const form = await r.req.formData().catch(() => null);
  const card = form?.get("card");
  try {
    const result = await verbNamed(verb).handler(typeof args === "function" ? args() : args, verbContext(r.web(), r.device));
    o.settled?.(null);
    const d = done(result);
    changed(r.web());
    if (wantsJson(r.req)) return Response.json({ ok: true, toast: d.toast, undo: d.undo, result });
    if (d.to) return new Response(null, { status: 303, headers: { location: d.to, "referrer-policy": "no-referrer" } });
    return back(r.url, from === null || o.say ? d.said : {}, from);
  } catch (err) {
    const e = err instanceof DevhqError ? err : new DevhqError(err instanceof Error ? err.message : String(err), "ERROR");
    o.settled?.(e);
    logWarn("ui", "action_failed", { verb, ...toErrorPayload(err) });
    const why = [e.detail?.pageMessage ?? e.message, e.detail?.pageHint ?? e.detail?.hint].filter(Boolean).join(" ");
    const field = o.field ?? e.detail?.field;
    if (wantsJson(r.req)) return Response.json({ ok: false, error: { code: e.code, message: why, ...(field ? { field } : {}), ...o.fresh?.() } }, { status: errorStatus(e.code) });
    const said = { ...(typeof card === "string" && from === null ? { failed: card } : {}), why, ...(field ? { field } : {}), ...o.keep };
    return back(r.url, o.seal ? o.seal(said) : said, from, o.at ?? null);
  }
}

/**
 * "Tracking it on devhq-42.", from the redirect that brought Peek to
 * the ticket's address: only for that ticket, and one devhq has, so an
 * address made by hand toasts nothing.
 */
function trackedToast(q: URLSearchParams, target: string, facts: Facts): string | null {
  const ticket = q.get("ticket");
  if (q.get("done") !== "tracked" || ticket !== target || !facts.tickets.some((t) => t.slug === ticket)) return null;
  return `Tracking it on ${ticket}.`;
}

/** What a refused Track it brought back of what he sent (P9), for its forms; nothing after one that went. */
function trackAskedOf(q: URLSearchParams): TrackAsked {
  if (q.get("why") === null) return {};
  return Object.fromEntries(TRACK_FIELDS.flatMap((f) => (q.get(f) === null ? [] : [[f, q.get(f)!]])));
}

/** Track it's post: the terminal the target names, adopted onto the ticket asked for; Peek then follows it to the ticket. */
async function trackAct(r: WebRequest, target: string, asked: Record<string, string>): Promise<Response> {
  const here = `/run/${encodeURIComponent(target)}`;
  const facts = await pageFacts(r.web());
  let ref: TerminalRef | null = null;
  try {
    ref = peekOf(facts, sessionsOf(facts), target).session?.terminal?.ref ?? null;
  } catch {
    // Nothing is called that any more: said below.
  }
  if (ref === null) return back(r.url, { why: "There is no live session here to track." }, here);
  const terminal = hcAddress(ref);
  const ticket = (res: VerbResult) => String(res.ticket);
  return act(
    r,
    "agent.adopt",
    () => readArgs(verbNamed("agent.adopt"), { terminal, ...asked }, (a) => `${a.name} needs a value.`),
    (res) => ({ toast: `Tracking it on ${ticket(res)}.`, undo: null, said: { done: "tracked", ticket: ticket(res) }, to: `/run/${encodeURIComponent(ticket(res))}?done=tracked&ticket=${encodeURIComponent(ticket(res))}` }),
    here,
    // A refusal goes back with what he sent, which the fold shows again.
    { keep: Object.fromEntries(Object.entries(asked).filter(([, v]) => v !== "")) },
  );
}

/** A workspace removed, or its gone folder recorded (workspace.cleanup's answer): what is gone and what is kept, and no Undo, since nothing undoes it (W12). */
function removedDone(res: VerbResult): Done {
  const { branch, folderWasMissing } = (res.removed as { branch: string; folderWasMissing: boolean }[])[0];
  return folderWasMissing
    ? { toast: `Marked ${branch} removed. Its folder was already gone.`, undo: null, said: { done: "removed", branch, missing: "1" } }
    : { toast: `Workspace ${branch} removed. Its commits are all on a remote.`, undo: null, said: { done: "removed", branch } };
}

/** Keys as a form sends them: a JSON array, or names joined by commas. */
function formKeys(raw: unknown): unknown[] {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  if (raw.trim().startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [raw];
    } catch {
      return [raw];
    }
  }
  return raw.split(",").map((k) => k.trim()).filter((k) => k !== "");
}

/** How a refused answer reads to a page's script: a malformed one 400, one the prompt no longer takes 409. */
const RESPOND_STATUS: Readonly<Record<BlockedRespondStatus, number>> = { sent: 200, error: 400, not_blocked: 409, stale: 409, gone: 409 };

/**
 * POST /sessions/<target>/respond: answer a blocked agent's prompt
 * (web/prompt.ts). Only a device that can change things, behind the guard's
 * origin check like every post; only a session in a Herdr terminal within
 * reach; and only while it is blocked on the prompt the page drew
 * (expected_message). Answers the page's script with {ok, status, toast},
 * or goes back to the Deck or Peek (`back`), saying why when it was refused.
 */
async function respondRoute(r: WebRequest, target: string): Promise<Response> {
  const sent = await formArgs(r.req, ["action", "keys", "text", "expected_message", "back", "card"]);
  const back = respondBack(sent.back);
  const said = (status: BlockedRespondStatus, toast: string): Response => {
    if (status === "sent") {
      changed(r.web());
      // Most CLIs emit their post-answer OSC 7501 status a beat after hc keys returns; poke once more so Deck/Peek clear promptly.
      setTimeout(() => changed(r.web()), 350);
    }
    if (wantsJson(r.req)) {
      return Response.json(
        status === "sent" ? { ok: true, status, toast } : { ok: false, status, toast, error: { code: status.toUpperCase(), message: toast } },
        { status: RESPOND_STATUS[status] },
      );
    }
    if (status === "sent") return new Response(null, { status: 303, headers: { location: back } });
    const params: Record<string, string> = { why: toast };
    if (back === "/" && typeof sent.card === "string") params.failed = sent.card;
    return new Response(null, { status: 303, headers: { location: `${back}?${new URLSearchParams(params)}` } });
  };
  if (!r.canChange) return said("error", "Pair this device to answer an agent's prompt.");
  const action = sent.action;
  if (action !== "keys" && action !== "text") return said("error", "That answer didn't say whether to press keys or type text, so nothing was sent.");
  const facts = await pageFacts(r.web());
  let s: Session | null = null;
  try {
    s = findTarget(facts, sessionsOf(facts), target).session;
  } catch (err) {
    if (!notFound(err)) throw err;
  }
  if (!s?.terminal || holdOf(s) !== "herdr") return said("gone", "This agent has no Herdr terminal in reach to answer from.");
  try {
    const result = await respondToBlockedTerminal(r.web().verbs.backends.hc, s.terminal.ref, {
      action,
      keys: formKeys(sent.keys),
      ...(action === "text" ? { text: sent.text } : {}),
      ...(typeof sent.expected_message === "string" ? { expectedMessage: sent.expected_message } : {}),
    });
    if (result.ok) logInfo("ui", "prompt_answered", { target, action });
    return result.ok ? said("sent", action === "text" ? "Sent your answer." : "Answered.") : said(result.status, result.message);
  } catch (err) {
    logWarn("ui", "prompt_answer_failed", { target, ...toErrorPayload(err) });
    return said("error", err instanceof Error ? err.message : String(err));
  }
}

async function formArgs(req: Request, names: string[]): Promise<Record<string, unknown>> {
  const form = await req.clone().formData().catch(() => null);
  return Object.fromEntries(names.flatMap((n) => {
    const v = form?.get(n);
    return typeof v === "string" ? [[n, v]] : [];
  }));
}

// ── Settings ────────────────────────────────────────────────────────────────

const STATS_RANGES: readonly StatsRange[] = ["7d", "30d", "90d", "all"];
const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];

/** What a Settings tab shows, read as its verb reads it (or, for what no verb changes, from its module). */
async function settingsBody(r: WebRequest, web: WebContext, tab: SettingsTab, params: URLSearchParams): Promise<SettingsBody> {
  const ctx = verbContext(web, null);
  switch (tab) {
    case "config": {
      const r = await verbNamed("config.show").handler({}, ctx);
      return { tab, config: r.config as UserConfig, path: r.path as string };
    }
    case "projects":
      return { tab, projects: (await verbNamed("project.list").handler({ all: true }, ctx)).projects as Extract<SettingsBody, { tab: "projects" }>["projects"] };
    case "chrome": {
      const host = r.url.hostname || "127.0.0.1";
      const port = r.url.port || (r.url.protocol === "https:" ? "443" : "80");
      return {
        tab,
        build: readExtensionBuildInfo(),
        host,
        port,
        token: r.canChange ? ensureChromeToken() : null,
      };
    }
    case "devices": {
      const r = await verbNamed("device.list").handler({}, ctx);
      return { tab, devices: r.devices as Device[], requirePairing: r.requirePairing as boolean };
    }
    case "doctor": {
      // doctor runs behind the pages (context.ts): the last answer, or none yet.
      let checks: Extract<SettingsBody, { tab: "doctor" }>["checks"] = null;
      try {
        checks = web.verbs.tidy.doctor();
      } catch {
        checks = null;
      }
      return { tab, checks };
    }
    case "logs": {
      const asked = params.get("level");
      const level = LOG_LEVELS.find((l) => l === asked) ?? null;
      return { tab, level, entries: readLogs({ limit: 200, ...(level ? { level } : {}) }) };
    }
    case "stats": {
      const asked = params.get("range");
      const range = STATS_RANGES.find((x) => x === asked) ?? "30d";
      return { tab, range, stats: buildStats({ range, now: web.verbs.now() }) };
    }
  }
}

async function settingsView(r: WebRequest, tab: SettingsTab): Promise<SettingsView> {
  const web = r.web();
  const facts = await pageFacts(web);
  const done = r.url.searchParams.get("done");
  const why = r.url.searchParams.get("why");
  // Revoke's first press came without the script: Devices asks for the second, armed with the token it must bring.
  const armedId = Number(r.url.searchParams.get("armed"));
  const token = r.url.searchParams.get("token");
  const left = tab === "devices" && Number.isSafeInteger(armedId) && armedId > 0 ? confirmedRun(token, "revoke", String(armedId), web.verbs.now()) : null;
  return {
    body: await settingsBody(r, web, tab, r.url.searchParams),
    frame: frameFrom(web, facts, sessionsOf(facts), { canChange: r.canChange, machine: r.machine }),
    requirePairing: loadUserConfig().require_pairing,
    now: facts.now,
    done: done !== null && (SETTINGS_DONE as readonly string[]).includes(done) ? { what: done as SettingsDone, name: r.url.searchParams.get("name") } : null,
    refused: why === null ? null : { why, field: r.url.searchParams.get("field") },
    armed: left && { id: armedId, token: token!, ms: left.ms },
  };
}

// ── S4-G: what the Ticket and Memory pages borrow (web/ticket.ts RouteKit) ──
const S4G_KIT: RouteKit = { pageFacts, frameFrom, changed, verbContext, htmlResponse, act };

// ── S4-F: the Chart's pages and actions ─────────────────────────────────────

/** An address with `params` as its query. */
const withQuery = (path: string, params: Record<string, string>): string => {
  const q = new URLSearchParams(params).toString();
  return q ? `${path}?${q}` : path;
};

/** The event a Chart action wrote: its result's, or its one edit's (ticket.edit); null when it changed nothing. */
function eventOf(res: VerbResult): number | null {
  if (typeof res.event === "number") return res.event;
  const edits = res.edits as { event: number }[] | undefined;
  return edits?.[0]?.event ?? null;
}

/**
 * A Chart action: the verb, with args read as its table reads them, then
 * back to the page it came from (`back`), saying what it did, with Undo
 * when its event can be taken back (C3); `to` sends it elsewhere instead
 * (a view just saved, one just removed). A refusal goes back with why, the
 * field and the form it was about, and what he sent (`kept`), for the
 * form to show again (A7). As JSON for the page's script, the same.
 */
function chartAct(
  r: WebRequest,
  verb: string,
  args: () => Record<string, unknown>,
  page: { path: string; keep: Record<string, string> },
  kept: Record<string, unknown>,
  o: { to?: (res: VerbResult) => string | null; field?: string; fresh?: () => Record<string, string> } = {},
): Promise<Response> {
  const keep = Object.fromEntries(Object.entries(kept).filter((e): e is [string, string] => typeof e[1] === "string"));
  return act(
    r,
    verb,
    () => readArgs(verbNamed(verb), args(), (a) => `Give its ${a.name}.`),
    (res) => {
      const id = eventOf(res);
      const e = id === null ? null : getEvent(id);
      const said = sealed(e ? { done: "chart", event: String(e.id) } : { done: "same" });
      const dest = o.to?.(res) ?? null;
      return {
        toast: e ? chartToast(e, toastNames()) : "Nothing changed.",
        undo: e ? undoAction(e) : null,
        said,
        to: dest === null ? withQuery(page.path, { ...page.keep, ...said }) : withQuery(dest, said),
      };
    },
    page.path,
    { keep: { ...page.keep, ...keep }, field: o.field, fresh: o.fresh, seal: sealed },
  );
}

/** The Chart archives nothing: a ticket is archived with its reason, on its own page (the S4-F review's 13). One archived already may stay so. */
function notArchived(ticket: string, status: unknown): unknown {
  if (status === "archived" && getTicketBySlug(ticket)?.status !== "archived") {
    throw new DevhqError("A ticket is archived with its reason, on its own page. Nothing was changed.", "USAGE", { field: "status" });
  }
  return status;
}

/** A change made from the Chart always says what its editor showed, so one made on what is no longer there is refused. */
function shown(was: unknown): string {
  if (typeof was !== "string") throw new DevhqError("The page didn't say what it showed, so nothing was changed. Reload it and try again.", "USAGE", { field: "was" });
  return was;
}

/**
 * The Chart's routes (ui-spec 2.2): GET /chart, a view its address writes,
 * and /chart/view/:id, a saved one; and its actions, each a form post to
 * one verb. A ticket's status, title and place (ticket.status,
 * ticket.edit, ticket.rank), "+ Ticket" (ticket.new), a
 * view saved, moved or removed (view.*), and a toast's Undo (undo).
 */
async function chartRoute(r: WebRequest): Promise<Response | null> {
  const { req, url } = r;
  const path = url.pathname;
  if (req.method === "GET" || req.method === "HEAD") {
    const saved = /^\/chart\/view\/([1-9]\d*)$/.exec(path);
    if (path !== "/chart" && !saved) return null;
    // C7: the Chart link's bare /chart opens the first view in his list; with none saved, the built default is drawn here.
    if (!saved && url.search === "") {
      const home = chartHome(listViews());
      if (home !== "/chart") return new Response(null, { status: 303, headers: { location: home } });
    }
    const who: Asker = { canChange: r.canChange, machine: r.machine };
    if (!saved && url.searchParams.has("apply")) {
      // The view form's Apply: to the view's one address, which reads, keeps and saves as it is.
      const { spec, bad } = chartSpecOf(url.searchParams);
      if (!bad) return new Response(null, { status: 303, headers: { location: chartAddress(spec, fromOf(url.searchParams.get("from"))) } });
    }
    const v = chartFrom(r.web(), await pageFacts(r.web()), who, saved ? Number(saved[1]) : null, url.searchParams);
    return htmlResponse(chartPage(v), v.gone ? 404 : 200);
  }
  if (req.method !== "POST") return null;
  const onTicket = /^\/chart\/t\/([^/]+)\/(status|title|rank)$/.exec(path);
  if (onTicket) {
    const ticket = decodeURIComponent(onTicket[1]);
    const what = onTicket[2] as RowForm;
    const sent = await formArgs(req, ["back", "status", "value", "before", "after", "was", "anchor-was"]);
    const page = chartBack(sent.back);
    const form = rowFormId(ticket, what);
    // A row's form has one field, which its refusal is said beside; its script takes what the ticket has now, though the ticket left the view.
    const o = {
      field: ROW_FIELD[what] ?? undefined,
      fresh: (): Record<string, string> => {
        const t = what === "rank" ? null : getTicketBySlug(ticket);
        return t ? { was: shownWas(what, t) } : {};
      },
    };
    switch (what) {
      case "status":
        return chartAct(r, "ticket.status", () => ({ ticket, status: notArchived(ticket, sent.status), was: shown(sent.was) }), page, { form, value: sent.status }, o);
      case "title":
        return chartAct(r, "ticket.edit", () => ({ ticket, field: "title", value: sent.value, was: shown(sent.was) }), page, { form, value: sent.value }, o);
      case "rank":
        return chartAct(r, "ticket.rank", () => ({ ticket, before: sent.before, after: sent.after, was: shown(sent.was), "anchor-was": shown(sent["anchor-was"]) }), page, { form }, o);
    }
  }
  if (path === "/chart/tickets") {
    const sent = await formArgs(req, ["back", "form", "title", "project", "status"]);
    const given = (k: string) => (typeof sent[k] === "string" && sent[k] !== "" ? sent[k] : undefined);
    return chartAct(r, "ticket.new", () => ({ title: sent.title, project: given("project"), status: given("status") }), chartBack(sent.back), {
      form: sent.form === "new" || (typeof sent.form === "string" && sent.form.startsWith("add:")) ? sent.form : "new",
      "n-title": sent.title,
      "n-project": sent.project,
      "n-status": sent.status,
    });
  }
  if (path === "/chart/views") {
    const sent = await formArgs(req, ["back", "name", "query", "view"]);
    const view = (res: VerbResult) => (res.view as { id: number }).id;
    return chartAct(r, "view.save", () => ({ name: sent.name, query: sent.query ?? "", view: sent.view }), chartBack(sent.back), { form: "save", "v-name": sent.name }, { to: (res) => `/chart/view/${view(res)}` });
  }
  const onView = /^\/chart\/views\/([1-9]\d*)\/(rm|move)$/.exec(path);
  if (onView) {
    const sent = await formArgs(req, ["back", "to"]);
    const page = chartBack(sent.back);
    const view = `#${onView[1]}`;
    // A view removed from its own page goes where the Chart link lands now (C7); from another, back there.
    if (onView[2] === "rm") return chartAct(r, "view.rm", () => ({ view }), page, { form: "this" }, { to: () => (page.path === `/chart/view/${onView[1]}` ? chartHome(listViews()) : null) });
    return chartAct(r, "view.move", () => ({ view, to: sent.to }), page, { form: "this" });
  }
  const undo = /^\/chart\/undo\/([1-9]\d*)$/.exec(path);
  if (undo) {
    const page = chartBack((await formArgs(req, ["back"])).back);
    const id = Number(undo[1]);
    return act(
      r,
      "undo",
      () => {
        // Only an Undo its own toast offered, of a change made here: never any undoable event in the ledger (the S4-F review's 1).
        const e = getEvent(id);
        if (!undoOffered(id, url.searchParams.get("k")) || !e || !isChartChange(e)) {
          throw new DevhqError("That isn't a change the Chart can take back: only one made here, from its own toast, since devhq last started. Nothing was changed.", "NOT_UNDOABLE_HERE");
        }
        return readArgs(verbNamed("undo"), { event: undo[1] }, () => "Which change?");
      },
      () => {
        const said = sealed({ done: "undone" });
        return { toast: "Undone.", undo: null, said, to: withQuery(page.path, { ...page.keep, ...said }) };
      },
      page.path,
      { keep: { ...page.keep, form: "undo" }, seal: sealed },
    );
  }
  return null;
}

// ── The router ──────────────────────────────────────────────────────────────

/** The response for a page route, or null for a path that isn't one. */
export async function webRoute(r: WebRequest): Promise<Response | null> {
  const { req, url } = r;
  const path = url.pathname;
  const get = req.method === "GET" || req.method === "HEAD";

  if (get && path.startsWith("/assets/")) return assetResponse(decodeURIComponent(path.slice("/assets/".length)), url.searchParams.get("v"));

  // ── S4-A: a folder workspace's shots/, fenced (web/shots.ts) ──
  const shot = get ? shotRoute(req, path) : null;
  if (shot) return shot;

  // ── S4-G: the Ticket page (its regions, edits, images), and a project's memory ──
  const g = (await ticketRoute(r, S4G_KIT)) ?? (await memoryRoute(r, S4G_KIT));
  if (g) return g;

  // ── S4-H: the palette's results, and agent.open's page, the chat or Peek (web/palette.ts) ──
  const h = get ? await paletteRoute(r, S4G_KIT) : null;
  if (h) return h;

  if (get && path === "/") {
    // A Remove's first press came without the script: Tidy asks for the second, armed with the token it must bring.
    const armedId = Number(url.searchParams.get("armed"));
    const token = url.searchParams.get("token");
    const left = Number.isSafeInteger(armedId) && armedId > 0 ? confirmedRun(token, "remove", String(armedId), r.web().verbs.now()) : null;
    const merged = left ? shownLine(armedId, r.web().verbs.now()) : null;
    const armed = left && merged && "ws" in merged ? { event: armedId, token: token!, ms: left.ms, also: alsoOf(merged.ws) } : null;
    const v = await deckView(r.web(), { range: rangeOf(url.searchParams), canChange: r.canChange, machine: r.machine, flash: flashOf(url.searchParams), armed });
    return htmlResponse(deckPage(v));
  }

  // ── Fleet (S4 C, ui-spec 2.3): the page, its regions, and Launch, which starts through agent.start. A start shows a
  // toast without Undo (W12); a refusal goes back to Fleet, its line beneath Launch.
  const fleetRegion = /^\/region\/(fleet\.[a-z]+)$/.exec(path);
  if (get && (path === "/fleet" || (fleetRegion && isFleetRegion(fleetRegion[1])))) {
    const v = await fleetView(r.web(), { canChange: r.canChange, machine: r.machine }, { params: url.searchParams, fresh: !fleetRegion });
    return htmlResponse(fleetRegion ? FLEET_RENDER[fleetRegion[1] as FleetRegion](v).text : fleetPage(v));
  }
  if (req.method === "POST" && path === LAUNCH_PATH) {
    const sent = await formArgs(req, [...LAUNCH_FIELDS]);
    // Each one he chose, or none: a field left out (a select with nothing it could choose) is never agent.start's default.
    const chosen = () => {
      for (const f of LAUNCH_FIELDS) {
        if (typeof sent[f] !== "string" || sent[f] === "") throw new DevhqError(`Choose its ${f === "on" ? "machine" : f}: nothing was started.`, "USAGE", { field: f });
      }
      // Only while it is ready still, checked in the claim: what this page offered may have changed since it drew it.
      return readArgs(verbNamed("agent.start"), { ...sent, ready: true }, (a) => `Choose its ${a.name}.`);
    };
    return act(
      r,
      "agent.start",
      chosen,
      (res) => ({ toast: `Started ${String(res.harness)} on ${String(sent.ticket)}.`, undo: null, said: { done: "started", ticket: String(sent.ticket), harness: String(res.harness) } }),
      "/fleet",
      // A refusal goes back with what he chose, for the form to choose it again.
      { say: true, keep: Object.fromEntries(Object.entries(sent).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== "")) },
    );
  }

  const region = /^\/region\/([^/]+)$/.exec(path);
  if (get && region) {
    const name = decodeURIComponent(region[1]);
    const who: Asker = { canChange: r.canChange, machine: r.machine };
    if (isRegion(name)) {
      const v = await deckView(r.web(), { range: rangeOf(url.searchParams), canChange: r.canChange, machine: r.machine, flash: null });
      return htmlResponse(DECK_REGIONS[name](v).text);
    }
    const chartAt = parseChartRegion(name);
    if (chartAt) return htmlResponse(chartRegion(name, chartFrom(r.web(), await pageFacts(r.web()), who, chartAt.banners ? null : chartAt.saved, url.searchParams)).text);
    const peek = parsePeekRegion(name);
    if (peek) {
      const pick = Number(url.searchParams.get("read"));
      const v = await peekFrom(r.web(), await pageFacts(r.web()), {
        target: peek.target,
        lines: linesOf(url.searchParams),
        screen: peek.part === "screen" ? "read" : "skip",
        who,
        strict: false,
        pick: Number.isSafeInteger(pick) && pick > 0 ? pick : null,
      });
      return htmlResponse(peekRegions(v)[peek.part].text);
    }
    return new Response("No such region", { status: 404 });
  }

  if (get && path === "/api/events") {
    // A HEAD's body is never read or cancelled, so a stream behind it would never end: it gets the headers alone.
    if (req.method === "HEAD") return new Response(null, { headers: STREAM_HEADERS });
    const gen = url.searchParams.get("gen");
    const watching = url.searchParams.getAll("r");
    return eventStream(r.web().hub, gen !== null && /^\d+$/.test(gen) ? Number(gen) : null, req.signal, watching.length > 0 ? watching : Object.keys(DECK_REGIONS));
  }

  if (req.method === "POST") {
    const seen = /^\/seen\/([^/]+)$/.exec(path);
    if (seen) {
      // The card it was pressed on names its run (W6), and is marked only while it stands as the Deck drew it.
      const { card } = await formArgs(req, ["card"]);
      return act(r, "seen", { ticket: decodeURIComponent(seen[1]), card: typeof card === "string" ? card : "" }, (res) => ({
        toast: "Marked seen.",
        undo: `/seen/${res.event}/undo${rangeQuery(rangeOf(url.searchParams))}`,
        said: { done: "seen", event: String(res.event), ticket: String(res.ticket) },
      }));
    }
    // Map a chat on the sea to a project, or take it off one ("" from the picker's No project).
    const mapped = /^\/sessions\/([^/]+)\/project$/.exec(path);
    if (mapped) {
      const terminal = decodeURIComponent(mapped[1]);
      const { project } = await formArgs(req, ["project"]);
      const asked = typeof project === "string" ? project.trim() : "";
      return act(r, "agent.project", asked === "" ? { terminal, clear: true } : { terminal, project: asked }, (res) => ({
        toast: res.project === null ? `Took ${terminal} off ${res.was ?? "its project"}.` : `Mapped ${terminal} to ${res.project}.`,
        undo: null,
        said: {},
      }));
    }
    // His answer to a blocked agent's prompt, from its Blocked card or Peek (amending #23 as #48 did): keys pressed or
    // text typed into its terminal on this press only, while it is blocked on the prompt the page drew. No verb does it.
    const answer = /^\/sessions\/(.+)\/respond$/.exec(path);
    if (answer) return respondRoute(r, decodeURIComponent(answer[1]));
    const undo = /^\/seen\/(\d+)\/undo$/.exec(path);
    if (undo) {
      return act(r, "seen.undo", { event: Number(undo[1]) }, () => ({ toast: "Undone. It is waiting again.", undo: null, said: { done: "unseen" } }));
    }
    const review = /^\/reviews\/([^/]+)\/(\d+)\/open$/.exec(path);
    if (review) {
      const { to, project } = await formArgs(req, ["to", "project"]);
      return act(r, "review.open", { ticket: decodeURIComponent(review[1]), pr: Number(review[2]), ...(to === "review" || to === "terminal" ? { to } : {}), ...(project ? { project } : {}) }, (res) => {
        const dest = res.to as { kind: "chat" | "terminal" | "review"; url: string };
        // review.open checked it; a redirect off devhq is checked again where it is made, and one on it is Peek's.
        const fine = dest.kind === "chat" ? isChatUrl(dest.url) : dest.kind === "terminal" ? dest.url.startsWith("/run/") : isPullRequestUrl(dest.url);
        if (!fine) throw new DevhqError(`devhq won't send you to ${dest.url}.`, "NO_DESTINATION");
        return { toast: dest.kind === "chat" ? "Opened the chat." : dest.kind === "terminal" ? "Opened its terminal." : "Opened the review.", undo: null, said: {}, to: dest.url };
      });
    }
    // Start an agent, or carry its conversation on (W4, W5, W16, the Chart's quiet Start, Peek's gone state).
    // Starting one shows a toast without Undo (W12).
    const launch = /^\/(start|resume)\/([^/]+)$/.exec(path);
    if (launch) {
      const [, how, slug] = launch;
      const ticket = decodeURIComponent(slug);
      const { back: from } = await formArgs(req, ["back"]);
      // The Chart's quiet Start comes back to the view it was pressed on (its address, `back`).
      const chart = from === "chart" || (typeof from === "string" && from.startsWith("/chart")) ? chartBack(from === "chart" ? "/chart" : from) : null;
      const to = chart ? chart.path : from === "peek" ? `/run/${encodeURIComponent(ticket)}` : from === "ticket" ? ticketHref(ticket) : null;
      return act(
        r,
        how === "start" ? "agent.start" : "agent.resume",
        { ticket },
        (res) => {
          const harness = String(res.harness);
          return {
            toast: `${how === "start" ? "Started" : "Resumed"} ${harness} on ${ticket}.`,
            undo: null,
            said: { done: how === "start" ? "started" : "resumed", ticket, harness },
            ...(chart ? { to: withQuery(chart.path, chart.keep) } : {}),
          };
        },
        to,
        // The Chart believes only what the server signed (chart.ts saidOf): its quiet Start's refusal is said there.
        chart ? { seal: sealed, keep: chart.keep } : {},
      );
    }
    // Stop asks twice (P3). A press without a token the server issued (the first, or one whose token lapsed or was
    // used) gets one for the second, naming the run the page showed: as JSON for the page's script, or, with scripts
    // off, as Peek asking. Only a press that brings it back stops anything, once, and only that run: the verb refuses
    // another. A token for no run (a session he started by hand) stops no run, so never one that began since.
    const stop = /^\/stop\/([^/]+(?:\/[^/]+)?)$/.exec(path);
    if (stop) {
      const target = decodeURIComponent(stop[1]);
      // The Ticket page's Stop comes back to it (S4-G); Peek's to Peek.
      const { run, token, back: from } = await formArgs(req, ["run", "token", "back"]);
      const here = from === "ticket" ? ticketHref(target) : `/run/${encodeURIComponent(target)}`;
      const now = r.web().verbs.now();
      const confirmed = spendToken(typeof token === "string" ? token : null, "stop", target, now);
      if ("why" in confirmed) {
        const runId = Number(run);
        const issued = confirmToken("stop", target, Number.isSafeInteger(runId) && runId > 0 ? runId : null, now);
        if (wantsJson(req)) return Response.json(asksAgain(issued, confirmed.why));
        const q = new URLSearchParams({ stop: issued, ...(confirmed.why ? { why: confirmed.why } : {}) });
        return new Response(null, { status: 303, headers: { location: `${here}?${q}` } });
      }
      return act(r, "agent.stop", { target, ...(confirmed.run === null ? { "no-run": true } : { run: confirmed.run }) }, (res) => ({ toast: !res.ended ? "Nothing was running to stop." : res.resumable ? "Stopped. Its conversation can be resumed." : "Stopped.", undo: null, said: {} }), here);
    }
    // Track it (P9): a session started by hand put on a ticket, an open one or a new one, in one action. It destroys
    // nothing and nothing undoes it, so a toast without Undo (W12), and Peek at the ticket's address. A refusal goes
    // back to this Peek, its fold open, saying why.
    const track = /^\/track\/([^/]+(?:\/[^/]+)?)$/.exec(path);
    if (track) {
      const target = decodeURIComponent(track[1]);
      const fields = await formArgs(req, [...TRACK_FIELDS]);
      const asked: Record<string, string> =
        fields.ticket !== undefined
          ? { ticket: String(fields.ticket ?? "") }
          : { title: String(fields.title ?? ""), project: String(fields.project ?? "") };
      return trackAct(r, target, asked);
    }
    // Tidy's Mark it removed, for a workspace whose folder is gone: it destroys nothing, so one press and no Undo (W12).
    // A folder that is there is removed only by a press asked twice (N3): the verb's mark-removed refuses it, under its
    // lock, however the workspace was named.
    if (path === "/workspaces/cleanup") {
      const { project, branch } = await formArgs(req, ["project", "branch"]);
      return act(r, "workspace.cleanup", { branch, ...(project ? { project } : {}), "mark-removed": true }, removedDone);
    }
    // Tidy's Remove it, for a merged workspace (W16): it can't be undone, so it asks twice (N3), as Stop does: a press
    // without a token the server issued gets one for the second, with what else goes, as JSON for the script or, with
    // scripts off, as the Deck asking. Whether Tidy shows the line is read after the token is spent (a press on one it
    // hides is refused, never armed), and the second press runs workspace.cleanup --merged, which removes it only if it
    // is merged by what is true then, GitHub asked, under the workspace's lock. A press while another is removing it
    // waits for that one and is told how it went. A refusal leaves the line, saying why beneath it.
    const remove = /^\/workspaces\/merged\/(\d+)\/remove$/.exec(path);
    if (remove) {
      const event = Number(remove[1]);
      const { token } = await formArgs(req, ["token"]);
      const now = r.web().verbs.now();
      const confirmed = spendToken(typeof token === "string" ? token : null, "remove", String(event), now);
      const refuse = (e: DevhqError) => act(r, "workspace.cleanup", () => { throw e; }, removedDone);
      const racing = removing.get(event);
      if (racing) return refuse((await racing) ?? new DevhqError(LINE_GONE, "NOT_MERGED"));
      if ("why" in confirmed) {
        const found = shownLine(event, now);
        if ("refused" in found) return refuse(found.refused);
        const issued = confirmToken("remove", String(event), null, now);
        if (wantsJson(req)) return Response.json({ ...asksAgain(issued, confirmed.why), also: alsoOf(found.ws) });
        return back(url, { armed: String(event), token: issued, ...(confirmed.why ? { why: confirmed.why } : {}) });
      }
      let settle: (refused: DevhqError | null) => void = () => {};
      removing.set(event, new Promise((resolve) => (settle = resolve)));
      try {
        return await act(r, "workspace.cleanup", { merged: event }, removedDone, null, { settled: settle });
      } finally {
        settle(null);
        removing.delete(event);
      }
    }
    // Settings (2.8): each change a form post to its verb and a redirect back to its tab, saying what happened. Config's
    // autosave posts the same form asking for JSON: act answers {ok, toast, result: {config, changed}}, or a refusal
    // {ok: false, error: {code, message, field}} that the script says beneath its field.
    if (path === "/settings/config") {
      const fields = await formArgs(req, [...EDITABLE_SETTINGS]);
      // The form always sends its checkbox's field when ticked, and nothing when not.
      const asked = { ...fields, quiet_nudges: fields.quiet_nudges === "true" ? "true" : "false" };
      const verb = verbNamed("config.set");
      return act(
        r,
        "config.set",
        () => readArgs(verb, asked, (a) => `${a.name} needs a value.`),
        (res) => {
          const what = (res.changed as string[]).length > 0 ? "saved" : "unchanged";
          return { toast: what === "saved" ? "Saved." : "Nothing changed.", undo: null, said: { done: what } };
        },
        "/settings/config",
        { say: true },
      );
    }
    if (path === "/settings/projects/add") {
      const fields = await formArgs(req, ["source", "name", "dir"]);
      const asked = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== ""));
      return act(
        r,
        "project.add",
        () => readArgs(verbNamed("project.add"), asked, (a) => `Give its ${a.name === "source" ? "git URL or path" : a.name}.`),
        (res) => {
          const name = (res.project as { name: string }).name;
          return { toast: `Registered ${name}.`, undo: null, said: { done: "added", name } };
        },
        "/settings/projects",
        { say: true, at: "h-add" },
      );
    }
    // A project's details, from its page: its name and repo's folder, saved together by project.edit. Saved,
    // the page at the name it has now says what changed; refused, the page comes back with his text and why beside the
    // field it was about. Its own path, as …/edit is the file editor's save.
    const details = /^\/settings\/projects\/([^/]+)\/details$/.exec(path);
    if (details) {
      const project = decodeURIComponent(details[1]);
      // The form sends both; a field not sent stays as it is, and one sent empty is refused.
      const sent = (await formArgs(req, ["name", "repo"])) as Record<string, string>;
      return act(
        r,
        "project.edit",
        () => readArgs(verbNamed("project.edit"), { project, ...sent }, (a) => `Give its ${a.name}.`),
        (res) => {
          const e = res as unknown as ProjectEdit;
          const done = { changed: e.changed, was: e.name === e.was ? null : e.was, yamlUpdated: e.yamlUpdated, yamlRefused: e.yamlRefused };
          const said = detailsQuery(done);
          return { toast: detailsSaid(e.name, done), undo: null, said, to: `${filesHref({ kind: "project", name: e.name })}?${new URLSearchParams(said)}` };
        },
        filesHref({ kind: "project", name: project }),
        { keep: sent, at: "h-details" },
      );
    }
    const archive = /^\/settings\/projects\/([^/]+)\/(archive|unarchive)$/.exec(path);
    if (archive) {
      const name = decodeURIComponent(archive[1]);
      const how = archive[2] as "archive" | "unarchive";
      return act(
        r,
        `project.${how}`,
        { name },
        () => ({ toast: how === "archive" ? `Archived ${name}.` : `${name} is back.`, undo: null, said: { done: `${how}d`, name } }),
        "/settings/projects",
        { say: true },
      );
    }
    // Revoke asks twice (N3), as Stop does: a press without a token the server issued gets one for the second, as JSON
    // for the page's script or, with scripts off, as Devices asking. The device this request comes from is never
    // revoked from here, not even asked: that would leave this browser unable to change anything, Revoke included.
    const revoke = /^\/settings\/devices\/(\d+)\/revoke$/.exec(path);
    if (revoke) {
      const id = Number(revoke[1]);
      const here = settingsPath("devices");
      const revoked = (res: VerbResult): Done => ({ toast: `Revoked ${(res.device as Device).name}.`, undo: null, said: { done: "revoked", name: (res.device as Device).name } });
      if (r.device?.id === id) {
        const why = `This is the device you're using, so devhq won't revoke it from here. Revoke it from another paired device, or run devhq pair --revoke ${id} on ${r.machine}.`;
        return act(r, "device.revoke", () => { throw new DevhqError(why, "SELF_REVOKE"); }, revoked, here, { say: true });
      }
      const { token } = await formArgs(req, ["token"]);
      const now = r.web().verbs.now();
      const confirmed = spendToken(typeof token === "string" ? token : null, "revoke", String(id), now);
      if ("why" in confirmed) {
        const issued = confirmToken("revoke", String(id), null, now);
        if (wantsJson(req)) return Response.json(asksAgain(issued, confirmed.why));
        return back(url, { armed: String(id), token: issued, ...(confirmed.why ? { why: confirmed.why } : {}) }, here);
      }
      return act(r, "device.revoke", { id }, revoked, here, { say: true });
    }
  }

  // ── S4-J: the file editors under Settings › Projects (web/project-files.ts) ──
  const files = await projectFilesRoute(r, S4G_KIT);
  if (files) return files;

  if (get && (path === "/settings" || path === "/settings/")) return new Response(null, { status: 303, headers: { location: settingsPath("config") } });
  const settings = /^\/settings\/([a-z]+)$/.exec(path);
  if (get && settings) {
    const tab = settings[1];
    if (!isSettingsTab(tab)) return null;
    return htmlResponse(settingsPage(await settingsView(r, tab)));
  }

  // ── S4-F: the full Chart (ui-spec 2.2): its pages and its actions (chartRoute) ──
  if (path === "/chart" || path.startsWith("/chart/")) {
    const res = await chartRoute(r);
    if (res) return res;
  }
  // A target is a ticket, a run, or a terminal; a terminal on another machine may come with its slash unencoded.
  const run = /^\/run\/([^/]+(?:\/[^/]+)?)$/.exec(path);
  if (get && run) {
    const target = decodeURIComponent(run[1]);
    const facts = await pageFacts(r.web());
    const who: Asker = { canChange: r.canChange, machine: r.machine };
    // Stop's first press came without the script: the page asks for the second, with the token it must bring.
    const asked = url.searchParams.get("stop");
    const armed = asked === null ? null : confirmedRun(asked, "stop", target, r.web().verbs.now());
    try {
      return htmlResponse(
        peekPage(
          await peekFrom(r.web(), facts, {
            target,
            lines: linesOf(url.searchParams),
            screen: "wait",
            who,
            strict: true,
            stopArmed: armed && { token: asked!, run: armed.run, ms: armed.ms },
            toast: url.searchParams.get("why") ?? trackedToast(url.searchParams, target, facts),
            trackOpen: url.searchParams.get("track") === "1" || url.searchParams.get("field") !== null,
            trackAsked: trackAskedOf(url.searchParams),
          }),
        ),
      );
    } catch (err) {
      if (!notFound(err)) throw err;
      const sessions = sessionsOf(facts);
      return htmlResponse(peekMissingPage(err.message, err.detail?.hint ?? null, frameFrom(r.web(), facts, sessions, who)), 404);
    }
  }
  return null;
}
