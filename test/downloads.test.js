const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDownloads, destFor, safeFileName } = require('../ui/lib/downloads');

const manifest = { emulators: [{ id: 'dolphin', name: 'Dolphin', folders: ['wii', 'gamecube'], extensions: ['iso', 'rvz'] }, { id: 'ryujinx', name: 'Ryujinx', folders: ['switch'], extensions: ['nsp', 'xci'] }] };
const sha = c => c.repeat(64);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dl-'));
const game = (over = {}) => ({ sha256: sha('a'), size: 1000, kind: 'game', categoryId: 'wii', title: 'Game', game: { emulator: 'dolphin', console: 'wii', fileName: 'Game.iso' }, ...over });

function setup(over = {}) {
    const root = tmp();
    const calls = [];
    const devices = { transferStart: async j => { calls.push(['start', j]); if (over.busyAfter != null && calls.filter(c => c[0] === 'start').length > over.busyAfter) throw Object.assign(new Error('busy'), { code: 'busy' }); return { state: 'connecting' }; },
        transferCancel: async (id, d) => { calls.push(['cancel', id, d]); }, transferForget: async id => { calls.push(['forget', id]); } };
    const paths = { romsDir: path.join(root, 'roms'), mediaDir: path.join(root, 'media') };
    fs.mkdirSync(paths.romsDir, { recursive: true });
    const file = path.join(root, 'downloads.json');
    const mk = () => createDownloads({ file, devices, getPaths: () => paths, manifest, freeBytes: () => over.free ?? 1e12, hashFile: over.hashFile, log: () => {} });
    return { root, calls, paths, file, mk, dl: mk() };
}
const tick = () => new Promise(r => setTimeout(r, 20));

test('dest rules: games, movies and episodes go to the importer layout; unsafe names are refused', () => {
    const p = { romsDir: '/r', mediaDir: '/m', manifest };
    assert.equal(destFor(game(), p).abs, path.join('/r', 'wii', 'Game.iso'));
    assert.ok(destFor(game({ game: { emulator: 'dolphin', fileName: '../x.iso' } }), p).error);
    assert.ok(destFor(game({ game: { emulator: 'dolphin', fileName: 'x.exe' } }), p).error);
    assert.ok(destFor(game({ categoryId: 'switch', game: { emulator: 'dolphin', fileName: 'x.iso' } }), p).abs.includes(path.join('r', 'wii')), 'folder comes from the emulator, never from the other device');
    assert.equal(destFor({ kind: 'movie', title: 'Heat', media: { year: 1995, fileName: 'Heat.mkv' } }, p).abs, path.join('/m', 'Movies', 'Heat (1995)', 'Heat.mkv'));
    assert.equal(destFor({ kind: 'episode', title: 'x', media: { show: 'Show', season: 2, fileName: 'e.mkv' } }, p).abs, path.join('/m', 'Series', 'Show', 'Season 02', 'e.mkv'));
    assert.equal(safeFileName('a/b.iso'), null);
    assert.equal(safeFileName('..'), null);
    assert.equal(safeFileName('C:x.iso'), null);
    assert.equal(safeFileName('ok name.iso'), 'ok name.iso');
});

test('at most 2 downloads are active; the rest wait, and a finished one lets the next start', async () => {
    const s = setup();
    for (const [i, c] of ['a', 'b', 'c'].entries()) await s.dl.enqueue(game({ sha256: sha(c), game: { emulator: 'dolphin', fileName: `G${i}.iso` } }));
    await tick();
    assert.equal(s.dl.activeCount(), 2);
    assert.deepEqual(s.dl.list().map(j => j.state), ['active', 'active', 'queued']);
    const first = s.dl.list()[0];
    fs.writeFileSync(first.partPath, 'x');
    await s.dl.onEvent('transfer.done', { jobId: first.id.replace(/[^A-Za-z0-9_-]/g, ''), sha256: first.sha256 });
    await tick();
    assert.equal(s.dl.list()[0].state, 'done');
    assert.ok(fs.existsSync(first.finalPath) && !fs.existsSync(first.partPath));
    assert.equal(s.dl.list()[2].state, 'active');
});

test('"watch tonight" moves a job to the front', async () => {
    const s = setup({ busyAfter: 0 });
    const a = await s.dl.enqueue(game({ sha256: sha('a'), game: { emulator: 'dolphin', fileName: 'A.iso' } }));
    const b = await s.dl.enqueue(game({ sha256: sha('b'), game: { emulator: 'dolphin', fileName: 'B.iso' } }));
    s.dl.front(b.id);
    assert.ok(s.dl.list().find(j => j.id === b.id).priority > s.dl.list().find(j => j.id === a.id).priority);
});

test('the queue survives a restart; a job that was active is queued again', async () => {
    const s = setup();
    const j = await s.dl.enqueue(game());
    await tick();
    assert.equal(s.dl.list()[0].state, 'active');
    const again = s.mk();
    assert.equal(again.list().length, 1);
    assert.equal(again.list()[0].state, 'queued');
    assert.equal(again.list()[0].id, j.id);
});

test('a different file with the same name is never overwritten; the same file is simply done', async () => {
    const s = setup({ hashFile: async f => (fs.readFileSync(f, 'utf8') === 'same' ? sha('a') : sha('z')) });
    const dest = path.join(s.paths.romsDir, 'wii', 'Game.iso');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, 'other');
    await assert.rejects(s.dl.enqueue(game()), e => e.code === 'name_taken');
    assert.equal(fs.readFileSync(dest, 'utf8'), 'other');
    fs.writeFileSync(dest, 'same');
    const j = await s.dl.enqueue(game());
    assert.equal(j.state, 'done');
    assert.equal(s.calls.length, 0);
});

test('a finished download never replaces a file that appeared meanwhile', async () => {
    const s = setup({ hashFile: async () => sha('z') });
    const j = await s.dl.enqueue(game());
    await tick();
    fs.mkdirSync(path.dirname(j.finalPath), { recursive: true });
    fs.writeFileSync(j.finalPath, 'mine');
    fs.writeFileSync(j.partPath, 'theirs');
    await s.dl.onEvent('transfer.done', { jobId: j.id.replace(/[^A-Za-z0-9_-]/g, '') });
    assert.equal(s.dl.list()[0].state, 'failed');
    assert.equal(fs.readFileSync(j.finalPath, 'utf8'), 'mine');
    assert.ok(!fs.existsSync(j.partPath));
});

test('not enough disk space is refused up front', async () => {
    const s = setup({ free: 100 });
    await assert.rejects(s.dl.enqueue(game()), e => e.code === 'no_space');
    assert.equal(s.dl.list().length, 0);
});

test('cancel discards the partial file; failures keep netd\'s message', async () => {
    const s = setup();
    const j = await s.dl.enqueue(game());
    await tick();
    fs.mkdirSync(path.dirname(j.partPath), { recursive: true });
    fs.writeFileSync(j.partPath, 'x');
    await s.dl.cancel(j.id);
    assert.equal(s.dl.list()[0].state, 'cancelled');
    assert.ok(!fs.existsSync(j.partPath));
    assert.ok(s.calls.some(c => c[0] === 'cancel' && c[2] === true));
    const k = await s.dl.enqueue(game({ sha256: sha('b'), game: { emulator: 'dolphin', fileName: 'B.iso' } }));
    await tick();
    await s.dl.onEvent('transfer.failed', { jobId: k.id.replace(/[^A-Za-z0-9_-]/g, ''), code: 'no_source', message: 'No paired device offers this file.' });
    assert.equal(s.dl.list().find(x => x.id === k.id).error, 'No paired device offers this file.');
});

test('bad input is refused', async () => {
    const s = setup();
    await assert.rejects(s.dl.enqueue({ ...game(), sha256: 'nope' }), e => e.code === 'invalid');
    await assert.rejects(s.dl.enqueue({ ...game(), game: { emulator: 'dolphin', fileName: '..\\x.iso' } }), e => e.code === 'bad_dest');
});

test('netd restarted while jobs were active: they are started again (netd lost its job list) and the queue moves on', async () => {
    const s = setup();
    for (const [i, c] of ['a', 'b', 'c'].entries()) await s.dl.enqueue(game({ sha256: sha(c), game: { emulator: 'dolphin', fileName: `G${i}.iso` } }));
    await tick();
    assert.equal(s.dl.activeCount(), 2);
    const starts = () => s.calls.filter(c => c[0] === 'start').length;
    assert.equal(starts(), 2);
    await s.dl.onNetdReady();                    // netd came back with an empty job list
    await tick();
    assert.equal(starts(), 4, 'both active jobs were started again');
    assert.equal(s.dl.activeCount(), 2);
    assert.deepEqual(s.dl.list().map(j => j.state), ['active', 'active', 'queued']);
});

test('two different files with the same name are not both queued (they would share one .part)', async () => {
    const s = setup();
    await s.dl.enqueue(game());
    await assert.rejects(s.dl.enqueue(game({ sha256: sha('b') })), e => e.code === 'name_taken');
    assert.equal(s.dl.list().length, 1);
});

test('folder names match the importer\'s; reserved Windows names and over-long names are refused', () => {
    const { safeName } = require('../ui/lib/importer');
    const p = { romsDir: '/r', mediaDir: '/m', manifest };
    const movie = t => destFor({ kind: 'movie', title: t, media: { year: 2006, fileName: 'x.mkv' } }, p).abs;
    for (const t of ['.hack', 'Alien: Covenant', 'Why?', 'NUL', 'Dr. Strangelove...']) assert.equal(movie(t), path.join('/m', 'Movies', `${safeName(t)} (2006)`, 'x.mkv'), t);
    assert.ok(!path.basename(path.dirname(movie('.hack'))).startsWith('.'), 'never a hidden folder');
    assert.notEqual(path.basename(path.dirname(movie('NUL'))).split(' ')[0].toLowerCase(), 'nul');
    for (const n of ['CON.iso', 'nul.iso', 'COM1.iso', 'lpt9.iso', 'aux.txt']) assert.equal(safeFileName(n), null, n);
    assert.equal(safeFileName('Console.iso'), 'Console.iso');
    assert.equal(safeFileName(`${'a'.repeat(250)}.iso`), null);
    assert.equal(safeFileName(`${'é'.repeat(125)}.iso`), null, 'counted in bytes');
});
