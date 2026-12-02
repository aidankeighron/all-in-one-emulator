// Content keys and hashes for library files.
//  - quickKey: "q1:" + sha256(u64le(size) + first 1 MiB + last 1 MiB). Reads at most 2 MiB. Finds moves and duplicate
//    candidates; two different files can in theory share one, so it never proves two files are the same.
//  - full sha256 in a worker thread, paused while a game is running.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Worker } = require('worker_threads');
const jsonstore = require('./jsonstore');

const MIB = 1024 * 1024;

async function quickKey(file) {
    const fh = await fs.promises.open(file, 'r');
    try {
        const { size } = await fh.stat();
        const head = Buffer.alloc(Math.min(size, MIB));
        const tail = Buffer.alloc(Math.min(size, MIB));
        if (head.length) await fh.read(head, 0, head.length, 0);
        if (tail.length) await fh.read(tail, 0, tail.length, Math.max(0, size - MIB));
        const len = Buffer.alloc(8);
        len.writeBigUInt64LE(BigInt(size));
        return 'q1:' + crypto.createHash('sha256').update(len).update(head).update(tail).digest('hex');
    } finally { await fh.close(); }
}

function createHashCache({ file, debounceMs = 2000 } = {}) {
    let data = { schemaVersion: 1, entries: {} };
    let writable = true;
    if (file) {
        const r = jsonstore.readVersioned(file, 1);
        if (r.value && r.value.entries && typeof r.value.entries === 'object') data = { schemaVersion: 1, entries: r.value.entries };
        if (r.newer) { writable = false; console.log('[ITEMS] newer file, not writing', file); }
    }
    let timer = null;
    const k = (root, p) => `${root}:${p}`;
    const cache = {
        get(root, p, stat) {
            const e = data.entries[k(root, p)];
            return e && e.size === stat.size && e.mtimeMs === stat.mtimeMs ? e : null;
        },
        put(root, p, stat, patch) {
            const key = k(root, p);
            const cur = data.entries[key];
            const same = cur && cur.size === stat.size && cur.mtimeMs === stat.mtimeMs;
            data.entries[key] = { size: stat.size, mtimeMs: stat.mtimeMs, contentKey: null, sha256: null, ...(same ? cur : {}), ...patch };
            cache.schedule();
        },
        prune(valid) {   // keep only entries whose key is in the Set
            for (const key of Object.keys(data.entries)) if (!valid.has(key)) delete data.entries[key];
        },
        schedule() {
            if (!file || !writable || timer) return;
            timer = setTimeout(() => { timer = null; cache.flush(); }, debounceMs);
            if (timer.unref) timer.unref();
        },
        flush() {
            if (timer) { clearTimeout(timer); timer = null; }
            if (!file || !writable) return;
            try { jsonstore.writeJsonAtomic(file, data); } catch (err) { console.error(`[ITEMS] could not write ${path.basename(file)}: ${err.message}`); }
        }
    };
    return cache;
}

// Full sha256 of files, one at a time (or `concurrency`), in a worker. While isBusy() is true the worker is paused.
function createFullHashQueue({ cache, isBusy = () => false, concurrency = 1, pollMs = 5000, workerFile = path.join(__dirname, 'hashworker.js') } = {}) {
    const queue = [];
    const running = new Set();
    let done = 0, total = 0, paused = false, stopped = false, poll = null;

    const progress = () => ({ done, total, pending: queue.length + running.size, paused: paused || !!isBusy() });
    function stateOf(job) { try { return fs.statSync(job.abs); } catch { return null; } }

    function applyBusy() {
        const busy = paused || !!isBusy();
        for (const r of running) r.worker.postMessage(busy ? 'pause' : 'resume');
        return busy;
    }
    function ensurePoll() {
        if (poll || stopped) return;
        poll = setInterval(() => { const busy = applyBusy(); if (!busy) pump(); if (!queue.length && !running.size) { clearInterval(poll); poll = null; } }, pollMs);
        if (poll.unref) poll.unref();
    }
    function pump() {
        if (stopped) return;
        ensurePoll();
        if (paused || isBusy()) return;
        while (running.size < concurrency && queue.length) {
            const job = queue.shift();
            const st = stateOf(job);
            if (!st) { done++; continue; }
            const worker = new Worker(workerFile);
            const r = { job, worker };
            running.add(r);
            const finish = () => { running.delete(r); worker.terminate().catch(() => {}); pump(); };
            worker.on('message', m => {
                if (m.done) {
                    done++;
                    if (cache) cache.put(job.root, job.path, st, { sha256: m.sha256 });
                    if (job.onDone) job.onDone(m.sha256);
                    finish();
                } else if (m.error) { done++; console.error(`[ITEMS] hash failed for ${job.path}: ${m.error}`); finish(); }
            });
            worker.on('error', err => { done++; console.error(`[ITEMS] hash worker: ${err.message}`); finish(); });
            worker.postMessage({ file: job.abs });
        }
    }
    return {
        enqueue(job) {
            const st = stateOf(job);
            const hit = st && cache && cache.get(job.root, job.path, st);
            if (hit && hit.sha256) return false;
            if (queue.some(j => j.abs === job.abs) || [...running].some(r => r.job.abs === job.abs)) return false;
            queue.push(job); total++;
            pump();
            return true;
        },
        pause() { paused = true; applyBusy(); },
        resume() { paused = false; applyBusy(); pump(); },
        pending: () => queue.length + running.size,
        progress,
        stop() { stopped = true; queue.length = 0; if (poll) clearInterval(poll); poll = null; for (const r of running) r.worker.terminate().catch(() => {}); running.clear(); }
    };
}

module.exports = { quickKey, createHashCache, createFullHashQueue };
