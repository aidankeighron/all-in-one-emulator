// Switch keys and firmware: what Ryujinx has, add from a folder, install firmware, get them from my other devices.
// Controller: D-pad moves, A acts, B goes back. Key values are never shown: names, counts and sizes only.
(function () {
    const css = `
    #keys-overlay{z-index:60}
    #keys-overlay .keys-panel{width:min(900px,96vw);max-height:90vh;display:flex;flex-direction:column;position:relative}
    .keys-list{overflow:auto;flex:1;min-height:200px}
    .keys-head{font-size:12px;font-weight:800;letter-spacing:.12em;text-transform:uppercase;opacity:.65;margin:12px 4px 4px}
    .keys-row{padding:9px 12px;border-radius:10px;border:2px solid transparent;cursor:pointer}
    .keys-row.sel{border-color:currentColor;background:rgba(127,127,127,.15)}
    .keys-row .t{font-weight:700}.keys-row .s{font-size:13px;opacity:.75}
    .keys-row.warn .s{color:#c0392b;opacity:1}
    .keys-foot{margin-top:10px;font-size:13px;opacity:.85}
    .keys-msg{padding:14px;text-align:center;opacity:.85}
    .keys-kb{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;background:rgba(0,0,0,.55);z-index:3;border-radius:inherit}
    .keys-kb-text{min-width:60%;max-width:90%;padding:10px 16px;border-radius:10px;background:#fff;color:#123;font-size:24px;font-weight:700;min-height:34px}
    .keys-kb-row{display:flex;gap:6px}
    .keys-kb-key{min-width:46px;padding:9px 8px;text-align:center;border-radius:8px;background:#eef2f6;color:#123;font-weight:800;border:2px solid transparent;cursor:pointer}
    .keys-kb-key.sel{border-color:#2a7de1;background:#fff}
    .keys-kb-hint{color:#fff;font-size:13px;opacity:.9}`;
    const sty = document.createElement('style'); sty.textContent = css; document.head.appendChild(sty);
    const el = document.createElement('div');
    el.className = 'overlay'; el.id = 'keys-overlay';
    el.innerHTML = `<div class="panel keys-panel"><div class="wiihead"><div class="eyebrow" style="font-size:12px;font-weight:800;letter-spacing:.14em;text-transform:uppercase">Switch</div><h2 id="keys-title">Keys and firmware</h2></div>
        <div class="keys-list" id="keys-body"></div><div class="keys-foot" id="keys-hint"></div></div>`;
    document.body.appendChild(el);
    el.addEventListener('click', e => { if (e.target === el) api.close(); });
    const panel = el.querySelector('.keys-panel'), body = el.querySelector('#keys-body'), hint = el.querySelector('#keys-hint');
    Hints.bind(hint, k => api.pad({ [k]: true }));

    const S = { open: false, st: null, i: 0, rows: [], view: 'main', browse: null, found: [], remote: [], kb: null, busy: '', ask: null };
    const tx = (t, cls, text) => { const e = document.createElement(t); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
    const toast = m => { if (typeof showToast === 'function') showToast(m); };
    const j = async (url, method = 'GET', data) => {
        const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: data ? JSON.stringify(data) : undefined });
        const out = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(out.message || out.error || `HTTP ${r.status}`);
        return out;
    };
    const mb = n => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`;

    async function load() {
        try { S.st = await j('/api/keys/status'); } catch (e) { S.st = null; toast(e.message); }
        if (S.open) render();
    }

    function statusRows() {
        const st = S.st, rows = [];
        if (!st) return rows;
        const p = st.prodKeys;
        rows.push({ head: 'This device' });
        rows.push({ info: true, warn: !p.present || (p.check && !p.check.ok), t: 'prod.keys', s: !p.present ? 'Missing' : p.check && p.check.ok ? `Present${p.check.maxGeneration != null ? ` · key generation ${p.check.maxGeneration}` : ''}${p.where === 'home-switch' ? ' · in ~/.switch' : ''}` : 'Present but incomplete' });
        rows.push({ info: true, t: 'title.keys', s: st.titleKeys.present ? 'Present' : 'Not added (only some games need it)' });
        const f = st.firmware;
        rows.push({ info: true, warn: !f.present, t: 'Firmware', s: f.present ? `Installed · ${f.ncaCount} files${f.version ? ` · version ${f.version}${f.versionSource === 'label' ? ' (as you named it)' : ''}` : ''}` : 'Not installed' });
        for (const m of st.messages) rows.push({ info: true, warn: true, t: '', s: m.text });
        if (st.lastLogProblem) rows.push({ info: true, warn: true, t: 'Last game', s: `Ryujinx reported: ${st.lastLogProblem.code.replace(/_/g, ' ').toLowerCase()}${st.lastLogProblem.name ? ` (${st.lastLogProblem.name})` : ''}` });
        return rows;
    }
    function buildRows() {
        const rows = statusRows();
        rows.push({ head: 'Add' });
        rows.push({ act: 'folder', t: 'Add from a folder', s: 'Find prod.keys, title.keys and firmware on this computer' });
        if (S.st && S.st.vault && S.st.vault.available) {
            rows.push({ act: 'remote', t: 'Get from my devices', s: 'Keys and firmware another of your devices already has' });
            rows.push({ act: 'ask', t: 'Ask me before sending keys: ' + (S.st.vault.askBeforeSending ? 'on' : 'off'), s: 'When on, a device of yours must be approved here before it receives keys' });
        }
        return rows;
    }

    function render() {
        body.textContent = '';
        panel.querySelector('#keys-title').textContent = 'Keys and firmware';
        if (S.busy) { body.appendChild(tx('div', 'keys-msg', S.busy)); hint.textContent = ''; return renderKb(); }
        if (S.ask) return renderAsk();
        if (S.view === 'browse') return renderBrowse();
        if (S.view === 'found') return renderList('Found in this folder', S.found.map(f => ({ f, t: f.name, s: foundLine(f) })), 'A: use it · B: back');
        if (S.view === 'remote') return renderList('Offered by my devices', S.remote, 'A: get it · B: back');
        S.rows = buildRows();
        if (!S.rows[S.i] || S.rows[S.i].head || S.rows[S.i].info) S.i = Math.max(0, S.rows.findIndex(r => r.act));
        S.rows.forEach((r, idx) => {
            if (r.head) return body.appendChild(tx('div', 'keys-head', r.head));
            const row = tx('div', 'keys-row' + (idx === S.i ? ' sel' : '') + (r.warn ? ' warn' : ''));
            if (r.t) row.appendChild(tx('div', 't', r.t));
            if (r.s) row.appendChild(tx('div', 's', r.s));
            if (r.act) row.onclick = () => { S.i = idx; act('a'); };
            body.appendChild(row);
        });
        hint.textContent = 'A: choose · B: close';
        renderKb();
    }
    const foundLine = f => f.kind === 'firmware' ? `Firmware · ${f.ncaCount} files${f.size ? ' · ' + mb(f.size) : ''}` : `${f.kind}.keys · ${f.check && f.check.ok ? 'looks complete' : f.check && f.check.problem === 'incomplete' ? 'incomplete (missing ' + (f.check.missing[0] || 'keys') + ')' : 'not a keys file'}`;
    function renderList(title, items, h) {
        body.appendChild(tx('div', 'keys-head', title));
        if (!items.length) body.appendChild(tx('div', 'keys-msg', 'Nothing here.'));
        items.forEach((it, idx) => {
            const row = tx('div', 'keys-row' + (idx === S.i ? ' sel' : ''));
            row.appendChild(tx('div', 't', it.t)); row.appendChild(tx('div', 's', it.s));
            row.onclick = () => { S.i = idx; act('a'); };
            body.appendChild(row);
        });
        hint.textContent = h;
    }
    function renderBrowse() {
        const b = S.browse;
        body.appendChild(tx('div', 'keys-head', b.path ? b.path : 'Choose a folder'));
        b.entries.forEach((e, idx) => {
            const row = tx('div', 'keys-row' + (idx === S.i ? ' sel' : ''));
            row.appendChild(tx('div', 't', e.name));
            row.onclick = () => { S.i = idx; act('a'); };
            body.appendChild(row);
        });
        hint.textContent = 'A: open · X: look for keys and firmware here · B: up / back';
    }
    function renderAsk() {
        const a = S.ask;
        body.appendChild(tx('div', 'keys-msg', `${a.name || 'One of your devices'} wants ${a.label || 'keys'}. Send it?`));
        hint.textContent = 'A: send · B: not now';
    }

    // ---- small keyboard (firmware label) ----
    const KB = ['1234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm.-'].map(r => r.split('').map(c => ({ t: 'c', ch: c })));
    KB[3].push({ t: 'del', label: '⌫' });
    KB.push([{ t: 'space', label: 'Space' }, { t: 'skip', label: 'Skip' }, { t: 'ok', label: 'OK' }]);
    function openKb(opts) { S.kb = { text: opts.text || '', hint: opts.hint, done: opts.done, r: 0, c: 0 }; renderKb(); }
    function renderKb() {
        let k = panel.querySelector('#keys-kb');
        if (!S.kb) { if (k) k.remove(); return; }
        if (!k) { k = tx('div', 'keys-kb'); k.id = 'keys-kb'; panel.appendChild(k); }
        k.textContent = '';
        k.appendChild(tx('div', 'keys-kb-hint', S.kb.hint));
        k.appendChild(tx('div', 'keys-kb-text', S.kb.text + '▏'));
        KB.forEach((row, ri) => { const re = tx('div', 'keys-kb-row'); row.forEach((key, ci) => { const ke = tx('div', 'keys-kb-key' + (ri === S.kb.r && ci === S.kb.c ? ' sel' : ''), key.t === 'c' ? key.ch : key.label); ke.onclick = () => { S.kb.r = ri; S.kb.c = ci; kbPress(); }; re.appendChild(ke); }); k.appendChild(re); });
        k.appendChild(tx('div', 'keys-kb-hint', 'D-pad: move · A: type · X: delete · Start: OK · B: skip'));
    }
    function kbPress() {
        const kb = S.kb, key = KB[kb.r][kb.c];
        if (key.t === 'c') { if (kb.text.length < 30) kb.text += key.ch; } else if (key.t === 'space') { if (kb.text.length < 30) kb.text += ' '; }
        else if (key.t === 'del') kb.text = kb.text.slice(0, -1);
        else if (key.t === 'skip') { S.kb = null; renderKb(); return kb.done(''); }
        else if (key.t === 'ok') { S.kb = null; renderKb(); return kb.done(kb.text.trim()); }
        renderKb();
    }
    function kbAct(btn) {
        const kb = S.kb;
        if (btn === 'a') return kbPress();
        if (btn === 'b') { S.kb = null; renderKb(); return kb.done(''); }
        if (btn === 'x') { kb.text = kb.text.slice(0, -1); return renderKb(); }
        if (btn === 'start') { S.kb = null; renderKb(); return kb.done(kb.text.trim()); }
        const dr = btn === 'down' ? 1 : btn === 'up' ? -1 : 0, dc = btn === 'right' ? 1 : btn === 'left' ? -1 : 0;
        if (dr) { kb.r = (kb.r + dr + KB.length) % KB.length; kb.c = Math.min(kb.c, KB[kb.r].length - 1); }
        if (dc) kb.c = (kb.c + dc + KB[kb.r].length) % KB[kb.r].length;
        renderKb();
    }

    // ---- actions ----
    async function browseTo(p) {
        try { const r = await j('/api/fs/list?path=' + encodeURIComponent(p || '')); S.browse = { path: r.path, parent: r.parent, entries: r.entries }; S.i = 0; render(); }
        catch (e) { toast(e.message); }
    }
    async function scanHere() {
        S.busy = 'Looking…'; render();
        try { S.found = (await j('/api/keys/scan', 'POST', { dir: S.browse.path })).found; } catch (e) { toast(e.message); S.found = []; }
        S.busy = ''; S.view = 'found'; S.i = 0; render();
    }
    async function useFound(f) {
        if (f.kind === 'firmware') {
            return openKb({ text: (/\d+\.\d+(\.\d+)?/.exec(f.name) || [''])[0], hint: 'Firmware version (optional, so it can be shown later)', done: async label => {
                S.busy = 'Installing firmware… this takes a moment.'; render();
                try { const r = await j('/api/keys/firmware/install', 'POST', { path: f.path, label }); toast(`Firmware installed (${r.ncaCount} files)`); } catch (e) { toast(e.message); }
                S.busy = ''; S.view = 'main'; await load();
            } });
        }
        try {
            await j('/api/keys/import', 'POST', { path: f.path, type: f.kind, label: f.name });
            toast(f.kind === 'title' ? 'title.keys added' : 'prod.keys added');
        } catch (e) { toast(e.message); }
        S.view = 'main'; await load();
    }
    async function act(btn) {
        if (S.ask) {
            const a = S.ask; S.ask = null;
            try { await j('/api/keys/vault/answer', 'POST', { requestId: a.requestId, allow: btn === 'a' }); } catch (e) { toast(e.message); }
            return render();
        }
        if (S.busy) return;
        if (S.view === 'browse') {
            const b = S.browse;
            if (btn === 'b') { if (b.parent !== null && b.path) return browseTo(b.parent); S.view = 'main'; S.i = 0; return render(); }
            if (btn === 'x' && b.path) return scanHere();
            if (btn === 'a' && b.entries[S.i]) return browseTo(b.entries[S.i].path);
            if (btn === 'up' || btn === 'down') { if (b.entries.length) { S.i = (S.i + (btn === 'down' ? 1 : -1) + b.entries.length) % b.entries.length; render(); } }
            return;
        }
        if (S.view === 'found' || S.view === 'remote') {
            const list = S.view === 'found' ? S.found : S.remote;
            if (btn === 'b') { S.view = S.view === 'found' ? 'browse' : 'main'; S.i = 0; return render(); }
            if (btn === 'up' || btn === 'down') { if (list.length) { S.i = (S.i + (btn === 'down' ? 1 : -1) + list.length) % list.length; render(); } return; }
            if (btn === 'a' && list[S.i]) return S.view === 'found' ? useFound(list[S.i]) : getRemote(list[S.i]);
            return;
        }
        if (btn === 'b') return api.close();
        if (btn === 'up' || btn === 'down') {
            const idxs = S.rows.map((r, i) => (r.act ? i : -1)).filter(i => i >= 0);
            const at = idxs.indexOf(S.i);
            S.i = idxs[(at + (btn === 'down' ? 1 : -1) + idxs.length) % idxs.length]; return render();
        }
        const r = S.rows[S.i];
        if (btn !== 'a' || !r) return;
        if (r.act === 'folder') { S.view = 'browse'; return browseTo(''); }
        if (r.act === 'remote') return loadRemote();
        if (r.act === 'ask') { try { await j('/api/keys/settings', 'POST', { askBeforeSending: !S.st.vault.askBeforeSending }); } catch (e) { toast(e.message); } return load(); }
    }
    async function loadRemote() {
        S.busy = 'Asking your devices…'; render();
        S.remote = [];
        try {
            const peers = (await j('/api/devices/peers')).filter(p => p.online);
            for (const p of peers) {
                try { const o = await j(`/api/keys/vault/remote/${encodeURIComponent(p.deviceId)}`); for (const e of o.entries || []) S.remote.push({ t: `${e.label || e.type}`, s: `${p.name} · ${e.type}${e.size ? ' · ' + mb(e.size) : ''}`, deviceId: p.deviceId, entryId: e.entryId, type: e.type }); } catch { /* that device has none or is busy */ }
            }
        } catch (e) { toast(e.message); }
        S.busy = ''; S.view = 'remote'; S.i = 0; render();
    }
    async function getRemote(it) {
        S.busy = `Getting ${it.t} from ${it.s.split(' · ')[0]}…`; render();
        try { await j('/api/keys/vault/request', 'POST', { deviceId: it.deviceId, entryId: it.entryId }); toast(`${it.t} received`); } catch (e) { toast(e.message); }
        S.busy = ''; S.view = 'main'; await load();
    }

    const api = {
        get open() { return S.open; },
        async show() { S.open = true; S.view = 'main'; S.i = 0; S.busy = ''; el.classList.add('open'); render(); await load(); },
        close() { S.open = false; S.kb = null; renderKb(); el.classList.remove('open'); },
        // netd events relayed by the page: vault.ask { requestId, name, entry }, vault.sent, vault.received
        onVaultEvent(ev, data) {
            if (ev === 'vault.ask' && data) { S.ask = { requestId: data.requestId, name: data.name, label: data.entry && data.entry.label }; if (!S.open) api.show(); else render(); }
            if (ev === 'vault.sent') toast(`Sent ${data.label || 'keys'} to ${data.to || 'a device'}`);
            if (ev === 'vault.received') { toast(`Received ${data.label || 'keys'} from ${data.from || 'a device'}`); if (S.open) load(); }
        },
        pad(p) {
            if (S.kb) {
                for (const [k, wait] of [['a', 250], ['b', 350], ['x', 200], ['start', 400]]) if (p[k]) { kbAct(k); return wait; }
                for (const k of ['up', 'down', 'left', 'right']) if (p[k]) { kbAct(k); return 0; }
                return 0;
            }
            for (const [k, wait] of [['a', 250], ['b', 350], ['x', 250]]) if (p[k]) { act(k); return wait; }
            if (p.down || p.up) { act(p.down ? 'down' : 'up'); return 0; }
            return 0;
        },
        key(e) {
            if (S.kb) {
                const km = { Escape: 'b', Enter: 'start', ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
                if (km[e.key]) { kbAct(km[e.key]); return true; }
                if (e.key === 'Backspace') { S.kb.text = S.kb.text.slice(0, -1); renderKb(); return true; }
                if (e.key.length === 1 && /[0-9A-Za-z .-]/.test(e.key) && S.kb.text.length < 30) { S.kb.text += e.key; renderKb(); return true; }
                return true;
            }
            const m = { Escape: 'b', Enter: 'a', ' ': 'a', ArrowDown: 'down', ArrowUp: 'up', x: 'x', X: 'x' };
            const k = m[e.key]; if (!k) return false;
            act(k); return true;
        }
    };
    window.KeysUI = api;
})();
