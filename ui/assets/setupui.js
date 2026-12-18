// First-run setup screen: a short checklist (games folder, controllers, emulators, install). Controller-only:
// D-pad moves, A runs the highlighted step, Start or B finishes. Shown once on a fresh install, reachable from Settings -> System.
(function () {
    const css = `
    #setup-overlay{z-index:61}
    #setup-overlay .setup-panel{width:min(900px,94vw);max-height:90vh;display:flex;flex-direction:column}
    .setup-list{overflow:auto;flex:1;min-height:160px}
    .setup-row{display:flex;gap:12px;align-items:center;padding:10px 12px;border-radius:10px;border:2px solid transparent;cursor:pointer}
    .setup-row.sel{border-color:currentColor;background:rgba(127,127,127,.15)}
    .setup-row .mark{width:26px;height:26px;border-radius:50%;border:2px solid currentColor;flex:none;text-align:center;line-height:22px;font-weight:900}
    .setup-row .main{flex:1;min-width:0}
    .setup-row .t{font-weight:700}
    .setup-row .s{font-size:13px;opacity:.75}
    .setup-row .tag{font-size:12px;font-weight:700;padding:2px 10px;border-radius:999px;border:1px solid currentColor;flex:none}
    .setup-foot{margin-top:10px;font-size:13px;opacity:.85;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}`;
    const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
    const el = document.createElement('div');
    el.className = 'overlay'; el.id = 'setup-overlay';
    el.innerHTML = `<div class="panel setup-panel"><div class="wiihead"><div class="eyebrow" style="font-size:12px;font-weight:800;letter-spacing:.14em;text-transform:uppercase">Welcome</div><h2>Set up the menu</h2></div>
        <div class="setup-list" id="setup-list"></div><div class="setup-foot"><span id="setup-hint">D-pad: move · A: do this step · Start: finish · B: close</span><span id="setup-status"></span></div></div>`;
    document.body.appendChild(el);
    Hints.bind(document.getElementById('setup-hint'), k => api.pad({ [k]: true }));

    const S = { open: false, i: 0, items: [], busy: '', timer: null };
    const j = async (url, method = 'GET') => {
        const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.message || data.error || `HTTP ${r.status}`);
        return data;
    };
    const toast = m => { if (typeof showToast === 'function') showToast(m); };
    const mk = (cls, text) => { const e = document.createElement('div'); e.className = cls; if (text != null) e.textContent = text; return e; };

    function render() {
        const root = document.getElementById('setup-list'); root.textContent = '';
        S.items.forEach((it, idx) => {
            const row = mk('setup-row' + (idx === S.i ? ' sel' : ''));
            row.onclick = () => { S.i = idx; run(); };
            row.appendChild(mk('mark', it.state === 'ok' ? '✓' : it.state === 'todo' ? '!' : 'i'));
            const main = mk('main'); main.appendChild(mk('t', it.title)); main.appendChild(mk('s', it.detail)); row.appendChild(main);
            if (it.action) row.appendChild(mk('tag', it.action.label));
            root.appendChild(row);
            if (idx === S.i) row.scrollIntoView({ block: 'nearest' });
        });
        document.getElementById('setup-status').textContent = S.busy;
    }
    async function load() {
        try { const d = await j('/api/setup'); S.items = d.items; } catch (err) { toast(err.message); }
        if (S.i >= S.items.length) S.i = 0;
        render();
    }
    async function run() {
        const it = S.items[S.i];
        if (!it || !it.action) return;
        const a = it.action;
        try {
            if (a.url) { window.open(a.url, '_blank'); return; }
            if (a.id === 'emulator') {
                await j(`/api/emulators/${a.emulator}/install`, 'POST');
                S.busy = `Installing ${it.title}…`; render(); poll(); return;
            }
            if (a.id === 'ffmpeg') {
                const job = await j('/api/video/ffmpeg/install', 'POST');
                S.busy = 'Downloading ffmpeg…'; render();
                const t = setInterval(async () => { try { const x = await j(`/api/jobs/${job.id}`); if (x.state !== 'running') { clearInterval(t); S.busy = ''; await load(); if (x.state === 'error') toast((x.lines || []).slice(-1)[0] || 'Download failed'); } } catch { clearInterval(t); S.busy = ''; render(); } }, 1500);
                return;
            }
            const d = await j(`/api/setup/${a.id}`, 'POST'); S.items = d.items;
            if (a.id === 'appimage') toast('Installed. Start it from your applications menu next time.');
        } catch (err) { toast(err.message === 'flatpak_missing' ? 'Install flatpak first' : err.message); }
        render();
    }
    function poll() {
        clearInterval(S.timer);
        let n = 0;
        S.timer = setInterval(async () => {
            await load();
            const it = S.items.find(x => x.id.startsWith('emulator:') && x.state === 'todo');
            if (++n > 120 || !S.busy) { clearInterval(S.timer); S.busy = ''; render(); return; }
            // stop when everything the user asked for is installed or two minutes passed
            if (!it) { clearInterval(S.timer); S.busy = ''; render(); }
        }, 2500);
    }
    const api = {
        get open() { return S.open; },
        async show() { S.open = true; S.i = 0; el.classList.add('open'); await load(); },
        async finish() { api.close(); try { await j('/api/setup/done', 'POST'); } catch { /* shown again next time */ } },
        // Closing by any route (B, Escape, Start, clicking outside) counts as finished, so it is not shown again at every start
        close() { S.open = false; clearInterval(S.timer); el.classList.remove('open'); },
        pad(p) {
            if (p.start) { api.finish(); return 400; }
            if (p.b) { api.finish(); return 350; }
            if (p.a) { run(); return 300; }
            if (p.down || p.up) { const n = S.i + (p.down ? 1 : -1); if (n >= 0 && n < S.items.length) { S.i = n; render(); } return 0; }
            return 0;
        },
        key(e) {
            const m = { Escape: () => api.finish(), Enter: () => run(), ' ': () => run(), ArrowDown: () => api.pad({ down: true }), ArrowUp: () => api.pad({ up: true }) };
            if (!m[e.key]) return false; m[e.key](); return true;
        }
    };
    el.addEventListener('click', e => { if (e.target === el) api.finish(); });
    window.SetupUI = api;
    // A fresh packaged install shows the setup once
    window.addEventListener('load', () => setTimeout(async () => {
        try { const d = await j('/api/setup'); if (d.packaged && !d.done) api.show(); } catch { /* not now */ }
    }, 2500));
})();
