/**
 * Entry for `agent-world.js`: the CDP driver runs this bundle in its isolated
 * world (`AGENT_WORLD`) on the page it finds and, through
 * `Page.addScriptToEvaluateOnNewDocument`, on every page the tab loads after.
 */
import { installAgentPage } from "./agent-page";

installAgentPage(globalThis as unknown as Record<string, unknown>, document, window);
