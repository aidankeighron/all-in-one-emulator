# Prompt: start Round 3 (S5, S6, S7, S11 slice 3)

Paste everything below the line into a new session.

---

Resume the console-platform plan in /home/user/all-in-one-emulator. Start by reading plans/console-platform/README.md,
DECISIONS.md and HANDOFF.md, then plans/round2/README.md (what Round 2 actually built), then S5-device-identity-pairing.md,
S6-device-network.md, S7-keys-firmware-vault.md and the slice 3 row of S11-install-update-troubleshoot.md. Follow the model
routing in my CLAUDE.md: you do the work, and send [opus] steps to an Opus subagent with a reply of about 12 lines. At most 2
subagents at a time.

Where things stand: Rounds 1, 1b and 2 (S0-S4, S13, S11 slice 2) are built and `npm test` passes (491 tests). Round 2 is on
branch `ccr-fbb1d1f3-dukg0q` and is merged to master only if I said so; check `git log master..` first and tell me. GitHub
Actions only builds and publishes; tests run locally with `npm test`. Owner-only checks from earlier rounds are listed in
plans/round2/HANDOFF.md and do not block this round.

This is a major task, so before writing code have Opus write `plans/round3/` (README.md, one spec per piece marked [sonnet] or
[opus], HANDOFF.md), commit it, and ask me the open questions in ONE message, recommended answer first. Ask README Q3 (relays)
and Q5 (auto-send keys) there if they are still open. The Rust crates and anything touching sockets, crypto, identity or key
material are [opus].

Do these in order:

1. Research in `plans/console-platform/research.md` (Opus, short): R-IROH, R-PAKE, R-QRLIB, R-SAFESTORAGE, R-RYUFW, R-RYULOG.
   Anything that needs the network and fails: say so.
2. S5 identity and pairing, steps 1-8. Commit `S5: ...`.
3. S6 device network, steps 1-8. Commit `S6: ...`.
4. S7 keys and firmware vault, steps 1-5. Commit `S7: ...`.
5. S11 slice 3: package netd, network and keys Fix-it checks, retire the legacy key share only after S6 acceptance passes,
   remove S0's config mirror only with my OK. Commit `S11: ...`.
6. Drive the pairing and device screens once in headless Chromium against two `npm run server` instances (different
   HOME/PORT) with a fake pad, fix what breaks, and record it in the specs' "As built".

Hard rules: never commit key files, firmware, games, movies, device private keys or tokens; the project never ships, hosts or
links content; servers keep the 127.0.0.1-only binding and `allowed(req)`; keys and firmware only move between paired
devices, encrypted. Tick HANDOFF.md as you go, commit per system, verify with `npm test` and `cargo test --workspace` if
Rust is available. Keep everything on the branch and ask me before merging to master or pushing anywhere else.

At the end, list what only I can check by hand (two real devices, real network away from home, real Ryujinx keys, a phone).
