/**
 * Stand-in `pi` and `agy`: record their argv, then exit or stay running as
 * the fixture says ({ then?: "exit" | "hang", exitCode? }). Neither is given
 * hooks by devhq, so there is nothing of theirs to run; they are here so
 * no test can reach the real pi or agy.
 */
import { finishAgent, fixture, record, type AgentFixture } from "./lib";

export function main(tool: "pi" | "agy", args: string[]): void {
  record(tool, args);
  finishAgent(fixture<AgentFixture>(tool, {}));
}
