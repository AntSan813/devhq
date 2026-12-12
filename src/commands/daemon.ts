import { chmodSync, openSync } from "fs";
import { spawnSync } from "child_process";
import {
  baseDomain,
  caddyfileNow,
  caddyfilePath,
  caddyStatus,
  detectCaddy,
  isProcessRunning,
  logPath,
  readCaddyPid,
  removeCaddyPid,
  writeCaddyPid,
  writeCaddyfile,
  urlFor,
} from "../core/caddy";
import { caddyEnvPath, CLOUDFLARE_TOKEN_VAR, readCaddyEnvFile } from "../core/previews";
import {
  bold,
  cyan,
  dim,
  green,
  info,
  log,
  red,
  step,
  success,
  warn,
  whatsNext,
  DevhqError,
} from "../ui";
import { parseArgs } from "../core/args";

const SUB_USAGE = `Usage: devhq daemon <start|stop|status|reload>

  start    Write ~/.devhq/Caddyfile from the registry and spawn Caddy in
           the background with it, and with the variables in
           ~/.devhq/caddy.env (the phone previews' Cloudflare token) when
           that file exists. It never needs port 80: no http redirects
  stop     Kill the running Caddy process
  status   Show Caddy install path, PID, and currently-served routes
  reload   Regenerate Caddyfile from the registry, then reload Caddy`;

export async function run(args: string[]): Promise<void> {
  const [sub, ...extra] = parseArgs(args, {}, SUB_USAGE).positionals;
  if (!sub) throw new DevhqError(SUB_USAGE, "USAGE");
  if (extra.length > 0) throw new DevhqError(`daemon ${sub} takes no arguments.\n\n${SUB_USAGE}`, "USAGE");
  switch (sub) {
    case "start":
      return runStart();
    case "stop":
      return runStop();
    case "status":
      return runStatus();
    case "reload":
      return runReload();
    default:
      throw new DevhqError(`Unknown subcommand: ${sub}\n${SUB_USAGE}`, "USAGE");
  }
}

// ── start ───────────────────────────────────────────────────────────────────

async function runStart(): Promise<void> {
  const detection = detectCaddy();
  if (!detection.installed) {
    throw caddyNotInstalledError();
  }

  const existing = readCaddyPid();
  if (existing && isProcessRunning(existing)) {
    info(`Caddy already running (pid ${existing})`);
    return;
  }

  // The Caddyfile names the previews' token by variable (core/previews.ts), so Caddy reads it from here, at start. One Caddy can't read stops it starting, and it prints the line, token and all, into its log.
  const envPath = caddyEnvPath();
  const caddyEnv = readCaddyEnvFile(envPath);
  if (caddyEnv !== null && !caddyEnv.env.ok) {
    throw new DevhqError(`Caddy can't read ${envPath}: its line ${caddyEnv.env.line} ${caddyEnv.env.why}.`, "CADDY_ENV_INVALID", {
      why: "Caddy would refuse to start, and write that line, your Cloudflare token with it, into its log.",
      hint: `Write each line of ${envPath} as NAME=value, nothing around the =, then run devhq daemon start again.`,
    });
  }

  // The Caddyfile reload would write, never one left from before: an older devhq's asked for port 80's redirects (decision #39).
  const path = caddyfilePath();
  writeCaddyfile(caddyfileNow().text);

  const s = step(`Starting Caddy (${detection.path})`);
  // Yours alone, made so or not: what Caddy says of a token it refuses, it says whole.
  const logFd = openSync(logPath(), "a", 0o600);
  chmodSync(logPath(), 0o600);
  // Spawn detached so devhq can exit and Caddy keeps running. Caddy keeps a variable its environment already has over the file's, so the token comes from the file alone.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== CLOUDFLARE_TOKEN_VAR));
  const child = Bun.spawn([detection.path!, "run", "--config", path, "--adapter", "caddyfile", ...(caddyEnv ? ["--envfile", envPath] : [])], {
    stdio: ["ignore", logFd, logFd],
    env,
  });
  writeCaddyPid(child.pid);
  // Don't await child.exited — we want to detach.
  child.unref?.();
  s.done(`pid ${child.pid}`);

  log();
  info(`Logs: ${cyan(logPath())}`);
  info(`Caddyfile: ${cyan(path)}`);

  whatsNext(
    "Caddy is running and serving the routes from your registry. Hit any " +
      "addressable service via its workspace URL; reload Caddy whenever the " +
      "registry changes.",
    [
      ["devhq daemon status", "see installed routes"],
      ["devhq svc urls", "print URLs for the current workspace"],
      ["devhq daemon stop", "kill Caddy"],
    ],
  );
  log();
}

// ── stop ────────────────────────────────────────────────────────────────────

async function runStop(): Promise<void> {
  const pid = readCaddyPid();
  if (!pid || !isProcessRunning(pid)) {
    removeCaddyPid();
    info("Caddy is not running.");
    return;
  }

  const s = step(`Stopping Caddy (pid ${pid})`);
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Already gone
  }

  // Wait up to 3s for graceful shutdown
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (!isProcessRunning(pid)) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  if (isProcessRunning(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
    s.done(red("forced"));
  } else {
    s.done();
  }

  removeCaddyPid();

  whatsNext(
    "Caddy is stopped. Workspace URLs won't resolve until you start it again. " +
      "Logs and the generated Caddyfile are kept on disk.",
    [
      ["devhq daemon start", "bring it back up"],
      ["devhq daemon status", "inspect installed routes"],
    ],
  );
  log();
}

// ── status ──────────────────────────────────────────────────────────────────

async function runStatus(): Promise<void> {
  const status = caddyStatus();

  if (!status.installed) {
    warn("Caddy is not installed.");
    log();
    log("  Linux:  sudo apt install caddy");
    log("  macOS:  brew install caddy");
    log("  other:  https://caddyserver.com/docs/install");
    log();
    log(dim("  Then run 'devhq daemon start'."));
    return;
  }

  log(`${bold("Binary:")}    ${cyan(status.binaryPath ?? "?")}`);
  log(`${bold("Caddyfile:")} ${cyan(status.caddyfile)}`);
  log(`${bold("Log:")}       ${cyan(status.logPath)}`);
  log(
    `${bold("Status:")}    ${
      status.running ? green(`running (pid ${status.pid})`) : dim("stopped")
    }`,
  );

  // Show the routes Caddy would serve from the current registry
  const { routes, previews } = caddyfileNow();

  log();
  if (routes.length === 0) {
    info("No addressable services across all workspaces.");
    log(
      dim(
        "  Mark services as addressable: true in devhq.yaml and re-run devhq workspace create / start.",
      ),
    );
  } else {
    log(bold("Routes:"));
    const domain = baseDomain();
    for (const r of routes) {
      log(`  ${green("•")} ${urlFor(r, domain)} ${dim("→")} 127.0.0.1:${r.port}`);
    }
  }

  if (!previews) return;
  log();
  log(bold("Phone previews:"));
  if (previews.held !== null) {
    log(`  ${previews.held.why} ${dim("devhq doctor says what it takes.")}`);
    return;
  }
  if (previews.served.length === 0) log(dim(`  None yet: a ticket's workspace with an addressable service gets one, at <ticket>--<service>.${previews.setup.domain}.`));
  for (const p of previews.served) {
    log(`  ${green("•")} ${p.url} ${dim("→")} 127.0.0.1:${p.port}`);
  }
}

// ── reload ──────────────────────────────────────────────────────────────────

async function runReload(): Promise<void> {
  const detection = detectCaddy();
  if (!detection.installed) {
    throw caddyNotInstalledError();
  }

  // Regenerate from the registry first
  const { routes, text } = caddyfileNow();
  writeCaddyfile(text);

  const pid = readCaddyPid();
  if (!pid || !isProcessRunning(pid)) {
    info("Caddy is not running. Caddyfile updated; run devhq daemon start to launch.");
    return;
  }

  const s = step("Reloading Caddy");
  const result = spawnSync(
    detection.path!,
    ["reload", "--config", caddyfilePath(), "--adapter", "caddyfile"],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    s.fail(result.stderr.trim() || `exit ${result.status}`);
    throw new DevhqError(
      `Caddy reload failed.`,
      "CADDY_RELOAD_FAILED",
      {
        why:
          "Caddy refused to apply the regenerated Caddyfile — usually a " +
          "syntax error or a port conflict.",
        hint:
          `Inspect: ${result.stderr || result.stdout}`.trim(),
      },
    );
  }
  s.done();

  whatsNext(
    `Caddy is serving ${routes.length} route${routes.length === 1 ? "" : "s"} from the latest registry state.`,
    [
      ["devhq daemon status", "see installed routes"],
      ["devhq svc urls", "URLs for the current workspace"],
    ],
  );
  log();
}

// ── helpers ─────────────────────────────────────────────────────────────────

function caddyNotInstalledError(): DevhqError {
  return new DevhqError(
    "Caddy is not installed.",
    "CADDY_NOT_INSTALLED",
    {
      why:
        "devhq uses Caddy as a reverse proxy so each workspace's services " +
        "get a stable URL like <svc>.<workspace>.dev.localhost. Without " +
        "Caddy installed, the daemon commands have nothing to drive.",
      hint:
        "Linux: sudo apt install caddy · macOS: brew install caddy · " +
        "other: https://caddyserver.com/docs/install — then re-run 'devhq daemon start'.",
    },
  );
}
