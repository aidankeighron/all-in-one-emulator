const test = require('node:test');
const assert = require('node:assert');
const { createJobQueue } = require('../ui/lib/video/jobs');

const wait = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 2000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timeout'); await wait(5); } };

function setup(opts = {}) {
    const state = { busy: false, freezes: [] };
    const q = createJobQueue({
        isBusy: () => state.busy, pollMs: 10,
        freeze: (pids, on) => { state.freezes.push([pids, on]); },
        tree: p => [p, p + 1], setPriority: () => {}, ...opts
    });
    return { q, state };
}

test('a queued job waits while the machine is busy, then runs', async () => {
    const { q, state } = setup();
    state.busy = true;
    let ran = false;
    q.add({ kind: 'probe', contentKey: 'a', run: async () => { ran = true; } });
    await wait(60);
    assert.strictEqual(ran, false);
    state.busy = false;
    await until(() => ran);
    q.stop();
});

test('a running job is frozen while busy and continued afterwards', async () => {
    const { q, state } = setup();
    let release;
    q.add({ kind: 'subs', contentKey: 'a', run: ctx => new Promise(res => { ctx.spawn('node', ['-e', 'setTimeout(()=>{},3000)'], { stdio: 'ignore' }); release = res; }) });
    await until(() => q.list()[0].state === 'running' && release);
    state.busy = true;
    await until(() => q.list()[0].state === 'paused');
    assert.strictEqual(state.freezes[0][1], true);
    state.busy = false;
    await until(() => q.list()[0].state === 'running');
    assert.strictEqual(state.freezes[1][1], false);
    release();
    await until(() => q.list()[0].state === 'done');
    q.stop();
});

test('never two jobs at once, in order', async () => {
    const { q } = setup();
    let running = 0, max = 0;
    const order = [];
    const mk = name => ({ kind: 'probe', contentKey: name, run: async () => { running++; max = Math.max(max, running); await wait(30); order.push(name); running--; } });
    q.add(mk('a')); q.add(mk('b')); q.add(mk('c'));
    await until(() => q.list().every(j => j.state === 'done'));
    assert.strictEqual(max, 1);
    assert.deepStrictEqual(order, ['a', 'b', 'c']);
    q.stop();
});

test('dedupe by kind + content key; a failure is recorded', async () => {
    const { q } = setup();
    const a = q.add({ kind: 'probe', contentKey: 'x', run: async () => { throw new Error('nope'); } });
    const b = q.add({ kind: 'probe', contentKey: 'x', run: async () => {} });
    assert.strictEqual(a.id, b.id);
    await until(() => q.list()[0].state === 'failed');
    assert.strictEqual(q.list()[0].message, 'nope');
    q.stop();
});

test('cancel removes a queued job', async () => {
    const { q, state } = setup();
    state.busy = true;
    const j = q.add({ kind: 'probe', contentKey: 'z', run: async () => {} });
    assert.strictEqual(q.cancel(j.id), true);
    assert.strictEqual(q.list().length, 0);
    q.stop();
});
