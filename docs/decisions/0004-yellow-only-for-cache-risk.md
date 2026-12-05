# No yellow but where a session's cache is about to run out

## Current state

Status: implemented 2026-12-05 on `feat/chat-view` (commits 256a70e and the amber commit after d664cdb).

**Decision:** amber marks only the last stretch of a cache. `--urgent` (the countdown, the seam, the row's
bar and the one solid fill) is the palette's `--d-wait` or `--l-wait`, and `--urgent-wash` its
`--d-wait-soft` or `--l-wait-soft`. The operator's turn is in plain colours: its mark (`--wait-mark`) is
`--fg-muted`, its words (`--st-waiting`) `--fg`, its wash (`--st-waiting-wash`, and `--ask-bg` through it)
`--surface-3`; it is told by its mark's shape, its words and its section.

**Open questions:** none.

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

### 2026-12-05 — implemented: the cache warning in the palette's amber
- Who: an agent implemented the owner's ruling above.
- What: `--urgent` and `--urgent-wash` take the palette's `wait` and `wait-soft` colours, so every amber token
  is used and none was removed. Teal's light `--l-wait` went from #955a08 to #8a5306: the old one fell
  below 4.5:1 on `--surface-4`, where the countdown can sit. The test that no token is amber now checks
  that only `--urgent` is.
- Evidence: `cockpit/ui/src/app.css`, `cockpit/ui/src/app.css.test.ts`.
