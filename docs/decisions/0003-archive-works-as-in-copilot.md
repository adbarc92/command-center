# Archive hides a session in Archived until it is unarchived or goes on, as Copilot Chat's archive does

## Current state

Status: implemented 2026-12-05 on `feat/chat-view`, commit 6371b3e (not pushed, not merged).

**Decision:** "Archive" takes a session that is not working out of Waiting on you, Running, Idle and its
folder, and lists it only under "Archived", a fold at the end of the folders that starts closed; the
explorer's filter looks in it. "Unarchive" (row button, menu, context strip, Ctrl+Shift+S) puts it back.
Nothing on disk is deleted. It comes back by itself when it is written to, resumed, or goes on.
It replaces "Set aside", which moved a waiting session to Idle.

**Open questions:**
- Copilot leaves an archived session archived until it is restored; Vantage brings one back once it goes
  on (new transcript activity or a running process), so that a session that asks something is not
  hidden. Is that the right difference? (raised 2026-12-05)
- Copilot's archive of a worktree session commits changes and removes the worktree folder. Vantage does
  not create worktrees, so its archive removes nothing. (raised 2026-12-05)

## History

### 2026-12-05 — raised: archive should do what it does in Copilot
- Who: Alex (owner) raised it.
- What: the button with the archive icon was "Set aside": it moved a waiting session to Idle until the
  session went on. The owner wants it to behave like archive in GitHub Copilot Chat in VS Code.
- Evidence: Alex: "Archive should actually do whatever it does in Copilot." Code before the change:
  `cockpit/ui/src/lib/sessions/attention.ts` (`aside` put a waiting session in `idle`),
  `ContextStrip.svelte`, `ExplorerLiveRow.svelte`, `explorer-menu.ts`.

### 2026-12-05 — researched: what archive does in Copilot Chat
- Who: an agent found.
- What: in the Chat view, hovering a session and choosing Archive removes it from the active list while
  keeping its conversation. Archived sessions are found with the "Archived" list filter; right-click,
  Unarchive restores one, and an archived session is restored before a follow-up is sent. Delete is the
  permanent action; archive is the way "to hide a session without deleting it". For a worktree session,
  archiving commits uncommitted changes to the session branch and removes the worktree folder; restoring
  re-creates it. The docs do not say whether a running session can be archived, or whether new activity
  unarchives one.
- Evidence: https://code.visualstudio.com/docs/agents/run/sessions/manage-sessions ,
  https://code.visualstudio.com/docs/copilot/chat/chat-sessions ,
  https://code.visualstudio.com/docs/agents/run/sessions/organize-sessions ,
  https://code.visualstudio.com/updates/v1_107 (archive and unarchive in the sessions list; compact view
  shows sessions "that are not archived").

### 2026-12-05 — implemented: Archive and Unarchive, with an Archived fold
- Who: an agent proposed the mapping and implemented it; the owner's words above are the decision of
  direction, the details are not yet confirmed by the owner.
- What: as in Current state. Copilot's list filter became a fold at the end of the folders, the
  explorer's way of keeping things out of sight. Archived ids are saved under `ui.sessions.archived`, up
  to 1000; old "set aside" entries are dropped. A working session cannot be archived.
- Evidence: commit 6371b3e; `attention.ts` (`archived`, `staysArchived`), `tree.ts` (`archivedIds`),
  `explorer.ts` (`archived` block), `store.svelte.ts` (`setArchived`, `archived`), `ExplorerFolders.svelte`,
  `SessionRow.svelte`, `docs/quickstart.md`.

### 2026-12-05 — resolved: auto-unarchive kept; cap of 1000

- Who: the owner decided.
- What: an archived session that continues on its own comes back out of the archive; up to 1000 archived
  sessions are kept.
- Evidence: "keep auto-unarchive ... cap of 1000 is fine".
