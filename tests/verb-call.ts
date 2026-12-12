/**
 * One verb call in process, its arguments read as any projection reads them
 * (readArgs), as `ctx` says who: how the suite calls a verb without its
 * command line or its HTTP route.
 */
import type { VerbCall } from "../src/core/ledger/events";
import { labelOf, readArgs, verbNamed, type VerbContext, type VerbResult } from "../src/core/verbs";

export function callVerb(call: VerbCall, ctx: VerbContext): Promise<VerbResult> {
  const verb = verbNamed(call.verb);
  return verb.handler(readArgs(verb, call.args, (a) => `${call.verb} needs ${labelOf(a)}.`), ctx);
}
