# O15 Untrusted Worker Lanes: adopt recommended defaults as tunable starting points

## Current state

Status: decided 2026-12-09; unblocks `O15a` whenever work on O15 is scheduled (current focus remains testing Vantage).

**Decision:** accept the three recommended defaults in [`docs/superpowers/specs/2026-12-08-untrusted-worker-lanes-design.md`](../superpowers/specs/2026-12-08-untrusted-worker-lanes-design.md) as tunable starting points rather than blocking on tuning them up front:

1. **Placement:** integrate Fenced Worker lanes as a dispatch mode inside the O11/O14b graph pane.
2. **Quota pacing defaults:** `pace_at = 0.85`, `stop_at = 0.92` (tunable later).
3. **Default verifier provider:** Antigravity / Gemini when available, falling back to operator review (tunable later).

Priority note: the owner's immediate priority is getting back to testing Vantage; `O15a` stays unblocked in the work graph without interrupting testing.

**Open questions:** none.

## History

### 2026-12-08 — options: three open questions in the O15 untrusted-worker design

- Who: an agent proposed the O15 design (`PR #178`, `docs/superpowers/specs/2026-12-08-untrusted-worker-lanes-design.md`) and added decision node `O15-q` to `docs/work-graph.json`.
- What: asked three questions with recommended defaults: (1) graph-pane dispatch mode (Recommended) vs O5 external-source adapter; (2) quota pacing `0.85 / 0.92` (Recommended) vs `0.45 / 0.50`; (3) default verifier Antigravity/Gemini with operator fallback (Recommended).
- Evidence: `docs/superpowers/specs/2026-12-08-untrusted-worker-lanes-design.md`, `docs/work-graph.json` node `O15-q`.

### 2026-12-09 — decided: keep defaults tunable and prioritize testing Vantage

- Who: owner decided.
- What: declined to block on fine-tuning the three O15 specifics now, treating them as tunable later so focus stays on testing Vantage; unblocks `O15-q` using the recommended defaults as starting values.
- Evidence: owner's words, 2026-12-09: "I just want to get back to testing it. Any of these specifics can be tuned later."
