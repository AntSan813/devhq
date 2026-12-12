import { renderUnicodeCompact } from "uqr";
import {
  cleanDeviceName,
  createPairingCode,
  listDevices,
  PAIRING_CODE_TTL_MS,
  revokeDevice,
} from "../core/devices";
import { currentPairingMode, PAIR_PATH, requirePairingHint, type PairingMode } from "../server/guard";
import { answers, DEFAULT_PORT, lanAddress } from "../server/network";
import { DevhqError, bold, cyan, dim, icons, table } from "../ui";
import { parseArgs } from "../core/args";

const USAGE = `Usage: devhq pair [--name <device>] [--port <n>] [--json]
       devhq pair --list [--json]
       devhq pair --revoke <id> [--json]

  Pair a phone (or any browser) with this devhq, once per device. Prints a
  QR code and the link it holds, http://<this machine>:<port>/pair?code=…,
  good for 10 minutes and for one device. Open it on the device and confirm.

  Pairing matters only with require_pairing: true in ~/.devhq/config.yaml.
  Then any device on your network can read the dashboard, and only a paired
  one can also make changes from it. Off, the default, any device can make
  changes; devhq pair still pairs one, and says pairing isn't required.
  The dashboard must listen on the network for the device to reach it:
  devhq ui --host 0.0.0.0. The pairing cookie travels over plain HTTP, so
  pair on a network you trust.

  --name <device>   Name to suggest on the confirm page (default: guessed
                    from the device's browser)
  --port <n>        The dashboard's port (default ${DEFAULT_PORT})
  --list            List paired devices
  --revoke <id>     Revoke a device: it can still read, but (with pairing
                    on) no longer change
  --json            Print exactly one JSON line on stdout; human text goes to stderr`;

export type PairArgs =
  | { mode: "pair"; name: string | null; port: number; json: boolean }
  | { mode: "list"; json: boolean }
  | { mode: "revoke"; id: number; json: boolean };

const usageError = (message: string) => new DevhqError(`${message}\n\n${USAGE}`, "USAGE");

/** Parse `devhq pair`'s arguments. Unknown flags and stray words are errors. */
export function parsePairArgs(args: string[]): PairArgs {
  const { flags } = parseArgs(
    args,
    { name: "string", port: "string", revoke: "string", list: "boolean", json: "boolean" },
    USAGE,
    0,
  );
  const json = flags.json === true;
  const pairing = flags.name !== undefined || flags.port !== undefined;
  const modes = [pairing, flags.list === true, flags.revoke !== undefined].filter(Boolean).length;
  if (modes > 1) throw usageError("Use one of: pairing (--name, --port), --list, --revoke.");

  if (flags.list) return { mode: "list", json };
  if (flags.revoke !== undefined) {
    const id = Number(flags.revoke);
    if (!Number.isInteger(id) || id < 1) throw usageError(`Invalid device id: ${flags.revoke}`);
    return { mode: "revoke", id, json };
  }
  const port = flags.port === undefined ? DEFAULT_PORT : Number(flags.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw usageError(`Invalid port: ${flags.port}`);
  return { mode: "pair", name: cleanDeviceName(flags.name), port, json };
}

export async function run(args: string[]): Promise<void> {
  if (args.includes("-h") || args.includes("--help")) {
    console.log(USAGE);
    return;
  }
  const json = args.includes("--json");
  try {
    const opts = parsePairArgs(args);
    const mode = currentPairingMode();
    if (opts.mode === "list") return list(opts.json, mode);
    if (opts.mode === "revoke") return revoke(opts.id, opts.json, mode);
    return await pair(opts, mode);
  } catch (err) {
    if (!json || !(err instanceof DevhqError)) throw err;
    // --json promises one JSON line on stdout, so the error is that line.
    console.log(JSON.stringify({ ok: false, error: { code: err.code, message: err.message } }));
    for (const line of [err.detail?.why, err.detail?.hint]) if (line) console.error(line);
    throw new DevhqError(err.message, err.code);
  }
}

/** What devhq pair adds when pairing is off: nothing needs it, and how to turn it on. */
export function pairingOffLines(mode: PairingMode): string[] {
  if (mode.required) return [];
  return [
    `${icons.dot} Pairing isn't required: any device on your network can make changes, paired or not.`,
    `  ${icons.arrow} ${requirePairingHint(mode)}`,
  ];
}

/** Human lines: on stderr when --json keeps stdout to one line. */
const say = (json: boolean, lines: string[]) => {
  if (lines.length > 0) (json ? console.error : console.log)(lines.join("\n"));
};

/** Where the dashboard was found listening on its port. */
export type Reach = "network" | "this_machine_only" | "nowhere";

/** What `devhq pair` says about whether the device can reach the dashboard. */
export function reachLines(reach: Reach, base: string, port: number): string[] {
  const start = `devhq ui --host 0.0.0.0${port === DEFAULT_PORT ? "" : ` --port ${port}`}`;
  if (reach === "network") return [`${icons.check} The dashboard answers at ${base}.`];
  if (reach === "this_machine_only") {
    return [
      `${icons.warn} The dashboard on port ${port} listens on this machine only, so the device can't reach it.`,
      `  ${icons.arrow} Restart it on the network: ${bold(start)}`,
    ];
  }
  return [
    `${icons.warn} Nothing answers at ${base} yet.`,
    `  ${icons.arrow} Start the dashboard on the network: ${bold(start)}`,
  ];
}

async function pair(opts: { name: string | null; port: number; json: boolean }, mode: PairingMode): Promise<void> {
  const address = await lanAddress();
  if (!address) {
    throw new DevhqError("Couldn't find this machine's address on the network.", "NO_LAN_ADDRESS", {
      hint: "Check that it's connected (ip addr), then run devhq pair again.",
    });
  }
  const base = `http://${address}:${opts.port}`;
  const [onNetwork, onThisMachine] = await Promise.all([
    answers(`${base}${PAIR_PATH}`),
    answers(`http://127.0.0.1:${opts.port}${PAIR_PATH}`),
  ]);
  const reach: Reach = onNetwork ? "network" : onThisMachine ? "this_machine_only" : "nowhere";

  const { code, expiresAt } = createPairingCode({ name: opts.name });
  const url = `${base}${PAIR_PATH}?code=${code}`;
  const minutes = PAIRING_CODE_TTL_MS / 60_000;
  const lines = [
    "",
    // Two rows of modules per line, light ones as full blocks: drawn for a dark terminal.
    ...renderUnicodeCompact(url, { border: 2, ecc: "M" }).split("\n").map((l) => `  ${l}`),
    "",
    `  Scan it with the device's camera, or open on the device:`,
    `  ${cyan(url)}`,
    dim(`  Good until ${clock(expiresAt)} (${minutes} minutes), for one device.`),
    "",
    ...reachLines(reach, base, opts.port),
    ...pairingOffLines(mode),
  ];
  if (opts.json) console.log(JSON.stringify({ ok: true, url, expires_at: expiresAt, reach }));
  say(opts.json, lines);
}

function list(json: boolean, mode: PairingMode): void {
  const devices = listDevices();
  if (json) {
    console.log(JSON.stringify({ ok: true, devices }));
  } else if (devices.length === 0) {
    console.log(mode.required ? `No devices are paired. Pair one with: ${bold("devhq pair")}` : "No devices are paired.");
  } else {
    table(
      devices.map((d) => [
        String(d.id),
        d.name,
        stamp(d.paired_at),
        d.last_seen_at === null ? dim("never") : stamp(d.last_seen_at),
        d.revoked_at === null ? "" : `revoked ${stamp(d.revoked_at)}`,
      ]),
      ["id", "name", "paired", "last change", ""],
    );
  }
  say(json, pairingOffLines(mode));
}

function revoke(id: number, json: boolean, mode: PairingMode): void {
  const { device, alreadyRevoked } = revokeDevice(id);
  const message = alreadyRevoked
    ? `Device ${id} (${device.name}) was already revoked, at ${stamp(device.revoked_at!)}.`
    : mode.required
      ? `Revoked device ${id} (${device.name}). It can still read the dashboard but can no longer change anything.`
      : `Revoked device ${id} (${device.name}). Once pairing is on, it can only read the dashboard.`;
  if (json) console.log(JSON.stringify({ ok: true, device }));
  say(json, [json ? message : `${icons.check} ${message}`, ...pairingOffLines(mode)]);
}

const pad = (n: number) => String(n).padStart(2, "0");
const clock = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
/** Local time as 2026-11-24 14:02. */
const stamp = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock(ms)}`;
};
