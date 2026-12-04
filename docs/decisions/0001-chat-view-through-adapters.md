# Vantage draws its own chat for Claude Code sessions, through the Agent SDK

## Current state

Status: decided 2026-12-03; design approved 2026-12-03 ([spec](../superpowers/specs/2026-12-03-chat-view-adapters-design.md)); not built.

**Decision:**
- Vantage is a harness built on Claude Code for now. The app draws its own chat for a Claude Code session
  instead of showing the agent's terminal. The terminal stays as a fallback.
- The adapter is a small Node helper process running the official Claude Agent SDK. The SDK drives the
  installed `claude` program in its structured mode, as the VS Code extension does, so sessions and
  transcripts stay shared with VS Code and the CLI.
- **First version:**
  - typing while the agent is busy (queued);
  - permission prompts with once / this session / always;
  - AskUserQuestion as real choices;
  - Esc to interrupt;
  - auto / plan / ask modes;
  - slash commands and skills;
  - @-mentions of files;
  - image paste;
  - subagent progress.
- Diffs of edits are folded, opened on demand, never shown inline.
- **Objective:** the owner can work in Vantage full time instead of the VS Code extension's window.

**Since 2026-12-04:** chat sessions keep the SDK entrypoint tag, so VS Code does not list them.

**Testing, since 2026-12-04:** the agent iterates and tests out of sight, and asks the owner to try the app only when it is ready.

**Open questions:**
- (2026-12-03) How the owner runs a daily copy that needs no reinstalling. The agent first proposed dev
  mode. After review it proposes a launcher that builds debug exes on request and keeps the previous one
  (design §5). The owner has not decided.

## History

### 2026-11-29 — decided: the app shows the agent's terminal, not a chat view of its own
- Who: recorded in the vision; who decided is not recorded here.
- What: the session organizer hosts each agent's own terminal interface and draws no chat view.
- Evidence: [`command-center-vision.md`](../command-center-vision.md) line 119: "The app shows the agent's
  own terminal interface and does not draw its own chat view." The date is the vision's rewrite on
  2026-11-29; the original date is not recorded.

### 2026-12-02 — reversed: a chat view through adapters
- Who: Alex decided.
- What: reverse the terminal-only decision. The app draws its own chat view, with one adapter per agent
  tool. The agent proposed driving `claude` in its structured mode rather than rebuilding the agent loop.
- Evidence: handoff [`09c43980-….md`](../handoffs/09c43980-7d7a-466a-a870-864baef840d8.md), quoting
  Alex: "I want a prettier interface to look at, which means adapters."

### 2026-12-03 — raised: Vantage starts in the CLI and asks for permissions again
- Who: Alex raised it; the agent found the causes.
- What: Alex asked why the app switched to the CLI on start and asked for permissions again, and whether
  it is the same session as VS Code.
  - **Same session:** it is the same session.
  - **CLI on start:** the agent had made the terminal the default view without asking.
  - **Permissions:** the Claude profile starts `claude` with no `--permission-mode`. The VS Code
    extension remembers auto mode, which ran in 36 of the last 46 VS Code sessions.
- Evidence: Alex: "Why does it switch from our pretty interface to the ugly, CC CLI on-start? Why do I need
  to grant permissions again? Aren't we just running the same Claude Code session that VS Code is?"

### 2026-12-03 — decided: build the chat view adapters next; Vantage is a harness on Claude Code
- Who: Alex decided.
- What: build the chat view through adapters now. The single objective is working in Vantage full time.
  Steering, beyond the queueing Claude Code does, goes to the roadmap (O13), as does an orchestration
  harness (O14).
- Evidence: Alex: "Let's go ahead with the Chat View adapters, then. I want to be able to work full in this
  rather than in the VS Code Extension window." Alex: "Vantage should be a harness built atop Claude Code
  for now."

### 2026-12-03 — options: first-version scope
- Who: the agent proposed a list; Alex decided.
- What: the agent proposed:
  - queued typing while busy;
  - permission prompts with once / session / always;
  - AskUserQuestion as choices;
  - Esc to interrupt;
  - auto / plan / ask;
  - slash commands and skills;
  - @-mentions;
  - image paste;
  - diffs on edits;
  - subagent progress.

  Deferred: steering, voice, and the extension's file and selection context. Alex kept everything except
  inline diffs, which are folded and opened on demand.
- Evidence: Alex: "everything is fine except: No diffs on edits. We've talked about what should be shown
  and what should be expandable. Diffs are one of those."

### 2026-12-03 — options: how the adapter talks to Claude Code
- Who: the agent offered two options and recommended B; Alex decided B.
- What:
  - **A:** Vantage's Rust backend speaks Claude Code's structured protocol directly (stream-json with
    permission prompts over stdio). Light, but reimplements an only partly documented protocol.
  - **B:** a small Node helper running the official Claude Agent SDK, the same library the VS Code
    extension embeds. Kept in step with Claude Code by Anthropic; needs Node at runtime, which is
    present because Claude Code is installed through npm.
- Evidence: the VS Code extension 2.1.335 (`extension.js`) passes `--input-format`, `--output-format`,
  `--permission-prompt-tool=stdio`, `--include-partial-messages` and `--resume`, and uses `control_request`,
  `can_use_tool`, `interrupt` and `set_permission_mode`. Alex: "B, but we need to start keeping a decision
  record…"

### 2026-12-03 — raised: iterate without reinstalling
- Who: Alex raised it; the agent proposed an answer.
- What: run Vantage from source in dev mode as the daily copy. UI changes apply live; Rust changes rebuild
  and restart, and chat sessions come back through `--resume`. The installed copy is set aside. This is
  proposed and not yet decided.
- Evidence: Alex: "I also want to iterate quickly, not through having to install this every time."

### 2026-12-03 — refined: the daily copy is a launcher of debug builds, not dev mode
- Who: proposed by the agent after three independent design critiques; the owner has not decided yet.
- What: `tauri dev` can't serve as a daily copy on Windows: a running exe is locked, and Vite dies with the
  app. Proposed instead: `scripts/vantage-daily.ps1` builds a debug exe from the integration worktree on
  request, keeps the previous build as a fallback, and the installed copy is uninstalled.
- Evidence: design `docs/superpowers/specs/2026-12-03-chat-view-adapters-design.md` §5 and its Critique
  Rounds 2 and 3.

### 2026-12-03 — decided: probes run on the real account; the owner does three steps
- Who: the agent asked; Alex decided.
- What: the milestone-0 probes run real Claude sessions on the owner's account and `~/.claude`, in scratch
  folders, and their transcripts are deleted afterwards. Agents pause for the owner at three steps:
  resuming a probe session in VS Code, uninstalling the installed Vantage, and the switch.
- Evidence: Alex chose "Real account, clean up" and "Yes, pause and ask me" (2026-12-03).

### 2026-12-03 — decided: the design is approved, with built-in commands given native panels
- Who: Alex decided; the agent proposed the replacement for call 6.
- What:
  - The design was approved with all of the agent's calls but one.
  - Call 6 sent built-in commands that the SDK doesn't serve to the terminal. It is replaced: the `/` menu
    is one list, and built-ins get small native panels (model, context, MCP, agents). Others are shown
    greyed with "not in chat yet".
  - Windows-only chat is approved; macOS and Linux stay on the roadmap at lower priority.
- Evidence: Alex: "Those are all good except 6. We should have more sophisticated but simple UI for this.
  Expanding 7 should stay on the roadmap, but is lower priority. Otherwise approved".

### 2026-12-03 — probes done: helper-side gate passed; VS Code resume waits for the owner
- Who: the agent ran the probes; nothing here is an owner decision.
- What: all 11 milestone-0 probes ran against SDK 0.3.336 and Claude Code 2.1.336. Probes 5 (config parity),
  6 (no console window) and 7 (resume, helper side, both ways) raised no anti-goal problem, so the gate
  passed on the helper side. Probe 7's VS Code half is the owner's pause 1 and is still open. Findings that
  change the plan: no stream echo of sent messages and a uuid-based dedupe key (probe 8);
  `interrupt({cancelQueued:true})` returns the cancelled uuids for requeueing (probe 1); a hard kill of the
  helper leaves the Bash process trees alive, so the Job Object is required (probe 6); the auto-mode
  classifier block was not triggered (probe 3).
- Evidence: design §6a "Probe results" and `cockpit/ui/agent-host/samples/`.

### 2026-12-03 — raised: VS Code hides sessions started through the SDK
- Who: found by the agent during the owner's VS Code check; the owner has not decided.
- What: the VS Code extension 2.1.335 hides from its session list any session whose first lines carry an SDK entrypoint (`sdk-cli`, `sdk-ts`, `sdk-py`). So sessions started in Vantage's chat would be missing from VS Code's (and likely the CLI's) list, though resumable by id. Sessions started elsewhere and continued in Vantage stay listed. Options:
  - tag Vantage's sessions as `cli` through `CLAUDE_CODE_ENTRYPOINT`, an override the SDK permits but doesn't document;
  - keep the SDK tag.
  The agent first recommended tagging. It now recommends keeping the SDK tag, because the tag also reaches Anthropic's usage data and Claude Code's own behaviour checks it.
- Evidence: `extension.js` function `yN` with set `["sdk-cli","sdk-ts","sdk-py"]`. The SDK sets `CLAUDE_CODE_ENTRYPOINT="sdk-ts"` only if it is unset. Alex: "What's the real tradeoff of tagging them? I don't fully understand", then "We'll pick up with this decision next time."

### 2026-12-04 — decided: keep the SDK tag, and build the rest with one review at the end
- Who: the agent proposed both; Alex decided.
- What:
  - Vantage's sessions keep the SDK entrypoint tag, so VS Code does not list the ones started in chat. They
    resume by id.
  - Tasks 6–11 are built with checks green on each and one Opus review at the end, in place of a review per
    task. A short smoke test replaces Task 12's long scripted run, and Alex's own use is the test.
- Evidence: the agent asked both, recommending yes to each; Alex: "go", to the offer 'Reply "go" to accept
  both recommendations.' Earlier the same day: "Prioritize fast iteration above all else".

### 2026-12-04 — refined: the agent tests the app itself before the owner tries it
- Who: Alex decided, during the first guided smoke test.
- What: the guided smoke test stopped after its first round. The agent now iterates and tests out of sight, and
  asks Alex to try the app when it is ready. Also asked: the default folder for new sessions is configurable;
  finding folders never added before is a nice-to-have for later.
- Evidence: Alex: "From here on, what I want you to do is iterate and invisibly test, yourself. And then when it
  is ready for me to take for a spin, ask me to do so." And: "The default folder for opening should certainly be
  configurable." And: "Part of me wants to magically find the folder even if it wasn't previously added. We can
  table that as a NTH, but note it."

