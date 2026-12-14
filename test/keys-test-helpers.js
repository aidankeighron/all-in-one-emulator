// Generated fakes for the keys tests: random values, never real keys.
const crypto = require('crypto');
const hex = n => crypto.randomBytes(n).toString('hex');
function fakeProdKeys({ header = true, gens = 11, upper = false, extra = [] } = {}) {
    const lines = [];
    const values = [];
    const add = (name, len = 32) => { const v = hex(len / 2); values.push(v); lines.push(`${name} = ${upper ? v.toUpperCase() : v}`); };
    if (header) add('header_key', 64);
    add('aes_kek_generation_source');
    for (let i = 0; i < gens; i++) add(`key_area_key_application_${i.toString(16).padStart(2, '0')}`);
    for (const n of extra) add(n);
    return { text: lines.join('\n') + '\n', values };
}
function fakeTitleKeys(n = 3) {
    const values = []; const lines = [];
    for (let i = 0; i < n; i++) { const k = hex(16), v = hex(16); values.push(k, v); lines.push(`${k} = ${v}`); }
    return { text: lines.join('\n') + '\n', values };
}
module.exports = { fakeProdKeys, fakeTitleKeys, hex };
