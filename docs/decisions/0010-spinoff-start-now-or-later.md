# Spinoff: one feature for starting a separate session now or later (O17 and O21 merged)

## Current state

Status: decided 2026-12-11 (resolves `O17-q`; supersedes the Claude-SDK-MCP / parent-reporting portions of `docs/superpowers/specs/2026-12-06-spawn-sessions-into-tabs-design.md`). Ready to build in `O17b`/`O21`.

**Decision:**
- **Provider-agnostic registry, no MCP server required:** Spinoff works across all providers (Claude Code, Antigravity, Codex, terminals) via a registry in Vantage backed by Markdown briefs on disk (`docs/handoffs/spinoff-*.md`), written either by Vantage's native UI (`/spinoff`, `Ctrl+Shift+O`) or by any agent invoking the `/spinoff` skill.
- **Start now or Start later (default: queued for later):** Splitting off a task either queues it on disk in Vantage's Spinoff / Ready to resume registry (**Start later**) or immediately launches a separate background tab beside the parent (**Start now**) with any chosen launch profile.
- **Fire-and-forget separation (decoupled from parent):** Spinoff separates tasks into their own context for individualized attention; the parent session does not track, wait on, or receive automatic reports back from a spun-off context. Parent-tracked delegation / reporting back is a separate feature if ever needed.

**Open questions:** none.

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

### 2026-12-11 — resolved: provider-agnostic registry on disk, no MCP server, decoupled from parent (`O17-q`)

- Who: agent presented the remaining `O17-q` / `O21` choices (Antigravity parity vs Claude SDK MCP, disk handoffs vs app config, parent reporting back); owner decided.
- What:
  1. Spinoff must be **provider-agnostic**, using a registry in Vantage rather than a provider-specific MCP server: invoking a skill (or Vantage's native trigger) splits relevant context into a separate context queued for work later (or started in a separate tab).
  2. Accepted the recommendation to store Start-later spinoffs as `docs/handoffs/spinoff-*.md` briefs on disk so both Vantage and external CLI tools share one registry.
  3. Spinoff is strictly **fire-and-forget separation** for individualized attention; the parent does not track or consider the spinoff thereafter (parent-tracked reporting back is out of scope for Spinoff and would be a separate feature if ever needed).
- Evidence: owner's words, 2026-12-11:
  - 1.1: *"Ideally, this implementation should be provider-agnostic. Simply put, I want to be able to invoke a skill and that splits the relevant context off into a separate context that is queued for work, later. Do we need integration with the MCP server? It seems to me that we should be able to create a registry in Vantage."*
  - 1.2: *"Whichever you recommend is fine."*
  - 1.3: *"I want spinoff to separate certain tasks into their own context for individualized attention. They needn't be considered by the parent thereafter. Is this different enough that we should make a different feature?"*
