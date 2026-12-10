// One background job at a time. Frozen while an emulator runs, continued afterwards.
const os = require('os');
const childProcess = require('child_process');
const procs = require('../procs');

function createJobQueue({ isBusy = () => false, freeze = procs.freeze, tree = procs.tree, setPriority = os.setPriority, spawnImpl = childProcess.spawn, pollMs = 2000, log = () => {} } = {}) {
    const jobs = [];
    let seq = 0;
    let current = null; // { job, pids: Set }
    let timer = null;
    let stopped = false;

    const view = j => ({ id: j.id, kind: j.kind, contentKey: j.contentKey, state: j.state, progress: j.progress, message: j.message });

    function pidsOf(c) {
        const out = [];
        for (const p of c.pids) { try { out.push(...(tree(p) || [p])); } catch { out.push(p); } }
        return [...new Set(out)];
    }

    function tick() {
        if (stopped) return;
        const busy = !!isBusy();
        if (current) {
            const j = current.job;
            if (busy && j.state === 'running') { freeze(pidsOf(current), true); j.state = 'paused'; }
            else if (!busy && j.state === 'paused') { freeze(pidsOf(current), false); j.state = 'running'; }
            return;
        }
        if (busy) return;
        const next = jobs.find(j => j.state === 'queued');
        if (next) start(next);
    }

    function start(job) {
        current = { job, pids: new Set() };
        job.state = 'running';
        const ctx = {
            progress: p => { job.progress = p; },
            spawn: (cmd, args, opts) => {
                const child = spawnImpl(cmd, args, { windowsHide: true, ...opts });
                if (child && child.pid) {
                    current && current.pids.add(child.pid);
                    try { setPriority(child.pid, 10); } catch { /* not critical */ }
                    if (child.on) child.on('exit', () => current && current.pids.delete(child.pid));
                }
                return child;
            }
        };
        Promise.resolve().then(() => job.run(ctx)).then(() => { job.state = 'done'; job.progress = 1; }, err => { job.state = 'failed'; job.message = (err && err.message) || String(err); log('video job failed', job.kind, job.message); })
            .finally(() => { current = null; setImmediate(tick); });
    }

    function ensureTimer() {
        if (timer || stopped) return;
        timer = setInterval(tick, pollMs);
        if (timer.unref) timer.unref();
    }

    function add({ kind, contentKey, run }) {
        const dup = jobs.find(j => j.kind === kind && j.contentKey === contentKey && (j.state === 'queued' || j.state === 'running' || j.state === 'paused'));
        if (dup) return view(dup);
        const job = { id: `j${++seq}`, kind, contentKey, state: 'queued', progress: 0, run };
        jobs.push(job);
        if (jobs.length > 200) jobs.splice(0, jobs.length - 200);
        ensureTimer();
        setImmediate(tick);
        return view(job);
    }

    function cancel(id) {
        const job = jobs.find(j => j.id === id);
        if (!job) return false;
        if (job.state === 'queued') { jobs.splice(jobs.indexOf(job), 1); return true; }
        if (current && current.job === job) {
            freeze(pidsOf(current), false);
            for (const p of pidsOf(current)) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
            return true;
        }
        return false;
    }

    function stop() { stopped = true; if (timer) clearInterval(timer); timer = null; }

    return { add, list: () => jobs.map(view), cancel, stop, tick };
}

module.exports = { createJobQueue };
