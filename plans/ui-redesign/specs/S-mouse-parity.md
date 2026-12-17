# S-mouse-parity: everything a controller can do, a mouse can do  [sonnet]

Goal: every action reachable by a pad button or keyboard key is also reachable by a mouse click, **with no visual
change**. Hint text such as "A: Select · Y: Star" becomes clickable and runs the action it names. Physical keyboard
input must never be lost (permanent requirement, see the last section).

Can be done before, and independently of, the visual redesign. Do this first.

## 1. Approach

### 1a. One shared hint helper
Add `ui/assets/hints.js` (loaded by `ui/index.html` before the modules):

```js
// renderHints(el, [{ btn: 'x', label: 'Stop watching', act: () => act('x') }, { text: 'D-pad: move' }])
// Renders each entry as <button type="button" class="hint" data-btn="x">X: Stop watching</button>
// (entries with only text render a plain <span>). Keeps the CURRENT text format, e.g. "X: stop watching",
// so nothing looks different. Clicking calls act(). Separators " · " stay as text between items.
window.renderHints = function (el, items) { ... };
```

CSS (in `ui/index.html` once, used by all modules): `button.hint { all: unset; cursor: pointer; }
button.hint:hover { text-decoration: underline; }` and `button.hint:focus-visible { outline: 2px solid currentColor; }`.
`all: unset` keeps today's look: the text inherits the font, colour and size of the hint line it sits in.
Hover underline is the only visible change, and only on mouse hover.

Each module already routes pad and keyboard input through one dispatcher (`act(btn)`, `kbAct(btn)`, `padAction(act)`),
so each hint calls the **same function the pad uses**. No new code paths for the actions themselves.

Directional-only entries ("D-pad: move", "LB/RB: tabs" when tabs are already clickable) stay plain text.
Hints whose action is "B: close / back" get a button too (calls the module's `act('b')` / close).

### 1b. Clickable rows: click = focus + A (already true almost everywhere); per-row secondary actions
Where X/Y act on **the selected row**, clicking the hint acts on the selected row. Hovering a row selects it
(add `mouseenter → select` where missing), so "hover the row, click the hint" works. Where it is cheap, also add a
small inline action on the row (the existing `tag` text such as "X: stop watching" becomes a `button.hint`).

## 2. Audit (file:line, controller-only actions today, and the fix)

| # | Where | Today (pad/kb only) | Fix |
|---|---|---|---|
| 1 | `ui/assets/importui.js:222` browse mode, `X: use this folder` (hint text at :120) | **The owner's bug.** Settings → Change folder opens this browser (`ui/index.html:5511-5526`, `browseRomsDir`/`browseMediaDir` when there is no native dialog or the pad was used) and from "+ Watch another folder" (:250). A mouse user can open folders but has no way to choose one. | Add a real button **"Use this folder"** at the top of the browse list (row with `S.rows` entry `{use:true}`; A or click → `chooseFolder(S.browse.path)`), disabled when `!S.browse.path`. Plus hint buttons. This is the one place a visible element is added; it matches the existing row style. |
| 2 | `importui.js:106` row tag "X: stop watching", act :249 | Mouse can't stop watching | Tag becomes `button.hint` → `act('x')` for that row (select row first). |
| 3 | `importui.js:248` Y scan now | — | Hint button. |
| 4 | `importui.js:228-243` Review tab: X trash, Y category, Start move | — | Hint buttons (`act('x'/'y'/'start')`). |
| 5 | `importui.js:300-302, 316` RT / E: edit title | — | Hint button "Edit title" → same function as the RT edge. |
| 6 | `importui.js:183` on-screen keyboard hint (X delete, Y shift, Start save, B cancel) | keys clickable already; X/Y/Start not | `renderHints` → `kbAct('x'/'y'/'start'/'b')`. |
| 7 | `ui/index.html:3015` save-states sheet hints: X rename, Y delete, Start history (`sheetInput` :3469-3485; keys r/Delete/h in `sheetKey`) | mouse can only load | Hint buttons → `sheetInput('x'/'y'/'start')`. |
| 8 | `index.html:3027` sheet keyboard hints; :3039 conflict hints; :3048 history hints | same | same helper. |
| 9 | `index.html:1529` password overlay hint (X delete, Y shift) | same | Hint buttons → existing pw handlers. |
| 10 | `index.html:1492` Settings footer "LB / RB: switch sections" | sections are clickable tabs already | leave as text (no action missing). |
| 11 | `index.html:1516` pad-map hint | check each listed key; make any non-clickable action a hint button | |
| 12 | `index.html:1546` pause menu `.wp-hints` (A choose, B close) | B close not clickable | Hint button B → close pause menu. |
| 13 | `index.html:1072` `#category-hint` "LT / RT" | category select is clickable already | leave. |
| 14 | `index.html:5997` show tile, Y = episodes (key E, :6102) | mouse: no way to open episodes list without starting | Add hint button in the home hint bar ("Y: Episodes") when a show is selected; click → same as Y. |
| 15 | `ui/assets/playerui.js:43` player hints: Y subtitles, X audio, Start start over | — | `renderHints` → player's button handler. ◀▶/LT RT seek stay text (the seek bar is clickable). |
| 16 | `playerui.js:49, 327, 466` episode sheet foot: X mark season watched, LB/RB season | — | Hint buttons; LB/RB as two buttons "◀ Season" "Season ▶". |
| 17 | `playerui.js:201` up-next countdown (B cancel, A play now) | verify both clickable | buttons if not. |
| 18 | `playerui.js:404` start sheet hints | choices clickable; B close not | hint button. |
| 19 | `playerui.js:431/441` match sheet: Y search other words | — | hint button. |
| 20 | `ui/assets/downloadsui.js:59` X cancel, Y clear finished; row click (:56) only selects | — | Hint buttons; clicking an already-selected row = A (same as home grid). |
| 21 | `ui/assets/devicesui.js:206` Y QR/code toggle; :264 keyboard hint | — | Hint buttons. |
| 22 | `ui/assets/keysui.js:112` X look here (:189); :133 keyboard hint | — | Hint buttons. |
| 23 | `ui/assets/setupui.js:20` Start: finish (:89) | — | Hint button. |
| 24 | `index.html:2190-2223` Controllers page `padHints()` | **already clickable** (`.chip[data-act]` → `padAction`) | reference pattern; no change. |

Search all of `ui/` once more for `hint`, `foot`, `: ` + button letters before closing the task; anything that names
a button and has an action must be a button. Home grid click and hover-star already work: do not touch.

## 3. Keyboard and mouse are never lost (requirements, permanent)

These hold for every screen, now and after the redesign. Add them to the top of `HANDOFF.md`'s "do not break" list.

1. **Physical typing always reaches any on-screen keyboard.** When an OSK is open (password overlay `index.html:6029-6033`,
   save-sheet keyboard `sheetKey`, ImportUI `key()` :309-314, DevicesUI / KeysUI `key()`), printable keys type, Backspace
   deletes, Enter confirms, Esc cancels. Paste (Ctrl/Cmd+V) inserts text. The OSK is a convenience, never a gate.
2. Enter = A, Esc = B, arrows = D-pad on every screen; Tab/Shift+Tab never traps focus outside the open overlay.
3. Hover = select (focus follows the mouse) and click on a selected item = A; click on an unselected item selects it
   **and** activates it when it is a primary tile/row (current home grid behaviour).
4. Every hint that names an action is a button that does exactly that action (section 1).
5. `mouseAside` / `mouseLive` (`index.html:~6007-6025`): moving the mouse must never steal focus from a pad user who
   is not touching the mouse; pad input hides the mouse highlight again. Keep the current behaviour.
6. Right-click / middle-click: no new behaviour. Scroll wheel scrolls lists and pages.
7. Overlays close on backdrop click (as ImportUI does today, `importui.js:36`).

## 4. Steps
1. Add `ui/assets/hints.js` + the two CSS rules; load it in `index.html`.
2. Fix #1 (Use this folder) first and test it by hand with the mouse only (no native dialog: run in a browser at
   `http://localhost:<port>` or set the "pickedWithPad" path).
3. Convert modules one by one (importui, downloadsui, devicesui, keysui, setupui, playerui), then `index.html` sheets.
4. Add mouseenter-select where missing (downloads rows, import rows, episode rows).
5. Grep pass (section 2 end).

## 5. Acceptance checks
- Mouse only, no keyboard: change the Games folder from Settings in a plain browser window (no Electron dialog):
  open folders, click **Use this folder**, the setting changes.
- Mouse only: stop watching a folder, scan now, cancel a download, clear finished downloads, rename/delete a save
  state, toggle subtitles/audio in the player, mark a season watched, switch season, open a show's episodes.
- Every hint line looks pixel-identical to before when the mouse is not over it (compare screenshots).
- Keyboard: type a password, a save name and a title with the physical keyboard while the OSK is open.
- Controller: every action still works with the pad (`npm test` stays green; run `test/playerlogic.test.js`,
  `test/server-media.test.js` if player code changed).
