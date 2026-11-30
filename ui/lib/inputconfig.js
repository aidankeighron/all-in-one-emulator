// Writes each emulator's controller settings from the controllers the menu detected, right before a
// game starts. Existing config files are edited in place (other settings are kept) and the original
// is copied to <file>.emulator-menu.bak the first time we change it.
//
//   Dolphin   GameCube ports, Wii Remotes (emulated or real), official GameCube adapter
//   Ryujinx   Config.json's input_config: one entry per player, found by the controller's SDL id (Linux only)
const fs = require('fs');
const os = require('os');
const platformLib = require('./platform');
const path = require('path');
const { Ini, save } = require('./ini');
const adapters = require('./saves/adapters');
const mappings = require('./mappings');
const playersLib = require('./players');
const controllersLib = require('./controllers');

// Dolphin SIDevice values
const SI_NONE = 0;
const SI_GC_CONTROLLER = 6;
const SI_GC_ADAPTER = 12;

// Dolphin source for a Wii Remote slot
const WIIMOTE_NONE = 0;
const WIIMOTE_REAL = 2;

function flatpakDirs(home, id) {
    const base = path.join(home, '.var', 'app', id);
    return { config: path.join(base, 'config'), data: path.join(base, 'data') };
}

// Where Dolphin keeps Dolphin.ini, GCPadNew.ini and WiimoteNew.ini
function dolphinConfigDir({ platform, home, env, exePath }) {
    if (platform === 'win32') return path.join(adapters.dolphinWindowsUser({ home, env, exePath }), 'Config');
    return path.join(flatpakDirs(home, 'org.DolphinEmu.dolphin-emu').config, 'dolphin-emu');
}

// ---------- Who plays what ----------

// settings: {players, wiiRemotes}; store: the mapping profiles (lib/mappings)
function slotsFor(controllers, settings = {}, store = mappings.createStore('')) {
    return playersLib.resolve(controllers, settings, id => store.get(id));
}

// For the controllers page: where each controller will play, as short phrases, which player each one is, and the real Wii
// Remotes that are set up but not connected (Dolphin connects those itself when a game starts)
function describe(controllers, settings = {}, store) {
    const slots = slotsFor(controllers, settings, store);
    const roles = {};
    const playerOf = {};
    const waiting = [];
    for (const c of controllers) roles[c.id] = c.adapter ? ['GameCube: the port each controller is plugged into'] : [];
    for (const s of slots) {
        const n = s.index + 1;
        if (s.mode === 'pad') {
            roles[s.controller.id] = [`Player ${n}`, `Wii: ${s.wii.name}`, `GameCube: ${s.gc.name}`, `Switch: ${s.sw.name}`];
            playerOf[s.controller.id] = n;
        } else if (s.mode === 'real') {
            const seen = controllers.find(c => c.kind === 'wiimote' && !roles[c.id].length);
            if (seen) { roles[seen.id] = [`Player ${n}`, `Wii: ${s.wii.name}`]; playerOf[seen.id] = n; }
            else waiting.push({ id: `real-wiimote-${n}`, player: n, roles: [`Player ${n}`, 'Real Wii Remote', 'Connects when a game starts: press 1 + 2'] });
        }
    }
    for (const c of controllers) if (!c.adapter && !roles[c.id].length) roles[c.id] = ['Not used by a player'];
    return { slots, roles, playerOf, waiting };
}

// ---------- Dolphin ----------

// Xbox pads on Windows are reached through XInput; everything else through SDL, by the name SDL gives it (see sdlName in
// lib/controllers.js) and how many controllers with that same name come before it
function dolphinDevice(c, platform, all = [c], opts = {}) {
    if (platform === 'win32' && c.xinputIndex !== null && c.xinputIndex !== undefined) return `XInput/${c.xinputIndex}/Gamepad`;
    const name = controllersLib.sdlName(c, { platform, ...opts });
    // SDL finds controllers in the order the system numbered them, which is not always the order of the players
    const order = all.filter(o => !o.adapter && o.kind !== 'wiimote' && (o.js !== null && o.js !== undefined || controllersLib.isJoyconPair(o) || platform === 'win32'))
        .map((o, i) => ({ o, i })).sort((a, b) => ((a.o.js ?? 1e6) - (b.o.js ?? 1e6)) || a.i - b.i).map(x => x.o);
    const before = order.slice(0, Math.max(0, order.indexOf(c))).filter(o => controllersLib.sdlName(o, { platform, ...opts }) === name).length;
    return `SDL/${order.includes(c) ? before : c.nameIndex || 0}/${name}`;
}

// Dolphin's SDL puts the two halves of a Joy-Con pair together only when told to (a recent Dolphin; older ones ignore the setting)
const JOYCON_HINT = ['SDL_Hints', 'SDL_JOYSTICK_HIDAPI_COMBINE_JOY_CONS'];
// Whether SDL reads Joy-Cons itself (HIDAPI) or through the kernel's driver. On Linux the menu decides, so that the names it
// writes are the names Dolphin sees: through the kernel (the same controllers the menu lists, a joycond pair included),
// unless a pair the menu joined is in use, which only SDL itself can join. Windows has no kernel driver to fall back to at
// all, so a Joy-Con is only visible to Dolphin (buttons, and the motion a Wii mapping needs) through SDL's own HIDAPI
// driver; sdlName() already names it as that driver would regardless of platform, so this stays on for every Switch
// controller on Windows, paired or not.
const JOYCON_HIDAPI_HINT = ['SDL_Hints', 'SDL_JOYSTICK_HIDAPI_JOY_CONS'];
// The same for the Switch Pro Controller (Windows only: Linux reads it through the kernel)
const SWITCH_HIDAPI_HINT = ['SDL_Hints', 'SDL_JOYSTICK_HIDAPI_SWITCH'];

// game: the console of the game about to start ('wii' or 'gamecube'). Each gamepad is then only that console's controller:
// in a Wii game an (emulated) Wii Remote and no GameCube port, in a GameCube game a GameCube port and no Wii Remote. Written as
// both, a Wii game that also takes GameCube controllers (Smash Bros. Brawl) sees every gamepad twice: two players moving
// together. Without a game (settings changed in the menu) both are written; the game's start writes them again.
function writeDolphin(controllers, { home, platform, env, exePath, wiiRemotes = 0, players, profiles, joyconsSplit = false, game = null }) {
    const wiiSide = game !== 'gamecube';
    const gcSide = game !== 'wii';
    const adapter = controllers.some(c => c.adapter);
    const slots = slotsFor(controllers, { players, wiiRemotes }, profiles);
    const anyone = slots.some(s => s.mode === 'pad' || s.mode === 'real');
    if (!anyone && !adapter) return { status: 'skipped', message: 'No supported controller connected' };

    const dir = dolphinConfigDir({ platform, home, env, exePath });
    const main = Ini.read(path.join(dir, 'Dolphin.ini'));
    const gc = Ini.read(path.join(dir, 'GCPadNew.ini'));
    const wm = Ini.read(path.join(dir, 'WiimoteNew.ini'));
    const done = [];
    // The GameCube ports are left alone when no gamepad or adapter is involved (only a real Wii Remote, say)
    const touchPorts = adapter || slots.some(s => s.mode === 'pad');
    const menuPair = slots.some(s => controllersLib.isJoyconPair(s.controller));
    const sdlOpts = { hidapiJoycons: menuPair };

    // Wii Remotes keep their player number (a game's player 2 is the second remote)
    for (const s of slots) {
        const i = s.index;
        if (!wiiSide) {
            wm.replaceSection(`Wiimote${i + 1}`, [['Source', String(WIIMOTE_NONE)]]);
        } else if (s.mode === 'pad') {
            const device = dolphinDevice(s.controller, platform, controllers, sdlOpts);
            wm.replaceSection(`Wiimote${i + 1}`, mappings.dolphinSection(s.wii, device, { pair: controllersLib.isJoyconPair(s.controller) }));
            done.push(`Player ${i + 1}: ${s.controller.name} (${s.wii.name})`);
        } else if (s.mode === 'real') {
            wm.replaceSection(`Wiimote${i + 1}`, [['Source', String(WIIMOTE_REAL)]]);
            done.push(`Player ${i + 1}: real Wii Remote`);
        } else {
            wm.replaceSection(`Wiimote${i + 1}`, [['Source', String(WIIMOTE_NONE)]]);
        }
    }
    // A real Wii Remote cannot play GameCube games, so the gamepads fill the GameCube ports from the first one, in player
    // order: a pad on player 3 behind a Wii Remote on player 2 is GameCube port 2, not a port with nobody before it
    const pads = gcSide ? slots.filter(s => s.mode === 'pad') : [];
    for (let port = 0; port < slots.length; port++) {
        const s = pads[port];
        if (s) {
            main.set('Core', `SIDevice${port}`, String(SI_GC_CONTROLLER));
            gc.replaceSection(`GCPad${port + 1}`, mappings.dolphinSection(s.gc, dolphinDevice(s.controller, platform, controllers, sdlOpts), { pair: controllersLib.isJoyconPair(s.controller) }));
        } else if (touchPorts) main.set('Core', `SIDevice${port}`, String(adapter ? SI_GC_ADAPTER : SI_NONE));
    }
    // Dolphin looks for real Wii Remotes once when the game starts, which finds one the computer holds. Looking all the time
    // ("continuous scanning") searches Bluetooth over and over, which knocks already connected Wii Remotes off on many
    // adapters: in a game the remote dropped after a little while. So it is off.
    if (slots.some(s => s.mode === 'real') || !wiiSide) main.set('Core', 'WiimoteContinuousScanning', 'False');
    const switchPads = slots.some(s => s.controller && s.controller.kind === 'switch');
    const sdlJoycons = platform === 'win32' || menuPair;
    // Dolphin's own default joins a left and a right Joy-Con into one device whenever SDL reads them itself. The menu names each
    // Joy-Con on its own unless the person joined them, so on Windows the setting is always written, matching what it names
    if (menuPair) main.set(JOYCON_HINT[0], JOYCON_HINT[1], '1');
    else if (joyconsSplit || (switchPads && sdlJoycons)) main.set(JOYCON_HINT[0], JOYCON_HINT[1], '0');
    if (switchPads) main.set(JOYCON_HIDAPI_HINT[0], JOYCON_HIDAPI_HINT[1], sdlJoycons ? '1' : '0');
    // (earlier versions of the menu turned these off while BetterJoy ran)
    if (switchPads && platform === 'win32') main.set(SWITCH_HIDAPI_HINT[0], SWITCH_HIDAPI_HINT[1], '1');
    if (adapter) done.push('GameCube adapter');

    const changed = [save(path.join(dir, 'Dolphin.ini'), main), save(path.join(dir, 'GCPadNew.ini'), gc), save(path.join(dir, 'WiimoteNew.ini'), wm)];
    return { status: 'configured', changed: changed.some(Boolean), message: done.join(', ') };
}

// ---------- Ryujinx ----------

// The button layout used for a controller Ryujinx has no entry for yet: a Switch Pro Controller on a standard pad
const RYUJINX_PAD = {
    left_joycon_stick: { joystick: 'Left', invert_stick_x: false, invert_stick_y: false, rotate90_cw: false, stick_button: 'LeftStick' },
    right_joycon_stick: { joystick: 'Right', invert_stick_x: false, invert_stick_y: false, rotate90_cw: false, stick_button: 'RightStick' },
    deadzone_left: 0.1, deadzone_right: 0.1, range_left: 1, range_right: 1, trigger_threshold: 0.5,
    motion: { motion_backend: 'GamepadDriver', sensitivity: 100, gyro_deadzone: 1, enable_motion: true },
    rumble: { strong_rumble: 1, weak_rumble: 1, enable_rumble: false },
    led: { enable_led: false, turn_off_led: false, use_rainbow: false, led_color: 0 },
    left_joycon: { button_minus: 'Back', button_l: 'LeftShoulder', button_zl: 'LeftTrigger', button_sl: 'SingleLeftTrigger0', button_sr: 'SingleRightTrigger0', dpad_up: 'DpadUp', dpad_down: 'DpadDown', dpad_left: 'DpadLeft', dpad_right: 'DpadRight' },
    right_joycon: { button_plus: 'Start', button_r: 'RightShoulder', button_zr: 'RightTrigger', button_sl: 'SingleLeftTrigger1', button_sr: 'SingleRightTrigger1', button_x: 'X', button_b: 'B', button_y: 'Y', button_a: 'A' },
    version: 1, backend: 'GamepadSDL2', controller_type: 'ProController'
};

// Ryujinx names a controller by its SDL GUID (bus, vendor, product, version) written as a .NET Guid, with the
// number of the identical controllers before it in front: "0-00000003-24c6-0000-2a59-000001010000"
function ryujinxId(c, all) {
    const le = hex => hex.padStart(4, '0').match(/../g).reverse().join('');
    const bus = le(c.bus || '0003'), vendor = le(c.vendor), product = le(c.product), version = le(c.version || '0000');
    // bytes: bus(2) crc(2) vendor(2) 0(2) product(2) 0(2) version(2) 0(2); the first three groups are printed byte-swapped
    const bytes = [bus, '0000', vendor, '0000', product, '0000', version, '0000'];
    const rev = h => h.match(/../g).reverse().join('');
    const text = `${rev(bytes[0] + bytes[1])}-${rev(bytes[2])}-${rev(bytes[3])}-${bytes[4]}-${bytes[5]}${bytes[6]}${bytes[7]}`;
    const same = all.filter(o => o.bus === c.bus && o.vendor === c.vendor && o.product === c.product && o.version === c.version);
    return `${Math.max(0, same.indexOf(c))}-${text}`;
}

// Windows gives the menu no SDL id to work from (the browser knows a pad's name and, for some, its vendor and product,
// but not the version SDL puts in the id). So a pad is matched to an entry Ryujinx already has for it: by the vendor
// and product inside the id, else by name. The first time a pad is used it is set up once in Ryujinx itself.
// used: entries already claimed by an earlier player this run (identical pads commonly share one generic name, which
// would otherwise hand the same Ryujinx entry, and so the same id, to two different players).
function knownEntry(c, old, used = new Set()) {
    const parts = e => { const m = /^\d+-[0-9a-f]{8}-([0-9a-f]{4})-[0-9a-f]{4}-([0-9a-f]{4})-/i.exec(e.id || ''); return m ? { vendor: m[1].toLowerCase(), product: m[2].toLowerCase() } : {}; };
    const swap = h => (h && h.length === 4 ? h.slice(2) + h.slice(0, 2) : h);   // the id prints the product's two bytes swapped
    const sameIds = e => { const p = parts(e); return p.vendor === c.vendor && p.product === swap(c.product); };
    const sameName = e => String(e.name || '').replace(/\s*\(\d+\)$/, '').toLowerCase() === c.name.toLowerCase();
    const free = old.filter(e => !used.has(e));
    const byIds = c.vendor && c.product ? free.find(sameIds) : null;
    return byIds || free.find(sameName);
}

function writeRyujinx(controllers, { home, platform, env, exePath, players, profiles }) {
    const win = platform === 'win32';
    const root = adapters.create({ platform, home, env, exePath }).get('ryujinx').dataRoot();
    const file = path.join(root, 'Config.json');
    if (!fs.existsSync(file)) return { status: 'skipped', message: 'Open Ryujinx once from Settings first' };
    const slots = slotsFor(controllers, { players }, profiles).filter(s => s.mode === 'pad');
    if (!slots.length) return { status: 'skipped', message: 'No supported controller connected' };

    const original = fs.readFileSync(file, 'utf8');
    const config = JSON.parse(original);
    const old = Array.isArray(config.input_config) ? config.input_config : [];
    const pads = controllers.filter(c => c.js !== null && c.js !== undefined);
    const made = [], unknown = [], notes = [];
    // Entries already handed to an earlier player this run: identical pads commonly share one generic name, which would
    // otherwise match every player to the same Ryujinx entry (the same id), and so the same physical controller in-game.
    const usedOld = new Set();
    // Ryujinx's own names for Minus and Plus: whichever the person's own entries already use, since the two spellings
    // belong to different versions of it
    const spelling = old.some(e => e.left_joycon && e.left_joycon.button_minus === 'Minus') ? { Back: 'Minus', Start: 'Plus' } : {};
    // Gamepads take the Switch's players from the first one, in player order (a real Wii Remote has no place in a Switch game,
    // and a game expects player 2 before player 3)
    for (const [n, s] of slots.entries()) {
        const index = `Player${n + 1}`;
        // A pair is looked for under its left half: Ryujinx reads one device per player
        const c = s.controller.combined ? { ...s.controller, name: s.controller.memberNames[0] } : s.controller;
        if (s.controller.combined) notes.push(`${s.controller.name} is read as ${s.controller.memberNames[0]} alone by Ryujinx: it takes one device per player`);
        let id, template;
        if (win) {
            const known = knownEntry(c, old, usedOld);
            if (!known) { unknown.push(s.controller.name); continue; }
            usedOld.add(known);
            id = known.id; template = known;
        } else {
            id = ryujinxId(c, pads);
            template = old.find(e => e.player_index === index) || old.find(e => e.backend === 'GamepadSDL2') || RYUJINX_PAD;
        }
        // Keep the person's own button layout for this player when there is one
        const mine = old.find(e => e.player_index === index && e.id === id) || template;
        const entry = { ...JSON.parse(JSON.stringify(mine)), backend: 'GamepadSDL2', id, name: win ? mine.name : `${c.name} (${id.split('-')[0]})`, player_index: index };
        // The player's Switch mapping: buttons, which stick is which, motion. A layout the person already made in Ryujinx
        // is left alone until they pick a Switch mapping for this player.
        const hasOwn = win || old.some(e => e.player_index === index && e.id === id);
        if (!(s.request.sw === 'auto' && hasOwn)) {
            const patch = mappings.ryujinxPatch(s.sw);
            for (const group of Object.keys(patch)) {
                const fields = (group === 'motion' || group === 'rumble') ? patch[group] : Object.fromEntries(Object.entries(patch[group]).map(([k, v]) => [k, spelling[v] || v]));
                entry[group] = { ...(entry[group] || {}), ...fields };
            }
        }
        // Rumble is not part of a layout: it is on out of the box (the player's Switch mapping can turn it off)
        entry.rumble = { ...(entry.rumble || {}), enable_rumble: mappings.ryujinxPatch(s.sw).rumble.enable_rumble };
        // Earlier versions of the menu pointed motion at BetterJoy's server (port 26760 on this computer): the controller's own
        // sensors again, now that BetterJoy is gone
        if (entry.motion && entry.motion.motion_backend === 'CemuHook' && entry.motion.dsu_server_host === '127.0.0.1' && Number(entry.motion.dsu_server_port) === 26760) {
            entry.motion = { ...entry.motion, motion_backend: 'GamepadDriver' };
        }
        // A single Joy-Con is a Joy-Con to Ryujinx too; anything else keeps the layout it had
        const side = controllersLib.joyconSide(c);
        if (side) entry.controller_type = side === 'L' ? 'JoyconLeft' : 'JoyconRight';
        // a layout borrowed from another controller of this player (a single Joy-Con before) must not make a full pad half of one
        else if (/^Joycon(Left|Right)$/.test(entry.controller_type) || mine.id !== id) entry.controller_type = 'ProController';
        made.push(entry);
    }
    if (!made.length) return { status: 'skipped', message: `Set ${unknown[0]} up once in Ryujinx (Settings → Open → Input); the menu then keeps it on the right player` };
    const taken = new Set(made.map(e => e.player_index));
    const ids = new Set(made.map(e => e.id));
    const next = [...made, ...old.filter(e => !taken.has(e.player_index) && !ids.has(e.id))]
        .sort((a, b) => a.player_index.localeCompare(b.player_index));
    config.input_config = next;
    const text = JSON.stringify(config, null, 2);
    const note = made.map(e => `${e.player_index}: ${e.name}`).join(', ') + (unknown.length ? ` (${unknown.join(', ')} needs a one-time setup in Ryujinx)` : '') + (notes.length ? ` (${notes.join('; ')})` : '');
    if (text === original.replace(/\r\n/g, '\n').trimEnd()) { fs.rmSync(`${file}.emulator-menu.last`, { force: true }); return { status: 'configured', changed: false, message: note }; }
    if (!fs.existsSync(file + '.emulator-menu.bak')) fs.copyFileSync(file, file + '.emulator-menu.bak');
    fs.copyFileSync(file, `${file}.emulator-menu.last`);     // how it was just before this change: put back if the emulator cannot start with the new one
    fs.writeFileSync(`${file}.tmp-${process.pid}`, text);
    fs.renameSync(`${file}.tmp-${process.pid}`, file);
    return { status: 'configured', changed: true, message: note };
}

const writers = { dolphin: writeDolphin, ryujinx: writeRyujinx };

// Writes the emulator's controller config. Never throws: a failure here must not stop a game launching.
// context: {home, platform, env, exePath(id), wiiRemotes, players, profiles}. Defaults to this computer.
function apply(emulatorId, controllers, context = {}) {
    const ctx = {
        wiiRemotes: context.wiiRemotes || 0, joyconsSplit: !!context.joyconsSplit, game: context.game || null, players: context.players, profiles: context.profiles || mappings.createStore(''),
        home: context.home || os.homedir(), platform: context.platform || platformLib.current(), env: context.env || process.env, exePath: context.exePath || (() => null)
    };
    const write = writers[emulatorId];
    if (!write) {
        return { emulator: emulatorId, status: 'unsupported', message: 'Set up controllers in the emulator itself (Settings → Open)' };
    }
    try {
        return { emulator: emulatorId, ...write(controllers, ctx) };
    } catch (err) {
        return { emulator: emulatorId, status: 'error', message: err.message };
    }
}

/**
 * Filters Ryujinx input entries so Handheld vs Player1 always match `dockedMode`.
 * @param {unknown} rawEntries - Candidate `input_config` array
 * @param {boolean} dockedMode - Current `docked_mode` boolean from Config.json
 * @returns {Array<Object>} Reconciled input_config entries
 */
function reconcileRyujinxEntriesForDockMode(rawEntries, dockedMode) {
    if (!Array.isArray(rawEntries)) {
        return [];
    }
    return rawEntries.filter((entry) => {
        if (!entry || typeof entry !== 'object') {
            return false;
        }
        if (dockedMode === false) {
            return entry.player_index !== 'Player1';
        }
        return entry.player_index !== 'Handheld' && entry.controller_type !== 'Handheld';
    });
}

// Puts an emulator's controller settings back the way they were before the menu worked on them: the copy from just before its
// latest change, else the one from before it ever touched the file. Only the controller list is put back; the person's other
// settings stay as they are. True when something was restored.
/**
 * Restores Ryujinx `input_config` from its backup snapshot while keeping Handheld vs Docked valid.
 * @param {string} emulatorId - Emulator identifier
 * @param {Object} [context] - Platform context
 * @returns {boolean} True when Config.json was updated
 */
function restore(emulatorId, context = {}) {
    if (emulatorId !== 'ryujinx') {
        return false;
    }
    try {
        const platform = context.platform || platformLib.current();
        const root = adapters.create({ platform, home: context.home || os.homedir(), env: context.env || process.env, exePath: context.exePath || (() => null) }).get('ryujinx').dataRoot();
        const file = path.join(root, 'Config.json');
        const last = `${file}.emulator-menu.last`;
        const first = `${file}.emulator-menu.bak`;
        const from = [last, first].find(f => fs.existsSync(f));
        if (!from) {
            return false;
        }
        const before = JSON.parse(fs.readFileSync(from, 'utf8'));
        const now = JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.rmSync(last, { force: true });
        const dockedMode = now.docked_mode !== false;
        const reconciled = reconcileRyujinxEntriesForDockMode(before.input_config, dockedMode);
        const wanted = JSON.stringify(reconciled);
        if (JSON.stringify(Array.isArray(now.input_config) ? now.input_config : []) === wanted) {
            return false;
        }
        now.input_config = reconciled;
        fs.writeFileSync(`${file}.tmp-${process.pid}`, JSON.stringify(now, null, 2));
        fs.renameSync(`${file}.tmp-${process.pid}`, file);
        return true;
    }
    catch {
        return false;
    }
}

module.exports = { apply, restore, describe, slotsFor, dolphinDevice, ryujinxId, knownEntry };
