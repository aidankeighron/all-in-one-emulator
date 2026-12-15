# S-import-simplify: Import is just a list of watched folders

Mockup: Import view in every mockup (`mockups/shared/screens.js` → `Screens.importer`, `Screens.picker`).

## Current state
- `ui/assets/importui.js` (328 lines): three tabs `TABS` (:40) **Review · Watched folders · Recent imports**; opening
  Import lands on Review (:287) and scans. Review rows need A move/skip, X trash, Y cycle category, RT edit title,
  Start commit (:228-243). Recent imports lists jobs with undo (A).
- Server: `ui/lib/importer/index.js` ("Nothing moves without a decision", :1). `scan()` builds candidates; a candidate
  with `guess.confidence === 'sure'` and a destination is pre-set to `decision: 'move'` (:135); duplicates are
  `skip` (:151); everything else waits (`needsDecision`, :164). `commit()` (:270) moves `move`/`trash` decisions via
  `safemove` with a journal (undo). Routes `ui/server.js:2083-2104`: `/api/import/watched{,/add,/remove}`, `scan`,
  `review{,/decide,/commit}`, `cancel`, `recent`, `undo`; folder browsing `GET /api/fs/list`.
- Scanning only happens when Import is opened or "Scan now" is pressed; there is no background watching.
- Owner: Import should be "just the list of watched folders (add/remove)" that auto-sorts; drop recent-imports history.

## Target behaviour
1. Import screen = **one list**: each watched folder (path, "N new files sorted · last checked 2 min ago"), then
   **Add a folder…** (opens the folder picker with a real **Use this folder** button, `S-mouse-parity` #1).
   Row actions: A = open details / scan this folder now, X = stop watching (asks to confirm), Y = scan all now.
2. **Auto-sort**: after every scan, candidates with `confidence === 'sure'` (and not duplicates) are committed
   automatically. Duplicates are skipped silently (counted in the folder's summary line).
3. **Needs you (n)**: only files the classifier can't place (`decision == null && duplicateOf == null`) appear in a
   short section under the folders, each row with the existing A/X/Y actions **as visible buttons**:
   "Games / Movies / TV" choice, "Skip", "Move to trash". No Start-to-commit step: a decision commits that one file.
4. Drop the **Recent imports** tab from the UI. Keep the journal and `POST /api/import/undo` (safety net) and surface
   "Undo last import" as a single row in Settings → Library → Troubleshooting (or the toast after an auto-sort:
   "Sorted 4 files · Undo").
5. Background checks: scan watched folders on app start and every 10 minutes while idle on the home screen
   (`setInterval` in server, skipped while a game or video runs). Toast on home: "3 new games added".

## Data shapes (unchanged files; one new field)
`<dir>/watched.json`: `{ schemaVersion: 1, folders: [{ id, path, addedAt, lastScanAt?, lastSorted? }] }`
- New optional fields per folder: `lastScanAt` (ms), `lastSorted: { count, at }` for the summary line.
`review.json` candidates unchanged.

## Steps
1. [sonnet] Server: `importer.autoCommit()` = `commit()` restricted to candidates whose decision was set by the
   classifier (`sure`) or by the user in the Needs-you list. Call it at the end of `scan()` when the new setting
   `import.autoSort` (default **on**) is on. Add `lastScanAt` / `lastSorted` updates.
2. [sonnet] Server: periodic scan (10 min, idle only) behind the same setting; reuse the idle signal in
   `ui/lib/idle.js`.
3. [sonnet] `importui.js`: replace tabs with the single list + Needs-you section; delete Recent-imports rendering;
   keep `browse` mode (folder picker) and the OSK title editor (now a row button "Edit title").
4. [sonnet] Undo: toast action after auto-sort + Settings row.
5. [opus] Review the safety of auto-commit (trash never automatic; moves are journaled; partial copies across
   devices; files still being written: require file size unchanged across two scans before auto-moving).

## Acceptance checks
- Add a folder with 3 recognisable ROMs + 1 unknown file → after scan, 3 appear in the library without any press;
  the unknown appears under Needs you; choosing "Games" moves it.
- A file still being copied (size growing) is not moved until two scans agree on its size.
- Nothing is ever moved to trash without an explicit press.
- Undo after an auto-sort restores the files (existing `test/importer-safemove.test.js`, `importer-recovery.test.js`
  stay green; add `test/importer-autocommit.test.js`).
- Mouse only: add a folder, stop watching a folder, decide a Needs-you file.
