// Helper for the tests that run the real emu-netd (not a test file). Uses EMU_NETD_BIN when set; otherwise builds the
// dev binary with `cargo build -p emu-netd --features test-lan` (fast when already built) and uses target/debug. When
// cargo is missing and no binary exists, the test is skipped with a message, so `npm test` does not need Rust.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DEV_BIN = path.join(ROOT, 'target', 'debug', process.platform === 'win32' ? 'emu-netd.exe' : 'emu-netd');

let cached;
function findNetd() {
    if (cached !== undefined) return cached;
    if (process.env.EMU_NETD_BIN) {
        cached = fs.existsSync(process.env.EMU_NETD_BIN) ? { bin: path.resolve(process.env.EMU_NETD_BIN) } : { skip: `skipped: build emu-netd first (EMU_NETD_BIN=${process.env.EMU_NETD_BIN} does not exist)` };
        return cached;
    }
    let haveCargo = true;
    try { execFileSync('cargo', ['--version'], { stdio: 'ignore' }); } catch { haveCargo = false; }
    if (haveCargo) {
        const r = spawnSync('cargo', ['build', '-q', '-p', 'emu-netd', '--features', 'test-lan'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'], timeout: 20 * 60 * 1000 });
        if (r.status !== 0 && !fs.existsSync(DEV_BIN)) {
            cached = { skip: `skipped: build emu-netd first (cargo build -p emu-netd --features test-lan failed: ${String(r.stderr || '').trim().split('\n').pop()})` };
            return cached;
        }
    }
    cached = fs.existsSync(DEV_BIN) ? { bin: DEV_BIN } : { skip: 'skipped: build emu-netd first (cargo build -p emu-netd --features test-lan)' };
    return cached;
}

// Returns the binary path, or skips the test with a clear message
function netdOrSkip(t) {
    const r = findNetd();
    if (r.skip) { t.skip(r.skip); return null; }
    return r.bin;
}

function tmpDir(prefix = 'netd') { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`))); }

// emu-netd processes whose command line mentions `needle` (a temp dir of this test). Linux: /proc; elsewhere: none known.
function netdProcsMatching(needle) {
    if (process.platform !== 'linux') return [];
    const out = [];
    for (const pid of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(pid)) continue;
        let argv;
        try { argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); } catch { continue; }
        const cmd = argv.join(' ');
        if (/^emu-netd(\.exe)?$/.test(path.basename(argv[0] || '')) && cmd.includes(needle)) {
            // zombies count as gone
            let st = '';
            try { st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { continue; }
            if (/\) Z /.test(st)) continue;
            out.push(`${pid} ${cmd.trim()}`);
        }
    }
    return out;
}

async function waitFor(fn, { timeoutMs = 10000, stepMs = 50, what = 'condition' } = {}) {
    const end = Date.now() + timeoutMs;
    for (;;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await new Promise(r => setTimeout(r, stepMs));
    }
}

module.exports = { findNetd, netdOrSkip, tmpDir, netdProcsMatching, waitFor, DEV_BIN };
