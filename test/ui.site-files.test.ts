/**
 * site/ (GitHub Pages) serves copies of some of the door's static files: the scan page and what the replay page imports.
 * This is the list (no tests of its own; the name keeps it inside W4's test/ui.*.test.ts files). test/ui.site.test.ts
 * fails if a copy drifts from the door's file, and `bun run test/ui.site-files.test.ts --write` copies them again
 * (index.html with its body marked to read config.json). Only --write writes, so `bun test` never copies.
 */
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

if (import.meta.main && process.argv.includes("--write")) {
  for (const f of SITE_SHARED) {
    mkdirSync(dirname(join(SITE_ROOT, f)), { recursive: true });
    copyFileSync(join(PUBLIC_ROOT, f), join(SITE_ROOT, f));
  }
  writeFileSync(join(SITE_ROOT, "index.html"), siteIndex(readFileSync(join(PUBLIC_ROOT, "index.html"), "utf8")));
  console.log(`copied ${SITE_SHARED.length + 1} files into site/`);
}
