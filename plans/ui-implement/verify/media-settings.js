const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1920, height: 1080 } }); const errs = [];
  p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:3123/'); await p.waitForTimeout(1200);
  await p.keyboard.press(']'); await p.waitForTimeout(300);
  await p.evaluate(() => openSettings('movies')); await p.waitForTimeout(900);
  const rows = await p.evaluate(() => [...document.querySelectorAll('#settings2 .r2')].map(r => r.textContent.replace(/\s+/g, ' ').trim().slice(0, 40)));
  console.log(rows);
  await p.screenshot({ path: '/tmp/claude-0/s/995086982093/scratchpad/v/s-movies.png' });
  await p.locator('#settings2 .r2', { hasText: 'Media page layout' }).locator('[data-act="right"]').click(); await p.waitForTimeout(600);
  console.log('layout', await p.evaluate(() => [mediaLayout(), mediaPrefs.layout]));
  await p.locator('#settings2 .r2', { hasText: 'Mark as Done' }).click(); await p.waitForTimeout(900);
  console.log('autoDone', await p.evaluate(() => mediaPrefs.autoDone));
  await p.keyboard.press('Escape'); await p.keyboard.press('Escape'); await p.waitForTimeout(500);
  console.log('shelf shown', await p.evaluate(() => !!document.querySelector('#media-home.shelf')), errs);
  // restore defaults
  await p.evaluate(() => fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ media: { layout: 'rows', autoDone: true } }) }));
  await b.close();
})();
