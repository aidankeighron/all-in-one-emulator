# Prompt: start Round 2 (S4, S3, S11 slice 2)

Paste everything below the line into a new session.

---

Resume the console-platform plan in /home/user/all-in-one-emulator (branch master). Start by reading
plans/console-platform/README.md, DECISIONS.md and HANDOFF.md, then S4-video-compat-pipeline.md, S3-movie-player-series.md
and the slice 2 part of S11-install-update-troubleshoot.md. Follow the model routing in my CLAUDE.md: you do the work, and
send [opus] steps to an Opus subagent with a reply of about 12 lines. Run at most 2 subagents at a time.

Where things stand: Round 1 (S0, S1, S2) and Round 1b (S13 release, install, update) are built and merged to master, and
`npm test` passes (395 tests). Still owner-only checks, not blocking: S1.8 checks 9 and 10, S2.8 (USB cross-volume move,
kill mid-copy, controller-only import) and the first real tag and update test for S13. The content guard is cancelled.
GitHub Actions only builds and publishes; tests are written as normal but run only by agents locally (`npm test`), never in
a workflow.

This is a major task, so before writing code have Opus write `plans/round2/` (README.md, one spec per piece marked
[sonnet] or [opus], HANDOFF.md), commit it, and ask me any open questions in ONE message, recommended answer first.

Do these in order:

1. Research, written to `plans/console-platform/research.md` (Opus, short): R-FFMPEG (which ffmpeg build on Windows,
   licence LGPL/GPL, detection on Linux), R-HDR (HDR and Dolby Vision tone-mapping in the transcode path), R-TMDB (current
   terms, attribution text and logo, rate limits, v3 key vs v4 token). Anything that needs the network and fails: say so.
2. S4 video compatibility pipeline, steps 1-5 (step 3 stream.js is [opus]). Remember: 1080p conversion is paused, movies
   keep original quality; background jobs pause while an emulator runs. Commit `S4: ...`.
3. S3 movie player and series, steps 1-7. TMDB uses MY key entered in Settings; no key in the repo; never ship, host or
   link content. Resume keyed by content hash, Start over, series, controller-only. Commit `S3: ...`.
4. S11 slice 2: ffmpeg detection and download, Fix-it video checks. Commit `S11: ...`.
5. Drive the new player and series screens once in headless Chromium (npx playwright) against `npm run server` with a fake
   pad and a tiny generated test video, fix what breaks, and record it in the spec "As built".

Tick HANDOFF.md as you go, commit per system, and when finished merge to master and push (default branch is master).
Verify with `npm test`. Be explicit about what cannot be tested in the cloud container (real TMDB key, real 4K or HDR
files, real controller, Windows ffmpeg download) and leave those as owner checks.

At the end, list what only I can check by hand.
