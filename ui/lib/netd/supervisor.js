// @ts-check
'use strict';

// Supervisor for the emu-netd sidecar (S5): finds the binary, spawns it, does the stdin handshake (control token and
// the optional wrap key), reads the ready line, connects the control client, restarts it with backoff when it dies,
// and stops it (stdin EOF, then a kill) so no emu-netd outlives the menu.
//
// Handshake (stdin, first line, stdin then stays open; EOF = parent gone -> netd exits within 2 s):
//   { "token": "<64 hex>", "wrapKey": null | "<64 hex>" }
// Ready (stdout, first line): { event: 'ready', port, deviceId, locked, version }
//
// Secrets: the token (new per spawn) and the wrap key go to the child on stdin only: never in argv, env, logs, status
// or errors. netd's stderr is forwarded to the log (netd redacts it) with 64-hex runs masked as a second guard.
//
// Lazy start (README decision 10) is the caller's choice: start()/ensure() spawn on demand, hasIdentity() tells
// whether <configDir>/identity/device.json exists. EMU_NO_NETD=1 disables it; EMU_NETD_BIN names a dev build.
// EMU_NETD_TEST_LAN_DIR is passed to the child only when the binary came from EMU_NETD_BIN (a dev/test build; release
// builds refuse it anyway) and is stripped from the child's environment otherwise.
//
// Restart policy: an exit after ready (not asked for) restarts after 1 s, 2 s, 5 s, 10 s, 30 s, 30 s...; a process
// that ran 60 s resets the backoff. 8 failed starts in a row (exit/timeout before ready) -> state 'unavailable'
// (reason 'crashed') until the next start()/ensure(). Exit code 2 before ready (bad arguments, test LAN refused, no
// handshake) is not retried: 'unavailable' with reason 'start_failed'.

const childProcess = require('child_process');
const crypto = require('crypto');
const fsModule = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { createClient: defaultCreateClient, NetdError } = require('./client');

const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];
const STABLE_MS = 60000;
const MAX_FAILED_STARTS = 8;
const READY_TIMEOUT_MS = 15000;
const STOP_TIMEOUT_MS = 2500;
const MAX_STDOUT_LINE = 64 * 1024;

const binaryName = (platform = process.platform) => (platform === 'win32' ? 'emu-netd.exe' : 'emu-netd');

/**
 * Mask anything that looks like a token or key before it reaches a log: any run of 40+ hex/base64url characters, except
 * a 52-char lower-case base32 device id (public, and useful in logs). Same rule as netd's own log::redact.
 */
function redact(text) {
    return String(text).replace(/[A-Za-z0-9_-]{40,}/g, run => (/^[a-z2-7]{52}$/.test(run) ? run : '[redacted]'));
}

/**
 * Where to look for the binary, in order. EMU_NETD_BIN wins (and is the only source when set).
 * @param {{env?: NodeJS.ProcessEnv, platform?: string, resourcesPath?: string, projectRoot?: string}} o
 * @returns {{ candidates: string[], fromEnv: boolean }}
 */
function binaryCandidates({ env = process.env, platform = process.platform, resourcesPath, projectRoot } = {}) {
    if (env.EMU_NETD_BIN) return { candidates: [path.resolve(env.EMU_NETD_BIN)], fromEnv: true };
    const name = binaryName(platform);
    const out = [];
    if (resourcesPath) out.push(path.join(resourcesPath, 'bin', name));
    const root = projectRoot || path.resolve(__dirname, '..', '..', '..');
    out.push(path.join(root, 'ui', 'bin', name));
    return { candidates: [...new Set(out)], fromEnv: false };
}

/**
 * The child's environment: the parent's minus EMU_NETD_TEST_LAN_DIR unless allowed. Nothing secret is ever added.
 * @param {NodeJS.ProcessEnv} env @param {boolean} allowTestLan
 */
function childEnv(env, allowTestLan) {
    const out = { ...env };
    if (!allowTestLan || !out.EMU_NETD_TEST_LAN_DIR) delete out.EMU_NETD_TEST_LAN_DIR;
    return out;
}

/** Parse netd's ready line; null if it is not one. */
function parseReady(line) {
    let v;
    try { v = JSON.parse(line); } catch { return null; }
    if (!v || v.event !== 'ready') return null;
    const port = Number(v.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { port, deviceId: String(v.deviceId || ''), locked: v.locked === true, version: String(v.version || '') };
}

/** Backoff before restart number `n` (0-based). */
const backoffMs = n => BACKOFF_MS[Math.min(n, BACKOFF_MS.length - 1)];

// Children alive in this Node process, killed synchronously on exit so none is left behind even if stop() never ran.
// (A hard kill of Node closes the pipes instead, and netd exits on stdin EOF.)
const liveChildren = new Set();
let exitHookInstalled = false;
function installExitHook() {
    if (exitHookInstalled) return;
    exitHookInstalled = true;
    process.on('exit', () => {
        for (const c of liveChildren) { try { c.kill('SIGKILL'); } catch { /* already gone */ } }
    });
}

/**
 * @typedef {Object} WrapResult
 * @property {string|null} key - 64 hex or null
 * @property {string} [backend] - safeStorage backend ('os', 'gnome_libsecret', 'basic_text', ...)
 * @property {string} [error] - e.g. 'unreadable' (netd then reports locked; never a new identity)
 */

/**
 * @typedef {Object} SupervisorOptions
 * @property {string} configDir - the menu's config dir; netd keeps its files under <configDir>/identity
 * @property {string} [name] - device name for a new profile
 * @property {string} [platform] - default process.platform
 * @property {string} [kind] - default 'desktop'
 * @property {{ get: () => Promise<WrapResult|null> }} [secretWrap] - Electron's wrap key source (absent: plain file)
 * @property {NodeJS.ProcessEnv} [env]
 * @property {string} [resourcesPath]
 * @property {string} [projectRoot]
 * @property {typeof childProcess.spawn} [spawn]
 * @property {{ existsSync: (p: string) => boolean, statSync: (p: string) => { isFile(): boolean } }} [fs]
 * @property {typeof defaultCreateClient} [createClient]
 * @property {(level: string, msg: string) => void} [log]
 * @property {number[]} [backoff] - restart delays in ms (tests)
 * @property {number} [stableMs]
 * @property {number} [maxFailedStarts]
 * @property {number} [readyTimeoutMs]
 * @property {number} [stopTimeoutMs]
 */

/** @param {SupervisorOptions} opts */
function createSupervisor(opts) {
    if (!opts || typeof opts.configDir !== 'string' || !opts.configDir) throw new TypeError('configDir is required');
    const configDir = path.resolve(opts.configDir);
    const env = opts.env || process.env;
    const spawn = opts.spawn || childProcess.spawn;
    const fs = opts.fs || fsModule;
    const createClient = opts.createClient || defaultCreateClient;
    const logFn = opts.log || ((level, msg) => (level === 'error' || level === 'warn' ? console.warn : console.log)(`[NETD] ${msg}`));
    const log = (level, msg) => { try { logFn(level, redact(msg)); } catch { /* logging never breaks the supervisor */ } };
    const backoff = opts.backoff || BACKOFF_MS;
    const stableMs = opts.stableMs || STABLE_MS;
    const maxFailedStarts = opts.maxFailedStarts || MAX_FAILED_STARTS;
    const readyTimeoutMs = opts.readyTimeoutMs || READY_TIMEOUT_MS;
    const stopTimeoutMs = opts.stopTimeoutMs || STOP_TIMEOUT_MS;
    const disabled = env.EMU_NO_NETD === '1';

    const emitter = new EventEmitter();
    emitter.setMaxListeners(100);
    emitter.on('error', () => {});

    /** @type {'stopped'|'starting'|'running'|'restarting'|'unavailable'|'disabled'} */
    let state = disabled ? 'disabled' : 'stopped';
    let unavailableReason = disabled ? 'disabled' : null;
    /** @type {any} */
    let child = null;
    /** @type {ReturnType<typeof defaultCreateClient>|null} */
    let client = null;
    let ready = null;            // { port, deviceId, locked, version }
    let wrapInfo = { backend: null, error: null, wrapped: false };
    let restarts = 0;            // restarts since the last stable run
    let failedStarts = 0;
    let wanted = false;          // start() was called and stop() was not
    /** @type {Promise<any>|null} */
    let starting = null;
    /** @type {NodeJS.Timeout|null} */
    let restartTimer = null;
    let lastExit = null;

    function setState(s, reason = null) {
        state = s;
        unavailableReason = reason;
        emitter.emit('state', status());
    }

    function status() {
        return {
            state,
            running: state === 'running',
            unavailableReason,
            deviceId: ready ? ready.deviceId : null,
            locked: ready ? ready.locked : null,
            version: ready ? ready.version : null,
            restarts,
            lastExit,
            wrapBackend: wrapInfo.backend,
            wrapError: wrapInfo.error,
            wrapKeyGiven: wrapInfo.wrapped
        };
    }

    function findBinary() {
        const { candidates, fromEnv } = binaryCandidates({ env, platform: opts.platform || process.platform, resourcesPath: opts.resourcesPath, projectRoot: opts.projectRoot });
        for (const c of candidates) {
            try { if (fs.statSync(c).isFile()) return { bin: c, fromEnv }; } catch { /* next */ }
        }
        return null;
    }

    function hasIdentity() {
        try { return fs.existsSync(path.join(configDir, 'identity', 'device.json')); } catch { return false; }
    }

    async function getWrap() {
        if (!opts.secretWrap || typeof opts.secretWrap.get !== 'function') return { key: null, backend: null, error: null };
        try {
            const r = await opts.secretWrap.get();
            const key = r && typeof r.key === 'string' && /^[0-9a-f]{64}$/i.test(r.key) ? r.key.toLowerCase() : null;
            return { key, backend: (r && r.backend) || null, error: (r && r.error) || null };
        } catch {
            // never include the error text: it could carry key material from a broken keyring binding
            return { key: null, backend: null, error: 'unavailable' };
        }
    }

    /** One spawn attempt. Resolves with the ready info once the client is authenticated. */
    async function spawnOnce() {
        const found = findBinary();
        if (!found) {
            const e = new NetdError('netd_unavailable', 'emu-netd binary not found');
            /** @type {any} */ (e).permanent = 'missing';
            throw e;
        }
        const allowTestLan = found.fromEnv;
        if (env.EMU_NETD_TEST_LAN_DIR && !allowTestLan) log('warn', 'EMU_NETD_TEST_LAN_DIR ignored: only passed to a binary named by EMU_NETD_BIN');
        const wrap = await getWrap();
        wrapInfo = { backend: wrap.backend, error: wrap.error, wrapped: !!wrap.key };
        const token = crypto.randomBytes(32).toString('hex');
        const args = ['--config-dir', configDir, '--platform', opts.platform || process.platform, '--kind', opts.kind || 'desktop'];
        if (opts.name) args.push('--name', String(opts.name));

        let proc;
        try {
            proc = spawn(found.bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env: childEnv(env, allowTestLan), windowsHide: true });
        } catch (err) {
            const e = new NetdError('netd_unavailable', `emu-netd could not be started (${err && err.code || 'error'})`);
            /** @type {any} */ (e).permanent = 'spawn_failed';
            throw e;
        }
        child = proc;
        liveChildren.add(proc);
        installExitHook();
        const startedAt = Date.now();

        return await new Promise((resolve, reject) => {
            let settled = false;
            let failed = false;
            let out = '';
            let errBuf = '';
            const timer = setTimeout(() => fail(new NetdError('timeout', 'emu-netd did not report ready in time'), null), readyTimeoutMs);

            function fail(err, permanent) {
                if (settled) return;
                settled = true;
                failed = true;
                clearTimeout(timer);
                if (permanent) err.permanent = permanent;
                try { proc.kill('SIGKILL'); } catch { /* gone */ }
                reject(err);
            }

            proc.on('error', err => {
                liveChildren.delete(proc);
                const code = err && err.code;
                fail(new NetdError('netd_unavailable', `emu-netd could not be started (${code || 'error'})`), code === 'ENOENT' || code === 'EACCES' ? 'spawn_failed' : null);
            });
            proc.stdin.on('error', () => { /* EPIPE when the child died; the exit handler reports it */ });
            proc.stderr.setEncoding('utf8');
            proc.stderr.on('data', chunk => {
                errBuf += chunk;
                let nl;
                while ((nl = errBuf.indexOf('\n')) !== -1) {
                    const line = errBuf.slice(0, nl).trimEnd();
                    errBuf = errBuf.slice(nl + 1);
                    if (line) log('info', line.replace(/^emu-netd:\s*/, ''));
                }
                if (errBuf.length > MAX_STDOUT_LINE) errBuf = '';
            });
            proc.stdout.setEncoding('utf8');
            proc.stdout.on('data', chunk => {
                if (settled) return;   // nothing else is expected on stdout after the ready line
                out += chunk;
                const nl = out.indexOf('\n');
                if (nl === -1) {
                    if (out.length > MAX_STDOUT_LINE) fail(new NetdError('bad_ready', 'emu-netd sent no ready line'), null);
                    return;
                }
                const info = parseReady(out.slice(0, nl).trim());
                out = '';
                if (!info) { fail(new NetdError('bad_ready', 'emu-netd sent no ready line'), null); return; }
                const c = createClient({ port: info.port, token, log: (lvl, m) => log(lvl, m) });
                c.connect().then(() => {
                    if (settled) { c.close(); return; }
                    settled = true;
                    clearTimeout(timer);
                    resolve({ info, client: c, proc, startedAt });
                }, err => {
                    c.close();
                    fail(new NetdError(err.code || 'auth_failed', 'could not authenticate to emu-netd'), null);
                });
            });
            proc.on('exit', (code, signal) => {
                liveChildren.delete(proc);
                lastExit = { code, signal, at: Date.now() };
                if (!settled) {
                    fail(new NetdError('exited', `emu-netd exited before ready (code ${code}${signal ? `, ${signal}` : ''})`), code === 2 ? 'start_failed' : null);
                    return;
                }
                if (!failed) onExit(proc, code, signal, startedAt);
            });

            // The handshake: one line on stdin; stdin stays open for the life of the process.
            proc.stdin.write(`${JSON.stringify({ token, wrapKey: wrap.key })}\n`);
        });
    }

    function onExit(proc, code, signal, startedAt) {
        if (child !== proc) return;
        child = null;
        ready = null;
        if (client) { client.close(); client = null; }
        emitter.emit('exit', { code, signal });
        if (!wanted) { setState('stopped'); return; }
        log('warn', `emu-netd stopped unexpectedly (code ${code}${signal ? `, ${signal}` : ''}); restarting`);
        if (Date.now() - startedAt >= stableMs) restarts = 0;
        scheduleRestart();
    }

    function scheduleRestart() {
        if (restartTimer || !wanted) return;
        const wait = backoff[Math.min(restarts, backoff.length - 1)];
        restarts++;
        setState('restarting');
        restartTimer = setTimeout(() => {
            restartTimer = null;
            if (!wanted) return;
            launch().catch(() => { /* state already set */ });
        }, wait);   // referenced on purpose: a wanted netd keeps the process alive like the running child does
    }

    async function launch() {
        if (starting) return starting;
        if (state !== 'restarting') setState('starting');
        starting = (async () => {
            try {
                const r = await spawnOnce();
                if (!wanted) {
                    // stop() came while starting
                    r.client.close();
                    await stopProc(r.proc);
                    throw new NetdError('stopped', 'emu-netd was stopped');
                }
                ready = r.info;
                client = r.client;
                failedStarts = 0;
                client.on('*', (name, data) => emitter.emit('event', name, data));
                client.on('disconnected', () => emitter.emit('disconnected'));
                client.on('connected', () => emitter.emit('connected'));
                setState('running');
                emitter.emit('ready', { ...ready });
                return { ...ready };
            } catch (err) {
                child = null;
                const e = /** @type {any} */ (err);
                if (e.code === 'stopped') { setState('stopped'); throw err; }
                if (e.permanent) {
                    log('warn', e.message);
                    setState('unavailable', e.permanent);
                    throw err;
                }
                failedStarts++;
                log('warn', e.message);
                if (failedStarts >= maxFailedStarts) {
                    setState('unavailable', 'crashed');
                    throw err;
                }
                scheduleRestart();
                throw err;
            } finally {
                starting = null;
            }
        })();
        return starting;
    }

    /**
     * Start netd (idempotent). Resolves with { port, deviceId, locked, version } when it is ready and the client is
     * authenticated. Rejects with code `netd_disabled` (EMU_NO_NETD=1), `netd_unavailable` (binary missing), or the
     * start error (a restart is then already scheduled unless the error was permanent).
     */
    async function start() {
        if (disabled) throw new NetdError('netd_disabled', 'emu-netd is disabled (EMU_NO_NETD=1)');
        wanted = true;
        if (state === 'running' && ready) return { ...ready };
        if (state === 'unavailable') { failedStarts = 0; restarts = 0; }
        if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
        return launch();
    }

    function stopProc(proc) {
        return new Promise(resolve => {
            if (!proc || proc.exitCode !== null || proc.signalCode !== null) { resolve(undefined); return; }
            const done = () => { clearTimeout(t); resolve(undefined); };
            proc.once('exit', done);
            const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone */ } }, stopTimeoutMs);
            try { proc.stdin.end(); } catch { /* closed */ }
        });
    }

    /** Stop netd: stdin EOF (netd exits within 2 s), SIGKILL after stopTimeoutMs. Resolves when it has exited. */
    async function stop() {
        wanted = false;
        if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
        if (starting) { try { await starting; } catch { /* stopped or failed */ } }
        const proc = child;
        if (client) { client.close(); client = null; }
        if (proc) await stopProc(proc);
        child = null;
        ready = null;
        if (!disabled && state !== 'unavailable') setState('stopped');
    }

    /** Call a control method, starting netd first if needed. */
    async function call(method, params, o) {
        if (!client || state !== 'running') await start();
        if (!client) throw new NetdError('netd_unavailable', 'emu-netd is not running');
        return client.call(method, params, o);
    }

    return {
        start,
        ensure: start,
        stop,
        call,
        status,
        hasIdentity,
        get client() { return client; },
        /** 'event' (name, data), 'state' (status), 'ready', 'exit', 'connected', 'disconnected' */
        on(ev, fn) { emitter.on(ev, fn); return () => emitter.off(ev, fn); },
        get pid() { return child ? child.pid : null; }
    };
}

module.exports = { createSupervisor, binaryCandidates, binaryName, childEnv, parseReady, redact, backoffMs, BACKOFF_MS };
