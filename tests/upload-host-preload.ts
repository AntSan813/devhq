/**
 * Preloaded into a devhq a test runs (`bun run --preload …`): its uploads to
 * GitHub's attachment host go to DEVHQ_TEST_UPLOAD_HOST instead, the fake
 * tests/standins/gh.ts serves, through the same setUploadHost seam the
 * in-process tests use. So `devhq pr attach` runs end to end with no request
 * leaving the machine.
 */
import { setUploadHost } from "../src/core/pr-attach";

const url = process.env.DEVHQ_TEST_UPLOAD_HOST;
if (!url?.startsWith("http://127.0.0.1:")) throw new Error(`DEVHQ_TEST_UPLOAD_HOST must be the fake host's local URL, not ${JSON.stringify(url)}`);
setUploadHost(url);
