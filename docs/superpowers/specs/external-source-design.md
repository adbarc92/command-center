# External sources: how a program outside Vantage supplies sessions and work items — design

**Date:** 2026-12-06 · **Status:** proposed. Nothing here is decided; the owner decides, and every choice the
owner has to make is listed under Open questions with a recommendation. Written **ahead of its soft
dependencies**: the watched run (O2b) may still change the session model this contract maps onto, and the
session daemon spec (O4a) is being written in parallel and was not read for this; where the two must agree is
listed below. · **Roadmap:** O5 (work-graph node O5a; the build is O5b) · **Inputs:** how sessions are listed
today (`cockpit/ui/src-tauri/src/sessions.rs`, `cockpit/ui/src/lib/sessions/`), the graph parser and pane
(O11a–c), [`../../design/c5-node-session-link.md`](../../design/c5-node-session-link.md), the O6a note
[`../../research/2026-12-06-o6a-antigravity-session-history.md`](../../research/2026-12-06-o6a-antigravity-session-history.md),
decisions [0001-graph-view](../../decisions/0001-graph-view-three-pane-layout.md) and
[0008](../../decisions/0008-owner-approves-each-security-design.md).

## What the roadmap asks

"A documented way for a source outside this repository to supply sessions and work items to the app. The
adapter always lives on the other side, for example in the orchestrator." Three questions: what an external
item must carry to appear in the sidebar; how the app finds a source and how the operator turns one on or off;
whether the operator can act on an external item or only see it. The work graph adds: does this relate to the
graph file of O11? If fleet units (the engine's supervised runs, now in a private repository) are ever shown
again, they come this way too. The frame is the roadmap's: Vantage "shows work and lets the operator act on it.
It does not decide what work runs" (`docs/command-center-vision.md`).

## Words used here

- **Session source:** code in this repository that reads one agent tool's saved sessions, behind the
  `SessionSource` trait. Claude Code is the only one; Antigravity (O6) would be the second.
- **External source:** a program outside this repository that tells Vantage about its own sessions or work.
  The orchestrator is the first expected one.
- **Feed:** the one JSON file an external source writes for Vantage to read.
- **Item:** one entry in a feed: a session the source runs, or a piece of work it tracks.
- **Label:** the name the operator gives a source when adding it. Rows show the label, never the feed's own name.

## In short (proposal)

- **A source is a feed file the operator adds in Settings.** Vantage reads it, never writes it, never runs
  anything from it and opens no socket or port for it. A source the operator has not added does not exist.
- **The feed is versioned JSON** (`contract: "vantage.external-source"`, `version: 1`): a list of items, each
  with an id, a title, a status and when it last changed; optionally a folder, a one-line detail, a link to a
  Claude Code session the app already lists, a work-graph node and a web link.
- **One switch per source.** Off hides its items at once and stops reading the file.
- **Seeing, plus acting through Vantage's own paths only.** The operator can open or resume a session the app
  found itself, start a session in a workspace the operator added, open an http link. A source cannot define
  buttons, commands, arguments or callbacks.
- **Related to O11, not merged with it.** `docs/work-graph.json` stays the repository's plan; a feed is live,
  per-machine state. An item may name a graph node; the pane shows the item's status as a mark beside the
  node's own status.

## What exists today (checked in the code)

- **Sources.** `SessionSource` (`src-tauri/src/sessions.rs:257-273`) has one implementation,
  `ClaudeCodeSource` (`:280-288`); transcript and agent reads go to `only_source()`, hard-coded to
  `claude-code` (`:301-309`). A listed session is a `SessionSummary` built from a transcript (`:146-165`;
  the UI's copy `src/lib/sessions/types.ts:63-90`); `SourceId` is a plain string (`types.ts:36-37`).
- **Polling.** The UI scans sessions every 3 s (`store.svelte.ts:130`, `:1269`) and merges by `source` +
  `storeKey` + id (`:1293`); handoff briefs are scanned on a 30 s clock of their own (`:134`, `:2094`).
- **Status** is derived: from the agent's live process files where they exist (`src-tauri/src/live.rs:1-13`),
  else from the transcript (`src/lib/sessions/status.ts:67`). The sidebar sorts sessions into Waiting on you,
  Running and Idle (`attention.ts:205`, `explorer.ts:129`); handoffs have Ready to resume (`explorer.ts:60`).
- **Running something is always the operator's configuration.** A launch profile (`config.rs:73-85`) is a
  program and arguments the operator saved; resuming picks a profile whose `source` matches the session's
  (`args.ts:21-32`). A session id reaches the agent's command line, so ids are bounded and checked
  (`sessions.rs:83-84`, `live.rs:10-11`). Whether a session opens as a chat is `showsChat`
  (`store.svelte.ts:1108-1117`).
- **Untrusted paths and links.** Paths from files are walked first and refused if they lead to another computer
  (`src-tauri/src/reach.rs:1-7`, `walk` at `:80`), because Windows connects to a share as soon as a path on it
  is read and hands it the operator's credentials. The store keeps folders on other computers out of its own
  scans unless the operator chose them (`networkHost` and `#allowedHosts`, `store.svelte.ts:2056-2070`), and
  out of chats (`:1131`). Links open only as http, https or mailto (`external.rs:15`, command at `:44`).
- **Config.** `config.json` is written atomically and keeps fields an older build does not know
  (`config.rs:1-12`, `:46-48`); `config_set` saves whatever `AppConfig` the page sends (`:274-284`). The
  native pickers run in Rust (`pick_folder`, `:286-292`; `tauri-plugin-dialog`, `Cargo.toml:35`).
- **The graph.** The pane reads `docs/work-graph.json` of the repository the session in front runs in
  (`graph.rs:1-10`). A node may carry a `session` id (`src/lib/graph/parse.ts:32-36`), which selecting the node
  opens (`GraphPane.svelte:22-28`). The schema's node kind `external` (`parse.ts:8`) means work done outside the
  repository and is unrelated to external sources.

## How a source is found, and how its items arrive (options)

| | How the app finds it | How items arrive | Who can make a source appear | New attack surface |
|---|---|---|---|---|
| **A. Known folder** | Every `*.json` in a fixed per-user folder is offered in Settings, off until switched on | The app reads each file on a poll | Any program running as the user, as an offer | A file read |
| **B. Feed the operator adds (recommended)** | The operator picks a feed file in Settings; the app remembers it | The same | Only the operator | A file read |
| **C. Local socket** | The app listens on a named pipe or Unix socket; a source connects and announces itself | The source pushes | Any program that can reach it, unless authenticated | A listener: security-sensitive, and overlaps with O4 |

Not offered: running a command the source names and reading its output (an execution path), or polling an
HTTP address (a network path).

**Recommendation: B.** No listener, no execution, no new dependency; the same on Windows, macOS and Linux; and
a source exists only because the operator picked it. The feed can live wherever the source keeps its state, so
the source needs no knowledge of Vantage's folders, and each app identifier (daily copy, test build) chooses
its own sources. A known folder can be added later without changing the format (it would only offer sources).
Push matters little at a few changes a second at most; if O4 builds an authenticated local endpoint, a push
variant should use it rather than open a second one.

## The feed file (contract version 1)

One JSON file, UTF-8. A file over 1 MiB is refused, not cut. The source rewrites the whole file each time:
write a temporary file in the same folder, then rename it over the feed (as `config.rs:9-10` does). On
Windows the rename fails while another program holds the feed open without delete sharing, so a writer retries
it for a few seconds.

```json
{
  "contract": "vantage.external-source",
  "version": 1,
  "source": { "id": "orchestrator", "name": "Orchestrator" },
  "updatedAt": "2026-12-06T21:04:00Z",
  "items": [
    {
      "id": "run-17/O5a",
      "kind": "work",
      "title": "External-source contract: spec",
      "status": "waiting",
      "detail": "At gate: owner reads the spec",
      "updatedAt": "2026-12-06T21:03:12Z",
      "project": "E:/work/vantage",
      "session": { "source": "claude-code", "id": "1b9f0c2e-6a51-4d0e-9a4e-0d3c2f7e8a11" },
      "graph": { "repo": "vantage", "node": "O5a" },
      "link": "https://github.com/example/repo/pull/140"
    }
  ]
}
```

| Field | Req. | Rules | What Vantage does with it |
|---|---|---|---|
| `contract` | yes | exactly `vantage.external-source` | without it the file is not a feed |
| `version` | yes | integer; 1 here | see Versioning |
| `source.id`, `source.name` | yes | `a-z 0-9 - _`, ≤ 64; plain text, ≤ 60 | the name is the suggested label at Add; both shown in details only. Nothing is keyed on them |
| `updatedAt` | yes | RFC 3339 | "updated … ago" on the section |
| `items` | yes | array; the first 500 are read | the rest counted in Settings |
| `items[].id` | yes | 1–128 of `A-Z a-z 0-9 . _ : / -` | identity across reads; a repeated id: the first wins, the rest are skipped |
| `items[].kind` | yes | `session` or `work` (e.g. a fleet unit) | a small mark; any other value shows as `work` |
| `items[].title` | yes | plain text, ≤ 120 | the row's text |
| `items[].status` | yes | `working`, `waiting`, `idle`, `done`, `failed` | the row's glyph; `waiting` may reach Waiting on you. Any other value: a neutral glyph with the value as text, never Waiting on you |
| `items[].updatedAt` | yes | RFC 3339, within JavaScript's dates (`sessions.rs:86`) | sorting; a time ahead of now sorts as now, marked "time ahead" |
| `items[].detail` | no | plain text, ≤ 200 | the second line |
| `items[].project` | no | an absolute local folder | grouping; **New session here** (see Acting). Ignored when it names another computer |
| `items[].session` | no | `{ source, id }` | if the app's own scan lists that session: **Open session**, and the session's own status shown beside the item's |
| `items[].graph` | no | `{ repo, node }`; `repo` as the graph file's own top-level `repo` (this repository's is `vantage`) | a mark on that node when the graph the pane shows has that `repo` (see O11) |
| `items[].link` | no | http or https | **Open link** |

Text is plain: never Markdown or HTML, no images, nothing fetched; control characters are refused and unseen
characters shown as `format.ts:65` does. A required field that breaks its rule skips the item (counted in
Settings); an optional one is dropped and the item kept.

**Versioning.** Unknown fields and unknown values are tolerated (above), so a source may add them and keep
`version: 1`. A change that would mislead an older reader raises `version`. A feed whose version the reader
does not know shows "this source needs a newer Vantage" and no items; the reader never guesses. Two builds on
one machine may read one source, so a source moving to version 2 while older builds are in use writes one
feed per version (`feed.v1.json`, `feed.v2.json`). A feed that cannot be read (missing, not a feed, too large,
half written) shows its problem in Settings and keeps its last good items for 30 s, to cover a rewrite.

**Not in version 1:** transcripts or messages, parent/child items, cost or tokens, icons, actions.

## What the operator sees and switches

- **A section per source** in the sidebar, titled with the label and item count, collapsible like the others.
  Items are grouped by `project` folder (items without one under "No folder", last), newest first; `done` items
  older than a day fold under "Older". Proposal: under Ready to resume, above the folders.
- **Items stay in their own rows.** In version 1 an item never writes on the operator's own session rows, even
  when it links one: session ids and their folders are both readable from transcript paths, so any feed could
  otherwise put "waiting: run X to continue" on a real session's row. An item's status is the feed's; a
  linked item also shows its session's own status beside it ("At gate · session idle").
- **Waiting on you** takes a `waiting` item as its own row, marked with the label, if the source's **Ask for
  my attention** switch is on (question 3). A linked item is left out there only when its session is itself
  already waiting, so nothing is counted twice. Clicking an item's row opens its Details. The tray count is the
  waiting sessions plus, per source, at most 1. Defaults an implementer may tune: at most 5 item rows per
  source in Waiting on you, a 5 s read, 30 s last-good items.
- **Details** show every field, the label, the feed's own `source` fields, path and time.
- **Settings → External sources:** each source's label, path, switches, last read, and any problem.
- **Add source…** opens a file picker from Rust (see Mechanism). The picked path is walked with `reach`; a
  feed that leads to another computer is refused. The app reads it once and suggests its `source.name` as the
  label. Sources are stored by Rust alone in a file of their own beside `config.json`, `external-sources.json`,
  as `[{ key, path, label, enabled, attention }]` (see Mechanism for why not in `config.json`); `key` is made by
  the app, and items' `source` is `ext:<key>`, so nothing depends on what the feed claims. A path already added
  (compared as folders are, by `projectKey`, `format.ts:20`) is refused. New sources start on (question 4).
- **Off** hides the items from every section, the tray and the graph at once, drops the last-good copy, and
  stops reading. **Remove** deletes the entry; the app never stored the items.

## Can the operator act on an item?

1. **See only.** Rows, details, Open link.
2. **Act through Vantage's own paths (recommended).** Only what the app already does, with inputs it already
   trusts:
   - **Open session / Resume** when `session` names a session the app's scan found. The id that reaches a
     command line is the scan's, not the feed's; the operator's own profile resumes it (`args.ts:21-32`), as a
     chat or a terminal exactly as from its own row.
   - **New session here** only when `project` is a workspace the operator added (`AppConfig.workspaces`),
     compared by `projectKey`; not merely the folder of some listed session, since a source can run a session
     in a folder of its choosing and so make it listed. The New session dialog opens with that
     folder filled in; nothing starts until the operator confirms. A folder only the feed names is not
     offered: an agent started there would load whatever that folder holds (`CLAUDE.md`, hooks, MCP servers),
     so the feed would choose what runs.
   - **Open link** through `open_external`.
3. **Actions the source defines** ("Approve", "Retry", "Stop"), carried back by an answer file the source
   reads, an address the app calls, or a command it runs. Each lets a third party's program turn the
   operator's click into an effect the app cannot see: security-sensitive.

**Recommendation: 2.** It lets the orchestrator's work be *reached* from Vantage (the operator sees "waiting
at gate", clicks, and is in the node's session) without Vantage *steering* the orchestrator. If answering
gates from Vantage is wanted later, the narrowest form is an answer file written only on the operator's press,
in its own spec (question 2).

## Trust: what a source can make Vantage do

A feed is third-party input: possibly written by a program trusted less than Vantage, or by an agent misled
by what it read. Under the recommendation, a source can put bounded plain text in its own section, ask for a
little attention (behind a switch, within the caps), and name a folder, a session, a node and a link, none of
which is used without the operator's click and each of which goes through a rule the app already has.

It cannot: run a program or choose arguments; make the app read, scan or start anything in a folder it names
(item folders never enter the handoff scan or the graph read); reach the network or another computer; listen;
write anything; add, enable or relabel itself; touch another source or the operator's session rows. One limit:
whoever writes the feed's folder can replace the feed with a link to another local file the operator can read.
The reader walks the path at every read and, after opening, checks where the open file really is (Windows
`GetFinalPathNameByHandle`, macOS `F_GETPATH`, Linux `/proc/self/fd`), refusing one that leads elsewhere or to
another computer; and nothing of an unreadable file is ever shown or echoed in an error, only "not a feed".

The page cannot add or change a feed path (see Mechanism). That is defence in depth, not a boundary: a
compromised page can already save launch profiles, programs included, through `config_set`
(`config.rs:274-284`). Checking profiles there is separate work, not O5's. Likewise a program running as the
operator could already edit `config.json`, so a feed gives such a program no new power; the rules matter for
the less trusted writer. Any later change that lets a source run code, reach the network, listen, or receive
the operator's decisions is security-sensitive. Decision 0008 names only O4, O9 and R; whether O5 joins that
list is question 8.

## How it relates to the work graph (O11)

**Separate formats, one link.** `docs/work-graph.json` is the repository's plan: checked in, edited by the
owner and by graph refreshes, never by agents working a node (constraint K8). A feed is one machine's live
state. Folding either into the other would put live state in git or plan structure in a per-machine file.

An item's `graph` names a repository the way the graph file names itself (its top-level `repo`, `parse.ts`
`Graph.repo`) and a node. When the graph the pane already shows has that `repo` and that node, the node gets a
mark **beside** its own status: the item's status in its own words, with the label and detail on hover. No
path is compared, so an item whose session runs in a separate worktree (as project mode's do, in
`vantage-wt/<node>`) still marks the node, and nothing is walked or read for it. The file's statuses
(`parse.ts:9`) and the state rules (`state.ts`) are unchanged and not mapped onto the feed's. Several items on
one node: one mark per source, the newest `updatedAt` within a source, all of them in the hover. Selecting the
node opens the newest linked session when the node names none; the node's own `session` field wins, because
the owner wrote it. This is an alternative to C5's option B (an app-kept node-to-session list): the
orchestrator already keeps node status in a run log outside git (project-mode design A4), and publishing it as
a feed shows it without anyone editing the graph file. If project mode moves into Vantage (O14b), the
orchestrator stops being external (question 5).

## Where this must agree with O4a (the session daemon)

1. **One local endpoint at most.** A later push transport for feeds uses O4's authenticated endpoint, if O4
   builds one, rather than opening another. Version 1 opens none.
2. **Who reads feeds.** The app. If notifications for external items should fire while only the daemon runs,
   reading moves to the daemon.
3. **Daemon sessions are not external**; an item's `session` link resolves to them like any listed session.
4. **Programs that start sessions through the daemon** would be orchestration through Vantage: O4's
   access-control question (decision 0008), not this contract's.

## How it relates to other items

- **O6.** O6 adds session sources inside this repository; O5 lets programs outside it show their work. O6a asks
  that transcript and agent reads name their source instead of `only_source()`; O5 needs that only if a later
  version carries transcripts.
- **C8.** External `waiting` items use the same notification event as sessions, with the label, under the same
  switch and caps.
- **O2b.** If the watched run changes how sessions are listed or how status is shown, the sidebar part of this
  spec is revisited before O5b; the feed format need not change.

## Mechanism (O5b)

1. **Rust** (`external_sources.rs`, commands registered in `lib.rs`, constraint K2):
   - The sources live in `external-sources.json` in the app's config folder, written only by these commands,
     atomically as `config.rs` writes. Not in `config.json`: the page owns that file (only `appConfig` reads
     and writes it, `src/lib/config.svelte.ts:1-5`, and it saves its whole copy), so an entry Rust added there
     would be dropped by the page's next save.
   - `external_source_add {} -> ExternalSourceEntry | null` opens the file picker itself, walks and reads the
     picked file, and saves the new entry. The page never supplies a feed path.
   - `external_source_set { key, label?, enabled?, attention? }` and `external_source_remove { key }`;
     `external_sources_list {}`.
   - `external_sources_read {} -> ExternalFeed[]` reads the enabled entries: walk, open, check the open file's
     final path, size check, read, parse, validate. A feed is rewritten whole, so a same-size change in the same
     second (`working` → `waiting`) is likely and coarse file times would hide it: the file is read every time
     and parsing is skipped only when the bytes are unchanged. Never writes the feed.
2. **Store:** reads on its own clock, keeps last-good items per feed, and adds an item row kind (key
   `x:<key>/<itemId>`, beside the sessions' `s:<id>`) to the source sections and Waiting on you (whose
   `buildSections`, `attention.ts:205`, takes sessions only today); adds the capped item count to the tray
   count; feeds the graph marks. Item folders are kept out of `#handoffFolders` and the graph read.
3. **UI:** the item rows, details, Settings → External sources.
4. **Docs:** `docs/external-sources.md` for authors of sources, with a fixture feed and the rules above.

## Edge cases

- **Feed missing** (not written yet, or removed): "file not found" in Settings, no items, nothing elsewhere.
- **The source stops, its feed stays:** `working` items look alive; the section's "updated *n* ago" is the only
  hint in version 1 (question 6).
- **An item links a session the app does not list** (not scanned yet, another tool): no **Open session**.
- **`project` names a folder the operator never added:** grouping only; it is not added to the operator's list.

## How to test it

- **Rust:** fixture feeds: valid; each required field missing; unknown fields and values kept; unknown
  version; over 1 MiB refused; over 500 items; repeated ids; bad ids, control characters, bad and future
  times; a feed path through a link to another computer refused (as the `handoffs.rs` tests do); a same-size
  rewrite seen; a feed replaced by a link to another file refused after open; the read command reads only
  saved, enabled entries; the page's `config_set` leaves `external-sources.json` alone.
- **Store (vitest, `testkit.ts`):** items under the label; Off clears them everywhere at once; a `waiting`
  item reaches Waiting on you only with the switch on and within the caps, and a linked one not when its
  session is already waiting; the tray count adds at most 1 per source; no item annotates a session's row;
  New session here only for added workspaces; the graph mark matches by `repo` and node, sits beside the
  file's status, one per source, and a node's own `session` wins; resume uses the scan's id.
- **A view test** for the section and Settings, and O5b's done-when: a fixture source outside the app (a script
  writing a feed to a temporary folder) appears in the sidebar and can be turned off, on the hidden desktop.

## Open questions for the owner

1. **How does Vantage find a source?** Recommend: **B**, you add a feed file in Settings; no known folder and
   no socket for now.
2. **Can you act on an external item?** Recommend: through Vantage's own paths only (open or resume a session
   the app lists, start a session in a workspace you added, open its link). No actions defined by the source. If
   you later want to answer the orchestrator's gates from Vantage: a separate spec, limited to an answer file;
   calling an address or running a command not offered.
3. **May a source reach Waiting on you and the tray count?** Recommend: yes, through a per-source **Ask for my
   attention** switch, on by default since adding a source is your own act, capped per source. Off by default
   is safer against a noisy source and is one more switch to find before the orchestrator's gates show.
4. **Does a new source start on?** Recommend: yes, because only you can add one.
5. **Relation to the graph (O11).** Recommend: keep the feed and `docs/work-graph.json` separate; an item may
   name a node, and the pane shows its live status beside the node's own; the node's `session` field wins. If
   project mode moves into Vantage (O14b), revisit who the contract is for.
6. **Old feeds.** Recommend: only "updated *n* ago" in version 1; decide on automatic "stale" marking after a
   source has been used for a while.
7. **Transcripts, and notes on your own session rows.** Recommend: neither in version 1. A source whose
   sessions are Claude Code sessions links them; one with its own format becomes a session source (O6).
8. **Does decision 0008 cover O5?** Recommend: yes, add it: any O5 change that lets a source run code, reach
   the network, listen, or receive your decisions waits for your approval of its spec. Version 1 as proposed
   does none of these.

## Design Critique Log

Three independent reviewers, each reading the code, the context documents and the revision before theirs.

### Critique Round 1

Ten findings, all addressed. A feed could write on any session row by naming its id: row notes limited to the
item's own folder (removed altogether in round 2). The feed named itself, so the trust label meant nothing,
and "the second" of two same-id feeds was undefined: the operator's label, frozen at Add, and an app-made key.
Feed status painted over the owner's graph status with no mapping: a mark beside it, no mapping. The read
command took paths from the page: it reads the saved config. `reach` needs a home: `walk` with none; graph
matching lexical. An `(mtime, size)` cache misses same-size rewrites: read every time; writers retry the rename
on Windows. Versioning gaps (unknown values, two builds, last-good duration, future times): all specified. The
attention cap was not a cap: per-source row and tray limits. Decision 0008 was stretched and K5 misquoted:
extending 0008 became question 8, the `reach` rationale replaced K5. Smaller: fleet units, the dialog plugin,
citations corrected.

### Critique Round 2

Nine findings, all addressed. "No paths from the page" was false (`external_source_check { path }` and
`config_set` saving any config): the picker runs in Rust and the page cannot change saved paths (moved out of
`config.json` in round 3). `project` could lead to running code (an agent started in a folder the feed chose)
or to a share: New session here only for the operator's own folders, network folders ignored, item folders kept
out of the handoff and graph reads. The row-note guard protected little (folders are readable from transcript
paths): no notes on the operator's rows in version 1. A linked item could sit in Waiting on you while its
session ran: linked items took the session's status and added nothing there (revised in round 3). "Cut at 1
MiB": refused instead. Missing rules (repeated ids, no folder, duplicate paths, Off clearing the cache): added.
"Fills C5's option B": now "an alternative to". Caps, timings and placement are named as tunable defaults or
proposals; the owner smoke step not in O5b's `verify` was removed. Length: cut from 412 lines.

### Critique Round 3

Eight findings, all addressed. Linked items took their session's status and never reached Waiting on you,
which hid the main case (an orchestrator node waiting at a gate): an item keeps the feed's status, shows the
session's beside it, and is left out of Waiting on you only when its session is already waiting. Graph marks
matched by folder, and project mode's worktrees sit outside the repository: `graph` now names the repository as
the graph file's own `repo` field does, with no path compared. Rust writing `config.json` would be undone by the
page, which owns that file and saves its whole copy: sources move to `external-sources.json`, written only by
Rust commands. "A compromised page cannot..." overstated the gain while `config_set` saves any launch profile:
said so, as a known limit outside O5. "Folders of listed sessions" let a source make its own folder count as
the operator's: New session here only for added workspaces. No row kind for items in Waiting on you or the
tray: an item row kind, Details on click, the tray count defined. "Reads no file but its feed" was false (the
feed can be replaced by a link): the open file's final path is checked, and nothing of a non-feed is shown.
Several items on one node: one mark per source, newest first, all in the hover.
