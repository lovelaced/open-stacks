// Retakes the screenshots the README shows, in light and dark.
//
// Needs: Google Chrome installed, and the site being served locally:
//   VITE_ROOT_CID=<published index root> npm run build --workspace apps/web
//   npm run preview --workspace apps/web -- --port 4173 --strictPort
// Then: node apps/web/scripts/readme-shots.mjs
//
// It reads the published index from the chain and downloads one small book
// (about 270 KB) from public IPFS twice, once per theme. It changes nothing
// outside docs/images/.

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const site = process.env.SITE ?? 'http://localhost:4173/';
const out = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/images');
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true });
for (const theme of ['light', 'dark']) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: theme });
  const page = await context.newPage();
  const shot = (name) => page.screenshot({ path: join(out, `${name}-${theme}.png`) });
  const settled = () => page.waitForFunction(() => document.querySelectorAll('.rows .row .status-wait').length === 0, null, { timeout: 30_000 }).catch(() => undefined);

  // 1. The first screen: shelves and a few entries to start with.
  await page.goto(site);
  await page.waitForSelector('.rows .row', { timeout: 60_000 });
  await settled();
  await page.waitForTimeout(600);
  await shot('home');

  // 2. A search, with the matched words marked.
  await page.fill('#q', 'cervantes');
  await page.waitForFunction(() => document.querySelectorAll('.rows .row mark').length > 0, null, { timeout: 60_000 });
  await settled();
  await page.waitForTimeout(600);
  await page.evaluate(() => document.activeElement?.blur());
  await shot('search');

  // 3. An entry after its file has been fetched and every piece checked.
  await page.fill('#q', 'meditaciones quijote');
  await page.waitForFunction(() => /Meditaciones/.test(document.querySelector('.rows .row')?.textContent ?? ''), null, { timeout: 60_000 });
  await page.click('.rows .row');
  await page.waitForSelector('.facts');
  await page.click('.fetch .button-main');
  await page.waitForSelector('.fetch-ok', { timeout: 180_000 });
  await page.waitForTimeout(800);
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot('entry');
  console.log(`${theme}: ${(await page.textContent('.fetch')).replace(/\s+/g, ' ').slice(0, 120)}`);
  await context.close();
}
await browser.close();
