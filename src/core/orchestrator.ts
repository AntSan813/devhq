/**
 * Per-project Orchestrator agents.
 *
 * Uses devhq's project registry (`lookupProject` / `findProject`) and Herdr
 * (`hc`) terminal launcher directly — never rolls a parallel Herdr client and
 * never sends keys into a live session.
 *
 * Harness and optional model default to `orchestrator_harness` (default
 * `"claude"`) and `orchestrator_model` (default harness default) from
 * `~/.devhq/config.yaml`, and can be overridden per invocation.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { DevhqError } from "../ui";
import { HARNESS } from "./agents/harness";
import type { HarnessId } from "./harness-id";
import { PARENT_SESSION_VARS } from "./agents/harness/shared";
import {
  isOrchestratorTerminal,
  ORCHESTRATOR_ROLE,
  orchestratorProjectOf,
  PROJECT_LABEL,
  ROLE_LABEL,
  type TerminalFacts,
  type TerminalRef,
} from "./agents/terminal";
import { hcAddress } from "./agents/terminal-hc";
import { defaultBackends, type TerminalBackends } from "./facts";
import { logWarn, toErrorPayload } from "./logger";
import { devhqDir, isThere } from "./paths";
import { lookupProject } from "./project-picker";
import { findProject } from "./registry";
import { DEFAULT_ORCHESTRATOR_HARNESS, loadUserConfig, sanitizeOrchestratorHarness } from "./user-config";

export const ORCHESTRATOR_DEFAULT_HARNESS: HarnessId = DEFAULT_ORCHESTRATOR_HARNESS;

/** Bundled orchestrator brief template shipped with devhq. */
export const ORCHESTRATOR_TEMPLATE = join(import.meta.dir, "..", "..", "templates", "agents", "ORCHESTRATOR.md");

export interface OrchestratorInfo {
  project: string;
  repoPath: string | null;
  /** Herdr Core address (e.g. `"t4"`). */
  terminal: string;
  ref: TerminalRef;
  /** Human-readable display label (e.g. `"ledger-api Orchestrator"`). */
  name: string;
  /** Herdr `--name` identifier (e.g. `"ledger-api-orchestrator"`), when set. */
  terminalName: string | null;
  status: TerminalFacts["status"];
  cwd: string;
  attach: string[];
  facts: TerminalFacts | null;
}

export interface StartOrchestratorOptions {
  project: string;
  backends?: TerminalBackends;
  harness?: HarnessId;
  model?: string;
  templatePath?: string;
}

export interface StartOrchestratorResult extends OrchestratorInfo {
  /** True when a new Herdr terminal was launched; false when an existing live orchestrator was reused. */
  created: boolean;
  repoPath: string;
}

export interface StopOrchestratorOptions {
  project: string;
  backends?: TerminalBackends;
}

export interface StopOrchestratorResult {
  project: string;
  stopped: boolean;
  killed: string[];
}

// ── Pure helpers: template, labels, argv, terminal name ─────────────────────

/** Read `~/.devhq/templates/agents/ORCHESTRATOR.md` if overridden, else devhq's bundled template. */
export function orchestratorTemplate(templatePath?: string): string {
  if (templatePath) return readFileSync(templatePath, "utf8");
  const override = join(devhqDir(), "templates", "agents", "ORCHESTRATOR.md");
  if (isThere(override)) {
    try {
      return readFileSync(override, "utf8");
    } catch (err) {
      logWarn("core", "orchestrator_template_override_unread", { path: override, ...toErrorPayload(err) });
    }
  }
  return readFileSync(ORCHESTRATOR_TEMPLATE, "utf8");
}

/** Render `ORCHESTRATOR.md` with `{{project}}` and `{{repoPath}}` placeholders replaced safely. */
export function renderOrchestratorBrief(opts: { project: string; repoPath: string; template?: string; templatePath?: string }): string {
  const raw = opts.template ?? orchestratorTemplate(opts.templatePath);
  const vars: Record<string, string> = {
    project: opts.project,
    repoPath: opts.repoPath,
  };
  return raw.replace(/\{\{(project|repoPath)\}\}/g, (_, key: string) => vars[key] ?? "").trim();
}

/** Human-readable display name for a project's orchestrator. */
export function orchestratorDisplayName(project: string): string {
  return `${project} Orchestrator`;
}

/**
 * Herdr `--name` value for a project's orchestrator.
 * `hc run --name` accepts 1–32 characters of `a-z`, `0-9`, `-`, `_`.
 */
export function orchestratorTerminalName(project: string): string {
  const clean =
    project
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "project";
  const suffix = "-orchestrator";
  const maxBase = 32 - suffix.length;
  const base = clean.slice(0, maxBase).replace(/[-_]+$/g, "") || "project";
  return `${base}${suffix}`;
}

/** Herdr labels attached to every launched project orchestrator terminal. */
export function orchestratorLabels(project: string): Record<string, string> {
  return {
    [ROLE_LABEL]: ORCHESTRATOR_ROLE,
    [PROJECT_LABEL]: project,
    where: `Orchestrators / ${orchestratorDisplayName(project)}`,
  };
}

/** Command line and environment unsets for launching a project orchestrator interactively. */
export function orchestratorArgv(opts: {
  project: string;
  repoPath: string;
  harness?: HarnessId | string;
  model?: string;
  prompt?: string;
  templatePath?: string;
}): { argv: string[]; unset: string[] } {
  const cfg = loadUserConfig();
  const harness: HarnessId = opts.harness ? sanitizeOrchestratorHarness(opts.harness) : cfg.orchestrator_harness;
  const model = opts.model?.trim() || cfg.orchestrator_model || "";
  const prompt = opts.prompt ?? renderOrchestratorBrief({ project: opts.project, repoPath: opts.repoPath, templatePath: opts.templatePath });
  const binary = HARNESS[harness].binary;

  switch (harness) {
    case "claude":
      return {
        argv: [binary, ...(model ? ["--model", model] : []), "--", prompt],
        unset: [...PARENT_SESSION_VARS, "ANTHROPIC_API_KEY"],
      };
    case "codex":
      return {
        argv: [binary, "--no-alt-screen", "--no-daemon", ...(model ? ["--model", model] : []), prompt],
        unset: [...PARENT_SESSION_VARS, "CODEX_API_KEY", "OPENAI_API_KEY"],
      };
    case "pi":
      return {
        argv: [binary, "--approve", ...(model ? ["--model", model] : []), "--", prompt],
        unset: [...PARENT_SESSION_VARS],
      };
    case "agy":
      return {
        argv: [binary, ...(model ? ["--model", model] : []), "--prompt-interactive", prompt],
        unset: [...PARENT_SESSION_VARS],
      };
  }
}

// ── Live Herdr operations ───────────────────────────────────────────────────

function infoFromFacts(t: TerminalFacts, hc: TerminalBackends["hc"], fallbackRepo: string | null = null): OrchestratorInfo {
  const project = orchestratorProjectOf(t) ?? "";
  const repoPath = fallbackRepo ?? (project ? findProject(project)?.repo ?? null : null);
  return {
    project,
    repoPath,
    terminal: hcAddress(t.ref),
    ref: t.ref,
    name: orchestratorDisplayName(project || t.name || hcAddress(t.ref)),
    terminalName: t.name ?? null,
    status: t.status,
    cwd: t.cwd,
    attach: hc.attachArgv(t.ref),
    facts: t,
  };
}

/** List all live per-project orchestrator terminals on Herdr. */
export async function listOrchestrators(opts: { backends?: TerminalBackends } = {}): Promise<OrchestratorInfo[]> {
  const backends = opts.backends ?? defaultBackends();
  const terminals = await backends.hc.list({ machine: null, labels: { [ROLE_LABEL]: ORCHESTRATOR_ROLE } });
  return terminals
    .filter((t) => t.state === "live" && isOrchestratorTerminal(t) && orchestratorProjectOf(t) !== null)
    .map((t) => infoFromFacts(t, backends.hc))
    .sort((a, b) => a.project.localeCompare(b.project) || a.terminal.localeCompare(b.terminal));
}

const inFlightStarts = new Map<string, Promise<StartOrchestratorResult>>();

/**
 * Start a project's orchestrator in Herdr, or reuse its existing
 * live orchestrator terminal (strictly idempotent: max 1 live orchestrator per
 * project).
 */
export async function startOrchestrator(opts: StartOrchestratorOptions): Promise<StartOrchestratorResult> {
  const project = opts.project.trim();
  if (!project) {
    throw new DevhqError("Project name is required.", "USAGE", { field: "project" });
  }
  // Resolve project from registry up front so invalid names/missing dirs fail immediately.
  const picked = lookupProject(project, { requireRepoOnDisk: true });

  const inflight = inFlightStarts.get(project);
  if (inflight) {
    const first = await inflight;
    return { ...first, created: false };
  }

  const launchPromise = startOrchestratorOnce({ ...opts, project: picked.name }, picked.repo);
  inFlightStarts.set(project, launchPromise);
  try {
    return await launchPromise;
  } finally {
    if (inFlightStarts.get(project) === launchPromise) {
      inFlightStarts.delete(project);
    }
  }
}

async function startOrchestratorOnce(opts: StartOrchestratorOptions, repoPath: string): Promise<StartOrchestratorResult> {
  const backends = opts.backends ?? defaultBackends();
  const hc = backends.hc;
  const project = opts.project;

  const findExisting = async (): Promise<TerminalFacts | null> => {
    const live = await hc.list({
      machine: null,
      labels: { [ROLE_LABEL]: ORCHESTRATOR_ROLE, [PROJECT_LABEL]: project },
    });
    return live.find((t) => t.state === "live" && isOrchestratorTerminal(t) && orchestratorProjectOf(t) === project) ?? null;
  };

  const existing = await findExisting();
  if (existing) {
    return {
      ...infoFromFacts(existing, hc, repoPath),
      repoPath,
      created: false,
    };
  }

  const { argv, unset } = orchestratorArgv({
    project,
    repoPath,
    harness: opts.harness,
    model: opts.model,
    templatePath: opts.templatePath,
  });
  const termName = orchestratorTerminalName(project);

  let ref: TerminalRef;
  try {
    ref = await hc.run({
      machine: null,
      argv,
      unset,
      cwd: repoPath,
      labels: orchestratorLabels(project),
      name: termName,
    });
  } catch (err) {
    // Another process launched the same project's orchestrator concurrently.
    if (err instanceof DevhqError && err.code === "HC_NAME_TAKEN") {
      const raced = await findExisting();
      if (raced) {
        return {
          ...infoFromFacts(raced, hc, repoPath),
          repoPath,
          created: false,
        };
      }
    }
    throw err;
  }

  let facts: TerminalFacts | null = null;
  try {
    facts = await hc.get(ref);
  } catch {
    // Launch succeeded; facts read is best-effort.
  }

  return {
    created: true,
    project,
    repoPath,
    terminal: hcAddress(ref),
    ref,
    name: orchestratorDisplayName(project),
    terminalName: facts?.name ?? termName,
    status: facts?.status ?? "unknown",
    cwd: facts?.cwd ?? repoPath,
    attach: hc.attachArgv(ref),
    facts,
  };
}

/** Stop the live orchestrator terminal(s) for `project`. Idempotent if none are live. */
export async function stopOrchestrator(opts: StopOrchestratorOptions): Promise<StopOrchestratorResult> {
  const project = opts.project.trim();
  if (!project) {
    throw new DevhqError("Project name is required.", "USAGE", { field: "project" });
  }
  const backends = opts.backends ?? defaultBackends();
  const hc = backends.hc;
  const live = await hc.list({
    machine: null,
    labels: { [ROLE_LABEL]: ORCHESTRATOR_ROLE, [PROJECT_LABEL]: project },
  });
  const matching = live.filter((t) => t.state === "live" && isOrchestratorTerminal(t) && orchestratorProjectOf(t) === project);

  if (matching.length === 0) {
    // Reject typos for unregistered projects when nothing is running under that label.
    lookupProject(project);
    return { project, stopped: false, killed: [] };
  }

  const killed: string[] = [];
  for (const t of matching) {
    await hc.kill(t.ref);
    killed.push(hcAddress(t.ref));
  }
  return { project, stopped: true, killed };
}
