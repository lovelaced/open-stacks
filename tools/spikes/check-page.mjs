// Spike 1: load the deployed connection check page inside the paseo.li host frame
// with the locally installed Chrome, read its results and take screenshots.
//
// Usage: node check-page.mjs [url]

import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const url = process.argv[2] ?? 'https://open-stacks-spike.paseo.li/';
const outDir = join(dirname(fileURLToPath(import.meta.url)), 'out');
mkdirSync(outDir, { recursive: true });

async function findResults(page, timeoutMs = 300_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      try {
        const done = await frame.evaluate(() => (window.__spike?.done ? window.__spike : null));
        if (done) return { frame, results: done };
      } catch {
        // frame navigated or is not ready yet
      }
    }
    await page.waitForTimeout(1000);
  }
  throw new Error('the check page did not finish in time');
}

async function visit(browser, name, viewport, { reload = false } = {}) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const headers = {};
  page.on('response', (res) => {
    const u = res.url();
    if (res.request().resourceType() === 'document') headers[u] = res.headers();
  });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  let { frame, results } = await findResults(page);
  const runs = [results];
  if (reload) {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 });
    ({ frame, results } = await findResults(page));
    runs.push(results);
  }
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(outDir, `page-${name}.png`), fullPage: false });
  const frames = page.frames().map((f) => f.url());
  const frameAttrs = await page
    .evaluate(() =>
      [...document.querySelectorAll('iframe')].map((f) => ({
        src: f.src,
        sandbox: f.getAttribute('sandbox'),
        allow: f.getAttribute('allow'),
        credentialless: f.credentialless ?? null,
      })),
    )
    .catch(() => []);
  await context.close();
  return { name, viewport, productFrame: frame.url(), frames, frameAttrs, documentHeaders: headers, runs };
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const phone = await visit(browser, '390', { width: 390, height: 844 }, { reload: true });
  const desktop = await visit(browser, '1280', { width: 1280, height: 900 });
  writeFileSync(join(outDir, 'check-page.json'), JSON.stringify({ url, phone, desktop }, null, 2) + '\n');

  for (const view of [phone, desktop]) {
    const last = view.runs.at(-1);
    const checks = Object.entries(last.checks);
    console.log(`\n${view.name}px, product frame ${view.productFrame}`);
    console.log(`frames: ${view.frames.join(' | ')}`);
    for (const [name, c] of checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${name}: ${c.detail} (${c.ms} ms)`);
    console.log(`  environment: ${JSON.stringify(last.environment)}`);
  }
  const first = phone.runs[0].checks;
  const second = phone.runs[1].checks;
  console.log('\nStorage across a reload (first load -> second load):');
  for (const name of ['Local storage', 'IndexedDB', 'Cache storage', 'Private file system']) {
    console.log(`  ${name}: "${first[name]?.detail}" -> "${second[name]?.detail}"`);
  }
  console.log('\nIframe attributes:', JSON.stringify(phone.frameAttrs));
} finally {
  await browser.close();
}
