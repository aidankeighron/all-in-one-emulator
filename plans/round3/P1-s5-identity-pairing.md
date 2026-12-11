# P1 S5: device identity, device group, QR and code pairing

Design record: [`plans/console-platform/S5-device-identity-pairing.md`](../console-platform/S5-device-identity-pairing.md)
(trust model, op rules, pairing flows A/B/C, threat table: all still apply unless the corrections in
[README.md](README.md) say otherwise). Research: `research.md` R-PAKE, R-QRLIB, R-SAFESTORAGE, R-IROH.
Commit: `S5: device identity, group log, QR and code pairing` (more commits allowed, same prefix).

Rules for this piece: never commit device keys, wrap keys, tokens or a test config dir; logs never contain secrets,
codes, `s`, SAS, keys or token; `ui/server.js` keeps `127.0.0.1` and `allowed(req)`.

## Files

| Path | New/changed | What | Builder |
|---|---|---|---|
| `Cargo.toml` (root) | new | workspace: `members = ["crates/emu-core", "crates/emu-netd"]`, `exclude = ["daemon"]`, `resolver = "2"`, `[workspace.package]` (edition 2021, version, license, rust-version 1.91), `[profile.release]` like `daemon/` (strip, lto, opt-level "s"), `[profile.dev.package.*]` opt-level 3 for curve25519-dalek/ed25519-dalek/sha2 (test speed) | [opus] |
| `Cargo.lock` | new | committed | [opus] |
| `.gitignore` | changed | add `/target`, `*.keys`, `/test-netd-*` (temp dirs if any land in the repo by mistake) | [opus] |
| `crates/emu-core/` | new | lib crate, no tokio, no sockets: `b32.rs`, `canon.rs`, `identity.rs`, `hlc.rs`, `group.rs`, `pair.rs`, `wordlist.rs`, `wire.rs`, `error.rs` | [opus] |
| `crates/emu-netd/` | new | bin `emu-netd`: control socket, iroh endpoint with `emumenu/pair/1` (and the ALPN skeleton for S6), mDNS pairing advert, test LAN | [opus] |
| `scripts/build-netd.js` | new | like `build-daemon.js`: `cargo build --release -p emu-netd` at repo root, copy to `ui/bin/emu-netd[.exe]`; export pure helpers for tests | [sonnet] |
| `package.json` | changed | script `"build:netd": "node scripts/build-netd.js"` (packaging is P4) | [sonnet] |
| `ui/lib/netd/client.js` | new | NDJSON control client: `connect({port, token})`, `call(method, params, {timeoutMs})`, `on(event, fn)`, reconnect | [opus] (socket + token) |
| `ui/lib/netd/supervisor.js` | new | find binary, spawn, stdin handshake, ready line, restart with backoff, stop; injected `spawn`/`fs` for tests | [opus] |
| `ui/lib/devices.js` | new | facade over the client for S5 (and later S6/S7): `status()`, `createGroup`, `startPairing`, `scan`, `lanSessions`, `enterCode`, `confirm`, `cancel`, `remove`, `leave`, `rename`, event fan-out for SSE/poll | [sonnet] |
| `ui/lib/devices-routes.js` | new | `createDeviceRoutes({ devices }) -> { handle(req,res,route,url) }`, `/api/devices/*` (table below) | [sonnet] |
| `ui/server.js` | changed | create devices + routes, lazy start (README decision 10), one `if (url.pathname.startsWith('/api/devices/'))` branch after `allowed(req)`; `start({ secretWrap })` option | [sonnet] |
| `electron/main.js` | changed | `secretWrap` hook with async `safeStorage` (below) passed to `server.start` | [opus] (key material) |
| `ui/assets/devicesui.js` | new | `window.DevicesUI = { open, pad(st), key(e) }`: My devices, Add this device (QR/code), Add a device (enter code), SAS confirm, remove/leave, notifications | [sonnet] |
| `ui/index.html` | changed | Settings tab `devices` (TABS gains `'devices'` before `'system'`), hooks in `pollGamepad()`/`keydown`/`homeGridActive()` like `importui.js`, toast for `group.added` | [sonnet] |
| `ui/lib/setup.js`, `ui/assets/setupui.js` | changed | optional setup item `devices`: "Start My devices" / "Add to my devices" / skip (flow C) | [sonnet] |
| `test/netd-client.test.js` | new | client vs a fake NDJSON server (auth line, calls, events, bad token closes) + real binary | [opus] (built with the client) |
| `test/netd-supervisor.test.js` | new | injected spawn: handshake on stdin, ready parse, backoff, binary missing -> `unavailable`; real binary: wrap key, locked restart, crash restart, no orphan | [opus] |
| `test/netd-bin.js` | new | test helper (not a test file): `EMU_NETD_BIN` or `cargo build -p emu-netd --features test-lan`, else skip | [opus] |
| `test/devices-routes.test.js` | new | routes vs a fake devices facade; `allowed()` still enforced (403 without localhost Host/Origin) | [sonnet] |
| `test/devices-pair.test.js` | new | real `emu-netd` x3 in test mode (skips with a message if the binary is not built) | [opus] |
| `test/build-netd.test.js` | new | pure helpers of `build-netd.js` (paths, binary names) | [sonnet] |

## Data shapes

S5 spec shapes (`DeviceRecord`, `GroupOp`, `GroupState`, `PairQr`) are kept. Additions:

```ts
// <configDir>/identity/device.json  (0600, dir 0700). Never logged, never sent.
type SecretsFile =
  | { schemaVersion: 1; deviceId: string; boxPub: string; wrapped: false; secrets: string }   // b64url(JSON Secrets)
  | { schemaVersion: 1; deviceId: string; boxPub: string; wrapped: true; nonce: string; ct: string }; // XChaCha20-Poly1305(wrapKey, aad=deviceId)
type Secrets = { sign: string /* 32B seed b64url */; box: string /* 32B */; vault?: string /* 32B, S7 */ };

// <configDir>/identity/profile.json  (not secret): name, platform, kind shown to others
type Profile = { schemaVersion: 1; name: string; platform: string; kind: 'desktop' | 'headless' | 'phone' | 'tablet' };

// netd stdin, first line, then stdin stays open (EOF = parent gone -> netd exits within 2 s)
type Handshake = { token: string /* 64 hex */; wrapKey: string | null /* 64 hex */ };
// netd stdout, first line
type Ready = { event: 'ready'; port: number; deviceId: string; locked: boolean; version: string };

// Control socket (127.0.0.1:<port>), NDJSON, max line 1 MiB. First client line: { auth: token } (constant-time compare,
// wrong -> close, 3 wrong in 10 s -> refuse new connections for 10 s). Good token -> netd sends
// { event: 'authed', data: { version } } first; events and responses then interleave in any order.
type Req = { id: number; method: string; params?: object };
type Res = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: { code: string; message: string } };
type Evt = { event: string; data: unknown };

// Pairing state shown in the UI (event 'pair.state' and method 'pair.status')
type PairView = {
  role: 'new' | 'member'; mode: 'qr' | 'code'; sessionId?: string;
  phase: 'idle' | 'waiting' | 'busy' | 'sas' | 'confirmed-here' | 'done' | 'failed' | 'cancelled' | 'expired' | 'locked-out';
  label?: string;              // 2-word session label (new device)
  qrSvg?: string; qrText?: string;  // qrText only in test mode (the UI never shows or copies it)
  code?: string;               // 8 digits, new device, code mode
  expiresAt?: number;          // ms
  peer?: { deviceId: string; name: string; platform: string; kind: string; groupName?: string; memberCount?: number };
  sas?: string;                // "482 913", only in phase 'sas'/'confirmed-here'
  attemptsLeft?: number; message?: string;
};

// emumenu/pair/1 frames (u32 BE length + JSON). A = member, N = new device.
type PairHello     = { t: 'hello'; v: 1; a: DeviceRecord; groupId: string; groupName: string; memberCount: number; nonceA: string; proof: string }; // QR: HMAC(s, "pair-hello"||aId||nId||nonceA); code: omitted (PAKE first)
type PakeMsg       = { t: 'pake'; msg: string };              // code mode only, both directions, before hello
type PakeConfirm   = { t: 'pake-confirm'; mac: string };      // HMAC(K, "confirm-A"|"confirm-B"||aId||nId||pakeTranscriptHash)
type PairChallenge = { t: 'challenge'; nonceN: string; n: DeviceRecord };
type PairDecision  = { t: 'decision'; accept: boolean; mac: string };   // mac = HMAC(k, "decide"||side||accept||sas)
type PairAdmit     = { t: 'admit'; ops: GroupOp[] };
type PairDone      = { t: 'done'; ok: boolean; reason?: string };
type PairRefuse    = { t: 'refuse'; reason: 'busy' | 'expired' | 'bad-proof' | 'no-session' | 'locked-out' };
// Refused at connect time (no session, busy, expired, locked-out): QUIC close code 1 with the reason as close text
// instead of a refuse frame. Cancel before the SAS step: { t:'done', ok:false, reason:'cancelled' }.
// Other ALPNs: close 403 "not a member" for non-members, 501 "not yet" for members until S6.
```

`k` = `s` (QR) or, in code mode, `HKDF-SHA256(SPAKE2 key, "emumenu-pake-k" || th)` with
`th = sha256(len-prefixed msgA, msgB, aId, nId, sessionId)`; `pake-confirm` MACs use this `k` (A confirms first; N
answers only after checking it). PAKE/hello must finish within 15 s of connecting. SAS = first 20 bits of `HKDF-SHA256(k, info="sas"||aId||nId||nonceA||nonceN)`
mod 10^6, zero-padded, shown `ddd ddd`. Session label = 2 words from a fixed 256-word list in `wordlist.rs`, indices from
`HKDF(s, "label")`.

HLC string `"<ms 13 digits>.<counter 4 digits>.<deviceId>"` compares correctly as a string. A received HLC more than
24 h ahead of local wall time is refused (`clock_skew`, shown in Fix-it in P4).

## Control methods and events (S5 part)

| Method | Params -> result |
|---|---|
| `identity.get` | -> `{ deviceId, boxPub, profile, locked, lockReason: null \| 'wrapped' \| 'corrupt' \| 'unreadable', wrapped, keyFileMode }` (a corrupt secrets file starts netd locked, file untouched) |
| `identity.setProfile` | `{ name?, kind? }` -> Profile (also signs a `rename` op when in a group) |
| `group.state` | -> `{ inGroup, groupId?, groupName?, members: DeviceRecord[], removed: string[], me }` (no ops by default; `{ ops: true }` for tests) |
| `group.create` | `{ groupName }` -> group.state (refused if already in a group) |
| `group.remove` | `{ deviceId, cutoffHlc? }` -> group.state |
| `group.addedBy` | `{ deviceId }` -> `[{ deviceId, name, at }]` (devices it approved, for the cutoff list) |
| `group.leave` | -> `{ ok }` (signs own remove, wipes group state; S7 later wipes vault copies) |
| `pair.start` | `{ mode: 'qr' | 'code' }` -> PairView (new device; at most one session; refreshes every 5 min while open, at most 6 times; `already_in_group` / `locked_out` errors) |
| `pair.cancel` | -> PairView |
| `pair.status` | -> PairView |
| `pair.scan` | `{ qrText }` -> PairView (member; connects to N) |
| `pair.lanSessions` | -> `[{ sessionId, deviceId, name, platform, kind }]` (member; from mDNS or the test LAN dir) |
| `pair.enterCode` | `{ sessionId, code }` -> PairView (member) |
| `pair.decide` | `{ accept: boolean }` -> PairView (either side) |

Events: `pair.state` (PairView), `group.changed` (group.state), `group.added` `{ device, by, at }`,
`group.removed` `{ deviceId, by, at, me: boolean }`, `netd.log` (level + plain text, already redacted).

## HTTP routes (`ui/lib/devices-routes.js`)

All behind `allowed(req)` (existing check before the branch). JSON in/out. `503 { error: 'netd_unavailable' }` when the
binary is missing; `423 { error: 'locked' }` when secrets are wrapped and no wrap key was given.

| Route | Calls |
|---|---|
| `GET /api/devices/status` | `identity.get` + `group.state` + `pair.status` + `{ running, unavailableReason }` |
| `POST /api/devices/group` `{ groupName }` | `group.create` |
| `POST /api/devices/profile` `{ name }` | `identity.setProfile` |
| `POST /api/devices/pair/start` `{ mode }` / `POST .../pair/cancel` / `GET .../pair` | pairing on the new device |
| `GET /api/devices/pair/lan` / `POST .../pair/code` `{ sessionId, code }` | member, code flow |
| `POST /api/devices/pair/scan` `{ qrText }` | member, QR flow (used by tests and later by the phone path; no UI on desktop) |
| `POST /api/devices/pair/decide` `{ accept }` | both sides |
| `POST /api/devices/remove` `{ deviceId, cutoffHlc? }` / `GET /api/devices/added-by/:id` / `POST /api/devices/leave` | membership |
| `GET /api/devices/events?since=<n>` | long-poll (25 s) of buffered events (ring of 200) for the page; no SSE needed |

## Electron wrap key (`electron/main.js`, [opus])

```js
// after app ready; passed as server.start({ ..., secretWrap })
const secretWrap = { async get() {
  const { safeStorage } = require('electron');
  const backend = process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : 'os';
  if (!(await safeStorage.isAsyncEncryptionAvailable()) || backend === 'basic_text' || backend === 'unknown') return { key: null, backend };
  // <configDir>/identity/wrap.bin: encryptStringAsync(hex of 32 random bytes); create once (0600); re-encrypt on shouldReEncrypt
  return { key: hex, backend };
} };
```

**As built (P1.6a):** `createSecretWrap()` in `electron/main.js`, passed as `server.start({ ..., secretWrap })`;
one load per run (memoised), a failed/null result is retried next call; `wrap.bin` written tmp + fsync + rename, 0600,
dir 0700; write failure -> `{ key: null, backend, error: 'unwritable' }` (key only returned once it is on disk).
**Conflict to decide (P1.7 / owner):** `main.js` already sets `app.commandLine.appendSwitch('password-store', 'basic')`
(no keyring prompt in kiosk mode), and that forces the `basic_text` backend on Linux, so on Linux the key is always
`null` and `device.json` stays plain 0600 until that switch is changed. Windows (DPAPI) is unaffected.

The server passes `key` in the netd handshake and `backend` into `identity.get` results for Fix-it. A wrap key is never
written anywhere else, never logged, never sent over HTTP. If `wrap.bin` exists but cannot be decrypted, return
`{ key: null, backend, error: 'unreadable' }` and netd reports `locked` (never a new identity).

## Steps

1. **Research** (done, see [R0-research.md](R0-research.md)). Tick it.
2. [opus] **Workspace + `emu-core` identity, canon, b32, hlc, wire.** Root `Cargo.toml` (exclude `daemon`), `.gitignore`.
   `identity`: generate (OS RNG), load, save atomically (tmp + rename, 0600 file / 0700 dir on Unix), wrap/unwrap,
   sign/verify; a corrupt or unreadable file is an error, never a new identity. `canon`: RFC 8785 for the subset, rejects
   floats and integers above 2^53. `wire`: frame encode/decode with the 1 MiB cap.
   Tests: sign/verify round trip; tampered byte fails; key file mode 0600; corrupt file -> error and the file is untouched;
   wrapped file without key -> `Locked`; canon vectors (key order, unicode escapes, nested); HLC monotonic, merge, skew limit.
   Verify: `cargo test -p emu-core`; `cd daemon && cargo metadata --no-deps >/dev/null` still works (exclude is right).
   Built 2026-12-11 with steps 3-5; check results, API re-check and deviations: [P1-build-notes-steps2-5.md](P1-build-notes-steps2-5.md).
3. [opus] **`emu-core::group`.** Validation (sig, chain, signer membership in causal past, limits 32 devices / 1 MB / op
   4 KB, one `create`), merge (dedupe by op hash, pending ops with unknown `prev` kept up to 256), membership as a
   fixpoint (remove wins and is permanent; `cutoffHlc` voids adds by the removed device at/after the cutoff, and
   transitively anything only those adds made valid), rename LWW by HLC, `addedBy(deviceId)`.
   Tests: proptest (add `proptest` as dev-dependency) with random op sets and orders -> same members; remove beats a
   concurrent add; cutoff voids later adds and their children; forged sig, wrong groupId, unknown signer, oversize all
   rejected; a removed device cannot re-add itself.
   Verify: `cargo test -p emu-core group`.
   As built: the insert check is structural (signer has a create/add in the causal past) so every device accepts the
   same ops; cutoff removes apply greedily in (hlc, hash) order only while all applied removes stay effective (a
   self-defeating cutoff remove voids nothing); limits also MAX_PREV 64, 64 devices ever, no self-add.
4. [opus] **`emu-core::pair`.** QR text encode/decode (`emumenu:pair?v=1&g=..&id=..&s=..&n=..&addr=..&exp=..`; reject
   unknown `v`, bad lengths, expired), session state machine for both roles and both modes (pure: inputs = frames and
   user decisions, outputs = frames and PairView), proof check, SAS, label, SPAKE2 wrapper with key confirmation,
   3 attempts per code then new code, 10 failures in 10 min -> 10 min lockout (time injected).
   Tests: expiry (monotonic time injected); wrong proof; second hello while busy -> `refuse busy`; wrong code x3 -> new
   code; lockout; both sides derive the same SAS; a cancel on either side ends both; no secret in `Debug` output of any
   type (custom `Debug` that redacts).
   Verify: `cargo test -p emu-core pair`.
5. [opus] **`emu-netd` skeleton for S5.** tokio main; args `--config-dir <dir>` (required), `--name`, `--platform`,
   `--kind`; stdin handshake; control socket `127.0.0.1:0` with token; ready line on stdout; exit when stdin closes.
   iroh endpoint from the identity seed (device id = endpoint id), ALPN table with `emumenu/pair/1` (others refuse with
   "not yet" until S6); non-members refused on every ALPN except pair, and pair only while a session is open. mDNS
   advert `_emumenu-pair._udp` (crate `mdns-sd`) carrying `{ sessionId, deviceId, name, platform, kind }` only (never the
   code). Test mode (`EMU_NETD_TEST_LAN_DIR`, only with `debug_assertions` or `--features test-lan`): bind 127.0.0.1,
   relays off, mDNS off, write/read `<dir>/<deviceId>.json` `{ addrs, session? }`. Control methods from the table.
   Events as listed. Logs to stderr, redacted.
   Verify: `cargo test -p emu-netd`; `cargo build -p emu-netd`; run it by hand with a temp `--config-dir`, type a
   handshake line, see the ready line; connect with `nc 127.0.0.1 <port>`, wrong token closes; `ss -ltnp | grep emu-netd`
   shows the control port on `127.0.0.1` only (`ss` is not installed in the cloud container: read `/proc/net/tcp`, as
   the e2e test `control_port_is_loopback_only` does). Error codes: see the build notes.
6. [sonnet] **Node side + UI.** `scripts/build-netd.js` + `build:netd` script; `netd/client.js` and `netd/supervisor.js`
   are **[opus]** (sockets, token, key handoff) and come first; then `devices.js`, `devices-routes.js`, server wiring
   (lazy start, `EMU_NO_NETD`, `EMU_NETD_BIN`, pass `EMU_NETD_TEST_LAN_DIR` through to the child), `electron/main.js`
   wrap key **[opus]**, `devicesui.js`, Settings -> Devices tab, setup item, notifications toast.
   UI behaviour (controller only, like `importui.js`):
   - Devices tab: list of members (name, platform, "this device", added by/when), A on a member -> Remove (askChoice
     twice; for "lost or stolen" ask "When did you last have it?" -> preset choices Today / This week / Earlier, which
     pre-tick `addedBy` entries after that time), Leave My devices, Rename this device (askPassword-style entry).
   - Not in a group: "Start My devices" (group name entry, default "My devices") and "Add this device to my devices".
   - Add this device: big QR (`<img>` 360 px, white quiet zone) + label + name; Y switches to "Use a code instead"
     (8 digits, large), shows "Waiting..." / expiry countdown; B cancels.
   - In a group: "Add a device -> Enter a code": list from `/pair/lan` (refresh every 2 s), A picks, numeric entry.
   - SAS step on both sides: askChoice-style dialog with the S5 texts, the 6 digits large; A accept, B cancel.
   - Toast on `group.added` on every member: "<name> was added by <by> at <hh:mm>. Not you? Remove it" (A opens the
     device in the Devices tab).
   Tests: `netd-client`, `netd-supervisor`, `devices-routes`, `build-netd` tests; `test/devices-pair.test.js` [opus]:
   three netd in test mode with temp config dirs and one temp LAN dir; device 1 `group.create`; device 2 `pair.start qr`,
   test reads `qrText` from device 2's `pair.status` (test mode only) and calls `pair.scan` on device 1; both `decide
   accept`; both list 2 members; device 3 `pair.start code`; device 1 `enterCode` wrong x3 -> device 3 shows a new code
   and `attemptsLeft` resets; device 1 removes device 2; device 2's next call to `group.state` from device 1's side shows
   it removed and a connection from 2 to 1 on `emumenu/sync/1` (S6 skeleton) is refused.
   As built: the Node test drives all three through `supervisor.js`/`client.js` and also completes the code pairing
   (3 members) before the removal. The `sync/1` refusal needs an iroh client, which Node does not have: it is covered by
   the Rust e2e test `pairing_qr_and_code_remove_and_gating` (`cargo test -p emu-netd --test netd`), not by the Node test.
   Supervisor API for P1.6b (`ui/lib/netd/supervisor.js`): `createSupervisor({ configDir, name, platform, kind,
   secretWrap, env, resourcesPath, projectRoot })` -> `start()`/`ensure()`, `stop()`, `call(method, params)` (starts
   lazily), `status()` (`state` stopped/starting/running/restarting/unavailable/disabled, `unavailableReason`
   missing/spawn_failed/start_failed/crashed/disabled, `deviceId`, `locked`, `version`, `restarts`, `wrapBackend`,
   `wrapError`), `hasIdentity()`, `on('event', (name, data))`, `on('state')`. `EMU_NETD_TEST_LAN_DIR` is passed only to
   a binary named by `EMU_NETD_BIN` (stripped otherwise). Notes: [P1-6a-notes.md](P1-6a-notes.md).
   Verify: `npm test` green (488 + new); `cargo test --workspace`; manual `npm run server` with `EMU_NETD_BIN` set and a
   temp `XDG_CONFIG_HOME`: Devices tab opens, Start My devices works, QR shows.
7. [opus] **Security review** of S5 as built against the S5 threat table plus: token handling, stdin handshake, logs
   (grep netd stderr and server stdout from the test run for the code, the SAS and any 43+ char base64url), key file
   modes, test-mode guard in release builds, non-member refusal per ALPN. Write "S5 security review (2026-12-..)" into
   `research.md` with findings and fixes. Fix what it finds.
   Done 2026-12-11: `research.md` "S5 security review (2026-12-11)". Fixed L1-L6 (spoofing names, mDNS adverts,
   key file modes on load, Node log guard, code route, added-toast name; new `test/s5-security.test.js` + Rust tests).
   Open for the owner: M1 (loopback API is the only gate, before S7), M2 (`password-store=basic`: keep, see decision),
   L7 (pair/1 per-IP limit, S6), L9 (`wrap.bin` missing -> `error: 'missing'` in main.js).
8. [sonnet] S5 spec "As built" (files, deviations, test counts), tick HANDOFFs, commit
   `S5: device identity, group log, QR and code pairing`.

## Acceptance checks

- `cargo test --workspace` passes, including proptests for convergence, remove-wins and cutoff.
- `node --test test/devices-pair.test.js` passes with the built binary (and prints "skipped: build emu-netd first"
  without failing when it is missing, so `npm test` does not need Rust).
- A non-member connecting on `emumenu/sync/1` is refused and learns no group name or catalog.
- `device.json` is mode 0600 in its 0700 dir on Linux; with a wrap key it is `wrapped: true` and contains no plain secret.
- No new file appears in `git status` outside `Cargo.toml`, `Cargo.lock`, `.gitignore`, `crates/`, `ui/`, `scripts/`,
  `test/`, `electron/main.js`, `package.json`, `plans/`.
- `grep -rn` of the test run's captured output finds no code, SAS, token or key.
- Existing tests unmodified and green; `daemon/` unchanged (`git diff --stat daemon/` empty).

## As built

Built 2026-12-11. Test counts: `npm test` 528 pass (488 before Round 3), `cargo test --workspace` 68 pass, clippy clean.

- **Rust:** `crates/emu-core` (identity, group log, pairing, wire) and `crates/emu-netd` (control socket, iroh `pair/1`, mDNS, test LAN). Notes in [P1-build-notes-steps2-5.md](P1-build-notes-steps2-5.md).
- **Node:** `ui/lib/netd/{client,supervisor}.js`, `ui/lib/devices.js`, `ui/lib/devices-routes.js`, server wiring (lazy start; also at start-up when `identity/device.json` exists), `scripts/build-netd.js` (`npm run build:netd`), `electron/main.js` `secretWrap`. Notes in [P1-6a-notes.md](P1-6a-notes.md).
- **UI deviations:** "My devices" is its own overlay (`ui/assets/devicesui.js`, opened from a card in Settings -> System), not a Settings tab, like `importui.js`. "Lost or stolen" removes the device and, one by one, the devices it added since the chosen time (no `cutoffHlc` from the page). The setup-wizard item (`ui/lib/setup.js`) is not done: moved to P4 with the other setup items. `GET /api/devices/status?peek=1` never starts netd on a device with no identity.
- **Security review:** see research.md "S5 security review (2026-12-11)": no critical/high; M1 (local API is the only gate; add a page secret or button press before S7) and M2 (`password-store=basic` stays, so on Linux the wrap key is unused and `device.json` is a plain 0600 file) are open for the owner; L1-L6 fixed; L7 (per-IP pairing limit) goes to S6; L9 (`wrap.bin` missing -> error) open.
- **Not tested here:** QR scanning by a phone (S9), real mDNS between two machines (done once between two local netds), real keyring.
