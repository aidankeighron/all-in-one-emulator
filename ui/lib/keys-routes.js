'use strict';

// /api/keys/*: Switch keys and firmware (S7). Behind allowed(req). Responses carry names, counts and sizes, never key values.

const path = require('path');
const fs = require('fs');

function createKeysRoutes({ keys, getDataRoot, statusFile, homeSwitchDir = null, isGameRunning = () => false, onKeysChanged = () => {}, vault = null, openRyujinxInstaller = null, sendJson, readJson, log = console.log }) {
    const isAbs = p => typeof p === 'string' && p.length > 0 && p.length < 1024 && path.isAbsolute(p) && !p.includes('\0');
    const fail = (res, e) => sendJson(res, e.code === 'game_running' ? 409 : 400, { error: e.code || 'error', message: String(e.message || e).slice(0, 300) });

    async function status() {
        const s = await keys.status({ dataRoot: getDataRoot(), statusFile: statusFile(), homeSwitchDir });
        s.vault = vault ? await vault.status().catch(() => ({ available: false, entries: [] })) : { available: false, entries: [] };
        return s;
    }

    async function handle(route, url, req, res) {
        if (!url.pathname.startsWith('/api/keys/')) return false;
        try {
            if (route === 'GET /api/keys/status') { sendJson(res, 200, await status()); return true; }
            const rem = /^GET \/api\/keys\/vault\/remote\/([A-Za-z0-9_-]{1,128})$/.exec(route);
            if (rem && vault) { sendJson(res, 200, await vault.remoteList(rem[1])); return true; }
            if (req.method !== 'POST') return false;
            const b = await readJson(req).catch(() => ({})) || {};
            switch (url.pathname) {
                case '/api/keys/scan':
                    if (!isAbs(b.dir)) return sendJson(res, 400, { error: 'dir_required' }), true;
                    sendJson(res, 200, { found: await keys.scan(b.dir) }); return true;
                case '/api/keys/import': {
                    if (!isAbs(b.path) || (b.type !== 'prod' && b.type !== 'title')) return sendJson(res, 400, { error: 'path_and_type_required' }), true;
                    const root = getDataRoot();
                    if (!root) return sendJson(res, 400, { error: 'no_ryujinx', message: 'Ryujinx\'s data folder was not found.' }), true;
                    const r = await keys.installKeys({ dataRoot: root, source: b.path, type: b.type });
                    onKeysChanged();
                    if (vault) await vault.add({ type: b.type === 'prod' ? 'prod.keys' : 'title.keys', label: String(b.label || '').slice(0, 60) || `${b.type}.keys`, absPath: r.installed }).catch(e => log(`[KEYS] vault: ${e.code || 'error'}`));
                    sendJson(res, 200, { installed: true, type: r.type, backedUp: r.backedUp, check: r.check }); return true;
                }
                case '/api/keys/firmware/install': {
                    if (!isAbs(b.path)) return sendJson(res, 400, { error: 'path_required' }), true;
                    const root = getDataRoot();
                    if (!root) return sendJson(res, 400, { error: 'no_ryujinx', message: 'Ryujinx\'s data folder was not found.' }), true;
                    const label = String(b.label || '').slice(0, 40).replace(/[^\w .-]/g, '');
                    const r = await keys.installFirmware({ dataRoot: root, source: b.path, label, statusFile: statusFile(), isGameRunning });
                    onKeysChanged();
                    if (vault && b.path.toLowerCase().endsWith('.zip')) vault.add({ type: 'firmware', label: label || path.basename(b.path), version: label || undefined, absPath: b.path }).catch(e => log(`[KEYS] vault: ${e.code || 'error'}`));
                    sendJson(res, 200, { installed: true, ncaCount: r.ncaCount }); return true;
                }
                case '/api/keys/firmware/ryujinx': {
                    if (!isAbs(b.path) || !openRyujinxInstaller) return sendJson(res, 400, { error: 'path_required' }), true;
                    if (!fs.existsSync(b.path)) return sendJson(res, 404, { error: 'not_found' }), true;
                    const r = await openRyujinxInstaller(b.path);
                    sendJson(res, r.status || 200, r.body || {}); return true;
                }
                case '/api/keys/vault/request': {
                    if (!vault || typeof b.deviceId !== 'string' || typeof b.entryId !== 'string' || b.deviceId.length > 128 || b.entryId.length > 128) return sendJson(res, 400, { error: 'deviceId_and_entryId_required' }), true;
                    const r = await vault.request(b.deviceId, b.entryId);
                    onKeysChanged();
                    sendJson(res, 200, { installed: !!r.installed, type: r.type || (r.entry && r.entry.type) }); return true;
                }
                case '/api/keys/vault/answer':
                    if (!vault || typeof b.requestId !== 'string' || typeof b.allow !== 'boolean') return sendJson(res, 400, { error: 'requestId_and_allow_required' }), true;
                    sendJson(res, 200, await vault.answer(b.requestId, b.allow)); return true;
                case '/api/keys/settings':
                    if (!vault || typeof b.askBeforeSending !== 'boolean') return sendJson(res, 400, { error: 'askBeforeSending_required' }), true;
                    sendJson(res, 200, await vault.setAsk(b.askBeforeSending)); return true;
                default: break;
            }
            return false;
        } catch (e) { fail(res, e); return true; }
    }
    return { handle, status };
}

module.exports = { createKeysRoutes };
