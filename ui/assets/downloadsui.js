// Downloads: files being fetched from my other devices. Controller: D-pad moves, A = watch tonight (front of the queue) /
// retry, X = cancel, Y = clear finished, B = close.
(function () {
    const css = `
    #dls-overlay{z-index:60}
    #dls-overlay .dls-panel{width:min(900px,96vw);max-height:90vh;display:flex;flex-direction:column}
    .dls-list{overflow:auto;flex:1;min-height:160px}
    .dls-row{padding:10px 12px;border-radius:10px;border:2px solid transparent}
    .dls-row.sel{border-color:currentColor;background:rgba(127,127,127,.15)}
    .dls-row .t{font-weight:700}
    .dls-row .s{font-size:13px;opacity:.75}
    .dls-bar{height:8px;border-radius:4px;background:rgba(127,127,127,.3);margin-top:6px;overflow:hidden}
    .dls-bar > i{display:block;height:100%;background:currentColor;opacity:.85}
    .dls-foot{margin-top:10px;font-size:13px;opacity:.85}
    .dls-empty{padding:30px;text-align:center;opacity:.7}`;
    const sty = document.createElement('style'); sty.textContent = css; document.head.appendChild(sty);
    const el = document.createElement('div');
    el.className = 'overlay'; el.id = 'dls-overlay';
    el.innerHTML = `<div class="panel dls-panel"><div class="wiihead"><div class="eyebrow" style="font-size:12px;font-weight:800;letter-spacing:.14em;text-transform:uppercase">My devices</div><h2>Downloads</h2></div>
        <div class="dls-list" id="dls-body"></div><div class="dls-foot" id="dls-hint"></div></div>`;
    document.body.appendChild(el);
    el.addEventListener('click', e => { if (e.target === el) api.close(); });
    const body = el.querySelector('#dls-body'), hint = el.querySelector('#dls-hint');
    Hints.bind(hint, k => api.pad({ [k]: true }));
    const S = { open: false, jobs: [], i: 0, timer: null };
    const tx = (t, cls, text) => { const e = document.createElement(t); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
    const j = async (url, method = 'GET', data) => {
        const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: data ? JSON.stringify(data) : undefined });
        const out = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(out.message || out.error || `HTTP ${r.status}`);
        return out;
    };
    const toast = m => { if (typeof showToast === 'function') showToast(m); };
    const gb = n => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`;
    const speed = b => b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB/s` : b > 0 ? `${Math.round(b / 1e3)} KB/s` : '';
    const STATE = { queued: 'Waiting', active: 'Downloading', done: 'Done', failed: 'Failed', cancelled: 'Cancelled' };

    async function load() {
        try { S.jobs = (await j('/api/downloads')).jobs.slice().reverse(); } catch { S.jobs = []; }
        // netd reports progress through the page only when asked; keep what the server has
        if (S.i >= S.jobs.length) S.i = Math.max(0, S.jobs.length - 1);
        if (S.open) render();
    }
    function render() {
        body.textContent = '';
        if (!S.jobs.length) body.appendChild(tx('div', 'dls-empty', 'Nothing is downloading. Choose a game or movie that is on one of your other devices.'));
        S.jobs.forEach((d, idx) => {
            const row = tx('div', 'dls-row' + (idx === S.i ? ' sel' : ''));
            row.appendChild(tx('div', 't', d.title || 'File'));
            const pct = d.size ? Math.min(100, Math.round((d.received || 0) / d.size * 100)) : 0;
            let line = STATE[d.state] || d.state;
            if (d.state === 'active') line += ` · ${pct}% of ${gb(d.size)}${speed(d.bytesPerSec) ? ' · ' + speed(d.bytesPerSec) : ''}${d.netState === 'paused' ? ' · waiting for the game to end' : ''}`;
            else if (d.state === 'failed') line += `: ${d.error || ''}`;
            else if (d.state === 'done' && d.note) line += ` · ${d.note}`;
            row.appendChild(tx('div', 's', line));
            if (d.state === 'active') { const bar = tx('div', 'dls-bar'); const i = document.createElement('i'); i.style.width = pct + '%'; bar.appendChild(i); row.appendChild(bar); }
            row.onclick = () => { S.i = idx; render(); };
            body.appendChild(row);
        });
        hint.textContent = 'A: watch tonight (first) / retry · X: cancel · Y: clear finished · B: close';
    }
    async function act(btn) {
        if (btn === 'b') return api.close();
        if (btn === 'up' || btn === 'down') { if (S.jobs.length) { S.i = (S.i + (btn === 'down' ? 1 : -1) + S.jobs.length) % S.jobs.length; render(); } return; }
        const d = S.jobs[S.i];
        try {
            if (btn === 'y') await j('/api/downloads/clear', 'POST', {});
            else if (d && btn === 'a') { if (d.state === 'failed') await j('/api/downloads/retry', 'POST', { id: d.id }); else await j('/api/downloads/front', 'POST', { id: d.id }); }
            else if (d && btn === 'x') await j('/api/downloads/cancel', 'POST', { id: d.id });
        } catch (e) { toast(e.message); }
        await load();
    }
    const api = {
        get open() { return S.open; },
        async show() { S.open = true; S.i = 0; el.classList.add('open'); render(); await load(); clearInterval(S.timer); S.timer = setInterval(load, 1500); },
        close() { S.open = false; clearInterval(S.timer); el.classList.remove('open'); if (typeof loadGames === 'function') loadGames(); },
        pad(p) {
            for (const [k, wait] of [['a', 250], ['b', 350], ['x', 250], ['y', 250]]) if (p[k]) { act(k); return wait; }
            if (p.down || p.up) { act(p.down ? 'down' : 'up'); return 0; }
            return 0;
        },
        key(e) {
            const m = { Escape: 'b', Enter: 'a', ' ': 'a', ArrowDown: 'down', ArrowUp: 'up', x: 'x', X: 'x', y: 'y', Y: 'y' };
            const k = m[e.key]; if (!k) return false;
            act(k); return true;
        }
    };
    window.DownloadsUI = api;
})();
