/**
 * Entry for `dist/page-diagnostics-main.js`, which the background runs in the
 * page's own world (`MAIN`) on tabs agents may read: registered at
 * `document_start` for localhost, injected for private-LAN tabs and sites the
 * user allowed. Injecting it twice is a no-op.
 */
import { installPageDiagnostics } from "./page-diagnostics-recorder";

installPageDiagnostics(window);
