'use strict';

// /api/devices/* (S5). The caller has already run allowed(req). JSON in and out.
//   503 { error: 'netd_unavailable' }  netd binary missing or switched off
//   423 { error: 'locked' }            secrets are wrapped and no wrap key was given

const MAX_ID = 128;

function createDeviceRoutes({ devices, downloads = null, sendJson, readJson }) {
    const fail = (res, e) => {
        const code = e && e.code;
        if (code === 'netd_unavailable') return sendJson(res, 503, { error: 'netd_unavailable', reason: e.message });
        if (code === 'locked') return sendJson(res, 423, { error: 'locked' });
        if (code === 'disconnected' || code === 'timeout') return sendJson(res, 503, { error: 'netd_unavailable', reason: code });
        return sendJson(res, 400, { error: code || 'error', message: String((e && e.message) || e).slice(0, 200) });
    };
    const str = (v, max) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);

    /** @returns {Promise<boolean>} true when the route was handled */
    async function handle(route, url, req, res) {
        if (url.pathname.startsWith('/api/downloads')) return downloadRoutes(route, url, req, res);
        if (!url.pathname.startsWith('/api/devices/')) return false;
        try {
            if (route === 'GET /api/devices/status') { sendJson(res, 200, await devices.status({ peek: url.searchParams.get('peek') === '1' })); return true; }
            if (route === 'GET /api/devices/events') {
                sendJson(res, 200, await devices.events(url.searchParams.get('since')));
                return true;
            }
            if (route === 'GET /api/devices/peers') { sendJson(res, 200, await devices.peers()); return true; }
            if (route === 'GET /api/devices/catalog') { sendJson(res, 200, await devices.catalog()); return true; }
            if (route === 'GET /api/devices/settings') { sendJson(res, 200, await devices.settings()); return true; }
            if (route === 'POST /api/devices/settings') {
                const b = await readJson(req).catch(() => ({})) || {};
                const patch = {};
                if ('relays' in b) patch.relays = b.relays;
                if ('manualAddrs' in b) patch.manualAddrs = b.manualAddrs;
                if ('pauseWhilePlaying' in b) patch.pauseWhilePlaying = !!b.pauseWhilePlaying;
                sendJson(res, 200, await devices.setSettings(patch)); return true;
            }
            if (route === 'GET /api/devices/pair') { sendJson(res, 200, await devices.pairing()); return true; }
            if (route === 'GET /api/devices/pair/lan') { sendJson(res, 200, await devices.lanSessions()); return true; }
            const m = /^GET \/api\/devices\/added-by\/([A-Za-z0-9_-]{1,128})$/.exec(route);
            if (m) { sendJson(res, 200, await devices.addedBy(m[1])); return true; }

            if (req.method !== 'POST') return false;
            const body = await readJson(req).catch(() => ({})) || {};
            switch (url.pathname) {
                case '/api/devices/group': {
                    const name = str(body.groupName, 60);
                    if (!name) return sendJson(res, 400, { error: 'groupName_required' }), true;
                    sendJson(res, 200, await devices.createGroup(name)); return true;
                }
                case '/api/devices/profile': {
                    const name = str(body.name, 60);
                    if (!name) return sendJson(res, 400, { error: 'name_required' }), true;
                    sendJson(res, 200, await devices.setProfile({ name })); return true;
                }
                case '/api/devices/pair/start':
                    if (body.mode !== 'qr' && body.mode !== 'code') return sendJson(res, 400, { error: 'mode_must_be_qr_or_code' }), true;
                    sendJson(res, 200, await devices.startPairing(body.mode)); return true;
                case '/api/devices/pair/cancel': sendJson(res, 200, await devices.cancelPairing()); return true;
                case '/api/devices/pair/code': {
                    const id = str(body.sessionId, MAX_ID);
                    // digits (spaces allowed, netd strips them); never an object or array turned into text
                    const code = (typeof body.code === 'string' || typeof body.code === 'number') && /^[0-9 ]{1,32}$/.test(String(body.code)) ? String(body.code) : null;
                    if (!id || !code) return sendJson(res, 400, { error: 'sessionId_and_code_required' }), true;
                    sendJson(res, 200, await devices.enterCode(id, code)); return true;
                }
                case '/api/devices/pair/scan': {
                    const t = str(body.qrText, 2048);
                    if (!t) return sendJson(res, 400, { error: 'qrText_required' }), true;
                    sendJson(res, 200, await devices.scan(t)); return true;
                }
                case '/api/devices/pair/decide':
                    if (typeof body.accept !== 'boolean') return sendJson(res, 400, { error: 'accept_must_be_boolean' }), true;
                    sendJson(res, 200, await devices.decide(body.accept)); return true;
                case '/api/devices/remove': {
                    const id = str(body.deviceId, MAX_ID);
                    if (!id) return sendJson(res, 400, { error: 'deviceId_required' }), true;
                    const cutoff = body.cutoffHlc == null ? undefined : str(body.cutoffHlc, 128);
                    if (body.cutoffHlc != null && !cutoff) return sendJson(res, 400, { error: 'bad_cutoffHlc' }), true;
                    sendJson(res, 200, await devices.remove(id, cutoff)); return true;
                }
                case '/api/devices/leave': sendJson(res, 200, await devices.leave()); return true;
                default: return false;
            }
        } catch (e) {
            fail(res, e);
            return true;
        }
    }
    // /api/downloads/*: the queue of files fetched from my other devices
    async function downloadRoutes(route, url, req, res) {
        if (!downloads) return false;
        try {
            if (route === 'GET /api/downloads') { sendJson(res, 200, { jobs: downloads.list() }); return true; }
            if (req.method !== 'POST') return false;
            const b = await readJson(req).catch(() => ({})) || {};
            const id = typeof b.id === 'string' && b.id.length <= 80 ? b.id : null;
            switch (url.pathname) {
                case '/api/downloads/start': {
                    if (typeof b.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(b.sha256)) return sendJson(res, 400, { error: 'sha256_required' }), true;
                    const entry = (await devices.catalog()).find(e => e.sha256 === b.sha256);
                    if (!entry) return sendJson(res, 404, { error: 'not_offered', message: 'None of your devices offers that file right now.' }), true;
                    if (!entry.sources || !entry.sources.some(x => x.online)) return sendJson(res, 409, { error: 'offline', message: 'The devices that have it are offline.' }), true;
                    try { sendJson(res, 200, await downloads.enqueue(entry)); } catch (e) { sendJson(res, 400, { error: e.code || 'error', message: e.message }); }
                    return true;
                }
                case '/api/downloads/cancel': sendJson(res, 200, (id && await downloads.cancel(id)) || {}); return true;
                case '/api/downloads/front': sendJson(res, 200, (id && downloads.front(id)) || {}); return true;
                case '/api/downloads/retry': sendJson(res, 200, (id && downloads.retry(id)) || {}); return true;
                case '/api/downloads/clear': downloads.clearFinished(); sendJson(res, 200, { ok: true }); return true;
                default: return false;
            }
        } catch (e) { fail(res, e); return true; }
    }
    return { handle };
}

module.exports = { createDeviceRoutes };
