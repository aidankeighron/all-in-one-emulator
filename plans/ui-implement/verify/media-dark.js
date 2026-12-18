const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch(); const out = '/tmp/claude-0/s/995086982093/scratchpad/v';
  const p = await b.newPage({ viewport: { width: 1920, height: 1080 } });
  await p.goto('http://localhost:3123/'); await p.waitForTimeout(1200);
  await p.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await p.keyboard.press(']'); await p.waitForTimeout(500);
  await p.screenshot({ path: `${out}/m-dark.png` });
  // empty state: no media
  await p.route('**/api/games', async r => { const res = await r.fetch(); const j = await res.json(); j.games = j.games.filter(g => !g.kind); await r.fulfill({ response: res, json: j }); });
  await p.evaluate(() => loadGames()); await p.waitForTimeout(800);
  await p.screenshot({ path: `${out}/m-empty.png` });
  await p.click('#mh-import'); await p.waitForTimeout(500);
  console.log('import open', await p.evaluate(() => !!document.querySelector('#imp-overlay.show, #imp-overlay:not(.hidden)')));
  await b.close();
})();
