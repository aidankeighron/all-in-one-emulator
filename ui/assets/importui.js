// Import: a button to watch another folder, the list of watched folders (stop watching with one press), and, only when
// the importer cannot place a file by itself, a short "Needs you" list. What it is sure about is sorted automatically.
// Also the folder picker ("Pick a place") that Settings uses for Change folder…. Everything works with a controller:
// D-pad moves, A acts, B goes back, X / Y are the buttons shown in the bar below; every hint is a button as well.
(function () {
    const CONSOLES = [['wii', 'Wii'], ['gamecube', 'GameCube'], ['switch', 'Switch']];
    const FOLDER_ICON = '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';

    const el = document.createElement('div');
    el.id = 'imp-overlay';
    el.innerHTML = `<div class="s2-top"><div class="mode-bubble s2-crumb" id="imp-crumb"></div></div>
        <div class="imp-wrap"><div class="imp-panel2"><div class="imp-inner" id="imp-list"></div></div></div>
        <div class="hintbar" id="imp-hints"></div>`;
    document.body.appendChild(el);

    const S = { open: false, i: 0, c: 0, watched: null, review: null, browse: null, rows: [], busy: false, poll: null, confirm: null };
    const j = async (url, method = 'GET', body) => {
        const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.message || data.error || `HTTP ${r.status}`);
        return data;
    };
    const toast = m => { if (typeof showToast === 'function') showToast(m); };
    const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const sizeText = n => n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`;

    function describe(c) {
        const g = c.guess;
        if (g.kind === 'episode') return `${g.show || '?'} S${String(g.season ?? 0).padStart(2, '0')}E${String(g.episode ?? 0).padStart(2, '0')}`;
        if (g.kind === 'movie') return g.title + (g.year ? ` (${g.year})` : '');
        if (g.kind === 'archive') return `${c.source.split(/[\\/]/).pop()} (unpack)`;
        return g.title || c.source.split(/[\\/]/).pop();
    }
    // What the owner can do with a file the importer could not place
    function needButtons(c) {
        const g = c.guess, out = [];
        if (g.kind === 'movie') out.push({ l: 'Movies', a: () => place(c, { categoryId: 'movies', title: g.title || '' }) });
        else if (g.kind === 'episode') out.push({ l: 'TV', a: () => place(c, { categoryId: 'series' }) });
        else if (g.kind !== 'archive') for (const [id, name] of CONSOLES) out.push({ l: name, a: () => place(c, { categoryId: id }) });
        out.push({ l: 'Skip', a: () => decideOnly(c, { decision: 'skip' }) });
        out.push({ l: 'Trash', a: () => askTrash(c) });
        return out;
    }

    function buildRows() {
        S.rows = [];
        if (S.browse) {
            if (S.browse.path) S.rows.push({ use: true, btns: [{ l: 'Use this folder', a: () => chooseFolder(S.browse.path), big: true }] });
            S.browse.entries.forEach(e => S.rows.push({ dir: e, btns: [] }));
        } else {
            S.rows.push({ add: true, btns: [{ l: '+ Watch another folder…', a: () => startBrowse('watch'), big: true }] });
            ((S.watched && S.watched.folders) || []).forEach(f => S.rows.push({ folder: f, btns: [{ l: 'Stop watching', a: () => askStop(f) }] }));
            const need = ((S.review && S.review.candidates) || []).filter(c => c.duplicateOf == null && c.decision !== 'move' && c.decision !== 'skip' && c.decision !== 'trash');
            need.forEach(c => S.rows.push({ need: c, btns: needButtons(c) }));
        }
        S.i = Math.min(S.i, Math.max(0, S.rows.length - 1));
        S.c = Math.min(S.c, Math.max(0, (S.rows[S.i] ? S.rows[S.i].btns.length : 1) - 1));
    }

    function btnHtml(b, ci, sel) { return `<button type="button" class="${b.big ? 'add-folder' : 'btn'} ${sel && S.c === ci ? 'pf' : ''}" data-c="${ci}" tabindex="-1">${esc(b.l)}</button>`; }

    function render() {
        buildRows();
        const t = S.browse ? (S.browse.mode === 'media' ? 'Choose the movies and shows folder' : S.browse.mode === 'roms' ? 'Choose the ROMs folder' : 'Pick a place') : 'Import';
        document.getElementById('imp-crumb').innerHTML = `<span>Library</span> <span class="cr-sep">›</span> <span>${esc(t)}</span>` + (S.browse && S.browse.path ? ` <span class="cr-sep">›</span> <span>${esc(S.browse.path)}</span>` : '');
        const root = document.getElementById('imp-list');
        let html = '', shownHead = '';
        const head = h => { if (shownHead !== h) { shownHead = h; html += `<div class="imp-head2">${esc(h)}</div>`; } };
        if (S.browse) {
            S.rows.forEach((r, idx) => {
                if (r.use) html += `<div class="imp-use" data-i="${idx}">${btnHtml(r.btns[0], 0, idx === S.i)}</div>`;
                else { head('Folders'); html += `<div class="frow nav ${idx === S.i ? 'pf' : ''}" data-i="${idx}">${FOLDER_ICON}<div class="main"><div class="t">${esc(r.dir.name)}</div></div></div>`; }
            });
            if (!S.browse.entries.length) html += `<div class="empty2">No folders here</div>`;
        } else {
            S.rows.forEach((r, idx) => {
                const sel = idx === S.i;
                if (r.add) html += `<div class="imp-use" data-i="${idx}">${btnHtml(r.btns[0], 0, sel)}</div>`;
                else if (r.folder) {
                    head('Watched folders');
                    html += `<div class="frow ${sel ? 'pf' : ''}" data-i="${idx}">${FOLDER_ICON}<div class="main"><div class="t">${esc(r.folder.path)}</div><div class="s">${r.folder.lastScanAt ? 'Scanned ' + esc(new Date(r.folder.lastScanAt).toLocaleString()) : 'Not scanned yet'}</div></div>${r.btns.map((b, ci) => btnHtml(b, ci, sel)).join('')}</div>`;
                } else if (r.need) {
                    head(`Needs you (${S.rows.filter(x => x.need).length})`);
                    const c = r.need;
                    html += `<div class="frow ${sel ? 'pf' : ''}" data-i="${idx}"><div class="main"><div class="t">${esc(describe(c))}</div><div class="s">${esc(c.dupReason || c.guess.reason || '')}  ·  ${esc(sizeText(c.size))}  ·  ${esc(c.source)}</div></div>${r.btns.map((b, ci) => btnHtml(b, ci, sel)).join('')}</div>`;
                }
            });
            if (!((S.watched && S.watched.folders) || []).length) html += `<div class="empty2">No watched folders yet. Add one and what is in it is sorted into your library by itself.</div>`;
            if (S.busy) html += `<div class="empty2">Looking…</div>`;
        }
        if (S.confirm) html += `<div class="kbov"><div class="dlg"><div class="dlg-t">${esc(S.confirm.msg)}</div><div class="dlg-b"><button class="b2 big ${S.confirm.c === 0 ? 'cf' : ''}" data-dc="0">Yes</button><button class="b2 big ${S.confirm.c === 1 ? 'cf' : ''}" data-dc="1">No</button></div></div></div>`;
        root.innerHTML = html;
        const f = root.querySelector('.pf'); if (f && f.scrollIntoView) f.scrollIntoView({ block: 'nearest' });
        hints();
    }
    function hints() {
        const C = (k, l, a) => `<button type="button" class="chip" data-act="${a}" tabindex="-1"><kbd class="kc">${k}</kbd>${esc(l)}</button>`;
        const r = S.rows[S.i];
        let h;
        if (S.confirm) h = C('A', 'Choose', 'a') + C('B', 'Cancel', 'b');
        else if (S.browse) h = C('A', 'Open', 'a') + C('B', S.browse.parent !== null && S.browse.path ? 'Up' : 'Back', 'b') + (S.browse.path ? C('X', 'Use this folder', 'x') : '');
        else h = C('A', r && r.btns[S.c] ? r.btns[S.c].l : 'Choose', 'a') + (r && r.folder ? C('X', 'Stop watching', 'x') : '') + C('Y', 'Scan now', 'y') + C('B', 'Close', 'b');
        document.getElementById('imp-hints').innerHTML = h;
    }

    async function load() {
        try { S.watched = await j('/api/import/watched'); S.review = await j('/api/import/review'); } catch (err) { toast(err.message); }
        render();
    }
    function startBrowse(mode) { S.browse = { mode, path: '', parent: null, entries: [] }; S.i = 0; S.c = 0; return browseTo(''); }
    async function browseTo(path) {
        try {
            const r = await j('/api/fs/list?path=' + encodeURIComponent(path || ''));
            S.browse = { ...S.browse, path: r.path, parent: r.parent, entries: r.entries };
            S.i = 0; S.c = 0; render();
        } catch (err) { toast(err.message); }
    }
    // Look at the watched folders; what is sure is sorted into the library by the server (Settings can turn that off)
    async function scanNow(quiet) {
        S.busy = true; render();
        try {
            const r = await j('/api/import/scan', 'POST', { auto: true });
            if (!quiet) toast(r.sorting ? `Sorting ${r.sorting} file${r.sorting === 1 ? '' : 's'} into your library…` : r.added ? `${r.added} new file(s) found` : 'Nothing new');
            if (r.sorting) startPoll();
        } catch (err) { toast(err.message); }
        S.busy = false; await load();
    }
    function startPoll() {
        clearInterval(S.poll);
        S.poll = setInterval(async () => {
            let p = null;
            try { p = (await j('/api/import/review')).progress; } catch { /* try again */ }
            if (S.open) await load();
            if (!p || !p.total || p.current === null) { clearInterval(S.poll); if (typeof loadGames === 'function') loadGames(); }
        }, 1500);
    }

    async function place(c, patch) {
        try {
            await j('/api/import/review/decide', 'POST', { id: c.id, patch: { decision: 'move', ...patch } });
            await j('/api/import/review/commit', 'POST', { ids: [c.id] });
            toast('Moving it into your library…'); startPoll();
        } catch (err) { toast(err.message); }
        await load();
    }
    async function decideOnly(c, patch) { try { await j('/api/import/review/decide', 'POST', { id: c.id, patch }); } catch (err) { toast(err.message); } await load(); }
    function ask(msg, yes) { S.confirm = { msg, c: 1, yes }; render(); }
    function askStop(f) { ask('Stop watching this folder? Nothing in it is deleted.', async () => { try { await j('/api/import/watched/remove', 'POST', { id: f.id }); toast('Not watching that folder any more'); } catch (err) { toast(err.message); } await load(); }); }
    function askTrash(c) { ask('Move this file to the trash folder?', async () => { try { await j('/api/import/review/decide', 'POST', { id: c.id, patch: { decision: 'trash' } }); await j('/api/import/review/commit', 'POST', { ids: [c.id] }); toast('Moved to the trash folder'); startPoll(); } catch (err) { toast(err.message); } await load(); }); }

    async function chooseFolder(path) {
        const mode = S.browse.mode;
        try {
            if (mode === 'media') { await j('/api/settings', 'POST', { mediaDir: path }); toast('Movies and shows folder saved'); if (window.refreshSettings) refreshSettings(); }
            else if (mode === 'roms') { await j('/api/settings', 'POST', { romsDir: path }); toast('ROMs folder saved'); if (window.refreshSettings) refreshSettings(); }
            else { await j('/api/import/watched/add', 'POST', { path }); toast('Watching that folder'); }
        } catch (err) { return toast(err.message); }
        S.browse = null; S.i = 0; S.c = 0;
        if (mode === 'media' || mode === 'roms') return api.close();
        render(); scanNow();
    }

    async function act(btn) {
        if (S.confirm) {
            if (btn === 'b') { S.confirm = null; return render(); }
            if (['left', 'right', 'up', 'down'].includes(btn)) { S.confirm.c = S.confirm.c ? 0 : 1; return render(); }
            if (btn === 'a') { const yes = S.confirm.c === 0, f = S.confirm.yes; S.confirm = null; render(); if (yes) f(); }
            return;
        }
        const r = S.rows[S.i];
        if (S.browse) {
            if (btn === 'a') { if (r && r.dir) return browseTo(r.dir.path); if (r && r.use) return r.btns[0].a(); return; }
            if (btn === 'b') { if (S.browse.parent !== null && S.browse.path) return browseTo(S.browse.parent); if (S.browse.mode !== 'watch') return api.close(); S.browse = null; S.i = 0; return render(); }
            if (btn === 'x' && S.browse.path) return chooseFolder(S.browse.path);
            return;
        }
        if (btn === 'b') return api.close();
        if (btn === 'y') return scanNow();
        if (btn === 'x') { if (r && r.folder) return askStop(r.folder); return; }
        if (btn === 'a' && r && r.btns.length) { const b = r.btns[S.c] || r.btns[0]; return b.a(); }
    }
    function move(dir) {
        if (S.confirm) return act(dir);
        const r = S.rows[S.i];
        if (dir === 'left' || dir === 'right') { if (r && r.btns.length > 1) { S.c = Math.max(0, Math.min(r.btns.length - 1, S.c + (dir === 'right' ? 1 : -1))); render(); } return; }
        const n = S.i + (dir === 'down' ? 1 : -1);
        if (n >= 0 && n < S.rows.length) { S.i = n; S.c = 0; render(); }
    }

    // ---- mouse ----
    el.addEventListener('click', e => {
        const t = e.target;
        const d = t.closest('[data-dc]');
        if (S.confirm) { if (d) { S.confirm.c = +d.dataset.dc; act('a'); } return; }
        const chip = t.closest('[data-act]'); if (chip) return act(chip.dataset.act);
        const row = t.closest('[data-i]'); if (!row) return;
        S.i = +row.dataset.i;
        const b = t.closest('[data-c]');
        if (b) { S.c = +b.dataset.c; return act('a'); }
        S.c = 0;
        const r = S.rows[S.i];
        if (r && (r.dir || r.use)) return act('a');
        render();
    });
    el.addEventListener('mouseover', e => {
        if (S.confirm) return;
        const row = e.target.closest('[data-i]'); if (!row) return;
        const i = +row.dataset.i, b = e.target.closest('[data-c]'), c = b ? +b.dataset.c : S.c;
        if (i !== S.i || (b && c !== S.c)) { S.i = i; S.c = b ? c : 0; render(); }
    });

    const api = {
        get open() { return S.open; },
        async show(opts = {}) {
            S.open = true; el.classList.add('open'); S.i = 0; S.c = 0; S.browse = null; S.confirm = null;
            // Settings -> Change folder… (with a controller, or outside the app): just the folder picker, for that setting
            const pick = opts.pickFolder || (opts.pickMedia ? 'media' : null);
            if (pick) { render(); return startBrowse(pick); }
            render(); await load();
            scanNow(true);
        },
        close() { S.open = false; S.confirm = null; clearInterval(S.poll); el.classList.remove('open'); if (typeof loadGames === 'function') loadGames(); },
        // gamepad frame; returns ms to wait before the next input, or 0
        pad(p) {
            for (const [k, wait] of [['a', 250], ['b', 350], ['x', 250], ['y', 250]]) if (p[k]) { act(k); return wait; }
            for (const k of ['up', 'down', 'left', 'right']) if (p[k]) { move(k); return k === 'left' || k === 'right' ? 150 : 0; }
            return 0;
        },
        key(e) {
            const m = { Escape: 'b', Enter: 'a', ' ': 'a', ArrowDown: 'down', ArrowUp: 'up', ArrowLeft: 'left', ArrowRight: 'right', x: 'x', X: 'x', y: 'y', Y: 'y' };
            const k = m[e.key]; if (!k) return false;
            if (['down', 'up', 'left', 'right'].includes(k)) move(k); else act(k);
            return true;
        }
    };
    window.ImportUI = api;
    // The menu looks at the watched folders once when it opens (not in the pause window)
    window.addEventListener('load', () => {
        if (new URLSearchParams(location.search).get('pause') === '1') return;
        setTimeout(() => { fetch('/api/import/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ auto: true }) }).then(r => r.json()).then(r => { if (r.sorting) { startPoll(); } }).catch(() => {}); }, 4000);
    });
})();
