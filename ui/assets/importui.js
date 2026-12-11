// Import screen: review what the watched folders found, manage watched folders, undo recent imports.
// Everything works with a controller: D-pad moves, A acts, B goes back, LB/RB switch tabs.
(function () {
    const CATS = [['wii', 'Wii'], ['gamecube', 'GameCube'], ['switch', 'Switch'], ['movies', 'Movies'], ['series', 'Series']];
    const css = `
    #imp-overlay{z-index:59}
    #imp-overlay .imp-panel{width:min(1100px,96vw);max-height:90vh;display:flex;flex-direction:column}
    .imp-tabs{display:flex;gap:8px;margin:6px 0 10px}
    .imp-tab{padding:6px 16px;border-radius:999px;border:2px solid transparent;opacity:.7;font-weight:700}
    .imp-tab.on{opacity:1;border-color:currentColor}
    .imp-list{overflow:auto;flex:1;min-height:200px}
    .imp-head{font-size:12px;font-weight:800;letter-spacing:.12em;text-transform:uppercase;opacity:.65;margin:12px 4px 4px}
    .imp-row{display:flex;gap:12px;align-items:center;padding:9px 12px;border-radius:10px;border:2px solid transparent;cursor:pointer}
    .imp-row.sel{border-color:currentColor;background:rgba(127,127,127,.15)}
    .imp-row .box{width:22px;height:22px;border:2px solid currentColor;border-radius:5px;flex:none;text-align:center;line-height:18px;font-weight:900}
    .imp-row .main{flex:1;min-width:0}
    .imp-row .t{font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .imp-row .s{font-size:13px;opacity:.7;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .imp-row .tag{font-size:12px;font-weight:700;padding:2px 9px;border-radius:999px;border:1px solid currentColor;flex:none}
    .imp-foot{display:flex;justify-content:space-between;gap:12px;align-items:center;margin-top:10px;font-size:13px;opacity:.85;flex-wrap:wrap}
    .imp-empty{padding:30px;text-align:center;opacity:.7}
    .imp-row input{font:inherit;width:100%}
    .imp-kb{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;background:rgba(0,0,0,.55);z-index:3;border-radius:inherit}
    .imp-kb-text{min-width:60%;max-width:90%;padding:10px 16px;border-radius:10px;background:#fff;color:#123;font-size:22px;font-weight:700;min-height:34px;word-break:break-all}
    .imp-kb-row{display:flex;gap:6px}
    .imp-kb-key{min-width:46px;padding:9px 8px;text-align:center;border-radius:8px;background:#eef2f6;color:#123;font-weight:800;border:2px solid transparent;cursor:pointer}
    .imp-kb-key.sel{border-color:#2a7de1;background:#fff}
    .imp-kb-hint{color:#fff;font-size:13px;opacity:.9}
    .imp-panel{position:relative}`;
    const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

    const el = document.createElement('div');
    el.className = 'overlay'; el.id = 'imp-overlay';
    el.innerHTML = `<div class="panel imp-panel"><div class="wiihead"><div class="eyebrow" style="font-size:12px;font-weight:800;letter-spacing:.14em;text-transform:uppercase">Library</div><h2 id="imp-title">Import</h2></div>
        <div class="imp-tabs" id="imp-tabs"></div><div class="imp-list" id="imp-list"></div><div class="imp-foot"><span id="imp-hint"></span><span id="imp-status"></span></div></div>`;
    document.body.appendChild(el);
    el.addEventListener('click', e => { if (e.target === el) api.close(); });

    const S = { open: false, tab: 'review', i: 0, data: null, watched: null, recent: null, browse: null, rows: [], busy: false, poll: null, kb: null, rt: false };
    const TABS = [['review', 'Review'], ['folders', 'Watched folders'], ['recent', 'Recent imports']];
    const j = async (url, method = 'GET', body) => {
        const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.message || data.error || `HTTP ${r.status}`);
        return data;
    };
    const toast = m => { if (typeof showToast === 'function') showToast(m); };
    const tx = (t, cls, text) => { const e = document.createElement(t); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
    const catName = id => (CATS.find(c => c[0] === id) || [id, id || 'Unsorted'])[1];
    const sizeText = n => n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`;

    function describe(c) {
        const g = c.guess;
        if (g.kind === 'episode') return `${g.show || '?'} S${String(g.season ?? 0).padStart(2, '0')}E${String(g.episode ?? 0).padStart(2, '0')}`;
        if (g.kind === 'movie') return g.title + (g.year ? ` (${g.year})` : '');
        if (g.kind === 'archive') return `${c.source.split(/[\\/]/).pop()} (unpack)`;
        return g.title || c.source.split(/[\\/]/).pop();
    }

    function buildRows() {
        S.rows = [];
        if (S.tab === 'review') {
            const cs = (S.data && S.data.candidates) || [];
            const groups = [['Ready', cs.filter(c => c.duplicateOf == null && c.decision === 'move')],
                ['Needs a decision', cs.filter(c => c.duplicateOf == null && c.decision !== 'move')],
                ['Already in your library', cs.filter(c => c.duplicateOf != null)]];
            for (const [name, list] of groups) if (list.length) { S.rows.push({ head: name + ` (${list.length})` }); list.forEach(c => S.rows.push({ c })); }
        } else if (S.tab === 'folders') {
            ((S.watched && S.watched.folders) || []).forEach(f => S.rows.push({ folder: f }));
            S.rows.push({ add: true });
        } else if (S.tab === 'recent') {
            ((S.recent && S.recent.recent) || []).forEach(r => S.rows.push({ recent: r }));
        }
        if (S.browse) { S.rows = []; S.browse.entries.forEach(e => S.rows.push({ dir: e })); }
        const first = S.rows.findIndex(r => !r.head);
        if (S.i >= S.rows.length || S.rows[S.i].head) S.i = Math.max(0, first);
    }

    function render() {
        const root = document.getElementById('imp-list');
        buildRows();
        document.getElementById('imp-title').textContent = S.browse ? (S.browse.mode === 'media' ? 'Choose the movies and shows folder' : S.browse.mode === 'roms' ? 'Choose the ROMs folder' : 'Choose a folder to watch') : 'Import';
        const tabs = document.getElementById('imp-tabs'); tabs.textContent = '';
        if (!S.browse) TABS.forEach(([id, name]) => { const t = tx('span', 'imp-tab' + (S.tab === id ? ' on' : ''), name); t.onclick = () => { S.tab = id; S.i = 0; load(); }; tabs.appendChild(t); });
        else tabs.appendChild(tx('span', 'imp-tab on', S.browse.path || 'Pick a place'));
        root.textContent = '';
        if (!S.rows.length) {
            root.appendChild(tx('div', 'imp-empty', S.browse ? 'No folders here' : S.tab === 'review' ? 'Nothing waiting. Add a watched folder, then scan it.' : S.tab === 'recent' ? 'No recent imports.' : ''));
        }
        S.rows.forEach((r, idx) => {
            if (r.head) { root.appendChild(tx('div', 'imp-head', r.head)); return; }
            const row = tx('div', 'imp-row' + (idx === S.i ? ' sel' : ''));
            row.onclick = () => { S.i = idx; act('a'); };
            const main = tx('div', 'main');
            if (r.c) {
                const c = r.c;
                row.appendChild(tx('div', 'box', c.duplicateOf != null ? '=' : c.decision === 'move' ? '✓' : c.decision === 'trash' ? '🗑' : ''));
                const t = tx('div', 't', describe(c));
                main.appendChild(t);
                main.appendChild(tx('div', 's', `${c.dupReason || c.guess.reason}  ·  ${sizeText(c.size)}  ·  ${c.source}`));
                row.appendChild(main);
                row.appendChild(tx('div', 'tag', c.dest ? `→ ${catName(c.guess.categoryId)}` : 'Choose a category (Y)'));
            } else if (r.folder) {
                main.appendChild(tx('div', 't', r.folder.path));
                main.appendChild(tx('div', 's', r.folder.lastScanAt ? `Scanned ${new Date(r.folder.lastScanAt).toLocaleString()}` : 'Not scanned yet'));
                row.appendChild(main); row.appendChild(tx('div', 'tag', 'X: stop watching'));
            } else if (r.add) {
                main.appendChild(tx('div', 't', '+ Watch another folder…')); row.appendChild(main);
            } else if (r.recent) {
                main.appendChild(tx('div', 't', r.recent.dest.split(/[\\/]/).pop()));
                main.appendChild(tx('div', 's', `${r.recent.source}  →  ${r.recent.dest}`));
                row.appendChild(main); row.appendChild(tx('div', 'tag', 'A: undo'));
            } else if (r.dir) {
                main.appendChild(tx('div', 't', r.dir.name)); row.appendChild(main);
            }
            root.appendChild(row);
            if (idx === S.i) row.scrollIntoView({ block: 'nearest' });
        });
        const cnt = S.data ? S.data.counts.ready : 0;
        document.getElementById('imp-hint').textContent = S.browse ? 'D-pad: move · A: open · B: up · X: use this folder' :
            S.tab === 'review' ? 'A: include / skip · Y: change category · RT: edit title · X: send to trash · LB/RB: tabs · Start: move ' + cnt + ' file(s) · B: close' :
            S.tab === 'folders' ? 'A: choose · X: stop watching · LB/RB: tabs · Y: scan now · B: close' : 'A: undo · LB/RB: tabs · B: close';
        const p = S.data && S.data.progress;
        document.getElementById('imp-status').textContent = S.busy ? 'Working…' : p && p.current ? `Moving ${p.done + 1}/${p.total}: ${p.current}` : '';
    }

    async function load() {
        try {
            if (S.tab === 'review') S.data = await j('/api/import/review');
            else if (S.tab === 'folders') S.watched = await j('/api/import/watched');
            else S.recent = await j('/api/import/recent');
        } catch (err) { toast(err.message); }
        render();
    }
    async function browseTo(path) {
        try {
            const r = await j('/api/fs/list?path=' + encodeURIComponent(path || ''));
            S.browse = { ...S.browse, path: r.path, parent: r.parent, entries: r.parent === null ? r.entries : r.entries };
            S.i = 0; render();
        } catch (err) { toast(err.message); }
    }
    async function scanNow() {
        S.busy = true; render();
        try { const r = await j('/api/import/scan', 'POST'); toast(r.added ? `${r.added} new file(s) found` : 'Nothing new'); }
        catch (err) { toast(err.message); }
        S.busy = false; S.tab = 'review'; await load();
    }

    // ----- title editing: a small on-screen keyboard (X stays "send to trash"; RT or E opens this) -----
    const KB_ROWS = [
        '1234567890'.split('').map(c => ({ t: 'char', ch: c })),
        'qwertyuiop'.split('').map(c => ({ t: 'char', ch: c })),
        'asdfghjkl'.split('').map(c => ({ t: 'char', ch: c })),
        [...'zxcvbnm.-\':'.split('').map(c => ({ t: 'char', ch: c })), { t: 'del', label: '⌫' }],
        [{ t: 'shift', label: 'Shift' }, { t: 'space', label: 'Space' }, { t: 'clear', label: 'Clear' }, { t: 'cancel', label: 'Cancel' }, { t: 'ok', label: 'OK' }]
    ];
    const KB_MAX = 80;
    const editField = c => c.guess.kind === 'episode' ? 'show' : (c.guess.kind === 'archive' ? null : 'title');
    function openKb() {
        const r = S.rows[S.i];
        if (!r || !r.c) return;
        const field = editField(r.c);
        if (!field) return toast('Archives are named when they are unpacked');
        S.kb = { id: r.c.id, field, text: r.c.guess[field] || '', shift: true, r: 1, c: 0 };
        renderKb();
    }
    function renderKb() {
        let k = document.getElementById('imp-kb');
        if (!S.kb) { if (k) k.remove(); return; }
        if (!k) { k = tx('div', 'imp-kb'); k.id = 'imp-kb'; el.querySelector('.imp-panel').appendChild(k); }
        k.textContent = '';
        k.appendChild(tx('div', 'imp-kb-text', S.kb.text + '▏'));
        KB_ROWS.forEach((row, ri) => {
            const rowEl = tx('div', 'imp-kb-row');
            row.forEach((key, ci) => {
                const label = key.t === 'char' ? (S.kb.shift ? key.ch.toUpperCase() : key.ch) : key.label;
                const keyEl = tx('div', 'imp-kb-key' + (ri === S.kb.r && ci === S.kb.c ? ' sel' : ''), label);
                keyEl.onclick = () => { S.kb.r = ri; S.kb.c = ci; kbPress(); };
                rowEl.appendChild(keyEl);
            });
            k.appendChild(rowEl);
        });
        k.appendChild(tx('div', 'imp-kb-hint', 'D-pad: move · A: type · X: delete · Y: shift · Start: save · B: cancel'));
    }
    async function kbSave() {
        const kb = S.kb, text = kb.text.trim();
        if (!text) return toast('Type a name first');
        S.kb = null; renderKb();
        try { await j('/api/import/review/decide', 'POST', { id: kb.id, patch: { [kb.field]: text } }); } catch (err) { toast(err.message); }
        await load();
    }
    function kbPress() {
        const kb = S.kb, key = KB_ROWS[kb.r][kb.c];
        if (key.t === 'char') { if (kb.text.length < KB_MAX) kb.text += kb.shift ? key.ch.toUpperCase() : key.ch; kb.shift = false; }
        else if (key.t === 'space') { if (kb.text.length < KB_MAX) kb.text += ' '; }
        else if (key.t === 'del') kb.text = kb.text.slice(0, -1);
        else if (key.t === 'clear') kb.text = '';
        else if (key.t === 'shift') kb.shift = !kb.shift;
        else if (key.t === 'cancel') { S.kb = null; return renderKb(); }
        else if (key.t === 'ok') return kbSave();
        renderKb();
    }
    function kbAct(btn) {
        const kb = S.kb;
        if (btn === 'a') return kbPress();
        if (btn === 'b') { S.kb = null; return renderKb(); }
        if (btn === 'x') { kb.text = kb.text.slice(0, -1); return renderKb(); }
        if (btn === 'y') { kb.shift = !kb.shift; return renderKb(); }
        if (btn === 'start') return kbSave();
        const dr = btn === 'down' ? 1 : btn === 'up' ? -1 : 0, dc = btn === 'right' ? 1 : btn === 'left' ? -1 : 0;
        if (dr) { kb.r = (kb.r + dr + KB_ROWS.length) % KB_ROWS.length; kb.c = Math.min(kb.c, KB_ROWS[kb.r].length - 1); }
        if (dc) kb.c = (kb.c + dc + KB_ROWS[kb.r].length) % KB_ROWS[kb.r].length;
        renderKb();
    }

    const CAT_CYCLE = CATS.map(c => c[0]);
    async function act(btn) {
        const r = S.rows[S.i];
        if (S.browse) {
            if (btn === 'a' && r && r.dir) return browseTo(r.dir.path);
            if (btn === 'b') { if (S.browse.parent !== null && S.browse.path) return browseTo(S.browse.parent); if (S.browse.mode !== 'watch') return api.close(); return closeBrowse(); }
            if (btn === 'x' && S.browse.path) return chooseFolder(S.browse.path);
            return;
        }
        if (btn === 'b') return api.close();
        if (btn === 'lb' || btn === 'rb') { const i = TABS.findIndex(t => t[0] === S.tab); S.tab = TABS[(i + (btn === 'rb' ? 1 : TABS.length - 1)) % TABS.length][0]; S.i = 0; return load(); }
        if (S.tab === 'review') {
            if (btn === 'start') {
                if (!S.data || !S.data.counts.ready) return toast('Nothing is marked to move');
                await j('/api/import/review/commit', 'POST', {});
                toast('Moving files…'); startPoll(); return;
            }
            if (!r || !r.c) return;
            const c = r.c;
            let patch = null;
            if (btn === 'a') patch = c.duplicateOf != null ? { decision: c.decision === 'skip' ? 'trash' : 'skip' } : { decision: c.decision === 'move' ? 'skip' : (c.dest ? 'move' : null) };
            else if (btn === 'x') patch = { decision: c.decision === 'trash' ? 'skip' : 'trash' };
            else if (btn === 'y') {
                const cur = CAT_CYCLE.indexOf(c.guess.categoryId);
                const next = CAT_CYCLE[(cur + 1) % CAT_CYCLE.length];
                patch = { categoryId: next };
                if ((next === 'movies' || next === 'series') && c.guess.kind === 'game') patch.title = c.guess.title || '';
            }
            if (patch) { try { await j('/api/import/review/decide', 'POST', { id: c.id, patch }); } catch (err) { toast(err.message); } await load(); if (patch.categoryId && !c.dest) { /* may need a decision next */ } }
            return;
        }
        if (S.tab === 'folders') {
            if (btn === 'y') return scanNow();
            if (btn === 'x' && r && r.folder) { await j('/api/import/watched/remove', 'POST', { id: r.folder.id }); return load(); }
            if (btn === 'a' && r && r.add) { S.browse = { mode: 'watch', path: '', parent: null, entries: [] }; return browseTo(''); }
            return;
        }
        if (S.tab === 'recent' && btn === 'a' && r && r.recent) {
            try { await j('/api/import/undo', 'POST', { job: r.recent.job }); toast('Put back'); } catch (err) { toast(err.message); }
            return load();
        }
    }
    async function chooseFolder(path) {
        const mode = S.browse.mode;
        try {
            if (mode === 'media') { await j('/api/settings', 'POST', { mediaDir: path }); toast('Movies and shows folder saved'); if (window.refreshSettings) refreshSettings(); }
            else if (mode === 'roms') { await j('/api/settings', 'POST', { romsDir: path }); toast('ROMs folder saved'); if (window.refreshSettings) refreshSettings(); }
            else { await j('/api/import/watched/add', 'POST', { path }); toast('Watching that folder'); }
        } catch (err) { return toast(err.message); }
        closeBrowse();
        if (mode === 'media' || mode === 'roms') return api.close();
        S.tab = 'folders'; await load(); scanNow();
    }
    function closeBrowse() { S.browse = null; S.i = 0; render(); }
    function startPoll() {
        clearInterval(S.poll);
        S.poll = setInterval(async () => {
            await load();
            if (S.data && !S.data.progress) { clearInterval(S.poll); if (typeof loadGames === 'function') loadGames(); }
        }, 1500);
    }

    const api = {
        get open() { return S.open; },
        async show(opts = {}) {
            S.open = true; el.classList.add('open');
            S.i = 0; S.browse = null;
            // Settings -> Change folder (with a controller, or outside the app): just the folder browser, for that setting
            const pick = opts.pickFolder || (opts.pickMedia ? 'media' : null);
            if (pick) { S.tab = 'folders'; S.browse = { mode: pick, path: '', parent: null, entries: [] }; render(); return browseTo(''); }
            // Settings -> Import…: the import screen on its Watched folders tab (LB / RB for Review and Recent imports)
            if (opts.tab) { S.tab = TABS.some(t => t[0] === opts.tab) ? opts.tab : 'review'; render(); return load(); }
            S.tab = 'review'; render();
            fetch('/api/process-roms', { method: 'POST' }).catch(() => {});      // archives already in the ROMs folder, as before
            scanNow();
        },
        close() { S.open = false; S.kb = null; renderKb(); clearInterval(S.poll); el.classList.remove('open'); if (typeof loadGames === 'function') loadGames(); },
        // gamepad frame; returns ms to wait before the next input, or 0
        pad(p) {
            if (S.kb) {
                for (const [k, wait] of [['a', 250], ['b', 350], ['x', 200], ['y', 250], ['start', 400]]) if (p[k]) { kbAct(k); return wait; }
                for (const k of ['up', 'down', 'left', 'right']) if (p[k]) { kbAct(k); return 0; }
                return 0;
            }
            const rt = (p.rtv || 0) >= (S.rt ? 0.25 : 0.5);     // right trigger edge (half a pull): edit the title
            const rtEdge = rt && !S.rt; S.rt = rt;
            if (rtEdge && S.tab === 'review' && !S.browse) { openKb(); return 300; }
            const map = [['a', 250], ['b', 350], ['x', 250], ['y', 250], ['lb', 200], ['rb', 200], ['start', 400]];
            for (const [k, wait] of map) if (p[k]) { act(k); return wait; }
            if (p.down || p.up) { move(p.down ? 1 : -1); return 0; }
            return 0;
        },
        key(e) {
            if (S.kb) {
                const km = { Escape: 'b', Enter: 'start', ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
                if (km[e.key]) { kbAct(km[e.key]); return true; }
                if (e.key === 'Backspace') { S.kb.text = S.kb.text.slice(0, -1); renderKb(); return true; }
                if (e.key.length === 1 && S.kb.text.length < KB_MAX) { S.kb.text += e.key; renderKb(); return true; }
                return true;
            }
            if ((e.key === 'e' || e.key === 'E') && S.tab === 'review' && !S.browse) { openKb(); return true; }
            const m = { Escape: 'b', Enter: 'a', ' ': 'a', ArrowDown: 'd', ArrowUp: 'u', '[': 'lb', ']': 'rb' };
            const k = m[e.key]; if (!k) return false;
            if (k === 'd') move(1); else if (k === 'u') move(-1); else act(k);
            return true;
        }
    };
    function move(d) {
        let n = S.i + d;
        while (n >= 0 && n < S.rows.length && S.rows[n].head) n += d;
        if (n >= 0 && n < S.rows.length) { S.i = n; render(); }
    }
    window.ImportUI = api;
})();
