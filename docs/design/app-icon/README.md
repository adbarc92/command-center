# App icon options (roadmap O23)

**Status: proposed. Nothing here is decided; the owner picks one (or none).** The owner asked on
2026-12-05: "We need a new app icon." The app still ships Tauri's default icon set in
`cockpit/ui/src-tauri/icons/` (the yellow and blue interlocking rings); these four options would replace it.

![Contact sheet: every option at 16, 32, 64 and 256 px on light and dark](contact-sheet.png)

[`contact-sheet-small-zoomed.png`](contact-sheet-small-zoomed.png) shows the 16 px and 32 px renders
enlarged without smoothing, to judge the small sizes pixel by pixel.

All four are hand-written SVGs on a 1024 × 1024 canvas, with the rounded-square tile on the macOS icon grid
(824 px square, 100 px margin) so one source serves both macOS and Windows. Colours come from the app's
own palettes in `cockpit/ui/src/app.css`: the default *ink* palette's violet accent (`#ada3ff` / `#5344c4`),
its amber *waiting* colour (`#f2c06c`), and for D the *midnight* palette. Each option uses amber for the
one thing that needs you, the same meaning amber has in the sidebar. None contains text.

## A. Field of view — [`a-field-of-view.svg`](a-field-of-view.svg)

A wide violet cone of view opening upward from a single point, with an amber dot at its centre. The idea is
the name itself: a vantage point is one place from which you see everything, and the dot is the session in
view that is waiting on you. The cone and dot together also read as an eye, which suits a watching tool
but is the most generic of the four (eye shapes are common "visibility" glyphs). At 16 px it is a violet
lens shape with an amber centre on a dark tile, which holds up well.

## B. Panes — [`b-panes.svg`](b-panes.svg)

The cockpit drawn as itself: a column of session cards on the left, the top one amber, beside a large
violet main view with faint chat lines. It is the most literal option: anyone who has used the app will
recognise its layout, and it says "sessions sorted by who is waiting" without a metaphor. At 16 px the
chat lines and the grey cards fade, leaving an amber block beside a violet block, which is still
distinctive in a taskbar; it is the boldest of the four at small sizes.

## C. Graph V — [`c-graph-v.svg`](c-graph-v.svg)

A letter V drawn as a work graph: two violet nodes whose edges converge on an amber node that waits for
both. It combines the only letter the brief allows (V for Vantage) with the work-graph pane and the
"who is waiting on whom" idea. It is the only light tile, so it stands out from the many dark icons in a
taskbar or dock. At 16 px it is a clear V with coloured ends; at 64 px and up the nodes and edges read as a
graph.

## D. Orbit — [`d-orbit.svg`](d-orbit.svg)

The operator as a cyan centre with every session on one ring around them; most sessions are small beads on
the ring, and the amber one breaks out of it because it is waiting. It shows "all your sessions at once,
around you" and uses the *midnight* palette, giving a blue icon distinct from the violet ones. (An earlier
draft with three evenly spaced dots breaking the ring was dropped because it resembled another product's
logo; the beads are deliberately uneven.) At 16 px it reads as a ring with a cyan centre and an amber
corner dot.

## Turning the chosen one into the icon set

1. Render the chosen SVG to a 1024 × 1024 PNG with any SVG rasteriser, for example `@resvg/resvg-js`
   (no browser): `writeFileSync('icon-1024.png', new Resvg(readFileSync('b-panes.svg', 'utf8')).render().asPng())`.
2. From `cockpit/ui`, run `npx tauri icon <path to the 1024 png>`. It regenerates every file in
   `src-tauri/icons/` (`32x32.png`, `128x128*.png`, `icon.icns`, `icon.ico`, the `Square*Logo.png` set and
   the rest) from that one image; `tauri.conf.json` already lists the right files.
3. Rebuild and check the taskbar, the Alt+Tab switcher and the window title bar at 100% and 150% scaling.

Tweaks are cheap: each SVG is a dozen shapes, and `render-contact-sheet.mjs` rebuilds both contact sheets.
