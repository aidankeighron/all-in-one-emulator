'use strict';

// Switch keys and firmware for Ryujinx (S7): check, find, install, and explain problems.
// Hard rule: a key VALUE is never returned, logged or put in an error. Checks read names and value lengths only;
// files are copied byte for byte. Nothing here touches the network.

const fs = require('fs');
const path = require('path');
const yauzl = require('yauzl');
const jsonstore = require('./jsonstore');

const MAX_KEYS_BYTES = 4 * 1024 * 1024;
const PROD_REQUIRED = ['header_key', 'key_area_key_application_00'];
const STRICT_PROD = /^[a-z0-9_]+ = [a-z0-9]+$/;           // Ryujinx's own key importer (R-RYUFW)
const STRICT_TITLE = /^[a-z0-9]{32} = [a-z0-9]{32}$/;
const NCA_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_NCA_ENTRIES = 5000;
const MAX_FIRMWARE_BYTES = 8 * 1024 ** 3;
const BAK = '.emulator-menu.bak';

const MESSAGES = {
    no_keys: 'Switch games need your console\'s keys (prod.keys). Add them from a file, or get them from another of your devices.',
    incomplete: missing => `Your keys file looks incomplete (missing ${missing}). Dump it again from your console.`,
    newer_keys: 'This game needs newer keys than you have. Dump keys from a console on a newer system version.',
    no_firmware: 'Ryujinx has no Switch firmware installed. Add it from a file or another device.',
    firmware_old: (need, have) => `This game needs firmware ${need} or newer; you have ${have}.`
};

const nice = name => (name === 'header_key' ? 'header key' : name);

// ---- key files -------------------------------------------------------------------------------------------------

/** @returns {{ names: string[], lines: number, strict: boolean }} names only, never values */
function readLines(text, strictRe) {
    const names = [];
    let strict = true, lines = 0;
    for (const raw of String(text).split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith(';') || line.startsWith('#')) continue;
        lines++;
        const eq = line.indexOf('=');
        if (eq <= 0) { strict = false; continue; }
        names.push(line.slice(0, eq).trim().toLowerCase());
        if (!strictRe.test(raw.replace(/\r$/, ''))) strict = false;
    }
    return { names, lines, strict };
}

/** @returns {{ok:boolean, kind:'prod', names:number, missing:string[], maxGeneration:number|null, strictFormat:boolean, problem?:string}} */
function checkProdKeys(text) {
    const { names, lines, strict } = readLines(text, STRICT_PROD);
    const out = { ok: false, kind: 'prod', names: names.length, missing: [], maxGeneration: null, strictFormat: strict };
    if (!lines) { out.problem = 'empty'; return out; }
    if (!names.length) { out.problem = 'not-keys'; return out; }
    const set = new Set(names);
    out.missing = PROD_REQUIRED.filter(n => !set.has(n));
    if (![...set].some(n => n.startsWith('key_area_key_application_')) && !out.missing.includes('key_area_key_application_00')) out.missing.push('key_area_key_application_00');
    for (const n of names) {
        const m = /^key_area_key_application_([0-9a-f]{2})$/.exec(n);
        if (m) out.maxGeneration = Math.max(out.maxGeneration ?? -1, parseInt(m[1], 16));
    }
    if (out.missing.length) out.problem = 'incomplete'; else out.ok = true;
    return out;
}

function checkTitleKeys(text) {
    const { names, lines, strict } = readLines(text, STRICT_TITLE);
    const out = { ok: false, kind: 'title', names: names.length, missing: [], maxGeneration: null, strictFormat: strict };
    if (!lines) out.problem = 'empty';
    else if (!names.length) out.problem = 'not-keys';
    else out.ok = true;
    return out;
}

const messageFor = check => {
    if (!check || check.ok) return null;
    if (check.problem === 'incomplete') return MESSAGES.incomplete(nice(check.missing[0] || 'keys'));
    return 'That file does not look like a Switch keys file.';
};

async function readSmall(file) {
    const st = await fs.promises.stat(file);
    if (!st.isFile() || st.size > MAX_KEYS_BYTES) throw Object.assign(new Error('That is not a keys file.'), { code: 'bad_file' });
    return fs.promises.readFile(file, 'utf8');
}

// ---- finding candidates in a folder --------------------------------------------------------------------------

function listZipEntries(zipFile) {
    return new Promise((resolve, reject) => {
        yauzl.open(zipFile, { lazyEntries: true, autoClose: true }, (err, zf) => {
            if (err) return reject(err);
            const out = [];
            zf.on('entry', e => { if (out.length < 20000) out.push({ name: e.fileName, size: e.uncompressedSize }); zf.readEntry(); });
            zf.on('end', () => resolve(out));
            zf.on('error', reject);
            zf.readEntry();
        });
    });
}

/** Normalised NCA entries of a list of {name,size}: [{ id, entry, size }]; throws on an entry that could escape. */
function collectNca(entries) {
    const out = new Map();
    for (const e of entries) {
        const name = e.name;
        if (name.endsWith('/')) continue;
        const parts = name.split('/');
        if (name.includes('\\') || name.includes(':') || name.startsWith('/') || parts.some(p => p === '..' || p === '.' || p === '')) {
            if (/\.nca(\/00)?$/i.test(name)) throw Object.assign(new Error('The firmware file has an unsafe entry name.'), { code: 'unsafe_entry' });
            continue;
        }
        let base = parts[parts.length - 1], dir = parts[parts.length - 2];
        if (base === '00' && dir && /\.nca$/i.test(dir)) base = dir;
        if (!/\.nca$/i.test(base)) continue;
        let id = base.slice(0, -4);
        if (/\.cnmt$/i.test(id)) id = id.slice(0, -5);
        if (!NCA_ID.test(id)) throw Object.assign(new Error('The firmware file has an unsafe entry name.'), { code: 'unsafe_entry' });
        out.set(id, { id, entry: name, size: e.size });
    }
    return [...out.values()];
}

function walk(dir, depth = 0, acc = []) {
    if (depth > 3) return acc;
    let list = [];
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
    for (const d of list) {
        const p = path.join(dir, d.name);
        if (d.isDirectory()) walk(p, depth + 1, acc);
        else if (d.isFile()) acc.push(p);
        if (acc.length > 20000) break;
    }
    return acc;
}

/**
 * What a folder offers: key files and firmware (a .zip holding .nca files, or a folder of them). Names, sizes and
 * checks only. `dir` is a folder the person picked in the folder browser.
 */
async function scan(dir) {
    const found = [];
    let list;
    try { list = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return found; }
    for (const d of list.slice(0, 500)) {
        if (d.name.startsWith('.')) continue;
        const p = path.join(dir, d.name);
        try {
            if (d.isFile() && /\.keys$/i.test(d.name)) {
                const st = await fs.promises.stat(p);
                if (st.size > MAX_KEYS_BYTES) continue;
                const text = await fs.promises.readFile(p, 'utf8');
                const kind = /title/i.test(d.name) ? 'title' : 'prod';
                found.push({ name: d.name, path: p, size: st.size, kind, check: kind === 'title' ? checkTitleKeys(text) : checkProdKeys(text) });
            } else if (d.isFile() && /\.zip$/i.test(d.name)) {
                const nca = collectNca(await listZipEntries(p));
                if (nca.length) found.push({ name: d.name, path: p, size: (await fs.promises.stat(p)).size, kind: 'firmware', ncaCount: nca.length });
            } else if (d.isDirectory()) {
                const files = walk(p).filter(f => /\.nca$/i.test(f) || /\.nca[\\/]00$/i.test(f));
                if (files.length) found.push({ name: d.name, path: p, size: 0, kind: 'firmware', ncaCount: files.length });
            }
        } catch { /* unreadable or unsafe: not offered */ }
    }
    return found;
}

// ---- install ----------------------------------------------------------------------------------------------------

const sameFile = (a, b) => { try { return fs.readFileSync(a).equals(fs.readFileSync(b)); } catch { return false; } };

/** Copy a checked keys file into <dataRoot>/system/. A different existing file is kept as <file>.emulator-menu.bak. */
async function installKeys({ dataRoot, source, type }) {
    if (type !== 'prod' && type !== 'title') throw Object.assign(new Error('Unknown kind of keys file.'), { code: 'bad_type' });
    const text = await readSmall(source);
    const check = type === 'prod' ? checkProdKeys(text) : checkTitleKeys(text);
    if (!check.ok) throw Object.assign(new Error(messageFor(check)), { code: check.problem === 'incomplete' ? 'incomplete' : 'bad_file', check });
    const dir = path.join(dataRoot, 'system');
    await fs.promises.mkdir(dir, { recursive: true });
    const dest = path.join(dir, `${type}.keys`);
    const tmp = `${dest}.tmp-${process.pid}`;
    await fs.promises.writeFile(tmp, text, { mode: 0o600 });
    let backedUp = false;
    if (fs.existsSync(dest) && !sameFile(dest, tmp)) { fs.copyFileSync(dest, dest + BAK); backedUp = true; }
    await fs.promises.rename(tmp, dest);
    try { fs.chmodSync(dest, 0o600); } catch { /* Windows */ }
    return { installed: dest, type, backedUp, check };
}

function openZip(file) {
    return new Promise((resolve, reject) => yauzl.open(file, { lazyEntries: true, autoClose: false }, (e, z) => (e ? reject(e) : resolve(z))));
}
async function extractZipNca(zipFile, wanted, tempDir) {
    const zf = await openZip(zipFile);
    const byName = new Map(wanted.map(w => [w.entry, w]));
    let done = 0, total = 0;
    try {
        await new Promise((resolve, reject) => {
            zf.on('error', reject);
            zf.on('end', resolve);
            zf.on('entry', entry => {
                const w = byName.get(entry.fileName);
                if (!w) return zf.readEntry();
                total += entry.uncompressedSize;
                if (total > MAX_FIRMWARE_BYTES) return reject(Object.assign(new Error('That firmware is far larger than expected.'), { code: 'too_large' }));
                zf.openReadStream(entry, (err, rs) => {
                    if (err) return reject(err);
                    const outDir = path.join(tempDir, `${w.id}.nca`);
                    fs.mkdirSync(outDir, { recursive: true });
                    const ws = fs.createWriteStream(path.join(outDir, '00'), { mode: 0o600 });
                    rs.on('error', reject); ws.on('error', reject);
                    ws.on('finish', () => { done++; zf.readEntry(); });
                    rs.pipe(ws);
                });
            });
            zf.readEntry();
        });
    } finally { zf.close(); }
    return done;
}

/**
 * Put firmware where Ryujinx keeps it (<dataRoot>/bis/system/Contents/registered), the way its own installer does:
 * unpack to temp, keep the old `registered` as registered.emulator-menu.bak, move temp into place.
 * `source` is a .zip or a folder of .nca files. Not while a game runs.
 */
async function installFirmware({ dataRoot, source, label = '', statusFile = null, isGameRunning = () => false }) {
    if (isGameRunning()) throw Object.assign(new Error('Close the game first: firmware cannot be installed while one is running.'), { code: 'game_running' });
    const st = await fs.promises.stat(source);
    const contents = path.join(dataRoot, 'bis', 'system', 'Contents');
    const temp = path.join(contents, 'temp'), registered = path.join(contents, 'registered'), bak = path.join(contents, `registered${BAK}`);
    let count;
    fs.rmSync(temp, { recursive: true, force: true });
    fs.mkdirSync(temp, { recursive: true });
    try {
        if (st.isDirectory()) {
            const files = walk(source).map(f => ({ name: path.relative(source, f).split(path.sep).join('/'), size: fs.statSync(f).size, abs: f }));
            const nca = collectNca(files);
            if (!nca.length) throw Object.assign(new Error('No firmware files (.nca) were found there.'), { code: 'no_firmware' });
            if (nca.length > MAX_NCA_ENTRIES) throw Object.assign(new Error('That folder has too many files to be firmware.'), { code: 'too_large' });
            const byName = new Map(files.map(f => [f.name, f]));
            for (const n of nca) {
                const outDir = path.join(temp, `${n.id}.nca`);
                fs.mkdirSync(outDir, { recursive: true });
                fs.copyFileSync(byName.get(n.entry).abs, path.join(outDir, '00'));
            }
            count = nca.length;
        } else {
            const nca = collectNca(await listZipEntries(source));
            if (!nca.length) throw Object.assign(new Error('No firmware files (.nca) were found in that file.'), { code: 'no_firmware' });
            if (nca.length > MAX_NCA_ENTRIES) throw Object.assign(new Error('That file has too many entries to be firmware.'), { code: 'too_large' });
            count = await extractZipNca(source, nca, temp);
        }
    } catch (e) { fs.rmSync(temp, { recursive: true, force: true }); throw e; }
    // Swap in the new firmware. If any step fails (a file lock on Windows, say) the old firmware goes back where it was.
    const hadOld = fs.existsSync(registered);
    let movedOld = false;
    try {
        fs.rmSync(bak, { recursive: true, force: true });
        if (hadOld) { fs.renameSync(registered, bak); movedOld = true; }
        fs.renameSync(temp, registered);
    } catch (e) {
        if (movedOld && !fs.existsSync(registered)) { try { fs.renameSync(bak, registered); } catch { /* the old firmware stays in the backup folder */ } }
        fs.rmSync(temp, { recursive: true, force: true });
        throw Object.assign(new Error(`Could not put the new firmware in place: ${e.message}`), { code: 'swap_failed', cause: e });
    }
    if (statusFile) writeStatus(statusFile, { firmwareVersion: label || null, versionSource: label ? 'label' : null });
    return { installed: registered, ncaCount: count };
}

function firmwareStatus(dataRoot) {
    const dir = path.join(dataRoot, 'bis', 'system', 'Contents', 'registered');
    try { return { present: fs.readdirSync(dir).filter(n => /\.nca$/i.test(n)).length > 0, ncaCount: fs.readdirSync(dir).filter(n => /\.nca$/i.test(n)).length }; } catch { return { present: false, ncaCount: 0 }; }
}

// ---- Ryujinx log lines ----------------------------------------------------------------------------------------

/** Maps Ryujinx log text to a plain message, or null. Names only; never a value. */
function mapRyujinxLog(text) {
    const t = String(text || '');
    let m = /Your key set is missing a key with the name: ([A-Za-z0-9_]+)/.exec(t);
    if (m) {
        const name = m[1].toLowerCase();
        if (/^(key_area_key_|titlekek_|master_key_)/.test(name)) return { code: 'MISSING_KEY_NAME', name, message: MESSAGES.newer_keys };
        return { code: 'MISSING_KEY_NAME', name, message: MESSAGES.incomplete(nice(name)) };
    }
    if (t.includes('The header key is incorrect or missing')) return { code: 'HEADER_KEY', message: MESSAGES.incomplete('header key') };
    if (t.includes('Keys not found')) return { code: 'NO_KEYS', message: MESSAGES.no_keys };
    if (/Using Firmware Version: *(\r?\n|$)/.test(t)) return { code: 'NO_FIRMWARE', message: MESSAGES.no_firmware };
    return null;
}
function firmwareVersionFromLog(text) {
    const all = [...String(text || '').matchAll(/Using Firmware Version: ([0-9][0-9A-Za-z._-]*)/g)];
    return all.length ? all[all.length - 1][1] : null;
}

// ---- status -----------------------------------------------------------------------------------------------------

function readStatus(file) {
    const r = file ? jsonstore.readVersioned(file, 1) : null;
    return (r && r.value) || { schemaVersion: 1, firmwareVersion: null, versionSource: null };
}
function writeStatus(file, patch) {
    const cur = readStatus(file);
    jsonstore.writeJsonAtomic(file, { ...cur, schemaVersion: 1, ...patch });
}

/** Names, counts and sizes only. */
async function status({ dataRoot, statusFile = null, homeSwitchDir = null }) {
    const out = { dataRoot: dataRoot || null, prodKeys: { present: false }, titleKeys: { present: false }, firmware: { present: false, ncaCount: 0, version: null }, messages: [] };
    if (!dataRoot) return out;
    const prod = path.join(dataRoot, 'system', 'prod.keys'), title = path.join(dataRoot, 'system', 'title.keys');
    for (const [slot, file, check] of [['prodKeys', prod, checkProdKeys], ['titleKeys', title, checkTitleKeys]]) {
        try {
            const text = await readSmall(file);
            out[slot] = { present: true, where: 'data-root', check: check(text) };
        } catch { /* absent */ }
    }
    if (!out.prodKeys.present && homeSwitchDir) {
        try { const text = await readSmall(path.join(homeSwitchDir, 'prod.keys')); out.prodKeys = { present: true, where: 'home-switch', check: checkProdKeys(text) }; } catch { /* absent */ }
    }
    const fw = firmwareStatus(dataRoot);
    const saved = readStatus(statusFile);
    out.firmware = { ...fw, version: fw.present ? saved.firmwareVersion || null : null };
    if (out.firmware.version) out.firmware.versionSource = saved.versionSource;
    if (saved.lastLogProblem) out.lastLogProblem = saved.lastLogProblem;
    if (!out.prodKeys.present) out.messages.push({ id: 'no_keys', text: MESSAGES.no_keys });
    else if (!out.prodKeys.check.ok) out.messages.push({ id: 'incomplete', text: messageFor(out.prodKeys.check) });
    if (!fw.present) out.messages.push({ id: 'no_firmware', text: MESSAGES.no_firmware });
    return out;
}

/** Remember what the latest Ryujinx log said (called after a Switch game ends). */
function noteLog({ statusFile, text, now = Date.now }) {
    if (!statusFile) return null;
    const patch = {};
    const v = firmwareVersionFromLog(text);
    if (v) { patch.firmwareVersion = v; patch.versionSource = 'log'; }
    const p = mapRyujinxLog(text);
    patch.lastLogProblem = p ? { code: p.code, ...(p.name ? { name: p.name } : {}), at: now() } : null;
    writeStatus(statusFile, patch);
    return p;
}

module.exports = { checkProdKeys, checkTitleKeys, messageFor, scan, installKeys, installFirmware, firmwareStatus, mapRyujinxLog, firmwareVersionFromLog, status, noteLog, collectNca, MESSAGES, BAK };
