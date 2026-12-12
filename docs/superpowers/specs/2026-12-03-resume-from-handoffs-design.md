---
type: spec
status: built
updated: 2026-12-03
---

# Resume from handoffs: design

**Status:** approved by the owner on 2026-12-03 and built the same day on `feat/resume-handoffs`. Not yet
used by a person.
**Marks:** *(owner)* is the owner's decision; *(call)* is the builder's, open to correction.

## What

When an agent stops with work left, it writes a handoff brief to `<repo>/docs/handoffs/*.md`. The app
lists the briefs that are still open in a **Ready to resume** section at the top of the explorer, shows a
brief's text, and starts a successor session on it in one action: **Pick up**. *(owner)*

## Data model

The writer is `repo-state` in claude-kit (PR #50). A brief carries flat YAML front matter:

| Field | Meaning |
|---|---|
| `type` | `handoff` |
| `status` | `open` (no one has it), `active` (a successor claimed it), `closed` |
| `session` | the writer's session id |
| `claimed_by` | the successor's session id, while `active` |
| `repo` | GitHub `owner/name` |
| `branch` | the branch the work is on |
| `goal` | one line |
| `superseded_by` | the brief that carries it on, once closed |
| `updated` | `YYYY-MM-DD` |

A successor claims a brief with `repo-state handoff claim <file> --session-id <id>`, which sets
`status: active` and `claimed_by`.

## Scanner (backend, `handoffs.rs`)

- `handoffs_scan { folders } -> Handoff[]`. The view passes every folder it knows: the folders of indexed
  sessions and the operator's workspaces. *(owner)* Each folder is taken to the root of its git worktree
  (a session started in a subfolder still finds its repo's briefs), and `<root>/docs/handoffs/*.md` is
  read. The old singular `docs/handoff/` is not. *(call: the worktree root)*
- Front matter is read the way `repo-state` reads it: flat `key: value` lines between `---` lines, quoted
  values unquoted, other lines ignored. A file without front matter, with an unknown status, or that cannot
  be read is skipped; the scan never fails because of one file. Older briefs have no front matter and are
  hidden. *(owner)* No YAML library: the writer only ever writes flat scalars. *(call)*
- Only `type: handoff` (or no `type` but a `status`) counts.
- Many folders are worktrees of one repo and carry the same brief on different branches. Copies are one
  brief when they share a repo (the `repo` field, compared without case, else the main checkout's
  `origin` remote, else its folder name) and a file name. The newest copy wins, by `updated` then file time; on a tie, the copy in a
  worktree on the brief's own `branch`. The winner's folder is where Pick up starts. *(owner)*
- Copies are compared **before** filtering by status, so a newer copy that says `closed` hides an older one
  that still says `open`. *(call)*
- Only `open` and `active` briefs are returned.
- Bounds: 200 Markdown files per folder, files over 256 KB skipped, 400 folders per scan, missing folders
  ignored. Parsed files are cached by size and time, so a rescan is a directory listing per folder.
- `handoff_read { folder, file } -> string`: the text of one brief, only `docs/handoffs/<name>.md` under the
  folder, at most 256 KB.

## UI

- **Ready to resume** sits above **Waiting on you** and is plain data in `explorer.ts`, like the live
  sections. It is hidden when there is nothing to resume. *(owner)*
- A row: the project's name, the goal, and its age ("2 h ago"). The age is the file's time, unless that is a
  later day than `updated` (a checkout touches the file), when it is `updated`. *(call)*
- An active row says someone has it and how that session is: running, idle, waiting on you, or not running
  ("gone"), from the sessions the app knows by `claimed_by`. *(owner)*
- Rescans: when the session index changes (at most every 30 s), when the set of folders changes, and when
  the window comes back into view. No polling of its own. *(owner, call for the 30 s)*
- Choosing a row opens the brief's text, read-only, as Markdown, in a dialog with **Pick up** as the
  main action. The row has a Pick up button of its own. *(owner; the dialog is a call)*

## Pick up

Starts a new session in the winning copy's folder with the **default launch profile**, the same way New
session does (`newArgs` through `substituteArgs`), with one more argument, the prompt:

> Read docs/handoffs/&lt;file&gt;, run `repo-state handoff claim docs/handoffs/<file> --session-id <id>`, and
> carry on as its successor.

- It is one argv element, so nothing is quoted for a shell.
- `<id>` is the id the app gives the new session, when the profile passes `{sessionId}` to the agent (the
  default Claude profile does). Otherwise the prompt asks the agent to use its own session id. *(call)*
- The prompt is added only when the profile's program is `claude`; any other default profile starts as is.
  *(owner)*
- An active brief can still be picked up (its successor may have died), labelled **Pick up anyway**.
  *(owner)*
- Until the successor has claimed it, a brief picked up here is shown as taken by the session just
  started, so a second click does not start a second successor without saying so. *(call)*
- A Pick up and a New session in the same folder at the same moment are two starts, not one shared start.
  *(call)*

## Out of scope

- Changes to the writer: those are in claude-kit #50.
- Closing stale briefs automatically.
- A filter that shows briefs without front matter.

## Design Critique Log

No independent critique agent could be started in the run that built this (the builder had no tool to
start one), so the three rounds below were done by the builder, each from a different angle, before any
code. An independent critique is still owed.

### Critique Round 1

Correctness. (1) If the profile does not pass `{sessionId}` to the agent, the id the app gives the session
is not the agent's, so the claim command would name the wrong session: the prompt names the id only when
the profile passes it. (2) Between Pick up and the successor's claim the brief still says `open`, so a
second click would start a second successor: a brief picked up here now counts as taken by the session
just started until a scan says otherwise. (3) Starts are shared per profile and folder, so a Pick up and a
New session in one folder at once would have become one start and lost the prompt: the prompt is now part
of that key.

### Critique Round 2

Contract. (1) A newer copy that says `closed` must hide an older `open` one, so copies are compared before
the status filter. (2) GitHub names do not depend on case: the repo key is compared in lower case. (3) A
checkout gives a brief today's file time, which would make an old brief look new: the age falls back to
`updated` when the file time is a later day. (4) The webview names the folders, so `handoff_read` reads
only `docs/handoffs/<name>.md` under one, with no path separators or `..` in the name, and the scan is
bounded in folders, files and bytes.

### Critique Round 3

Scope and use. (1) While the explorer is filtered, briefs that do not match are hidden like everything
else. (2) The rows take part in the arrow-key order and remember being folded, like the other sections.
(3) No new polling: rescans ride on the session index, the folder set and the window coming back. (4)
Kept out: writer changes, closing stale briefs, showing briefs without front matter.
