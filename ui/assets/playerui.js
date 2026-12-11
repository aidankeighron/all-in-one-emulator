// Movie player, episode sheet and next-episode countdown. Controller first; keyboard and mouse work too.
// A play/pause, Left/Right 10 s, LT/RT 60 s, Up/Down show/hide the bar, Y subtitles, X audio, Start = Start over, B exit.
(function () {
    const PL = window.PlayerLogic;
    const css = `
    #player-overlay{position:fixed;inset:0;z-index:70;background:#000;display:none;color:#fff;font-family:inherit}
    #player-overlay.open{display:block}
    #player-overlay video{position:absolute;inset:0;width:100%;height:100%;background:#000;object-fit:contain}
    #player-overlay video::cue{font-size:1.4em}
    .pl-bar{position:absolute;left:0;right:0;bottom:0;padding:48px 40px 28px;background:linear-gradient(transparent,rgba(0,0,0,.85));transition:opacity .2s}
    .pl-bar.hidden{opacity:0;pointer-events:none}
    .pl-title{font-size:26px;font-weight:800;margin-bottom:6px}
    .pl-info{font-size:13px;opacity:.75;margin-bottom:10px;min-height:16px}
    .pl-track{height:8px;border-radius:4px;background:rgba(255,255,255,.25);overflow:hidden}
    .pl-fill{height:100%;background:#fff;width:0}
    .pl-times{display:flex;justify-content:space-between;font-size:15px;font-weight:700;margin-top:8px}
    .pl-hints{font-size:12px;opacity:.65;margin-top:10px}
    .pl-center{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:30px;font-weight:800;text-shadow:0 2px 8px #000;pointer-events:none;text-align:center;padding:40px}
    .pl-menu,.pl-card{position:absolute;right:40px;bottom:170px;min-width:300px;max-width:60vw;background:rgba(20,26,34,.96);border-radius:14px;padding:12px;box-shadow:0 8px 30px #000}
    .pl-card{right:auto;left:50%;bottom:50%;transform:translate(-50%,50%);text-align:center;padding:24px 34px}
    .pl-menu h3{margin:4px 8px 8px;font-size:14px;letter-spacing:.1em;text-transform:uppercase;opacity:.7}
    .pl-item{padding:9px 14px;border-radius:9px;border:2px solid transparent;font-weight:700;cursor:pointer}
    .pl-item.sel{border-color:#fff;background:rgba(255,255,255,.12)}
    #ep-sheet{position:fixed;inset:0;z-index:71;display:none;background:rgba(0,0,0,.82);align-items:center;justify-content:center}
    #ep-sheet.open{display:flex}
    #ep-sheet .ep-panel{width:min(900px,94vw);max-height:88vh;display:flex;flex-direction:column;background:rgba(20,26,34,.98);color:#fff;border-radius:16px;padding:18px}
    .ep-list{overflow:auto;flex:1}
    .ep-head{font-size:12px;font-weight:800;letter-spacing:.12em;text-transform:uppercase;opacity:.7;padding:10px 8px 4px;border-radius:8px;border:2px solid transparent}
    .ep-row{display:flex;gap:12px;align-items:center;padding:9px 12px;border-radius:10px;border:2px solid transparent;cursor:pointer}
    .ep-row.sel,.ep-head.sel{border-color:#fff;background:rgba(255,255,255,.12)}
    .ep-row .t{flex:1;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .ep-row .p{width:80px;height:5px;background:rgba(255,255,255,.25);border-radius:3px;overflow:hidden}
    .ep-row .p i{display:block;height:100%;background:#fff}
    .ep-foot{font-size:12px;opacity:.7;margin-top:10px}`;
    const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

    const el = document.createElement('div');
    el.id = 'player-overlay';
    el.innerHTML = `<video id="pl-video" playsinline></video><div class="pl-center" id="pl-center"></div>
        <div class="pl-bar" id="pl-bar"><div class="pl-title" id="pl-title"></div><div class="pl-info" id="pl-info"></div>
        <div class="pl-track"><div class="pl-fill" id="pl-fill"></div></div>
        <div class="pl-times"><span id="pl-pos">0:00</span><span id="pl-dur">0:00</span></div>
        <div class="pl-hints">A play/pause · ◀ ▶ 10 s · LT RT 60 s · Y subtitles · X audio · Start: start over · B exit</div></div>
        <div class="pl-menu" id="pl-menu" style="display:none"></div><div class="pl-card" id="pl-card" style="display:none"></div>`;
    document.body.appendChild(el);
    const sheetEl = document.createElement('div');
    sheetEl.id = 'ep-sheet';
    sheetEl.innerHTML = `<div class="ep-panel"><div class="wiihead"><h2 id="ep-title" style="margin:0 0 8px">Episodes</h2></div><div class="ep-list" id="ep-list"></div>
        <div class="ep-foot">A play · X mark season watched · LB/RB season · B close</div></div>`;
    document.body.appendChild(sheetEl);
    // The choice shown when a movie or show is opened from the grid: the same bottom sheet and big square cards as a
    // game's save picker (index.html's .sheet / .slot-card styles), so movies, shows and games look and move alike.
    const startEl = document.createElement('div');
    startEl.className = 'sheet media-start-sheet';
    startEl.id = 'media-start-sheet';
    startEl.setAttribute('aria-hidden', 'true');
    startEl.innerHTML = '<div class="sheet-handle"></div><div id="media-start-body"></div>';
    document.body.appendChild(startEl);

    const video = el.querySelector('video');
    const $ = id => document.getElementById(id);
    const S = {
        open: false, id: null, title: '', plan: null, offset: 0, dur: 0, audio: null, sub: null, showId: null, nextEp: null,
        menu: null, barUntil: 0, barTimer: null, saveTimer: null, restartTimer: null, targetPos: null, trig: { lt: false, rt: false },
        prev: { x: false, y: false, start: false, up: false, down: false }, countdown: null, ended: false, errored: 0, sheet: null, resumeShowAfter: false, token: 0
    };
    const j = async (url, method = 'GET', body) => {
        const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw Object.assign(new Error(data.message || data.error || `HTTP ${r.status}`), { status: r.status, data });
        return data;
    };
    const toast = m => { if (typeof showToast === 'function') showToast(m); };
    const pos = () => PL.absoluteTime(S.plan, S.offset, video.currentTime || 0);
    const duration = () => (S.plan && S.plan.durationSec) || (isFinite(video.duration) ? S.offset + video.duration : 0) || S.dur;

    // ----- bar -----
    function showBar(ms = 4000) {
        $('pl-bar').classList.remove('hidden');
        S.barUntil = Date.now() + ms;
        clearTimeout(S.barTimer);
        S.barTimer = setTimeout(() => { if (!video.paused && !S.menu && !S.countdown) $('pl-bar').classList.add('hidden'); }, ms);
    }
    function paint() {
        if (!S.open) return;
        const p = S.targetPos != null ? S.targetPos : pos(), d = duration();
        $('pl-pos').textContent = PL.formatTime(p);
        $('pl-dur').textContent = PL.formatTime(d);
        $('pl-fill').style.width = `${PL.fraction(p, d) * 100}%`;
    }
    setInterval(paint, 250);
    video.addEventListener('timeupdate', paint);
    function center(text) { $('pl-center').textContent = text || ''; }

    // ----- progress saving -----
    function save(playing) {
        if (!S.id) return Promise.resolve();
        const body = JSON.stringify({ positionSec: pos(), durationSec: duration(), playing: !!playing });
        return fetch(`/api/media/${S.id}/progress`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
    }
    video.addEventListener('play', () => { clearInterval(S.saveTimer); S.saveTimer = setInterval(() => save(true), 5000); save(true); });
    video.addEventListener('pause', () => { clearInterval(S.saveTimer); if (S.open && !video.ended) save(false); });
    window.addEventListener('pagehide', () => { if (S.open) save(false); });

    // ----- loading a plan -----
    function planQuery() {
        const q = [];
        if (S.audio != null) q.push(`audio=${S.audio}`);
        if (S.sub != null) q.push(`sub=${S.sub}`);
        return q.join('&');
    }
    async function load(startAt, { keepPlaying = true } = {}) {
        const token = ++S.token;
        const q = planQuery();
        const plan = await j(`/api/media/${S.id}/play${q ? `?${q}` : ''}`);
        if (token !== S.token) return;
        S.plan = plan;
        if (plan.mode === 'unavailable') { toast(plan.reason); throw new Error(plan.reason); }
        S.dur = plan.durationSec || S.dur;
        $('pl-info').textContent = [plan.reason, ...(plan.warnings || [])].filter(Boolean).join(' · ');
        await startStream(startAt, keepPlaying, token);
    }
    async function startStream(at, keepPlaying, token) {
        const plan = S.plan;
        const tracks = () => { for (const t of [...video.querySelectorAll('track')]) t.remove(); };
        tracks();
        let startSec = 0;
        if (plan.mode === 'direct') {
            S.offset = 0;
            video.src = plan.url;
            await new Promise(res => { video.addEventListener('loadedmetadata', res, { once: true }); video.addEventListener('error', res, { once: true }); });
            if (token !== S.token) return;
            if (at > 0) video.currentTime = at;
        } else {
            const q = planQuery();
            const sq = `?start=${encodeURIComponent(at)}${q ? `&${q}` : ''}`;
            startSec = (await j(`${plan.startUrl}${sq}`)).startSec;
            if (token !== S.token) return;
            S.offset = startSec;
            video.src = `${plan.url}${startSec}${plan.streamTail || ''}`;
        }
        if (S.sub != null) {
            const t = (plan.subtitleTracks || []).find(x => x.n === S.sub);
            if (t && t.url) {
                const tr = document.createElement('track');
                tr.kind = 'subtitles'; tr.label = t.label; tr.default = true;
                tr.src = `${t.url}?shift=${plan.mode === 'direct' ? 0 : -S.offset}`;
                video.appendChild(tr);
                tr.addEventListener('load', () => { tr.track.mode = 'showing'; });
                tr.track.mode = 'showing';
            }
        }
        S.ended = false;
        if (keepPlaying) { try { await video.play(); } catch { /* autoplay blocked: the bar stays and A plays */ } }
        center('');
    }

    // Seeking: direct = set currentTime; restart modes = move the bar now, restart the stream once after 400 ms
    function seekTo(t) {
        const d = duration();
        t = PL.clampSeek(t, d);
        S.targetPos = t;
        showBar();
        if (S.plan && S.plan.mode === 'direct') { video.currentTime = t; S.targetPos = null; return; }
        clearTimeout(S.restartTimer);
        S.restartTimer = setTimeout(async () => {
            const target = S.targetPos; S.targetPos = null;
            if (target == null) return;
            const was = !video.paused;
            try { await startStream(target, was || true, S.token); } catch (e) { toast(e.message); }
        }, 400);
    }
    const seekBy = delta => seekTo(PL.seekTarget(S.targetPos != null ? S.targetPos : pos(), delta, duration()));

    // ----- errors: step down one mode and carry on from the same place -----
    video.addEventListener('error', async () => {
        if (!S.open || !S.plan) return;
        const at = pos();
        if (S.plan.mode === 'transcode' || S.errored > 2) { center(`Cannot play this file: ${(video.error && video.error.message) || 'decode error'}`); showBar(60000); return; }
        S.errored++;
        try {
            S.plan = await j(`/api/media/${S.id}/playback-error`, 'POST', { mode: S.plan.mode });
            if (S.plan.mode === 'unavailable') { center(S.plan.reason); return; }
            $('pl-info').textContent = [S.plan.reason, ...(S.plan.warnings || [])].join(' · ');
            await startStream(at, true, ++S.token);
        } catch (e) { center(e.message); }
    });

    video.addEventListener('ended', () => {
        if (!S.open) return;
        S.ended = true;
        save(false);
        if (S.nextEp && prefs().autoplayNext) startCountdown();
    });
    const prefs = () => (window.mediaPrefs || { autoplayNext: true });

    // ----- next-episode countdown -----
    function startCountdown() {
        const card = $('pl-card');
        S.countdown = { left: 10 };
        const draw = () => { card.style.display = 'block'; card.innerHTML = `<div style="font-size:14px;opacity:.7">Up next</div><div style="font-size:24px;font-weight:800;margin:6px 0">${esc(S.nextEp.name || S.nextEp.title)}</div><div>Playing in ${S.countdown.left} s · A play now · B cancel</div>`; };
        draw();
        S.countdown.timer = setInterval(() => { if (!S.countdown) return; S.countdown.left--; if (S.countdown.left <= 0) playNextNow(); else draw(); }, 1000);
    }
    function stopCountdown() { if (S.countdown) { clearInterval(S.countdown.timer); S.countdown = null; } $('pl-card').style.display = 'none'; }
    async function playNextNow() { const n = S.nextEp; stopCountdown(); if (n) await play({ kind: 'movie', itemId: n.itemId, title: n.title, fromAutoplay: true }); }
    const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

    // ----- open / close -----
    async function resolveTile(tile) {
        // A show tile plays its next episode; a Continue-watching tile plays what it resumes
        if (tile.resume && tile.resume.itemId) return tile.resume.itemId;
        if (tile.kind === 'show') {
            const v = await j(`/api/media/show/${tile.itemId || tile.id}`);
            return v.next;
        }
        return tile.itemId || tile.id;
    }
    async function play(tile, { startOver = false } = {}) {
        let id;
        try { id = await resolveTile(tile); } catch (e) { return toast(e.message); }
        if (!id) return toast('Nothing to play yet');
        stopCountdown();
        clearTimeout(S.restartTimer);
        Object.assign(S, { id, title: tile.title || '', plan: null, offset: 0, audio: null, sub: null, menu: null, errored: 0, targetPos: null, ended: false, nextEp: null });
        const wasOpen = S.open;
        S.open = true;
        el.classList.add('open');
        if (!wasOpen && window.Sfx) Sfx.duck(true);
        $('pl-title').textContent = S.title; $('pl-info').textContent = ''; center('Loading…');
        $('pl-menu').style.display = 'none';
        showBar(5000);
        try {
            const w = await j(`/api/media/${id}/watch`);
            const at = startOver ? 0 : w.resumeSec;
            await Promise.all([load(at), findNext(id, tile)]);
            if (startOver) j(`/api/media/${id}/start-over`, 'POST').catch(() => {});
        } catch (e) { center(e.message || 'Could not play this'); showBar(60000); }
    }
    // The episode after this one (autoplay) when it belongs to a show
    async function findNext(id, tile) {
        S.nextEp = null; S.showId = null;
        try {
            const shows = await j('/api/media/items');
            for (const s of shows.shows) {
                const v = await j(`/api/media/show/${s.id}`);
                const flat = v.seasons.flatMap(se => se.episodes);
                const i = flat.findIndex(e => e.itemId === id);
                if (i >= 0) { S.showId = s.id; S.nextEp = flat[i + 1] || null; if (flat[i] && flat[i].name) $('pl-title').textContent = `${s.title} · ${flat[i].title.replace(/^.* (S\d+E\d+)$/, '$1')} · ${flat[i].name}`; return; }
            }
        } catch { /* autoplay is optional */ }
    }
    async function close() {
        if (!S.open) return;
        stopCountdown();
        clearInterval(S.saveTimer); clearTimeout(S.restartTimer);
        await save(false);
        S.token++;
        video.pause(); video.removeAttribute('src'); video.load();
        for (const t of [...video.querySelectorAll('track')]) t.remove();
        S.open = false; S.menu = null; S.id = null;
        el.classList.remove('open');
        $('pl-menu').style.display = 'none';
        if (window.Sfx) Sfx.duck(false);
        if (typeof lastInputTime !== 'undefined') lastInputTime = Date.now() + 400;
        if (typeof loadGames === 'function') loadGames();
    }

    // ----- menus (subtitles, audio) -----
    function openMenu(kind) {
        if (!S.plan) return;
        let items;
        if (kind === 'subs') {
            items = [{ label: 'Off', n: null }, ...(S.plan.subtitleTracks || []).map(t => ({ label: t.label, n: t.n, burn: t.burnIn }))];
            if (S.showId) items.push({ label: 'Episodes…', episodes: true });
        } else items = (S.plan.audioTracks || []).map(t => ({ label: t.label, index: t.index }));
        if (!items.length) return toast(kind === 'subs' ? 'No subtitles in this file' : 'Only one audio track');
        const cur = kind === 'subs' ? items.findIndex(x => x.n === S.sub) : items.findIndex(x => x.index === S.plan.audioIndex);
        S.menu = { kind, items, i: Math.max(0, cur) };
        renderMenu(); showBar(60000);
    }
    function renderMenu() {
        const m = $('pl-menu');
        if (!S.menu) { m.style.display = 'none'; return; }
        m.style.display = 'block';
        m.innerHTML = `<h3>${S.menu.kind === 'subs' ? 'Subtitles' : 'Audio'}</h3>` + S.menu.items.map((x, n) => `<div class="pl-item ${n === S.menu.i ? 'sel' : ''}" data-i="${n}">${esc(x.label)}</div>`).join('');
        m.querySelectorAll('.pl-item').forEach(e => e.addEventListener('click', () => { S.menu.i = Number(e.dataset.i); chooseMenu(); }));
    }
    async function chooseMenu() {
        const m = S.menu; const it = m.items[m.i];
        S.menu = null; renderMenu(); showBar();
        if (it.episodes) { video.pause(); return openEpisodes(S.showId, { back: true }); }
        const at = pos(); const was = !video.paused;
        if (m.kind === 'subs') {
            S.sub = it.n;
            // text tracks: same stream, swap the track; burn-in needs a new stream
            if (it.burn || (S.plan && S.plan.mode === 'transcode')) { try { await load(at, { keepPlaying: was }); } catch (e) { toast(e.message); } }
            else { try { await load(at, { keepPlaying: was }); } catch (e) { toast(e.message); } }
        } else {
            S.audio = it.index;
            try { await load(at, { keepPlaying: was }); } catch (e) { toast(e.message); }
        }
    }

    // ----- Start over -----
    function startOver() {
        if (typeof askChoice !== 'function') return doStartOver();
        askChoice('Start over?', S.title, [{ label: 'Start over', run: doStartOver }]);
    }
    async function doStartOver() {
        await j(`/api/media/${S.id}/start-over`, 'POST').catch(() => {});
        S.sub = S.sub; seekTo(0); video.play().catch(() => {});
    }

    // ----- episode sheet -----
    async function openEpisodes(showId, { back = false } = {}) {
        let v;
        try { v = await j(`/api/media/show/${showId}`); } catch (e) { return toast(e.message); }
        const rows = [];
        for (const se of v.seasons) {
            if (v.seasons.length > 1) rows.push({ head: true, label: se.label, season: se.season, ids: se.episodes.map(e => e.itemId) });
            for (const e of se.episodes) rows.push({ ep: e, label: `S${String(e.season).padStart(2, '0')}E${e.episode == null ? '??' : String(e.episode).padStart(2, '0')}${e.episodeEnd ? `-E${String(e.episodeEnd).padStart(2, '0')}` : ''} · ${e.name || `Episode ${e.episode == null ? '?' : e.episode}`}` });
        }
        const next = rows.findIndex(r => r.ep && r.ep.itemId === v.next);
        S.sheet = { v, rows, i: next >= 0 ? next : (rows.length > 1 && rows[0].head ? 1 : 0), back };
        $('ep-title').textContent = v.show.title;
        sheetEl.querySelector('.ep-foot').textContent = 'A play · X mark season watched · LB/RB season · B close';
        sheetEl.classList.add('open');
        renderSheet();
    }
    function renderSheet() {
        if (S.sheet && S.sheet.mode === 'start') return renderStart();
        const L = $('ep-list');
        L.innerHTML = S.sheet.rows.map((r, n) => r.plain
            ? `<div class="ep-row ${n === S.sheet.i ? 'sel' : ''}" data-i="${n}"><span class="t">${esc(r.label)}</span>${r.detail ? `<span style="opacity:.7;font-weight:600">${esc(r.detail)}</span>` : ''}</div>`
            : r.head
            ? `<div class="ep-head ${n === S.sheet.i ? 'sel' : ''}" data-i="${n}">${esc(r.label)}</div>`
            : `<div class="ep-row ${n === S.sheet.i ? 'sel' : ''}" data-i="${n}"><span class="t">${esc(r.label)}</span>${r.ep.watched ? '<span>✓</span>' : `<span class="p"><i style="width:${Math.round(r.ep.progress * 100)}%"></i></span>`}</div>`).join('');
        L.querySelectorAll('[data-i]').forEach(e => e.addEventListener('click', () => { S.sheet.i = Number(e.dataset.i); sheetAct('a'); }));
        const sel = L.querySelector('.sel'); if (sel) sel.scrollIntoView({ block: 'nearest' });
    }
    // ----- the choice shown when a movie or show is opened from the grid -----
    const clock = sec => { sec = Math.max(0, Math.round(sec)); const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), r = sec % 60; return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`; };
    async function openStart(tile) {
        const id = tile.itemId || tile.id;
        const rows = [];
        let title = tile.title || '';
        try {
            if (tile.kind === 'show') {
                const v = await j(`/api/media/show/${id}`);
                title = v.show.title;
                const flat = v.seasons.flatMap(se => se.episodes);
                const cur = flat.find(e => e.itemId === v.next);
                if (!cur) return toast('Nothing to play yet');
                const lbl = `S${String(cur.season).padStart(2, '0')}E${cur.episode == null ? '??' : String(cur.episode).padStart(2, '0')}${cur.name ? ` · ${cur.name}` : ''}`;
                const started = cur.progress > 0 || flat.some(e => e.watched);
                rows.push({ plain: true, icon: 'play', label: started ? 'Continue' : 'Play', detail: lbl, run: () => play({ ...tile, resume: null }) });
                rows.push({ plain: true, icon: 'restart', label: 'Restart the episode', detail: lbl, run: () => play({ ...tile, resume: null }, { startOver: true }) });
                rows.push({ plain: true, icon: 'series', label: 'Restart the series', detail: 'From the first episode', run: () => restartSeries(v, flat, tile) });
                rows.push({ plain: true, icon: 'list', label: 'Pick an episode', detail: v.seasons.length > 1 ? `${v.seasons.length} seasons` : `${flat.length} episode${flat.length === 1 ? '' : 's'}`, run: () => openEpisodes(v.show.id) });
                if (!started) rows[0].detail = `Starts at ${lbl}`;
                else if (cur.progress > 0) rows[0].detail = `${lbl}, ${Math.round(cur.progress * 100)}% in`;
            } else {
                const w = await j(`/api/media/${id}/watch`);
                const started = w.resumeSec > 0;
                rows.push({ plain: true, icon: 'play', label: started ? 'Continue' : 'Play', detail: started ? `From ${clock(w.resumeSec)}` : 'Not started yet', run: () => play({ ...tile, resume: null }) });
                rows.push({ plain: true, icon: 'restart', label: 'Start from the beginning', detail: 'From 0:00', run: () => play({ ...tile, resume: null }, { startOver: true }) });
            }
        } catch (e) { return toast(e.message || 'Could not open this'); }
        const fresh = !(S.sheet && S.sheet.mode === 'start');
        S.sheet = { mode: 'start', rows, i: 0, title, kind: tile.kind, console: tile.console || (tile.kind === 'show' ? 'series' : 'movies') };
        if (fresh && window.Sfx) Sfx.play('select');
        document.body.classList.add('sheet-open');
        startEl.classList.add('open');
        startEl.setAttribute('aria-hidden', 'false');
        renderSheet();
        if (typeof setSheetHeight === 'function') setSheetHeight();
    }
    function hideStart() {
        startEl.classList.remove('open');
        startEl.setAttribute('aria-hidden', 'true');
        if (!document.getElementById('sheet') || !document.getElementById('sheet').classList.contains('open')) document.body.classList.remove('sheet-open');
        if (typeof setSheetHeight === 'function') setSheetHeight();
    }
    const START_ICONS = {
        play: '<svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg>',
        restart: '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7"/><polyline points="3 4 3 10 9 10"/></svg>',
        series: '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="5" x2="5" y2="19"/><path d="M19 5.5v13L9 12z" fill="currentColor"/></svg>',
        list: '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"><line x1="9" y1="6" x2="20" y2="6"/><line x1="9" y1="12" x2="20" y2="12"/><line x1="9" y1="18" x2="20" y2="18"/><circle cx="4.5" cy="6" r="1.3" fill="currentColor"/><circle cx="4.5" cy="12" r="1.3" fill="currentColor"/><circle cx="4.5" cy="18" r="1.3" fill="currentColor"/></svg>'
    };
    // Same avatar colours as the save cards
    const START_COLORS = { play: ['#4fb0e8', '#1a78b8'], restart: ['#f2a03d', '#c0701a'], series: ['#8a63c9', '#5b3a9c'], list: ['#3fb8a5', '#1b7a6c'] };
    function renderStart() {
        const sh = S.sheet;
        const cards = sh.rows.map((r, n) => {
            const [a, b] = START_COLORS[r.icon] || START_COLORS.play;
            return `<div class="slot-card ${n === sh.i ? 'focus' : ''}" data-i="${n}">
                <div class="slot-avatar" style="background:linear-gradient(to bottom,${a},${b})">${START_ICONS[r.icon] || START_ICONS.play}</div>
                <div class="slot-name">${esc(r.label)}</div>${r.detail ? `<div class="slot-meta">${esc(r.detail)}</div>` : ''}</div>`;
        }).join('');
        const question = sh.kind === 'show' ? 'What do you want to watch?' : 'How do you want to watch it?';
        $('media-start-body').innerHTML = `<div class="sheet-head"><div class="who"><h1>${question}</h1><span class="channel-badge badge-${esc(sh.console)}">${esc(sh.console)}</span><span class="game">${esc(sh.title)}</span></div></div>
            <div class="slot-row">${cards}</div>
            <div class="sheet-hints"><span>A &nbsp;Choose</span><span>B &nbsp;Close</span></div>`;
        startEl.querySelectorAll('.slot-card[data-i]').forEach(c => {
            c.addEventListener('mouseenter', () => { const n = Number(c.dataset.i); if (S.sheet && S.sheet.mode === 'start' && S.sheet.i !== n) { S.sheet.i = n; renderStart(); } });
            c.addEventListener('click', () => { if (!S.sheet || S.sheet.mode !== 'start') return; S.sheet.i = Number(c.dataset.i); sheetAct('a'); });
        });
        const sel = startEl.querySelector('.slot-card.focus'); if (sel) sel.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    async function restartSeries(v, flat, tile) {
        const go = async () => {
            const ids = flat.map(e => e.itemId);
            await Promise.all(ids.map(i => j(`/api/media/${i}/start-over`, 'POST').catch(() => {})));
            await j('/api/media/watched', 'POST', { itemIds: ids, watched: false }).catch(() => {});
            await play({ kind: 'movie', itemId: ids[0], title: `${v.show.title} · S${String(flat[0].season).padStart(2, '0')}E${String(flat[0].episode == null ? 1 : flat[0].episode).padStart(2, '0')}` }, { startOver: true });
        };
        if (typeof askChoice !== 'function') return go();
        askChoice('Restart the series?', 'Every episode is marked as not watched.', [{ label: 'Restart series', run: go }]);
    }

    // ----- Fix matches (Settings -> Movies): pick which TMDB title a movie or show is -----
    async function openMatches() {
        let d;
        try { d = await j('/api/media/tmdb/matches'); } catch (e) { return toast(e.message); }
        if (!d.entries.length) return toast('No movies or shows yet');
        const rows = d.entries.map(e => ({ plain: true, entry: e, label: `${e.label}  →  ${e.match ? `${e.match.title || `TMDB #${e.match.tmdbId}`}${e.match.manual ? ' (set by you)' : ''}` : 'no match'}` }));
        const keep = S.sheet && S.sheet.mode === 'match' ? S.sheet.i : 0;
        S.sheet = { mode: 'match', stage: 'entries', rows, i: Math.min(keep, rows.length - 1) };
        $('ep-title').textContent = 'Fix matches';
        sheetEl.querySelector('.ep-foot').textContent = 'A choose a title · B close';
        sheetEl.classList.add('open');
        renderSheet();
    }
    async function matchSearch(query) {
        const e = S.sheet.entry || S.sheet.rows[S.sheet.i].entry;
        let d;
        try { d = await j(`/api/media/tmdb/search?type=${e.type}&query=${encodeURIComponent(query || e.query)}${e.year ? `&year=${e.year}` : ''}`); } catch (err) { return toast(err.message); }
        if (!d.results.length) return toast('Nothing found. Press Y to search for other words.');
        S.sheet = { mode: 'match', stage: 'results', entry: e, prevI: S.sheet.stage === 'entries' ? S.sheet.i : S.sheet.prevI, rows: d.results.map(r => ({ plain: true, result: r, label: `${r.title}${r.year ? ` (${r.year})` : ''}${r.overview ? ` — ${r.overview.slice(0, 80)}` : ''}` })), i: 0 };
        sheetEl.querySelector('.ep-foot').textContent = 'A use this title · Y search other words · B back';
        renderSheet();
    }
    async function matchAct(k) {
        const sh = S.sheet;
        if (sh.stage === 'entries') {
            if (k === 'b') return closeSheet();
            if (k === 'a') return matchSearch();
            return;
        }
        if (k === 'b') { const i = sh.prevI || 0; S.sheet = null; await openMatches(); S.sheet.i = i; return renderSheet(); }
        if (k === 'y' && typeof askPassword === 'function') {
            const e = sh.entry;
            askPassword(`Search TMDB for "${e.label}"`, null, { title: 'Search', eyebrow: 'Movies', submit: async v => { await matchSearch(v); return true; } });
            pw.show = true; pwRender();
            return;
        }
        if (k === 'a') {
            const r = sh.rows[sh.i]; if (!r || !r.result) return;
            try { await j('/api/media/tmdb/match', 'POST', { matchKey: sh.entry.matchKey, tmdbId: r.result.tmdbId }); toast(`${sh.entry.label}: ${r.result.title}`); } catch (e) { return toast(e.message); }
            const i = sh.prevI || 0; S.sheet = null; await openMatches(); S.sheet.i = i; renderSheet();
        }
    }
    function closeSheet() {
        if (S.sheet && S.sheet.mode === 'start') { S.sheet = null; hideStart(); if (window.Sfx) Sfx.play('back'); return; }
        if (S.sheet && S.sheet.mode === 'match') { S.sheet = null; sheetEl.classList.remove('open'); sheetEl.querySelector('.ep-foot').textContent = 'A play · X mark season watched · LB/RB season · B close'; return; }
        const back = S.sheet && S.sheet.back;
        S.sheet = null; sheetEl.classList.remove('open');
        if (back && S.open) { video.play().catch(() => {}); showBar(); }
        else if (typeof loadGames === 'function') loadGames();
    }
    function sheetMove(d) { let n = S.sheet.i + d; if (n >= 0 && n < S.sheet.rows.length) { S.sheet.i = n; if (S.sheet.mode === 'start' && window.Sfx) Sfx.play('move'); renderSheet(); } }
    function sheetSeason(d) {
        const heads = S.sheet.rows.map((r, n) => (r.head ? n : -1)).filter(n => n >= 0);
        const cur = Math.max(...heads.filter(n => n <= S.sheet.i), heads[0]);
        const idx = heads.indexOf(cur) + d;
        if (idx >= 0 && idx < heads.length) { S.sheet.i = heads[idx]; renderSheet(); }
    }
    function markSeason() {
        const row = S.sheet.rows[S.sheet.i];
        const head = row.head ? row : [...S.sheet.rows.slice(0, S.sheet.i)].reverse().find(r => r.head);
        if (!head || typeof askChoice !== 'function') return;
        askChoice('Mark season watched?', head.label, [{ label: 'Mark watched', run: async () => {
            await j('/api/media/watched', 'POST', { itemIds: head.ids, watched: true }).catch(e => toast(e.message));
            const id = S.sheet && S.sheet.v.show.id; if (id) openEpisodes(id, { back: S.sheet.back });
        } }]);
    }
    function sheetAct(k) {
        if (S.sheet.mode === 'start') {
            if (k === 'b') return closeSheet();
            if (k !== 'a') return;
            const r = S.sheet.rows[S.sheet.i];
            S.sheet = null; hideStart();
            if (window.Sfx) Sfx.play('select');
            return r && r.run();
        }
        if (S.sheet.mode === 'match') return matchAct(k);
        if (k === 'b') return closeSheet();
        if (k === 'x') return markSeason();
        if (k === 'rb') return sheetSeason(1);
        if (k === 'lb') return sheetSeason(-1);
        if (k === 'a') {
            const r = S.sheet.rows[S.sheet.i];
            if (!r || !r.ep) return;
            const title = S.sheet.v.show.title;
            sheetEl.classList.remove('open'); S.sheet = null;
            play({ kind: 'movie', itemId: r.ep.itemId, title: `${title} · ${r.label}` });
        }
    }

    // ----- input -----
    function togglePlay() { if (video.paused) video.play().catch(() => {}); else video.pause(); showBar(); }
    function exit() { close(); }
    function menuPad(p) {
        if (p.b) { S.menu = null; renderMenu(); return 350; }
        if (p.a) { chooseMenu(); return 300; }
        if (p.down) { S.menu.i = Math.min(S.menu.items.length - 1, S.menu.i + 1); renderMenu(); return 160; }
        if (p.up) { S.menu.i = Math.max(0, S.menu.i - 1); renderMenu(); return 160; }
        return 0;
    }
    const api = {
        get open() { return S.open || !!S.sheet; },
        play, choose: openStart, episodes: id => openEpisodes(id), matches: openMatches, close,
        pad(p) {
            if (S.sheet) {
                for (const k of ['a', 'b', 'x', 'y', 'lb', 'rb']) if (p[k]) { sheetAct(k); return 300; }
                if (S.sheet.mode === 'start') {
                    if (p.right) { sheetMove(1); return 180; }
                    if (p.left) { sheetMove(-1); return 180; }
                    return 0;
                }
                if (p.down) { sheetMove(1); return 140; }
                if (p.up) { sheetMove(-1); return 140; }
                return 0;
            }
            if (!S.open) return 0;
            const edge = { x: p.x && !S.prev.x, y: p.y && !S.prev.y, start: p.start && !S.prev.start, up: p.up && !S.prev.up, down: p.down && !S.prev.down };
            S.prev = { x: !!p.x, y: !!p.y, start: !!p.start, up: !!p.up, down: !!p.down };
            if (S.countdown) { if (p.a) { playNextNow(); return 400; } if (p.b) { stopCountdown(); showBar(60000); return 400; } return 0; }
            if (S.menu) return menuPad(p);
            const tr = PL.triggerSeek(S.trig, p.ltv || 0, p.rtv || 0); S.trig = tr.state;
            if (tr.step) { seekBy(tr.step * 60); return 0; }
            if (p.b) { exit(); return 500; }
            if (p.a) { togglePlay(); return 300; }
            if (edge.y) { openMenu('subs'); return 250; }
            if (edge.x) { openMenu('audio'); return 250; }
            if (edge.start) { startOver(); return 300; }
            if (p.left) { seekBy(-10); return 250; }
            if (p.right) { seekBy(10); return 250; }
            if (edge.up) { showBar(); return 150; }
            if (edge.down) { $('pl-bar').classList.add('hidden'); return 150; }
            return 0;
        },
        key(e) {
            if (S.sheet) {
                const m = { Escape: 'b', Enter: 'a', ' ': 'a', '[': 'lb', ']': 'rb', x: 'x', y: 'y' };
                if (S.sheet.mode === 'start') {
                    if (e.key === 'ArrowRight') sheetMove(1); else if (e.key === 'ArrowLeft') sheetMove(-1);
                    else if (e.key === 'Escape') sheetAct('b'); else if (e.key === 'Enter' || e.key === ' ') sheetAct('a');
                    else if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return false;
                    return true;
                }
                if (e.key === 'ArrowDown') sheetMove(1); else if (e.key === 'ArrowUp') sheetMove(-1); else if (m[e.key]) sheetAct(m[e.key]); else return false;
                return true;
            }
            if (!S.open) return false;
            if (S.countdown) { if (e.key === 'Escape') stopCountdown(); else if (e.key === 'Enter') playNextNow(); return true; }
            if (S.menu) {
                if (e.key === 'Escape') { S.menu = null; renderMenu(); }
                else if (e.key === 'Enter') chooseMenu();
                else if (e.key === 'ArrowDown') { S.menu.i = Math.min(S.menu.items.length - 1, S.menu.i + 1); renderMenu(); }
                else if (e.key === 'ArrowUp') { S.menu.i = Math.max(0, S.menu.i - 1); renderMenu(); }
                return true;
            }
            const big = e.shiftKey;
            switch (e.key) {
                case ' ': case 'Enter': togglePlay(); break;
                case 'ArrowLeft': seekBy(big ? -60 : -10); break;
                case 'ArrowRight': seekBy(big ? 60 : 10); break;
                case 'PageUp': seekBy(-60); break;
                case 'PageDown': seekBy(60); break;
                case 'ArrowUp': showBar(); break;
                case 'ArrowDown': $('pl-bar').classList.add('hidden'); break;
                case 's': case 'S': openMenu('subs'); break;
                case 'a': case 'A': openMenu('audio'); break;
                case 'e': case 'E': if (S.showId) { video.pause(); openEpisodes(S.showId, { back: true }); } break;
                case 'Home': startOver(); break;
                case 'Escape': exit(); break;
                default: return false;
            }
            return true;
        }
    };
    el.addEventListener('mousemove', () => showBar());
    window.PlayerUI = api;
})();
