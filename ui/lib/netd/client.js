// @ts-check
'use strict';

// NDJSON control client for emu-netd (S5). netd listens on 127.0.0.1:<port> only; the first line we send is
// { auth: <64 hex token> }. A good token gets { event: 'authed', data: { version } } first; a wrong one gets the socket
// closed with nothing sent. After that requests { id, method, params } get { id, ok, result | error } and events
// { event, data } arrive at any time, interleaved with responses.
//
// Reconnect rules:
// - The first connect must authenticate. A close before `authed` there is reported as `auth_failed` and is never
//   retried by itself (retrying a wrong token would only keep netd's "3 wrong in 10 s" block going).
// - Once a connection has authenticated, the token is known good. If the socket drops later (and close() was not
//   called) the client reconnects with backoff (250 ms doubling to 5 s). A refused/closed attempt in that phase is
//   assumed to be netd's temporary block and is retried, never reported as a wrong token.
// - Calls in flight when the socket drops fail with `disconnected` and are never resent (pair.enterCode etc. are not
//   idempotent). Calls made while (re)connecting wait for the connection, within their own timeout.
// - The owner of the client (the supervisor) closes it when the netd process exits; a new process means a new port,
//   token and client.
//
// The token lives only in this closure: never logged, never in an error message, not reachable through the returned
// object.

const net = require('net');
const { EventEmitter } = require('events');

const MAX_LINE = 1 << 20;                 // 1 MiB, both directions (same cap as netd)
const DEFAULT_CALL_TIMEOUT_MS = 15000;
const DEFAULT_AUTH_TIMEOUT_MS = 5000;
const RECONNECT_MIN_MS = 250;
const RECONNECT_MAX_MS = 5000;

/** Error with a machine-readable code (netd error codes pass through unchanged). */
class NetdError extends Error {
    /** @param {string} code @param {string} [message] */
    constructor(code, message) {
        super(message || code);
        this.name = 'NetdError';
        this.code = code;
    }
}

/**
 * @typedef {Object} ClientOptions
 * @property {number} port - netd control port (from the ready line)
 * @property {string} token - 64 hex characters
 * @property {number} [authTimeoutMs]
 * @property {number} [callTimeoutMs] - default per-call timeout
 * @property {boolean} [reconnect] - reconnect after a drop (default true)
 * @property {number} [reconnectMinMs]
 * @property {number} [reconnectMaxMs]
 * @property {(port: number, host: string) => import('net').Socket} [connectSocket] - for tests
 * @property {(level: string, msg: string) => void} [log]
 */

/** @param {ClientOptions} opts */
function createClient(opts) {
    const port = Number(opts && opts.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError('port must be a TCP port number');
    const token = String(opts.token || '');
    if (!/^[0-9a-f]{64}$/i.test(token)) throw new TypeError('token must be 64 hex characters');
    const authTimeoutMs = opts.authTimeoutMs || DEFAULT_AUTH_TIMEOUT_MS;
    const callTimeoutMs = opts.callTimeoutMs || DEFAULT_CALL_TIMEOUT_MS;
    const reconnect = opts.reconnect !== false;
    const minMs = opts.reconnectMinMs || RECONNECT_MIN_MS;
    const maxMs = opts.reconnectMaxMs || RECONNECT_MAX_MS;
    const connectSocket = opts.connectSocket || ((p, h) => net.createConnection({ port: p, host: h }));
    const log = opts.log || (() => {});

    const emitter = new EventEmitter();
    emitter.setMaxListeners(100);
    // 'error' with no listener would throw; client errors are reported through 'disconnected' instead
    emitter.on('error', () => {});

    /** @type {import('net').Socket|null} */
    let sock = null;
    let authed = false;
    let everAuthed = false;
    let closed = false;
    let version = null;
    let nextId = 1;
    let backoff = minMs;
    /** @type {NodeJS.Timeout|null} */
    let retryTimer = null;
    /** @type {Map<number, {resolve: Function, reject: Function, timer: NodeJS.Timeout, method: string}>} */
    const pending = new Map();
    /** @type {Set<{resolve: Function, reject: Function}>} waiting for a connection */
    const waiters = new Set();
    /** @type {{resolve: Function, reject: Function}|null} */
    let firstConnect = null;

    function failPending(code) {
        for (const [id, p] of pending) {
            clearTimeout(p.timer);
            pending.delete(id);
            p.reject(new NetdError(code, `netd ${p.method}: ${code}`));
        }
    }

    function onLine(line) {
        if (line.length === 0) return;
        let msg;
        try { msg = JSON.parse(line); } catch { log('warn', 'netd sent a line that is not JSON'); return; }
        if (!msg || typeof msg !== 'object') return;
        if (typeof msg.event === 'string') {
            if (msg.event === 'authed') {
                if (authed) return;
                authed = true;
                everAuthed = true;
                backoff = minMs;
                version = msg.data && msg.data.version ? String(msg.data.version) : null;
                if (firstConnect) { firstConnect.resolve({ version }); firstConnect = null; }
                for (const w of waiters) w.resolve();
                waiters.clear();
                emitter.emit('connected', { version });
                return;
            }
            if (!authed) return;
            emitter.emit('event', msg.event, msg.data);
            emitter.emit(`event:${msg.event}`, msg.data);
            return;
        }
        if (!authed) return;
        const id = msg.id;
        if (typeof id !== 'number') {
            // { id: null } = netd could not parse one of our lines; nothing to match it to
            if (msg.ok === false) log('warn', `netd refused a request line (${msg.error && msg.error.code})`);
            return;
        }
        const p = pending.get(id);
        if (!p) return;
        pending.delete(id);
        clearTimeout(p.timer);
        if (msg.ok === true) p.resolve(msg.result);
        else {
            const e = msg.error || {};
            p.reject(new NetdError(String(e.code || 'error'), String(e.message || e.code || 'netd error')));
        }
    }

    function scheduleReconnect() {
        if (closed || !reconnect || !everAuthed || retryTimer) return;
        const wait = backoff;
        backoff = Math.min(backoff * 2, maxMs);
        retryTimer = setTimeout(() => { retryTimer = null; open(); }, wait);
        if (typeof retryTimer.unref === 'function') retryTimer.unref();
    }

    function open() {
        if (closed) return;
        authed = false;
        let buf = '';
        let bufBytes = 0;
        let authTimer = null;
        const s = connectSocket(port, '127.0.0.1');
        sock = s;
        s.setEncoding('utf8');
        if (typeof s.setNoDelay === 'function') s.setNoDelay(true);
        s.on('connect', () => {
            s.write(`${JSON.stringify({ auth: token })}\n`);
            authTimer = setTimeout(() => { if (!authed) s.destroy(); }, authTimeoutMs);
            if (typeof authTimer.unref === 'function') authTimer.unref();
        });
        s.on('data', chunk => {
            let start = 0;
            let str = String(chunk);
            for (;;) {
                const nl = str.indexOf('\n', start);
                if (nl === -1) {
                    const rest = str.slice(start);
                    buf += rest;
                    bufBytes += Buffer.byteLength(rest);
                    if (bufBytes > MAX_LINE) { log('warn', 'netd sent a line over 1 MiB; dropping the connection'); s.destroy(); }
                    return;
                }
                const piece = str.slice(start, nl);
                const line = buf + piece;
                buf = '';
                bufBytes = 0;
                start = nl + 1;
                if (Buffer.byteLength(line) > MAX_LINE) { log('warn', 'netd sent a line over 1 MiB; dropping the connection'); s.destroy(); return; }
                onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
                if (sock !== s) return;
            }
        });
        s.on('error', () => { /* 'close' follows */ });
        s.on('close', () => {
            if (authTimer) clearTimeout(authTimer);
            if (sock !== s) return;
            sock = null;
            const wasAuthed = authed;
            authed = false;
            failPending('disconnected');
            if (wasAuthed) emitter.emit('disconnected', { willReconnect: !closed && reconnect });
            if (closed) return;
            if (!everAuthed) {
                // First connect never authenticated: wrong token (or netd not listening / blocking). Not retried.
                const err = new NetdError('auth_failed', 'netd closed the control connection before authenticating');
                if (firstConnect) { firstConnect.reject(err); firstConnect = null; }
                for (const w of waiters) w.reject(err);
                waiters.clear();
                closed = true;
                emitter.emit('closed', { reason: 'auth_failed' });
                return;
            }
            scheduleReconnect();
        });
    }

    /** Connect and authenticate. Resolves with { version }; rejects with code `auth_failed` or `closed`. */
    function connect() {
        if (closed) return Promise.reject(new NetdError('closed', 'client is closed'));
        if (authed) return Promise.resolve({ version });
        if (firstConnect || sock || retryTimer) return waitConnected(authTimeoutMs * 2).then(() => ({ version }));
        return new Promise((resolve, reject) => {
            firstConnect = { resolve, reject };
            open();
        });
    }

    function waitConnected(ms) {
        if (authed) return Promise.resolve();
        if (closed) return Promise.reject(new NetdError('closed', 'client is closed'));
        return new Promise((resolve, reject) => {
            const w = {
                resolve: () => { clearTimeout(t); resolve(undefined); },
                reject: e => { clearTimeout(t); reject(e); }
            };
            const t = setTimeout(() => { waiters.delete(w); reject(new NetdError('timeout', 'netd is not connected')); }, ms);
            if (typeof t.unref === 'function') t.unref();
            waiters.add(w);
        });
    }

    /**
     * Call a control method. Rejects with a NetdError: netd's own codes (`locked`, `already_in_group`, ...) or
     * `timeout`, `disconnected`, `closed`, `too_large`, `auth_failed`.
     * @param {string} method @param {object} [params] @param {{timeoutMs?: number}} [o]
     */
    async function call(method, params, o = {}) {
        if (typeof method !== 'string' || !method) throw new TypeError('method must be a string');
        const timeoutMs = o.timeoutMs || callTimeoutMs;
        const deadline = Date.now() + timeoutMs;
        if (!authed) {
            if (!everAuthed && !firstConnect && !sock && !closed) await connect();
            else await waitConnected(timeoutMs);
        }
        const id = nextId++;
        const line = JSON.stringify({ id, method, params: params === undefined ? {} : params });
        if (Buffer.byteLength(line) > MAX_LINE) throw new NetdError('too_large', 'request over 1 MiB');
        const s = sock;
        if (!s || !authed) throw new NetdError('disconnected', `netd ${method}: disconnected`);
        return new Promise((resolve, reject) => {
            const left = Math.max(1, deadline - Date.now());
            const timer = setTimeout(() => {
                if (pending.delete(id)) reject(new NetdError('timeout', `netd ${method}: no answer in ${timeoutMs} ms`));
            }, left);
            if (typeof timer.unref === 'function') timer.unref();
            pending.set(id, { resolve, reject, timer, method });
            s.write(`${line}\n`);
        });
    }

    /** Subscribe to one netd event (`pair.state`, ...) or '*' for all (fn(name, data)). Returns an unsubscribe fn. */
    function on(event, fn) {
        if (event === '*') { emitter.on('event', fn); return () => emitter.off('event', fn); }
        if (['connected', 'disconnected', 'closed'].includes(event)) { emitter.on(event, fn); return () => emitter.off(event, fn); }
        const name = `event:${event}`;
        emitter.on(name, fn);
        return () => emitter.off(name, fn);
    }

    /** Close for good: pending and waiting calls fail with `closed`; no reconnect. */
    function close() {
        if (closed && !sock) return;
        closed = true;
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        const err = new NetdError('closed', 'client is closed');
        if (firstConnect) { firstConnect.reject(err); firstConnect = null; }
        for (const w of waiters) w.reject(err);
        waiters.clear();
        failPending('closed');
        const s = sock;
        sock = null;
        authed = false;
        if (s) s.destroy();
        emitter.emit('closed', { reason: 'closed' });
    }

    return {
        connect,
        call,
        on,
        close,
        get connected() { return authed; },
        get version() { return version; },
        get port() { return port; },
        // keep util.inspect / console.log of the client free of internals (the token is in the closure only)
        [Symbol.for('nodejs.util.inspect.custom')]() { return `NetdClient { port: ${port}, connected: ${authed} }`; }
    };
}

module.exports = { createClient, NetdError, MAX_LINE };
