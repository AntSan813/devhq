/**
 * Builds the Manifest V3 Chrome extension into `extension/dist/` using Bun's
 * built-in bundler — zero extra dependencies beyond what devhq already ships.
 */
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { basename, resolve } from "path";
import { computeChromeExtensionId, computeExtensionBuildId, EXTENSION_BUNDLED_PACKAGES } from "../src/core/chrome-extension-pkg";

const ROOT = resolve(import.meta.dir, "..");
const EXT_DIR = resolve(ROOT, "extension");
const DIST = resolve(EXT_DIR, "dist");

const manifestRaw = readFileSync(resolve(EXT_DIR, "manifest.json"), "utf8");
const manifest = JSON.parse(manifestRaw) as { version?: string; version_name?: string; key?: string; [k: string]: unknown };
const buildId = computeExtensionBuildId(ROOT);
const version = typeof manifest.version === "string" && manifest.version.trim() ? manifest.version.trim() : "0.2.0";
const versionName =
  typeof manifest.version_name === "string" && manifest.version_name.trim() ? manifest.version_name.trim() : version;
const extensionId = typeof manifest.key === "string" && manifest.key ? computeChromeExtensionId(manifest.key) : null;

rmSync(DIST, { recursive: true, force: true });
mkdirSync(resolve(DIST, "icons"), { recursive: true });

const bundles: { entry: string; out: string; format: "esm" | "iife"; ignoreListed?: true }[] = [
  { entry: resolve(EXT_DIR, "src/background.ts"), out: "background.js", format: "esm" },
  { entry: resolve(EXT_DIR, "src/content.ts"), out: "content.js", format: "iife" },
  { entry: resolve(EXT_DIR, "src/sidepanel.ts"), out: "sidepanel.js", format: "esm" },
  { entry: resolve(EXT_DIR, "src/page-diagnostics-main.ts"), out: "page-diagnostics-main.js", format: "iife", ignoreListed: true },
  // Evaluated by the CDP driver in devhq's isolated world on an agent's tab (`agent-world.ts`): a plain script, no chrome.*.
  { entry: resolve(EXT_DIR, "src/agent-world.ts"), out: "agent-world.js", format: "iife" },
];

/**
 * The diagnostics recorder runs inside the page's own world and wraps its
 * console and fetch, so without this DevTools would show devhq's hook as the
 * source of every console message and request. An inline map that
 * ignore-lists the whole bundle (`x_google_ignoreList`) keeps DevTools
 * pointing at the page's own code. No source text, no build-machine paths.
 */
function inlineIgnoreListedMap(jsPath: string): void {
  const mapPath = `${jsPath}.map`;
  const map = JSON.parse(readFileSync(mapPath, "utf8")) as { sources: string[]; sourcesContent?: unknown; [k: string]: unknown };
  const stripped = {
    ...map,
    sources: map.sources.map((s) => `devhq-extension/${basename(s)}`),
    sourcesContent: undefined,
    x_google_ignoreList: map.sources.map((_, i) => i),
  };
  rmSync(mapPath);
  appendFileSync(jsPath, `\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(stripped)).toString("base64")}\n`);
}

for (const b of bundles) {
  const res = await Bun.build({
    entrypoints: [b.entry],
    outdir: DIST,
    naming: b.out,
    target: "browser",
    format: b.format,
    minify: true,
    sourcemap: b.ignoreListed ? "external" : "none",
    define: {
      __DEVHQ_EXT_BUILD_ID__: JSON.stringify(buildId),
      __DEVHQ_EXT_VERSION__: JSON.stringify(versionName),
    },
  });
  if (!res.success) {
    for (const log of res.logs) console.error(log);
    process.exit(1);
  }
  if (b.ignoreListed) inlineIgnoreListedMap(resolve(DIST, b.out));
}

// Stamp the short build hash onto dist/manifest.json's version_name so chrome://extensions shows the exact beta build.
const distManifest = { ...manifest, version_name: `${versionName} (${buildId.slice(0, 7)})` };
writeFileSync(resolve(DIST, "manifest.json"), `${JSON.stringify(distManifest, null, 2)}\n`);
copyFileSync(resolve(EXT_DIR, "src/sidepanel.html"), resolve(DIST, "sidepanel.html"));
for (const css of ["sidepanel.css", "sea-view.css", "panel-annotator.css"]) copyFileSync(resolve(EXT_DIR, "src", css), resolve(DIST, css));
copyFileSync(resolve(ROOT, "node_modules/@xterm/xterm/css/xterm.css"), resolve(DIST, "xterm.css"));
copyFileSync(resolve(ROOT, "src/web/assets/mark.png"), resolve(DIST, "icons/icon.png"));
copyFileSync(resolve(ROOT, "LICENSE"), resolve(DIST, "LICENSE"));

const thirdPartySections = EXTENSION_BUNDLED_PACKAGES.map((pkg) => {
  const pkgDir = resolve(ROOT, "node_modules", pkg);
  const pkgJsonPath = resolve(pkgDir, "package.json");
  const licensePath = resolve(pkgDir, "LICENSE");
  if (!existsSync(pkgJsonPath) || !existsSync(licensePath)) {
    throw new Error(`Missing package.json or LICENSE for bundled extension dependency ${pkg}`);
  }
  const meta = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
    name?: string;
    version?: string;
    license?: string;
    homepage?: string;
    repository?: string | { url?: string };
  };
  const repoUrl = typeof meta.repository === "string" ? meta.repository : meta.repository?.url;
  const headerLines = [
    `Package: ${meta.name ?? pkg}${meta.version ? `@${meta.version}` : ""}`,
    ...(meta.license ? [`License: ${meta.license}`] : []),
    ...(meta.homepage ? [`Homepage: ${meta.homepage}`] : repoUrl ? [`Repository: ${repoUrl}`] : []),
  ];
  const body = readFileSync(licensePath, "utf8").trim();
  return `${headerLines.join("\n")}\n\n${body}`;
});
const thirdPartyText = [
  "devhq Chrome Extension — Third-Party Software Licenses",
  "======================================================",
  "",
  "This extension bundles the following third-party open-source packages.",
  "Their complete copyright notices and license texts are included below.",
  "",
  thirdPartySections.join("\n\n------------------------------------------------------------------------\n\n"),
  "",
].join("\n");
writeFileSync(resolve(DIST, "THIRD_PARTY_LICENSES.txt"), thirdPartyText);

writeFileSync(
  resolve(DIST, "build-info.json"),
  `${JSON.stringify({ buildId, version, versionName, extensionId }, null, 2)}\n`,
);

console.log(`Built devhq Chrome extension v${versionName} (${buildId}${extensionId ? `, id=${extensionId}` : ""}) -> ${DIST}`);
