'use strict';
// Review item 5: "Lost device" removes the device with one cutoff remove (netd undoes what it did after the cutoff),
// not one remove per device it added.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('lostFlow sends one remove with a cutoffHlc for the lost device', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'assets', 'devicesui.js'), 'utf8');
    const body = src.slice(src.indexOf('async function lostFlow'), src.indexOf('async function act('));
    assert.ok(body.length > 0);
    assert.strictEqual((body.match(/\/api\/devices\/remove/g) || []).length, 1, 'exactly one remove call');
    assert.match(body, /deviceId: m\.deviceId, cutoffHlc/);
    assert.doesNotMatch(body, /for \(const d of doomed\)/);
    // The HLC text form netd parses: 13-digit ms, 4-digit counter, device id.
    const m = { deviceId: 'A'.repeat(52) };
    const cutoff = 0;
    const hlc = `${String(Math.floor(cutoff)).padStart(13, '0')}.0000.${m.deviceId}`;
    assert.match(hlc, /^\d{13}\.\d{4}\.[A-Z2-7]{52}$/);
    assert.match(body, /padStart\(13, '0'\)\}\.0000\.\$\{m\.deviceId\}/);
});
