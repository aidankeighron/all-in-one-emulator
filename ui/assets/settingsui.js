// Settings, rebuilt for a controller: 8 big tiles -> short pages of big rows -> a few sub-pages.
// Every row calls the same functions the old six-tab Settings called (they live in index.html's script) and reads the
// same state; the old screen's elements stay in the page, hidden, because those functions still write into them.
// Pure helpers are exported for node:test (module.exports); the screen itself needs the page (window.SettingsUI).
(function (root) {
    'use strict';

    // ---- pure helpers ----
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    const round2 = v => Math.round(v * 100) / 100;
    const focusable = r => !['head', 'note', 'info', 'pre'].includes(r.k);
    // The next focusable index from i, dir -1 / +1, stopping at the ends
    function nextFocus(rows, i, dir) {
        const idx = rows.map((r, n) => (focusable(r) ? n : -1)).filter(n => n >= 0);
        if (!idx.length) return -1;
        const at = idx.indexOf(i);
        if (at < 0) return idx[0];
        return idx[clamp(at + dir, 0, idx.length - 1)];
    }
    // One step along the track's grid: from a value between marks, the next mark that way
    function stepSlider(row, d) {
        const n = row.v / row.step, eps = 1e-6;
        const k = d > 0 ? Math.floor(n + eps) + 1 : Math.ceil(n - eps) - 1;
        return clamp(round2(k * row.step), row.min, row.max);
    }
    function sliderFromFraction(row, p) { return clamp(round2(Math.round((row.min + clamp(p, 0, 1) * (row.max - row.min)) / row.step) * row.step), row.min, row.max); }
    function stepChoice(row, d) { return (row.i + d + row.opts.length) % row.opts.length; }
    // The worst of some checks: fail > warn > unknown > ok (checks: [{status}])
    function worst(checks) {
        const rank = { fail: 3, warn: 2, unknown: 1, ok: 0 };
        let w = null;
        for (const c of checks) if (w === null || (rank[c.status] ?? 1) > (rank[w] ?? 1)) w = c.status;
        return w;
    }
    const pure = { focusable, nextFocus, stepSlider, sliderFromFraction, stepChoice, worst, clamp };
    if (typeof document === 'undefined') { if (typeof module !== 'undefined' && module.exports) module.exports = pure; return; }

    // ---- the screen ----
    const CATS = ['sound', 'display', 'controllers', 'games', 'movies', 'network', 'system', 'power'];
    const NAME = { sound: 'Sound', display: 'Display', controllers: 'Controllers', games: 'Games', movies: 'Movies & shows', network: 'Network', system: 'System', power: 'Power' };
    const PARENT = { keys: 'games', emulators: 'games', videochecks: 'movies', about: 'movies', netchecks: 'network', share: 'network', wifidetails: 'network', updatelog: 'system', kiosklogin: 'system' };
    const SUBNAME = { keys: 'Switch keys and firmware', emulators: 'Emulators', videochecks: 'Video checks', about: 'About movie data', netchecks: 'Network checks', share: 'Share games between computers', wifidetails: 'Wi-Fi details', updatelog: 'Update log', kiosklogin: 'Sign-in problems' };
    const ICON = {
        sound: '<path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>',
        display: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
        controllers: '<rect x="2" y="7" width="20" height="11" rx="5"/><path d="M7 11v4M5 13h4"/><circle cx="16" cy="12" r="1"/><circle cx="18.5" cy="14.5" r="1"/>',
        games: '<path d="M4 4h16v16H4z"/><path d="M8 4v8l4-2 4 2V4"/>',
        movies: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M8 4v5M16 4v5M10 13l5 3-5 3z"/>',
        network: '<path d="M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0"/><circle cx="12" cy="19.5" r="1"/><path d="M2 9a15 15 0 0 1 20 0"/>',
        system: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h0a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5h0a1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v0a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
        power: '<path d="M18.4 6.6a9 9 0 1 1-12.8 0M12 2v10"/>'
    };
    const FIX_IDS = { keys: ['keys', 'firmware'], video: ['ffmpeg', 'h264-encoder', 'video-decode', 'hdr'], net: ['netd', 'secrets', 'relay', 'peers', 'clock'] };
    const MARK = { ok: '✓', warn: '!', fail: '✗', unknown: '?' };
    const MARKCLS = { ok: 'ok', warn: 'warn', fail: 'no', unknown: 'unk' };

    const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const $ = id => document.getElementById(id);
    const T = id => { const e = $(id); return e ? e.textContent.trim() : ''; };       // text the old screen's code wrote
    const shown = id => { const e = $(id); return !!e && e.style.display !== 'none'; };
    const safe = (f, d) => { try { const v = f(); return v === undefined ? d : v; } catch { return d; } };
    const fixit = ids => safe(() => fixitData, []).filter(c => ids.includes(c.id));
    const fixWorst = ids => { const c = fixit(ids); return c.length ? worst(c) : null; };
    const fixText = (ids, okText, badText) => { const w = fixWorst(ids); return w === null ? '…' : w === 'ok' ? okText : badText; };

    let stack = ['home'], F = { i: 0, c: 0 }, dlg = null, visible = false, el = null, poll = null, lastHtml = '';
    const top = () => stack[stack.length - 1];
    const isWin = () => safe(() => sys.data.platform === 'win32', false);
    const hasSys = () => safe(() => !!sys.data, false);

    // ---- rows ----
    const tog = (label, desc, on, set, extra) => ({ k: 'toggle', label, desc, on, set, ...extra });
    const btns = (label, desc, list, extra) => ({ k: 'btns', label, desc, btns: list, ...extra });
    const B = (l, f, extra) => ({ l, f, ...extra });
    const link = (label, desc, extra) => ({ k: 'link', label, desc, ...extra });

    function emulatorRows() {
        const d = safe(() => settingsData, null);
        if (!d) return [{ k: 'note', text: 'Loading…' }];
        const rows = [];
        if (!d.flatpak && !d.manual) rows.push({ k: 'note', text: 'Needs Flatpak: run sudo apt install flatpak, then reopen the menu.' });
        if (d.manual) rows.push(btns('Emulators folder', 'Install, unzip into the emulators folder, or Locate the executable.', [B('Open folder', () => openFolder(d.emulatorsDir))]));
        for (const emu of d.emulators) {
            const job = T('progress-' + emu.id);
            const state = d.manual ? (emu.installed ? 'Found' : 'Not found') : (emu.installed ? 'Installed' : 'Not installed');
            const where = d.manual ? (emu.installed ? emu.path || '' : 'Not found yet') : emu.folders.join(', ');
            const list = [];
            if (emu.installed) list.push(B('Open', () => openEmulator(emu)));
            if (d.manual) {
                if (!emu.installed && emu.installable) list.push(B('Install', () => runEmulatorJob(emu, 'install')));
                if (emu.menuInstalled) list.push(B('Remove', () => runEmulatorJob(emu, 'uninstall')));
                if (!emu.installed && emu.download) list.push(B(emu.installable ? 'Website' : 'Download', () => openLink(emu.download)));
                list.push(B('Locate', () => locateEmulator(emu)));
            } else {
                list.push(B(emu.installed ? 'Remove' : 'Install', () => runEmulatorJob(emu, emu.installed ? 'uninstall' : 'install'), { dis: !d.flatpak }));
            }
            rows.push(btns(emu.name, `${state} · ${where}${job ? ' · ' + job : ''}`, list));
        }
        rows.push(tog('Smoother Switch games', 'Ryujinx keeps built shaders and uses spare memory to avoid pauses. Stutter in a new area fades as you play.', T('switch-tuning-button') !== 'Off', () => toggleSwitchTuning()));
        return rows;
    }

    function fixRows(ids) {
        const out = [];
        for (const c of fixit(ids)) {
            const mk = MARKCLS[c.status] || 'unk';
            if (c.fix) out.push(btns(c.title, c.message, [B(c.fix.label, () => fixitRun(c.fix.action, document.createElement('button')))], { mark: mk, markTxt: MARK[c.status] || '?' }));
            else out.push({ k: 'info', label: c.title, desc: c.message, mark: mk, markTxt: MARK[c.status] || '?' });
        }
        if (!out.length) out.push({ k: 'note', text: 'Checking…' });
        return out;
    }

    function updateRows() {
        const rows = [];
        const btnEl = $('update-button');
        const list = [];
        if (btnEl && btnEl.style.display !== 'none') list.push(B(T('update-button') || 'Check', () => sysUpdate(), { dis: btnEl.disabled, primary: btnEl.classList.contains('primary') }));
        rows.push(btns(T('update-name') || 'Updates', T('update-desc'), list));
        if (shown('update-job') && T('update-job')) rows.push({ k: 'pre', text: T('update-job') });
        if (shown('update-tools')) {
            const l = [];
            if (shown('update-hand')) l.push(B('Download by hand', () => updateByHand()));
            l.push(B('Show log', () => push('updatelog')), B('Copy log', () => updateCopyLog()));
            rows.push(btns('Update trouble?', T('update-tools-desc') || 'Look at the update log, or download the update yourself.', l));
        }
        return rows;
    }

    function kioskRows() {
        const rows = [];
        const k = safe(() => sys.data.kiosk, null);
        const b = $('kiosk-button');
        if (!hasSys()) return [btns('Kiosk mode', T('kiosk-desc') || 'Loading…', [])];
        const list = [];
        if (k && k.supported && b) list.push(B(T('kiosk-button') || 'Turn on', () => sysKiosk(), { dis: b.disabled }));
        rows.push(btns('Kiosk mode', T('kiosk-desc') + (k && !k.supported ? ' · ' + T('kiosk-state') : ''), list));
        if (shown('kiosk-job') && T('kiosk-job')) rows.push({ k: 'pre', text: T('kiosk-job') });
        const kd = safe(() => kioskData, null);
        if (kd && kd.c) {
            if (kd.c.encrypted) rows.push({ k: 'note', text: 'The encrypted disk still asks for its passphrase at start.' });
            kd.c.wifi.forEach((name, i) => rows.push(btns(`Wi-Fi “${name}”`, 'May not connect at start.', [B('Fix', () => kioskWifi(i))])));
            if (k && k.enabled && kd.login) rows.push(link('Sign-in problems?', 'Why the computer might still show the sign-in screen.', { to: 'kiosklogin' }));
        }
        return rows;
    }

    function loginRows() {
        const l = safe(() => kioskData.login, null);
        if (!l) return [{ k: 'note', text: 'Nothing to show.' }];
        const names = { gdm: 'GDM', lightdm: 'LightDM', sddm: 'SDDM' };
        const rows = [
            { k: 'info', label: 'Sign-in screen', desc: `${l.running ? names[l.running] : 'unknown'}${l.mismatch ? ` (set up: ${names[l.configured]})` : ''}` },
            { k: 'info', label: 'Automatic sign-in', desc: `${l.autologin ? 'on' : 'off'}${l.configured === 'gdm' ? ` · backup: ${l.timed ? 'on' : 'off'}` : ''}` }
        ];
        if (l.nvidia && l.wayland) rows.push({ k: 'info', label: 'NVIDIA + Wayland', desc: 'Try “Repair with Xorg”.' });
        if (l.ecryptfs) rows.push({ k: 'info', label: 'Encrypted home folder', desc: 'Automatic sign-in cannot work.' });
        if (l.log && l.log.length) rows.push({ k: 'pre', text: l.log.slice(-3).join('\n') });
        const list = [B('Repair', () => kioskRepair(false))];
        if (l.configured === 'gdm' && l.wayland) list.push(B('Repair with Xorg', () => kioskRepair(true)));
        rows.push(btns('Repair', 'Write the automatic sign-in again.', list));
        return rows;
    }

    const confirmRow = (label, ask, fn) => btns(label, '', [B(label, () => ask_(ask, fn))]);
    function ask_(msg, fn) { dlg = { msg, c: 1, yes: fn }; render(); }

    function shareRows() {
        const l = safe(() => libraryData, null);
        const rows = [
            btns('Share games between computers', 'A walkthrough of how to connect two computers.', [B('How it works', () => openGuide())]),
            { k: 'note', text: 'Legacy sharing (old). Replaced by My devices. Still works until a later update removes it.' },
            { k: 'head', label: 'Host · Share this computer' }
        ];
        if (!l) return [...rows, { k: 'note', text: 'Loading…' }];
        const sh = l.sharing;
        if (sh.enabled) rows.push(tog("Share this computer's games", T('share-status'), true, () => toggleShare()));
        else rows.push({ k: 'info', label: "Share this computer's games", desc: T('share-status') });
        if (sh.enabled) {
            const addr = (T('share-address') || '').split(/\s+/).filter(Boolean).join(' · ');
            rows.push({ k: 'info', label: 'Address', desc: addr || `Port ${sh.port}` });
            rows.push(btns('Access key', `${sh.key || ''}  ·  Enter both on the other computer.`, [B('New key', () => newShareKey())]));
        }
        rows.push({ k: 'head', label: 'Client · Get games from another PC' });
        const addrEl = $('remote-address'), keyEl = $('remote-key');
        rows.push(btns('Host address', '', [B(addrEl && addrEl.value ? addrEl.value : 'e.g. 192.168.1.20:8765', () => askText('Host address of the other computer', 'Host address', v => { addrEl.value = v; }, addrEl.value, false), { field: true, ph: !(addrEl && addrEl.value) }), B('Test', () => testRemote())]));
        rows.push(btns('Access key', '', [B(keyEl && keyEl.value ? '••••••••' : 'Access key', () => askText('Access key of the other computer', 'Access key', v => { keyEl.value = v; }, '', true), { field: true, ph: !(keyEl && keyEl.value) }), B('Save', () => saveRemote())]));
        if (T('remote-status')) rows.push({ k: 'info', label: 'Status', desc: T('remote-status') });
        return rows;
    }

    // The app's own on-screen keyboard (with physical typing and paste) for text fields
    function askText(text, title, apply, prefill, secret) {
        askPassword(text, null, { title, eyebrow: 'Settings', max: 512, submit: async v => { apply(v); setTimeout(refresh, 50); return true; } });
        if (prefill) pw.text = prefill;
        pw.show = !secret;
        pwRender();
    }

    const hold = () => safe(() => Number($('pause-hold').value), 1.5);
    const themeOpts = ['System', 'Light', 'Dark'];
    const lvl = k => safe(() => Sfx.settings[k], 0.5);
    const idle = () => safe(() => idleSetting, { action: 'off', minutes: 30 });
    const setIdle = patch => { const n = { ...idle(), ...patch }; renderIdle(n); Sfx.play('toggle'); saveApi('/api/settings', { idle: n }).then(r => { if (!r.ok) showToast(r.body.message || 'Could not save that'); }); };

    const PAGES = {
        sound: () => [
            tog('Menu sounds', T('sound-desc') || 'Built-in Wii-inspired audio', safe(() => Sfx.settings.enabled, true), () => toggleSound()),
            { k: 'slider', label: 'Effects volume', desc: 'Click, navigation, and launch sounds', v: lvl('sfxVolume'), min: 0, max: 1, step: 0.25, fmt: v => Math.round(v * 100) + '%', set: v => { saveSound({ sfxVolume: v }); Sfx.play('select'); } },
            { k: 'slider', label: 'Music volume', desc: 'Background menu ambiance', v: lvl('musicVolume'), min: 0, max: 1, step: 0.25, fmt: v => Math.round(v * 100) + '%', set: v => { saveSound({ musicVolume: v }); Sfx.play('toggle'); } }
        ],
        display: () => [
            { k: 'choice', label: 'Theme', desc: T('theme-desc'), opts: themeOpts, i: Math.max(0, ['system', 'light', 'dark'].indexOf(safe(() => themeChoice, 'system'))), set: i => { const n = ['system', 'light', 'dark'][i]; applyTheme(n); Sfx.play('toggle'); saveApi('/api/settings', { theme: n }).then(r => { if (!r.ok) showToast(r.body.message || 'Could not save that'); }); } },
            tog('Launch in full screen', 'Start full screen when the menu opens (press F11 anytime to toggle)', T('launch-fullscreen-button') !== 'No', () => toggleLaunchFullscreen(), { onTxt: 'Yes', offTxt: 'No' })
        ],
        controllers: () => [
            tog('Auto-configure before launch', 'Write connected controllers into emulator configs automatically', T('auto-controllers-button') !== 'Off', () => toggleAutoControllers()),
            { k: 'slider', label: 'Pause hold', desc: 'Hold Back + Start while playing to pause', v: hold(), min: 0, max: 2, step: 0.5, fmt: v => (v === 0 ? 'no wait' : v + ' s'), set: async v => { showPauseHold(v); const r = await saveApi('/api/settings', { pauseHold: v }); if (r.ok) Sfx.play('select'); else { Sfx.play('error'); showToast(r.body.message || 'Could not save that'); } } },
            link('Mappings', 'Wii, GameCube and Switch controller layouts', { act: () => openMapsFromSettings() })
        ],
        games: () => [
            link('Switch keys and firmware', "Switch games need your console's keys and firmware.", { to: 'keys', value: fixText(FIX_IDS.keys, 'Ready', 'Not set up'), warn: fixWorst(FIX_IDS.keys) !== 'ok' }),
            btns('ROMs folder', `${safe(() => romsDir, '')}   ·   Console folders: ${T('folder-list') || '…'}`, [B('Open folder', () => openDataFolder('roms')), B('Change folder…', () => browseRomsDir())]),
            link('Emulators', safe(() => settingsData.emulators.map(e => e.name).join(' and '), ''), { to: 'emulators', value: safe(() => { const n = settingsData.emulators.filter(e => !e.installed).length; return n ? `${n} not installed` : 'All installed'; }, '…'), warn: safe(() => settingsData.emulators.some(e => !e.installed), false) }),
            link('Import…', 'The folders the menu watches for new games and movies', { act: () => openImportFromSettings() }),
            tog('Sort recognised files automatically', 'Games and movies found in a watched folder go into your library by themselves. Anything it is not sure about waits for you in Import.', safe(() => settingsData.import.autoSort !== false, true), async () => { const on = !safe(() => settingsData.import.autoSort !== false, true); await saveApi('/api/settings', { import: { autoSort: on } }); Sfx.play('toggle'); refreshSettings(); })
        ],
        keys: () => [
            { k: 'note', text: "Switch games need your console's keys and firmware. Add your own files, or get them from another of your devices." },
            btns('Switch keys and firmware setup', '', [B('Open', () => { closeSettings(); KeysUI.show(); })]),
            ...fixRows(FIX_IDS.keys),
            btns('Keys checks', '', [B('Check again', () => fixitLoad())])
        ],
        emulators: emulatorRows,
        movies: () => {
            const hasKey = safe(() => moviesHasKey, false);
            const rows = [
                btns('Movies and shows folder', safe(() => savedMediaDir, ''), [B('Open folder', () => openDataFolder('media')), B('Change folder…', () => browseMediaDir())]),
                link('Import…', 'The folders the menu watches for new games and movies', { act: () => openImportFromSettings() }),
                btns('TMDB key', T('tmdb-state'), [B(hasKey ? 'Key saved' : 'Not set', () => tmdbEnterKey(), { field: true, ph: !hasKey }), ...(hasKey ? [B('Remove key', () => tmdbRemoveKey())] : [])]),
                btns('Posters and episode names', T('tmdb-progress') || 'Looks up each movie and show once and keeps the answer on this computer.', [B('Fetch posters now', () => tmdbFetch()), B('Fix matches', () => PlayerUI.matches())]),
                { k: 'choice', label: 'Media page layout', desc: 'Continue watching shows rows of posters. Shelf is a bookshelf of spines.', opts: ['Continue watching', 'Shelf'], i: safe(() => (mediaPrefs || {}).layout, 'rows') === 'shelf' ? 1 : 0, set: i => setMediaLayout(i === 1 ? 'shelf' : 'rows') },
                tog('Mark as Done automatically', 'A movie or episode turns green a little before the credits. You can still mark it yourself.', safe(() => (mediaPrefs || {}).autoDone !== false, true), () => toggleAutoDone()),
                tog('Autoplay next episode', 'After an episode ends, the next one starts after 10 seconds. B cancels.', safe(() => (mediaPrefs || { autoplayNext: true }).autoplayNext !== false, true), () => toggleAutoplay())
            ];
            const bad = fixit(FIX_IDS.video).filter(c => c.status !== 'ok').length;
            rows.push(link('Video checks', 'Whether movies can play and convert on this computer.', { to: 'videochecks', value: fixit(FIX_IDS.video).length ? (bad ? `${bad} note${bad === 1 ? '' : 's'}` : 'All good') : '…', warn: bad > 0 }));
            rows.push(link('About movie data', 'TMDB', { to: 'about' }));
            return rows;
        },
        videochecks: () => [
            btns('Video checks', 'Whether movies can play and convert on this computer.', [B('Check again', () => fixitLoad()), ...(safe(() => window.electronAPI && window.electronAPI.pickFile, false) ? [B('Locate ffmpeg…', () => locateFfmpeg())] : [])]),
            ...fixRows(FIX_IDS.video)
        ],
        about: () => [
            { k: 'note', text: 'This product uses the TMDB API but is not endorsed or certified by TMDB.' },
            btns('themoviedb.org', '', [B('Open', () => openLink('https://www.themoviedb.org'))])
        ],
        network: () => {
            const rows = [
                btns('My devices', 'Link your own computers and phone so they can share what you own. Nothing leaves your devices.', [B('Open My devices', () => { closeSettings(); DevicesUI.show(); }), B('Downloads', () => { closeSettings(); DownloadsUI.show(); })]),
                link('Network checks', 'Is this computer ready to talk to your other devices?', { to: 'netchecks', value: fixText(FIX_IDS.net, 'All good', 'Needs a look'), warn: fixWorst(FIX_IDS.net) !== 'ok' }),
                link('Share games between computers', 'Stream your game library over your home network or Tailscale so another PC can browse and download games.', { to: 'share' })
            ];
            if (hasSys() && !isWin()) {
                const rep = $('wifi-repair');
                rows.push(btns('Wi-Fi', [T('wifi-verdict'), shown('wifi-job') ? T('wifi-job') : ''].filter(Boolean).join(' · ') || '…', [B('Details', () => push('wifidetails')), B('Check', () => wifiRefresh(true)), B(T('wifi-repair') || 'Repair', () => wifiRepair(), { dis: !!(rep && rep.disabled) })]));
                const wd = safe(() => wifiState.data, null);
                rows.push(tog('Keep Wi-Fi working after sleep', 'Turns off the Wi-Fi power saving that makes it disappear after the computer sleeps.', !!(wd && wd.sleepFix), () => wifiSleepFix()));
            }
            return rows;
        },
        netchecks: () => [btns('Network checks', '', [B('Check again', () => fixitLoad())]), ...fixRows(FIX_IDS.net)],
        wifidetails: () => [{ k: 'pre', text: T('wifi-details') || 'No details yet. Press Check on the Network page.' }],
        share: shareRows,
        system: () => [
            { k: 'note', text: T('settings-build-summary') ? 'Version ' + T('settings-build-summary') : '' },
            ...updateRows(),
            btns('First-run setup', 'Games folder, controllers, emulators and install, step by step.', [B('Open', () => { closeSettings(); SetupUI.show(); })]),
            ...kioskRows()
        ],
        updatelog: () => [{ k: 'pre', text: logText || 'Loading…' }],
        kiosklogin: loginRows,
        power: () => isWin() ? [confirmRow('Close menu', 'Close the menu?', () => sysQuit(true))] : [
            confirmRow('Restart', 'Restart the computer?', () => sysPower('restart', true)),
            confirmRow('Sleep', 'Put the computer to sleep?', () => sysPower('sleep', true)),
            confirmRow('Shut down', 'Shut the computer down?', () => sysPower('shutdown', true)),
            confirmRow('Close menu', 'Close the menu?', () => sysQuit(true)),
            { k: 'choice', label: 'When idle', desc: idle().action === 'screen' ? 'A controller wakes it.' : idle().action === 'sleep' ? 'The power button wakes it.' : 'What the computer does when nobody is playing', opts: ['Off', 'Screen off', 'Sleep'], i: ['off', 'screen', 'sleep'].indexOf(idle().action), set: i => setIdle({ action: ['off', 'screen', 'sleep'][i] }) },
            ...(idle().action !== 'off' ? [{ k: 'choice', label: 'After', desc: '', opts: ['10 min', '15 min', '30 min', '60 min'], i: Math.max(0, [10, 15, 30, 60].indexOf(idle().minutes)), set: i => setIdle({ minutes: [10, 15, 30, 60][i] }) }] : [])
        ]
    };
    let logText = '';

    const summary = {
        sound: () => `Menu sounds ${safe(() => Sfx.settings.enabled, true) ? 'on' : 'off'} · effects ${Math.round(lvl('sfxVolume') * 100)}%`,
        display: () => `Theme: ${themeOpts[Math.max(0, ['system', 'light', 'dark'].indexOf(safe(() => themeChoice, 'system')))]} · full screen ${T('launch-fullscreen-button') === 'No' ? 'no' : 'yes'}`,
        controllers: () => `Auto-configure ${T('auto-controllers-button') === 'Off' ? 'off' : 'on'} · pause hold ${hold() === 0 ? 'none' : hold() + ' s'}`,
        games: () => fixText(FIX_IDS.keys, 'Switch keys ready', 'Switch keys missing'),
        movies: () => (safe(() => moviesHasKey, false) ? 'TMDB key set' : 'TMDB key not set'),
        network: () => { const v = hasSys() && !isWin() ? T('wifi-verdict') : ''; return v ? (v.length > 44 ? v.slice(0, 42).trim() + '…' : v) : 'My devices'; },
        system: () => [T('build-version'), T('update-desc')].filter(Boolean).join(' · ') || 'Updates',
        power: () => isWin() ? 'Close the menu' : 'Restart · Sleep · Shut down'
    };

    const pageRows = () => (PAGES[top()] ? PAGES[top()]() : []);
    const items = () => { if (top() === 'home') return CATS.map(c => ({ k: 'tile', id: c })); return pageRows().map((r, i) => ({ r, i })).filter(x => focusable(x.r)); };
    const current = () => items()[F.i];

    function push(id) { stack.push(id); F = { i: 0, c: 0 }; enter(id); Sfx.play('select'); render(); }
    function setPage(id) { stack = id === 'home' ? ['home'] : PARENT[id] ? ['home', PARENT[id], id] : ['home', id]; F = { i: 0, c: 0 }; enter(top()); }
    function enter(page) {
        if (page === 'games' || page === 'keys') fixitLoad();
        if (page === 'movies' || page === 'videochecks') { moviesRefresh(); fixitLoad(); }
        if (page === 'share') refreshLibrarySettings();
        if (page === 'updatelog') { logText = ''; updateLogText().then(t => { logText = t || '(empty)'; refresh(); }); }
        if (page === 'network' || page === 'netchecks' || page === 'system') {
            fixitLoad();
            sysRefresh().then(() => { if (hasSys() && !isWin()) wifiRefresh(false); });
            if (page === 'system') updateAutoCheck();
        }
    }

    // ---- drawing ----
    function rowHtml(r, i, foc) {
        if (r.k === 'head') return `<div class="s2-head">${esc(r.label)}</div>`;
        if (r.k === 'note') return r.text ? `<div class="s2-note">${esc(r.text)}</div>` : '';
        if (r.k === 'pre') return `<pre class="s2-pre">${esc(r.text)}</pre>`;
        const mk = r.mark ? `<span class="mk ${r.mark}">${r.markTxt || ''}</span>` : '';
        const main = `<div class="r2-main"><div class="r2-l">${mk}${esc(r.label)}</div>${r.desc ? `<div class="r2-d">${esc(r.desc)}</div>` : ''}</div>`;
        if (r.k === 'info') return `<div class="r2 info">${main}</div>`;
        let ctl = '';
        if (r.k === 'toggle') ctl = `<span class="sw ${r.on ? 'on' : ''}"><i></i></span><span class="vv">${r.on ? r.onTxt || 'On' : r.offTxt || 'Off'}</span>`;
        else if (r.k === 'slider') { const p = ((r.v - r.min) / (r.max - r.min)) * 100; ctl = `<button class="ar" data-act="left" tabindex="-1">‹</button><div class="trk" data-trk><i style="width:${p}%"></i><b style="left:${p}%"></b></div><button class="ar" data-act="right" tabindex="-1">›</button><span class="vv w">${esc(r.fmt(r.v))}</span>`; }
        else if (r.k === 'choice') ctl = `<button class="ar" data-act="left" tabindex="-1">‹</button><span class="vv ch">${esc(r.opts[r.i])}</span><button class="ar" data-act="right" tabindex="-1">›</button>`;
        else if (r.k === 'link') ctl = `${r.value ? `<span class="vv ${r.warn ? 'warn' : ''}">${esc(r.value)}</span>` : ''}<span class="chev">›</span>`;
        else if (r.k === 'btns') ctl = r.btns.map((b, ci) => `<button class="b2 ${b.field ? 'field' : ''} ${b.ph ? 'ph' : ''} ${foc && F.c === ci ? 'cf' : ''}" data-c="${ci}" ${b.dis ? 'disabled' : ''} tabindex="-1">${esc(b.l)}</button>`).join('');
        return `<div class="r2 ${foc ? 'foc' : ''}" data-i="${i}">${main}<div class="r2-c">${ctl}</div></div>`;
    }

    function chip(k, label, a, dim) { return `<button class="chip${dim ? ' dim' : ''}" data-act="${a}" tabindex="-1"><kbd class="kc">${k}</kbd>${esc(label)}</button>`; }
    function hintsHtml(rows) {
        if (dlg) return chip('A', 'Choose', 'a') + chip('B', 'Cancel', 'b');
        const t = top();
        if (t === 'home') return chip('A', 'Open', 'a') + chip('B', 'Close', 'b');
        const it = current(); const r = it && it.r; let a = 'Open', lr = false;
        if (r) {
            if (r.k === 'toggle') a = 'Switch'; else if (r.k === 'choice') { a = 'Change'; lr = true; } else if (r.k === 'slider') { a = 'Adjust'; lr = true; }
            else if (r.k === 'btns') { const b = r.btns[F.c] || r.btns[0] || { l: 'Select' }; a = b.field ? 'Edit' : b.l; lr = r.btns.length > 1; }
        }
        const lrChip = lr ? `<span class="chip"><button class="kc-b" data-act="left" tabindex="-1">◀</button><button class="kc-b" data-act="right" tabindex="-1">▶</button></span>` : '';
        return chip('A', a, 'a') + lrChip + chip('B', 'Back', 'b') + (!PARENT[t] ? chip('LB / RB', 'Section', 'rb') : '');
    }

    function render(force) {
        if (!el || !visible) return;
        const t = top(), cat = PARENT[t] || t, ci = CATS.indexOf(cat);
        const crumb = `<span>Settings</span>` + (t === 'home' ? '' : ` <span class="cr-sep">›</span> <span>${NAME[cat]}</span>`) + (PARENT[t] ? ` <span class="cr-sep">›</span> <span>${esc(SUBNAME[t])}</span>` : '');
        const side = t !== 'home' && !PARENT[t] ? `<div class="s2-side"><button class="chip" data-act="lb" tabindex="-1"><kbd class="kc">LB</kbd>${NAME[CATS[(ci + 7) % 8]]}</button><button class="chip" data-act="rb" tabindex="-1">${NAME[CATS[(ci + 1) % 8]]}<kbd class="kc">RB</kbd></button></div>` : '';
        const its = items();
        F.i = clamp(F.i, 0, Math.max(0, its.length - 1));
        let body;
        if (t === 'home') body = `<div class="s2-tiles">${CATS.map((c, i) => `<div class="s2-tile ${F.i === i ? 'foc' : ''}" data-i="${i}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${ICON[c]}</svg><div class="s2-tn">${NAME[c]}</div><div class="s2-ts">${esc(safe(summary[c], ''))}</div></div>`).join('')}</div>`;
        else {
            const rows = pageRows(), cur = its[F.i];
            body = `<div class="s2-col"><h1 class="s2-title">${esc(PARENT[t] ? SUBNAME[t] : NAME[t])}</h1>${rows.map((r, i) => rowHtml(r, i, !!cur && cur.i === i)).join('')}</div>`;
        }
        const meta = t === 'home' ? '' : '';
        const dlgHtml = dlg ? `<div class="kbov"><div class="dlg"><div class="dlg-t">${esc(dlg.msg)}</div><div class="dlg-b"><button class="b2 big ${dlg.c === 0 ? 'cf' : ''}" data-dc="0" tabindex="-1">Yes</button><button class="b2 big ${dlg.c === 1 ? 'cf' : ''}" data-dc="1" tabindex="-1">No</button></div></div></div>` : '';
        const html = `<div class="set2"><div class="s2-top"><div class="mode-bubble s2-crumb">${crumb}</div>${side}</div><div class="s2-body" id="s2b">${body}</div><div class="hintbar" id="s2h">${hintsHtml()}${meta}</div>${dlgHtml}</div>`;
        if (html === lastHtml && !force) return;
        const keep = $('s2b') ? $('s2b').scrollTop : 0, keepPage = lastPage;
        lastHtml = html; lastPage = t;
        el.innerHTML = html;
        const b = $('s2b');
        if (b && keepPage === t) b.scrollTop = keep;
        const f = el.querySelector('.r2.foc, .s2-tile.foc');
        if (f && t !== 'home') f.scrollIntoView({ block: 'nearest' });
    }
    let lastPage = '';
    function refresh() { if (visible && !(window.pw && pw.open)) render(); }

    // ---- actions ----
    function adjust(r, d) {
        if (r.k === 'toggle') return r.set();
        if (r.k === 'slider') { const v = stepSlider(r, d); if (v !== r.v) r.set(v); return; }
        if (r.k === 'choice') return r.set(stepChoice(r, d));
        if (r.k === 'btns') { F.c = clamp(F.c + d, 0, r.btns.length - 1); }
    }
    function activate(it) {
        if (!it) return;
        if (it.k === 'tile' && it.id === 'power' && isWin()) return sysQuit(true);   // Windows: the power tile just closes the menu
        if (it.k === 'tile') { stack = ['home', it.id]; F = { i: 0, c: 0 }; enter(it.id); Sfx.play('select'); return render(); }
        const r = it.r;
        if (r.k === 'toggle') r.set();
        else if (r.k === 'choice') r.set(stepChoice(r, 1));
        else if (r.k === 'slider') { const v = r.v >= r.max ? r.min : stepSlider(r, 1); r.set(v); }
        else if (r.k === 'link') { if (r.to) return push(r.to); if (r.act) r.act(); }
        else if (r.k === 'btns') { const b = r.btns[F.c] || r.btns[0]; if (b && !b.dis) b.f(); }
        setTimeout(refresh, 60);
        render();
    }
    function back() {
        if (stack.length > 1) { stack.pop(); F = { i: 0, c: 0 }; Sfx.play('back'); return render(); }
        closeSettings();
    }
    function act(a) {
        if (dlg) {
            if (a === 'b') { dlg = null; return render(); }
            if (['left', 'right', 'up', 'down'].includes(a)) { dlg.c = dlg.c ? 0 : 1; return render(); }
            if (a === 'a') { const yes = dlg.c === 0, f = dlg.yes; dlg = null; render(); if (yes) f(); }
            return;
        }
        const t = top(), its = items();
        if (a === 'b') return back();
        if (a === 'lb' || a === 'rb') {
            if (t === 'home' || PARENT[t]) return;
            const nx = CATS[(CATS.indexOf(t) + (a === 'rb' ? 1 : 7)) % 8];
            stack = ['home', nx]; F = { i: 0, c: 0 }; enter(nx); Sfx.play('page'); return render();
        }
        if (t === 'home') {
            if (a === 'a') return activate(its[F.i]);
            const d = { left: -1, right: 1, up: -4, down: 4 }[a];
            if (d) { const n = F.i + d; if (n >= 0 && n < CATS.length) { F.i = n; Sfx.play('move'); } render(); }
            return;
        }
        const it = its[F.i];
        if (a === 'up' || a === 'down') {
            const rows = pageRows(); const nx = nextFocus(rows, it ? it.i : -1, a === 'down' ? 1 : -1);
            const ni = its.findIndex(x => x.i === nx);
            if (ni >= 0 && ni !== F.i) { F.i = ni; F.c = 0; Sfx.play('move'); }
            return render();
        }
        if (a === 'left' || a === 'right') { if (it && it.r) adjust(it.r, a === 'right' ? 1 : -1); setTimeout(refresh, 60); return render(); }
        if (a === 'a') return activate(it);
    }

    // ---- mouse ----
    function onClick(e) {
        const t = e.target;
        const d = t.closest('[data-dc]');
        if (dlg) { if (d) { dlg.c = +d.dataset.dc; act('a'); } return; }
        const chipEl = t.closest('[data-act]');
        if (chipEl && !t.closest('.r2')) return act(chipEl.dataset.act);
        const tile = t.closest('.s2-tile');
        if (tile) { F.i = +tile.dataset.i; return activate(items()[F.i]); }
        const rw = t.closest('.r2[data-i]');
        if (!rw) return;
        const its = items(); const idx = its.findIndex(x => x.i === +rw.dataset.i);
        if (idx < 0) return;
        F.i = idx; const r = its[idx].r;
        const b = t.closest('[data-c]'); F.c = b ? +b.dataset.c : 0;
        const arrow = t.closest('[data-act]');
        if (arrow) { adjust(r, arrow.dataset.act === 'right' ? 1 : -1); setTimeout(refresh, 60); return render(); }
        const trk = t.closest('[data-trk]');
        if (trk) { const rc = trk.getBoundingClientRect(); const v = sliderFromFraction(r, (e.clientX - rc.left) / rc.width); if (v !== r.v) r.set(v); setTimeout(refresh, 60); return render(); }
        if (r.k === 'slider' || r.k === 'choice') return render();
        if (r.k === 'btns' && !b) return render();
        activate(its[idx]);
    }
    function onHover(e) {
        if (dlg) return;
        const t = e.target;
        const tile = t.closest('.s2-tile');
        if (tile) { if (+tile.dataset.i !== F.i) { F.i = +tile.dataset.i; render(); } return; }
        const rw = t.closest('.r2[data-i]');
        if (!rw) return;
        const its = items(); const idx = its.findIndex(x => x.i === +rw.dataset.i);
        const b = t.closest('[data-c]'); const c = b ? +b.dataset.c : F.c;
        if (idx >= 0 && (idx !== F.i || (b && c !== F.c))) { F.i = idx; F.c = b ? c : 0; render(); }
    }

    // ---- input from the page ----
    const api = {
        get open() { return visible; },
        get visible() { return visible; },
        state: () => top(),
        init() {
            if (el) return;
            el = $('settings2');
            el.addEventListener('click', onClick);
            el.addEventListener('mouseover', onHover);
        },
        open(page) {
            api.init();
            dlg = null; visible = true; lastHtml = '';
            el.classList.add('open');
            setPage(PAGES[page] ? page : 'home');
            render(true);
            clearInterval(poll); poll = setInterval(refresh, 700);
        },
        hide() { visible = false; if (el) el.classList.remove('open'); clearInterval(poll); },
        show() { visible = true; if (el) el.classList.add('open'); lastHtml = ''; render(true); clearInterval(poll); poll = setInterval(refresh, 700); },
        close() { dlg = null; api.hide(); },
        refresh,
        act,
        pad(st) {
            if (st.a) { padPressAt = Date.now(); act('a'); return 250; }
            if (st.b) { act('b'); return 350; }
            if (st.lb) { act('lb'); return 200; }
            if (st.rb) { act('rb'); return 200; }
            if (st.up) { act('up'); return 0; }
            if (st.down) { act('down'); return 0; }
            if (st.left) { act('left'); return 60; }
            if (st.right) { act('right'); return 60; }
            return 0;
        },
        key(e) {
            const map = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Enter: 'a', ' ': 'a', Escape: 'b', Backspace: 'b', PageUp: 'lb', PageDown: 'rb', '[': 'lb', ']': 'rb' };
            const a = map[e.key];
            if (!a) return false;
            act(a);
            return true;
        },
        pure
    };
    root.SettingsUI = api;
})(typeof window !== 'undefined' ? window : globalThis);
