// My devices (S5): members of this person's device group, add a device (QR or 8-digit code), confirm the 6-digit
// check, remove / leave. Everything works with a controller: D-pad moves, A acts, B goes back, Y switches QR/code.
(function () {
    const css = `
    #dev-overlay{z-index:60}
    #dev-overlay .dev-panel{width:min(900px,96vw);max-height:90vh;display:flex;flex-direction:column;position:relative}
    .dev-list{overflow:auto;flex:1;min-height:180px}
    .dev-head{font-size:12px;font-weight:800;letter-spacing:.12em;text-transform:uppercase;opacity:.65;margin:12px 4px 4px}
    .dev-row{display:flex;gap:12px;align-items:center;padding:9px 12px;border-radius:10px;border:2px solid transparent;cursor:pointer}
    .dev-row.sel{border-color:currentColor;background:rgba(127,127,127,.15)}
    .dev-row:hover{background:rgba(58,180,242,.14)}   /* colour only: rows never change size on hover */
    .dev-row .main{flex:1;min-width:0}
    .dev-row .t{font-weight:700}
    .dev-row .s{font-size:13px;opacity:.7}
    .dev-row .tag{font-size:12px;font-weight:700;padding:2px 9px;border-radius:999px;border:1px solid currentColor;flex:none}
    .dev-foot{margin-top:10px;font-size:13px;opacity:.85}
    .dev-center{display:flex;flex-direction:column;align-items:center;gap:10px;padding:14px;text-align:center}
    .dev-qr{width:360px;height:360px;background:#fff;padding:16px;border-radius:8px;box-sizing:border-box}
    .dev-big{font-size:64px;font-weight:900;letter-spacing:.12em;font-variant-numeric:tabular-nums}
    .dev-label{font-size:22px;font-weight:800}
    .dev-msg{padding:20px;text-align:center;opacity:.8}
    .dev-kb{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;background:rgba(0,0,0,.55);z-index:3;border-radius:inherit}
    .dev-kb-text{min-width:60%;max-width:90%;padding:10px 16px;border-radius:10px;background:#fff;color:#123;font-size:24px;font-weight:700;min-height:34px;word-break:break-all}
    .dev-kb-row{display:flex;gap:6px}
    .dev-kb-key{min-width:46px;padding:9px 8px;text-align:center;border-radius:8px;background:#eef2f6;color:#123;font-weight:800;border:2px solid transparent;cursor:pointer}
    .dev-kb-key.sel{border-color:#2a7de1;background:#fff}
    .dev-kb-hint{color:#fff;font-size:13px;opacity:.9}`;
    const sty = document.createElement('style'); sty.textContent = css; document.head.appendChild(sty);

    const el = document.createElement('div');
    el.className = 'overlay'; el.id = 'dev-overlay';
    el.innerHTML = `<div class="panel dev-panel"><div class="wiihead"><div class="eyebrow" style="font-size:12px;font-weight:800;letter-spacing:.14em;text-transform:uppercase">Settings</div><h2 id="dev-title">My devices</h2></div>
        <div class="dev-list" id="dev-body"></div><div class="dev-foot" id="dev-hint"></div></div>`;
    document.body.appendChild(el);
    el.addEventListener('click', e => { if (e.target === el) api.close(); });
    const panel = el.querySelector('.dev-panel');
    const body = el.querySelector('#dev-body');
    Hints.bind(el.querySelector('#dev-hint'), k => api.pad({ [k]: true }));

    const S = { open: false, st: null, i: 0, rows: [], view: 'main', menu: null, kb: null, lan: [], peers: {}, net: null, busy: false, since: 0, polling: false, err: null, lanTimer: null };
    const j = async (url, method = 'GET', data) => {
        const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: data ? JSON.stringify(data) : undefined });
        const out = await r.json().catch(() => ({}));
        if (!r.ok) { const e = new Error(out.message || out.error || `HTTP ${r.status}`); e.code = out.error; e.status = r.status; throw e; }
        return out;
    };
    const toast = m => { if (typeof showToast === 'function') showToast(m); };
    const tx = (t, cls, text) => { const e = document.createElement(t); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
    const hhmm = ms => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const PLAT = { linux: 'Linux', win32: 'Windows', windows: 'Windows', darwin: 'Mac', android: 'Android', ios: 'iPhone' };

    // ---- data -----------------------------------------------------------------------------------------------
    async function load(peek) {
        try { S.st = await j('/api/devices/status' + (peek ? '?peek=1' : '')); S.err = null; }
        catch (e) { S.err = e.message; S.st = null; }
        if (S.st && S.st.running && S.st.group && S.st.group.inGroup) {
            try { S.peers = Object.fromEntries((await j('/api/devices/peers')).map(p => [p.deviceId, p])); } catch { S.peers = {}; }
            try { S.net = await j('/api/devices/settings'); } catch { S.net = null; }
        }
        if (S.open) render();
        return S.st;
    }
    const pairOf = () => (S.st && S.st.pair) || null;
    const sasPhase = p => p && (p.phase === 'sas' || p.phase === 'confirmed-here');

    async function pollEvents() {
        if (S.polling) return;
        S.polling = true;
        let fails = 0;
        while (S.polling) {
            try {
                const r = await j(`/api/devices/events?since=${S.since}`);
                fails = 0;
                S.since = r.seq;
                let refresh = false;
                for (const ev of r.events) {
                    if (ev.event === 'group.added' && ev.data && ev.data.device) {
                        const d = ev.data;
                        // netd sends `by` as a device id: show the adder's name from the member list when known
                        const members = (S.st && S.st.group && S.st.group.members) || [];
                        const byId = typeof d.by === 'string' ? d.by : (d.by && d.by.deviceId);
                        const me = S.st && S.st.identity && S.st.identity.deviceId;
                        const byName = byId && byId === me ? 'this device' : ((members.find(m => m.deviceId === byId) || {}).name || (d.by && d.by.name) || 'a device');
                        toast(`${d.device.name || 'A device'} was added by ${byName} at ${hhmm(d.at || Date.now())}. Not you? Open My devices to remove it`);
                    }
                    if (/^vault\./.test(ev.event) && window.KeysUI) KeysUI.onVaultEvent(ev.event, ev.data);
                    if (ev.event === 'group.removed' && ev.data && ev.data.me) toast('This device was removed from My devices');
                    if (/^(pair\.state|group\.|netd\.state)/.test(ev.event)) refresh = true;
                }
                if (refresh) await load(!S.open);
            } catch (e) {
                if (++fails > 3) { S.polling = false; break; }
                await new Promise(r => setTimeout(r, 2000 * fails));
            }
        }
    }
    function startPolling() { if (!S.polling) pollEvents(); }

    // ---- rows -----------------------------------------------------------------------------------------------
    function buildRows() {
        const st = S.st, rows = [];
        if (S.err || !st) return rows;
        if (!st.running || st.locked) return rows;
        const g = st.group;
        if (g && g.inGroup) {
            rows.push({ head: g.groupName || 'My devices' });
            for (const m of g.members) rows.push({ member: m, self: m.deviceId === (g.me && g.me.deviceId || g.me)});
            if (S.net) {
                rows.push({ head: 'Away from home' });
                const rl = S.net.relays;
                rows.push({ act: 'relays', t: 'Relay servers: ' + (rl === 'off' ? 'off' : rl === 'default' ? 'n0 public relays' : 'your own'), s: rl === 'off' ? 'Devices connect directly (same network, or Tailscale). A: use n0 public relays' : 'A: turn relays off (direct connections and Tailscale only)' });
                rows.push({ act: 'addrs', t: 'Addresses of my other devices', s: (S.net.manualAddrs || []).join(', ') || 'None. Add a Tailscale address like 100.64.0.5' });
                rows.push({ act: 'pause', t: 'Pause downloads while a game runs: ' + (S.net.pauseWhilePlaying ? 'on' : 'off'), s: 'A: change' });
            }
            rows.push({ head: 'Manage' });
            rows.push({ act: 'add-code', t: 'Add a device', s: 'Enter the 8-digit code shown on the new device' });
            rows.push({ act: 'rename', t: 'Rename this device', s: (st.identity && st.identity.profile && st.identity.profile.name) || '' });
            rows.push({ act: 'leave', t: 'Leave My devices', s: 'This device stops syncing and forgets the group' });
        } else {
            rows.push({ act: 'start', t: 'Start My devices', s: 'Make a private group of your own devices' });
            rows.push({ act: 'join', t: 'Add this device to my devices', s: 'Show a code or QR on this device, then confirm on one you already own' });
        }
        return rows;
    }

    // ---- render ---------------------------------------------------------------------------------------------
    function render() {
        body.textContent = '';
        const hint = el.querySelector('#dev-hint');
        const title = el.querySelector('#dev-title');
        title.textContent = 'My devices';
        const p = pairOf();
        if (S.menu) return renderMenu(hint);
        if (S.err) { body.appendChild(tx('div', 'dev-msg', S.err)); hint.textContent = 'B: close'; return renderKb(); }
        if (S.st && !S.st.running) {
            const why = { missing: 'The device network helper (emu-netd) is not installed in this copy.', disabled: 'The device network is switched off.' }[S.st.unavailableReason] || 'The device network helper is not running.';
            body.appendChild(tx('div', 'dev-msg', why));
            hint.textContent = 'B: close'; return renderKb();
        }
        if (S.st && S.st.locked) {
            body.appendChild(tx('div', 'dev-msg', 'This device\'s identity is locked: the desktop keyring did not give the key. Unlock the keyring and restart the menu.'));
            hint.textContent = 'B: close'; return renderKb();
        }
        if (!S.st) { body.appendChild(tx('div', 'dev-msg', 'Loading…')); return; }
        if (sasPhase(p)) return renderSas(p, hint);
        if (S.view === 'new' && p && p.role === 'new') return renderNew(p, hint);
        if (S.view === 'code') return renderLan(hint);
        if (S.view === 'joining') return renderJoining(p, hint);
        if (p && p.phase === 'failed' && S.view !== 'main') {
            body.appendChild(tx('div', 'dev-msg', p.message || 'That did not work.'));
            hint.textContent = 'A: back · B: back'; return renderKb();
        }
        S.rows = buildRows();
        if (S.i >= S.rows.length) S.i = Math.max(0, S.rows.length - 1);
        while (S.rows[S.i] && S.rows[S.i].head) S.i++;
        S.rows.forEach((r, idx) => {
            if (r.head) return body.appendChild(tx('div', 'dev-head', r.head));
            const row = tx('div', 'dev-row' + (idx === S.i ? ' sel' : ''));
            const main = tx('div', 'main');
            if (r.member) {
                const m = r.member;
                main.appendChild(tx('div', 't', m.name || 'Device'));
                const pr = S.peers[m.deviceId];
                const link = r.self ? '' : !pr ? '' : pr.online ? ` · online${pr.path === 'direct' ? ', direct' : pr.path === 'relay' ? ', via relay' : ''}${pr.rttMs != null ? ` ${Math.round(pr.rttMs)} ms` : ''}` : ` · offline${pr.lastSeenAt ? ', last seen ' + new Date(pr.lastSeenAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''}`;
                main.appendChild(tx('div', 's', `${PLAT[m.platform] || m.platform || ''} · ${m.kind || ''}${link}`));
                row.appendChild(main);
                if (r.self) row.appendChild(tx('span', 'tag', 'This device'));
            } else {
                main.appendChild(tx('div', 't', r.t));
                if (r.s) main.appendChild(tx('div', 's', r.s));
                row.appendChild(main);
            }
            row.onclick = () => { S.i = idx; act('a'); };
            body.appendChild(row);
        });
        hint.textContent = 'A: choose · B: close';
        renderKb();
    }
    function renderMenu(hint) {
        const m = S.menu;
        body.appendChild(tx('div', 'dev-head', m.title));
        m.options.forEach((o, idx) => {
            const row = tx('div', 'dev-row' + (idx === m.i ? ' sel' : ''));
            const main = tx('div', 'main'); main.appendChild(tx('div', 't', o.label)); row.appendChild(main);
            row.onclick = () => { m.i = idx; act('a'); };
            body.appendChild(row);
        });
        hint.textContent = 'A: choose · B: cancel';
    }
    function renderNew(p, hint) {
        const c = tx('div', 'dev-center');
        if (p.phase === 'busy') { c.appendChild(tx('div', 'dev-label', 'Connecting…')); body.appendChild(c); hint.textContent = 'B: cancel'; return; }
        if (p.phase === 'expired' || p.phase === 'cancelled' || p.phase === 'failed' || p.phase === 'locked-out') {
            c.appendChild(tx('div', 'dev-label', p.phase === 'locked-out' ? 'Too many wrong codes. Try again later.' : (p.message || (p.phase === 'expired' ? 'The code expired.' : 'Cancelled.'))));
            body.appendChild(c); hint.textContent = 'A: back · B: back'; return;
        }
        if (p.phase === 'done') { c.appendChild(tx('div', 'dev-label', 'This device is now in My devices.')); body.appendChild(c); hint.textContent = 'A: done · B: done'; return; }
        c.appendChild(tx('div', null, 'On a device that is already in My devices, choose Add a device' + (p.mode === 'qr' ? ' and scan this picture' : ' and type this code') + '.'));
        if (p.mode === 'qr' && p.qrSvg) {
            const img = document.createElement('img'); img.className = 'dev-qr'; img.alt = 'Pairing QR code';
            img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(p.qrSvg);
            c.appendChild(img);
        } else if (p.mode === 'code' && p.code) {
            c.appendChild(tx('div', 'dev-big', p.code.replace(/(\d{4})(\d{4})/, '$1 $2')));
        } else c.appendChild(tx('div', 'dev-label', 'Waiting…'));
        if (p.label) c.appendChild(tx('div', 'dev-label', p.label));
        if (p.expiresAt) c.appendChild(tx('div', 's', `Expires in ${Math.max(0, Math.round((p.expiresAt - Date.now()) / 1000))} s`));
        body.appendChild(c);
        hint.textContent = (p.mode === 'qr' ? 'Y: use a code instead' : 'Y: use a QR picture instead') + ' · B: cancel';
    }
    // After the code is typed on a device that is already in My devices: show what is happening, never a silent list.
    const JOIN_END = ['done', 'expired', 'cancelled', 'failed', 'locked-out'];
    function renderJoining(p, hint) {
        const c = tx('div', 'dev-center');
        const end = p && JOIN_END.includes(p.phase);
        let msg = 'Connecting to the new device…';
        if (p && p.phase === 'done') msg = 'The new device was added to My devices.';
        else if (p && p.phase === 'locked-out') msg = 'Too many wrong codes. Try again later.';
        else if (end) msg = p.message || (p.phase === 'expired' ? 'The code expired. Ask the new device for a new one.' : 'That did not work. Check the code and try again.');
        c.appendChild(tx('div', 'dev-label', msg));
        body.appendChild(c);
        hint.textContent = end ? 'A: back · B: back' : 'B: cancel';
    }
    function renderLan(hint) {
        body.appendChild(tx('div', 'dev-head', 'New devices showing a code nearby'));
        if (!S.lan.length) body.appendChild(tx('div', 'dev-msg', 'Looking… On the new device choose Add this device to my devices and Use a code.'));
        S.lan.forEach((s, idx) => {
            const row = tx('div', 'dev-row' + (idx === S.i ? ' sel' : ''));
            const main = tx('div', 'main');
            main.appendChild(tx('div', 't', s.name || 'New device'));
            main.appendChild(tx('div', 's', `${PLAT[s.platform] || s.platform || ''}${s.label ? ' · ' + s.label : ''}`));
            row.appendChild(main);
            row.onclick = () => { S.i = idx; act('a'); };
            body.appendChild(row);
        });
        hint.textContent = 'A: pick · B: back';
        renderKb();
    }
    function renderSas(p, hint) {
        const c = tx('div', 'dev-center');
        c.appendChild(tx('div', null, `Does the other device${p.peer && p.peer.name ? ' (' + p.peer.name + ')' : ''} show this same number?`));
        c.appendChild(tx('div', 'dev-big', p.sas || ''));
        c.appendChild(tx('div', 's', p.phase === 'confirmed-here' ? 'Waiting for the other device to confirm…' : 'If it differs, cancel: someone else may be trying to join.'));
        body.appendChild(c);
        hint.textContent = p.phase === 'confirmed-here' ? 'B: cancel' : 'A: they match · B: cancel';
    }

    // ---- on-screen keyboard (name entry, 8-digit code) ------------------------------------------------------
    const KB_FULL = [
        '1234567890'.split('').map(c => ({ t: 'char', ch: c })),
        'qwertyuiop'.split('').map(c => ({ t: 'char', ch: c })),
        'asdfghjkl'.split('').map(c => ({ t: 'char', ch: c })),
        [...'zxcvbnm.-:'.split('').map(c => ({ t: 'char', ch: c })), { t: 'del', label: '⌫' }],
        [{ t: 'shift', label: 'Shift' }, { t: 'space', label: 'Space' }, { t: 'cancel', label: 'Cancel' }, { t: 'ok', label: 'OK' }]
    ];
    const KB_DIGITS = [
        '123'.split('').map(c => ({ t: 'char', ch: c })), '456'.split('').map(c => ({ t: 'char', ch: c })),
        '789'.split('').map(c => ({ t: 'char', ch: c })),
        [{ t: 'del', label: '⌫' }, { t: 'char', ch: '0' }, { t: 'ok', label: 'OK' }]
    ];
    const kbRows = () => (S.kb && S.kb.digits ? KB_DIGITS : KB_FULL);
    function openKb(opts) { S.kb = { text: opts.text || '', max: opts.max || 40, digits: !!opts.digits, hint: opts.hint || '', done: opts.done, shift: !opts.digits && !opts.text, r: 0, c: 0 }; renderKb(); }
    function renderKb() {
        let k = panel.querySelector('#dev-kb');
        if (!S.kb) { if (k) k.remove(); return; }
        if (!k) { k = tx('div', 'dev-kb'); k.id = 'dev-kb'; panel.appendChild(k); }
        k.textContent = '';
        if (S.kb.hint) k.appendChild(tx('div', 'dev-kb-hint', S.kb.hint));
        k.appendChild(tx('div', 'dev-kb-text', S.kb.text + '▏'));
        kbRows().forEach((row, ri) => {
            const rowEl = tx('div', 'dev-kb-row');
            row.forEach((key, ci) => {
                const label = key.t === 'char' ? (S.kb.shift ? key.ch.toUpperCase() : key.ch) : key.label;
                const ke = tx('div', 'dev-kb-key' + (ri === S.kb.r && ci === S.kb.c ? ' sel' : ''), label);
                ke.onclick = () => { S.kb.r = ri; S.kb.c = ci; kbPress(); };
                rowEl.appendChild(ke);
            });
            k.appendChild(rowEl);
        });
        k.appendChild(tx('div', 'dev-kb-hint', 'D-pad: move · A: type · X: delete · Start: OK · B: cancel'));
    }
    function kbPress() {
        const kb = S.kb, key = kbRows()[kb.r][kb.c];
        if (key.t === 'char') { if (kb.text.length < kb.max) kb.text += kb.shift ? key.ch.toUpperCase() : key.ch; kb.shift = false; }
        else if (key.t === 'space') { if (kb.text.length < kb.max) kb.text += ' '; }
        else if (key.t === 'del') kb.text = kb.text.slice(0, -1);
        else if (key.t === 'shift') kb.shift = !kb.shift;
        else if (key.t === 'cancel') { S.kb = null; return renderKb(); }
        else if (key.t === 'ok') return kbDone();
        renderKb();
    }
    function kbDone() { const kb = S.kb; S.kb = null; renderKb(); if (kb.done) kb.done(kb.text.trim()); }
    function kbAct(btn) {
        const kb = S.kb, rows = kbRows();
        if (btn === 'a') return kbPress();
        if (btn === 'b') { S.kb = null; return renderKb(); }
        if (btn === 'x') { kb.text = kb.text.slice(0, -1); return renderKb(); }
        if (btn === 'y' && !kb.digits) { kb.shift = !kb.shift; return renderKb(); }
        if (btn === 'start') return kbDone();
        const dr = btn === 'down' ? 1 : btn === 'up' ? -1 : 0, dc = btn === 'right' ? 1 : btn === 'left' ? -1 : 0;
        if (dr) { kb.r = (kb.r + dr + rows.length) % rows.length; kb.c = Math.min(kb.c, rows[kb.r].length - 1); }
        if (dc) kb.c = (kb.c + dc + rows[kb.r].length) % rows[kb.r].length;
        renderKb();
    }

    // ---- actions --------------------------------------------------------------------------------------------
    const fail = e => { toast(e.message || 'That did not work'); return null; };
    const post = (url, data) => j(url, 'POST', data || {}).catch(fail);
    const ask = (title, options) => { S.menu = { title, options, i: options.length - 1 }; render(); };   // last option (cancel) is the default
    const closeMenu = () => { S.menu = null; render(); };

    async function startPairing(mode) {
        const r = await post('/api/devices/pair/start', { mode });
        if (!r) return;
        S.view = 'new'; await load(); startPolling();
    }
    async function cancelPairing() { await post('/api/devices/pair/cancel'); S.view = 'main'; S.lan = []; clearInterval(S.lanTimer); await load(); }
    async function refreshLan() {
        try { S.lan = await j('/api/devices/pair/lan'); } catch { S.lan = []; }
        if (S.open && S.view === 'code' && !S.kb) render();
    }
    function removeFlow(m) {
        ask(`Remove ${m.name || 'this device'}?`, [
            { label: 'Remove it', fn: async () => { closeMenu(); await post('/api/devices/remove', { deviceId: m.deviceId }); await load(); } },
            { label: 'It was lost or stolen…', fn: () => ask('When did you last have it?', [
                { label: 'Today', since: 864e5 }, { label: 'This week', since: 7 * 864e5 }, { label: 'Earlier', since: Infinity },
                { label: 'Cancel', fn: closeMenu }
            ].map(o => o.fn ? o : { label: o.label, fn: () => lostFlow(m, o.since) })) },
            { label: 'Cancel', fn: closeMenu }
        ]);
    }
    async function lostFlow(m, sinceMs) {
        closeMenu();
        let added = [];
        try { added = await j(`/api/devices/added-by/${encodeURIComponent(m.deviceId)}`); } catch { /* none */ }
        const cutoff = Math.max(0, Date.now() - sinceMs);
        const doomed = added.filter(a => a.at >= cutoff && a.deviceId !== (S.st.group.me && S.st.group.me.deviceId || S.st.group.me));
        // One remove with a cutoff: everything the lost device did from then on (devices it added, removes, renames) is undone.
        const cutoffHlc = `${String(Math.floor(cutoff)).padStart(13, '0')}.0000.${m.deviceId}`;
        if (!await post('/api/devices/remove', { deviceId: m.deviceId, cutoffHlc })) return load();
        toast(doomed.length ? `Removed it and ${doomed.length} device${doomed.length > 1 ? 's' : ''} it added since then` : 'Removed it');
        await load();
    }

    async function act(btn) {
        if (S.menu) {
            const m = S.menu;
            if (btn === 'b') return closeMenu();
            if (btn === 'a') return m.options[m.i].fn();
            if (btn === 'up' || btn === 'down') { m.i = (m.i + (btn === 'down' ? 1 : -1) + m.options.length) % m.options.length; render(); }
            return;
        }
        const p = pairOf();
        if (sasPhase(p)) {
            if (btn === 'a' && p.phase === 'sas') { await post('/api/devices/pair/decide', { accept: true }); return load(); }
            if (btn === 'b') { await post('/api/devices/pair/decide', { accept: false }); S.view = 'main'; return load(); }
            return;
        }
        if (S.view === 'new') {
            const done = p && ['done', 'expired', 'cancelled', 'failed', 'locked-out'].includes(p.phase);
            if (btn === 'b' || (btn === 'a' && done)) { if (done) { S.view = 'main'; return load(); } return cancelPairing(); }
            if (btn === 'y' && p && !done && p.phase === 'waiting') { await post('/api/devices/pair/cancel'); return startPairing(p.mode === 'qr' ? 'code' : 'qr'); }
            return;
        }
        if (S.view === 'joining') {
            const end = p && ['done', 'expired', 'cancelled', 'failed', 'locked-out'].includes(p.phase);
            if (btn === 'b' || (btn === 'a' && end)) {
                if (!end) await post('/api/devices/pair/cancel');
                S.view = 'main'; return load();
            }
            return;
        }
        if (S.view === 'code') {
            if (btn === 'b') { S.view = 'main'; clearInterval(S.lanTimer); S.i = 0; return render(); }
            if (btn === 'up' || btn === 'down') { if (S.lan.length) { S.i = (S.i + (btn === 'down' ? 1 : -1) + S.lan.length) % S.lan.length; render(); } return; }
            if (btn === 'a' && S.lan[S.i]) {
                const s = S.lan[S.i];
                openKb({ digits: true, max: 8, hint: `Code shown on ${s.name || 'the new device'}`, done: async code => {
                    if (code.length !== 8) return toast('The code has 8 digits');
                    const r = await post('/api/devices/pair/code', { sessionId: s.sessionId, code });
                    if (r) { S.view = 'joining'; S.joinStarted = Date.now(); clearInterval(S.lanTimer); await load(); startPolling(); }
                } });
            }
            return;
        }
        if (p && p.phase === 'failed' && S.view !== 'main') { S.view = 'main'; return load(); }
        if (btn === 'b') return api.close();
        if (btn === 'up' || btn === 'down') return move(btn === 'down' ? 1 : -1);
        if (btn !== 'a') return;
        const r = S.rows[S.i];
        if (!r) return;
        if (r.act === 'start') { if (await post('/api/devices/group', { groupName: 'My devices' })) { toast('My devices started'); await load(); startPolling(); } }
        else if (r.act === 'join') ask('How do you want to add this device?', [
            { label: 'Show a QR picture', fn: () => { closeMenu(); startPairing('qr'); } },
            { label: 'Show an 8-digit code', fn: () => { closeMenu(); startPairing('code'); } },
            { label: 'Cancel', fn: closeMenu }
        ]);
        else if (r.act === 'add-code') { S.view = 'code'; S.i = 0; S.lan = []; refreshLan(); clearInterval(S.lanTimer); S.lanTimer = setInterval(refreshLan, 2000); render(); }
        else if (r.act === 'relays') { await post('/api/devices/settings', { relays: S.net.relays === 'off' ? 'default' : 'off' }); await load(); }
        else if (r.act === 'pause') { await post('/api/devices/settings', { pauseWhilePlaying: !S.net.pauseWhilePlaying }); await load(); }
        else if (r.act === 'addrs') openKb({ text: (S.net.manualAddrs || []).join(' '), max: 200, hint: 'Addresses separated by spaces (ip or ip:port)', done: async text => {
            const list = text.split(/[\s,]+/).filter(Boolean);
            if (await post('/api/devices/settings', { manualAddrs: list })) { await load(); toast('Saved'); }
        } });
        else if (r.act === 'rename') openKb({ text: r.s, max: 40, hint: 'Name for this device', done: async name => { if (name) { await post('/api/devices/profile', { name }); await load(); } } });
        else if (r.act === 'leave') ask('Leave My devices?', [
            { label: 'Leave: this device stops syncing and forgets the group', fn: async () => { closeMenu(); await post('/api/devices/leave'); await load(); } },
            { label: 'Cancel', fn: closeMenu }
        ]);
        else if (r.member && !r.self) removeFlow(r.member);
    }
    function move(d) {
        let n = S.i + d;
        while (n >= 0 && n < S.rows.length && S.rows[n].head) n += d;
        if (n >= 0 && n < S.rows.length) { S.i = n; render(); }
    }

    const api = {
        get open() { return S.open; },
        async show() {
            S.open = true; S.view = 'main'; S.i = 0; S.menu = null; S.kb = null; el.classList.add('open');
            render();
            await load();
            if (S.st && S.st.running) startPolling();
        },
        close() { S.open = false; S.kb = null; S.menu = null; clearInterval(S.lanTimer); renderKb(); el.classList.remove('open'); },
        // background: toasts for new devices without the screen being open (does not start netd on a device with no identity)
        async watch() { const st = await load(true); if (st && st.running) startPolling(); },
        pad(p) {
            if (S.kb) {
                for (const [k, wait] of [['a', 250], ['b', 350], ['x', 200], ['y', 250], ['start', 400]]) if (p[k]) { kbAct(k); return wait; }
                for (const k of ['up', 'down', 'left', 'right']) if (p[k]) { kbAct(k); return 0; }
                return 0;
            }
            for (const [k, wait] of [['a', 250], ['b', 350], ['y', 250]]) if (p[k]) { act(k); return wait; }
            if (p.down || p.up) { act(p.down ? 'down' : 'up'); return 0; }
            return 0;
        },
        key(e) {
            if (S.kb) {
                const km = { Escape: 'b', Enter: 'start', ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
                if (km[e.key]) { kbAct(km[e.key]); return true; }
                if (e.key === 'Backspace') { S.kb.text = S.kb.text.slice(0, -1); renderKb(); return true; }
                if (e.key.length === 1 && S.kb.text.length < S.kb.max && (!S.kb.digits || /\d/.test(e.key))) { S.kb.text += e.key; renderKb(); return true; }
                return true;
            }
            const m = { Escape: 'b', Enter: 'a', ' ': 'a', ArrowDown: 'down', ArrowUp: 'up', y: 'y', Y: 'y' };
            const k = m[e.key]; if (!k) return false;
            act(k);
            return true;
        }
    };
    window.DevicesUI = api;
})();
