# P3: Import, simplified (mockup "Import" + "Pick a folder")

Mockup: `mockups/v2/new/app.js` `renderImport` (`:91-100`), `renderBrowse` (`:101-110`), `act` import/browse
branches (`:150-157`); CSS `redesign.css:59-106` (`.screen`, `.scr-head`, `.imp-wrap`, `.imp-panel2`, `.add-folder`,
`.frow`, `.crumb`, `.hintbar`). Background spec: `plans/ui-redesign/specs/S-import-simplify.md` (server parts).
Code: `ui/assets/importui.js` (329 lines), server routes `ui/server.js:2083-2104`, importer `ui/lib/importer/index.js`.

## Target screen
- **Import** (full screen, Wii header "Library / Import"): big blue button **+ Watch another folder…**; heading
  "Watched folders"; one row per folder: folder icon, path, "Scanned <date>" / "Not scanned yet", a button
  **X Stop watching**. Empty: "No watched folders yet". Hint bar: A Choose · X Stop watching · Y Scan now · B Close
  (all buttons).
- **Pick a folder** (same screen style, title "Pick a place", path in a crumb): when inside a folder, a big button
  **X Use this folder** at the top (fixes the owner's bug: today only the X key works, `importui.js:222`, hint `:120`);
  heading "Folders"; rows = sub-folders (click / A opens). Hint bar: A Open · B Up · X Use this folder.
  Also used by Settings › Change folder… with a pad (`opts.pickFolder` = `roms` | `media`, title "Choose the ROMs
  folder" / "Choose the movies and shows folder").
- **Needs you (n)** *(README Q2 = yes)*: under the folder list, only when some files can't be placed. Row: what the
  file looks like (`describe(c)` `:52`), size, source; buttons **Games** / **Movies** / **TV** (category; Games opens
  a small choice Wii / GameCube / Switch when the console is unknown) · **Edit name** (existing title keyboard
  `openKb` `:159`) · **Skip** · **Trash**. Each press commits that one file (decide + commit), no Start step.
  *(Q2 = no)*: instead a link row "Waiting for you (n)" opening today's Review list unchanged.
- Recent imports tab: removed from the UI. After an automatic sort, toast "Sorted 4 files · Undo" with Undo as a
  clickable toast button and the pad's Y within 6 s (calls `POST /api/import/undo` with the job id).

## Steps
1. [sonnet] UI only, no server change: rewrite `importui.js` rendering to the target (keep its module API:
   `show(opts)`, `close()`, `open`, `pad(st)`, `key(e)`, and its title keyboard). Remove the `TABS` bar; LB/RB do
   nothing. `show()` with no options: list + `scanNow()` in the background (today it lands on Review). Every row
   button and hint chip is a `<button>` calling `act()` with the same action name as the pad. Hover row = select.
   Move the module's CSS string (`:5-29`) to `ui/assets/redesign.css` classes from the mockup (+ dark rules).
   Stop watching asks first (Yes/No; reuse `askChoice` from `index.html:2420`, it is global).
2. [sonnet] Server auto-sort *(Q2 = yes)*: per `S-import-simplify.md` step 1: `importer.autoCommit()` after
   `scan()`, only candidates set to `move` by the classifier (`confidence === 'sure'` and `dest`) and not duplicates;
   never `trash`; a file is only auto-moved when its size equals the size seen at the previous scan (store
   `{ path: size }` per watched folder in `review.json` or `watched.json`, additive). New config
   `import.autoSort` (default true) in `ui/lib/config.js` + GET/POST `/api/settings`; `scan()` returns
   `{ added, sorted, job }` so the UI can show the toast. Tests: new `test/importer-autocommit.test.js`
   (sure file moved, unknown file waits, growing file waits one scan, duplicate skipped, trash never automatic,
   undo restores); keep `test/importer-*.test.js` and `test/server-import.test.js` green.
3. [sonnet] "Needs you" section + per-file commit: `decide(id, patch)` then `POST /api/import/review/commit`
   `{ ids: [id], wait: true }` (add an optional `ids` filter to `commit()`; default = all, as today).
4. [opus] Safety review of steps 2-3 (`S-import-simplify.md` step 5): journal on every move, partial copies across
   devices, files still being written, recovery after a crash mid-move (`importer.recover`).
5. [sonnet] Settings row "Sort recognised files automatically" (Games page, see `P2-settings-rows.md`).

## Acceptance checks
- Mouse only: open Import from the dock, click "+ Watch another folder…", click into a folder, click
  **Use this folder**: the folder is listed and scanned. Click **Stop watching**, confirm: it is gone.
- Same with keyboard (Enter/Esc/x) and pad (A/B/X).
- Settings › Games › ROMs folder › Change folder… with a pad: the picker opens titled "Choose the ROMs folder";
  **Use this folder** saves it and returns (`chooseFolder` `:258-268` keeps working, incl. `window.refreshSettings`).
- *(Q2 = yes)* 3 recognisable ROMs + 1 unknown file in a watched folder: after the scan the 3 appear on the home grid
  without a press; the unknown is under "Needs you"; clicking **Games** › **Wii** moves it; toast Undo puts the 3 back.
- `node --test test/importer-*.test.js test/server-import.test.js` green.
