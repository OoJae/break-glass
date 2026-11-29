// Renders docs/brand/og-template.html to docs/brand/og-image.png (1200 x 630) with Playwright.
// Usage, from the repo root: node docs/brand/render-og.cjs [path to @playwright/test]
const path = require("node:path");
const pw = require(process.argv[2] || "@playwright/test");
(async () => {
  const dir = __dirname;
  const browser = await pw.chromium.launch({ channel: "chrome" });
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await page.goto("file://" + path.join(dir, "og-template.html"));
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(dir, "og-image.png") });
  await browser.close();
})();
