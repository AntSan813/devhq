import { parseArgs } from "../core/args";
import { runChecks, type CheckResult, type CheckState } from "../core/doctor";
import { gatherFacts } from "../core/doctor-facts";
import { DevhqError, bold, icons, log, wrap, yellow } from "../ui";

const USAGE = `Usage: devhq doctor [--json]

  Checks devhq's setup on this machine and prints each check as passed,
  failed (with the fix to run) or unknown (doctor couldn't tell): the
  database and its backups, port allocations and the ports in use,
  hostnames, Caddy and its Caddyfile, claude, codex, agy and pi on the
  login PATH, Herdr and its machines, the ~/.agents memory mapping,
  pairing, devhq's skills in ~/.agents/skills with the tools they run,
  and the phone previews (with them on, it asks this machine's resolver
  and its own Caddy, on its LAN address, about a preview host).

  Doctor changes nothing. It opens the database read-only (with migrations
  pending, it reads a migrated copy in a temp folder) and prints fixes
  without running them. It exits non-zero when a check failed.

  --json prints exactly one JSON line on stdout:
  {"ok": <no check failed>, "checks": [{"name", "state", "detail", "fix"?}]}`;

export async function run(args: string[]): Promise<void> {
  const { flags } = parseArgs(args, { json: "boolean", help: { kind: "boolean", alias: "h" } }, USAGE, 0);
  if (flags.help) {
    log(USAGE);
    return;
  }
  const checks = runChecks(gatherFacts());
  const failed = checks.filter((c) => c.state === "failed").length;
  if (flags.json) {
    console.log(JSON.stringify({ ok: failed === 0, checks }));
  } else {
    log(formatChecks(checks).join("\n"));
  }
  if (failed > 0) {
    // No why or hint: those print on stdout, which --json keeps to one line.
    throw new DevhqError(`${failed} check${failed === 1 ? "" : "s"} failed.`, "DOCTOR_FAILED");
  }
}

const ICONS: Record<CheckState, string> = { passed: icons.check, failed: icons.cross, unknown: yellow("?") };

/** Each check as `<icon> <name>  <detail>`, its fix below it, then a count of each state. */
export function formatChecks(checks: CheckResult[]): string[] {
  const nameWidth = Math.max(...checks.map((c) => c.name.length));
  const indent = nameWidth + 4;
  const pad = " ".repeat(indent);
  const lines = [bold("devhq doctor"), ""];
  for (const c of checks) {
    const detail = c.detail
      .split("\n")
      .flatMap((line) => wrap(line, { width: 100, indent }).split("\n"));
    lines.push(`${ICONS[c.state]} ${c.name.padEnd(nameWidth)}  ${detail[0].slice(indent)}`, ...detail.slice(1));
    if (c.fix) {
      // Fix lines are commands to copy, so they aren't wrapped.
      const [first, ...rest] = c.fix.split("\n");
      lines.push(`${pad}${icons.arrow} ${first}`, ...rest.map((l) => `${pad}  ${l}`));
    }
  }
  const tally = (["passed", "failed", "unknown"] as const)
    .map((state) => `${checks.filter((c) => c.state === state).length} ${state}`)
    .join(", ");
  lines.push("", tally);
  return lines;
}
