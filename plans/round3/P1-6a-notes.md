# P1.6a notes (Opus, 2026-12-11): netd client, supervisor, Electron wrap key, Node tests

Nothing committed. Files: `ui/lib/netd/client.js`, `ui/lib/netd/supervisor.js`, `electron/main.js` (only
`createSecretWrap()` + `secretWrap` in the `server.start` call), `test/netd-client.test.js` (12),
`test/netd-supervisor.test.js` (15), `test/devices-pair.test.js` (1), `test/netd-bin.js` (helper, not a test file).

## Check results

| Check | Result |
|---|---|
| `npm test` | 516 pass, 0 fail (488 baseline + 28 new); existing tests unmodified |
| New tests x3 in a row (client + supervisor + devices-pair together) | 28/28 each time |
| `EMU_NETD_BIN=/nonexistent node --test test/devices-pair.test.js` | skipped with "skipped: build emu-netd first (...)" |
| `pgrep -fa emu-netd` after the runs | empty (the orphan test waits for PID 1 to reap the exited netd) |
| Secrets in logs | devices-pair collects the 3 handshake tokens, the QR secret, both codes and both SASes and asserts none is in the captured supervisor log (netd stderr included); supervisor tests check token + wrap key are absent from args, env, status and logs |

## How it works (for P1.6b)

- **Client** (`createClient({ port, token })`): `connect()` -> `{ version }` after netd's `authed`; `call(method,
  params, { timeoutMs })` rejects with `NetdError.code` = netd's code or `timeout` / `disconnected` / `closed` /
  `too_large` / `auth_failed`; `on(name | '*' | 'connected' | 'disconnected' | 'closed', fn)` returns an unsubscribe.
  Reconnect: first connect never retried on failure (a wrong token would keep netd's 3-in-10 s block going); after one
  good auth, drops reconnect with 250 ms..5 s backoff, and a pre-auth close is then treated as netd's temporary block.
  In-flight calls on a drop fail with `disconnected` and are not resent. 1 MiB line cap both ways. Token only in the
  closure (custom inspect).
- **Supervisor**: see the API summary in P1 step 6 "As built". Binary: `EMU_NETD_BIN` (only source when set), else
  `<resourcesPath>/bin/emu-netd[.exe]`, else `<repo>/ui/bin/emu-netd[.exe]`. Args `--config-dir <abs> --platform
  <process.platform> --kind desktop [--name <name>]`. New 32-byte token per spawn. Restart backoff 1/2/5/10/30 s (reset
  after 60 s up); 8 failed starts in a row -> `unavailable`/`crashed` until the next `start()`; exit code 2 before ready
  -> `unavailable`/`start_failed`, not retried. `stop()` = stdin EOF, SIGKILL after 2.5 s. A `process.on('exit')` hook
  SIGKILLs live children; a hard-killed Node closes the pipe and netd exits on stdin EOF (tested).
  Restart and ready timers are referenced on purpose (a wanted netd keeps the process alive, like its pipes do).
- The server must merge `status().wrapBackend` / `wrapError` into `/api/devices/status` for Fix-it (P4), and map
  `netd_unavailable` -> 503, netd `locked` -> 423.

## Spec inaccuracies / decisions (written back into P1 spec and HANDOFF)

1. **Wrap key never used on Linux today**: `electron/main.js` sets `password-store=basic` (to avoid the keyring unlock
   prompt in kiosk mode). Electron then selects `basic_text`, so `secretWrap` returns `{ key: null, backend:
   'basic_text' }` and `device.json` stays plain 0600. Owner check 4 ("GNOME Keyring/KWallet -> keys protected") cannot
   pass until that switch is reconsidered (e.g. only in kiosk mode). Not changed here (main.js is "do not touch" apart
   from the hook). Decide in P1.7 / ask the owner.
2. **devices-pair `sync/1` refusal** is not testable from Node (needs an iroh QUIC client); it stays covered by the Rust
   e2e test. The Node test also finishes the code pairing (3 members) before the removal.
3. **Test LAN pass-through rule** made concrete: Node passes `EMU_NETD_TEST_LAN_DIR` only to a binary named by
   `EMU_NETD_BIN` and strips it otherwise (logs a warning); netd itself still refuses it in release builds.
4. `test/netd-client.test.js` / `test/netd-supervisor.test.js` were listed [sonnet] in the Files table; built by Opus
   with the modules (table updated). Tests build the dev binary via `cargo build -q -p emu-netd --features test-lan`
   (seconds when up to date; a first build from scratch takes minutes) or skip when cargo and the binary are missing.

## For P1.7 (security review)

- `wrap.bin` missing while `device.json` is wrapped: a new wrap key is made (netd then reports `locked`/`wrapped`; no
  new identity). Consider not creating a key when `device.json` already exists wrapped.
- JS strings holding the token / wrap key cannot be zeroed; they live in closures until GC.
- netd stderr is forwarded to the menu log after a second redaction pass (40+ hex runs masked).
