# S7 Keys and firmware (local import + peer-to-peer vault)

Status: not started. Round 3. Builder: **[opus]** for the vault and transfer; [sonnet] for import UI and checks.
Depends on: S5, S6. Needed by: S11 (Fix-it checks).

## Purpose

Get `prod.keys`, `title.keys` and Switch firmware onto each of the owner's devices without hunting for folders, while
the project never ships, hosts, indexes or links to them. Two sources only:

1. **Local import** from files already on this device.
2. **Peer-to-peer** from another paired device, inside an encrypted private vault that never appears in any catalog and
   is only ever sent to devices in the owner's group.

**No Google Drive, no cloud, no URL fields** for keys or firmware. (The v2 plan's Drive options are dropped.)

## Current state (verified)

- `ui/lib/validate.js` checks that `<ryujinx data root>/system/prod.keys` exists and is not empty, and reports
  `MISSING_KEYS` for encrypted Switch formats (`.nsp`, `.xci`, `.nca`) when it is missing. The validation cache
  invalidates on `prod.keys` changes.
- Ryujinx's data root (`ui/lib/saves/adapters.js` `ryujinx().dataRoot()`): Linux Flatpak
  `~/.var/app/io.github.ryubing.Ryujinx/config/Ryujinx`; Windows `portable/` beside the exe if present, else
  `%APPDATA%\Ryujinx`. Save slots link `bis/system` except `save`, so firmware under `bis/system/Contents/registered`
  should be visible to slots (verify by hand).
- `server.js` `emulatorLogTail()` already reads Ryujinx's log when a game closes right after starting, and the error is
  shown once in the UI (`lastError`).
- README "BIOS and firmware": each person installs their own through the emulator.

## Decisions

1. The vault is app-managed: `<configDir>/vault/` holds sealed copies; the emulator's folders get plain copies on
   install (Ryujinx needs plain files). The app never prints key values and never logs file contents.
2. **At rest**: vault entries are encrypted with a random 256-bit vault key (XChaCha20-Poly1305). The vault key is
   stored with Electron `safeStorage` when available and not `basic_text`, else in `<configDir>/identity/` with mode
   0600 (same rule as S5).
3. **In transit**: only over `emumenu/vault/1` between current group members, and each item is additionally sealed to
   the requesting device's `boxKey` (X25519 sealed box), so even a relay or a bug that misroutes bytes leaks nothing.
4. **Who gets it**: a device asks; the holder sends automatically if the asker is a current member (the owner approved
   it at pairing). Every send shows a notification on both devices. A setting "Ask me before sending keys" is available
   (default off).
5. **Install**: copy `prod.keys` (and `title.keys` if present) into `<data root>/system/`; firmware install method is
   research item R-RYUFW (CLI flag if Ryujinx has one, else unpack into Ryujinx's registered-content layout exactly as
   Ryujinx's own installer does, verified against its source). Existing files are backed up to
   `<file>.emulator-menu.bak` first (same convention as `Config.json.emulator-menu.bak`).
6. **Checks and plain errors** (shown in the save sheet, the launch error and the Fix-it screen):

| Detected | Message |
|---|---|
| no `prod.keys` | "Switch games need your console's keys (prod.keys). Add them from a file, or get them from another of your devices." |
| `prod.keys` present but missing required names (e.g. `header_key`, any `key_area_key_application_*`) | "Your keys file looks incomplete (missing header key). Dump it again from your console." |
| game needs a newer key generation than the file has (from Ryujinx's log, R-RYULOG) | "This game needs newer keys than you have. Dump keys from a console on a newer system version." |
| firmware missing | "Ryujinx has no Switch firmware installed. Add it from a file or another device." |
| firmware older than the game needs (from Ryujinx's log or the game's required system version, R-RYUFW) | "This game needs firmware X or newer; you have Y." |

   Checking key file *format* only reads names and value lengths, never values into logs.

## Data shapes

```ts
type VaultIndex = {                   // <configDir>/vault/index.json
  schemaVersion: 1;
  entries: VaultEntry[];
};
type VaultEntry = {
  id: string;                         // random 16 hex
  type: 'prod.keys' | 'title.keys' | 'firmware';
  label: string;                      // "Firmware 19.0.1" (from the owner or detected), never a key value
  version?: string;                   // firmware version when known
  size: number; sha256: string;       // of the plain content (firmware: of the archive the app builds)
  addedAt: number; from: 'local' | string;   // or source deviceId
  file: string;                       // sealed blob file name in vault/
};
type VaultOffer = { deviceId: string; entries: Omit<VaultEntry, 'file'>[] };   // over emumenu/vault/1 only
```

## Files to touch

| Path | Change |
|---|---|
| `crates/emu-core/src/vault.rs` | new. Seal/open, index, offer/request messages. [opus] |
| `crates/emu-netd/` | `emumenu/vault/1` handler; members only. [opus] |
| `ui/lib/keys.js` | new. Find files in a chosen folder or on removable drives (via S2 `fsbrowse`), check format, install into Ryujinx, backups, plain-error mapping. [sonnet] |
| `ui/lib/validate.js` | extend the existing `prod.keys` check with the format check (keep existing result codes). [sonnet] |
| `ui/server.js` | `/api/keys/*`: status, import from path, install, vault list, request from device. Launch error mapping uses `keys.js`. [sonnet] |
| `ui/index.html` | Settings -> Switch keys and firmware (controller-only, uses S2 folder browser). [sonnet] |
| `test/keys-format.test.js`, `test/keys-install.test.js`, `test/vault.test.js` | new. Test inputs are built at run time with random hex; no real keys anywhere. |

## Implementation steps

1. [opus] Research R-RYUFW and R-RYULOG against the Ryubing source for the version the owner uses; write findings to
   `research.md`.
2. [sonnet] `keys.js` format check, install with backup, error mapping; tests with generated fake files.
3. [opus] Vault (`emu-core`), sealed storage, member-only transfer, notifications.
4. [sonnet] UI and Fix-it hooks.
5. Commit `S7: keys and firmware import, private vault between my devices`.

## Acceptance checks

- `test/keys-format.test.js`: a generated file with the required names passes; one missing `header_key` gives the
  "incomplete" message; the check output and logs never contain the generated values (scan captured console output).
- `test/keys-install.test.js`: installs into a temp Ryujinx root, backs up an existing file, validation cache flips
  from `MISSING_KEYS` to ok.
- `test/vault.test.js` (two loopback netd devices): device B requests and receives the vault entry from A; a
  non-member gets nothing and no list; a removed device gets nothing; the catalog of A contains no vault entry.
- By hand: a new laptop gets working keys from the desktop with one button; a game needing newer firmware shows that
  exact message.

## Risks

- Ryujinx firmware install from outside its UI may break across versions (R-RYUFW). Keep a manual fallback message:
  "Open Ryujinx -> Tools -> Install Firmware" via the existing **Open** button.
- `safeStorage` backends on Linux (R-SAFESTORAGE).
- Owners must not put key files in the repo: S11's content guard blocks them.

## Not in S7

Google Drive or any cloud (dropped), sharing keys with anyone outside the owner's group (never).

(P5 drive: see the S5 spec, "P5 browser drive". Keys screen opened with no errors; nothing real imported.)
