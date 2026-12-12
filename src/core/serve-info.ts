/**
 * Runtime discovery file (`~/.devhq/serve.json`) written by `devhq serve`
 * while running, so `devhq mcp` and `devhq chrome status` know which local
 * loopback port the daemon is listening on.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { writeFileAtomically } from "./atomic-file";
import { devhqDir } from "./paths";

export interface ServeInfo {
  pid: number;
  host: string;
  port: number;
  startedAt: number;
  /** Address `devhq serve` bound to (`127.0.0.1`, `0.0.0.0`, or a LAN IP). */
  bindHost?: string;
}

export function serveInfoPath(): string {
  return join(devhqDir(), "serve.json");
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists under another UID; ESRCH means it is gone.
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function writeServeInfo(info: ServeInfo): void {
  mkdirSync(devhqDir(), { recursive: true });
  writeFileAtomically(serveInfoPath(), `${JSON.stringify(info, null, 2)}\n`);
}

/** Remove `serve.json` only if it still belongs to `pid`, so an old process never clobbers a newer server. */
export function clearServeInfo(pid: number): void {
  const path = serveInfoPath();
  if (!existsSync(path)) return;
  try {
    const cur = JSON.parse(readFileSync(path, "utf8")) as Partial<ServeInfo>;
    if (cur.pid === pid) rmSync(path, { force: true });
  } catch {
    // Malformed or already removed; leave alone.
  }
}

/**
 * The live local server's loopback address, or null when no server is running.
 * `DEVHQ_SERVE_PORT` overrides the discovery file (useful in tests and custom setups).
 */
export function readServeInfo(env: NodeJS.ProcessEnv = process.env): ServeInfo | null {
  const override = env.DEVHQ_SERVE_PORT;
  if (override) {
    const port = Number(override);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      return { pid: process.pid, host: "127.0.0.1", port, startedAt: Date.now() };
    }
  }
  const path = serveInfoPath();
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ServeInfo>;
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.port !== "number" ||
      !Number.isInteger(parsed.port) ||
      parsed.port < 1 ||
      parsed.port > 65535 ||
      !isPidAlive(parsed.pid)
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      host: typeof parsed.host === "string" && parsed.host ? parsed.host : "127.0.0.1",
      port: parsed.port,
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
      ...(typeof parsed.bindHost === "string" && parsed.bindHost ? { bindHost: parsed.bindHost } : {}),
    };
  } catch {
    return null;
  }
}
