// Opens the test page, prints the session id, raises one error, and keeps
// the page open for RUN_MS so e2e.sh can check assist while it is live.
// Also writes a jpeg preview and a webm video for the spot check (E7).
import { chromium } from 'playwright';
import { mkdirSync, readdirSync, renameSync } from 'node:fs';

const out = process.env.OUT_DIR || '.';
const runMs = parseInt(process.env.RUN_MS || '60000', 10);
mkdirSync(`${out}/video`, { recursive: true });

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const ctx = await browser.newContext({
  viewport: { width: 1280, height: 800 },
  recordVideo: { dir: `${out}/video`, size: { width: 640, height: 400 } },
});
const page = await ctx.newPage();
const ingest = [];
page.on('response', (r) => { if (r.url().includes('/ingest/')) ingest.push(`${r.status()} ${r.url()}`); });

await page.goto('http://127.0.0.1:8096/', { waitUntil: 'networkidle' });
await page.waitForFunction(() => window.__sid, null, { timeout: 30000 });
const sid = await page.evaluate(() => window.__sid);
console.log(`SID=${sid}`);

await page.click('#btn');
await page.evaluate(() => window.boom());
await page.screenshot({ path: `${out}/preview.jpg`, type: 'jpeg', quality: 50 });
for (let i = 0; i < runMs / 2000; i++) {
  await page.click('#btn');
  await page.mouse.wheel(0, i % 2 ? 300 : -300);
  await page.waitForTimeout(2000);
}
const bad = ingest.filter((l) => !/^2\d\d /.test(l));
console.log(`INGEST_TOTAL=${ingest.length} INGEST_NON2XX=${bad.length}`);
bad.slice(0, 5).forEach((l) => console.log(`INGEST_BAD ${l}`));
await ctx.close();
await browser.close();
const v = readdirSync(`${out}/video`).find((f) => f.endsWith('.webm'));
if (v) renameSync(`${out}/video/${v}`, `${out}/video.webm`);
console.log('DRIVE_DONE');
