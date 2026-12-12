/**
 * `devhq mcp <workspace folder>`: the agent tools' server (design §8) over
 * stdio, as a harness starts it from the MCP config `wire` writes
 * (harness/shared.ts mcpServer). stdout carries the protocol and nothing
 * else: anything else devhq would print goes to stderr, which the client
 * may show or drop.
 */
import { existsSync, statSync } from "fs";
import { resolve } from "path";
import { serveLines } from "../mcp/stdio";
import { serverFor } from "../mcp/tools";
import { DevhqError } from "../ui";

const USAGE = "Usage: devhq mcp <workspace folder>\n\nThe devhq agent tools' MCP server, over stdio. A harness starts it; you don't need to.";

export async function run(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.error(USAGE);
    return;
  }
  const [folder, ...extra] = args;
  if (!folder || extra.length > 0) throw new DevhqError(USAGE, "USAGE");
  const wsDir = resolve(folder);
  if (!existsSync(wsDir) || !statSync(wsDir).isDirectory()) throw new DevhqError(`${wsDir} isn't a folder.`, "USAGE");
  console.log = console.error;
  await serveLines(Bun.stdin.stream(), (line) => void process.stdout.write(line), serverFor(wsDir));
}
