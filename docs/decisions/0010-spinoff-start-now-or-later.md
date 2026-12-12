# Spinoff: one feature for starting a separate session now or later (O17 and O21 merged)

## Current state

Status: decided in part 2026-12-11 (provider-agnostic registry, disk storage, fire-and-forget decoupling settled; remaining `O17` Start-now mechanics proposed under Decision 0011 item 4). Feature name: **Spinoff** (`O17` **Start now** and `O21` **Start later** merged on 2026-12-06); native implementation in progress (`PR #196`).

**Decision:**
- **Name & merge (2026-12-06):** The feature is named **Spinoff**, merging **Start now** (`O17`) and **Start later** (`O21`).
- **Provider-agnostic registry, no MCP server (2026-12-11):** Spinoff works across providers via a registry in Vantage rather than a provider-specific MCP server; invoking a skill splits relevant context into a separate queued context.
- **Disk-backed storage (2026-12-11):** Start-later spinoffs are stored as `docs/handoffs/spinoff-*.md` briefs on disk so Vantage's **Ready to resume** registry and external CLI tools share one source of truth.
- **Fire-and-forget separation (2026-12-11):** Spinoff separates tasks into their own context for individualized attention; the parent session does not track or consider the spun-off task thereafter.

**Proposed defaults (not individually ruled on by the owner; built with cheap undo per Decision 0011):**
- Native triggers: `Ctrl+Shift+O`, Command Palette, and composer `/spinoff` (yielding to any user skill named `spinoff`), defaulting the dialog to **Queue for later** (`Start later`), with **Start now** opening a background tab beside the parent using any chosen launch profile.
- Parent-tracked child delegation (`report_to_parent`) is kept out of Spinoff as a separate future feature if ever needed (answering the owner's question in 1.3; proposed).

**Open questions:**
- Remaining unconfirmed Start-now mechanics from `docs/superpowers/specs/2026-12-06-spawn-sessions-into-tabs-design.md` (including who can spawn, fork vs fresh for Start now, parent status under O20, same folder vs worktree, and concurrency limits — built ahead with cheap undo per Decision 0011 item 4; raised 2026-12-06).
- Whether parent-tracked child delegation (`report_to_parent`) warrants its own roadmap item later (owner asked in 1.3; agent recommends yes as a separate feature; raised 2026-12-11).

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

### 2026-12-11 — resolved: provider-agnostic registry on disk, no MCP server, decoupled from parent

- Who: agent put 3 questions with options to the owner; owner decided (and asked one follow-up question in 1.3).
- What:
  - **Question 1.1 (Antigravity parity vs Claude SDK MCP):** offered supporting owner-triggered Spinoff across Claude and Antigravity while keeping the agent-called `spawn_session` MCP tool Claude-first, or wiring agent-initiated spinoff on Antigravity ACP too. Owner chose a **provider-agnostic registry in Vantage** (no MCP server), driven by invoking a skill to split context into a queued task.
  - **Question 1.2 (Where Start-later items live):** offered `docs/handoffs/spinoff-*.md` files on disk (recommended) vs private inside Vantage's app config. Owner accepted the recommendation (`docs/handoffs/spinoff-*.md` on disk).
  - **Question 1.3 (Child reports back):** offered auto-waking the parent on `report_to_parent` vs holding every report for manual **Send to parent**. Owner rejected parent coupling altogether — spinoffs are separated for individualized attention and need not be considered by the parent thereafter — and asked whether parent-tracked delegation is different enough to be a separate feature (agent proposes keeping it separate).
- Evidence: owner's words, 2026-12-11:
  - 1.1: *"Ideally, this implementation should be provider-agnostic. Simply put, I want to be able to invoke a skill and that splits the relevant context off into a separate context that is queued for work, later. Do we need integration with the MCP server? It seems to me that we should be able to create a registry in Vantage."*
  - 1.2: *"Whichever you recommend is fine."*
  - 1.3: *"I want spinoff to separate certain tasks into their own context for individualized attention. They needn't be considered by the parent thereafter. Is this different enough that we should make a different feature?"*
