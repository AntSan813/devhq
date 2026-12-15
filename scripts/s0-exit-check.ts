#!/usr/bin/env bun
/**
 * The S0 exit check, end to end, against a scratch HOME:
 *
 *   bun scripts/s0-exit-check.ts [--home <dir>] [--keep]
 *
 *   (a) Two workspaces of one fixture project, `svc start` in both: each
 *       service answers on its own allocated port, as its own workspace,
 *       and the Caddyfile devhq wrote sends each workspace's hostname to
 *       that port. Caddy itself isn't started: it would bind 80, 443 and
 *       2019 on the machine.
 *   (b) The dashboard (`devhq ui`, on a free high port): a cross-site
 *       `curl -X POST -H 'Origin: https://example.com' …/api/runs`, the
 *       route that starts an agent, answers 403 from the guard, before any
 *       route runs.
 *   (c) `devhq doctor` runs, and sees the two services on their own ports.
 *
 * Every devhq runs as this checkout's bin/devhq with HOME and DEVHQ_HOME set
 * to the scratch home: a new temp folder, or --home <dir> (never your own
 * home). Afterwards the services and the dashboard are stopped, both
 * workspaces cleaned up, and the temp folders deleted, the scratch home
 * included unless it came from --home. --keep leaves them. Exits non-zero
 * if a step fails.
 */
import { spawn, spawnSync, type SpawnSyncReturns } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { dirname, join, resolve } from "path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const DEVHQ = join(REPO_ROOT, "bin", "devhq");
const PROJECT = "exit-check";
const BRANCHES = ["exit-a", "exit-b"];

interface Step {
  name: string;
  ok: boolean;
  detail: string;
}

const steps: Step[] = [];
function step(name: string, ok: boolean, detail = ""): boolean {
  steps.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? `  ${detail}` : ""}`);
  return ok;
}

function parseOptions(argv: string[]): { home: string | null; keep: boolean } {
  let home: string | null = null;
  let keep = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--keep") keep = true;
    else if (argv[i] === "--home" && argv[i + 1]) home = resolve(argv[++i]);
    else {
      console.error("Usage: bun scripts/s0-exit-check.ts [--home <dir>] [--keep]");
      process.exit(2);
    }
  }
  return { home, keep };
}

/** The account's home from the password database (Linux + macOS), which HOME may not be. */
function accountHome(): string {
  const perl = spawnSync("perl", ["-e", "print((getpwuid($<))[7])"], { encoding: "utf8" });
  if (perl.status === 0 && perl.stdout.trim()) return perl.stdout.trim();
  const entry = spawnSync("getent", ["passwd", String(process.getuid?.() ?? "")], { encoding: "utf8" });
  return (entry.status === 0 && entry.stdout.split(":")[5]) || homedir();
}

/** A TCP port that was free a moment ago (the OS picks it, from the high range). */
function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port!;
  server.stop(true);
  return port;
}

async function get(url: string, timeoutMs = 1500): Promise<Response | null> {
  try {
    return await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return null;
  }
}

async function eventually<T>(probe: () => Promise<T | null>, timeoutMs = 15_000): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null || Date.now() > deadline) return value;
    await Bun.sleep(200);
  }
}

const brief = (r: SpawnSyncReturns<string>) =>
  r.status === 0 ? "" : `exit ${r.status}: ${(r.stderr || r.stdout || "").trim().split("\n").slice(-3).join(" | ")}`;

/** The fixture project: a committed devhq.yaml whose one addressable service reports where it runs. */
function makeProject(dir: string, declaredPort: number, workspacesDir: string): string {
  const repo = join(dir, PROJECT);
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    join(repo, "devhq.yaml"),
    `project:
  name: ${PROJECT}
  workspaces_dir: ${workspacesDir}
  base_branch: main
services:
  web:
    path: .
    port: ${declaredPort}
    addressable: true
    start: "${process.execPath} server.ts"
`,
  );
  writeFileSync(
    join(repo, "server.ts"),
    `const port = Number(process.env.PORT);
Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch: () => Response.json({ port, workspace: process.env.DEVHQ_WORKSPACE ?? null }),
});
`,
  );
  writeFileSync(join(repo, ".gitignore"), ".env\n.devhq/\n");
  const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", "devhq.yaml", "server.ts", ".gitignore");
  git("-c", "user.email=exit@check.invalid", "-c", "user.name=exit check", "commit", "-q", "-m", "fixture");
  const remote = join(dir, `${PROJECT}.git`);
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git("remote", "add", "origin", remote);
  git("push", "-q", "-u", "origin", "main");
  return repo;
}

async function main(): Promise<number> {
  const opts = parseOptions(process.argv.slice(2));
  if (opts.home !== null && resolve(accountHome()) === opts.home) {
    console.error(`Refusing to use your own home (${opts.home}): the exit check needs a scratch HOME.`);
    return 2;
  }
  const work = mkdtempSync(join(tmpdir(), "devhq-s0-exit-"));
  const home = opts.home ?? join(work, "home");
  mkdirSync(home, { recursive: true });
  console.log(`scratch HOME ${home}\nfixture under ${work}\n`);

  // bin/devhq finds bun in $HOME/.bun/bin or on PATH; a scratch HOME has none.
  const env = { ...process.env, HOME: home, DEVHQ_HOME: home, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}` };
  const devhq = (args: string[], cwd = home) => spawnSync(DEVHQ, args, { cwd, env, encoding: "utf8", timeout: 120_000 });
  const workspacesDir = join(work, "workspaces");
  const declaredPort = freePort();
  const uiPort = freePort();
  const repo = makeProject(join(work, "repos"), declaredPort, workspacesDir);
  const dirs = BRANCHES.map((b) => join(workspacesDir, b));
  const created: string[] = [];
  let ports: number[] = [];
  let dashboard: ReturnType<typeof spawn> | null = null;

  try {
    // ── (a) two workspaces of one project, side by side ──
    for (const branch of BRANCHES) {
      const r = devhq(["workspace", "create", branch, "--no-template"], repo);
      if (!step(`workspace create ${branch}`, r.status === 0, brief(r))) return 1;
      created.push(branch);
    }
    // create seeds a root service's allocated port into the primary checkout's .env
    // (folder layout puts the checkout at <ws>/<project>, flat worktrees at <ws>).
    ports = dirs.map((d) => {
      const envPath = existsSync(join(d, PROJECT, ".env")) ? join(d, PROJECT, ".env") : join(d, ".env");
      return Number(readFileSync(envPath, "utf8").match(/^PORT=(\d+)$/m)?.[1]);
    });
    const distinct = ports.every((p) => p > 0 && p !== declaredPort) && ports[0] !== ports[1];
    const allocation = `${BRANCHES.map((b, i) => `${b} → ${ports[i]}`).join(", ")} (devhq.yaml declares ${declaredPort})`;
    if (!step("each workspace has its own allocated port", distinct, allocation)) return 1;

    for (const [i, branch] of BRANCHES.entries()) {
      const r = devhq(["svc", "start"], dirs[i]);
      if (!step(`svc start in ${branch}`, r.status === 0, brief(r))) return 1;
    }
    for (const [i, branch] of BRANCHES.entries()) {
      const answer = await eventually(async () => {
        const res = await get(`http://127.0.0.1:${ports[i]}/`);
        return res ? ((await res.json()) as { port: number; workspace: string | null }) : null;
      });
      const own = answer !== null && answer.port === ports[i] && answer.workspace === realpathSync(dirs[i]);
      step(`http://127.0.0.1:${ports[i]}/ answers as ${branch}`, own, JSON.stringify(answer));
    }
    const caddyfile = readFileSync(join(home, ".devhq", "Caddyfile"), "utf8");
    for (const [i, branch] of BRANCHES.entries()) {
      const url = stripAnsi(devhq(["svc", "urls"], dirs[i]).stdout).match(/https:\/\/\S+/)?.[0] ?? null;
      const routed = url !== null && caddyfile.includes(`${url} {\n\ttls internal\n\treverse_proxy 127.0.0.1:${ports[i]}\n}`);
      step(`${branch}'s URL goes to its own port in the Caddyfile`, routed, `${url} → 127.0.0.1:${ports[i]}`);
    }

    // ── (b) a cross-site POST is refused ──
    dashboard = spawn(DEVHQ, ["ui", "--port", String(uiPort)], { cwd: home, env, stdio: "ignore" });
    const up = await eventually(() => get(`http://127.0.0.1:${uiPort}/`));
    if (step(`devhq ui answers on 127.0.0.1:${uiPort}`, up !== null)) {
      const url = `http://127.0.0.1:${uiPort}/api/runs`;
      const curl = spawnSync("curl", ["-s", "-w", "\n%{http_code}", "-X", "POST", "-H", "Origin: https://example.com", url], {
        encoding: "utf8",
        timeout: 10_000,
      });
      const cut = curl.stdout.lastIndexOf("\n");
      const [body, code] = [curl.stdout.slice(0, cut), curl.stdout.slice(cut + 1)];
      step("a cross-site POST to start an agent (curl -X POST -H 'Origin: https://example.com' …/api/runs) is refused before any route runs: 403", code === "403" && body.includes('"cross_origin"'), `${code} ${body}`);
    }

    // ── (c) doctor runs, and sees what (a) and (b) started ──
    const text = devhq(["doctor"]);
    console.log(`\n$ devhq doctor   (exit ${text.status})\n${stripAnsi(text.stdout)}${stripAnsi(text.stderr)}`);
    const json = devhq(["doctor", "--json"]);
    let report: { checks: { name: string; state: string; detail: string }[] } | null = null;
    try {
      report = JSON.parse(json.stdout);
    } catch {
      report = null;
    }
    const ran = (r: SpawnSyncReturns<string>) => r.status === 0 || r.status === 1; // 1: a check failed
    step(
      "devhq doctor runs (text, and --json as one line)",
      ran(text) && ran(json) && json.stdout.trim().split("\n").length === 1 && report !== null,
      report ? `${report.checks.length} checks, ${report.checks.filter((c) => c.state === "failed").length} failed` : brief(json),
    );
    const detail = (name: string) => report?.checks.find((c) => c.name === name)?.detail ?? "";
    step("doctor sees both services on their own ports", detail("ports in use").startsWith("2 of 2 "), detail("ports in use"));
    step("doctor sees the dashboard", detail("pairing").includes(`127.0.0.1:${uiPort}`), detail("pairing").split("\n")[0]);
  } finally {
    console.log("\ncleaning up");
    if (dashboard) {
      const exited = new Promise((r) => (dashboard!.exitCode !== null ? r(null) : dashboard!.once("exit", r)));
      dashboard.kill("SIGTERM");
      await exited;
    }
    for (const branch of created) {
      const r = devhq(["workspace", "cleanup", branch, "--project", PROJECT, "-y"]);
      step(`workspace cleanup ${branch}`, r.status === 0, brief(r));
    }
    const answering = [];
    for (const port of [...ports, uiPort]) if (await get(`http://127.0.0.1:${port}/`, 500)) answering.push(port);
    step("nothing answers on the ports it used", answering.length === 0, answering.length ? `still answering: ${answering.join(", ")}` : [...ports, uiPort].join(", "));
    step("the workspaces are gone", dirs.every((d) => !existsSync(d)));
    if (opts.keep) {
      console.log(`kept ${work}`);
    } else {
      rmSync(work, { recursive: true, force: true });
      console.log(`removed ${work}${opts.home ? ` (the scratch HOME ${home} stays)` : ""}`);
    }
  }
  const failed = steps.filter((s) => !s.ok).length;
  console.log(failed === 0 ? "\nS0 exit check passed." : `\nS0 exit check failed: ${failed} step${failed === 1 ? "" : "s"}.`);
  return failed === 0 ? 0 : 1;
}

const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

process.exit(await main());
