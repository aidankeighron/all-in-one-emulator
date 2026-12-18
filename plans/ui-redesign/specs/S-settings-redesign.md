# S-settings-redesign: one consistent, controller-first Settings

Mockup: the Settings view of every mockup (shared code `mockups/shared/screens.js`, `Screens.SECTIONS`).
Design system: `design-system/tokens.css`, `design-system/components.css` (`.c-settings`, `.c-rail`, `.c-pane`,
`.c-row`, `.c-toggle`, `.c-slider`, `.c-group-label`, `.c-hintbar`).

## Current state (why)
- Settings overlay: `ui/index.html:1143-1500`. Six tabs (`:1146-1151`: Games, Sound & controls, Mappings, Game library,
  Movies, System) each a two-column grid of `.set-card` boxes (`:566-577`) with free-form content.
- Inconsistent styling across the app: 32 distinct font sizes (10–24 px, incl. 11.5 / 12.5), 39 border-radius values,
  118 padding values, 66 margins, 34 border variants, 65 box-shadows; weights 600–900. Duplicate token
  `--wii-blue-deep` (`index.html:27` #2c9fe0 vs `ui/assets/wii-menu.css:6` #1b87cc). Hex-named tokens (`--tx-4a5258`).
  Inline styles in markup (e.g. eyebrows with `font-size:12px` at `index.html:~1502/1512`, `importui.js:35`).
  Each module ships its own CSS string (`importui.js:5-29`, `downloadsui.js`, `devicesui.js`, `keysui.js`,
  `setupui.js`, `playerui.js:5-30`) with its own sizes. Fonts Nunito/Varela are named but not bundled (`index.html:40`).
- Cards mix headings, notes, buttons and selects; focus moves spatially between cards (`index.html:5401`), so a pad user
  zig-zags between two columns. Text 13–14 px is below 10-foot minimums (research: ≥ 24 px at 1080p for body).

## Target
- **Rail + pane** (left rail of sections, right pane of rows), one row type: label, optional help line, value at the
  right (text + ›, toggle, slider/steps). A opens/toggles, ◀▶ change toggles/sliders/choices in place, LB/RB switch
  section, B goes back to the rail then closes. Mouse: click row = A, click rail item = open section, ◀▶ arrows on
  values are clickable.
- **Sections** (from `Screens.SECTIONS`; map of today's cards):

| New section | Rows (today's source) |
|---|---|
| Library | Games folder (ROMs folder card `:1165`), Movies & TV folder (`:1180`), Watched folders → opens Import (`S-import-simplify`), Refresh library, Tile size (new density setting), Fix movie & show matches |
| Controllers | Players and slots, Connect a controller, Button mappings (today's Mappings tab `:1285`), Set up controllers before a game starts, Pause hold (Controllers & Look `:1243`) |
| Display & sound | Theme, Start in full screen (Look part of `:1243`), Menu sounds, Effects volume, Music volume (Menu audio `:1212`) |
| Movies & TV | Play next episode, **Mark as Done automatically** (`S-auto-done`), TMDB key, Fetch posters, Video checks (Movies tab `:1295`) |
| Emulators | Installed emulators (`:1194`), Switch keys and firmware (`:1156`), Smoother Switch games |
| Network & devices | My devices (`:1324`), Downloads, Wi-Fi (`:1412`), Network checks; Host/Client/Legacy sharing (`:1453-1477`) under a "More" row |
| System | Update / Software & Build (`:1334`), First-run setup, Power (`:1377`), Kiosk mode (`:1397`), Troubleshooting |

- Every row ≥ `--row-h` (4.5rem = 72 px @1080p), label `--fs-label`, help `--fs-caption`, one border width, one radius
  per component, values right-aligned. No free text blocks in panes; long explanations go in the row's help line or a
  sub-page.

## Steps
1. [sonnet] Copy `tokens.css` + `components.css` into `ui/assets/` (as `ui/assets/tokens.css`, `ui/assets/components.css`),
   link them from `index.html` **after** `wii-menu.css`. Map old variables to new tokens in one block
   (`--wii-blue-deep: var(--c-accent-2)` etc.) and delete the duplicate definition. No visual change yet except fonts.
2. [sonnet] Font: if the owner approves (README Q2), add M PLUS 1p (OFL) woff2 to `ui/assets/fonts/` with `OFL.txt`,
   `@font-face` in tokens. Otherwise keep the system stack.
3. [sonnet] Build the new Settings DOM from a data table like `Screens.SECTIONS` (`ui/assets/settingsui.js`): each row
   `{ id, label, help, kind: 'link'|'toggle'|'choice'|'slider'|'action', get(), set(v), open() }`. Wire each row to the
   **existing** handlers in `index.html` (do not rewrite the logic behind them; call the same functions the old cards
   call). Keep element ids that other code reads (grep each id before removing a card).
4. [sonnet] Focus model: rail ↔ pane, linear up/down in the pane (no spatial zig-zag), LB/RB section, hint bar from
   `renderHints` (`S-mouse-parity`).
5. [opus] Mappings section: the mapping editor (`index.html:1285`, padmap code) is the most complex page; fit it into
   the pane without changing its behaviour. Review with the owner.
6. [sonnet] Move module CSS strings (importui, downloadsui, devicesui, keysui, setupui, playerui) to classes from
   `components.css`; delete per-module font sizes. One module per commit, screenshot before/after.
7. [sonnet] Remove inline `style=` font sizes/margins from `index.html` markup.

## Acceptance checks
- `grep -o "font-size: *[0-9.]*px" ui/index.html ui/assets/*.js ui/assets/*.css | sort -u` → only values from the
  type scale (or none: rem tokens).
- Every setting reachable by pad in ≤ 2 presses after opening its section; LB/RB cycles sections; B returns.
- Mouse: every row clickable, toggles flip on click, sliders drag or click ◀▶.
- Screenshots at 1280×720 and 1920×1080 show no clipped text; body text ≥ 22 px at 1080p.
- `npm test` green (settings logic unchanged).
