# P1 steps 2-5 build notes (Opus, 2026-12-11)

Scope: root Cargo workspace, `crates/emu-core` (b32, canon, error, hlc, identity, group, pair, wire, wordlist) and
`crates/emu-netd` (handshake, control socket + token, iroh endpoint, `emumenu/pair/1`, mDNS advert, test LAN mode).
Nothing committed; Node side (P1.6) not started.

## Check results

| Check | Result |
|---|---|
| `cargo test --workspace` | emu-core 55 unit tests (incl. 2 proptests x128 cases), emu-netd 4 unit + 6 end-to-end tests (real binary x3 in test LAN mode). All pass; netd e2e repeated 5x, no flakes (~2.2 s). |
| `cargo clippy --workspace --all-targets` | clean |
| `cd daemon && cargo metadata --no-deps --format-version 1` | works (`exclude = ["daemon"]`); `git diff --stat daemon/` empty |
| `git status` | only `.gitignore`, `Cargo.toml`, `Cargo.lock`, `crates/**`, `plans/**`; `target/` ignored (`/target` in `.gitignore`) |
| Control socket bind | `ss` is **not installed** in the container (no apt). Checked `/proc/net/tcp` instead: one LISTEN on `0100007F:<port>` (127.0.0.1); no tcp6 listener. Same check is the e2e test `control_port_is_loopback_only`. |
| Wrong token | `nc` with a random token: connection closed, no output, stderr "control connection with a wrong or missing token was closed". Right token: `{"event":"authed",...}` then responses. 3 wrong in 10 s blocks even the right token (test `wrong_token_closed_and_repeated_failures_block`). |
| stdin EOF | netd exits in < 2 s (asserted in tests). |
| Release build | `cargo build -p emu-netd --release` 2m37s, 7.6 MB stripped. `EMU_NETD_TEST_LAN_DIR` set -> "not allowed in this build", exit 2. |
| Real mode smoke (release, no test LAN) | two netd on this host: mDNS `_emumenu-pair._udp` advert seen by the other, code pairing completed end to end, same SAS, 2 members. `qrText` absent outside test mode. |
| Secrets in logs | e2e test greps each netd's stderr for tokens, the QR secret, both codes and both SASes: none. `log::redact` also drops any 40+ char base64url/hex run that is not a device id. |

## API re-check (R0 items 3 and 4, plus iroh basics for P2.1)

- **iroh 1.7.0** (crates.io 2026-12-11): `Endpoint::builder(presets::Minimal)` (Minimal = crypto provider only; no
  n0 DNS/pkarr; `presets::N0` is the one that adds pkarr), `.secret_key(SecretKey::from_bytes(&seed))`, `.alpns(..)`,
  `.relay_mode(RelayMode::Disabled)`, `.clear_ip_transports().bind_addr("127.0.0.1:0")?`, `.bind().await`.
  `ep.accept()` -> `Incoming` (`.await` -> `Connection`), `conn.alpn()`, `conn.remote_id()` (= Ed25519 public key, so
  device id = endpoint id by bytes; we print it as our base32), `EndpointAddr::new(pk).with_ip_addr(sa)`,
  `ep.connect(addr, alpn)`, `conn.close(VarInt, reason)`, `ConnectionError::ApplicationClosed(c)` (`c.error_code`,
  `c.reason`), streams `iroh::endpoint::{SendStream, RecvStream}` (noq 1.7: `write_all`, `finish`, `stopped`,
  `read_exact`). Feature set used: `default-features = false, features = ["tls-ring"]` (no `metrics`, no
  `portmapper`; P2 decides portmapper). A crypto provider is mandatory (`BindError::InvalidCryptoProvider` otherwise).
- **spake2 0.4.0** (0.5.0-pre.0 exists, not used): `Spake2::<Ed25519Group>::start_a/start_b(&Password, &Identity,
  &Identity) -> (state, msg)` (default feature `getrandom`), `finish(msg) -> Result<Vec<u8>>`. Pulls
  curve25519-dalek 4 / rand_core 0.6 / sha2 0.10 next to iroh's curve25519-dalek 5 (two copies, accepted). The crate
  does not zeroize its stored password (note for the P1.7 review).
- **mdns-sd 0.22.1**: `ServiceDaemon::new()`, `ServiceInfo::new(ty, instance, host, "", port, &[(k, v)])?
  .enable_addr_auto()`, `register`, `unregister(fullname)`, `browse(ty) -> flume Receiver<ServiceEvent>`,
  `ServiceEvent::ServiceResolved(Box<ResolvedService>)` (`get_property_val_str`, `get_addresses`, `get_port`).
- Other versions: ed25519-dalek 3.0.0, x25519-dalek 3.0.0, chacha20poly1305 0.11, sha2 0.11, hmac 0.13, hkdf 0.13,
  qrcode 0.15 (`std`, `svg`), getrandom 0.4, data-encoding 2, subtle 2.6, zeroize 1.8, proptest 1 (dev).

## Deviations from the spec (all written back into P1 / S5 specs)

1. **Workspace extras**: `[workspace.package]` (version, edition, license, rust-version 1.91) and
   `[profile.dev.package.{curve25519-dalek,ed25519-dalek,sha2}] opt-level = 3` (unoptimised crypto made the proptests
   take ~60 s; now ~1 s). `[profile.release]` as `daemon/`.
2. **Group rules made precise**:
   - Insert-time check is *structural* (signer has a `create`/`add` in the op's causal past), not "member in causal
     past": a check that depends on local voids/removes would make devices accept different op sets and diverge.
     Effectiveness (remove-wins, voids) is computed on the whole log afterwards.
   - **Cutoff semantics**: cutoff removes are applied greedily in (hlc, hash) order and only if every applied remove
     stays effective under all applied voids. A naive fixpoint cycles when two cutoff removes void each other's
     ancestry (test `voided_remover_cannot_void_others`: a device added by the thief after the cutoff removes the
     founder with a cutoff; it is self-defeating and voids nothing). Deterministic for a set of ops.
   - Extra limits: `MAX_PREV = 64`, at most 64 distinct devices ever added to one log, a device cannot `add` itself,
     `rename` carries exactly one of `device` (name change) or `groupName`.
   - HLC: received ops > 24 h ahead are refused with `clock_skew`; local load skips the skew check.
3. **Pairing details**:
   - Code mode `k` = `HKDF-SHA256(SPAKE2 key, "emumenu-pake-k" || th)` with
     `th = sha256(len-prefixed msgA, msgB, aId, nId, sessionId)`; `pake-confirm` MACs and the SAS use this `k`.
     A sends `confirm-A` first, N answers `confirm-B` only after checking it.
   - Pre-binding stages (PAKE / hello) must finish within 15 s (`HANDSHAKE_MS`), so an idle connection cannot hold the
     session. Malformed frames before binding drop the attempt without counting; only a wrong `confirm-A` counts as a
     wrong code (3 per code, 10 in 10 min -> 10 min lockout).
   - Refusal at connect time (no session / busy / expired / locked-out) is a QUIC close with code 1 and the reason as
     close text, not a `refuse` frame; refusals inside a session are `refuse` frames. Member maps both to `failed` +
     message.
   - Cancel before the SAS step sends `{ t:'done', ok:false, reason:'cancelled' }`; at/after it, `decision false`.
   - QR: `addr` = base64url of a JSON array of strings; max QR text 1200 chars; strict field order
     `v,g,id,s,n,addr,exp`. `exp` uses wall time; N enforces its own expiry with the monotonic clock.
   - Unanswered QR/code screens renew themselves every 5 min, at most 6 times (30 min), then show `expired`.
4. **Control protocol additions**: after a good auth line netd sends `{"event":"authed","data":{"version":".."}}`
   (clients wait for it; a closed socket = wrong token). `identity.get` adds `lockReason` (`wrapped` | `corrupt` |
   `unreadable`). A corrupt/unreadable `device.json` does **not** stop netd: it starts `locked` (file untouched) so the
   UI can explain it. `PairView` adds `sessionId`; N's `peer` adds `groupName`, `memberCount`. `pair.lanSessions`
   entries add `deviceId`. `group.remove` of this device = `group.leave`. `pair.start` refuses with
   `already_in_group` when in a group and `locked_out` during a lockout. Error codes: `locked`, `bad_request`,
   `already_in_group`, `not_in_group`, `no_session`, `not_found`, `bad_qr`, `locked_out`, `network_unavailable`,
   `unknown_method`, plus emu-core codes (`invalid`, `group`, `pair`, `limit`, `clock_skew`, `bad_signature`, `io`).
5. **ALPN close codes**: 403 "not a member" (sync/blob/vault from a non-member, and unknown ALPNs), 501 "not yet"
   (member on an S6/S7 ALPN), 1 + reason (pair refused), 0 "done".
6. **Files**: `profile.json` is written 0600 too (atomic). A `group.json` that fails validation is moved to
   `group.json.bad-<ms>` and netd starts without a group (never silently overwritten).
7. **Relays off** for now (owner answer Q1; P2 adds the setting). Real mode binds iroh on all interfaces (UDP) as
   decided; test mode binds 127.0.0.1 only.

## What P1.6 (Node, [opus] client/supervisor) needs to know

- Spawn `emu-netd --config-dir <abs configDir> --name <deviceName> --platform <process.platform> --kind desktop`,
  write one handshake line, keep stdin open, read the ready line. Pass `EMU_NETD_TEST_LAN_DIR` through for tests
  (needs a debug build or `--features test-lan`; `npm run build:netd` must therefore build with
  `--features test-lan` only for test builds, never for packaging).
- Client: connect to `127.0.0.1:<port>`, send `{"auth":"<token hex>"}`, wait for `authed`, then NDJSON requests.
  Events and responses share the socket and may interleave in any order.
- Dev build for tests: `cargo build -p emu-netd` -> `target/debug/emu-netd` (test LAN allowed).
