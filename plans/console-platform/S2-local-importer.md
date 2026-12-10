# S2 Local importer (move into the managed library)

Status: not started. Round 1. Builder: [sonnet]; crash-safe move and journal recovery [opus] review.
Depends on: S0 (items, content keys, full hash queue). Needed by: S3 (movies and episodes arrive through it), S10.

## Purpose

The owner keeps watched folders (Downloads, a USB stick, a messy "games" folder). The app scans them, shows what it
found, and after the owner confirms on a review screen it **moves** each file into the app's own folder layout so the
library stays organised. No file is ever lost: moves are journalled, survive a crash or power cut, can be undone, and
duplicates are detected by hash. Everything works with a controller only.

## Current behaviour (verified)

- `ui/lib/roms.js` `processRoms(romsDir, manifest)` runs at server start and on `POST /api/process-roms` (the import
  button, Y / box icon). It only looks **inside the ROMs folder** (3 levels deep) for `.zip/.rar/.7z`, skips archives
  modified in the last 60 s, extracts game files into `<romsDir>/.extract-*`, files them into
  `<romsDir>/<folder>/` with `placeFile()` (`fs.rename`, skips on name clash), and deletes the archive when every
  file was placed (`KEEP_ZIPS=1` keeps it). There is no review screen and no journal.
- Detection: `detectFolder(file, ext, manifest)` reads disc headers (RVZ/WIA type at 0x48, GameCube magic at 0x1c,
  Wii magic at 0x18) and falls back to "the only emulator with this extension". Not exported today (only
  `cleanTitle, scanGames, processRoms, createDefaultFolders, folderMap` are).
- Settings -> Games has a ROMs folder picker using Electron `dialog.showOpenDialog` (`electron/main.js` `pick-folder`,
  mouse/keyboard only). No in-app folder browser exists.
- `scanGames` ignores dot folders, so `<romsDir>/.emumenu/` is invisible to it and to the share server.
- `.gitignore` ignores `/roms` (source checkout default ROMs folder) but has nothing for media.

## Decisions

1. **Games keep today's layout** so nothing else breaks (saves, share server, `isSafeGamePath`, Flatpak access):
   `<romsDir>/<folder>/<original file name>`.
2. **Media gets its own root** `mediaDir` (new setting), so Dolphin/Ryujinx Flatpaks are never granted access to movies:
   - packaged default: `~/Videos/Emulator Menu` (Linux), `%USERPROFILE%\Videos\Emulator Menu` (Windows);
   - source checkout default: `<repo>/media` (add `/media` to `.gitignore` in this system).
3. **File names are never changed**. Folders carry the clean names. (Save slots key games by title from the file name;
   renaming would orphan them.) A clash at the destination gets ` (2)`, ` (3)` before the extension, and the review
   screen shows it.
4. **Always review before moving.** Watched folders are scanned automatically (start-up, every 10 minutes, and on
   demand); new finds wait in a review queue with a badge "5 new files". Nothing moves without the owner pressing
   Move on the review screen. The existing in-ROMs-folder archive import keeps working as today (it is already inside
   the library).
5. **Safe move** (as built: a same-volume move is a plain rename with **no** trash copy; the original path is recorded in
   the journal and Undo renames it back. The trash is used only for items the owner sends there, and for the source after a
   cross-volume copy): try `fs.rename` (same volume, atomic). On `EXDEV` (other volume): copy to a staging file on the
   destination volume, `fsync`, full sha256 of source and copy must match, rename staging into place, then move the
   source to the app trash on the source volume. **Never `unlink` a source** in S2: it goes to trash.
6. **Trash**: `<watched folder root>/.emumenu-trash/<date>/...` (same volume as the source, so the move is a rename).
   Emptied by the owner from the review screen or after 30 days with a confirmation. On Electron, offer "Move to system
   trash" via `shell.trashItem` as an option, not the default.
7. **Undo**: every committed move can be reversed from "Recent imports" for 30 days (same safe-move procedure in reverse).
8. **Dedupe**: a candidate whose full sha256 equals an existing library item is shown as "Already in your library"
   with the default action "Leave it where it is" (other choice: "Move to trash"). Quick content keys only flag
   "maybe duplicate" until the full hash is known.
9. Archives found in watched folders are extracted into staging on the destination volume and their contents reviewed
   like loose files; the archive goes to trash only after all contents are committed.
   **As built (deviation):** archives are one row in the review ("<name> (unpack)"). Their contents are **not** reviewed row
   by row: pressing Start unpacks the archive and moves the game files it holds into the managed layout, then the archive
   goes to trash.

## Managed folder layout

```
<romsDir>/                          (games root, unchanged)
  wii/<file>  gamecube/<file>  switch/<file>
  .emumenu/staging/<jobId>/         partial copies and extractions (ignored by scanGames)
<mediaDir>/
  Movies/<Title> (<Year>)/<file>    + same-basename subtitles (.srt .ass .ssa .vtt .sub/.idx)
  Series/<Show>/Season <NN>/<file>  + subtitles
  Series/<Show>/Specials/<file>
  .emumenu/staging/<jobId>/
<watched folder>/.emumenu-trash/<YYYY-MM-DD>/<original relative path>
<configDir>/import/journal.jsonl    append-only move journal
<configDir>/import/review.json      pending finds and decisions
<configDir>/import/watched.json     watched folders
```

## Data shapes

```ts
type WatchedFile = { schemaVersion: 1; folders: { id: string; path: string; addedAt: number; lastScanAt: number | null }[] };

type ReviewFile = {
  schemaVersion: 1;
  candidates: Candidate[];
};
type Candidate = {
  id: string;                         // random 12 hex
  source: string;                     // absolute path
  watchedId: string;
  size: number; mtimeMs: number;
  contentKey: string | null; sha256: string | null;
  guess: {
    kind: 'game' | 'movie' | 'episode' | 'archive' | 'unknown';
    categoryId?: string;              // 'wii' | 'gamecube' | 'switch' | 'movies' | 'series'
    title?: string; year?: number; show?: string; season?: number; episode?: number;
    confidence: 'sure' | 'guess' | 'none';
    reason: string;                   // plain text shown on the review screen
  };
  duplicateOf: string | null;         // item id when sha256 matches
  decision: 'move' | 'skip' | 'trash' | null;
  dest: { root: 'games' | 'media'; path: string } | null;
};

// one JSON object per line, fsync after each line
type JournalEntry =
  | { t: number; job: string; op: 'plan'; source: string; dest: string; size: number; sha256: string | null; mode: 'rename' | 'copy' }
  | { t: number; job: string; op: 'copied'; staging: string }
  | { t: number; job: string; op: 'verified'; sha256: string }
  | { t: number; job: string; op: 'placed' }                         // dest exists, complete
  | { t: number; job: string; op: 'source-trashed'; trash: string }
  | { t: number; job: string; op: 'done'; itemId: string }
  | { t: number; job: string; op: 'failed'; reason: string }
  | { t: number; job: string; op: 'undone' };
```

Recovery rule at start-up (for each job without `done`, `failed` or `undone`):
- no `placed`: delete the staging file if any; the source is untouched; mark `failed: interrupted` and put the
  candidate back in review.
- `placed` but no `source-trashed`: if mode was `rename`, the source no longer exists: mark done. If mode was `copy`,
  re-hash dest; if it matches the journalled sha256, trash the source and mark done; if not, delete dest, keep source,
  mark failed.
- Never delete anything that is not a staging file or a dest that failed verification while its source still exists.

## Files to touch

| File | Change |
|---|---|
| `ui/lib/roms.js` | export `detectFolder`, `archiveKind`, `describeNonZip`, `extractZip`, `extractRar`, `findRarTool`, `extractWithSevenZip`, `walkFiles`, `findSevenZip`. No behaviour change. |
| `ui/lib/importer/classify.js` | new. Games by extension + `detectFolder`; video by extension; episode patterns `S01E02`, `s1e2`, `1x02`, `S01E01-E02`, `Season 1/Episode 2` folders; movie title + `(Year)` or `.2019.` |
| `ui/lib/importer/safemove.js` | new. Rename / copy-verify-place / trash, journal writes, recovery, undo. [opus] review |
| `ui/lib/importer/journal.js` | new. Append + fsync, replay. |
| `ui/lib/importer/index.js` | new. Watched folders, scanning (depth 4, skip dot folders and `.emumenu-trash`), review queue, job runner (one move at a time; full hashes through the S0 queue; pauses while a game runs). |
| `ui/lib/fsbrowse.js` | new. Lists folders for the controller folder browser: home, Downloads, Videos, removable drives (`/media/$USER`, `/run/media/$USER`, Windows drive letters). Directories only. |
| `ui/lib/config.js` | `getMediaDir()`, `setMediaDir()`, `defaultMediaDir()` (same packaged/checkout rule as `defaultRomsDir`). |
| `ui/server.js` | `/api/import/*` routes: `GET watched`, `POST watched/add|remove`, `POST scan`, `GET review`, `POST review/decide`, `POST review/commit`, `GET recent`, `POST undo`, `GET /api/fs/list?path=`. All behind the existing `allowed(req)` localhost check. |
| `ui/index.html` | review screen overlay, folder browser overlay, "N new files" badge on the import button, Settings -> Games: watched folders and media folder. All controller-operable (same input patterns as the save sheet). |
| `.gitignore` | add `/media`. |
| `test/importer-classify.test.js`, `test/importer-safemove.test.js`, `test/importer-recovery.test.js`, `test/server-import.test.js`, `test/fsbrowse.test.js` | new. |

## Implementation steps

1. [sonnet] Export the `roms.js` helpers; run `test/roms.test.js`.
2. [sonnet] `classify.js` with table-driven tests (at least 40 file names: games of each extension, Wii vs GameCube by
   header using the same 0x18/0x1c/0x48 fixtures `test/roms.test.js` builds, movies with and without year, episodes in
   every pattern, multi-episode files, junk like `sample.mkv` under 100 MB -> `unknown` with reason "looks like a sample").
3. [opus] `journal.js` + `safemove.js`: rename path, cross-volume path, trash, undo, recovery. Cross-volume cannot be
   forced in a unit test on one disk, so inject the `rename` function and make it throw `EXDEV` in tests.
4. [sonnet] `importer/index.js`: scanning, review queue, job runner, dedupe via S0 full hashes.
5. [sonnet] `fsbrowse.js` and the server routes.
6. [sonnet] UI: folder browser (D-pad moves, A enters, B up a level, X "Watch this folder"), review screen (list grouped
   by "Ready", "Needs a decision", "Already in your library"; A toggles a row, Y changes category, X edits title with
   the existing on-screen keyboard, Start = "Move N files"), recent imports with Undo.
7. [sonnet] Settings: media folder picker uses the new folder browser (and the Electron dialog as a mouse fallback).
8. [sonnet] Docs in `README.md`: where files go, that nothing moves without review, trash and undo.
9. [sonnet] Commit `S2: watched folders, review, safe move into managed library`.

## Acceptance checks

- `test/importer-classify.test.js`: every fixture name lands in the expected category with the expected title fields.
- `test/importer-safemove.test.js`: same-volume move is a rename; injected `EXDEV` copies, verifies, places, trashes
  the source; a corrupted copy (flip one byte in staging before verify) fails and leaves the source untouched; a name
  clash gets ` (2)`; undo restores the original path and the S0 item id is unchanged.
- `test/importer-recovery.test.js`: kill points simulated by writing a journal that stops after each op; recovery ends
  with exactly one complete copy of every file, never zero.
- `test/server-import.test.js`: add a watched temp folder with a fake Wii ISO (header bytes), a movie and an episode;
  scan; review lists 3; commit; files are at the documented paths; `/api/games` lists the game with the same item id
  after a second scan; the watched folder has the sources in `.emumenu-trash/`.
- `test/fsbrowse.test.js`: lists directories only; `..` above a root is refused.
- By hand: import from a USB stick (cross-volume) with a 4+ GB game; pull the power (or kill the process) mid-copy;
  restart; the source is intact and the review item is back.
- By hand: the whole flow with only a controller.

## Risks

- Windows: files open in another program cannot be renamed; show "in use, try again" and leave the candidate.
- Network drives (SMB) behave like cross-volume and can be slow; show progress and allow cancel.
- FAT32/exFAT sticks: no 0600 permissions, no hard links; the plan does not rely on either.
- Users who delete the trash folder by hand: fine, it is theirs.

## Not in S2

Movie metadata lookup (S3), playback compatibility (S4), compression or archiving (dropped).

## As built

Built 2026-12-09, finished 2026-12-10.

- Deviations from the spec:
  1. **Archive contents are not reviewed row by row** (decision 9): one row per archive, unpacked when Start is pressed.
  2. **A same-volume move is a rename with no trash copy** (decision 5); only a cross-volume move leaves a copy of the source in trash.
- **Title editing on the review screen (S2.6)**: X still sends a row to trash. **RT** (right trigger) or the **E** key opens a
  small on-screen keyboard (`ui/assets/importui.js`): D-pad moves, A types, X deletes, Y shift, Start saves, B cancels.
  It edits `title` for games and movies and `show` for episodes (archives are not editable) through
  `POST /api/import/review/decide`, so the destination folder is recomputed.
- **Browser drive (2026-12-10)**: headless Chromium (Playwright) against `npm run server` (temp HOME/ROMS_DIR/MEDIA_DIR,
  a fake standard gamepad injected through `navigator.getGamepads`). Fixtures: a fake Wii ISO, a movie, an episode.
  Passed: open by mouse; tabs; watched-folders tab; folder browser opened and left with A/B; scan with Y listed all 3 files;
  RT opened the keyboard, edits showed in the row after Start; X marked trash; Start moved the files (movie into
  `Movies/The Matrix (1999)/`, the others to trash because the script trashed them); no page errors. Nothing broke, so no
  other fixes were needed. Observed: after a row is trashed the list regroups and the cursor index stays put, so it lands on the
  next row (fine, not changed). **Not tested:** a real controller, real USB volumes.
