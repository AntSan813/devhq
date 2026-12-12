/**
 * The files devhq's pages load: the stylesheet, the script, the fonts and
 * the marks, served from src/web/assets/ (F3: nothing comes from elsewhere);
 * and Peek's terminal, xterm.js and its fit addon, from the packages
 * package.json pins exactly (the fit addon reads xterm's private API, so
 * the two move together), with their licences.
 * No build step: each is served as it is on disk. A page names each by its
 * content's hash, so a browser keeps it until it changes. The marks' PNGs,
 * for a browser that takes no SVG favicon, are the SVGs drawn at 32 px:
 * `convert -background none -density 384 mark.svg -resize 32x32 -strip
 * PNG32:mark.png` (ImageMagick), and the same for mark-attention.
 */
import { readdirSync, readFileSync, statSync } from "fs";
import { dirname, extname, join, relative } from "path";

export const ASSET_DIR = join(import.meta.dir, "assets");

const packageDir = (name: string): string => dirname(Bun.resolveSync(`${name}/package.json`, import.meta.dir));

/** Peek's terminal (2.6.1), by the name a page asks for it: the three files that ship, and the licences. */
function vendored(): Record<string, string> {
  const xterm = packageDir("@xterm/xterm");
  const fit = packageDir("@xterm/addon-fit");
  return {
    "vendor/xterm.js": join(xterm, "lib", "xterm.js"),
    "vendor/xterm.css": join(xterm, "css", "xterm.css"),
    "vendor/xterm-LICENSE.txt": join(xterm, "LICENSE"),
    "vendor/addon-fit.js": join(fit, "lib", "addon-fit.js"),
    "vendor/addon-fit-LICENSE.txt": join(fit, "LICENSE"),
  };
}

const TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

interface Asset {
  bytes: Uint8Array<ArrayBuffer>;
  type: string;
  hash: string;
}

let table: Map<string, Asset> | null = null;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

/** Every servable file, read once: they are part of the install and don't change while it runs. */
function assets(): Map<string, Asset> {
  if (table) return table;
  const asset = (path: string): Asset => {
    const bytes = new Uint8Array(readFileSync(path));
    return { bytes, type: TYPES[extname(path)], hash: Bun.hash(bytes).toString(36) };
  };
  table = new Map([
    ...files(ASSET_DIR)
      .filter((path) => TYPES[extname(path)])
      .map((path) => [relative(ASSET_DIR, path), asset(path)] as const),
    ...Object.entries(vendored()).map(([name, path]) => [name, asset(path)] as const),
  ]);
  return table;
}

/** The URL a page names an asset by: its path and its content's hash. */
export function assetUrl(name: string): string {
  const asset = assets().get(name);
  if (!asset) throw new Error(`No asset ${name} in ${ASSET_DIR}`);
  return `/assets/${name}?v=${asset.hash}`;
}

/** GET /assets/<name>. Asked for by its current hash, it is kept for a year; otherwise it is checked each time. */
export function assetResponse(name: string, version: string | null): Response {
  const asset = assets().get(name);
  if (!asset) return new Response("Not found", { status: 404 });
  return new Response(asset.bytes, {
    headers: {
      "content-type": asset.type,
      "cache-control": version === asset.hash ? "public, max-age=31536000, immutable" : "no-cache",
      etag: `"${asset.hash}"`,
      "x-content-type-options": "nosniff",
    },
  });
}
