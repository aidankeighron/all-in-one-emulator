# P3 S7: Switch keys and firmware (local import, checks, private vault between my devices)

Design record: [`plans/console-platform/S7-keys-firmware-vault.md`](../console-platform/S7-keys-firmware-vault.md)
(purpose, decisions 1-6, messages table, `VaultIndex`/`VaultEntry`/`VaultOffer`). Corrections in
[README.md](README.md) apply (menu installs firmware itself, version from label/log, streaming AEAD, no content guard).
Research: `research.md` R-RYUFW, R-RYULOG, R-SAFESTORAGE. Needs P1 and P2 committed.
Commit: `S7: keys and firmware import, private vault between my devices`.

Hard rules for this piece:
- **No real key or firmware file anywhere in the repo or in a test fixture.** Tests generate fake files at run time
  (random hex, fake NCA names with random bytes) in temp dirs.
- The app never prints, logs, returns over HTTP or puts in an error message a key **value** or file content. Only
  names (`header_key`), counts, sizes, generations and sha256 of whole files.
- Keys and firmware move **only** over `emumenu/vault/1`, **only** to current members, **only** sealed to the receiving
  device's `boxPub`. Never in a catalog, never over `blob/1`, never through Node HTTP to anything but 127.0.0.1.
- No URL fields, no cloud, no download of keys or firmware from anywhere.

## Files

| Path | New/changed | What | Builder |
|---|---|---|---|
| `ui/lib/keys.js` | new | parse/check `prod.keys`/`title.keys` (names only), find candidates in a folder, install with backup, firmware install, Ryujinx log mapping, status | [sonnet] |
| `ui/lib/validate.js` | changed | the existing `prod.keys` check also runs `keys.checkProdKeys` names check; existing result codes kept (`MISSING_KEYS`), new reason texts only | [sonnet] |
| `ui/server.js` | changed | `/api/keys/*` via `ui/lib/keys-routes.js`; launch error mapping uses `keys.mapRyujinxLog(tail)` | [sonnet] |
| `ui/lib/keys-routes.js` | new | routes (table below) | [sonnet] |
| `crates/emu-core/src/vault.rs` | new | vault key, chunked AEAD at rest, streaming seal to a `boxPub`, index codec, offer/request messages | [opus] |
| `crates/emu-netd/src/vault.rs` | new | `emumenu/vault/1` handler (members only), control methods, events, "ask before sending" | [opus] |
| `ui/lib/devices.js` | changed | vault calls and events | [sonnet] |
| `ui/assets/keysui.js` | new | Settings -> Games -> "Switch keys and firmware" screen, controller only, uses the S2 folder browser (`/api/fs/list`) | [sonnet] |
| `ui/index.html` | changed | entry point in the Games tab, toasts for vault sends/receives, launch error text from `keys.js` | [sonnet] |
| `test/keys-format.test.js`, `test/keys-install.test.js`, `test/keys-log.test.js` | new | Node, generated fakes | [sonnet] |
| `test/vault.test.js` | new | real netd x3 in test mode (skip when unbuilt) | [opus] |

## Data shapes

S7 spec `VaultIndex`, `VaultEntry`, `VaultOffer` kept. Additions:

```ts
type KeyCheck = {                    // checkProdKeys(text) / checkTitleKeys(text): never contains values
  ok: boolean; kind: 'prod' | 'title';
  names: number;                     // count of name = value lines
  missing: string[];                 // required names absent: 'header_key', 'key_area_key_application_00'
  maxGeneration: number | null;      // highest XX of key_area_key_application_XX (hex -> number)
  strictFormat: boolean;             // every line matches Ryujinx's importer regex (lowercase, ' = ')
  problem?: 'empty' | 'not-keys' | 'incomplete';
};
type KeysStatus = {                  // GET /api/keys/status
  dataRoot: string | null;
  prodKeys: { present: boolean; where?: 'data-root' | 'home-switch'; check?: KeyCheck; sha256?: string };
  titleKeys: { present: boolean; check?: KeyCheck };
  firmware: { present: boolean; ncaCount: number; version: string | null; versionSource?: 'log' | 'label' };
  lastLogProblem?: { code: 'MISSING_KEY_NAME' | 'HEADER_KEY' | 'NO_KEYS' | 'NO_FIRMWARE'; name?: string; at: number };
  vault: { available: boolean; entries: Omit<VaultEntry, 'file'>[] };
  messages: { id: string; text: string }[];   // S7 plain messages that apply now
};
// <configDir>/keys-status.json: { schemaVersion: 1, firmwareVersion, versionSource, lastLogProblem }
type VaultSendNotice = { entryId: string; type: string; label: string; to?: string; from?: string; at: number };
```

Vault file format (both at rest and in transit, built in `emu-core::vault`):
`"EMV1"` magic, header JSON (`{ v: 1, mode: 'rest' | 'sealed', epk?: <X25519 ephemeral pub>, noncePrefix, chunk: 1048576,
size }`), then chunks `XChaCha20-Poly1305(key, nonce = prefix(16B) || counter(u64 BE with the top bit = last chunk),
aad = header hash)`. Rest key = vault key (in the S5 secrets file). Sealed key = `HKDF(X25519(epk_secret, boxPub),
info = "emv1-seal" || epk || boxPub || senderDeviceId)`. Truncation, reordering, a missing last chunk or a different
header must all fail.

## Control methods (netd) and routes (Node)

| netd method | Params -> result |
|---|---|
| `vault.list` | -> `VaultEntry[]` without `file` (this device) |
| `vault.add` | `{ type, label, version?, absPath }` -> entry (netd reads the plain file once, seals it at rest, Node then deletes any temp copy it made) |
| `vault.remove` | `{ entryId }` |
| `vault.remoteList` | `{ deviceId }` -> `VaultOffer` (member only; online peer) |
| `vault.request` | `{ deviceId, entryId }` -> `{ jobId }`; events `vault.progress`, `vault.received` |
| `vault.export` | `{ entryId, destAbs }` -> writes the plain file 0600 to `destAbs`, which must be inside `<configDir>/vault/tmp/` |
| `vault.answer` | `{ requestId, allow }` (only when "Ask me before sending keys" is on) |
| `vault.settings` | `{ askBeforeSending? }` |

Events: `vault.sent` (VaultSendNotice, on the holder), `vault.received` (on the receiver), `vault.ask` `{ requestId,
deviceId, name, entry }`.

| Route | What |
|---|---|
| `GET /api/keys/status` | `KeysStatus` |
| `POST /api/keys/scan` `{ dir }` | candidates in a folder (S2 `fsbrowse` rules): files named `prod.keys`, `title.keys`, `*.keys`; firmware zips (`.zip` holding `*.nca`) or folders of `*.nca`; returns names, sizes, KeyCheck (no values) |
| `POST /api/keys/import` `{ path, type, label? }` | check, install into Ryujinx (backup first), and add to the vault |
| `POST /api/keys/firmware/install` `{ path | entryId, label }` | menu installer (below); `{ jobId }`, progress via `/api/jobs/:id` |
| `POST /api/keys/firmware/ryujinx` `{ path }` | fallback: start Ryujinx with `--install-firmware <path>` (owner answers its dialog) |
| `GET /api/keys/vault/remote/:deviceId` | `vault.remoteList` |
| `POST /api/keys/vault/request` `{ deviceId, entryId }` | request; on `vault.received` Node exports to `vault/tmp`, installs, deletes the temp file |
| `POST /api/keys/vault/answer` `{ requestId, allow }` | |
| `POST /api/keys/settings` `{ askBeforeSending }` | |

## Install rules (`keys.js`)

- Data root from the existing Ryujinx adapter (`ui/lib/saves/adapters.js`), the **real** data root, never a save slot.
- Keys: write `<dataRoot>/system/prod.keys` (and `title.keys`) via temp + rename, mode 0600; an existing file that differs
  is first copied to `<file>.emulator-menu.bak` (replacing an older backup). Then invalidate the validation cache.
- Firmware (R-RYUFW layout): source = a `.zip` or a folder. Collect NCA entries: names ending `.nca`, or `<id>.nca/00`
  (fragmented), with `.cnmt` removed from `*.cnmt.nca`. Refuse if none, or if any entry name has a path that would escape.
  Write to `<dataRoot>/bis/system/Contents/temp/<ncaId>.nca/00` (delete an old `temp` first), then rename
  `registered` -> `registered.emulator-menu.bak` (delete an older backup first) and `temp` -> `registered`.
  Not while a game runs (refuse with a message). Record the label in `keys-status.json` (`versionSource: 'label'`).
- Firmware present = `registered` has at least one `*.nca` folder. Version from the latest Ryujinx log line
  `Using Firmware Version: <v>` when it appears (`versionSource: 'log'`), else the label.
- Log mapping (`mapRyujinxLog(text)`): `Your key set is missing a key with the name: <n>` -> "needs newer keys" when
  `<n>` matches `key_area_key_|titlekek_|master_key_`, else "keys file looks incomplete (missing <n>)";
  `The header key is incorrect or missing` -> incomplete (missing header key); `Keys not found` -> no keys;
  `Using Firmware Version: ` with nothing after it -> no firmware. Firmware-too-old: best effort (README correction).

## Steps

1. [opus] **R-RYUFW / R-RYULOG** (done by the planner, see `research.md`). Tick; nothing to build.
2. [sonnet] **`keys.js` + tests.** `checkProdKeys`, `checkTitleKeys`, `scan`, `installKeys`, `installFirmware` (zip via
   `yauzl`, already a dependency), `firmwareStatus`, `mapRyujinxLog`, `status`. `validate.js` uses `checkProdKeys` for
   reason text. Tests:
   - `keys-format`: a generated file with `header_key` + `key_area_key_application_00..0a` (random 32-hex values) passes
     with `maxGeneration = 10`; without `header_key` -> `incomplete` and the S7 message; uppercase values -> ok but
     `strictFormat: false`; capture all console output and the returned JSON and assert none of the generated hex appears.
   - `keys-install`: temp Ryujinx root; existing different `prod.keys` -> backup made; validation cache result flips from
     `MISSING_KEYS` to ok; firmware zip of 3 fake `.nca` entries + one `x.cnmt.nca` + one fragmented `y.nca/00` -> the
     exact `registered/<id>.nca/00` layout, old `registered` kept as `.emulator-menu.bak`; zip with `../evil.nca` refused.
   - `keys-log`: each log line maps to its message; unknown lines -> null.
3. [opus] **Vault.** `emu-core::vault` (format above; vault key generated on first use and stored in the S5 secrets
   file), `emu-netd` `vault/1` + methods + events + ask-before-sending. Default send policy per owner Q2 (recommended:
   send automatically, notify both sides). Leaving the group wipes `<configDir>/vault/` (S5 `group.leave`).
   Rust tests: round trip; truncation/reorder/flipped byte/swapped header all fail; sealed to device X cannot be opened
   by device Y; 300 MiB streaming without holding it in memory (check peak RSS loosely or use a 64 MiB file + chunk count).
   `test/vault.test.js`: device B requests and receives A's `prod.keys` entry and `vault.export` gives identical bytes;
   a non-member gets nothing and no list; a removed device gets nothing; A's catalog (S6) has no vault entry; with
   ask-before-sending on, nothing is sent until `vault.answer allow`.
4. [sonnet] **UI and hooks.** `keysui.js`: status block (keys present/where/generation, firmware present/version), "Add
   from a folder" (folder browser -> scan list -> pick -> import), "Get from my devices" (online members with entries ->
   pick -> request; progress; done toast), "Install firmware" (from vault entry or folder/zip; label entry with the
   detected file name as default), "Open in Ryujinx instead" fallback, setting "Ask me before sending keys". Toasts on
   `vault.sent`/`vault.received`, dialog on `vault.ask`. Launch error and save sheet show `keys.js` messages.
   Fix-it checks come in P4.
5. [sonnet] S7 spec "As built", tick HANDOFFs, commit `S7: keys and firmware import, private vault between my devices`.

## Acceptance checks

- `test/keys-format.test.js`, `test/keys-install.test.js`, `test/keys-log.test.js`, `test/vault.test.js` pass;
  `npm test` and `cargo test --workspace` green.
- No generated key value appears in any captured log, HTTP response or thrown message.
- `git status`/`git show --stat` show no `.keys`, `.nca`, firmware zip or `vault/` files.
- By hand (owner): a new laptop gets working keys from the desktop with one button; firmware installed by the menu
  boots a game in Ryujinx; a game needing newer keys shows that message.

## As built

Built 2026-12-14. `npm test` 564 pass (488 before Round 3), `cargo test --workspace` green incl. 9 vault tests in emu-core.
- **Rust (Opus):** `emu-core::vault` (EMV1: 1 MiB chunks, rest key + sealed to the receiver's boxPub), `emu-netd` `vault/1` (members only, membership re-checked per chunk), control methods and events, auto-send of keys to a newly added member, ask-before-sending, wipe on leave, `serve.set` refuses anything inside `vault/`. Notes: [P3-build-notes-step3.md](P3-build-notes-step3.md); security note appended to the S5 review in research.md.
- **Node:** `ui/lib/keys.js` (checks by name only, scan, install with `.emulator-menu.bak` backup, firmware install into `bis/system/Contents/registered` as Ryujinx does, log mapping, status), `ui/lib/keys-routes.js` (`/api/keys/*`), `ui/lib/keyvault.js` (adds installed files to the vault, installs what arrives: requested items always, auto-sent keys only when this device has none), `ui/assets/keysui.js` (Settings -> Games -> "Switch keys and firmware"), launch error text from `mapRyujinxLog`, firmware version recorded from the log. `validate.js` only has new reason texts: its pass/fail rules are unchanged because the existing test writes a one-line `prod.keys`.
- **Deviations:** firmware install runs inside the request (no `/api/jobs`); a firmware vault entry is a single `.zip` (a folder is installed but only a `.zip` is added to the vault); the "Open in Ryujinx instead" fallback exists as `POST /api/keys/firmware/ryujinx` (starts Ryujinx with `--install-firmware`, owner answers its dialog) but has no button yet; auto-send covers `prod.keys`/`title.keys` only and only members added after this build first runs.
- **Open for the owner (security review M1):** the local HTTP API is the only gate for pairing and keys routes; a per-run page secret or a button press should be required before this runs on a shared computer.
- **Not tested here:** real Ryujinx keys/firmware, the `bis/system/Contents` path (from memory), Flatpak sandbox access.
