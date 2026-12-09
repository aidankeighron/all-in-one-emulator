// Append-only move journal for the importer (S2). One JSON object per line, fsync after each line.
// Entry shapes are in plans/console-platform/S2-local-importer.md (JournalEntry). Extra fields safemove adds:
//   plan: staging, trash, trashRoot (copy mode), undoOf + kind:'restore' + restoreFrom (undo sub-jobs)
//   trash-planned: { trash }  (the planned trash path was taken, this replaces it)
// A job may have several `plan` lines (rename attempt, then copy after EXDEV); the last one wins.
const fs = require('fs');
const path = require('path');

const CLOSING = new Set(['done', 'failed', 'undone']);

function fsyncDir(dir) {
    if (process.platform === 'win32') return;
    try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch {}
}

function groupByJob(entries) {
    const jobs = new Map();
    for (const e of entries) {
        if (!jobs.has(e.job)) jobs.set(e.job, []);
        jobs.get(e.job).push(e);
    }
    return jobs;
}

function lastOf(entries, op) {
    for (let i = entries.length - 1; i >= 0; i--) if (entries[i].op === op) return entries[i];
    return null;
}

function createJournal(file, { fsync = true } = {}) {
    function append(entry) {
        if (!entry || typeof entry.job !== 'string' || typeof entry.op !== 'string') throw new Error('journal entry needs job and op');
        const dir = path.dirname(file);
        const fresh = !fs.existsSync(file);
        if (fresh) fs.mkdirSync(dir, { recursive: true });
        const fd = fs.openSync(file, 'a+');
        try {
            let prefix = '';
            const { size } = fs.fstatSync(fd);
            if (size > 0) {
                // A torn last line (power cut mid-write) must not swallow this entry.
                const last = Buffer.alloc(1);
                fs.readSync(fd, last, 0, 1, size - 1);
                if (last[0] !== 0x0a) prefix = '\n';
            }
            const buf = Buffer.from(prefix + JSON.stringify(entry) + '\n', 'utf8');
            let off = 0;
            while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
            if (fsync) fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        if (fresh && fsync) fsyncDir(dir);
    }

    function readAll() {
        let text;
        try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
        const out = [];
        for (const line of text.split('\n')) {
            if (!line.trim()) continue;
            let e;
            try { e = JSON.parse(line); } catch { continue; } // torn line
            if (e && typeof e.job === 'string' && typeof e.op === 'string') out.push(e);
        }
        return out;
    }

    function openJobs() {
        const out = [];
        for (const [job, entries] of groupByJob(readAll())) {
            if (entries.some(e => CLOSING.has(e.op))) continue;
            out.push({ job, entries });
        }
        return out;
    }

    function recent({ days = 30, now = Date.now() } = {}) {
        const since = now - days * 86400000;
        const out = [];
        for (const [job, entries] of groupByJob(readAll())) {
            const plan = lastOf(entries, 'plan');
            const done = lastOf(entries, 'done');
            if (!plan || plan.undoOf || !done || entries.some(e => e.op === 'undone')) continue;
            if (done.t < since) continue;
            out.push({ job, source: plan.source, dest: plan.dest, t: done.t, itemId: done.itemId ?? null });
        }
        return out.sort((a, b) => b.t - a.t);
    }

    return { file, append, readAll, openJobs, recent };
}

module.exports = { createJournal, groupByJob, lastOf };
