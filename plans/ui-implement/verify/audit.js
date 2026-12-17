// Overlap + contrast audit. For each size x theme x scene: text boxes that intersect, text cut off, and text contrast
// (foreground from computed style; background = pixels under the text with the text made transparent).
const { chromium } = require('playwright');
const zlib = require('zlib');
const SIZES = [[1024, 600], [1280, 720], [1366, 768], [1920, 1080], [2560, 1440]];
const poster = (t, c) => 'data:image/svg+xml;utf8,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450"><rect width="300" height="450" fill="${c}"/></svg>`);
const SCENES = {
  games: async p => {},
  media: async p => { await p.keyboard.press(']'); },
  shelf: async p => { await p.evaluate(() => { mediaPrefs = { ...(mediaPrefs || {}), layout: 'shelf' }; }); await p.keyboard.press(']'); },
  'set-home': async p => { await p.evaluate(() => openSettings('home')); },
  'set-sound': async p => { await p.evaluate(() => openSettings('home')); await p.waitForTimeout(300); await p.evaluate(() => SettingsUI.open('sound')); },
  'set-display': async p => { await p.evaluate(() => SettingsUI.open('display')); },
  'set-games': async p => { await p.evaluate(() => SettingsUI.open('games')); },
  'set-movies': async p => { await p.evaluate(() => SettingsUI.open('movies')); },
  'set-network': async p => { await p.evaluate(() => SettingsUI.open('network')); },
  'set-system': async p => { await p.evaluate(() => SettingsUI.open('system')); },
  'set-power': async p => { await p.evaluate(() => SettingsUI.open('power')); },
  import: async p => { await p.evaluate(() => ImportUI.show()); },
  mappings: async p => { await p.evaluate(() => openSettings('mappings')); },
  pads: async p => { await p.keyboard.press('PageUp'); },
};
const lum = c => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
function decodePng(buf) { // 8-bit RGB/RGBA non-interlaced
  let o = 8, w, h, ct, idat = [];
  while (o < buf.length) { const len = buf.readUInt32BE(o), type = buf.toString('ascii', o + 4, o + 8); const d = buf.subarray(o + 8, o + 8 + len); if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); ct = d[9]; } if (type === 'IDAT') idat.push(d); o += 12 + len; }
  const bpp = ct === 6 ? 4 : 3, raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * bpp, out = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) { const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)); for (let x = 0; x < stride; x++) { const a = x >= bpp ? out[y * stride + x - bpp] : 0, b = y ? out[(y - 1) * stride + x] : 0, c = x >= bpp && y ? out[(y - 1) * stride + x - bpp] : 0; let v = line[x]; if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1; else if (f === 4) { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; } out[y * stride + x] = v & 255; } }
  return { w, h, bpp, px: out };
}
(async () => {
  const b = await chromium.launch(); const only = process.argv[2] ? process.argv[2].split(',') : null; const results = [];
  for (const [w, h] of SIZES) for (const theme of ['light', 'dark']) {
    const p = await b.newPage({ viewport: { width: w, height: h } });
    await p.route('**/api/games', async r => { const res = await r.fetch(); const j = await res.json(); let n = 0; const cols = ['#3a6ea5', '#a53a6e', '#3aa57a']; for (const g of j.games) if (g.kind) { g.art = poster(g.title, cols[n % 3]); if (n < 2) { g.resume = { updatedAt: 9 - n }; g.progress = .4; } if (g.kind === 'show') g.resumeLabel = 'S1 · E2'; n++; } await r.fulfill({ response: res, json: j }); });
    await p.goto('http://localhost:3123/'); await p.waitForTimeout(1300);
    for (const [name, setup] of Object.entries(SCENES)) {
      if (only && !only.includes(name)) continue;
      await p.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
      await p.reload(); await p.waitForTimeout(900);
      await p.evaluate(t => { document.documentElement.setAttribute('data-theme', t); try { applyTheme = () => {}; } catch {} }, theme);
      await setup(p); await p.waitForTimeout(900);
      await p.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
      await p.mouse.move(w - 3, h - 3);
      const info = await p.evaluate(() => {
        const vis = el => { const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return false; for (let e = el; e; e = e.parentElement) { const cs = getComputedStyle(e); if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0) return false; } return true; };
        const boxes = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = walker.nextNode())) {
          const t = n.textContent.trim(); if (!t) continue; const el = n.parentElement; if (!el || /^(SCRIPT|STYLE|OPTION)$/.test(el.tagName) || !vis(el)) continue;
          const range = document.createRange(); range.selectNodeContents(n); const rs = [...range.getClientRects()].filter(r => r.width > 1 && r.height > 1);
          if (!rs.length) continue;
          const r = rs.reduce((a, c) => ({ left: Math.min(a.left, c.left), top: Math.min(a.top, c.top), right: Math.max(a.right, c.right), bottom: Math.max(a.bottom, c.bottom) }), { left: 1e9, top: 1e9, right: -1e9, bottom: -1e9 });
          const cs = getComputedStyle(el);
          const cx = Math.min(innerWidth - 1, Math.max(0, (r.left + r.right) / 2)), cy = Math.min(innerHeight - 1, Math.max(0, (r.top + r.bottom) / 2));
          const hit = document.elementFromPoint(cx, cy);
          if (hit && !(el.contains(hit) || hit.contains(el))) continue;      // covered by something on top: not visible
          // clipped by an ancestor with overflow hidden?
          let clipped = false; for (let e = el; e && e !== document.body; e = e.parentElement) { const c = getComputedStyle(e); if (/hidden|clip|auto|scroll/.test(c.overflowX + c.overflowY)) { const er = e.getBoundingClientRect(); if (r.right > er.right + 2 || r.left < er.left - 2 || r.bottom > er.bottom + 2 || r.top < er.top - 2) { clipped = e.tagName + '.' + e.className; break; } } }
          const win = r.right > innerWidth + 1 || r.bottom > innerHeight + 1 || r.left < -1 || r.top < -1;
          boxes.push({ t: t.slice(0, 40), l: r.left, tp: r.top, r: r.right, b: r.bottom, color: cs.color, size: parseFloat(cs.fontSize), weight: +cs.fontWeight, op: (() => { let o = 1; for (let e = el; e; e = e.parentElement) o *= +getComputedStyle(e).opacity; return o; })(), clipped, win, path: el.tagName + (el.className && typeof el.className === 'string' ? '.' + el.className.split(' ')[0] : '') });
          el.dataset.auditIdx = boxes.length - 1;
        }
        return boxes;
      });
      // overlaps: any two text boxes that intersect (ignore tiny slivers)
      const overlaps = [];
      for (let i = 0; i < info.length; i++) for (let j = i + 1; j < info.length; j++) {
        const a = info[i], c = info[j]; const ox = Math.min(a.r, c.r) - Math.max(a.l, c.l), oy = Math.min(a.b, c.b) - Math.max(a.tp, c.tp);
        if (ox > 3 && oy > 3) overlaps.push(`"${a.t}" × "${c.t}" (${a.path} / ${c.path})`);
      }
      const clips = info.filter(x => x.clipped || x.win).map(x => `"${x.t}" ${x.win ? 'off-screen' : 'cut by ' + x.clipped}`);
      // contrast: hide text, screenshot background
      await p.addStyleTag({ content: '*{color:transparent !important;text-shadow:none !important;-webkit-text-fill-color:transparent !important}' });
      const png = decodePng(await p.screenshot());
      const low = [];
      for (const x of info) {
        if (x.op < 0.05) continue;
        const m = /rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)/.exec(x.color); if (!m) continue;
        const fa = m[4] === undefined ? 1 : +m[4]; const samples = [];
        const x0 = Math.max(0, Math.floor(x.l)), x1 = Math.min(png.w - 1, Math.ceil(x.r)), y0 = Math.max(0, Math.floor(x.tp)), y1 = Math.min(png.h - 1, Math.ceil(x.b));
        const stepx = Math.max(1, Math.floor((x1 - x0) / 12)), stepy = Math.max(1, Math.floor((y1 - y0) / 4));
        for (let yy = y0; yy <= y1; yy += stepy) for (let xx = x0; xx <= x1; xx += stepx) { const o = (yy * png.w + xx) * png.bpp; samples.push([png.px[o], png.px[o + 1], png.px[o + 2]]); }
        if (!samples.length) continue;
        // worst case over samples
        let worst = 99;
        for (const bg of samples) { const a = fa * x.op; const fg = [0, 1, 2].map(k => +m[k + 1] * a + bg[k] * (1 - a)); worst = Math.min(worst, ratio(fg, bg)); }
        const large = x.size >= 24 || (x.size >= 18.66 && x.weight >= 700);
        const need = large ? 3 : 4.5;
        if (worst < need) low.push(`${worst.toFixed(2)} (<${need}) "${x.t}" ${x.size}px ${x.path}`);
      }
      results.push({ w, h, theme, scene: name, overlaps, clips, low });
      await p.evaluate(() => document.querySelectorAll('style').forEach(s => { if (s.textContent.startsWith('*{color:transparent')) s.remove(); }));
    }
    await p.close();
  }
  await b.close();
  require('fs').writeFileSync(process.argv[3] || '/tmp/claude-0/s/995086982093/scratchpad/audit.json', JSON.stringify(results, null, 1));
  for (const r of results) if (r.overlaps.length || r.clips.length) console.log(r.w + 'x' + r.h, r.theme, r.scene, 'overlaps', r.overlaps.length, 'clips', r.clips.length);
  console.log('done', results.length, 'scenes');
})();
