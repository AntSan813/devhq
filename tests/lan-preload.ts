/**
 * Preloaded into a devhq the e2e tests run (e2e-helpers.ts setupE2E's
 * `lan`): its LAN address is DEVHQ_TEST_LAN, through the same setLanAddress
 * seam the in-process tests use, so phone previews are on or off the same
 * way on any machine the suite runs on.
 */
import { setLanAddress } from "../src/core/previews";

const lan = process.env.DEVHQ_TEST_LAN;
if (!lan) throw new Error("DEVHQ_TEST_LAN must name the LAN address the e2e devhq stands on.");
setLanAddress(lan);
