const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch(); const out = process.argv[2] || '/tmp/claude-0/s/995086982093/scratchpad/v';
  const p = await b.newPage({ viewport: { width: 1920, height: 1080 } }); const errs = [];
  p.on('pageerror', e => errs.push('PAGEERR ' + e.message)); p.on('console', m => m.type() === 'error' && errs.push(m.text()));
  await p.route('**/api/system/power', r => r.fulfill({ json: { ok: true } }));
  await p.goto('http://localhost:3123/'); await p.waitForTimeout(1200);
  await p.click('#bb-settings'); await p.waitForTimeout(800);
  await p.screenshot({ path: `${out}/s2-home.png` });
  const cats = ['sound','display','controllers','games','movies','network','system','power'];
  for (let i = 0; i < 8; i++) {
    await p.keyboard.press(i === 0 ? 'Enter' : ']'); await p.waitForTimeout(900);
    await p.screenshot({ path: `${out}/s2-${cats[i]}.png` });
    console.log(cats[i], await p.evaluate(() => SettingsUI.state()));
  }
  console.log('errors', errs.slice(0, 8));
  await b.close();
})();
