// Small JSON files written the same careful way as config.js: a new file replaces the old one in a single rename (so a
// reader never sees half a file), the previous good copy is kept as <file>.bak, and a file that cannot be read falls
// back to that copy. Files are mode 0600.
const fs = require('fs');
const path = require('path');

function parseFile(file) {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value;
}

// -> { value, from: 'file' | 'bak' | 'none' }
function readJson(file, { fallbackToBak = true } = {}) {
    try { return { value: parseFile(file), from: 'file' }; } catch { /* missing or unreadable */ }
    if (fallbackToBak) {
        try { return { value: parseFile(`${file}.bak`), from: 'bak' }; } catch { /* no backup either */ }
    }
    return { value: null, from: 'none' };
}

function writeJsonAtomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    try {
        if (fs.existsSync(file)) {
            parseFile(file);
            fs.copyFileSync(file, `${file}.bak`);
            fs.chmodSync(`${file}.bak`, 0o600);
        }
    } catch { /* keep the older backup rather than copy a broken file over it */ }
    fs.renameSync(tmp, file);
}

// Reads a versioned file. `newer` is true when the file was written by a newer build: the caller must then not write it.
function readVersioned(file, schemaVersion) {
    const { value, from } = readJson(file);
    if (!value) return { value: null, from, newer: false };
    const v = Number(value.schemaVersion);
    return { value, from, newer: Number.isFinite(v) && v > schemaVersion };
}

module.exports = { readJson, writeJsonAtomic, readVersioned };
