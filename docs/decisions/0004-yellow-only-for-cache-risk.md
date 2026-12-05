# No yellow but where a session's cache is about to run out

## Current state

Status: implemented 2026-12-05 on `feat/chat-view`, commit 256a70e (not pushed, not merged).

**Decision:** the amber that marked the operator's turn is gone from every palette and both modes. The
turn's mark (`--wait-mark`) is `--fg-muted`; its words (`--st-waiting`) are `--fg`; its wash
(`--st-waiting-wash`, and `--ask-bg` through it) is `--surface-3`. The turn is told by its mark's shape,
its words and its section. The last stretch of a cache keeps `--urgent`, the only warm colour.

**Open questions:**
- The last stretch is shown in `--urgent` (coral in dark, red in light), not in amber. Should the cache
  risk be shown in the amber instead? (raised 2026-12-05)
- The palettes' `--d-wait`, `--d-wait-soft`, `--l-wait`, `--l-wait-soft` are now unused; remove them?
  (raised 2026-12-05)

## History

### 2026-12-05 — raised: the yellow is an eyesore
- Who: Alex (owner) decided the direction.
- What: amber (the palettes' `wait` colours) marked the operator's turn: the state mark of a waiting
  session, the pill in the context strip, the dot on a tab, the question and permission cards (`--ask-*`),
  and two lines of text (ChangesView `.waiting`, ReplyBox `.line`).
- Evidence: Alex: "The yellow is still an eyesore. We should only use it when a session is at cache
  expiration risk". `cockpit/ui/src/app.css` (rule 2 of its header; `--st-waiting`, `--wait-mark`).

### 2026-12-05 — implemented: the turn in plain colours
- Who: an agent chose the tokens and implemented them; not yet confirmed by the owner.
- What: as in Current state. The cache-risk signals (`--urgent`: the countdown, the seam, the row's bar and
  the one solid fill) were left as they were: the smaller reading of the request. The test that the
  turn's mark differs from the accent by colour was removed (the mark has no colour now and differs by
  shape); a new test checks that no token resolves to the palettes' amber. Terminal ANSI yellow (what
  programs print) is not the app's and was left.
- Evidence: commit 256a70e; `cockpit/ui/src/app.css`, `cockpit/ui/src/app.css.test.ts`.

### 2026-12-05 — resolved: the cache warning is amber; unused amber removed

- Who: the owner decided.
- What: the cache-expiry warning (today `--urgent`, coral or red) becomes amber, the one place amber is used;
  amber tokens left unused after that are removed. Not yet implemented.
- Evidence: "Amber for cache warning ... remove unused amber".
