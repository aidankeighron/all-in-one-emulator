// Worker thread: streams one file into sha256. Messages in: { file }, 'pause', 'resume'. Out: { progress, size } and { done, sha256 } or { error }.
const { parentPort } = require('worker_threads');
const fs = require('fs');
const crypto = require('crypto');

let paused = false;
let wake = null;
parentPort.on('message', m => {
    if (m === 'pause') paused = true;
    else if (m === 'resume') { paused = false; if (wake) { const w = wake; wake = null; w(); } }
    else if (m && m.file) run(m.file).catch(err => parentPort.postMessage({ error: err.message }));
});

async function run(file) {
    const size = fs.statSync(file).size;
    const hash = crypto.createHash('sha256');
    const fh = await fs.promises.open(file, 'r');
    try {
        const buf = Buffer.allocUnsafe(1 << 20);
        let read = 0, sincePause = 0;
        for (;;) {
            if (paused) await new Promise(r => { wake = r; });
            const { bytesRead } = await fh.read(buf, 0, buf.length, read);
            if (!bytesRead) break;
            hash.update(buf.subarray(0, bytesRead));
            read += bytesRead; sincePause += bytesRead;
            if (sincePause >= 64 * 1024 * 1024) { sincePause = 0; parentPort.postMessage({ progress: read, size }); await new Promise(r => setImmediate(r)); }
        }
    } finally { await fh.close(); }
    parentPort.postMessage({ done: true, sha256: hash.digest('hex'), size });
}
