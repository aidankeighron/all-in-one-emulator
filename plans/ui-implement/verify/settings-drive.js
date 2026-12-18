const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch(); const out = process.argv[2] || '/tmp/claude-0/s/995086982093/scratchpad/v';
  const p = await b.newPage({ viewport: { width: 1920, height: 1080 } }); const errs = [];
  p.on('pageerror', e => errs.push('PAGEERR ' + e.message)); p.on('console', m => m.type() === 'error' && errs.push(m.text()));
  let power = 0; await p.route('**/api/system/power', r => { power++; r.fulfill({ json: { ok: true } }); });
  const st = () => p.evaluate(() => [SettingsUI.state(), document.querySelector('.r2.foc .r2-l, .s2-tile.foc .s2-tn')?.textContent]);
  const k = async key => { await p.keyboard.press(key); await p.waitForTimeout(250); };
  await p.goto('http://localhost:3123/'); await p.waitForTimeout(1200);
  await p.click('#bb-settings'); await p.waitForTimeout(600);
  console.log('open', await st());
  await k('Enter'); console.log('sound', await st());
  await k('ArrowDown'); await k('ArrowRight'); console.log('sfx', await p.evaluate(() => Sfx.settings.sfxVolume));
  await k('ArrowLeft'); await k('ArrowLeft'); console.log('sfx2', await p.evaluate(() => Sfx.settings.sfxVolume));
  await k('ArrowUp'); await k('Enter'); await p.waitForTimeout(400); console.log('sound toggle', await p.evaluate(() => Sfx.settings.enabled)); await k('Enter');
  await k(']'); await k('ArrowDown'); await k('ArrowRight'); await p.waitForTimeout(500); console.log('theme', await p.evaluate(() => [themeChoice, document.documentElement.dataset.theme]));
  await k('ArrowLeft'); await k('ArrowLeft'); await p.waitForTimeout(500); console.log('theme back', await p.evaluate(() => themeChoice));
  await p.screenshot({ path: `${out}/d-display.png` });
  // mouse: tile click via B then click Movies tile
  await k('Escape'); console.log('after B', await st());
  await p.click('.s2-tile:nth-child(5)'); await p.waitForTimeout(600); console.log('movies', await st());
  // TMDB key row: click field
  await p.click('.r2:has-text("TMDB key") .b2.field'); await p.waitForTimeout(400);
  console.log('pw open', await p.evaluate(() => pw.open));
  await p.keyboard.type('abc123'); console.log('pw text', await p.evaluate(() => pw.text)); await p.screenshot({ path: `${out}/d-kb.png` });
  await k('Escape'); console.log('pw closed', await p.evaluate(() => pw.open), await st());
  // video checks sub page
  await p.click('.r2:has-text("Video checks")'); await p.waitForTimeout(700); console.log('sub', await st()); await p.screenshot({ path: `${out}/d-video.png` });
  await p.click('.chip[data-act=b]'); console.log('hint B', await st());
  // power with dialog
  await p.click('.chip[data-act=rb]'); await k(']'); await k(']'); console.log('at', await st());
  await k('Enter'); await p.screenshot({ path: `${out}/d-dlg.png` }); console.log('dlg', await p.evaluate(() => document.querySelector('.dlg-t')?.textContent));
  await k('Enter'); console.log('after No, power calls', power);
  await k('Enter'); await k('ArrowLeft'); await k('Enter'); await p.waitForTimeout(300); console.log('after Yes, power calls', power);
  // mappings legacy
  for (let i = 0; i < 5; i++) await k('['); console.log('at', await st());
  await p.click('.r2:has-text("Mappings")'); await p.waitForTimeout(1200); await p.screenshot({ path: `${out}/d-maps.png` });
  console.log('legacy open', await p.evaluate(() => [legacyOpen(), SettingsUI.visible, settingsTab]));
  await k('Escape'); await p.waitForTimeout(400); console.log('back from maps', await p.evaluate(() => [legacyOpen(), SettingsUI.visible, settingsOpen]));
  await k('Escape'); await k('Escape'); await p.waitForTimeout(300); console.log('closed', await p.evaluate(() => [SettingsUI.visible, settingsOpen]));
  console.log('errors', errs.slice(0, 8));
  await b.close();
})();
