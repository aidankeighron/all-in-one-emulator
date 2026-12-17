const { chromium } = require('playwright');
const D = process.argv[2]; const out = process.argv[3] || '/tmp/claude-0/s/995086982093/scratchpad/v';
(async () => {
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1920, height: 1080 } }); const errs = [];
  p.on('pageerror', e => errs.push('PAGEERR ' + e.message)); p.on('console', m => m.type() === 'error' && errs.push(m.text()));
  await p.goto('http://localhost:3123/'); await p.waitForTimeout(1200);
  await p.click('#bb-import'); await p.waitForTimeout(800); await p.screenshot({ path: `${out}/i-empty.png` });
  await p.click('.add-folder'); await p.waitForTimeout(700);
  // type path? navigate via list: click entries until the watch folder
  await p.screenshot({ path: `${out}/i-browse0.png` });
  console.log('crumb', await p.textContent('#imp-crumb'));
  // use the API to jump: choose path by clicking rows; find folder named tmp
  for (const name of ['Home', 'watchme']) { await p.click(`.frow.nav:has-text("${name}")`); await p.waitForTimeout(500); }
  console.log('crumb', await p.textContent('#imp-crumb'));
  await p.screenshot({ path: `${out}/i-browse1.png` });
  await p.click('.imp-use .add-folder'); await p.waitForTimeout(2500);
  await p.screenshot({ path: `${out}/i-list.png` });
  console.log('rows', await p.$$eval('#imp-list .frow', r => r.map(x => x.textContent.trim().slice(0, 80))));
  console.log('movie moved', require('fs').existsSync(`${D}/media/Movies/Some Movie (2001)/Some.Movie.2001.1080p.mkv`));
  await p.click('.frow:has-text("Mystery") button:has-text("Wii")').catch(e => console.log('no mystery btn', e.message.slice(0, 60)));
  await p.waitForTimeout(1500);
  await p.click('.frow:has-text("watchme") button:has-text("Stop watching")'); await p.waitForTimeout(400);
  await p.screenshot({ path: `${out}/i-confirm.png` }); await p.click('[data-dc="0"]'); await p.waitForTimeout(600);
  console.log('after stop', await p.$$eval('#imp-list .frow', r => r.length));
  await p.keyboard.press('Escape'); await p.waitForTimeout(300); console.log('closed', await p.evaluate(() => ImportUI.open));
  console.log('errors', errs.slice(0, 5));
  await b.close();
})();
