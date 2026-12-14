# P3 step 3 build notes: the vault (emu-core + netd + devices.js)

Date: 2026-12-14. Builder: Opus subagent. Branch `claude/ecstatic-planck-s1pec4`, not committed (owner commits).
Not touched: `ui/lib/keys.js`, `keys-routes.js`, `validate.js`, `ui/server.js`, `ui/index.html` (the other session).

## Files

| Path | What |
|---|---|
| `crates/emu-core/src/vault.rs` (new) | EMV1 format (`Sealer`/`Opener`, `seal_stream`/`open_stream`, `read_prelude`), `VaultIndex`/`VaultEntry`/`EntryView`/`VaultOffer`, `VaultMsg` (vault/1 frames). 9 tests. |
| `crates/emu-core/src/identity.rs` | `Identity::with_vault_key`; `is_spoofing_char` now `pub(crate)` (labels use it). |
| `crates/emu-netd/src/vault.rs` (new) | vault/1 serve + dial, control methods, events, ask-before-sending, auto-send manager, wipe. |
| `crates/emu-netd/src/{app,main,net,mesh}.rs` | `App.vault`, `App.wrap_key`; dispatch `vault.*`; `group.leave` wipes the vault; vault/1 from members goes to `vault::serve_conn` (was 501); `Mesh::is_online`; `serve.set` refuses paths inside `<configDir>/vault/` (reason `not allowed`). |
| `Cargo.toml` | dev profile: `emu-core` opt-level 2, `chacha20`/`poly1305` opt-level 3 (the AEAD is generic code compiled into emu-core; unoptimised it ran at ~3 MB/s, a 64 MiB test took 20 s, now 0.3 s). Release unchanged. |
| `ui/lib/devices.js` | vault calls (below); `call()` now forwards per-call options (timeouts). |
| `test/vault.test.js` (new) | real netd x4 (A+B paired, C paired later, S stranger), ~6 s; skips when netd is unbuilt. |
| `plans/console-platform/research.md` | "S7 vault note" appended to the S5 review. |

## Where things live (what Node must pass)

- netd's vault folder: `<configDir>/vault/` (`configDir` = what the supervisor passes as `--config-dir`, i.e.
  `platform.configDir()`). Node never reads or writes in it except `vault/tmp/`.
- **Adding** (`vault.add`): Node passes `absPath` = absolute path of a plain file (the user's `prod.keys`/`title.keys`,
  or a firmware **`.zip`**). netd reads it once, seals it to `vault/<id>.emv`. Firmware must be one file: if the user
  picked a folder of `.nca`, Node zips it first (or adds only from zips) and deletes its temp zip after the call.
  Limits: keys files 1 MiB, firmware 4 GiB. Same type + same sha256 returns the existing entry (`existing: true`).
- **Getting bytes out** (`vault.export`): Node picks `destAbs` = `<configDir>/vault/tmp/<any name not starting with '.'>`
  (directly inside `tmp/`, must not exist). netd writes the plain file 0600 (checked against the entry's sha256), Node
  installs from it (keys: copy to `<dataRoot>/system/prod.keys`; firmware: unzip per R-RYUFW), then **deletes it**.
  netd also deletes everything in `vault/tmp/` at its next start.
- **Received items** land in the vault only (sealed). Node is told by `vault.received` and then exports + installs.

## Control methods (devices.js name -> netd method)

All refuse with `locked` while secrets are locked. Errors are `{code, message}` (NetdError `code`).

| devices.js | netd method | Params -> result | Error codes |
|---|---|---|---|
| `vaultList()` | `vault.list` | -> `EntryView[]` | |
| `vaultAdd({type, label, version?, absPath})` | `vault.add` | -> `EntryView` (+ `existing: true` if already there); 120 s timeout | `bad_request`, `not_found`, `limit`, `changed` (file changed while read), `io` |
| `vaultRemove(entryId)` | `vault.remove` | -> `{ok:true}` | `not_found` |
| `vaultExport(entryId, destAbs)` | `vault.export` | -> `{path, size, sha256, type}`; 120 s timeout | `bad_request`, `bad_path`, `exists`, `not_found`, `damaged`, `io` |
| `vaultRemoteList(deviceId)` | `vault.remoteList` | -> `{deviceId, entries: EntryView[]}` (VaultOffer) | `not_member`, `offline` |
| `vaultRequest(deviceId, entryId)` | `vault.request` | -> `{jobId}` | `not_member`, `busy` (same item already coming, or 2 running), `bad_request` |
| `vaultJobs()` | `vault.jobs` | -> `[{jobId, deviceId, entryId, state, received, size, message, code}]` | |
| `vaultAnswer(requestId, allow)` | `vault.answer` | -> `{ok:true}` | `not_found` (timed out / already answered) |
| `vaultAsks()` | `vault.asks` | -> open questions `[{requestId, deviceId, name, entry, auto, at}]` (page reload) | |
| `vaultSettings({askBeforeSending}?)` | `vault.settings` | -> `{askBeforeSending}` (no arg = read) | `bad_request` |

`EntryView` = `{ id (16 hex), type: 'prod.keys'|'title.keys'|'firmware', label, version?, size, sha256, addedAt,
from: 'local'|<deviceId> }` (S7 `VaultEntry` without `file`).

Job `state`: `connecting` -> [`waiting-approval`] -> `receiving` -> `done` | `failed`.

## Events (via the supervisor 'event' fan-out / devices ring)

| Event | Where | Data |
|---|---|---|
| `vault.changed` | any device | `{entries: EntryView[]}` after add/remove/receive |
| `vault.progress` | requester | job view (above), throttled to ~3/s while receiving |
| `vault.received` | receiver | `{entryId, type, label, entry: EntryView, from, fromName, at, auto, existing, jobId}` (`jobId` null for auto) |
| `vault.failed` | requester | `{jobId, deviceId, entryId, code, message}`; codes `denied`, `timeout`, `busy`, `unknown`, `not-member`, `offline`, `bad`, `io` (message is plain English) |
| `vault.sent` | holder | VaultSendNotice `{entryId, type, label, to, toName, at, auto}` (after the receiver confirmed) |
| `vault.ask` | holder, only with the switch on | `{requestId, deviceId, name, entry, auto, at}`; unanswered for 2 min = refused |
| `vault.askClosed` | holder | `{requestId, outcome: 'allowed'|'denied'|'timeout'}` (close the dialog) |

## Policy as built

- Request: any current member may list and request any entry (keys and firmware).
- Auto-send (owner answer 2): when a device first learns of a newly added member, it sends that member its
  **keys entries** (`prod.keys`, `title.keys`; never firmware). Members already in the group when this build first runs
  are not sent anything. Every member holding keys tries; the receiver answers "have" to duplicates, so each item
  arrives once. Offline new members stay pending (`vault/push.json`) and are retried every 30 s while online.
- "Ask me before sending keys" (`vault.settings`, default off) gates every send from this device, requested or auto.
- Leaving the group (`group.leave`, or `group.remove` of itself) deletes `<configDir>/vault/` (installed files stay).
  Being removed by another device does **not** wipe (it just cannot reach anyone).

## What Node should wire (suggestions for keys-routes.js / UI)

1. Import: `keys.check*` -> install into Ryujinx -> `devices.vaultAdd({type, label, absPath})` (add after a
   successful install; a vault failure should not fail the import).
2. "Get from my devices": `peers()` (online) -> `vaultRemoteList(id)` -> `vaultRequest(id, entryId)`; on
   `vault.received` with that `jobId`: `vaultExport(entry.id, <configDir>/vault/tmp/<random>)` -> install -> unlink.
3. Auto-received keys (`vault.received` with `auto: true`): install only when the device has **no** `prod.keys` yet (or
   the same sha256); otherwise show "Keys from <fromName> are ready - install?" instead of overwriting.
4. Toasts: `vault.sent` ("Sent <label> to <toName>"), `vault.received` ("Got <label> from <fromName>"); dialog on
   `vault.ask` -> `vaultAnswer`; close it on `vault.askClosed`; `vaultAsks()` on screen open.
5. Security (see research.md "S7 vault note"): require the per-run page secret (S5 M1) on `POST /api/keys/*` and
   `POST /api/devices/pair/*` before shipping to multi-user machines; never put `absPath`/`destAbs` content or
   key values in HTTP responses or logs.

## Deviations from the P3/S7 spec

1. Extra events `vault.changed`, `vault.failed`, `vault.askClosed`; extra methods `vault.jobs`, `vault.asks`.
2. `vault.ask` data adds `auto` and `at`. `vault.received` adds `entry`, `existing`, `jobId`, `fromName`.
3. Firmware entries are one file (a zip); `sha256` is of that file.
4. Auto-send covers keys only (firmware is always requested), with the "known members" rule above.
5. Header does not carry the sender id; the receiver uses the authenticated peer id in HKDF (spec formula kept).
6. A wipe also happens on `group.remove` of this device (that is `group.leave` in S5).

## Checks run

- `cargo test --workspace`: emu-core 76 (9 new vault), emu-netd unit 7, iroh_proto 1, mesh 2, netd e2e 6 (unmodified):
  all pass. `cargo clippy --workspace --all-targets`: no warnings.
- `npm test`: 560 tests, 560 pass (includes `test/vault.test.js`). `test/vault.test.js` repeated 20+ times: one test
  race found (A or B may be the one that delivers to C) and fixed; 10/10 clean after.
- `pgrep -fa emu-netd` empty after every run. `git status`: no target/, keys, `.emv` or config files.
