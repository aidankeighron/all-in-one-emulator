// Importer: watched folders -> review queue -> safe move into the managed library. Nothing moves without a decision.
// State: <dir>/watched.json, <dir>/review.json; the move journal belongs to safemove.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const jsonstore = require('../jsonstore');
const roms = require('../roms');
const { classify: defaultClassify, VIDEO_EXT, SUB_EXT } = require('./classify');

const MIN_AGE_MS = 60 * 1000;      // files modified more recently may still be copying
const MAX_DEPTH = 4;
const TRASH = '.emumenu-trash';
const hex = n => crypto.randomBytes(n).toString('hex');
const pad2 = n => String(n).padStart(2, '0');
const stripExt = n => n.slice(0, n.length - path.extname(n).length);

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const MAX_NAME_BYTES = 255;

// File-system safe folder name (also used for downloads from other devices, so both put things in the same folder)
function safeName(s) {
    let t = String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').replace(/^[\s.]+|[\s.]+$/g, '');
    while (Buffer.byteLength(t) > 200) t = t.slice(0, -1);
    t = t.replace(/[\s.]+$/g, '');
    if (RESERVED.test(t)) t = `${t}_`;       // CON, NUL, COM1 ... cannot be names on Windows
    return t || 'Unknown';
}

function sha256File(file) {
    return new Promise((resolve, reject) => {
        const h = crypto.createHash('sha256');
        fs.createReadStream(file).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
    });
}

function createImporter({
    manifest, dir, getRomsDir, getMediaDir, items, mover, journal,
    isBusy = () => false, hashFile = sha256File, findDuplicate = null,
    classify = defaultClassify, now = Date.now, log = console.log, minAgeMs = MIN_AGE_MS
}) {
    const watchedFile = path.join(dir, 'watched.json');
    const reviewFile = path.join(dir, 'review.json');
    let watched = [];
    let candidates = [];
    let watchedWritable = true, reviewWritable = true;
    let running = null;       // promise of the current commit run
    let progress = null;      // { total, done, current, failed }
    let cancelled = false;

    {
        const w = jsonstore.readVersioned(watchedFile, 1);
        if (w.newer) watchedWritable = false;       // written by a newer version: read it, never overwrite it
        if (w.value && Array.isArray(w.value.folders)) watched = w.value.folders;
        const r = jsonstore.readVersioned(reviewFile, 1);
        if (r.newer) reviewWritable = false;
        if (r.value && Array.isArray(r.value.candidates)) candidates = r.value.candidates;
    }
    const saveWatched = () => watchedWritable && jsonstore.writeJsonAtomic(watchedFile, { schemaVersion: 1, folders: watched });
    const saveReview = () => reviewWritable && jsonstore.writeJsonAtomic(reviewFile, { schemaVersion: 1, candidates });

    // ----- destinations -----
    function destFor(c) {
        const g = c.guess;
        const base = path.basename(c.source);
        if (g.kind === 'game' && g.categoryId) return { root: 'games', path: path.join(getRomsDir(), g.categoryId, base) };
        if (g.kind === 'movie') {
            const folder = safeName(g.title) + (g.year ? ` (${g.year})` : '');
            return { root: 'media', path: path.join(getMediaDir(), 'Movies', folder, base) };
        }
        if (g.kind === 'episode') {
            const season = g.season === 0 || g.season == null ? 'Specials' : `Season ${pad2(g.season)}`;
            return { root: 'media', path: path.join(getMediaDir(), 'Series', safeName(g.show), season, base) };
        }
        return null;
    }
    const rootDirFor = c => (c.dest && c.dest.root === 'media' ? getMediaDir() : getRomsDir());

    // ----- watched folders -----
    const listWatched = () => watched.map(w => ({ ...w }));
    function addWatched(p) {
        if (typeof p !== 'string' || !path.isAbsolute(p)) throw Object.assign(new Error('path must be absolute'), { code: 'invalid' });
        const abs = path.resolve(p);
        let st; try { st = fs.statSync(abs); } catch { throw Object.assign(new Error('folder not found'), { code: 'missing' }); }
        if (!st.isDirectory()) throw Object.assign(new Error('not a folder'), { code: 'invalid' });
        for (const managed of [getRomsDir(), getMediaDir()]) {
            if (abs === managed) throw Object.assign(new Error('the library folders themselves cannot be watched'), { code: 'invalid' });
        }
        let w = watched.find(x => x.path === abs);
        if (!w) { w = { id: hex(6), path: abs, addedAt: now(), lastScanAt: null }; watched.push(w); saveWatched(); }
        return { ...w };
    }
    function removeWatched(id) {
        const before = watched.length;
        watched = watched.filter(w => w.id !== id);
        candidates = candidates.filter(c => c.watchedId !== id || c.status === 'moving');
        saveWatched(); saveReview();
        return watched.length !== before;
    }

    // ----- scanning -----
    async function walk(root, depth, out) {
        let entries;
        try { entries = await fs.promises.readdir(root, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            if (e.name.startsWith('.') || e.name === TRASH) continue;
            const p = path.join(root, e.name);
            if (e.isDirectory()) { if (depth < MAX_DEPTH) await walk(p, depth + 1, out); }
            else if (e.isFile()) out.push(p);
        }
    }
    const inside = (p, root) => p === root || p.startsWith(root + path.sep);

    async function scan() {
        const t = now();
        const known = new Set(candidates.map(c => c.source));
        const managed = [getRomsDir(), getMediaDir()];
        let added = 0;
        // drop candidates whose file is gone
        candidates = candidates.filter(c => c.status === 'moving' || fs.existsSync(c.source));
        for (const w of watched) {
            const files = [];
            await walk(w.path, 0, files);
            const byBase = new Map();   // dir/basename-without-ext -> video candidate (for subtitle companions)
            const subs = [];
            for (const file of files) {
                if (managed.some(m => inside(file, m))) continue;
                const ext = path.extname(file).slice(1).toLowerCase();
                let st; try { st = await fs.promises.stat(file); } catch { continue; }
                if (t - st.mtimeMs < minAgeMs) continue;
                if (SUB_EXT.has(ext)) { subs.push({ file, st }); continue; }
                if (known.has(file)) { const ex = candidates.find(c => c.source === file); if (ex) byBase.set(stripExt(file), ex); continue; }
                const guess = await classify(file, { size: st.size, manifest });
                if (guess.kind === 'unknown') continue;
                const c = {
                    id: hex(6), source: file, watchedId: w.id, size: st.size, mtimeMs: st.mtimeMs,
                    contentKey: null, sha256: null, guess, duplicateOf: null, decision: null, dest: null,
                    companions: [], foundAt: t
                };
                c.dest = destFor(c);
                // sure guesses are ready to move; everything else waits for the owner
                if (guess.confidence === 'sure' && c.dest) c.decision = 'move';
                candidates.push(c); known.add(file); added++;
                byBase.set(stripExt(file), c);
            }
            for (const s of subs) {
                const owner = byBase.get(stripExt(s.file)) || byBase.get(stripExt(s.file).replace(/\.[a-z]{2,3}$/i, ''));   // "Movie.en.srt"
                if (owner && !owner.companions.some(x => x.source === s.file)) owner.companions.push({ source: s.file, size: s.st.size });
            }
            w.lastScanAt = t;
        }
        // duplicates by full hash, only when something with the same size already exists in the library
        if (findDuplicate) {
            for (const c of candidates) {
                if (c.status || c.duplicateOf !== null || c.guess.kind === 'archive') continue;
                try {
                    const dup = await findDuplicate(c, hashFile);
                    if (dup) { c.duplicateOf = dup.itemId; c.sha256 = dup.sha256 || c.sha256; c.decision = 'skip'; c.dupReason = 'Already in your library'; }
                } catch (err) { log(`[IMPORT] duplicate check failed for ${c.source}: ${err.message}`); }
            }
        }
        saveWatched(); saveReview();
        return { added, total: candidates.length };
    }

    // ----- review -----
    const review = () => ({
        candidates: candidates.map(c => ({ ...c })),
        counts: {
            ready: candidates.filter(c => c.decision === 'move').length,
            needsDecision: candidates.filter(c => c.decision == null && c.duplicateOf == null).length,
            duplicates: candidates.filter(c => c.duplicateOf != null).length,
            total: candidates.length
        },
        progress: progress && { ...progress }
    });

    // patch: { decision?, categoryId?, title?, year?, show?, season?, episode? }
    function decide(id, patch = {}) {
        const c = candidates.find(x => x.id === id);
        if (!c || c.status === 'moving') return null;
        if (patch.decision !== undefined) {
            if (![null, 'move', 'skip', 'trash'].includes(patch.decision)) throw Object.assign(new Error('bad decision'), { code: 'invalid' });
            c.decision = patch.decision;
        }
        const g = c.guess;
        if (patch.categoryId !== undefined) {
            g.categoryId = patch.categoryId;
            g.kind = ['wii', 'gamecube', 'switch'].includes(patch.categoryId) ? 'game' : patch.categoryId === 'series' ? 'episode' : patch.categoryId === 'movies' ? 'movie' : g.kind;
            if (g.kind === 'game' && !manifest.emulators.some(e => e.folders.includes(patch.categoryId))) throw Object.assign(new Error('unknown console'), { code: 'invalid' });
        }
        for (const k of ['title', 'show']) if (typeof patch[k] === 'string') g[k] = patch[k].trim();
        for (const k of ['year', 'season', 'episode']) if (patch[k] !== undefined) g[k] = patch[k] === null ? undefined : Number(patch[k]);
        if (patch.categoryId !== undefined || patch.title !== undefined || patch.show !== undefined || patch.year !== undefined || patch.season !== undefined) {
            c.dest = destFor(c);
            if (g.confidence === 'none' && c.dest) g.confidence = 'guess';
        }
        if (c.decision === 'move' && !c.dest) c.decision = null;     // nowhere to put it yet
        saveReview();
        return { ...c };
    }

    // ----- moving -----
    const today = () => new Date(now()).toISOString().slice(0, 10);
    const trashOpts = (c, jobId) => {
        const w = watched.find(x => x.id === c.watchedId);
        const root = w ? w.path : path.dirname(c.source);
        return { trashRoot: root, trashDate: today(), relForTrash: path.relative(root, c.source) };
    };

    async function moveOne(c) {
        const job = hex(8);
        c.status = 'moving';
        const guessRoot = rootDirFor(c);
        const stagingDir = path.join(guessRoot, '.emumenu', 'staging', job);
        try {
            if (c.decision === 'trash') {
                await mover.trashFile({ job, source: c.source, ...trashOpts(c) });
                mover.markDone(job, '');
                return { ok: true };
            }
            if (c.guess.kind === 'archive') return await unpackArchive(c, job);
            const moved = await mover.moveFile({ job, source: c.source, destPath: c.dest.path, stagingDir, sha256: c.sha256 || undefined, ...trashOpts(c) });
            let itemId = '';
            if (c.dest.root === 'games' && items) {
                await items.refresh();
                const rec = items.byPath('games', path.relative(getRomsDir(), moved.dest).split(path.sep).join('/'));
                if (rec) itemId = rec.id;
            }
            mover.markDone(job, itemId);
            // subtitles follow the video: same folder, same base name
            for (const s of c.companions || []) {
                try {
                    const sj = hex(8);
                    const base = path.basename(s.source);
                    const dest = path.join(path.dirname(moved.dest), base);
                    await mover.moveFile({ job: sj, source: s.source, destPath: dest, stagingDir, ...trashOpts({ ...c, source: s.source }) });
                    mover.markDone(sj, '');
                } catch (err) { log(`[IMPORT] subtitle ${s.source} not moved: ${err.message}`); }
            }
            return { ok: true, dest: moved.dest, itemId };
        } catch (err) {
            c.status = undefined;
            return { ok: false, error: err.code === 'IN_USE' ? 'in use, try again' : err.message };
        }
    }

    // Archives: unpack into staging next to the library, put the games/videos inside through the same safe move, trash the archive last
    async function unpackArchive(c, job) {
        const staging = path.join(getRomsDir(), '.emumenu', 'staging', `${job}-unpack`);
        await fs.promises.mkdir(staging, { recursive: true });
        try {
            const kind = await roms.archiveKind(c.source);
            const wanted = new Set([...manifest.emulators.flatMap(e => e.extensions), ...VIDEO_EXT]);
            let files;
            if (kind === 'zip') files = await roms.extractZip(c.source, staging, wanted);
            else if (kind === 'rar') files = await roms.extractRar(c.source, staging, wanted);
            else if (kind === '7z') { const bin = roms.findSevenZip(); if (!bin) throw new Error('7-Zip is needed for .7z files'); await roms.extractWithSevenZip(bin, c.source, staging); files = (await roms.walkFiles(staging)).filter(f => wanted.has(path.extname(f.name).slice(1).toLowerCase())); }
            else throw new Error(await roms.describeNonZip(c.source) || 'not an archive');
            if (!files.length) throw new Error('nothing playable inside');
            for (const f of files) {
                const guess = await classify(f.file, { size: fs.statSync(f.file).size, manifest });
                const child = { source: f.file, guess, watchedId: c.watchedId, companions: [], sha256: null };
                child.dest = destFor(child);
                if (!child.dest) throw new Error(`could not place ${f.name}`);
                const cj = hex(8);
                await mover.moveFile({ job: cj, source: f.file, destPath: child.dest.path, stagingDir: staging, trashRoot: staging, trashDate: 'x', relForTrash: f.name });
                mover.markDone(cj, '');
            }
            await mover.trashFile({ job, source: c.source, ...trashOpts(c) });
            mover.markDone(job, '');
            if (items) await items.refresh();
            return { ok: true };
        } finally { fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {}); }
    }

    // Runs every candidate whose decision is 'move' or 'trash', one at a time. Safe to call while a run is going (returns it).
    // opts.ids: only these candidates; opts.noTrash: never trash (what the automatic sort uses: it only moves what is sure)
    function commit(opts = {}) {
        if (running) return Array.isArray(opts.ids) ? running.then(() => commit(opts)) : running;   // a run is going: a single file waits its turn
        const ids = Array.isArray(opts.ids) ? new Set(opts.ids) : null;
        const todo = candidates.filter(c => (!ids || ids.has(c.id)) && ((c.decision === 'move' && c.dest && c.duplicateOf == null) || (c.decision === 'trash' && !opts.noTrash)));
        cancelled = false;
        progress = { total: todo.length, done: 0, current: null, failed: [] };
        running = (async () => {
            for (const c of todo) {
                if (cancelled) break;
                while (isBusy()) await new Promise(r => setTimeout(r, 1000));   // pauses while a game runs
                progress.current = path.basename(c.source);
                const r = await moveOne(c);
                if (r.ok) candidates = candidates.filter(x => x !== c);
                else progress.failed.push({ source: c.source, error: r.error });
                progress.done++;
                saveReview();
            }
            progress.current = null;
            const result = { ...progress };
            running = null;
            return result;
        })();
        return running;
    }
    const cancel = () => { cancelled = true; };

    // ----- history and recovery -----
    const recent = () => journal.recent({ days: 30 });
    async function undo(job) {
        const entry = journal.recent({ days: 30 }).find(r => r.job === job);
        const root = entry && entry.dest && entry.dest.startsWith(getMediaDir() + path.sep) ? getMediaDir() : getRomsDir();
        const res = await mover.undo(job, { trashRoot: root, trashDate: today(), stagingDir: path.join(root, '.emumenu', 'staging', `${job}~undo`) });
        if (items) await items.refresh();
        return res;
    }
    async function recover() {
        const res = await mover.recover();
        let back = 0;
        for (const r of res) {
            if (r.outcome !== 'requeue') continue;
            if (!candidates.some(c => c.source === r.source) && fs.existsSync(r.source)) {
                const w = watched.find(x => inside(r.source, x.path));
                const st = fs.statSync(r.source);
                const c = { id: hex(6), source: r.source, watchedId: w ? w.id : null, size: st.size, mtimeMs: st.mtimeMs, contentKey: null, sha256: null,
                    guess: await classify(r.source, { size: st.size, manifest }), duplicateOf: null, decision: null, dest: null, companions: [], foundAt: now() };
                c.dest = destFor(c);
                candidates.push(c); back++;
            }
        }
        if (back) saveReview();
        return res;
    }

    return { listWatched, addWatched, removeWatched, scan, review, decide, commit, cancel, recent, undo, recover, progress: () => progress && { ...progress }, isRunning: () => !!running };
}

module.exports = { createImporter, safeName, sha256File, RESERVED, MAX_NAME_BYTES };
