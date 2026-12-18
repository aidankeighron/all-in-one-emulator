# Wii Menu and Wii System Settings: reference data

Collected 2026-12-15 for the UI redesign. Measurements and behaviour only. **No Nintendo asset (font, image,
sound, layout file) is copied into this repo.** Every number says where it came from and how sure it is.

Confidence marks: **[src]** read from a source that derives it from the original System Menu files;
**[doc]** official Nintendo text; **[obs]** observed from screenshots / common knowledge, not measured;
**[est]** our estimate, derived from the numbers above.

## Sources

| # | Source | What it is | Licence | Used for |
|---|---|---|---|---|
| S1 | github.com/Tomoeko/Wii_Menu_HTML (commit at clone 2026-12-15) | Browser reconstruction that renders the real System Menu layout files from a WAD the user supplies; its docs cite addresses in the 4.3U executable | **CC0-1.0** for its own code and docs (Nintendo material excluded) | Geometry, timing, fonts, settings rendering, sound IDs |
| S2 | wiibrew.org/wiki/System_Menu/HTML | Community wiki | CC BY-SA (text) | Settings pages are HTML; sound effect IDs |
| S3 | en.wikipedia.org/wiki/Wii_Menu | Encyclopedia | CC BY-SA | 4 pages × 4×3 grid = 48 slots, Disc Channel fixed |
| S4 | Nintendo Wii Operations Manual (manualsdir / nintendo.co.uk support) | Official manual | © Nintendo (facts only) | Settings items and page model |
| S5 | github.com/danintosh/Wii-Menu-HTML | Small HTML recreation | MIT | Cross-check only (no code copied) |
| S6 | Current app `ui/assets/wii-menu.css`, `ui/index.html` | Our own code | repo | What we already do |

Repos with GPL licences (M4rc3lv/WiiMenu GPL-3.0, aica7/Liink GPL-2.0) were looked at for ideas only; nothing from
them is copied or paraphrased into the design system.

## 1. Screen and grid geometry

The System Menu draws into a 640×456 framebuffer and projects a logical screen of **608×456 (4:3) or 832×456 (16:9)**
units. [src S1 `web/src/display.js`, citing USA 4.3 mode records at 0x81634FA8]

| Item | 16:9 value (logical units of 832×456) | As % of screen | Confidence |
|---|---|---|---|
| Channels per page | 12 (4 columns × 3 rows) | | [src S1, doc S3] |
| Pages | 4 (48 slots); Disc Channel always slot 1 | | [doc S3] |
| Channel thumbnail (clip) size | **170 × 96** (half-width 85, half-height 48); 4:3 mode 128 × 96 | 20.4 % × 21.1 % | [src S1 `thumbnailHalfWidth`, `thumbnailHalfHeight`] |
| Thumbnail aspect | 170:96 ≈ **16:9** (1.77) | | [est] |
| Horizontal space taken by 4 tiles | 680 of 832 → 152 left for 3 gaps + 2 margins | 82 % | [est] |
| Vertical space of 3 tiles | 288 of 456; top of footer at y = 339 | 63 % / footer starts at 74 % | [src S1 `bannerContentHeight: 339`] |
| Implied gap if margins ≈ gaps | ≈ 30 units (3.6 % of width) | | [est] |
| Pointer (hand) | 54 × 54 in the 640-wide raster, hotspot offset (8, −20) | ≈ 8.4 % of width | [src S1 pointer-source-notes] |
| SD card button x | −245 from centre (16:9) | left wing of the footer | [src S1 `sdX`] |

**Translate, don't clone:** our 1920×1080 equivalent of a Wii tile is ≈ 392 × 220 px with ≈ 70 px gaps. The Wii
shows 12 tiles at TV distance with almost no text on the grid (the banner animation carries identity). We show
titles, so we keep 16:9 tiles but allow a denser 5×3 / 6×4 option (see README decision D4).

## 2. Footer (bottom bar)

- Light grey/white panel across the bottom with a raised curved centre edge; clock (large, thin digits) centred
  with the date under it. [obs]
- **Wii button** (round, "Wii" logotype) bottom-left → opens Wii Options (Data Management / Wii Settings). [obs, S4]
- **Message Board** (round, envelope) bottom-right. [obs]
- **SD card** button: small, left wing, at x = −245 (16:9). [src S1]
- Round buttons sit in recessed "wells"; on hover they grow and get a blue rim. [obs]
- Page arrows: blue chevrons at the left/right screen edge, shown on pointer approach; pages also change with − / +.
  [obs, doc S3]
- Our current dock (`ui/index.html` lines 1091–1137, `ui/assets/wii-menu.css`) is already close to this. Keep it
  for the Wii-faithful direction.

## 3. Tiles (channels)

- White/very light grey rounded rectangle with a thin grey rim; empty slots show a faint embossed TV-static
  "empty" pattern. [obs]
- Corner radius ≈ 12–14 % of tile height (≈ 12 units of 96). [est from screenshots]
- Hover/selection: blue rim glow around the tile, slight scale-up, "hover" sound, pointer stays visible. [obs, S2]
- Select (A) zooms the tile to full screen into the channel preview with a banner and two big buttons
  (Wii Menu / Start). Preview content height 339 of 456 above the two-button footer. [src S1]
- Page change slides the grid horizontally. [obs]

## 4. Wii System Settings

- The Settings screens are **local HTML pages rendered by the console's Opera browser**, not native UI. [src S1,
  doc S2] Page raster **608 × 456** regardless of TV aspect; widescreen adds 112 × 456 side panels. [src S1
  `docs/settings-rendering.md`, `Setting::createBrowser` 0x813F1344]
- Model: Wii button → **Wii Options**: two very large buttons (Data Management, Wii Settings). Wii Settings is
  **paged** ("Wii Settings 1 / 2 / 3"), each page a column of ~4 full-width rounded buttons, blue page arrows at
  the sides, a "Back" pill bottom-left. Items: Console Nickname, Calendar, Screen, Sound, Parental Controls,
  Sensor Bar, Internet, WiiConnect24, Language, Country, Wii System Update, Format. [doc S4; page assignment
  varies by version]
- Each item opens a sub-page with **one decision** shown as large picture buttons (e.g. Sound: Mono / Stereo /
  Surround) and **Confirm** / **Back** pills at the bottom. [obs]
- Page change animation: native slide **41 frames (≈ 683 ms at 60 Hz), 477 px movement**; ordinary page swaps
  cross-fade over **20 updates (≈ 333 ms)**. [src S1]
- Sound effects used by the settings HTML (`wii.se`): 1 click, 2 hover, 3 confirm chime, 4 back, 5 invalid beep.
  [doc S2] → our token set has the same five cue names.

What makes it work (our reading): one decision per screen; huge targets; a page number instead of scrolling;
the same Back pill in the same place on every screen; nothing else on screen.

## 5. Type

- Menu text: bitmap fonts "Rodin" (48 px face for the menu, 32 px shared face) and "Utrillo" 32. Settings: the
  outline collection "Wii NTLG Gothic" / "Wii NTLG PGothic" (Fontworks Rodin NTLG family). [src S1
  `docs/font-loading.md`]
- Dialog captions in HOME / confirmation are serif; picture-button labels sans-serif. [src S1 historical notes]
- **We cannot ship Rodin** (commercial, Fontworks). Open alternatives with a similar plain, slightly rounded
  Japanese-gothic feel (all SIL OFL 1.1): **M PLUS 1p** (closest letterforms), M PLUS Rounded 1c (softer),
  Nunito (already first in our current stack, `ui/index.html:40`, but not bundled, so it never loads).
  Recommendation: bundle M PLUS 1p (weights 400/700/800) in `ui/assets/fonts/` with its OFL text. Open question Q2.

## 6. Colour (approximate, from screenshots; not from files)

| Role | Value | Notes |
|---|---|---|
| Background | `#f4f6f8` → `#e9eef2` vertical, faint 2 px horizontal lines at ≈ 2–3 % alpha | [obs] current app uses `--scanline-alpha: 0.025` |
| Tile face | `#ffffff` → `#eef2f5` | [obs] |
| Tile rim | `#c9d2da` 1–2 px | [obs] |
| Accent / focus ("Wii blue") | `#34beed` (commonly cited), current app `#3ab4f2` | [obs] keep ours, within ΔE |
| Text | `#5a6168` grey, not black | [obs] |
| Footer | `#f7fafd` → `#dfe7ef`, rim `#77c7f5` | current app `wii-menu.css:12–14` |

## 7. Timing / motion we will use (derived)

| Motion | Wii | Our token |
|---|---|---|
| Page slide | 41 f ≈ 683 ms | `--dur-page: 420ms` (faster; we page more often with LB/RB) |
| Settings page crossfade | 20 f ≈ 333 ms | `--dur-swap: 240ms` |
| Hover/focus | ≈ 6–8 f (obs) | `--dur-focus: 120ms` |
| Tile → preview zoom | ≈ 20 f (obs) | `--dur-zoom: 320ms` |

## 8. Pointer interaction

The Wii is pointer-first: hover selects, A activates; the D-pad also moves focus. Our app is the inverse
(stick/D-pad first, mouse second) but the same rule holds: **hover = focus, click = A**. Already implemented on
the home grid (`ui/index.html` `mouseenter` at lines ~1949, ~1981). The mouse-parity spec extends it everywhere.
