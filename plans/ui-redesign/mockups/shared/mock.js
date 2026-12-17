/* Shared mockup helpers: sample library, generated tile art, icons, spatial focus, clickable hint bar, pad input.
   Mockups only. No real app code depends on this. All art is generated gradients (no copyrighted images). */
(function () {
  const hash = s => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; };
  const DAY = 864e5, now = Date.parse('2026-12-15T20:00:00Z');

  const G = [['Mario Kart Wii', 'wii'], ['Super Mario Galaxy', 'wii'], ['Super Mario Galaxy 2', 'wii'], ['Wii Sports', 'wii'], ['Wii Sports Resort', 'wii'],
    ['Zelda: Twilight Princess', 'wii'], ['Zelda: Skyward Sword', 'wii'], ['Metroid Prime 3', 'wii'], ['Smash Bros. Brawl', 'wii'], ['Donkey Kong Country Returns', 'wii'],
    ['Zelda: Wind Waker', 'gamecube'], ['Super Smash Bros. Melee', 'gamecube'], ['Pikmin 2', 'gamecube'], ['F-Zero GX', 'gamecube'], ['Metroid Prime', 'gamecube'],
    ['Zelda: Breath of the Wild', 'switch'], ['Super Mario Odyssey', 'switch'], ['Mario Kart 8 Deluxe', 'switch'], ['Splatoon 3', 'switch'], ['Animal Crossing', 'switch']];
  const M = ['Arrival', 'Blade Runner 2049', 'Coco', 'Dune', 'Dune: Part Two', 'Everything Everywhere', 'Fantastic Mr. Fox', 'Gravity', 'Her', 'Inception',
    'Interstellar', 'Jurassic Park', 'Knives Out', 'La La Land', 'Mad Max: Fury Road', 'Moana', 'Paddington 2', 'Ratatouille', 'Spirited Away', 'Up'];
  const S = ['Andor', 'Arcane', 'Avatar: The Last Airbender', 'Bluey', 'Breaking Bad', 'Brooklyn Nine-Nine', 'Chernobyl', 'Dark', 'Fleabag', 'Friends',
    'Mythic Quest', 'Planet Earth II', 'Severance', 'Shogun', 'Slow Horses', 'Taskmaster', 'The Bear', 'The Office', 'Ted Lasso', 'The Last of Us'];

  const pick = (s, n) => hash(s) % n;
  const games = G.map(([t, sys], i) => ({ id: 'g' + i, kind: 'game', title: t, system: sys,
    lastPlayed: pick(t, 5) < 3 ? now - (pick(t + 'd', 40) + 1) * DAY / 3 : 0, plays: pick(t + 'p', 30), hours: pick(t + 'h', 60),
    mark: ['fav', 'none', 'none', 'backlog', 'none'][pick(t + 'm', 5)] }));
  const movies = M.map((t, i) => { const p = pick(t + 'w', 7); return { id: 'm' + i, kind: 'movie', title: t, year: 1993 + pick(t + 'y', 32), runtime: 90 + pick(t + 'r', 80),
    progress: p === 1 ? .35 : p === 2 ? .7 : 0, done: p >= 5, lastPlayed: p && p < 6 ? now - (pick(t + 'd', 30) + 1) * DAY / 2 : 0,
    mark: ['fav', 'none', 'backlog', 'none', 'none', 'none'][pick(t + 'm', 6)] }; });
  const shows = S.map((t, i) => { const seasons = 1 + pick(t + 's', 6), p = pick(t + 'w', 6); return { id: 's' + i, kind: 'show', title: t, seasons,
    next: p ? `S${1 + pick(t + 'n', seasons)}E${1 + pick(t + 'e', 9)}` : 'S1E1', progress: p === 1 ? .4 : p === 2 ? .15 : 0,
    unwatched: p >= 4 ? 0 : 1 + pick(t + 'u', 12), done: p >= 4, lastPlayed: p ? now - (pick(t + 'd', 30) + 1) * DAY / 2 : 0,
    mark: ['fav', 'backlog', 'none', 'none', 'none'][pick(t + 'm', 5)] }; });
  const all = [...games, ...movies, ...shows];
  const SYS = { wii: 'Wii', gamecube: 'GC', switch: 'Switch' };

  function art(item, style) {
    const h = hash(item.title) % 360, h2 = (h + 40 + hash(item.title + 'x') % 80) % 360;
    const shape = hash(item.title + 'z') % 3;
    const deco = shape === 0 ? `radial-gradient(circle at 75% 30%, hsla(${h2},90%,75%,.85) 0 18%, transparent 19%),`
      : shape === 1 ? `linear-gradient(135deg, transparent 60%, hsla(${h2},80%,70%,.6) 60% 70%, transparent 70%),`
      : `radial-gradient(ellipse at 20% 110%, hsla(${h2},85%,65%,.8) 0 35%, transparent 36%),`;
    return `${deco} linear-gradient(160deg, hsl(${h},62%,${style === 'dark' ? 32 : 48}%), hsl(${h2},68%,${style === 'dark' ? 18 : 30}%))`;
  }
  const ago = t => { if (!t) return ''; const d = Math.round((now - t) / DAY); return d < 1 ? 'Today' : d === 1 ? 'Yesterday' : d < 7 ? `${d} days ago` : `${Math.round(d / 7)} wk ago`; };

  const I = {
    star: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.5l2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17.3l-5.9 3.3 1.3-6.6L2.5 9.4l6.6-.8z"/></svg>',
    square: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3.2"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/></svg>',
    folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><path d="M3 6.5a1.5 1.5 0 0 1 1.5-1.5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l5 5"/></svg>',
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l10.5-6.5z"/></svg>',
    pad: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 11h4M8 9v4M15 12h.01M18 10h.01"/><path d="M17.3 5H6.7a4 4 0 0 0-3.9 3.6l-.8 7A3 3 0 0 0 5 19c1 0 1.6-.5 2.1-1.1L8.7 16h6.6l1.6 1.9c.5.6 1.1 1.1 2.1 1.1a3 3 0 0 0 3-3.4l-.8-7A4 4 0 0 0 17.3 5z"/></svg>',
    film: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/></svg>',
    tv: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><rect x="2.5" y="6" width="19" height="13" rx="2"/><path d="M8 2.5l4 3.5 4-3.5"/></svg>',
    sound: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M16 9a4.5 4.5 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/></svg>',
    wifi: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M2.5 9a14 14 0 0 1 19 0M5.5 12.5a9.5 9.5 0 0 1 13 0M8.8 16a5 5 0 0 1 6.4 0"/><circle cx="12" cy="19.2" r="1" fill="currentColor"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.01"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13"/></svg>',
    left: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>',
    right: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7"/></svg>',
    mail: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><rect x="3" y="5.5" width="18" height="13" rx="2"/><path d="M3.5 7l8.5 6.5L20.5 7"/></svg>',
    download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11M7 10.5l5 5 5-5M5 20h14"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>',
    devices: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><rect x="2.5" y="5" width="13" height="10" rx="1.5"/><path d="M6 19h6"/><rect x="17" y="8" width="4.5" height="11" rx="1"/></svg>',
    power: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 3v8"/><path d="M6.4 6.6a8 8 0 1 0 11.2 0"/></svg>'
  };
  const markHtml = m => m === 'fav' ? `<span class="c-mark c-mark--fav" title="Favorite">${I.star}</span>` : m === 'backlog' ? `<span class="c-mark c-mark--backlog" title="Backlog">${I.square}</span>` : m === 'done' ? `<span class="c-mark c-mark--done" title="Done">${I.check}</span>` : '';
  const marksOf = it => markHtml(it.mark) + (it.done ? markHtml('done') : '');
  const sub = it => it.kind === 'game' ? (it.lastPlayed ? `Played ${ago(it.lastPlayed)}` : 'Not played yet') : it.kind === 'movie' ? (it.done ? `Done · ${it.year}` : it.progress ? `${Math.round(it.progress * 100)}% · ${it.year}` : `${it.year} · ${Math.floor(it.runtime / 60)}h ${it.runtime % 60}m`) : (it.done ? 'Done · all watched' : it.unwatched ? `Next ${it.next} · ${it.unwatched} new` : `${it.seasons} seasons`);

  function tile(it, { cls = '', style = '', showSub = true, artStyle } = {}) {
    const prog = it.progress ? `<div class="c-tile__progress"><i style="width:${it.progress * 100}%"></i></div>` : '';
    const sys = it.kind === 'game' ? `<span class="c-tile__system c-system">${SYS[it.system]}</span>` : '';
    return `<div class="c-tile c-focusable ${cls}" data-id="${it.id}" style="${style}"><div class="c-tile__art" style="background:${art(it, artStyle)}">${sys}<span>${it.title}</span>${prog}</div>
      <div class="c-tile__badges">${marksOf(it)}</div><div class="c-tile__title">${it.title}</div>${showSub ? `<div class="c-tile__sub">${sub(it)}</div>` : ''}</div>`;
  }

  // ---- Hint bar: each hint is a real button; click = the same handler as the pad button ----
  const handlers = {};
  function hints(el, list) {
    for (const k in handlers) delete handlers[k];
    el.innerHTML = list.map((h, i) => h.hide ? '' : `<button class="c-hint" data-i="${i}" title="${h.label} (${h.btn.toUpperCase()})"><span class="c-glyph ${/^(lb|rb|lt|rt)$/.test(h.btn) ? 'c-glyph--shoulder' : ''}" data-btn="${h.btn}">${h.glyph || h.btn.toUpperCase()}</span>${h.label}</button>`).join('');
    list.forEach((h, i) => { handlers[h.btn] = h.act; const b = el.querySelector(`[data-i="${i}"]`); if (b) b.onclick = () => h.act && h.act(); });
  }
  function press(btn) { if (handlers[btn]) { handlers[btn](); return true; } return false; }

  // ---- Spatial focus over .c-focusable within a root ----
  let root = document, cur = null, onFocus = null;
  function focusables() { return [...root.querySelectorAll('.c-focusable')].filter(e => e.offsetParent !== null && !e.closest('[hidden]')); }
  function setFocus(el) { if (!el || el === cur) return; if (cur) cur.classList.remove('is-focused'); cur = el; el.classList.add('is-focused'); el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); if (onFocus) onFocus(el); }
  function move(dir) {
    const list = focusables(); if (!cur || !list.includes(cur)) return setFocus(list[0]);
    const a = cur.getBoundingClientRect(), ax = a.left + a.width / 2, ay = a.top + a.height / 2;
    let best = null, bd = Infinity;
    for (const e of list) { if (e === cur) continue; const b = e.getBoundingClientRect(), bx = b.left + b.width / 2, by = b.top + b.height / 2;
      const dx = bx - ax, dy = by - ay;
      const ok = dir === 'right' ? dx > 4 : dir === 'left' ? dx < -4 : dir === 'down' ? dy > 4 : dy < -4; if (!ok) continue;
      const main = dir === 'left' || dir === 'right' ? Math.abs(dx) : Math.abs(dy), cross = dir === 'left' || dir === 'right' ? Math.abs(dy) : Math.abs(dx);
      const d = main + cross * 2.5; if (d < bd) { bd = d; best = e; } }
    if (best) setFocus(best);
  }
  function scope(el, cb) { root = el || document; onFocus = cb || null; const f = focusables(); if (f.length && (!cur || !f.includes(cur))) setFocus(f.find(e => e.dataset.first !== undefined) || f.find(e => e.dataset.id) || f[0]); }

  document.addEventListener('mouseover', e => { const f = e.target.closest('.c-focusable'); if (f && (root === document || root.contains(f))) setFocus(f); });
  document.addEventListener('click', e => { const f = e.target.closest('.c-focusable'); if (f && f === cur && !e.target.closest('.c-hint')) press('a'); });
  const KEYMAP = { Enter: 'a', ' ': 'a', Escape: 'b', Backspace: 'b', x: 'x', y: 'y', q: 'lb', e: 'rb', '[': 'lb', ']': 'rb', 1: 'lt', 2: 'rt', Tab: 'select', s: 'start' };
  document.addEventListener('keydown', e => {
    const d = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }[e.key];
    if (window.Mock.keyHook && window.Mock.keyHook(e)) return e.preventDefault();
    if (d) { e.preventDefault(); if (!press(d)) move(d); return; }
    const b = KEYMAP[e.key]; if (b) { e.preventDefault(); press(b); }
  });
  // Light gamepad support (standard mapping)
  const PADMAP = { 0: 'a', 1: 'b', 2: 'x', 3: 'y', 4: 'lb', 5: 'rb', 6: 'lt', 7: 'rt', 8: 'select', 9: 'start', 12: 'up', 13: 'down', 14: 'left', 15: 'right' };
  const was = {};
  (function poll() { for (const gp of navigator.getGamepads ? navigator.getGamepads() : []) { if (!gp) continue;
    for (const i in PADMAP) { const p = gp.buttons[i] && gp.buttons[i].pressed; if (p && !was[i]) { const b = PADMAP[i]; if (/^(up|down|left|right)$/.test(b)) { if (!press(b)) move(b); } else press(b); } was[i] = p; } }
    requestAnimationFrame(poll); })();

  function toast(msg) { let t = document.querySelector('.c-toast'); if (!t) { t = document.createElement('div'); t.className = 'c-toast'; document.body.appendChild(t); } t.textContent = msg; t.hidden = false; clearTimeout(t._h); t._h = setTimeout(() => t.hidden = true, 1800); }

  function rationale(html) {
    const el = document.createElement('aside'); el.className = 'mock-rationale'; el.hidden = !/rationale/.test(location.search);
    el.innerHTML = `<button class="mock-rationale__close" onclick="this.parentElement.hidden=true">Close</button>${html}`;
    const btn = document.createElement('button'); btn.className = 'mock-rationale-btn'; btn.textContent = 'Design rationale'; btn.onclick = () => el.hidden = !el.hidden;
    document.body.append(el, btn);
  }
  const st = document.createElement('style');
  st.textContent = `.mock-rationale{position:fixed;top:1rem;right:1rem;bottom:1rem;width:min(46rem,48vw);overflow:auto;z-index:100;background:#fffffff2;color:#1d242b;border-radius:1rem;box-shadow:0 1rem 3rem rgba(0,0,0,.35);padding:2rem 2.25rem;font:500 1.25rem/1.45 var(--font-ui);user-select:text}
  .mock-rationale h2{font-size:2rem;margin:0 0 .5rem}.mock-rationale h3{font-size:1.4rem;margin:1.25rem 0 .25rem}.mock-rationale table{border-collapse:collapse;width:100%;font-size:1.15rem}.mock-rationale td,.mock-rationale th{border-bottom:1px solid #dde3e8;padding:.3rem .4rem;text-align:left;vertical-align:top}
  .mock-rationale__close{float:right;font:700 1.1rem var(--font-ui);border:0;border-radius:99rem;padding:.4rem 1rem;background:#e7edf2;cursor:pointer}
  .mock-rationale-btn{position:fixed;top:.5rem;left:50%;transform:translateX(-50%);z-index:99;font:700 1rem var(--font-ui);border:0;border-radius:99rem;padding:.35rem 1rem;background:rgba(0,0,0,.55);color:#fff;cursor:pointer;opacity:.75}`;
  document.head.appendChild(st);

  const letters = list => [...new Set(list.map(i => i.title.replace(/^(The|A) /, '')[0].toUpperCase()))];
  window.Mock = { games, movies, shows, all, SYS, I, art, ago, tile, sub, marksOf, markHtml, hints, press, setFocus, move, scope, focusables, toast, rationale, letters, now, DAY,
    get focused() { return cur; }, keyHook: null,
    recents: (list, n) => list.filter(i => i.lastPlayed).sort((a, b) => b.lastPlayed - a.lastPlayed).slice(0, n),
    view: () => (location.hash || '#home').slice(1) };
})();
