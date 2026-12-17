const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch(); const out = process.argv[2] || '/tmp/claude-0/s/995086982093/scratchpad/v';
  require('fs').mkdirSync(out, { recursive: true });
  for (const [w, h] of [[1280, 720], [1920, 1080], [2560, 1440]]) {
    const p = await b.newPage({ viewport: { width: w, height: h } }); const errs = [];
    p.on('pageerror', e => errs.push(e.message)); p.on('console', m => m.type() === 'error' && errs.push(m.text()));
    await p.goto('http://localhost:3123/'); await p.waitForTimeout(1500);
    const info = await p.evaluate(() => ({ cols: COLUMNS, per: CHANNELS_PER_PAGE, tiles: document.querySelectorAll('#channel-grid .wii-channel').length, mode: document.getElementById('mode-name').textContent }));
    console.log(w, JSON.stringify(info));
    await p.screenshot({ path: `${out}/home-${w}.png` });
    if (w === 1920) {
      await p.keyboard.press(']'); await p.waitForTimeout(500);
      console.log('after ]', await p.evaluate(() => [homeMode, document.getElementById('mode-name').textContent, document.querySelectorAll('#channel-grid .wii-channel').length]));
      await p.screenshot({ path: `${out}/media-1920.png` });
      await p.click('#mode-bubble'); await p.waitForTimeout(300);
      console.log('after click', await p.evaluate(() => homeMode));
      await p.keyboard.press('PageUp'); await p.waitForTimeout(300);
      await p.screenshot({ path: `${out}/pads-1920.png` });
      await p.reload(); await p.waitForTimeout(1200);
      console.log('reload', await p.evaluate(() => [homeMode, page]));
      await p.goto('http://localhost:3123/?pause=1'); await p.waitForTimeout(800);
    }
    console.log('errors', errs.slice(0, 5));
    await p.close();
  }
  await b.close();
})();
