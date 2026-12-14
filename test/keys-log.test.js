const test = require('node:test');
const assert = require('node:assert/strict');
const keys = require('../ui/lib/keys');

test('Ryujinx log lines map to plain messages', () => {
    let m = keys.mapRyujinxLog('00:00:01.2 |W| Your key set is missing a key with the name: key_area_key_application_0c');
    assert.equal(m.code, 'MISSING_KEY_NAME');
    assert.equal(m.name, 'key_area_key_application_0c');
    assert.match(m.message, /needs newer keys/);
    m = keys.mapRyujinxLog('Your key set is missing a key with the name: aes_kek_generation_source');
    assert.match(m.message, /incomplete \(missing aes_kek_generation_source\)/);
    assert.match(keys.mapRyujinxLog('The header key is incorrect or missing and therefore the NCA header content type check has failed.').message, /missing header key/);
    assert.match(keys.mapRyujinxLog('Keys not found').message, /need your console's keys/);
    assert.match(keys.mapRyujinxLog('Application Using Firmware Version: \n').message, /no Switch firmware/);
    assert.equal(keys.mapRyujinxLog('Using Firmware Version: 18.1.0\nall fine'), null);
    assert.equal(keys.mapRyujinxLog('nothing to see'), null);
    assert.equal(keys.mapRyujinxLog(''), null);
});

test('the firmware version is the last one in the log', () => {
    assert.equal(keys.firmwareVersionFromLog('Using Firmware Version: 17.0.1\n...\nUsing Firmware Version: 18.1.0\n'), '18.1.0');
    assert.equal(keys.firmwareVersionFromLog('Using Firmware Version: \n'), null);
});
