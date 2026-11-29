/**
 * site/ (GitHub Pages) serves copies of some of the door's static files: the scan page and what the replay page imports.
 * This is the list (no tests of its own; the name keeps it inside W4's test/ui.*.test.ts files). test/ui.site.test.ts
 * fails if a copy drifts from the door's file, and `bun run test/ui.site-files.test.ts --write` copies them again
 * (index.html with its body marked to read config.json) and sets site/sw.js's RELEASE. Only --write writes, so
 * `bun test` never copies.
 */
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const SITE_SHARED = [
  "favicon.svg",
  "css/base.css",
  "css/page.css",
  "css/drill.css",
  "js/scan.js",
  "js/contract.js",
  "js/render.js",
  "js/store.js",
  "js/view.js",
] as const;

export const PUBLIC_ROOT = join(import.meta.dir, "../src/ui/public");
export const SITE_ROOT = join(import.meta.dir, "../site");
export const SITE_COPY_COMMAND = "bun run test/ui.site-files.test.ts --write";

/** The Pages scan page is the door's, except that it reads the door's URL from config.json. */
export const SITE_BODY = '<body data-config="config.json">';
export function siteIndex(doorIndex: string): string {
  if (!doorIndex.includes("<body>")) throw new Error("index.html: no plain <body> to mark");
  return doorIndex.replace("<body>", SITE_BODY);
}

/**
 * The scan page's code files that site/sw.js keeps as one release (config.json is data, refreshed on its own).
 * sw.js's RELEASE is the first 12 hex digits of a sha256 over them, so a changed file changes sw.js, and the browser
 * installs a new worker and with it the whole new release.
 */
export const SW_CODE = ["index.html", "favicon.svg", "css/base.css", "css/page.css", "js/scan.js"] as const;
export const SW_RELEASE_RE = /^const RELEASE = "([0-9a-f]{12})";$/m;
export function swRelease(root = SITE_ROOT): string {
  const h = createHash("sha256");
  for (const f of SW_CODE) h.update(`${f}\0`).update(readFileSync(join(root, f))).update("\0");
  return h.digest("hex").slice(0, 12);
}

if (import.meta.main && process.argv.includes("--write")) {
  for (const f of SITE_SHARED) {
    mkdirSync(dirname(join(SITE_ROOT, f)), { recursive: true });
    copyFileSync(join(PUBLIC_ROOT, f), join(SITE_ROOT, f));
  }
  writeFileSync(join(SITE_ROOT, "index.html"), siteIndex(readFileSync(join(PUBLIC_ROOT, "index.html"), "utf8")));
  const sw = readFileSync(join(SITE_ROOT, "sw.js"), "utf8");
  if (!SW_RELEASE_RE.test(sw)) throw new Error('site/sw.js: no `const RELEASE = "<12 hex>";` line to update');
  writeFileSync(join(SITE_ROOT, "sw.js"), sw.replace(SW_RELEASE_RE, `const RELEASE = "${swRelease()}";`));
  console.log(`copied ${SITE_SHARED.length + 1} files into site/, sw.js release ${swRelease()}`);
}
