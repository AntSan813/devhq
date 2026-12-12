/**
 * Preloaded into a devhq the e2e tests run (e2e-helpers.ts setupE2E's
 * `ports`): its workspaces' ports come from the range in
 * DEVHQ_TEST_PORT_RANGE ("from-to"), through the same setPortRange seam the
 * in-process tests use, so a suite that starts real services never binds
 * the default range's first ports, which another suite may hold.
 */
import { setPortRange } from "../src/core/ports";

const m = /^(\d+)-(\d+)$/.exec(process.env.DEVHQ_TEST_PORT_RANGE ?? "");
if (!m) throw new Error(`DEVHQ_TEST_PORT_RANGE must be "from-to", not ${JSON.stringify(process.env.DEVHQ_TEST_PORT_RANGE)}`);
setPortRange({ from: Number(m[1]), to: Number(m[2]) });
