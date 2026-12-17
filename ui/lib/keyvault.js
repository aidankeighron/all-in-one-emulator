'use strict';

// Glue between the keys files (lib/keys.js) and the private vault in netd (S7). Keys and firmware reach another of my
// devices only through netd's vault/1 (sealed to that device); this module adds files to the vault and installs what
// arrives. A key value is never read, logged or returned here: files are handed over by path.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function createKeyVault({ devices, keys, configDir, getDataRoot, statusFile, isGameRunning = () => false, onKeysChanged = () => {}, notify = () => {}, log = console.log, waitMs = 10 * 60 * 1000 }) {
    const tmpDir = () => path.join(configDir, 'vault', 'tmp');
    const waiters = new Map();   // jobId -> { resolve, reject }
    const early = new Map();     // events that arrived before request() returned the job id

    async function available() {
        try {
            const st = await devices.status({ peek: true });
            return !!(st.running && st.group && st.group.inGroup);
        } catch { return false; }
    }
    async function status() {
        if (!await available()) return { available: false, entries: [] };
        try {
            const [entries, s] = await Promise.all([devices.vaultList(), devices.vaultSettings()]);
            return { available: true, askBeforeSending: !!s.askBeforeSending, entries: entries.map(e => ({ entryId: e.entryId, type: e.type, label: e.label, size: e.size, version: e.version, addedAt: e.addedAt })) };
        } catch (e) { return { available: false, entries: [], error: e.message }; }
    }

    /** Put a file I already have into the vault (keys: the installed file; firmware: a zip). */
    async function add({ type, label, absPath, version }) {
        if (!await available()) return null;
        return devices.vaultAdd({ type, label, version, absPath });
    }

    /** Export one entry to vault/tmp, hand it to `fn(file)`, always delete the temp copy. */
    async function withExport(entryId, fn) {
        fs.mkdirSync(tmpDir(), { recursive: true, mode: 0o700 });
        const dest = path.join(tmpDir(), `x-${crypto.randomBytes(8).toString('hex')}`);
        try {
            await devices.vaultExport(entryId, dest);
            return await fn(dest);
        } finally { fs.rmSync(dest, { force: true }); }
    }

    /** Install a vault entry into Ryujinx. Returns what was installed. */
    async function installEntry(entry, { replace = true } = {}) {
        const dataRoot = getDataRoot();
        if (!dataRoot) throw Object.assign(new Error('Ryujinx\'s data folder was not found.'), { code: 'no_ryujinx' });
        if (entry.type === 'prod.keys' || entry.type === 'title.keys') {
            const kind = entry.type === 'prod.keys' ? 'prod' : 'title';
            const target = path.join(dataRoot, 'system', `${kind}.keys`);
            if (!replace && fs.existsSync(target)) return { installed: false, reason: 'kept_existing' };
            const r = await withExport(entry.entryId, file => keys.installKeys({ dataRoot, source: file, type: kind }));
            onKeysChanged();
            return { installed: true, type: entry.type, backedUp: r.backedUp };
        }
        if (entry.type === 'firmware') {
            const r = await withExport(entry.entryId, async file => {
                const zip = `${file}.zip`;
                fs.renameSync(file, zip);
                try { return await keys.installFirmware({ dataRoot, source: zip, label: entry.version || entry.label || '', statusFile: statusFile(), isGameRunning }); }
                finally { fs.rmSync(zip, { force: true }); }
            });
            onKeysChanged();
            return { installed: true, type: 'firmware', ncaCount: r.ncaCount };
        }
        throw Object.assign(new Error('Unknown kind of vault item.'), { code: 'bad_type' });
    }

    /** netd events. Auto-sent keys install only when this device has none; anything I asked for installs at once. */
    const handled = new Set();   // vault.received job ids already installed (or being installed): a repeat never installs again
    async function onEvent(name, data) {
        if (!data) return;
        if (name === 'vault.received') {
            if (data.jobId) {
                if (handled.has(data.jobId)) return;
                handled.add(data.jobId);
                if (handled.size > 200) handled.delete(handled.values().next().value);
            }
            let result = null, error = null;
            try {
                result = { ...(await installEntry(data.entry, { replace: !data.auto })), entry: data.entry };
                if (data.auto) notify(result.installed ? `Received ${data.label || 'keys'} from ${data.fromName || 'a device'} and installed them` : `${data.fromName || 'A device'} sent ${data.label || 'keys'}. You already have keys here: open Keys and firmware to replace them`);
            } catch (e) {
                error = e;
                log(`[KEYS] could not install a received item: ${e.code || 'error'}`);
                notify(`Received ${data.label || 'keys'} but could not install it: ${e.message}`);
            }
            if (data.jobId) {
                const w = waiters.get(data.jobId);     // looked up after the install: request() may have started waiting meanwhile
                if (w) { waiters.delete(data.jobId); if (error) w.reject(error); else w.resolve(result); }
                else early.set(data.jobId, error ? { error } : { done: result });
            }
        } else if (name === 'vault.failed') {
            const w = data.jobId && waiters.get(data.jobId);
            if (w) { waiters.delete(data.jobId); w.reject(Object.assign(new Error(data.message || 'The other device did not send it.'), { code: data.code || 'failed' })); }
            else if (data.jobId) early.set(data.jobId, { fail: data });
        } else if (name === 'vault.sent') notify(`Sent ${data.label || 'keys'} to ${data.toName || 'a device'}`);
    }

    /** Ask a device for an entry and wait until it is installed. */
    async function request(deviceId, entryId) {
        const { jobId } = await devices.vaultRequest(deviceId, entryId);
        const hit = early.get(jobId);
        if (hit) {
            early.delete(jobId);
            if (hit.fail) throw Object.assign(new Error(hit.fail.message), { code: hit.fail.code });
            if (hit.error) throw hit.error;
            if (hit.done) return hit.done;
        }
        return new Promise((resolve, reject) => {
            const t = setTimeout(() => { waiters.delete(jobId); reject(Object.assign(new Error('Timed out waiting for the other device.'), { code: 'timeout' })); }, waitMs);
            if (t.unref) t.unref();
            waiters.set(jobId, { resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); } });
        });
    }

    return { available, status, add, installEntry, onEvent, request,
        remoteList: deviceId => devices.vaultRemoteList(deviceId),
        answer: (requestId, allow) => devices.vaultAnswer(requestId, allow),
        setAsk: askBeforeSending => devices.vaultSettings({ askBeforeSending }) };
}

module.exports = { createKeyVault };
