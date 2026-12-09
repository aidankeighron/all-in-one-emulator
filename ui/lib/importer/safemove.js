// Crash-safe move of one file into the managed library (S2, Decisions 5-7).
//  - rename first (same volume, atomic);
//  - on EXDEV: copy to staging on the destination volume, fsync, sha256 of source and copy must match, rename staging
//    into place, then rename the source into <trashRoot>/.emumenu-trash/<date>/<rel> (same volume as the source).
//  - a source is NEVER unlinked. The only files ever deleted are our own staging files and a dest that failed
//    verification while its source still exists.
// Every step is journalled before (plan) or after (copied, verified, placed, source-trashed) it happens, so recover()
// can finish or roll back any job after a crash. See plans/console-platform/S2-local-importer.md for the rule.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { lastOf } = require('./journal');

const CHUNK = 1024 * 1024;

function codeError(code, message, extra = {}) {
    return Object.assign(new Error(message), { code }, extra);
}

function isInUse(err) {
    if (!err) return false;
    return err.code === 'EBUSY' || err.code === 'EPERM' || (process.platform === 'win32' && err.code === 'EACCES');
}

function inUseError(err, file) {
    return codeError('IN_USE', `in use, try again: ${file}`, { cause: err });
}

async function exists(p) {
    if (!p) return false;
    try { await fs.promises.lstat(p); return true; } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
        throw e;
    }
}

async function uniquePath(p) {
    const dir = path.dirname(p), ext = path.extname(p), base = path.basename(p, ext);
    for (let n = 1; ; n++) {
        const c = n === 1 ? p : path.join(dir, `${base} (${n})${ext}`);
        if (!(await exists(c))) return c;
    }
}

// mkdir -p that reports which directories it created (deepest first), so a failed job can remove them again.
async function mkdirp(dir) {
    const missing = [];
    let d = path.resolve(dir);
    while (!(await exists(d))) {
        missing.push(d);
        const up = path.dirname(d);
        if (up === d) break;
        d = up;
    }
    if (missing.length) await fs.promises.mkdir(dir, { recursive: true });
    return missing;
}

async function removeCreatedDirs(created) {
    for (const d of created || []) { try { await fs.promises.rmdir(d); } catch { return; } }
}

async function fsyncDir(dir) {
    if (process.platform === 'win32') return;
    try { const fh = await fs.promises.open(dir, 'r'); try { await fh.sync(); } finally { await fh.close(); } } catch {}
}

async function sha256File(file) {
    const h = crypto.createHash('sha256');
    const fh = await fs.promises.open(file, 'r');
    try {
        const buf = Buffer.allocUnsafe(CHUNK);
        for (;;) {
            const { bytesRead } = await fh.read(buf, 0, CHUNK, null);
            if (!bytesRead) break;
            h.update(buf.subarray(0, bytesRead));
        }
    } finally { await fh.close(); }
    return h.digest('hex');
}

// Copies src to dst (which must not exist), fsyncs dst, returns sha256 of the bytes read from src.
async function copyAndHash(src, dst) {
    const h = crypto.createHash('sha256');
    const inp = await fs.promises.open(src, 'r');
    try {
        const out = await fs.promises.open(dst, 'wx');
        try {
            const buf = Buffer.allocUnsafe(CHUNK);
            for (;;) {
                const { bytesRead } = await inp.read(buf, 0, CHUNK, null);
                if (!bytesRead) break;
                h.update(buf.subarray(0, bytesRead));
                let off = 0;
                while (off < bytesRead) off += (await out.write(buf, off, bytesRead - off)).bytesWritten;
            }
            await out.sync();
        } finally { await out.close(); }
    } finally { await inp.close(); }
    return h.digest('hex');
}

async function unlinkQuiet(p) {
    try { await fs.promises.unlink(p); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

function isoDate(t) {
    const d = new Date(t);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function safeRel(rel, fallback) {
    if (!rel || path.isAbsolute(rel)) return fallback;
    const n = path.normalize(rel);
    if (n.split(/[\\/]/).some(s => s === '..') || n === '.') return fallback;
    return n;
}

function trashPathFor(trashRoot, trashDate, rel) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trashDate)) throw codeError('BAD_ARGS', `bad trashDate ${trashDate}`);
    return path.join(trashRoot, '.emumenu-trash', trashDate, rel);
}

function summarize(entries) {
    const plan = lastOf(entries, 'plan');
    const tp = lastOf(entries, 'trash-planned');
    const st = lastOf(entries, 'source-trashed');
    const ver = lastOf(entries, 'verified');
    const copied = lastOf(entries, 'copied');
    return {
        plan,
        staging: (copied && copied.staging) || (plan && plan.staging) || null,
        verifiedSha: ver ? ver.sha256 : null,
        placed: entries.some(e => e.op === 'placed'),
        trashPlanned: tp ? tp.trash : (plan ? plan.trash || null : null),
        trashed: st ? st.trash : null,
        done: lastOf(entries, 'done'),
        failed: lastOf(entries, 'failed'),
        undone: entries.some(e => e.op === 'undone'),
    };
}

function createSafeMover({ journal, rename = fs.promises.rename, now = Date.now, log = () => {}, hooks = {} } = {}) {
    if (!journal) throw new Error('createSafeMover needs a journal');
    const j = (job, op, extra = {}) => journal.append({ t: now(), job, op, ...extra });
    const jQuiet = (job, op, extra) => { try { j(job, op, extra); } catch (e) { log('[IMPORT] journal write failed', e.message); } };

    function jobEntries(job) { return journal.readAll().filter(e => e.job === job); }

    // Renames `file` into its planned trash path (picking ' (2)' if that got taken), journals source-trashed.
    async function moveToTrash(job, file, plannedTrash) {
        let trash = plannedTrash;
        await fs.promises.mkdir(path.dirname(trash), { recursive: true });
        if (await exists(trash)) { trash = await uniquePath(trash); j(job, 'trash-planned', { trash }); }
        await rename(file, trash);
        await fsyncDir(path.dirname(trash));
        await fsyncDir(path.dirname(file));
        j(job, 'source-trashed', { trash });
        return trash;
    }

    async function doMove(a) {
        const { job, source, destPath, stagingDir, trashRoot, sha256: knownSha = null, undoOf } = a;
        if (!job || !path.isAbsolute(source || '') || !path.isAbsolute(destPath || '')) throw codeError('BAD_ARGS', 'job, absolute source and destPath are required');
        if (!stagingDir || !trashRoot) throw codeError('BAD_ARGS', 'stagingDir and trashRoot are required');
        const trashDate = a.trashDate || isoDate(now());
        const rel = safeRel(a.relForTrash, path.basename(source));
        const st = await fs.promises.stat(source);
        if (!st.isFile()) throw codeError('BAD_ARGS', `not a file: ${source}`);

        const created = await mkdirp(path.dirname(destPath));
        const dest = await uniquePath(destPath);
        const base = { source, dest, size: st.size, sha256: knownSha, trashRoot, ...(undoOf ? { undoOf } : {}) };

        j(job, 'plan', { ...base, mode: 'rename' });
        try {
            await rename(source, dest);
            await fsyncDir(path.dirname(dest));
            await fsyncDir(path.dirname(source));
            j(job, 'placed');
            log('[IMPORT] renamed', source, '->', dest);
            return { dest, mode: 'rename', sha256: null };
        } catch (e) {
            if (e.code !== 'EXDEV') {
                await removeCreatedDirs(created);
                jQuiet(job, 'failed', { reason: isInUse(e) ? 'in-use' : (e.code || e.message) });
                throw isInUse(e) ? inUseError(e, source) : e;
            }
        }

        // Cross-volume: copy, verify, place, trash.
        const staging = path.join(stagingDir, `${job}.part`);
        const trash = await uniquePath(trashPathFor(trashRoot, trashDate, rel));
        j(job, 'plan', { ...base, mode: 'copy', staging, trash });
        let placed = false;
        try {
            await fs.promises.mkdir(stagingDir, { recursive: true });
            await unlinkQuiet(staging);
            const srcSha = await copyAndHash(source, staging);
            j(job, 'copied', { staging });
            if (knownSha && knownSha !== srcSha) throw codeError('SOURCE_CHANGED', `source changed since it was hashed: ${source}`);
            if (hooks.afterCopy) await hooks.afterCopy(staging);
            const copySha = await sha256File(staging);
            if (copySha !== srcSha) throw codeError('VERIFY_FAILED', `copy does not match source: ${source}`);
            j(job, 'verified', { sha256: srcSha });
            if (await exists(dest)) throw codeError('DEST_EXISTS', `destination appeared: ${dest}`);
            await rename(staging, dest);
            placed = true;
            await fsyncDir(path.dirname(dest));
            j(job, 'placed');
            await moveToTrash(job, source, trash);
            log('[IMPORT] copied', source, '->', dest);
            return { dest, mode: 'copy', sha256: srcSha };
        } catch (e) {
            if (placed) {
                // Trashing the source failed after the copy was placed. Only roll back while the source is still
                // there; otherwise leave the job open so recover() finishes it.
                if (!(await exists(source).catch(() => false))) throw e;
                try { await rename(dest, staging); } catch (e2) { log('[IMPORT] rollback failed', e2.message); throw e; }
            }
            try { await unlinkQuiet(staging); } catch {}
            await removeCreatedDirs(created);
            jQuiet(job, 'failed', { reason: isInUse(e) ? 'in-use' : (e.code || e.message) });
            throw isInUse(e) ? inUseError(e, source) : e;
        }
    }

    async function moveFile(args) {
        return doMove({ ...args, undoOf: undefined });
    }

    async function trashFile({ job, source, trashRoot, trashDate, relForTrash }) {
        if (!job || !path.isAbsolute(source || '') || !trashRoot) throw codeError('BAD_ARGS', 'job, absolute source and trashRoot are required');
        const st = await fs.promises.stat(source);
        const rel = safeRel(relForTrash, path.basename(source));
        const trash = await uniquePath(trashPathFor(trashRoot, trashDate || isoDate(now()), rel));
        j(job, 'plan', { kind: 'trash', source, dest: trash, size: st.size, sha256: null, mode: 'rename', trash, trashRoot });
        try {
            return { trash: await moveToTrash(job, source, trash) };
        } catch (e) {
            if (await exists(source).catch(() => true)) {
                jQuiet(job, 'failed', { reason: isInUse(e) ? 'in-use' : (e.code || e.message) });
                throw isInUse(e) ? inUseError(e, source) : e;
            }
            throw e; // renamed but not journalled: recover() closes it
        }
    }

    function markDone(job, itemId) { j(job, 'done', { itemId: itemId ?? null }); }

    function undoJobId(job) {
        const used = new Set(journal.readAll().map(e => e.job));
        for (let n = 1; ; n++) { const id = n === 1 ? `${job}~undo` : `${job}~undo-${n}`; if (!used.has(id)) return id; }
    }

    // Puts `from` back at `to` (or `to (2)`) by rename. Used to restore a trashed source.
    async function restoreByRename(U, job, P, from, to, extra) {
        await mkdirp(path.dirname(to));
        const target = await uniquePath(to);
        j(U, 'plan', { undoOf: job, source: from, dest: target, size: P.size, sha256: P.sha256 || null, mode: 'rename', ...extra });
        try { await rename(from, target); } catch (e) {
            jQuiet(U, 'failed', { reason: isInUse(e) ? 'in-use' : (e.code || e.message) });
            throw isInUse(e) ? inUseError(e, from) : e;
        }
        await fsyncDir(path.dirname(target));
        j(U, 'placed');
        return target;
    }

    // opts: trashRoot / trashDate / relForTrash for the library-side copy when the original source is restored from
    // trash (default trashRoot: the dest's folder, i.e. <dest dir>/.emumenu-trash/...), stagingDir for a reverse copy.
    async function undo(job, opts = {}) {
        const info = summarize(jobEntries(job));
        const P = info.plan;
        if (!P || P.undoOf || !info.done || info.undone) throw codeError('NOT_UNDOABLE', `nothing to undo for ${job}`);
        const U = undoJobId(job);
        const date = opts.trashDate || isoDate(now());

        if (P.kind === 'trash') {
            const T = info.trashed || P.dest;
            if (!(await exists(T))) throw codeError('TRASH_MISSING', `trashed file is gone: ${T}`);
            const restored = await restoreByRename(U, job, P, T, P.source, { kind: 'untrash' });
            j(job, 'undone'); // before the sub-job's done, so a crash in between still leaves the job undone
            j(U, 'done', { itemId: null });
            return { job, restored, mode: 'rename' };
        }

        const D = P.dest;
        if (!(await exists(D))) throw codeError('DEST_MISSING', `imported file is gone: ${D}`);
        const libTrashRoot = opts.trashRoot || path.dirname(D);
        const libRel = safeRel(opts.relForTrash, path.basename(D));
        const T = info.trashed;

        if (T && (await exists(T))) {
            // Original came across volumes and sits in trash: rename it back, then trash the library copy.
            const Dtrash = await uniquePath(trashPathFor(libTrashRoot, date, libRel));
            const restored = await restoreByRename(U, job, P, T, P.source, { kind: 'restore', restoreFrom: T, libraryFile: D, trash: Dtrash });
            try { await moveToTrash(U, D, Dtrash); } catch (e) {
                if (await exists(D).catch(() => false)) {
                    try { await rename(restored, T); jQuiet(U, 'failed', { reason: isInUse(e) ? 'in-use' : (e.code || e.message) }); } catch {}
                    throw isInUse(e) ? inUseError(e, D) : e;
                }
                throw e;
            }
            j(job, 'undone'); // before the sub-job's done, so a crash in between still leaves the job undone
            j(U, 'done', { itemId: null });
            return { job, restored, mode: 'rename' };
        }

        // Same-volume move (or trash emptied): move the library file back with the normal safe procedure.
        const stagingDir = opts.stagingDir || (P.trashRoot ? path.join(P.trashRoot, '.emumenu-trash', '.staging') : path.dirname(P.source));
        const r = await doMove({
            job: U, source: D, destPath: P.source, stagingDir, trashRoot: libTrashRoot, trashDate: date,
            relForTrash: libRel, sha256: info.verifiedSha || P.sha256 || null, undoOf: job,
        });
        j(job, 'undone');
        j(U, 'done', { itemId: null });
        return { job, restored: r.dest, mode: r.mode };
    }

    async function recoverJob(job, entries) {
        const info = summarize(entries);
        const P = info.plan;
        if (!P) { j(job, 'failed', { reason: 'interrupted' }); return { job, source: null, outcome: 'failed', reason: 'interrupted before plan' }; }
        const undoOf = P.undoOf || undefined;
        const res = (outcome, reason) => ({ job, source: P.source, dest: P.dest, outcome, reason, ...(undoOf ? { undoOf } : {}) });
        const done = reason => {
            if (undoOf && !journal.readAll().some(e => e.job === undoOf && e.op === 'undone')) j(undoOf, 'undone');
            j(job, 'done', { itemId: null });
            return res('done', reason);
        };
        const failed = (reason, requeue) => {
            j(job, 'failed', { reason });
            return res(requeue && !undoOf ? 'requeue' : 'failed', reason);
        };

        if (info.trashed) return done('source already in trash');

        // Trash-only job (trashFile).
        if (P.kind === 'trash') {
            if (await exists(P.source)) return failed('interrupted', true);
            const T = info.trashPlanned;
            if (await exists(T)) { j(job, 'source-trashed', { trash: T }); return done('source was trashed'); }
            return failed('source missing', false);
        }

        let placed = info.placed;
        if (!placed) {
            if (P.mode === 'rename') {
                const from = P.restoreFrom || P.source;
                if (await exists(from)) return failed('interrupted', true);
                if (await exists(P.dest)) { j(job, 'placed'); placed = true; }
                else return failed('source missing', false);
            } else {
                // copy mode, not yet placed: the source has not been touched.
                const staging = info.staging;
                if (info.verifiedSha && !(await exists(staging)) && (await exists(P.dest)) &&
                    (await sha256File(P.dest)) === info.verifiedSha) {
                    j(job, 'placed'); placed = true; // staging was renamed into place just before the crash
                } else {
                    if (staging) await unlinkQuiet(staging);
                    return failed('interrupted', await exists(P.source));
                }
            }
        }

        // placed, source not trashed
        if (P.mode === 'rename') {
            if (P.kind === 'restore') {
                // Original is back; the library copy still has to go to trash.
                if (await exists(P.libraryFile)) await moveToTrash(job, P.libraryFile, info.trashPlanned);
            }
            return done('placed by rename');
        }

        const sha = info.verifiedSha || P.sha256;
        const T = info.trashPlanned;
        const srcThere = await exists(P.source);
        if (await exists(P.dest)) {
            if (sha && (await sha256File(P.dest)) === sha) {
                if (srcThere) await moveToTrash(job, P.source, T);
                else if (await exists(T)) j(job, 'source-trashed', { trash: T });
                return done('copy verified');
            }
            if (srcThere) { await fs.promises.unlink(P.dest); return failed('copy failed verification; kept source', false); }
            if (await exists(T)) {
                await rename(T, P.source);
                await fs.promises.unlink(P.dest);
                return failed('copy failed verification; source restored from trash', false);
            }
            return failed('copy failed verification and source missing; kept copy', false);
        }
        // dest missing (rolled back just before the crash)
        if (srcThere) { if (info.staging) await unlinkQuiet(info.staging); return failed('interrupted', true); }
        if (await exists(T)) { await rename(T, P.source); return failed('interrupted; source restored from trash', true); }
        if (info.staging && (await exists(info.staging)) && sha && (await sha256File(info.staging)) === sha) {
            await rename(info.staging, P.dest);
            return done('copy put back from staging');
        }
        return failed('source and copy missing', false);
    }

    async function recover() {
        const out = [];
        for (const { job, entries } of journal.openJobs()) {
            try { out.push(await recoverJob(job, entries)); } catch (e) {
                // Job stays open (nothing journalled) and is retried at the next start.
                log('[IMPORT] recovery error', job, e.message);
                const P = lastOf(entries, 'plan');
                out.push({ job, source: P ? P.source : null, outcome: 'failed', reason: `recovery error: ${e.code || e.message}`, open: true });
            }
        }
        return out;
    }

    return { moveFile, trashFile, undo, recover, markDone };
}

module.exports = { createSafeMover, sha256File, uniquePath, isoDate };
