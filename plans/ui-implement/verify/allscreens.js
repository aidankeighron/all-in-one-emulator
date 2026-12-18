// Every screen x size: text boxes that overlap, text cut off, bordered boxes / shadows / glows that overlap.
// Usage: node allscreens.js [sceneFilter,comma] [sizeFilter,comma like 1280] [shots]
const { chromium } = require('playwright');
const SIZES = [[1024, 600], [1280, 720], [1366, 768], [1920, 1080], [2560, 1440]];
const sleep = (p, n = 700) => p.waitForTimeout(n);
const FAKE_PAD = () => {
  const fam = (padProfiles.find(x => x.family) || {}).family;
  const c = { key: 'k1', name: 'Xbox Wireless Controller', kind: 'xbox', slot: 0, player: 1, family: fam, auto: {}, choice: {}, virtual: false, battery: { low: true, level: 'low', percent: 15 } };
  for (const [t] of MAP_TARGETS) { const f = MAP_FIELD[t]; c.auto[f] = (padProfiles.find(p => p.target === t) || {}).id; c.choice[f] = 'auto'; }
  padList = [c]; padSlots = [{ index: 0, mode: 'physical', controller: c }]; return c;
};
const S = {
  games: async p => {},
  media: async p => { await p.keyboard.press(']'); },
  shelf: async p => { await p.evaluate(() => { mediaPrefs = { ...(mediaPrefs || {}), layout: 'shelf' }; }); await p.keyboard.press(']'); },
  'media-empty': async p => { await p.route('**/api/games', async r => { const res = await r.fetch(); const j = await res.json(); j.games = j.games.filter(g => !g.kind); await r.fulfill({ response: res, json: j }); }); await p.evaluate(() => { homeMode = 'media'; loadGames(); }); },
  pads: async p => { await p.evaluate(FAKE_PAD); await p.keyboard.press('PageUp'); },
  'pads-empty': async p => { await p.keyboard.press('PageUp'); },
  'save-sheet': async p => { await p.evaluate(() => openSaveSheet(allGames.find(g => g.kind !== 'movie' && g.kind !== 'show' && g.installed !== false) || allGames[0])); },
  'start-sheet': async p => { await p.keyboard.press(']'); await sleep(p); await p.evaluate(() => PlayerUI.choose(allGames.find(g => g.kind === 'movie'))); },
  episodes: async p => { await p.keyboard.press(']'); await sleep(p); await p.evaluate(() => PlayerUI.episodes(allGames.find(g => g.kind === 'show').id)); },
  matches: async p => { await p.evaluate(() => PlayerUI.matches()); },
  'padmap': async p => { await p.evaluate(() => { FAKE(); document.getElementById('padmap-overlay').classList.add('open'); pm.open = true; pm.slot = 0; pm.col = 0; pm.idx = pmColumns().map(() => 0); renderPadMap(); }); },
  players: async p => { await p.evaluate(FAKE_PAD); await p.evaluate(() => openPlayers()); },
  'players-empty': async p => { await p.evaluate(() => openPlayers()); },
  pair: async p => { await p.evaluate(() => openPair()); },
  guide: async p => { await p.evaluate(() => openGuide()); },
  keyboard: async p => { await p.evaluate(() => askPassword('abc', () => {}, { title: 'Enter the TMDB key', eyebrow: 'Movies', max: 40, submit: 'Save' })); },
  devices: async p => { await p.evaluate(() => DevicesUI.show()); },
  downloads: async p => { await p.evaluate(() => DownloadsUI.show()); },
  setup: async p => { await p.evaluate(() => SetupUI.show()); },
  keys: async p => { await p.evaluate(() => KeysUI.show()); },
  import: async p => { await p.evaluate(() => ImportUI.show()); },
  'import-picker': async p => { await p.evaluate(() => ImportUI.show()); await sleep(p, 500); await p.click('.add-folder'); },
  mappings: async p => { await p.evaluate(() => openSettings('mappings')); },
  'mappings-new': async p => { await p.evaluate(() => openSettings('mappings')); await sleep(p); await p.click('text=New mapping'); },
  'power-dialog': async p => { await p.evaluate(() => SettingsUI.open('power')); await sleep(p); await p.click('#settings2 .r2 >> nth=0'); await sleep(p, 300); await p.keyboard.press('Enter'); },
  dropdown: async p => { await p.evaluate(() => pickFrom([{ head: 'Wii', items: [{ value: 'a', label: 'Automatic · Official Wii Remote' }, { value: 'b', label: 'Wii Classic Controller (Xbox / generic)' }, { value: 'c', label: 'Not available', off: true }] }], 'a', () => {})); },
  toast: async p => { await p.evaluate(() => showToast('Xbox Wireless Controller (Player 1): battery low and a long message that wraps')); },
  pause: async p => { await sleep(p, 1200); },
  'pause-confirm': async p => { await sleep(p, 1200); await p.keyboard.press('ArrowLeft'); await p.keyboard.press('Enter'); },
};
for (const pg of ['home', 'sound', 'display', 'controllers', 'games', 'movies', 'network', 'system', 'power', 'keys', 'emulators', 'videochecks', 'about', 'netchecks', 'share', 'wifidetails', 'updatelog', 'kiosklogin'])
  S['set-' + pg] = async p => { await p.evaluate(g => { if (g === 'home') openSettings('home'); else { openSettings('home'); SettingsUI.open(g); } }, pg); };

const measure = () => {
  const vis = el => { for (let e = el; e; e = e.parentElement) { const cs = getComputedStyle(e); if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity < 0.05) return false; } return true; };
  const clipOf = (el, r) => { let c = { l: r.left, t: r.top, r: r.right, b: r.bottom }; for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) { const s = getComputedStyle(a); if (/(hidden|auto|scroll|clip)/.test(s.overflowX + s.overflowY)) { const ar = a.getBoundingClientRect(); c = { l: Math.max(c.l, ar.left), t: Math.max(c.t, ar.top), r: Math.min(c.r, ar.right), b: Math.min(c.b, ar.bottom) }; } } return c; };
  const covered = (el, r) => { const hit = document.elementFromPoint(Math.min(innerWidth - 1, Math.max(0, (r.left + r.right) / 2)), Math.min(innerHeight - 1, Math.max(0, (r.top + r.bottom) / 2))); return hit && !(el.contains(hit) || hit.contains(el)); };
  const name = el => el.tagName + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '') + (el.id ? '#' + el.id : '');
  const text = [], boxes = [], issues = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n;
  while ((n = walker.nextNode())) {
    const t = n.textContent.trim(); const el = n.parentElement; if (!t || !el || /^(SCRIPT|STYLE|OPTION|NOSCRIPT)$/.test(el.tagName) || !vis(el)) continue;
    const range = document.createRange(); range.selectNodeContents(n); const rs = [...range.getClientRects()].filter(r => r.width > 1 && r.height > 1); if (!rs.length) continue;
    for (const r of rs) {
      if (covered(el, r)) continue;
      const c = clipOf(el, r);
      const hcut = r.right > c.r + 2 || r.left < c.l - 2;
      const off = r.right > innerWidth + 1 || r.left < -1;
      if (hcut || off) issues.push(`TEXT-CUT "${t.slice(0, 36)}" ${off ? 'off-screen' : 'clipped'} ${name(el)}`);
      const cut = r.bottom > c.b + 2 || r.top < c.t - 2;
      if (cut && !hcut && !off) continue;
      text.push({ t: t.slice(0, 36), l: Math.max(r.left, c.l), tp: Math.max(r.top, c.t), r: Math.min(r.right, c.r), b: Math.min(r.bottom, c.b), n: name(el), el });
    }
  }
  for (let i = 0; i < text.length; i++) for (let j = i + 1; j < text.length; j++) { const a = text[i], c = text[j]; if (a.el === c.el) continue; const ox = Math.min(a.r, c.r) - Math.max(a.l, c.l), oy = Math.min(a.b, c.b) - Math.max(a.tp, c.tp); if (ox > 3 && oy > 3) issues.push(`TEXT "${a.t}" x "${c.t}" (${a.n} / ${c.n})`); }
  for (const el of document.body.querySelectorAll('*')) {
    const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); if (r.width < 8 || r.height < 8) continue;
    if (r.width > innerWidth * 0.98 && r.height > innerHeight * 0.9) continue;
    const bw = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderLeftWidth);
    const hasBorder = bw > 0 && cs.borderTopStyle !== 'none' && !/rgba\(\d+, \d+, \d+, 0\)/.test(cs.borderTopColor);
    const glow = cs.boxShadow !== 'none' && /rgba?\(\d+, \d+, \d+, (0\.[2-9]|1)/.test(cs.boxShadow);
    if (!hasBorder && !glow) continue; if (!vis(el) || covered(el, r)) continue;
    const c = clipOf(el, r); if (c.r - c.l < 8 || c.b - c.t < 8) continue;
    boxes.push({ el, l: c.l, t: c.t, r: c.r, b: c.b, n: name(el) });
  }
  const reach = el => { const bs = getComputedStyle(el).boxShadow; if (!bs || bs === 'none') return null; let best = null;
    for (const part of bs.split(/,(?![^(]*\))/)) { if (/inset/.test(part)) continue; const col = /rgba?\(([^)]*)\)/.exec(part); const nums = part.replace(/rgba?\([^)]*\)/, '').trim().split(/\s+/).map(parseFloat).filter(x => !isNaN(x)); if (!col || nums.length < 2) continue; const [ox, oy, blur = 0, spread = 0] = nums; const al = col[1].split(',').length > 3 ? parseFloat(col[1].split(',')[3]) : 1; if (al < 0.2) continue; const e = Math.max(0, blur * 0.6 + spread); if (!best || e > best.e) best = { l: -e + ox, t: -e + oy, r: e + ox, b: e + oy, e: Math.round(e) }; }
    return best; };
  for (const a of boxes) { const rc = reach(a.el); if (!rc) continue; const s = { l: a.l + rc.l, t: a.t + rc.t, r: a.r + rc.r, b: a.b + rc.b };
    for (const c of boxes) { if (c === a || a.el.contains(c.el) || c.el.contains(a.el)) continue; const ox = Math.min(s.r, c.r) - Math.max(s.l, c.l), oy = Math.min(s.b, c.b) - Math.max(s.t, c.t); if (ox > 3 && oy > 3) issues.push(`GLOW ${a.n} (${rc.e}px) into ${c.n} ${Math.round(ox)}x${Math.round(oy)}`); } }
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) { const a = boxes[i], c = boxes[j]; if (a.el.contains(c.el) || c.el.contains(a.el)) continue; const ox = Math.min(a.r, c.r) - Math.max(a.l, c.l), oy = Math.min(a.b, c.b) - Math.max(a.t, c.t); if (ox > 2 && oy > 2) issues.push(`BORDER ${a.n} x ${c.n} ${Math.round(ox)}x${Math.round(oy)}`); }
  const out = [...new Set(issues)]; out.texts = text.length; return { issues: out, texts: text.length };
};
(async () => {
  const only = process.argv[2] && process.argv[2] !== 'all' ? process.argv[2].split(',') : null;
  const sizes = process.argv[3] && process.argv[3] !== 'all' ? SIZES.filter(s => process.argv[3].split(',').includes(String(s[0]))) : SIZES;
  const shots = process.argv[4] === 'shots';
  const b = await chromium.launch(); const results = {};
  for (const [w, h] of sizes) {
    for (const [name, setup] of Object.entries(S)) {
      if (only && !only.includes(name)) continue;
      const p = await b.newPage({ viewport: { width: w, height: h } });
      await p.addInitScript(() => { window.FAKE = () => {}; });
      await p.route('**/api/games', async r => { const res = await r.fetch(); const j = await res.json(); let n = 0; for (const g of j.games) if (g.kind) { if (n < 2) { g.resume = { updatedAt: 9 - n }; g.progress = .4; } if (g.kind === 'show') g.resumeLabel = 'S1 · E2'; n++; } await r.fulfill({ response: res, json: j }); });
      try {
        if (name.startsWith('pause')) await p.route('**/api/status', async r => { const res = await r.fetch(); const j = await res.json(); j.paused = true; j.running = true; j.controllersChanged = true; j.game = { path: 'wii/Wii Game 1.iso', title: 'Wii Game 1', console: 'wii' }; await r.fulfill({ response: res, json: j }); });
        await p.goto('http://localhost:3123/' + (name.startsWith('pause') ? '?pause=1' : '')); await sleep(p, 1000);
        if (name === 'padmap') await p.evaluate(`(${FAKE_PAD.toString()})(); window.FAKE = () => {};`);
        await setup(p); await sleep(p, 900); await p.mouse.move(w - 2, h - 2); await sleep(p, 250);
        const { issues, texts } = await p.evaluate(measure); if (texts < 6) issues.push('FEW TEXTS (' + texts + '): screen may not have opened');
        if (issues.length) { results[`${w}x${h} ${name}`] = issues; if (shots) await p.screenshot({ path: `/tmp/claude-0/s/995086982093/scratchpad/v/z-${name}-${w}.png` }); }
        else results[`${w}x${h} ${name}`] = [];
      } catch (e) { results[`${w}x${h} ${name}`] = ['SETUP FAILED: ' + e.message.split('\n')[0]]; }
      await p.close();
    }
  }
  await b.close();
  require('fs').writeFileSync('/tmp/claude-0/s/995086982093/scratchpad/all.json', JSON.stringify(results, null, 1));
  const bad = Object.entries(results).filter(([, v]) => v.length);
  for (const [k, v] of bad) { console.log(k, v.length); v.slice(0, 6).forEach(x => console.log('   ', x)); }
  console.log('screens checked', Object.keys(results).length, 'with issues', bad.length);
})();
