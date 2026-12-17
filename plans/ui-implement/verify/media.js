// Media page, both layouts. /api/games is augmented in the browser with posters, progress and a resume so the layouts have something to show.
const { chromium } = require('playwright');
const poster = (t, c) => 'data:image/svg+xml;utf8,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450"><rect width="300" height="450" fill="${c}"/><text x="150" y="225" font-size="30" text-anchor="middle" fill="#fff">${t}</text></svg>`);
(async () => {
  const b = await chromium.launch(); const out = process.argv[2] || '/tmp/claude-0/s/995086982093/scratchpad/v';
  const cols = ['#3a6ea5', '#a53a6e', '#3aa57a', '#a58a3a', '#6e3aa5'];
  for (const layout of ['rows', 'shelf']) for (const [w, h] of [[1280, 720], [1920, 1080]]) {
    const p = await b.newPage({ viewport: { width: w, height: h } }); const errs = [];
    p.on('pageerror', e => errs.push(e.message)); p.on('console', m => m.type() === 'error' && errs.push(m.text()));
    await p.route('**/api/games', async r => {
      const res = await r.fetch(); const j = await res.json(); let n = 0;
      for (const g of j.games) if (g.kind) { g.art = poster(g.title, cols[n % 5]); if (n === 0) { g.resume = { updatedAt: 5 }; g.progress = .4; } if (n === 1) { g.resume = { updatedAt: 9 }; g.progress = .7; } if (n === 2) g.watched = true; if (n === 3) g.favorite = true; if (n === 4) g.backlog = true; if (g.kind === 'show') { g.resumeLabel = 'S1 · E2'; g.resume = { updatedAt: 7 }; g.progress = .2; } n++; }
      await r.fulfill({ response: res, json: j });
    });
    await p.route('**/api/settings', async r => { if (r.request().method() !== 'GET') return r.continue(); const res = await r.fetch(); const j = await res.json(); j.media = { ...j.media, layout }; await r.fulfill({ response: res, json: j }); });
    await p.goto('http://localhost:3123/'); await p.waitForTimeout(1500);
    await p.keyboard.press(']'); await p.waitForTimeout(600);
    console.log(layout, w, await p.evaluate(() => [homeMode, mediaLayout(), document.querySelectorAll('#media-home [data-i]').length, selectedIndex, zone]));
    await p.screenshot({ path: `${out}/m-${layout}-${w}.png` });
    if (w === 1920) {
      for (const k of ['ArrowRight', 'ArrowDown', 'ArrowDown', 'ArrowRight', 'ArrowUp']) { await p.keyboard.press(k); await p.waitForTimeout(150); }
      console.log(' after keys', await p.evaluate(() => [selectedIndex, zone, document.querySelector('#media-home .selected')?.textContent.trim().slice(0, 20)]));
      await p.screenshot({ path: `${out}/m-${layout}-keys.png` });
      await p.keyboard.press('ArrowUp'); await p.keyboard.press('ArrowUp'); await p.keyboard.press('ArrowUp');
      console.log(' up out', await p.evaluate(() => zone));
      await p.keyboard.press('ArrowDown'); await p.keyboard.press('x'); await p.waitForTimeout(400);
      console.log(' star', await p.evaluate(() => [document.querySelector('#media-home .selected')?.className]));
    }
    console.log(' errors', errs.slice(0, 5));
    await p.close();
  }
  await b.close();
})();
