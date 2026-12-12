/**
 * Localhost HTTP client for calling `devhq serve`'s `/chrome/rpc` endpoint,
 * shared by `devhq mcp` (`browser_tabs`, `browser_connect`, `browser_snapshot`,
 * the page actions, `browser_console`, `browser_network`, ...) and
 * `devhq chrome tabs|connect|snapshot|click|console|...` (for harnesses
 * without MCP tools).
 */
import { LAUNCH_ID_VAR } from "./agents/harness/shared";
import type { BrowserActionMethod } from "./chrome-actions";
import type { DiagnosticsMethod } from "./chrome-diagnostics";
import { readChromeToken } from "./chrome-token";
import { readServeInfo } from "./serve-info";
import type { ToolResult } from "./service-tools";
import { agentHere } from "./ticket-filing";
import { DevhqError } from "../ui";

export type ChromeRpcMethod =
  | "browser_tabs"
  | "browser_connect"
  | "browser_snapshot"
  | BrowserActionMethod
  | DiagnosticsMethod
  | "browser_threads"
  | "browser_thread_create"
  | "browser_reply"
  | "browser_link"
  | "browser_resolve"
  | "browser_done"
  | "threads.ticket_done";

export interface ChromeCallerIdentity {
  sessionKey?: string | null;
  runId: number | null;
  hcTerminalId: string | null;
  folder: string;
}

export function resolveChromeCaller(wsDir: string, env: NodeJS.ProcessEnv = process.env): ChromeCallerIdentity {
  const launchId = env[LAUNCH_ID_VAR] || null;
  let runId: number | null = null;
  try {
    runId = agentHere({ launchId, folder: wsDir }).run?.id ?? null;
  } catch {
    // Allow resolving by HC_TERMINAL_ID or folder even if ledger isn't ready.
  }
  return {
    runId,
    hcTerminalId: env.HC_TERMINAL_ID || null,
    folder: wsDir,
  };
}

export async function callChromeRpc(
  method: ChromeRpcMethod,
  caller: ChromeCallerIdentity,
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ToolResult> {
  const serve = readServeInfo(env);
  if (!serve) {
    throw new DevhqError("devhq serve isn't running on localhost.", "SERVE_NOT_RUNNING", {
      hint: "Start `devhq serve` so the Chrome extension can connect.",
    });
  }
  const token = readChromeToken();
  if (!token) {
    throw new DevhqError("devhq Chrome token hasn't been initialized yet.", "CHROME_TOKEN_MISSING", {
      hint: "Run `devhq chrome token` or start `devhq serve`.",
    });
  }

  let res: Response;
  try {
    res = await fetch(`http://${serve.host}:${serve.port}/chrome/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ method, caller, args }),
    });
  } catch (err) {
    throw new DevhqError(
      `Couldn't reach devhq serve on http://${serve.host}:${serve.port}: ${err instanceof Error ? err.message : String(err)}`,
      "SERVE_UNREACHABLE",
      { hint: "Check that `devhq serve` is running." },
    );
  }

  const payload = (await res.json().catch(() => null)) as ToolResult | null;
  if (!payload || typeof payload !== "object") {
    throw new DevhqError(`devhq serve returned an invalid Chrome RPC response (HTTP ${res.status}).`, "CHROME_RPC_INVALID");
  }
  return payload;
}
