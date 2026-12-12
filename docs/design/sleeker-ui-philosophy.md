# Sleeker UI — Antigravity & LearnHarness Design Philosophy Applied to Vantage

**Date:** 2026-12-12 · **Scope:** Visual tokens, chrome geometry, reading hierarchy, floating composer dock, and micro-interactions across Vantage (`cockpit/ui/src/`).

---

## 1. Extracted Design Principles

### From Antigravity
1. **Tonal hierarchy over heavy borders:** Separate ground (`--surface-1`), reading sheet (`--surface-0`), and elevated surfaces (`--surface-2`) through quiet tonal shifts, hairline edges (`--border-subtle`), and whisper top specular highlights (`--surface-sheen`) rather than thick outlines around every widget.
2. **Floating command surfaces:** Both the top-bar command trigger (`goto`) and the chat composer behave as precision floating docks — softly lifted with multi-layer ambient shadow, crisp focus halos (`--focus-ring`), and quiet borderless ghost pills (`ModelPicker`, `ModeChip`) inside the dock that reveal fill on hover.
3. **Optical restraint & tactile motion:** Tighter chrome proportions (`44px` top bar, `42px` tab strip, `32px` status bar, `7px` slim scrollbars) paired with fast, damped `cubic-bezier(0.16, 1, 0.3, 1)` transitions (`130ms`–`180ms`) that respect `prefers-reduced-motion`.

### From LearnHarness
1. **Cognitive minimalism on the reading canvas:** The conversation/decision canvas is primary. Secondary chrome (tool traces, filter pills, past turns, status hints) stays quiet at rest and sharpens only on hover or focus.
2. **Editorial rhythm & clear turn hierarchy:** Comfortable reading line-heights (`1.64` prose / `1.62` summary), subtle negative tracking (`-0.015em`) on headings and summary leads, dimmed borders on historical turns so the active turn naturally anchors the eye, and a plain left rail (`--ask-border`) on "Your turn" questions.
3. **Structured trace threading:** Expanded tool folds render inside softly bordered, left-railed blocks so technical execution traces remain scannable without visually drowning the agent's prose or decisions.

---

## 2. Preserved Vantage Invariants

Every refinement operates strictly within Vantage's tested accessibility and design contracts (`cockpit/ui/src/app.css.test.ts` and `03-cache-and-design-invariants.spec.ts`):
- **All 7 palettes × Light/Dark modes** maintain ≥ 4.5:1 text contrast and ≥ 3.0:1 UI control contrast.
- **Amber (`--urgent`) remains exclusive** to imminent cache expiry (Decision 0004); the operator's turn uses plain colours + shape (`StateGlyph`).
- **Compact density** (`data-density='compact'`) stays strictly ≤ comfortable across every metric, and terminal typography remains untouched.
- **Zero horizontal overflow** at `1440×900` and `980×640`.
