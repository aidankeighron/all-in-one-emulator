'use strict';

// Facade over the netd supervisor for "My devices" (S5) and the device network (S6; S7 adds the vault). It keeps no secrets: the
// supervisor owns the token and wrap key. It buffers netd's events (ring of 200) so the page can long-poll them.

const { NetdError } = require('./netd/client');

const RING = 200;
const POLL_MS = 25000;

function createDevices({ supervisor, pollMs = POLL_MS }) {
    if (!supervisor) throw new TypeError('supervisor is required');
    let seq = 0;
    /** @type {Array<{seq:number,event:string,data:any}>} */
    const ring = [];
    /** @type {Array<() => void>} */
    const waiters = [];

    function push(event, data) {
        ring.push({ seq: ++seq, event, data });
        if (ring.length > RING) ring.shift();
        for (const w of waiters.splice(0)) w();
    }
    supervisor.on('event', (name, data) => push(name, data));
    supervisor.on('state', () => push('netd.state', null));

    /** Ensure netd is up (lazy start) and call it. Errors keep netd's `code` (e.g. 'locked'). */
    async function call(method, params) {
        const st = supervisor.status();
        if (st.state === 'disabled' || st.state === 'unavailable') throw new NetdError('netd_unavailable', st.unavailableReason || 'unavailable');
        await supervisor.ensure();
        const after = supervisor.status();
        if (after.state === 'unavailable' || after.state === 'disabled') throw new NetdError('netd_unavailable', after.unavailableReason || 'unavailable');
        return supervisor.call(method, params);
    }

    async function status({ peek = false } = {}) {
        const st = supervisor.status();
        const base = { running: false, state: st.state, unavailableReason: st.unavailableReason, hasIdentity: supervisor.hasIdentity(),
            wrapBackend: st.wrapBackend, wrapError: st.wrapError, locked: false };
        if (st.state === 'disabled' || st.state === 'unavailable') return base;
        if (peek && !base.hasIdentity && st.state !== 'running') return base;   // never start netd just to look
        try {
            await supervisor.ensure();
        } catch { /* reflected in the state below */ }
        const now = supervisor.status();
        if (!now.running) return { ...base, state: now.state, unavailableReason: now.unavailableReason };
        const out = { ...base, running: true, state: now.state, version: now.version, wrapBackend: now.wrapBackend, wrapError: now.wrapError };
        out.identity = await supervisor.call('identity.get', {});
        out.locked = !!out.identity.locked;
        if (out.locked) return out;
        out.group = await supervisor.call('group.state', {});
        out.pair = await supervisor.call('pair.status', {});
        return out;
    }

    /** Long-poll: events after `since`; resolves with [] after pollMs. */
    function events(since, timeoutMs = pollMs) {
        const n = Number(since) || 0;
        const have = () => ring.filter(e => e.seq > n);
        const now = have();
        if (now.length) return Promise.resolve({ seq, events: now });
        return new Promise(resolve => {
            let done = false;
            const finish = () => { if (done) return; done = true; clearTimeout(t); resolve({ seq, events: have() }); };
            const t = setTimeout(finish, timeoutMs);
            waiters.push(finish);
        });
    }

    return {
        status, events, call,
        createGroup: groupName => call('group.create', { groupName }),
        setProfile: p => call('identity.setProfile', p),
        startPairing: mode => call('pair.start', { mode }),
        cancelPairing: () => call('pair.cancel', {}),
        pairing: () => call('pair.status', {}),
        lanSessions: () => call('pair.lanSessions', {}),
        enterCode: (sessionId, code) => call('pair.enterCode', { sessionId, code }),
        scan: qrText => call('pair.scan', { qrText }),
        decide: accept => call('pair.decide', { accept: !!accept }),
        remove: (deviceId, cutoffHlc) => call('group.remove', cutoffHlc ? { deviceId, cutoffHlc } : { deviceId }),
        addedBy: deviceId => call('group.addedBy', { deviceId }),
        leave: () => call('group.leave', {}),
        // S6 (device network). Node registers what netd may serve and where it may write; netd does the rest.
        pathsSet: roots => call('paths.set', { roots }),
        serveSet: items => call('serve.set', { items }),
        served: () => call('serve.list', {}),
        settings: () => call('settings.get', {}),
        setSettings: s => call('settings.set', s || {}),
        gameRunning: on => call('game.running', { on: !!on }),
        peers: () => call('peers.list', {}),
        catalog: () => call('catalog.list', {}),
        statePush: ops => call('state.push', { ops }),
        stateAll: () => call('state.all', {}),
        transferStart: job => call('transfer.start', job),
        transferCancel: (jobId, discard) => call('transfer.cancel', { jobId, discard: !!discard }),
        transfers: () => call('transfer.list', {}),
        transferForget: jobId => call('transfer.forget', { jobId }),
        stop: () => supervisor.stop()
    };
}

module.exports = { createDevices };
