'use strict';

// Download queue for files that other paired devices have (S6). netd moves the bytes (resume, verify); this keeps the
// list across restarts, decides where each file goes, never overwrites a different file, and renames <dest>.part into place.
// Jobs: queued -> active (up to 2) -> done | failed | cancelled; paused is a flag netd reports while a game runs.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const jsonstore = require('./jsonstore');
const { safeName, RESERVED, MAX_NAME_BYTES } = require('./importer');

const MAX_ACTIVE = 2;
const SPACE_MARGIN = 200 * 1024 * 1024;
const BAD = /[\\/:*?"<>|\u0000-\u001f]/;

const pad2 = n => String(n).padStart(2, '0');

/** A file name from another device is only ever used as a base name. */
function safeFileName(name) {
    if (typeof name !== 'string' || !name || Buffer.byteLength(name) + '.part.json'.length > MAX_NAME_BYTES) return null;
    if (name !== path.basename(name) || name.startsWith('.') || BAD.test(name) || /[. ]$/.test(name) || RESERVED.test(name)) return null;
    return name;
}

/**
 * Where a catalog entry goes on this device.
 * @returns {{ root: 'games'|'media', abs: string } | { error: string }}
 */
function destFor(entry, { romsDir, mediaDir, manifest }) {
    if (entry.kind === 'game') {
        const g = entry.game || {};
        const file = safeFileName(g.fileName);
        if (!file) return { error: 'That game has an unsafe file name.' };
        const emu = (manifest.emulators || []).find(e => e.id === g.emulator) || (manifest.emulators || []).find(e => e.folders.includes(entry.categoryId));
        if (!emu) return { error: 'This device does not have an emulator for that game.' };
        const folder = emu.folders.includes(entry.categoryId) ? entry.categoryId : emu.folders[0];
        const ext = path.extname(file).slice(1).toLowerCase();
        if (!emu.extensions.includes(ext)) return { error: `${emu.name || emu.id} does not open .${ext} files.` };
        if (!romsDir) return { error: 'No games folder is set.' };
        return { root: 'games', abs: path.join(romsDir, folder, file) };
    }
    const m = entry.media || {};
    const file = safeFileName(m.fileName);
    if (!file) return { error: 'That file has an unsafe name.' };
    if (!mediaDir) return { error: 'No movies and shows folder is set.' };
    if (entry.kind === 'movie') {
        if (!String(entry.title || '').trim()) return { error: 'That movie has no usable title.' };
        const folder = safeName(entry.title) + (m.year ? ` (${m.year})` : '');
        return { root: 'media', abs: path.join(mediaDir, 'Movies', folder, file) };
    }
    if (entry.kind === 'episode') {
        if (!String(m.show || '').trim()) return { error: 'That episode has no show name.' };
        const season = m.season === 0 || m.season == null ? 'Specials' : `Season ${pad2(m.season)}`;
        return { root: 'media', abs: path.join(mediaDir, 'Series', safeName(m.show), season, file) };
    }
    return { error: 'Unknown kind of item.' };
}

function defaultFree(dir) {
    try { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch { return Infinity; }
}

function createDownloads({ file, devices, getPaths, manifest, hashFile, freeBytes = defaultFree, now = Date.now, log = console.log, onPlaced = () => {} }) {
    let jobs = [];
    {
        const r = jsonstore.readVersioned(file, 1);
        if (r.value && Array.isArray(r.value.jobs)) jobs = r.value.jobs;
    }
    // a job that was running when the menu closed is queued again; netd resumes from its .part
    for (const j of jobs) if (j.state === 'active') j.state = 'queued';
    const save = () => { try { jsonstore.writeJsonAtomic(file, { schemaVersion: 1, jobs }); } catch (e) { log(`[DOWNLOADS] could not save: ${e.message}`); } };
    const find = id => jobs.find(j => j.id === id);
    const live = j => j.state === 'queued' || j.state === 'active';
    let pumping = null;

    const existingDir = p => { let d = path.dirname(p); while (d && !fs.existsSync(d)) { const up = path.dirname(d); if (up === d) break; d = up; } return d; };

    /** Add a download for a catalog entry (an item another device has). */
    async function enqueue(entry) {
        if (!entry || !/^[0-9a-f]{64}$/.test(entry.sha256 || '') || !(entry.size >= 0)) throw Object.assign(new Error('That item cannot be downloaded.'), { code: 'invalid' });
        const dup = jobs.find(j => j.sha256 === entry.sha256 && live(j));
        if (dup) return dup;
        const paths = getPaths();
        const d = destFor(entry, { ...paths, manifest });
        if (d.error) throw Object.assign(new Error(d.error), { code: 'bad_dest' });
        const clash = jobs.find(j => live(j) && j.finalPath === d.abs);
        if (clash) throw Object.assign(new Error('A different file with this name is already being downloaded.'), { code: 'name_taken' });
        if (fs.existsSync(d.abs)) {
            const same = hashFile ? (await hashFile(d.abs)) === entry.sha256 : false;
            if (!same) throw Object.assign(new Error('A different file already has this name here.'), { code: 'name_taken' });
            const job = { id: crypto.randomUUID(), sha256: entry.sha256, size: entry.size, title: entry.title, kind: entry.kind, state: 'done', addedAt: now(), finalPath: d.abs, priority: 0, received: entry.size, note: 'You already have this file.' };
            jobs.push(job); save(); return job;
        }
        const free = freeBytes(existingDir(d.abs));
        if (free < entry.size + SPACE_MARGIN) throw Object.assign(new Error(`Not enough free space: needs ${Math.ceil((entry.size + SPACE_MARGIN) / 1e9 * 10) / 10} GB.`), { code: 'no_space' });
        const job = { id: crypto.randomUUID(), sha256: entry.sha256, size: entry.size, title: entry.title, kind: entry.kind, categoryId: entry.categoryId,
            state: 'queued', addedAt: now(), priority: 0, finalPath: d.abs, partPath: `${d.abs}.part`, root: d.root, received: 0, bytesPerSec: 0, sources: [], error: null };
        jobs.push(job); save();
        pump();
        return job;
    }

    function pump() {
        if (!pumping) pumping = run().finally(() => { pumping = null; });
        return pumping;
    }
    async function run() {
        for (;;) {
            const active = jobs.filter(j => j.state === 'active').length;
            const next = jobs.filter(j => j.state === 'queued').sort((a, b) => b.priority - a.priority || a.addedAt - b.addedAt)[0];
            if (!next || active >= MAX_ACTIVE) return;
            try {
                fs.mkdirSync(path.dirname(next.finalPath), { recursive: true });
                await devices.transferStart({ jobId: next.id.replace(/[^A-Za-z0-9_-]/g, ''), sha256: next.sha256, size: next.size, partPath: next.partPath });
                next.state = 'active'; next.error = null;
            } catch (e) {
                if (e.code === 'busy') return;                     // netd is full; try again when a job ends
                next.state = 'failed'; next.error = e.message || String(e.code || 'error');
            }
            save();
        }
    }

    /** netd events: transfer.progress / transfer.done / transfer.failed / transfer.paused */
    async function onEvent(name, data) {
        if (!data) return;
        const j = jobs.find(x => x.id.replace(/[^A-Za-z0-9_-]/g, '') === data.jobId);
        if (!j) return;
        if (name === 'transfer.progress') {
            if (j.state === 'cancelled' || j.state === 'done' || j.state === 'failed') return;
            j.received = data.received || 0; j.bytesPerSec = data.bytesPerSec || 0; j.sources = data.sources || []; j.netState = data.state;
            return;
        }
        if (name === 'transfer.failed') {
            j.state = 'failed'; j.error = (data.message) || 'The download failed.'; j.code = data.code; save();
            pump(); return;
        }
        if (name === 'transfer.done') {
            try {
                if (fs.existsSync(j.finalPath)) {
                    const same = hashFile ? (await hashFile(j.finalPath)) === j.sha256 : false;
                    if (!same) { j.state = 'failed'; j.error = 'A different file already has this name here.'; fs.rmSync(j.partPath, { force: true }); fs.rmSync(`${j.partPath}.json`, { force: true }); save(); pump(); return; }
                    fs.rmSync(j.partPath, { force: true });
                } else fs.renameSync(j.partPath, j.finalPath);
                fs.rmSync(`${j.partPath}.json`, { force: true });
                j.state = 'done'; j.received = j.size; j.bytesPerSec = 0; j.error = null;
                devices.transferForget && devices.transferForget(data.jobId).catch(() => {});
                save();
                onPlaced(j);
            } catch (e) { j.state = 'failed'; j.error = `Could not put the file in place: ${e.message}`; save(); }
            pump();
        }
    }

    async function cancel(id) {
        const j = find(id);
        if (!j) return null;
        if (j.state === 'active') { try { await devices.transferCancel(j.id.replace(/[^A-Za-z0-9_-]/g, ''), true); } catch { /* already gone */ } }
        if (live(j)) { j.state = 'cancelled'; fs.rmSync(j.partPath, { force: true }); fs.rmSync(`${j.partPath}.json`, { force: true }); }
        save(); pump(); return j;
    }
    function front(id) {
        const j = find(id);
        if (!j || !live(j)) return null;
        j.priority = Math.max(0, ...jobs.map(x => x.priority)) + 1;
        save(); pump(); return j;
    }
    function retry(id) {
        const j = find(id);
        if (!j || j.state !== 'failed') return null;
        j.state = 'queued'; j.error = null; save(); pump(); return j;
    }
    /** netd (re)started: its job list is empty, so whatever we think is active must be started again (it resumes from the .part). */
    function onNetdReady() {
        let changed = false;
        for (const j of jobs) if (j.state === 'active') { j.state = 'queued'; j.netState = undefined; changed = true; }
        if (changed) save();
        return pump();
    }
    function clearFinished() { jobs = jobs.filter(live); save(); }

    return { enqueue, list: () => jobs.map(j => ({ ...j })), cancel, front, retry, clearFinished, onEvent, pump, onNetdReady, destFor: e => destFor(e, { ...getPaths(), manifest }),
        activeCount: () => jobs.filter(j => j.state === 'active').length };
}

module.exports = { createDownloads, destFor, safeFileName, MAX_ACTIVE, SPACE_MARGIN };
