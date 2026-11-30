// Finding, starting and stopping emulators. On Linux they are Flatpaks from Flathub and the menu installs them.
// On Windows the menu finds each emulator's program (a path you chose with "Locate", or a folder it knows to look in)
// and starts that; emulators with download sources in emulators.json can also be installed from the menu (emulatorinstall.js).
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const flatpak = require('./flatpak');
const platformLib = require('./platform');
const emulatorInstall = require('./emulatorinstall');

function isFile(p) {
    try { return fs.statSync(p).isFile(); } catch { return false; }
}

// Looks for exeName in dir, then in folders inside it (an unzipped emulator often sits in its own folder)
function searchDir(dir, exeName, depth = 2) {
    const direct = path.join(dir, exeName);
    if (isFile(direct)) return direct;
    if (depth <= 0) return null;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const hit = searchDir(path.join(dir, e.name), exeName, depth - 1);
        if (hit) return hit;
    }
    return null;
}

function createRunner({ platform = platformLib.current(), env = process.env, getPaths = () => ({}), getUrls = () => ({}), emulatorsDir, flatpakImpl = flatpak, spawnImpl = spawn, execImpl = execFile } = {}) {
    const win = platform === 'win32';

    // The program to start for an emulator on Windows, or null if it can't be found
    function exePath(emu) {
        if (!win || !emu || !emu.windows) return null;
        const chosen = getPaths()[emu.id];
        if (chosen && isFile(chosen)) return chosen;
        const dirs = [emulatorsDir && path.join(emulatorsDir, emu.id), emulatorsDir, ...(emu.windows.dirs || []).map(d => platformLib.expandEnv(d, env))].filter(Boolean);
        for (const d of dirs) {
            const hit = searchDir(d, emu.windows.exe);
            if (hit) return hit;
        }
        return null;
    }

    return {
        platform,
        manual: win,   // emulators are found, not Flatpaks (some can still be installed by the menu: see canInstall)
        canInstall: emu => !win || !!(emu && emu.windows && emu.windows.release && emu.windows.release.length) || !!getUrls()[emu && emu.id],
        menuInstalled: emu => win && !!emulatorsDir && fs.existsSync(path.join(emulatorsDir, emu.id)),
        exePath,
        available: async () => (win ? true : flatpakImpl.available()),
        isInstalled: async emu => (win ? !!exePath(emu) : flatpakImpl.isInstalled(emu.flatpak)),
        install: (emu, onLine) => (win
            ? emulatorInstall.install(emu, { emulatorsDir, override: getUrls()[emu.id], onLine, findExe: dir => searchDir(dir, emu.windows.exe, 3) })
            : flatpakImpl.install(emu.flatpak, onLine)),
        uninstall: (emu, onLine) => (win ? emulatorInstall.uninstall(emu, { emulatorsDir, onLine }) : flatpakImpl.uninstall(emu.flatpak, onLine)),
        grantAccess: async (emu, dir) => { if (!win) await flatpakImpl.grantAccess(emu.flatpak, dir); },

        allowBluetooth: async emu => { if (!win) await flatpakImpl.allowBluetooth(emu.flatpak); },

        /**
         * Launches an emulator process with merged environment variables and reports exit.
         * @param {Object} emu - Emulator manifest entry
         * @param {string[]} args - CLI arguments to pass to the emulator
         * @param {(code: number|null, stderr: string) => void} onExit - Exit callback
         * @param {Object<string, string>} [extraEnv] - Optional per-launch environment overrides
         * @returns {Object} Spawned child process handle
         */
        launch(emu, args, onExit, extraEnv) {
            const hasExtraEnv = extraEnv && typeof extraEnv === 'object' && Object.keys(extraEnv).length > 0;
            const mergedConfigEnv = hasExtraEnv || (emu && emu.env)
                ? { ...(emu && emu.env ? emu.env : {}), ...(hasExtraEnv ? extraEnv : {}) }
                : undefined;

            if (!win) {
                return flatpakImpl.launch(emu.flatpak, args, onExit, mergedConfigEnv);
            }
            const exe = exePath(emu);
            if (!exe) {
                setImmediate(() => onExit(1, `${emu.name} was not found`));
                return { kill() {}, pid: null };
            }
            const spawnEnv = mergedConfigEnv ? { ...env, ...mergedConfigEnv } : env;
            const child = spawnImpl(exe, args, {
                cwd: path.dirname(exe),
                env: spawnEnv,
                stdio: ['ignore', 'ignore', 'pipe']
            });
            let stderr = '';
            let finished = false;
            /** @type {ReturnType<typeof setTimeout>|null} */
            let exitFlushTimer = null;

            /**
             * Invokes the exit callback once and clears pending stderr flush timers.
             * @param {number|null} code - Process exit code
             * @param {string} errorText - Collected stderr or spawn error message
             * @returns {void}
             */
            const complete = (code, errorText) => {
                if (finished) {
                    return;
                }
                finished = true;
                if (exitFlushTimer !== null) {
                    clearTimeout(exitFlushTimer);
                    exitFlushTimer = null;
                }
                onExit(code, errorText);
            };

            if (child.stderr) {
                child.stderr.on('data', d => {
                    stderr = (stderr + d).slice(-2000);
                });
            }
            child.on('error', err => complete(1, err.message));
            child.on('exit', code => {
                // Do not let inherited child handles keeping stderr open leave `current` stuck running.
                if (!finished && exitFlushTimer === null) {
                    exitFlushTimer = setTimeout(() => {
                        if (child.stderr && typeof child.stderr.destroy === 'function') {
                            child.stderr.destroy();
                        }
                        complete(code, stderr);
                    }, 150);
                }
            });
            child.on('close', code => complete(code, stderr));
            return child;
        },

        // Last resort when asking nicely did not stop it
        forceKill(emu, child) {
            if (!win) return flatpakImpl.kill(emu.flatpak);
            if (child && child.pid) execImpl('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => {});
        }
    };
}

module.exports = { createRunner, searchDir };
