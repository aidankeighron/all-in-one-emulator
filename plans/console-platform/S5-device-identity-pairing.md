# S5 Device identity and pairing

Status: not started. Round 3. Builder: **[opus]** for everything in this file except UI wiring marked [sonnet].
Depends on: S0. Needed by: S6, S7, S8, S9, S12.

## Purpose

The owner's devices (desktop, laptop, phone, other computers, a headless box) trust each other and nobody else, with
no account and no central server. Adding a device should feel like Discord's QR login: on the new device a QR code
appears; the owner scans it with a device that is already trusted (usually the phone app) and approves. A short code
works for devices without a camera. The first device creates the group by itself.

This replaces the access-key scheme of `ui/lib/library.js` (12-character key, plain HTTP, `Bearer` header).

## Current state (verified)

- `ui/lib/library.js`: `newKey()` makes a 12-char key from a 31-letter alphabet (about 59 bits), compared with
  `timingSafeEqual` on sha256; a wrong key waits 400 ms. Transport is plain HTTP on `0.0.0.0:<libPort>`.
- `config.json` holds `libKey` / `libRemoteKey` (file mode 0600 on Linux; on Windows the mode is ignored).
- The menu server listens on `127.0.0.1` only and `allowed(req)` checks `Host` and `Origin`. That stays.
- No device identity, no keypairs, no pairing exist.

## Trust model

**Keys per device** (made on first run, never leave the device):
- `deviceKey`: Ed25519. Its public key is the device id and, if S6 uses iroh as recommended, also the iroh node id,
  so every network connection is authenticated by it.
- `boxKey`: X25519, for sealing vault items to a specific device (S7).

Stored in the Rust core's key file `<configDir>/identity/device.json` (mode 0600; on Windows inside the user profile).
When Electron is running, the file is additionally wrapped with `safeStorage` if `safeStorage.isEncryptionAvailable()`
and the backend is not `basic_text` (Linux without a keyring falls back to the plain 0600 file; say so in the Fix-it
screen). The headless node (S12) uses the 0600 file.

**Device group** ("My devices"): a set of devices, identified by a random 128-bit `groupId`. Membership is a
hash-linked log of signed operations that every member keeps a full copy of and gossips (S6):

- `create` (founder adds itself), `add`, `remove`, `rename`.
- Any current member may add or remove any device, including itself. There is no admin and no master device.
- A device is a member when there is a valid `add` for it (signed by a device that was a member in that op's causal
  past) and no `remove` for it anywhere in the log. Removes always win and are permanent; a removed device must pair
  again as a new device id (new keys).
- A `remove` may carry `cutoffHlc`: `add` ops signed by the removed device at or after that time become invalid (for a
  lost or stolen device: devices it may have approved after it was lost are dropped too). The UI lists the devices the
  removed one approved, with their dates, and pre-ticks those after the owner's "last time I had it" answer.
- Ops carry a hybrid logical clock (HLC) so ordering does not depend on correct wall clocks.
- Group size limit 32 devices; op log size limit 1 MB.

**Connections**: every connection (S6) is authenticated by both device keys. A peer that is not a current member is
refused on every protocol except `emumenu/pair/1`, and that one only while a pairing session is open on this device.
On learning a new `remove`, a device closes open connections to the removed device at once.

**What a member can do**: read catalogs, download library files, sync state, request vault items (S7), stream on the
LAN (S8). There are no per-device permissions in this version (personal project); a `roles` field is reserved.

## Data shapes

Canonical JSON = RFC 8785 (JCS). Signatures are Ed25519 over the canonical bytes of the op without `sig`.
Ids and keys are base32 (RFC 4648, lower case, no padding) unless noted.

```ts
type DeviceRecord = {
  deviceId: string;            // base32 of the 32-byte Ed25519 public key (52 chars)
  boxPub: string;              // base32 X25519 public key
  name: string;                // 1..40 chars, shown everywhere
  platform: 'linux' | 'win32' | 'android' | 'ios' | 'darwin';
  kind: 'desktop' | 'headless' | 'phone' | 'tablet';
  createdAt: number;           // ms, informational only
};
type GroupOp = {
  v: 1;
  groupId: string;             // base32 of 16 random bytes
  op: 'create' | 'add' | 'remove' | 'rename';
  device?: DeviceRecord;       // create, add, rename (name change)
  target?: string;             // remove: deviceId
  cutoffHlc?: string;          // remove only
  groupName?: string;          // create, rename of the group
  by: string;                  // signer deviceId
  hlc: string;                 // "<ms 13 digits>.<counter 4 digits>.<deviceId>"
  prev: string[];              // hashes of the heads this op saw (sha256, base32); [] only for create
  sig: string;                 // base64url Ed25519 signature
};
type GroupState = {            // <configDir>/identity/group.json (derived cache; the log is the truth)
  schemaVersion: 1; groupId: string; groupName: string;
  ops: GroupOp[]; heads: string[];
  members: DeviceRecord[]; removed: string[];
};
type PairQr = string;          // "emumenu:pair?v=1&g=0|1&id=<deviceId>&s=<secret b64url 16B>&n=<name urlenc>&addr=<addr hints b64url>&exp=<unix s>"
```

`g=0` means "this device has no group yet" (normal case for a new device). `addr` holds LAN `ip:port` candidates and,
with iroh, the device's home relay URL, so a phone away from home can still reach it.

## Pairing flows

### A. QR (recommended path; new device shows, trusted device scans)

1. New device N opens "Add this device to my devices". It starts a pairing session: fresh 128-bit secret `s`,
   expiry 5 minutes, at most one session at a time. It shows the QR and, below it, its name and a 2-word session label
   (from a fixed word list, derived from `s`) so the owner can tell two screens apart. The QR refreshes every 5 minutes
   while the screen stays open.
2. Trusted member A scans the QR (the phone app; scanning with a desktop webcam is not planned). The app only
   accepts the QR from the camera, not from a pasted image or link.
3. A connects to N by N's device id over `emumenu/pair/1` (the transport authenticates N's key, which came from the
   QR, so A knows it reached the right device). A sends `PairHello { aDevice, groupId, groupName, memberCount,
   proof = HMAC-SHA256(s, "pair-hello" || aId || nId || nonceA) , nonceA }`. N checks `proof` (proves A saw the QR).
4. Both compute `sas = HKDF-SHA256(s, info = "sas" || aId || nId || nonceA || nonceN)` -> 6 decimal digits, shown as
   `482 913`, plus the other side's name.
   - A shows: "Add **Living room PC** (Linux) to **My devices**? It shows **482 913**."
   - N shows: "**Aidan's phone** wants to add this device to **My devices** (4 devices). It shows **482 913**.
     Only accept if that is your phone and you just scanned this screen."
5. The owner confirms on A (biometric/PIN prompt on the phone if the OS offers one) **and** presses A on N. Either side
   cancelling ends the session for both.
6. A signs an `add` op for N, sends the whole op log. N verifies every op and the chain, stores the group, closes the
   session, and becomes a member. A gossips the new op to the other members (S6). Every member shows a notification:
   "Living room PC was added by Aidan's phone at 21:04. Not you? Remove it."

### B. Short code (no camera on either side; same LAN only)

1. New device N shows an 8-digit code (about 26.6 bits) and its name; advertises a pairing session on the LAN by mDNS
   service `_emumenu-pair._udp` with a random session id (the code is never broadcast).
2. On member A, "Add a device -> Enter a code": A lists sessions it can see by name; the owner picks N and types the
   code (keyboard, on-screen keyboard, or phone keyboard).
3. A and N run a PAKE (CPace or SPAKE2; choice in research R-PAKE) with the code as password and both device ids bound
   into the transcript. A wrong code fails without leaking anything useful offline.
4. Then steps A4 to A6 with the PAKE key in place of `s`.
5. N allows 3 failed attempts per code, then shows a new code; after 10 failures in 10 minutes it stops offering
   sessions for 10 minutes.

### C. First device (bootstrap)

First run shows: "Is this your first device with Emulator Menu?" -> **Yes, start My devices** creates the `groupId`
and a `create` op signed by itself, with a group name the owner can change. **No, add it to my devices** opens flow A
or B. The owner can also skip and use the app alone (no group). No server, no account, nothing to recover: if every
device is lost, the owner starts a new group; files on disk are unaffected.

### Removing and leaving

From any member: Settings -> My devices -> device -> Remove (asks twice; offers the cutoff list for lost devices).
A device can also leave by itself (it signs its own `remove`, wipes its group state and its vault copies).

## Anti-phishing and abuse limits

| Threat | Defence |
|---|---|
| Someone photographs the QR and tries to pair first | Only the first valid `PairHello` per session is shown; the owner's phone then gets "busy" and the owner sees a different name and SAS on N. Session lasts 5 minutes. |
| An attacker's device shows a QR pretending to be "Living room PC" | The owner must physically face the screen; the phone shows the claimed platform and the SAS; every member gets an "added" notification with one-tap remove. Documented plainly: approve only screens you are looking at. |
| Guessing a short code | PAKE (no offline guessing), 3 attempts per code, lockout after 10 failures, LAN only. |
| Stolen member device | Remove from any other member, with cutoff for adds it made. Removed keys are refused everywhere once the op has spread. |
| Replay of an old pairing | Fresh nonces in the HMAC and SAS; sessions expire; ops are hash-linked and deduplicated. |
| Clock tricks | HLC ordering; expiry checks use the local monotonic clock of the device that opened the session. |

Rate limits apply per remote address and per session; logs never contain `s`, codes, or keys.

## Where the code lives

All crypto, the op log and the pairing protocol are in the shared Rust core so the desktop sidecar (S6 `emu-netd`) and
the phone app (S9) run the same code:

| Path | Change |
|---|---|
| `crates/emu-core/` | new crate. `identity` (keygen, sign, verify, key file), `group` (op log, validation, membership, merge), `pair` (QR encode/decode, session state machine, SAS, PAKE wrapper), `hlc`. No networking. |
| `crates/emu-netd/` | new crate (S6). Exposes S5 over its local control socket: `identity.get`, `group.create`, `group.state`, `pair.start`, `pair.scan`, `pair.confirm`, `pair.cancel`, `group.remove`. |
| `Cargo.toml` (new, repo root) | workspace with `crates/*`. `daemon/` stays a separate crate and is not changed. |
| `ui/lib/devices.js` | new. Node client for the netd control socket (spawn, token, requests, events). |
| `ui/server.js` | `/api/devices/*` routes that forward to `devices.js`. |
| `ui/index.html` | first-run screen, My devices settings, QR display (render QR in the page from text; library choice R-QRLIB, vendored under `ui/assets/`), code entry, SAS confirm dialog, "added" notifications. [sonnet] |
| `scripts/build-netd.js` | new, modelled on `scripts/build-daemon.js`; outputs `ui/bin/emu-netd[.exe]` (already packaged via `extraResources` `ui/bin -> bin`). |

## Implementation steps

1. [opus] Research R-PAKE, R-IROH (see S6) and R-QRLIB; write findings into `plans/console-platform/research.md`.
2. [opus] `emu-core::identity` and `hlc`, with tests (sign/verify, key file permissions, corrupt key file refuses to
   start rather than silently making a new identity).
3. [opus] `emu-core::group`: validation and merge, property tests (random op orders converge to the same members; a
   remove beats any concurrent add; cutoff voids later adds).
4. [opus] `emu-core::pair`: QR codec, session state machine, SAS, PAKE; tests for expiry, wrong proof, 3-strike rule.
5. [opus] netd control API for S5 (lives in S6's crate; build the skeleton here if S6 has not started).
6. [sonnet] Node client, server routes, UI screens; end-to-end test with two netd processes on loopback.
7. [opus] Security review of the whole flow against the threat table; record results in `research.md`.
8. Commit `S5: device identity, group log, QR and code pairing`.

## Acceptance checks

- `cargo test -p emu-core` passes, including the property tests for convergence and remove-wins.
- `test/devices-pair.test.js` (Node, spawns two `emu-netd` on loopback with temp config dirs): device 1 creates a
  group; device 2 pairs via the QR flow using the text the test reads from device 2's session; both list 2 members;
  a third device with a wrong code fails 3 times and then gets a new code; device 1 removes device 2; device 2's next
  request is refused.
- A non-member connecting to `emumenu/sync/1` is refused and cannot read the group name or any catalog.
- Key files are 0600 on Linux; `git status` shows no new files outside `plans/`, `crates/`, `ui/`, `scripts/`, `test/`.
- By hand: phone scans the TV's QR and both show the same 6 digits; pressing B on the TV cancels on the phone.

## Risks

- This is the security core. Any shortcut here exposes the owner's library and keys vault to anyone on the network.
- Phone camera QR scanning is the main path; without the phone app (S9 is Round 4) the code path B is the only way in
  Round 3. Desktop-to-desktop pairing in Round 3 uses B.
- Electron `safeStorage` on Linux may silently use `basic_text`; detect and report.

## Round 3 build notes (2026-12-11, P1 steps 2-5)

Details and check results: [`plans/round3/P1-build-notes-steps2-5.md`](../round3/P1-build-notes-steps2-5.md).
- Canonical JSON is emu-core's `canon` (RFC 8785 for objects/arrays/strings/booleans/null/integers within 2^53; floats
  rejected), not a general JCS library.
- Membership rule as built: ops are accepted when the signer has a `create`/`add` in the op's causal past (structural,
  so all devices accept the same ops); a member = effective non-voided add, no effective remove. Cutoff removes apply
  greedily in (hlc, hash) order only while every applied remove stays effective (a remove signed by a device that
  exists only through voided adds voids nothing). Limits: 32 members, 64 devices ever, 1 MB log, 4 KB op, 64 prev.
- Code flow key: `k = HKDF(SPAKE2 key, "emumenu-pake-k" || transcript hash)`; A confirms first; 15 s to get through
  PAKE/hello. QR is rendered by netd as SVG (no vendored JS library).

## Not in S5

Accounts, invites for other people, quotas, admin roles (all dropped). Networking itself (S6).

### P5 browser drive (2026-12-14)

Headless Chromium (Playwright) against two `npm run server` instances (own HOME/XDG_CONFIG_HOME/PORT 3101 and 3102, `EMU_NETD_BIN` debug
build with `test-lan`, shared fake LAN dir). Script, temp dirs and screenshots stayed in the scratchpad; nothing committed. Driven through
the page's own `fetch` (so Origin/Host pass `allowed(req)`) plus the real Settings, My devices and keys overlays; no real keys, firmware,
games or movies, no relays.
- Passed: status before setup is "not set up" and starts nothing; create group; B's code session appears on A; right code reaches the
  6-digit SAS on both with the same digits; both accept -> 2 members each; A's fake game appears on B as a remote tile, downloads and
  has the identical sha256; peer online/direct; Network checks render; keys screen opens; My devices overlay lists the other device;
  remove works on A; no page errors; no 8-digit code or token in either log; no emu-netd left after the servers stopped.
- Found and fixed: `clockCheck` said "ok" when no clock data existed (`Number(null)` is 0); now `unknown` (S11 test added).
- Not a defect: a wrong code returns `phase: "busy"` and the failure arrives later through the pair status, not in the POST reply.
- Differed from the spec, now fixed: after A removes B, B did **not** learn it was removed, because netd closes connections from
  removed devices with 403 (`net.rs`), so the removal op never reached B. Fix: when a device the group removed dials a member on
  sync/1 (B keeps redialling, as it still thinks it is a member), the member reads its hello for this group, sends only `ops` frames
  with `Group::removal_proof` (the signed removes that target B and their causal past; nothing created later, no hello, catalog,
  state, blobs, vault or addresses), then closes with 403 (`mesh::serve_removed`). B merges them and emits `group.removed` with
  `me: true`; its group.state lists it as removed. blob/1, vault/1, junk on sync/1 and strangers are refused as before; B still
  cannot rejoin or sign ops. Tests: `removal_proof_is_the_remove_and_its_past_only` (emu-core) and
  `removed_device_learns_it_was_removed_and_gets_nothing_else` (netd e2e).
- Not tested: QR scan by a phone, real LAN mDNS between two machines, relays or Tailscale, pad-only navigation, the keyboard pass,
  wrong-code x3 re-roll in the UI, the SAS cancel path in the UI.
