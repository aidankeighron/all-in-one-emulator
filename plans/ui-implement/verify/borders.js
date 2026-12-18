// Boxes with a visible border (or a pill/card background) that intersect another such box which is not their ancestor/descendant.
const { chromium } = require('playwright');
const SIZES = [[1024, 600], [1280, 720], [1366, 768], [1920, 1080], [2560, 1440]];
const SC = {
  games: async p => {}, media: async p => { await p.keyboard.press(']'); },
  shelf: async p => { await p.evaluate(() => { mediaPrefs = { ...(mediaPrefs || {}), layout: 'shelf' }; }); await p.keyboard.press(']'); },
  'set-home': async p => { await p.evaluate(() => openSettings('home')); },
  'set-sound': async p => { await p.evaluate(() => openSettings('home')); await p.waitForTimeout(300); await p.evaluate(() => SettingsUI.open('sound')); },
  'set-games': async p => { await p.evaluate(() => SettingsUI.open('games')); },
  'set-movies': async p => { await p.evaluate(() => SettingsUI.open('movies')); },
  'set-network': async p => { await p.evaluate(() => SettingsUI.open('network')); },
  'set-system': async p => { await p.evaluate(() => SettingsUI.open('system')); },
  'set-power': async p => { await p.evaluate(() => SettingsUI.open('power')); },
  import: async p => { await p.evaluate(() => ImportUI.show()); },
  mappings: async p => { await p.evaluate(() => openSettings('mappings')); },
  pads: async p => { await p.keyboard.press('PageUp'); },
};
(async () => {
  const b = await chromium.launch(); const only = process.argv[3] ? process.argv[3].split(',') : null; const out = {}; const shots = process.argv[2] === 'shots';
  for (const [w, h] of SIZES) {
    const p = await b.newPage({ viewport: { width: w, height: h } });
    await p.route('**/api/games', async r => { const res = await r.fetch(); const j = await res.json(); let n = 0; for (const g of j.games) if (g.kind) { g.resume = n < 2 ? { updatedAt: 9 - n } : undefined; g.progress = n < 2 ? .4 : undefined; n++; } await r.fulfill({ response: res, json: j }); });
    for (const [name, setup] of Object.entries(SC)) {
      if (only && !only.includes(name)) continue;
      await p.goto('http://localhost:3123/'); await p.waitForTimeout(900);
      await setup(p); await p.waitForTimeout(900); await p.mouse.move(w - 3, h - 3); await p.waitForTimeout(200);
      const hits = await p.evaluate(() => {
        const vis = el => { for (let e = el; e; e = e.parentElement) { const cs = getComputedStyle(e); if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity < 0.05) return false; } return true; };
        const boxes = [];
        for (const el of document.querySelectorAll('body *')) {
          const cs = getComputedStyle(el); const r = el.getBoundingClientRect();
          if (r.width < 8 || r.height < 8 || r.width > innerWidth * 0.98 && r.height > innerHeight * 0.9) continue;
          const bw = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderLeftWidth);
          const hasBorder = bw > 0 && cs.borderTopStyle !== 'none' && !/rgba\(\d+, \d+, \d+, 0\)/.test(cs.borderTopColor);
          const ring = /\d+px/.test(cs.boxShadow) && cs.boxShadow !== 'none' && /rgb/.test(cs.boxShadow) && / 0px 0px \d+px (\d+)px|0px 0px 0px \d+px/.test(cs.boxShadow);
          if (!hasBorder && !ring && !(cs.boxShadow !== 'none' && /rgba?\(\d+, \d+, \d+, (0\.[2-9]|1)/.test(cs.boxShadow))) continue;
          if (!vis(el)) continue;
          // only the part not clipped by a scrolling / hidden-overflow ancestor counts
          let cl = { l: r.left, t: r.top, r: r.right, b: r.bottom };
          for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) { const ac = getComputedStyle(a); if (/(hidden|auto|scroll|clip)/.test(ac.overflowX + ac.overflowY)) { const ar = a.getBoundingClientRect(); cl = { l: Math.max(cl.l, ar.left), t: Math.max(cl.t, ar.top), r: Math.min(cl.r, ar.right), b: Math.min(cl.b, ar.bottom) }; } }
          if (cl.r - cl.l < 8 || cl.b - cl.t < 8) continue;
          const hit = document.elementFromPoint(Math.min(innerWidth - 1, Math.max(0, r.left + r.width / 2)), Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2)));
          if (hit && !(el.contains(hit) || hit.contains(el))) continue;       // covered by an overlay
          boxes.push({ el, l: cl.l, t: cl.t, r: cl.r, b: cl.b, id: el.tagName + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '') });
        }
        const out = [];
        // shadows and glows: a visible (alpha >= .2) non-inset shadow reaching into another bordered box
        const reach = el => { const bs = getComputedStyle(el).boxShadow; if (!bs || bs === 'none') return null; let best = null;
          for (const part of bs.split(/,(?![^(]*\))/)) { if (/inset/.test(part)) continue; const col = /rgba?\(([^)]*)\)/.exec(part); const nums = part.replace(/rgba?\([^)]*\)/, '').trim().split(/\s+/).map(parseFloat).filter(n => !isNaN(n)); if (!col || nums.length < 2) continue; const [ox, oy, blur = 0, spread = 0] = nums; const al = col[1].split(',').length > 3 ? parseFloat(col[1].split(',')[3]) : 1; if (al < 0.2) continue; const e = Math.max(0, blur * 0.6 + spread); const r = { l: -e + ox + 0, t: -e + oy, r: e + ox, b: e + oy, e: Math.round(e), al }; if (!best || r.e > best.e) best = r; }
          return best; };
        for (const a of boxes) { const rc = reach(a.el); if (!rc) continue; const s = { l: a.l + rc.l, t: a.t + rc.t, r: a.r + rc.r, b: a.b + rc.b };
          for (const c of boxes) { if (c === a || a.el.contains(c.el) || c.el.contains(a.el)) continue;
            const ox = Math.min(s.r, c.r) - Math.max(s.l, c.l), oy = Math.min(s.b, c.b) - Math.max(s.t, c.t);
            if (ox > 3 && oy > 3) out.push(`GLOW ${a.id} (reach ${rc.e}px) into ${c.id} [${Math.round(c.l)},${Math.round(c.t)} ${Math.round(c.r - c.l)}x${Math.round(c.b - c.t)}] ${Math.round(ox)}x${Math.round(oy)}`); } }
        for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i], c = boxes[j];
          if (a.el.contains(c.el) || c.el.contains(a.el)) continue;
          const ox = Math.min(a.r, c.r) - Math.max(a.l, c.l), oy = Math.min(a.b, c.b) - Math.max(a.t, c.t);
          if (ox > 2 && oy > 2) out.push(`${a.id} [${Math.round(a.l)},${Math.round(a.t)} ${Math.round(a.r - a.l)}x${Math.round(a.b - a.t)}] × ${c.id} [${Math.round(c.l)},${Math.round(c.t)} ${Math.round(c.r - c.l)}x${Math.round(c.b - c.t)}] ${Math.round(ox)}x${Math.round(oy)}`);
        }
        return out;
      });
      if (hits.length) { out[`${w}x${h} ${name}`] = hits; if (shots) await p.screenshot({ path: `/tmp/claude-0/s/995086982093/scratchpad/v/b-${w}-${name}.png` }); }
    }
    await p.close();
  }
  await b.close();
  for (const [k, v] of Object.entries(out)) { console.log(k, v.length); v.slice(0, 4).forEach(x => console.log('   ', x)); }
  console.log('scenes with overlaps:', Object.keys(out).length);
})();
