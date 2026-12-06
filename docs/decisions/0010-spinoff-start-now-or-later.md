# Spinoff: one feature for starting a separate session now or later (O17 and O21 merged)

## Current state

Status: decided 2026-12-06. Not built in the app. A stopgap, the `spinoff` skill in claude-kit, writes
open handoff briefs that **Ready to resume** (O19) already lists.

**Decision:** the feature is named **Spinoff**. Spawning a separate session into a new tab (O17) and queued
"in utero" sessions (O21) are one feature, with two ways to start: **Start now** (O17) and **Start later**
(O21). Proposed with the merge, and not separately confirmed: a session started later is given a written
brief, not a fork of the parent's conversation, because a fork made when it starts would also hold
everything the parent did after the idea was split off.

**Open questions:**

- The eight questions in the O17 spec ([`2026-12-06-spawn-sessions-into-tabs-design.md`](../superpowers/specs/2026-12-06-spawn-sessions-into-tabs-design.md),
  "Open questions for the owner") are still open (raised 2026-12-06).
- Where a Start later item is kept: as a handoff brief on disk, which Ready to resume already shows, or in
  the app's own config (raised 2026-12-06).

## History

### 2026-12-03 — raised: spawn separate sessions into new tabs (O17)

- Who: the owner raised it.
- What: start a separate session for something that comes up mid-session, in a new tab, without leaving
  the current one.
- Evidence: the owner, quoted in [ROADMAP.md](../ROADMAP.md) O17: *"It would be nice if I could spawn
  separate agent sessions in situations like this that popped up in new tabs. That's a major feature that
  we should prioritize as soon as we're done with the basics here."*

### 2026-12-05 — raised: queued "in utero" sessions from handoffs (O21)

- Who: the owner raised it.
- What: a handoff the owner triggers creates a session that waits in a "queued work" section of the
  sidebar until the owner starts it.
- Evidence: the owner, quoted in [ROADMAP.md](../ROADMAP.md) O21: *"In session mode, when a handoff is
  triggered by me that will continue the conversation in another session, an 'in utero' session should be
  created and live in a 'queued work' section of the sidebar that can be started with the relevant context
  when I decide to do so."*

### 2026-12-06 — options: a name, and whether O17 and O21 are one feature

- Who: the owner asked; an agent session proposed.
- What: the owner asked how far Vantage was from spinning several connected ideas off into "Ready to
  resume" or "in utero" sessions, and said: *"We need a name for this feature."* The agent reported that
  O19 is on main, O17 is designed but not decided, and O21 is not designed. Names offered: **Spinoff** (the
  owner's own word), recommended; **Seeds**; **Queued work**; **In utero**. Also recommended: merge O17
  and O21 into one feature with **Start now** and **Start later**, a later start getting a written brief
  rather than a fork.
- Evidence: the O17 spec's "How it fits O20 and O21" section, which already put a "Start later" choice
  under O21; [ROADMAP.md](../ROADMAP.md) O17, O19, O21.

### 2026-12-06 — decided: Spinoff, merged

- Who: the owner decided.
- What: the name is Spinoff; O17 and O21 are merged as recommended. The owner also asked for a small skill
  to spin ideas off now, without disturbing another agent working in Vantage.
- Evidence: the owner: *"Spinoff is fine. Write a small skill. There's another agent working in Vantage and
  I don't want to disrupt it. I'll go with your recommendation on merging the two"*. The owner's words name
  the merge; the brief-not-fork part of the recommendation is not separately confirmed.

### 2026-12-06 — implemented: the stopgap skill

- Who: an agent session implemented it.
- What: the `spinoff` skill writes one open brief per idea at `docs/handoffs/spinoff-<slug>.md`, with the
  front matter that Ready to resume and `repo-state handoff claim` read, and the writing session carries
  on. Nothing in the app changed.
- Evidence: claude-kit PR [#59](https://github.com/adbarc92/claudekit/pull/59); a sample brief was
  claimed with `repo-state handoff claim` in a scratch repository (`open` became `active`). Merge not
  recorded at the time of writing.
