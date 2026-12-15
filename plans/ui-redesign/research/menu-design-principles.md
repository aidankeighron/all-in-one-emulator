# Menu and controller UI design principles

Distilled for an all-in-one console (games, movies, TV) that is controller-first and must stay fully usable with a
mouse and keyboard. Each principle names where it comes from and what it means for this app.

## Sources

- [MS] Microsoft, "Designing for Xbox and TV" (learn.microsoft.com/windows/apps/design/devices/designing-for-tv) and
  "Gamepad and remote control interactions".
- [AND] Android TV design, "Layouts" (developer.android.com/design/ui/tv/guides/styles/layouts).
- [APL] Apple HIG, "Designing for tvOS" (focus engine, safe area); figures via Smashing Magazine "Designing for TV"
  part 2 (2025) because the Apple page did not render for us.
- [ROKU] Roku "Key design principles" (90 px side / 60 px top-bottom at 1920×1080).
- [VLV] Valve Steamworks: Steam Deck compatibility (text legibility) and Steam Input glyph guidance.
- [NIN] Nintendo support pages: Switch HOME menu (12 icons, then "All Software" with sort), Wii operations manual.
- [WII] Wii reference data in `../reference/wii-reference.md` (Tomoeko/Wii_Menu_HTML, CC0; WiiBrew).
- [PLEX] Plex support "Credits detection" and forum threads on the watched threshold.
- [SF] Stephen Follows, "Are movie end credits getting longer?" (6,515 films timed).

## A. Layout and density

1. **Design at 960×540 "effective pixels" and scale ×2 for 1080p, ×1.333 for 720p.** [MS, AND] Our CSS works in
   rem with `html { font-size: clamp(...) }` scaled from the viewport height, so 720p and 1080p look the same.
2. **Safe area ≈ 5 %**: 48 epx sides, 27 epx top/bottom at 960×540 [MS, AND]; Apple 80/60 pt and Roku 90/60 px at
   1080p are the same idea. Modern TVs rarely overscan, but the margin also gives the eye a frame. Token
   `--safe-x: 5vw; --safe-y: 5vh`. Backgrounds and scrolling rows may bleed past it; focusable things may not.
3. **Few clicks edge to edge**: no more than ~6 presses across the screen [MS]. With 20–60 titles that argues for
   paging (LB/RB) and jumps (triggers, letters) rather than one long strip, which is the Switch HOME failure
   mode (critics: "scrolling through to find the precise game … can be challenging") [NIN].
4. **Grids beat strips for known-item search; rows beat grids for discovery.** Android TV's Browse template is
   rows; its Grid template is for "collections … with clear remote navigation logic" [AND]. Our user mostly knows
   what they want → dense grid as the default; rows for "what next" surfaces (Continue, Recently played).
5. **Never hide information behind focus.** Titles stay printed under every tile; focus may add detail but must not
   be the only place a title appears (owner requirement; also why Xbox avoids tooltips on TV [MS]).
6. **One decision per screen** in settings/sub-flows [WII]: the Wii Settings pages show ~4 huge buttons; a
   sub-page asks one question with picture buttons and Confirm/Back.

## B. Focus and navigation

7. **Exactly one focused item, unmistakable** [MS, APL]: scale 1.04–1.08 plus a high-contrast ring (2 colours so
   it works on light and dark art). Token `--focus-ring`, `--focus-scale`.
8. **Predictable XY navigation** [MS, APL, AND]: every direction has one meaning per screen; focus never
   strands; returning to a screen restores the last focus (per-screen memory, as our `Nav.readMemory` does for
   pages).
9. **Layered controller vocabulary** (console convention across Switch, Xbox, PS5, Steam):
   - D-pad / left stick: move focus. Hold to repeat (initial 350 ms, then 90 ms).
   - A (south): activate. B (east): back / close; never destructive.
   - X / Y: the two context actions shown in the hint bar (Y = search on Xbox [MS]; we use Y = search on home).
   - LB / RB: switch tabs, pages or categories (Wii − / +, Switch/PS5 tab bars).
   - LT / RT: big jumps (letter, page group, ±60 s in the player).
   - Start / Menu: options for the focused item. Select / View: global menu or filters.
   - Right stick: scroll a details panel without moving focus.
10. **Focus engagement only where needed** [MS]: sliders and text fields take A to "engage", then D-pad edits, B
    leaves. Everything else acts on A immediately.
11. **Search opens with the keyboard already up** [MS]. Physical typing goes straight into it.

## C. Hint bar (button prompts)

12. Show the 2–5 actions that work **on this screen right now**, left to right in importance, with the glyph of
    the connected pad (Xbox / PlayStation / Nintendo layouts) [VLV]. Keyboard users see key caps when the last
    input was the keyboard.
13. **Every hint is a button.** Clicking a hint does exactly what the pad button does (owner requirement). The
    app already does this on the Controllers page (`.pad-hints .chip[data-act]`, `ui/index.html:2222-2223`).
14. Hints sit in one place on every screen (bottom right, inside the safe area), same size everywhere.

## D. Type and targets

15. Body text ≥ 15 epx (= 30 px at 1080p), secondary ≥ 12 epx (24 px) [MS]. Valve's floor for a handheld at 30 cm
    is 9 px at 1280×800, recommended 12 px [VLV]; TV distance needs the MS sizes. **Our scale: 24/28/32/40/56 px
    at 1080p** (12/14/16/20/28 epx), nothing below 22 px at 1080p.
16. Interactive height ≥ 32 epx (64 px at 1080p) [MS]. Our list row is 72 px, button 64 px, tile ≥ 180 px.
17. Mouse targets get the same sizes; there is no "small desktop mode". Hover = focus, click = A.

## E. Motion and sound

18. Motion confirms direction (slide left/right for pages, zoom for open) and is short: 120 ms focus, 240 ms
    swaps, ≤ 420 ms page slides [WII timing, shortened]. Respect `prefers-reduced-motion`.
19. Five sound cues cover everything: hover/move, click/select, confirm, back, invalid [WII settings `se` IDs].
    Our `Sfx` already has move/select/back/open/toggle.

## F. Settings

20. **Group by the user's task, not by the code module**: "Library" (folders, import), "Controllers", "Display &
    sound", "Movies & TV", "Network & devices", "System". Rare/technical items live one level down ("Advanced",
    "Troubleshooting"), not on the first page [WII model, Switch System Settings left rail].
21. Left rail of sections + right pane of rows (Switch, PS5, Xbox, Steam Deck all do this) works for 20–40
    settings; the Wii's paged big buttons work for ≤ 12. We use the rail; each row is one line with its current
    value on the right; A opens/toggles; LB/RB jump sections.
22. Every row looks the same: label, one-line help, value at the right. Toggles show On/Off text, not just a
    switch. Destructive actions confirm with a dialog whose default focus is Cancel.

## G. Media specifics

23. **Watched/Done threshold**: Plex marks watched at 90 % by default (configurable 70–95 %) or at the first
    credits marker [PLEX]; median end-credits length is ≈ 4:26 overall and 5:43 for 2020s films [SF]. See
    `../specs/S-auto-done.md`.
24. Continue watching / Up next is the single most used media row on every TV platform; put it first for
    movies/TV, and let "Recently played" do the same for games.

## H. What each console gets right (and what we take)

| Platform | What works | We take |
|---|---|---|
| Wii Menu | 12 big tiles per page, paged not scrolled; clock + 3 round buttons; hover = select; one-decision settings pages | Paging, footer, settings page model |
| Switch HOME | Recent-first strip; 12 icons then "All Software" with sort by recent/play time/title; clean hint bar bottom right | Recent-first ordering, sort options, hint bar position; **not** the single strip |
| PS5 | **Games / Media** split at the top of home; cards with activity; Create button opens options | Games vs Media modes (mockup 5) |
| PS3 XMB | Horizontal categories × vertical item lists; whole library reachable with D-pad only; text-dense | Mockup 3 |
| Xbox | My games & apps with filter + sort, Y = search, pins/groups | Filter chips, Y search |
| Steam Deck / Big Picture | Library tabs (LB/RB), sort + filter, glyphs match the pad, everything reachable with mouse too | Tabs on bumpers, glyph swap |
| Apple TV | Calm, focus scale + parallax, top tab bar | Focus scale, quiet chrome |
| Android TV / Netflix | Browse rows of posters, Continue watching first | Mockup 4 |
