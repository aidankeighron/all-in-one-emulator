// Kill-point tests for importer recovery. A child process runs a real move / trash / undo and dies (process.exit,
// no cleanup) right after the Nth journal line or the Nth successful rename. The parent then runs recover() and
// checks that exactly one complete live copy of the file remains, never zero.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { createJournal } = require('../ui/lib/importer/journal');
const { createSafeMover } = require('../ui/lib/importer/safemove');

const CRASH = 99;
const DATE = '2026-12-09';

function layout(root) {
    const volA = path.join(root, 'volA'), volB = path.join(root, 'volB');
    const watched = path.join(volA, 'watched');
    return {
        volA, volB, watched,
        journalFile: path.join(root, 'config', 'journal.jsonl'),
        src: path.join(watched, 'sub', 'Game.iso'),
        crossDest: path.join(volB, 'roms', 'wii', 'Game.iso'),
        sameDest: path.join(volA, 'library', 'wii', 'Game.iso'),
        stagingB: path.join(volB, 'roms', '.emumenu', 'staging'),
        stagingA: path.join(volA, 'library', '.emumenu', 'staging'),
        libTrashRoot: path.join(volB, 'roms'),
    };
}

function makeMover(root, { crashAfterAppend = 0, crashAfterRename = 0 } = {}) {
    const L = layout(root);
    const real = createJournal(L.journalFile, { fsync: false });
    let appends = 0, renames = 0;
    const journal = { ...real, append(e) { real.append(e); if (++appends === crashAfterAppend) process.exit(CRASH); } };
    const vol = p => path.relative(root, p).split(path.sep)[0];
    const rename = async (a, b) => {
        if (vol(a) !== vol(b)) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
        await fs.promises.rename(a, b);
        if (++renames === crashAfterRename) process.exit(CRASH);
    };
    return { L, journal: real, mover: createSafeMover({ journal, rename }) };
}

const moveArgs = (L, job, dest, staging) => ({
    job, source: L.src, destPath: dest, stagingDir: staging, trashRoot: L.watched, trashDate: DATE, relForTrash: 'sub/Game.iso',
});

async function runAction(root, action, kill) {
    const { L, mover } = makeMover(root, kill);
    if (action === 'cross') { await mover.moveFile(moveArgs(L, 'job', L.crossDest, L.stagingB)); mover.markDone('job', 'item'); }
    else if (action === 'same') { await mover.moveFile(moveArgs(L, 'job', L.sameDest, L.stagingA)); mover.markDone('job', 'item'); }
    else if (action === 'trash') { await mover.trashFile({ job: 'job', source: L.src, trashRoot: L.watched, trashDate: DATE, relForTrash: 'sub/Game.iso' }); mover.markDone('job', ''); }
    else if (action.startsWith('undo-')) await mover.undo('job', { trashRoot: L.libTrashRoot, trashDate: DATE });
}

if (process.env.RECOVERY_CHILD) {
    const { root, action, kill } = JSON.parse(process.env.RECOVERY_CHILD);
    runAction(root, action, kill).then(() => process.exit(0), e => { console.error(e); process.exit(1); });
    return;
}

const test = require('node:test');
const assert = require('node:assert/strict');

const DATA = crypto.randomBytes(2 * 1024 * 1024 + 3);
const same = p => { try { return fs.readFileSync(p).equals(DATA); } catch { return false; } };
const exists = p => fs.existsSync(p);

function listFiles(dir) {
    if (!exists(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true, recursive: true }).filter(d => d.isFile()).map(d => path.join(d.parentPath ?? d.path, d.name));
}

async function prepare(t, action) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const L = layout(root);
    fs.mkdirSync(path.dirname(L.src), { recursive: true });
    fs.mkdirSync(path.join(L.volB, 'roms'), { recursive: true });
    fs.writeFileSync(L.src, DATA);
    // Undo cases start from a committed move done in-process.
    if (action === 'undo-cross') await runAction(root, 'cross', {});
    if (action === 'undo-same') await runAction(root, 'same', {});
    if (action === 'undo-trash') await runAction(root, 'trash', {});
    return { root, L };
}

function child(root, action, kill) {
    const r = spawnSync(process.execPath, [__filename], { env: { ...process.env, RECOVERY_CHILD: JSON.stringify({ root, action, kill }) }, encoding: 'utf8' });
    return r.status;
}

const destOf = (L, action) => ({ cross: L.crossDest, same: L.sameDest, trash: path.join(L.watched, '.emumenu-trash', DATE, 'sub', 'Game.iso') })[action.replace('undo-', '')];

async function check(t, action, kill) {
    const { root, L } = await prepare(t, action);
    const status = child(root, action, kill);
    assert.ok(status === CRASH || status === 0, `child exit ${status}`);
    const { journal, mover } = makeMover(root);
    const results = await mover.recover();
    const again = await mover.recover();
    assert.deepEqual(again, [], 'recovery closes every job');
    assert.deepEqual(journal.openJobs(), []);

    const dest = destOf(L, action);
    const live = [L.src, dest].filter(same);
    assert.equal(live.length, 1, `exactly one complete copy (${action} ${JSON.stringify(kill)}): ${JSON.stringify(results)}`);
    assert.equal([L.src, dest].filter(exists).length, 1, 'no partial or duplicate live file');
    for (const d of [L.stagingA, L.stagingB, path.join(L.watched, '.emumenu-trash', '.staging')]) assert.deepEqual(listFiles(d), [], 'staging empty');
    // every file anywhere is a complete copy (no torn files left behind)
    for (const f of listFiles(root).filter(f => !f.endsWith('.jsonl'))) assert.ok(same(f), `incomplete file left: ${f}`);

    const r = results[0];
    if (!action.startsWith('undo-')) {
        const committed = journal.recent().length === 1;
        assert.equal(committed, same(dest), 'committed iff the file is at dest');
        if (r) assert.equal(r.outcome === 'done', same(dest));
        if (r && r.outcome === 'requeue') assert.ok(same(L.src));
    } else {
        const undone = journal.recent().length === 0;
        assert.equal(undone, same(L.src), 'undone iff the original path is back ' + JSON.stringify([kill, results, journal.readAll().map(e=>e.job+':'+e.op)]));
        if (r) assert.equal(r.undoOf, 'job');
    }
    return { status, results };
}

const PLAN = {
    // [appends, successful renames] when the action runs to the end
    cross: [7, 2],      // plan, plan, copied, verified, placed, source-trashed, done
    same: [3, 1],       // plan, placed, done
    trash: [3, 1],      // plan, source-trashed, done
    'undo-cross': [5, 2], // plan, placed, source-trashed, done, undone
    'undo-same': [4, 1],  // plan, placed, done, undone
    'undo-trash': [4, 1], // plan, placed, done, undone
};

for (const [action, [appends, renames]] of Object.entries(PLAN)) {
    test(`recovery: ${action}, killed after each journal line and each rename`, async t => {
        let crashes = 0;
        for (let n = 1; n <= appends; n++) if ((await check(t, action, { crashAfterAppend: n })).status === CRASH) crashes++;
        for (let n = 1; n <= renames; n++) if ((await check(t, action, { crashAfterRename: n })).status === CRASH) crashes++;
        assert.equal(crashes, appends + renames, 'every kill point was reached');
    });
}

test('recovery: crash mid-copy (partial staging file) deletes staging and requeues', async t => {
    const { root, L } = await prepare(t, 'cross');
    const j = createJournal(L.journalFile, { fsync: false });
    const staging = path.join(L.stagingB, 'job.part');
    j.append({ t: 1, job: 'job', op: 'plan', source: L.src, dest: L.crossDest, size: DATA.length, sha256: null, mode: 'copy', staging, trash: path.join(L.watched, '.emumenu-trash', DATE, 'sub', 'Game.iso') });
    fs.mkdirSync(L.stagingB, { recursive: true });
    fs.writeFileSync(staging, DATA.subarray(0, 1000));
    fs.appendFileSync(L.journalFile, '{"t":2,"job":"job","op":"cop'); // torn line
    const { mover } = makeMover(root);
    const r = await mover.recover();
    assert.deepEqual(r.map(x => [x.job, x.source, x.outcome]), [['job', L.src, 'requeue']]);
    assert.ok(same(L.src));
    assert.equal(exists(staging), false);
});

test('recovery: placed copy that no longer matches its hash is deleted while the source still exists', async t => {
    const { root, L } = await prepare(t, 'cross');
    const j = createJournal(L.journalFile, { fsync: false });
    const good = crypto.createHash('sha256').update(DATA).digest('hex');
    const trash = path.join(L.watched, '.emumenu-trash', DATE, 'sub', 'Game.iso');
    j.append({ t: 1, job: 'job', op: 'plan', source: L.src, dest: L.crossDest, size: DATA.length, sha256: null, mode: 'copy', staging: path.join(L.stagingB, 'job.part'), trash });
    j.append({ t: 2, job: 'job', op: 'verified', sha256: good });
    j.append({ t: 3, job: 'job', op: 'placed' });
    fs.mkdirSync(path.dirname(L.crossDest), { recursive: true });
    const bad = Buffer.from(DATA); bad[0] ^= 1;
    fs.writeFileSync(L.crossDest, bad);
    const { mover } = makeMover(root);
    const r = await mover.recover();
    assert.equal(r[0].outcome, 'failed');
    assert.ok(same(L.src));
    assert.equal(exists(L.crossDest), false);
    assert.equal(exists(trash), false);
});

test('recovery: bad copy whose source is already in trash gets the source restored first', async t => {
    const { root, L } = await prepare(t, 'cross');
    const j = createJournal(L.journalFile, { fsync: false });
    const good = crypto.createHash('sha256').update(DATA).digest('hex');
    const trash = path.join(L.watched, '.emumenu-trash', DATE, 'sub', 'Game.iso');
    j.append({ t: 1, job: 'job', op: 'plan', source: L.src, dest: L.crossDest, size: DATA.length, sha256: null, mode: 'copy', staging: path.join(L.stagingB, 'job.part'), trash });
    j.append({ t: 2, job: 'job', op: 'verified', sha256: good });
    j.append({ t: 3, job: 'job', op: 'placed' });
    fs.mkdirSync(path.dirname(L.crossDest), { recursive: true });
    fs.writeFileSync(L.crossDest, 'garbage');
    fs.mkdirSync(path.dirname(trash), { recursive: true });
    fs.renameSync(L.src, trash); // trashed, but the line never made it to the journal
    const { mover } = makeMover(root);
    const r = await mover.recover();
    assert.equal(r[0].outcome, 'failed');
    assert.ok(same(L.src));
    assert.equal(exists(L.crossDest), false);
});
