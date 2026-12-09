const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createJournal } = require('../ui/lib/importer/journal');
const { createSafeMover } = require('../ui/lib/importer/safemove');

const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const ops = (journal, job) => journal.readAll().filter(e => e.job === job).map(e => e.op);

// Two fake "volumes": renames between volA and volB throw EXDEV.
function setup(t, { hooks } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safemove-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const volA = path.join(root, 'volA'), volB = path.join(root, 'volB');
    fs.mkdirSync(path.join(volA, 'watched', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(volB, 'roms'), { recursive: true });
    const vol = p => path.relative(root, p).split(path.sep)[0];
    const calls = [];
    const rename = async (a, b) => {
        calls.push([a, b]);
        if (vol(a) !== vol(b)) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
        return fs.promises.rename(a, b);
    };
    const journal = createJournal(path.join(root, 'config', 'import', 'journal.jsonl'), { fsync: false });
    const mover = createSafeMover({ journal, rename, hooks });
    const watched = path.join(volA, 'watched');
    const args = (job, src, destPath, extra = {}) => ({
        job, source: src, destPath,
        stagingDir: path.join(path.dirname(destPath).startsWith(volB) ? path.join(volB, 'roms') : watched, '.emumenu', 'staging'),
        trashRoot: watched, trashDate: '2026-12-09', relForTrash: path.relative(watched, src), ...extra,
    });
    return { root, volA, volB, watched, journal, mover, calls, args };
}

test('safemove: same-volume move is a single rename, no trash, journal plan+placed', async t => {
    const s = setup(t);
    const src = path.join(s.watched, 'sub', 'Game.iso');
    fs.writeFileSync(src, 'game-bytes');
    const destPath = path.join(s.volA, 'library', 'wii', 'Game.iso');
    const r = await s.mover.moveFile(s.args('j1', src, destPath));
    assert.deepEqual(r, { dest: destPath, mode: 'rename', sha256: null });
    assert.equal(fs.readFileSync(destPath, 'utf8'), 'game-bytes');
    assert.equal(fs.existsSync(src), false);
    assert.equal(fs.existsSync(path.join(s.watched, '.emumenu-trash')), false);
    assert.equal(s.calls.length, 1);
    assert.deepEqual(ops(s.journal, 'j1'), ['plan', 'placed']);
    assert.equal(s.journal.openJobs().length, 1); // open until the caller marks it done
    s.mover.markDone('j1', 'item-1');
    assert.equal(s.journal.openJobs().length, 0);
    const recent = s.journal.recent();
    assert.equal(recent.length, 1);
    assert.equal(recent[0].itemId, 'item-1');
    assert.equal(recent[0].dest, destPath);
});

test('safemove: EXDEV copies, verifies, places, and trashes the source on its own volume', async t => {
    const s = setup(t);
    const src = path.join(s.watched, 'sub', 'Big.iso');
    const data = crypto.randomBytes(3 * 1024 * 1024 + 17);
    fs.writeFileSync(src, data);
    const destPath = path.join(s.volB, 'roms', 'wii', 'Big.iso');
    const r = await s.mover.moveFile(s.args('j2', src, destPath, { sha256: sha(data) }));
    assert.equal(r.mode, 'copy');
    assert.equal(r.dest, destPath);
    assert.equal(r.sha256, sha(data));
    assert.ok(fs.readFileSync(destPath).equals(data));
    assert.equal(fs.existsSync(src), false);
    const trash = path.join(s.watched, '.emumenu-trash', '2026-12-09', 'sub', 'Big.iso');
    assert.ok(fs.readFileSync(trash).equals(data), 'source is in trash, never unlinked');
    assert.deepEqual(fs.readdirSync(path.join(s.volB, 'roms', '.emumenu', 'staging')), []);
    assert.deepEqual(ops(s.journal, 'j2'), ['plan', 'plan', 'copied', 'verified', 'placed', 'source-trashed']);
    const st = s.journal.readAll().find(e => e.job === 'j2' && e.op === 'source-trashed');
    assert.equal(st.trash, trash);
});

test('safemove: corrupted copy fails verification and leaves the source untouched', async t => {
    const s = setup(t, {
        hooks: { afterCopy: p => { const b = fs.readFileSync(p); b[5] ^= 0xff; fs.writeFileSync(p, b); } },
    });
    const src = path.join(s.watched, 'Bad.iso');
    const data = crypto.randomBytes(4096);
    fs.writeFileSync(src, data);
    const destPath = path.join(s.volB, 'roms', 'wii', 'Bad.iso');
    await assert.rejects(s.mover.moveFile(s.args('j3', src, destPath)), { code: 'VERIFY_FAILED' });
    assert.ok(fs.readFileSync(src).equals(data));
    assert.equal(fs.existsSync(destPath), false);
    assert.equal(fs.existsSync(path.join(s.volB, 'roms', 'wii')), false, 'created folder removed again');
    assert.deepEqual(fs.readdirSync(path.join(s.volB, 'roms', '.emumenu', 'staging')), []);
    assert.equal(fs.existsSync(path.join(s.watched, '.emumenu-trash')), false);
    assert.deepEqual(ops(s.journal, 'j3').slice(-1), ['failed']);
    assert.equal(s.journal.openJobs().length, 0);
});

test('safemove: a name clash gets " (2)" and " (3)" before the extension', async t => {
    const s = setup(t);
    const dir = path.join(s.volB, 'roms', 'wii');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'Game.iso'), 'existing');
    const a = path.join(s.watched, 'Game.iso');
    fs.writeFileSync(a, 'one');
    const r1 = await s.mover.moveFile(s.args('c1', a, path.join(dir, 'Game.iso')));
    assert.equal(r1.dest, path.join(dir, 'Game (2).iso'));
    fs.writeFileSync(a, 'two');
    const r2 = await s.mover.moveFile(s.args('c2', a, path.join(dir, 'Game.iso')));
    assert.equal(r2.dest, path.join(dir, 'Game (3).iso'));
    assert.equal(fs.readFileSync(path.join(dir, 'Game.iso'), 'utf8'), 'existing');
    assert.equal(fs.readFileSync(r1.dest, 'utf8'), 'one');
    assert.equal(fs.readFileSync(r2.dest, 'utf8'), 'two');
    // the second source went to trash too and its trash name did not overwrite the first
    const tdir = path.join(s.watched, '.emumenu-trash', '2026-12-09');
    assert.deepEqual(fs.readdirSync(tdir).sort(), ['Game (2).iso', 'Game.iso']);
});

test('safemove: file in use (EBUSY/EPERM) throws IN_USE and leaves everything untouched', async t => {
    for (const code of ['EBUSY', 'EPERM']) {
        const s = setup(t);
        const journal = s.journal;
        const mover = createSafeMover({ journal, rename: async () => { throw Object.assign(new Error(code), { code }); } });
        const src = path.join(s.watched, 'Open.iso');
        fs.writeFileSync(src, 'x');
        const destPath = path.join(s.volA, 'library', 'wii', 'Open.iso');
        await assert.rejects(mover.moveFile(s.args('u-' + code, src, destPath)), { code: 'IN_USE' });
        assert.equal(fs.readFileSync(src, 'utf8'), 'x');
        assert.equal(fs.existsSync(path.join(s.volA, 'library')), false);
        assert.equal(journal.openJobs().length, 0);
    }
});

test('safemove: undo of a cross-volume move restores the original path from trash', async t => {
    const s = setup(t);
    const src = path.join(s.watched, 'sub', 'Movie.mkv');
    fs.writeFileSync(src, 'movie');
    const destPath = path.join(s.volB, 'roms', 'movies', 'Movie.mkv');
    await s.mover.moveFile(s.args('m1', src, destPath));
    s.mover.markDone('m1', 'item-42');
    const r = await s.mover.undo('m1', { trashRoot: path.join(s.volB, 'roms'), trashDate: '2026-12-09' });
    assert.equal(r.restored, src);
    assert.equal(fs.readFileSync(src, 'utf8'), 'movie');
    assert.equal(fs.existsSync(destPath), false);
    assert.equal(fs.readFileSync(path.join(s.volB, 'roms', '.emumenu-trash', '2026-12-09', 'Movie.mkv'), 'utf8'), 'movie');
    assert.equal(s.journal.recent().length, 0);
    assert.equal(s.journal.openJobs().length, 0);
    // the item id recorded on the move is untouched by undo (caller keeps it)
    assert.equal(s.journal.readAll().find(e => e.job === 'm1' && e.op === 'done').itemId, 'item-42');
    await assert.rejects(s.mover.undo('m1'), { code: 'NOT_UNDOABLE' });
});

test('safemove: undo of a same-volume move renames it back; undo after trash was emptied copies back', async t => {
    const s = setup(t);
    const src = path.join(s.watched, 'Game.iso');
    fs.writeFileSync(src, 'g');
    const destPath = path.join(s.volA, 'library', 'Game.iso');
    await s.mover.moveFile(s.args('r1', src, destPath));
    s.mover.markDone('r1', 'i1');
    const r = await s.mover.undo('r1');
    assert.deepEqual({ restored: r.restored, mode: r.mode }, { restored: src, mode: 'rename' });
    assert.equal(fs.readFileSync(src, 'utf8'), 'g');
    assert.equal(fs.existsSync(destPath), false);

    // cross-volume move whose trash was emptied by hand: undo copies the library file back
    const src2 = path.join(s.watched, 'Other.iso');
    fs.writeFileSync(src2, 'other');
    const d2 = path.join(s.volB, 'roms', 'wii', 'Other.iso');
    await s.mover.moveFile(s.args('r2', src2, d2));
    s.mover.markDone('r2', 'i2');
    fs.rmSync(path.join(s.watched, '.emumenu-trash'), { recursive: true });
    const r2 = await s.mover.undo('r2', { trashRoot: path.join(s.volB, 'roms'), trashDate: '2026-12-09' });
    assert.equal(r2.mode, 'copy');
    assert.equal(fs.readFileSync(src2, 'utf8'), 'other');
    assert.equal(fs.existsSync(d2), false);
    assert.equal(fs.readFileSync(path.join(s.volB, 'roms', '.emumenu-trash', '2026-12-09', 'Other.iso'), 'utf8'), 'other');
});

test('safemove: trashFile moves only into trash, is journalled, and can be undone', async t => {
    const s = setup(t);
    const src = path.join(s.watched, 'sub', 'dup.iso');
    fs.writeFileSync(src, 'dup');
    const r = await s.mover.trashFile({ job: 't1', source: src, trashRoot: s.watched, trashDate: '2026-12-09', relForTrash: 'sub/dup.iso' });
    const trash = path.join(s.watched, '.emumenu-trash', '2026-12-09', 'sub', 'dup.iso');
    assert.deepEqual(r, { trash });
    assert.equal(fs.existsSync(src), false);
    assert.equal(fs.readFileSync(trash, 'utf8'), 'dup');
    assert.deepEqual(ops(s.journal, 't1'), ['plan', 'source-trashed']);
    s.mover.markDone('t1', '');
    assert.equal(s.journal.recent()[0].dest, trash);
    await s.mover.undo('t1');
    assert.equal(fs.readFileSync(src, 'utf8'), 'dup');
    assert.equal(fs.existsSync(trash), false);
    assert.equal(s.journal.recent().length, 0);
});

test('journal: a torn last line is skipped and does not swallow the next entry', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const f = path.join(dir, 'j.jsonl');
    const j = createJournal(f);
    j.append({ t: 1, job: 'a', op: 'plan', source: '/s', dest: '/d', size: 1, sha256: null, mode: 'rename' });
    fs.appendFileSync(f, '{"t":2,"job":"a","op":"pla');
    assert.equal(j.readAll().length, 1);
    j.append({ t: 3, job: 'a', op: 'placed' });
    assert.deepEqual(j.readAll().map(e => e.op), ['plan', 'placed']);
    assert.equal(j.openJobs().length, 1);
    j.append({ t: 4, job: 'a', op: 'done', itemId: 'x' });
    assert.deepEqual(j.openJobs(), []);
    assert.deepEqual(j.recent({ now: 5 }), [{ job: 'a', source: '/s', dest: '/d', t: 4, itemId: 'x' }]);
    assert.deepEqual(j.recent({ days: 1, now: 4 + 2 * 86400000 }), []);
});
