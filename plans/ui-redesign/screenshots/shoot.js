// Screenshots every mockup view and the style guide at 1280x720 and 1920x1080.
// Run from the repo root:  node plans/ui-redesign/screenshots/shoot.js [filter]
// Uses the Playwright that is already installed (require('playwright')); file:// URLs, no server needed.
const { chromium } = require('playwright');
const path = require('path');
const base = path.resolve(__dirname, '..');
const out = __dirname;
const MOCKS = ['1-wii', '2-switch', '3-xmb', '4-rows', '5-split', '6-shelf', '7-index'];
const VIEWS = ['home', 'settings', 'import'];
const EXTRA = { '5-split': ['media'], '7-index': ['search'] };
const SIZES = [[1280, 720], [1920, 1080]];
(async () => {
  const filter = process.argv[2] || '';
  const b = await chromium.launch();
  const errors = [];
  for (const [w, h] of SIZES) {
    const p = await b.newPage({ viewport: { width: w, height: h } });
    p.on('pageerror', e => errors.push(`${p.url()}: ${e.message}`));
    if ('styleguide'.includes(filter) || !filter) {
      await p.goto('file://' + path.join(base, 'design-system/styleguide.html'));
      await p.waitForTimeout(300);
      await p.screenshot({ path: path.join(out, `styleguide-${w}.png`), fullPage: true });
    }
    for (const m of MOCKS) {
      if (filter && !m.includes(filter)) continue;
      for (const v of [...VIEWS, ...(EXTRA[m] || [])]) {
        await p.goto('file://' + path.join(base, `mockups/${m}.html#${v}`));
        await p.waitForTimeout(350);
        await p.screenshot({ path: path.join(out, `${m}-${v}-${w}.png`) });
      }
      if (w === 1920) {
        await p.goto('file://' + path.join(base, `mockups/${m}.html?rationale#home`));
        await p.waitForTimeout(300);
        await p.screenshot({ path: path.join(out, `${m}-rationale-${w}.png`) });
      }
    }
    if (!filter || 'index'.includes(filter)) {
      await p.goto('file://' + path.join(base, 'mockups/index.html'));
      await p.waitForTimeout(200);
      await p.screenshot({ path: path.join(out, `mockups-index-${w}.png`), fullPage: true });
    }
    await p.close();
  }
  await b.close();
  if (errors.length) { console.log('PAGE ERRORS:\n' + errors.join('\n')); process.exitCode = 1; } else console.log('ok');
})();
