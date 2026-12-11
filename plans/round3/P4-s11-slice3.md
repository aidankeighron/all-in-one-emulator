# P4 S11 slice 3: package netd, network and keys Fix-it checks, retire the legacy share, config mirror

Design record: [`plans/console-platform/S11-install-update-troubleshoot.md`](../console-platform/S11-install-update-troubleshoot.md)
(slice table row 3, `FixCheck` shape; the content guard there is **cancelled**). Builds on Round 2's `ui/lib/fixit.js`
(`createFixit({ checks })`, pure check builders, `GET /api/fixit`, "Video checks" block in Settings -> Movies).
Needs P1-P3 committed. Commit: `S11: package emu-netd, network and keys checks, retire legacy share`
(step 4 is its own commit, only with the owner's OK).

## Files

| Path | Change | Builder |
|---|---|---|
| `scripts/build-netd.js` | already from P1; add `--target` passthrough if `build.js` needs it | [sonnet] |
| `scripts/build.js` | build netd before electron-builder when `ui/bin/emu-netd[.exe]` is missing (same way it treats the daemon; read the file first) | [sonnet] |
| `scripts/release-check.js` (+ its test) | also require `ui/bin/emu-netd[.exe]` for the platform | [sonnet] |
| `.github/workflows/release.yml` | `rust-cache` `workspaces:` gains `. -> target` next to `daemon`; new step "Build the device network helper" `npm run build:netd` after the daemon step | [opus] |
| `ui/lib/setup.js`, `ui/assets/setupui.js` | setup item `netd` (info only): "Device network helper: found / not found (rebuild or reinstall)" | [sonnet] |
| `ui/lib/fixit.js` | new pure builders: `netdCheck`, `secretsCheck`, `relayCheck`, `peersCheck`, `clockCheck`, `keysCheck`, `firmwareCheck` | [sonnet] |
| `ui/server.js` | register the new checks; legacy share changes (step 3) | [sonnet] |
| `ui/index.html` | "Network checks" block in Settings -> Devices, "Keys checks" block in the keys screen (same renderer as Video checks) | [sonnet] |
| `ui/lib/itemstate.js`, `test/itemstate.test.js` | step 4 only, with owner OK | [sonnet] |
| `README.md` | "My devices" section (pairing, away from home, relays, what is shared, legacy sharing note), keys/firmware section replaces "each person installs their own" | [sonnet] |
| `test/fixit.test.js` | new cases for each builder | [sonnet] |

## Fix-it checks (`FixCheck` shape from S11)

| id | Inputs (injected) | ok | warn | fail / unknown |
|---|---|---|---|---|
| `netd` | supervisor state | running, version | restarting (backoff) | binary missing -> fail "Device network helper missing; reinstall"; `locked` -> fail "Open the Emulator Menu app to unlock this device's keys" |
| `secrets` | `identity.get` + wrap backend | wrapped (keyring/DPAPI) | plain 0600 file (Linux without keyring, `basic_text`, dev server): "Device keys are stored unencrypted (mode 0600) because no keyring was found" | mode not 0600 on Linux -> fail with fix "Fix permissions" (`POST /api/devices/fix-perms`) |
| `relay` | `net.status` (home relay, latency) | relay reachable (or relays off by choice) | slow (> 1 s) | unreachable -> warn "Away from home may not work" (no fix) |
| `peers` | `peers.list` | each online peer listed with `direct`/`relay` | any on `relay` while on the same LAN | none online -> unknown "No other device is on right now" |
| `clock` | last `clock_skew` refusal / peer HLC drift | within 1 min | 1 min..24 h: "This computer's clock is N min off; device sync still works but shows odd times" | refused ops -> fail "Set the clock automatically" |
| `keys` | `keys.status()` | prod.keys present, complete, generation N | `home-switch` only or `strictFormat: false` | missing / incomplete -> fail with fix "Add keys" (opens the keys screen) |
| `firmware` | `keys.status()` | present, version | present, version unknown | missing -> fail with fix "Install firmware" |

All messages are plain text; no paths outside `~` shortening, no keys, no device secrets, no tokens.

## Steps

1. [sonnet] **Package netd.** `build.js`, `release-check.js` (+ test), setup item; `release.yml` step **[opus]** (read the
   S13 spec and the current workflow first; dry-run logic unchanged; no tests added to any workflow). Licence check:
   `cargo metadata --format-version 1` -> list licences of all crates, confirm MIT/Apache/BSD/ISC/Zlib/Unicode only;
   record the list command and result in the S11 spec "Slice 3 as built".
   Verify: `node scripts/build.js linux --publish never` produces an AppImage whose `resources/bin/` has both
   `virtualpad-daemon` and `emu-netd` (`./dist/*.AppImage --appimage-extract` into a temp dir, then `ls`); delete
   `dist/` and the extract afterwards; `npm test` green.
2. [sonnet] **Fix-it checks.** Builders + tests (`test/fixit.test.js` gets one case per row of the table); wire into
   `server.js`; UI blocks. Verify: `curl -s localhost:3000/api/fixit | jq '.checks[].id'` lists the 4 video checks plus
   the 7 new ones (netd checks say "not set up" when no identity exists: status `unknown`, not `fail`).
3. [sonnet] **Retire the legacy key share** - only after P2's acceptance checks are all ticked in HANDOFF.
   - Settings -> Library: the sharing and "other computer" controls move under a collapsed "Legacy sharing (old)" with
     the text "Replaced by My devices. Still works until a later update removes it."
   - The share server no longer starts at launch unless `libShare` is already true in `config.json` (existing users keep
     it this release); new installs cannot turn it on (the switch is shown only when already on, so it can be turned off).
   - Old remote tiles are hidden when the same `sha256`/path is offered by a paired device (P2 step 7 already does this).
   - `ui/lib/library.js` code stays (removal is Round 5); `test/server-library.test.js` unmodified and green.
   - Note it in console-platform HANDOFF "Do not touch" (library.js now "retired, remove in Round 5").
4. [sonnet] **Remove the S0 `config.json` mirror** - **only if the owner said yes to round3 README Q3 (config mirror)**; otherwise skip and
   write "kept by owner choice" in HANDOFF.
   - `itemstate.setMark`/`recordPlayed` stop writing `legacy`; `getMark`/`getLastPlayed`/`importLegacy` keep reading it.
   - `test/itemstate.test.js`: change only the two mirror tests (lines ~25-46: "marks are mirrored into legacy config
     keys", "last played ... max of both wins") so they assert legacy is **not** written but still read; all other
     tests unmodified. Say in the commit message that the owner approved this test change.
   - Own commit: `S11: stop mirroring marks into config.json (owner OK)`.
5. [sonnet] README sections; S11 spec "Slice 3 as built"; tick HANDOFFs; commit.

## Acceptance checks

- `npm test` and `cargo test --workspace` green; `npm run release:check -- --platform linux` (or the script's current
  flags) fails without `ui/bin/emu-netd` and passes with it.
- Local Linux build contains `resources/bin/emu-netd`; nothing from `dist/` or `ui/bin/` is committed.
- `GET /api/fixit` returns the new checks; none of them leaks a path outside `~`, a key, a token or a device secret
  (test asserts on generated fake values).
- Legacy share: a fresh config has no share server listening (`ss -ltn | grep 8765` empty after `npm run server`).

## As built

(fill in: date, licence list result, build check result, which of step 3/4 ran, test counts)
