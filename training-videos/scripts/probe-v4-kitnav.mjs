// Probe: why does the queue-row click stall inside a kit session? (read-only; no video kept)
import fs from 'node:fs';
import path from 'node:path';
import { startSession, TV_DIR } from '../kit/kit.mjs';
const fx = JSON.parse(fs.readFileSync(path.join(TV_DIR, 'demo-fixtures.json'), 'utf8')).video4_audit;
const s = await startSession({ name: 'probe-kitnav', device: 'desktop', baseURL: 'http://localhost:3000', outDir: path.join(TV_DIR, 'out', 'probe') });
const { page } = s;
page.on('console', (m) => ['error', 'warning'].includes(m.type()) && console.log('console:', m.type(), m.text().slice(0, 300)));
page.on('request', (r) => r.url().includes('installations/c') && console.log('REQ', r.method(), r.url().slice(0, 140), JSON.stringify(r.headers()['rsc'] ?? '')));
page.on('requestfailed', (r) => console.log('FAILED', r.url().slice(0, 140), r.failure()?.errorText));
await s.goto('/auth/login');
await s.login('auditor@kwality.in', 'Password123');
const variants = ['plain', 'kit'];
for (const [i, rec] of [fx.distance[0], fx.change[0]].entries()) {
  await s.goto('/audit/installations');
  await page.getByPlaceholder('Search by outlet code…').pressSequentially(rec.site.code, { delay: 60 });
  await page.waitForFunction((id) => {
    const r = document.querySelectorAll('a[href^="/audit/installations/"]');
    return r.length === 1 && r[0].getAttribute('href') === `/audit/installations/${id}`;
  }, rec.installId);
  await s.pause(1000);
  const row = page.locator(`a[href="/audit/installations/${rec.installId}"]`);
  const t = Date.now();
  if (variants[i] === 'plain') await row.click();
  else await s.click(row, { pauseAfter: 0 });
  const ok = await page.waitForURL(`**/${rec.installId}`, { timeout: 12000 }).then(() => true, () => false);
  console.log(variants[i], rec.site.code, ok, Date.now() - t, 'ms');
}
await s.context.close();
await s.browser.close();
