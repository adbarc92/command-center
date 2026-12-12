---
type: spec
status: built
updated: 2026-12-06
---

# Session daemon: who owns the terminals, how the app reconnects, who may connect — design

**Date:** 2026-12-06 · **Status:** built (approved 2026-12-06 in decision 0012, gate G-O4; O4b implemented in PR #156).
Written ahead of its soft dependencies: the watched run (O2b) has not happened and notifications (C8) come
first in the build order, so details may move after them. "Who may connect" is security-sensitive: the owner
approves this spec (gate G-O4, [decision 0008](../../decisions/0008-owner-approves-each-security-design.md))
before any build, and a merge review does not stand in for that. · **Roadmap:** O4 (work-graph node O4a; O4b
builds it) · **Keeps the interfaces of:** steering ([`2026-12-06-steering-mid-turn-design.md`](2026-12-06-steering-mid-turn-design.md),
unchanged; held items are added on top by O4b) and spawning into tabs ([`2026-12-06-spawn-sessions-into-tabs-design.md`](2026-12-06-spawn-sessions-into-tabs-design.md)).

## Words used here

- **The daemon:** the background process proposed here. It owns the terminals and the chat helper, and
  nothing else. It has no visible window.
- **The app:** Vantage's window process (Tauri), as today.
- **Client:** a process connected to the daemon. In this design the only client is the app.
- **Build id:** a hash of the daemon's executable and the chat helper's files as shipped, written to a
  manifest beside the app once bundling and any signing are done. Two different builds never share one, even
  when both say version 0.1.0 (the daily copy rebuilds without changing the version).
- **Endpoint:** the local address the daemon listens on: a named pipe on Windows, a Unix socket elsewhere. A
  Unix socket cannot be reached from the network. A Windows named pipe can, by default, over file sharing
  (SMB); the pipe here is set up to refuse that (check 2 under "Who may connect").
- **Login session:** one logon of a user. On Windows the same user can have two at once (the console and a
  remote desktop).
- **SID, DACL, integrity level:** on Windows, a user's identity, the list of who may open an object, and the
  privilege level a process runs at (an elevated program is "high", an ordinary one "medium").
  **Peer check:** asking the operating system which user is on the other end of a pipe or socket.

## In short (proposal)

- **A small separate program owns the terminals and the chats**, started by the app when it first starts a
  session. It runs as the operator, one per user (on Windows, one per login session). It is not an OS
  service and does not start at login. It exits on its own once nothing runs in it and no app is connected.
- **The app reconnects the way a reloaded page does today**: list the terminals and chats, take a snapshot of
  each, then follow the live output from where the snapshot ends. The protocol is today's Tauri commands and
  events, carried over a pipe or socket, with a few additions listed below.
- **Only the same user on the same machine may connect** (on Windows also: the same privilege level and the
  same login session): an endpoint the operating system closes to everyone else, a peer check at both ends,
  and a secret token in a file only that user can read. No network port, no HTTP. One client at a time, with
  the app's full powers. No other kinds of client until Remote Control (R) has its own spec. **Needs the
  owner's approval** (question 2 is the whole proposal in one place).
- **Updates do not end sessions.** The daemon runs from its own copy, so the installer or the daily build can
  replace the app. A daemon from an older build carries on as the one daemon until its sessions end; there are
  never two side by side in the first release (question 5).
- **Quit no longer ends sessions**, and says so: sessions keep running with no window until the owner
  reopens Vantage and ends them, or logs off (question 3).
- **It is not an engine.** It runs only what the app asks it to start, and never restarts, schedules or
  queues anything. The fleet engine removed on 2026-11-29 does not come back through it.

## What happens today (checked in the code)

- **The app's own process owns every terminal.** `PtyHost` is created in the app and managed by Tauri
  (`cockpit/ui/src-tauri/src/lib.rs:134`, `src-tauri/src/pty/mod.rs:383-388`). Each pty has four threads
  and a 1 MiB replay ring (`pty/mod.rs:1-20`, `:45`); ConPTY on Windows, openpty elsewhere
  (`src-tauri/Cargo.toml`, `portable-pty`). A pty's environment is the app process's own, plus a few
  variables (`pty/mod.rs:719-804`).
- **The app's own process owns the chat helper.** The Node helper (`cockpit/ui/agent-host/`) is started by
  the app in an anonymous kill-on-close Job Object, so it and everything under it (the `claude` CLI, MCP
  servers, shells) ends with the app, a hard kill included (`src-tauri/src/agent_host/mod.rs:1-6`,
  `agent_host/job.rs:1-7`). `node` is found on the app's PATH when the helper starts
  (`agent_host/mod.rs:243-256`). The helper speaks NDJSON on its stdin and stdout
  (`agent_host/protocol.rs:1-3`) and exits when its stdin closes (`agent-host/src/main.ts:144-146`). Chat runs
  on Windows only for now (`agent_host/mod.rs:192-201`). The chats' state that a reloaded page needs
  (sequence number, status, mode, pending cards) is kept in Rust by `Channels`
  (`agent_host/channels.rs:1-17`, `:155-164`).
- **Quitting ends everything.** On the first exit request the app ends every terminal's process tree and
  gives the helper `QUIT_GRACE` (2.5 s) to close its chats (`lib.rs:219-244`, `agent_host/commands.rs:18`).
  Exits that skip that path, such as macOS ending the app, end them too (`lib.rs:61-78`). The tray's menu says
  so: "Quit (ends N live sessions)" (`tray.rs:58-59`).
- **Closing the window does not end them**: while sessions are live the window hides behind a tray icon, or on
  Linux the operator is asked (`tray.rs:1-15`, `lib.rs:140`). So the window is not the problem; the app's
  process is.
- **A crash ends them as well.** The chats end by the job. On macOS and Linux the terminals get the SIGHUP the
  kernel sends when the app dies (`pty/mod.rs:1246-1252`). On Windows the pseudoconsoles close with the app's
  handles; that this ends the CLIs in them is expected, not tested here.
- **Updates end them.** The daily copy's `build` says "Quit the daily copy first"
  (`scripts/vantage-daily.md:13`). The updater plugin is registered but nothing uses it yet
  (`lib.rs:191`, `docs/release/signing-and-updates.md:107`).
- **A reloaded page already reconnects, in part.** It lists the terminals (`pty_list`) and adopts them
  (`cockpit/ui/src/lib/sessions/store.svelte.ts:1203`, `:1543`), replays each one's snapshot and goes on from
  the snapshot's end offset (`store.svelte.ts:1606-1625`; offsets on every `pty://data` chunk,
  `pty/mod.rs:112-117`), and takes the chats back with `chats_list` and `chat_attach`
  (`store.svelte.ts:2034-2047`, `agent_host/channels.rs:741`). It does **not** handle gaps: a terminal chunk
  that starts past what it has seen is written straight after it (`store.svelte.ts:1503-1508`), and a chat
  event is applied if its `seq` is above the last one, with no check for a missing one
  (`src/lib/sessions/chat.svelte.ts:185-186`). What a quit loses that a reload keeps is what the page keeps in
  `sessionStorage` about each terminal (`store.svelte.ts:155`, `:451-480`). The tab layout itself is in
  `config.ui.sessions` and survives (`store.svelte.ts:197-212`).
- **The seams exist.** Terminal output goes to a `PtyEvents` sink that is the app in production and a
  channel in tests (`pty/mod.rs:131-138`, `:142`). `Channels` is given its helper (`Spawn`, `HelperLink`)
  and its UI (`Emit`) as functions (`agent_host/channels.rs:46-58`). Which sessions are "ours" comes from
  both hosts' pids (`live.rs:362-371`).

## History: the removed fleet engine

The repository had a daemon before: `fleetd`, the fleet engine, a job runner that drove Claude Code in
containers. It ran as a Tauri sidecar the app spawned, health-checked and restarted
(`docs/handoff/2026-06-10-launch-swarm-handoff.md:73`), and was removed on 2026-11-29 because orchestration
belongs to a separate project (`docs/command-center-vision.md:94-111`). Three lessons carry over:

1. **Its loopback HTTP API accepted work unauthenticated** (`docs/handoff/handoff-2026-07-06-p4-watched-run.md:84-86`);
   making it safe was "a daemon-wide loopback-auth migration". So: no TCP port at all here.
2. **A running sidecar locked its own executable**, and builds failed to overwrite it
   (`docs/STATUS.md:466-470`). So: the daemon runs from its own copy, never from the install folder.
3. **It grew into an engine.** This daemon holds processes the app asked for and does nothing on its own.

## Options for the daemon's shape

| | A. The app in headless mode | **B. A small separate program** (recommended) | C. An OS-registered user service |
|---|---|---|---|
| What runs | `Vantage --sessions-daemon`, the same executable with no window | `vantage-sessiond`, a Rust program without Tauri or a web view, shipped beside the app | B's program, registered with the OS: a logon task on Windows, a launchd agent on macOS, a systemd user unit on Linux |
| Started by | the app, on demand | the app, on demand | the OS, at login, and restarted if it dies |
| Artifacts | one | two to build, and to sign once signing is set up (today it is not: `signingIdentity` is null, `tauri.conf.json:44`) | two, plus per-OS registration in every installer |
| What it loads | the web view's libraries (WebView2, WebKitGTK) even though it shows nothing | only what a terminal host needs | as B |
| Daily copy, AppImage | work | work | have no install step to register with; need their own path |
| Survives an app crash | yes | yes | yes, and a daemon crash too (restarted, though its sessions are gone) |

**Recommendation: B.** The process that holds live sessions should be small and should not load a web view;
both point away from A. C buys restart-after-crash, which does not bring the sessions back, at the price of
three installers' worth of registration and a process that runs when nothing is open. B keeps the app in
charge: no sessions, no daemon.

Considered and not proposed: **tmux, screen or dtach** (no Windows, which is the platform the owner works
on); **handing terminals over between daemons** (Unix can pass file descriptors, but a Windows
pseudoconsole cannot be moved to another process); **restore instead of survive** (on restart, resume every
session that was hosted, `claude --resume`): running turns and commands would still be killed, so it does
not meet O4, but it is kept below as the answer to a daemon crash. (B is the narrow, one-machine,
one-client form of the roadmap's references, Herdr's server and Orca's `orca serve`.)

## Who owns what (with B)

**The daemon owns:** every terminal (`PtyHost` and its threads, unchanged), the chat helper and its
kill-on-close job, and `Channels` with its cards, sequence numbers and status (`agent_host/channels.rs`,
`requests.rs`, `convert.rs`, `protocol.rs`, `framing.rs`, `job.rs`). These move into a library crate with no
Tauri in it, which the daemon uses (and the app too, for hosting in-process). `TauriEvents` and the Tauri
commands stay in the app.

**The app keeps:** the window, the session index and transcripts, config, the tray, notifications (C8),
editor, changes, handoffs, the graph, the network-folder check before a start (`reach.rs`), and `live.rs`,
which asks the daemon for its pids. Each Tauri command for terminals and chats becomes a call to the daemon.
The page's existing commands keep their shapes (`cockpit/ui/src/lib/sessions/types.ts:12-34`); it gains
what is listed under "Additions to the page's contract".

**Either the daemon or the app hosts, never both.** At start the app decides once: it uses the daemon, or it
hosts sessions itself (as today) for a reason it shows. It never splits sessions between two hosts, so no
command needs routing.

**One daemon per user and app identifier; on Windows, per login session too.** Its files are in
`<data>/sessiond/<login>/`, where `<data>` is the app's local data folder (named by the app identifier) and
`<login>` the Windows session id, or `user` on macOS and Linux, where a second login of the same user (SSH,
VNC) shares the one daemon. A lock file there (`LockFileEx` on Windows, `flock` elsewhere), in a folder only
the user can write to, keeps two from starting; the loser connects to the winner. Not a named mutex: its name
would be predictable, and another user in the same login session (`runas`) could create it first and keep the
daemon from ever starting. The test build (`com.vantage.chattest`) has its own `<data>`, so it never meets
the daily copy's daemon.

**Starting it.** On start the app reads `<data>/sessiond/<login>/endpoint.json` and connects if a daemon is
there; it starts one only when it first starts a session. To start one it copies the daemon and the helper
folder into `<data>/sessiond/builds/<build id>/`, checking each file against the manifest that bundling wrote
beside the app (after signing, so signing cannot break the check). A folder whose files do not match its
manifest is not used: it is deleted when nothing runs from it, and otherwise the app hosts sessions itself and
logs why. The copy is large: the helper folder carries the Agent SDK's native `claude` binary for the platform
(`cockpit/ui/agent-host/package-lock.json:43-134`), hundreds of MB. Files whose hash matches the previous
build's copy are linked or copied from there, so a daily rebuild copies only what changed, once, at its first
session. Then the app starts the copy detached:

- **Windows:** the daemon is a GUI-subsystem program with no console, started with `DETACHED_PROCESS |
  CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB`, so it is not in a job the app may be in. Node's
  launchers put children in jobs that allow leaving (`agent_host/job.rs:4-7`); a launcher whose job forbids
  it would take the daemon down with the app, and the app detects that (failure modes). The daemon makes one
  hidden top-level window, never shown, only so that Windows tells it of a logoff or shutdown
  (`WM_QUERYENDSESSION`, `WM_ENDSESSION`); without one it would be ended with no warning.
- **macOS:** `posix_spawn` with a new session (`setsid`), so it gets no SIGHUP from the app's side. Quitting
  an app on macOS does not end its children. Logging out is expected to end them (launchd ends the user's
  processes); not verified here, and probed below.
- **Linux:** under `systemd --user` when there is one, in a transient scope of its own (`systemd-run --user
  --scope`), so it is not in the desktop's scope for the app, and its own exit kills nothing it leaves behind
  on purpose (a `tmux` server, a `nohup` job; `pty/mod.rs:1246-1252`); otherwise double fork and `setsid`.
  The copy matters most here: an AppImage's files vanish when the app exits.

**Never elevated.** If the app runs elevated (Windows administrator token) or as root, it starts no daemon and
connects to none; it hosts sessions itself, as today, with the warning line. Otherwise an ordinary program of
the same user could drive an elevated daemon (see "Who may connect").

**Ending it.** It exits after one minute with no client and nothing live: no terminal whose process runs, no
chat whose process runs, no pending card, no unread message, no background task. A chat the idle close has
shut (20 minutes, `agent_host/channels.rs:16-17`, `:33`) has no process and does not count; when the daemon
exits, the next app opens that chat again on its next send, resuming its session, as after a quit today.
Requeued texts and held reports of chats with no process do not keep the daemon alive: at exit it writes them
to `<data>/sessiond/<login>/held.json` (see "Held items").

**At logoff and shutdown** the daemon ends its sessions as the app's quit does today (SIGHUP or the process
tree, then the chats' grace), within what the system allows. Windows tells it through the hidden window;
macOS is expected to end it with the login session (probed); on Linux logind may leave a user's processes running after logout
(`KillUserProcesses=no` is a common default), so the daemon watches the user's state in logind and ends its
sessions when the user's last login session has ended, so that no agent runs on with nobody logged in.

**Its environment** is the one it started with, which can be stale an hour later, and under `systemd-run` it
is the user manager's, not the desktop's. So the app sends its whole environment with each terminal start and
with each chat open, and the `node` path it would use; the daemon uses those, not its own, for that terminal
and for the next helper it starts (today `pty/mod.rs:719-804` and `agent_host/mod.rs:243-256` take the host
process's).

## How the app reconnects

**Transport.** One stream per client: a named pipe on Windows, a Unix socket elsewhere. NDJSON, one object per
line, as the helper protocol is (`agent_host/protocol.rs:1-3`); terminal bytes base64, as `pty://data` is
today. `endpoint.json` holds the daemon's pid, build id, protocol range and endpoint name.

**Handshake.**

1. App: `hello { protocol: {min, max}, buildId, token }`.
2. Daemon: `welcome { protocol, buildId, pid, startedAtMs, capabilities }`, or `refused { reason }` and close.
3. **One client at a time.** While a client is connected, a new `hello` is refused. The single-instance plugin
   (`lib.rs:117-121`) already sends a second launch to the running app, so a second client means something
   is wrong (on Linux the plugin is skipped when the session bus address is malformed, `lib.rs:81-87`). A
   refused app shows "Vantage is already open" and starts no sessions; it does not host them itself. A hung
   app has to be ended by the operator; that is then the app-crash case, and the next start connects.

**Catching up**, the steps a reloaded page takes, now across the process line:

4. `list` returns every terminal (`PtyInfo` as today, plus its note) and every chat (`ChatListing`), and the
   pids `live.rs` needs.
5. Per terminal: `attach { ptyId }` answers in one step with the ring, its end offset, whether the process is
   alive and its exit code, and from then on sends that terminal's `data` (with offsets) and its `exit`. One
   step, so an exit or output cannot fall between a snapshot and a subscription.
6. Per chat: `chatAttach` returns `ChatSnapshot` (`seq`, status, mode, pending cards, unread and requeued
   messages); events follow with their `seq`. The conversation itself comes from the transcript, as after a
   reload.
7. Then the app's ordinary commands (`spawn`, `write`, `resize`, `kill`, `forget`; `open`, `send`,
   `interrupt`, `setMode`, `setModel`, `answer`, `query`, `close`), one to one with today's Tauri commands
   (`lib.rs:148-181`).

**Two lanes, so nothing that matters is dropped.** Replies, chat events, cards and `ping` go in a control lane
that is never dropped and is written before terminal data. Terminal data has a budget per terminal (1 MiB
queued per client). A terminal over its budget gets `resync { ptyId }` and no more data until the app
attaches it again. If the control lane itself backs up (8 MiB), the daemon closes the connection, and the app
reconnects and catches up from the start; `Channels` never waits on a client.

**The note.** `setNote { ptyId, note }` keeps, for each terminal, what the page keeps in `sessionStorage`
today, and nothing else: `sessionId`, `title`, `plain`, `left` (`store.svelte.ts:466-480`) and the last size
(`cols`, `rows`; `store.svelte.ts:451-460`). At most 4 KiB, given back by `list`. Without it a restarted app
would show a terminal whose session id changed after `/clear` under its old id.

**Held items.** Texts steering requeues (below) and reports from spawned children wait in the daemon while no
app takes them. On connect the app asks for them (`heldTake`) and confirms each once it has put it in place
(`heldAck`); only then are they dropped. If the daemon exits first, they are in `held.json`, which the next app
reads at start, applies, and deletes.

**While no app is connected**, terminals keep running and their output goes on into the ring (the last 1 MiB
of each is what the next app sees, as after a reload). Chats keep going; a card waits, and the turn with it,
as a card does today when its tab is closed. Nothing tells the operator meanwhile (question 6). Exited
terminals stay listed with their exit code until the app forgets them (at most 32; older ones dropped).

### Additions to the page's contract

`types.ts` and `api.ts` gain, and O4b builds and tests:

- **A gap means catching up.** On `resync`, or a terminal chunk whose offset is past what the page has seen,
  the page attaches that terminal again instead of writing past the gap (a change to `#deliverNew`,
  `store.svelte.ts:1503`). On a reconnect, each chat attaches again (`chat.svelte.ts:185` keeps its rule).
- `pty_set_note` and the note on `PtyInfo`.
- A `host://state` event: connected; disconnected (daemon stopped, or connection closed for backlog); older
  build (and what it cannot do); in-process (and why).
- `held_take` and `held_ack` (held items above; what O4b adds to steering, below).
- `sessions_end_all`, behind **End sessions and quit**, and `host_restart`, behind **Restart session host**:
  it sends `shutdown { endSessions: true }`, waits for the old daemon to release its lock, then starts the new
  one.

## Who may connect (needs the owner's approval, decision 0008)

**What is at stake.** Whoever can connect can start any program and type into agent sessions that run with
the operator's credentials, some in `auto` mode. That is the same as running code as the operator.

| | Windows | macOS | Linux |
|---|---|---|---|
| Other users of the machine | kept out | kept out | kept out |
| The network, web pages | kept out (no TCP port; remote pipe clients refused) | kept out (no port) | kept out (no port) |
| The same user's other login session (remote desktop, SSH, VNC) | kept out | **can connect** | **can connect** |
| The same user's programs at a lower integrity level | kept out | no such levels | no such levels |
| The same user's sandboxed apps | kept out if low integrity or AppContainer | kept out if the sandbox hides the user's temporary folder (the App Sandbox does; probed) | kept out if the sandbox hides `$XDG_RUNTIME_DIR` (Flatpak and Snap do by default; probed) |
| Any other program of the same user | **can connect** | **can connect** | **can connect** |

**Why the last row cannot be closed.** A program running as the same user at the same level can already run
`claude`, read the transcripts and change the files; no local design keeps it out, and this one does not
pretend to. On macOS it gains one thing by connecting: the daemon and its sessions hold Vantage's privacy
grants (files and folders the owner allowed).

**What the copy gives up.** Inside the app bundle (or Program Files on Windows) the daemon's files are
protected from change by other programs: macOS guards the bundle, and the installer's folder needs an
administrator to write. The copy under `<data>` has no such protection: any program of the same user can
change it. The hashes are checked only when the copy is made; at each start check 3 checks the daemon's
path, not its contents; and the helper's JavaScript is loaded later from the same writable folder. So a
program of the same user could change the copy and have its code run inside the daemon. That is the last row
of the table again (it could as well change the operator's shell profile), not a new way in for anyone else,
but it is a protection the installed app has and the copy does not. Checking the hashes at every start would
narrow it only for the moment of the check, at the cost of reading hundreds of MB each time; not proposed.

**The checks, all of them required:**

1. **No TCP, no HTTP.** A pipe or a socket only.
2. **The endpoint is closed by the operating system.**
   - *Windows:* named pipes can be opened over the network (SMB) unless refused, so the pipe is created with
     `PIPE_REJECT_REMOTE_CLIENTS` (required) and its DACL denies the NETWORK SID (S-1-5-2) explicitly, then
     grants only the current user's SID. Its name is random, made at each start and written only to
     `endpoint.json` in the user's own folder, so another user cannot guess it and create it first. It is
     created with `FILE_FLAG_FIRST_PIPE_INSTANCE` and a mandatory label at the daemon's integrity level that
     forbids lower levels from writing. The daemon always keeps one instance listening, so the name is never
     free for someone else to take.
   - *macOS and Linux:* the socket is in a folder of the user's with mode 0700 (`$XDG_RUNTIME_DIR` on Linux,
     else `<data>/run`; `$TMPDIR` on macOS, which also keeps the path under the 104-byte socket-path limit). The
     daemon refuses to start if the folder is not the user's or is open to others; the socket is 0600.
3. **Both ends make a peer check.**
   - *The daemon checks the client:* on Windows it impersonates the client at identification level
     (`ImpersonateNamedPipeClient`) and compares the token's SID and integrity level with its own, and
     `GetNamedPipeClientSessionId` with its login session; a reused pid cannot fool it. On Linux
     `SO_PEERCRED` gives the uid, which must be its own; where a pid is needed, `SO_PEERPIDFD` (Linux 6.5 and
     later) rather than `SO_PEERCRED`'s pid, which can be reused. On macOS, where there is no `SO_PEERCRED`,
     `getpeereid` gives the uid, and `LOCAL_PEERTOKEN` (the peer's audit token, which a reused pid cannot
     fake) the process, rather than `LOCAL_PEERPID`. There is no login-session check on macOS and Linux.
   - *The app checks the daemon* before it sends anything. On Windows it opens the pipe allowing
     identification only (`SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION`), so a server posing as the daemon
     cannot act as the app, then asks `GetNamedPipeServerProcessId`; on Linux `SO_PEERCRED` and
     `SO_PEERPIDFD`; on macOS `getpeereid` and `LOCAL_PEERTOKEN`. The user must be its own and the process's
     executable the copy under `<data>/sessiond/builds/<build id>/` (its path; see "What the copy gives up").
4. **A token.** 32 random bytes made by the daemon at start. On Windows it is in `<data>/sessiond/<login>/token`
   with a DACL for the user alone and a label so that lower integrity levels cannot read it. On macOS and
   Linux it is in the socket's 0700 folder, not in `<data>`, created 0600 in one step (`O_CREAT | O_EXCL`, so
   there is no moment when it exists with looser rights and no file someone else made first is used); the
   folder's owner and mode are checked as for the socket. The `hello` must carry it. In plain words: it protects only if one of the checks above has a bug or a gap on some
   system; it costs a file and a comparison. It is never logged and never put on a command line, and it is
   what Remote Control's pairing could later build on.
5. **One kind of client.** A connected client may do what the app does today, nothing more. There are no
   read-only, scripting or remote clients until R's spec, which the owner also approves, adds them.
6. **Never elevated** (above): no daemon for an elevated or root app.
7. **A record.** Each connection and refusal is written to the daemon's log (time, pid, executable), never the
   token.

## Updates and version skew

**The rule.** The daemon runs from its copy under `<data>`, so nothing in the install folder is in use: the
NSIS or MSI installer, the updater, a `.deb` and the daily copy's `build` can replace the app while sessions
run. The daily copy still has to quit the app, but no longer ends its sessions.

**First release: one daemon, whatever its build.** After an update the new app connects to the running daemon
if their protocols overlap, and uses it for everything, new sessions included. Fixes to the daemon itself
take effect once it has exited, that is when its sessions have ended and the app is closed; until then the
status bar says "Session host from an older build" and offers **Restart session host**, which ends its
sessions (the owner's choice, never automatic) and starts the new one. `builds/` folders that no daemon runs
from are deleted by the next app start.

**If their protocols do not overlap**, the app uses the old daemon with the frozen core only (below), shows
the "older build" line, and does not start new sessions until the owner chooses **Restart session host**, or
the old daemon's sessions have all ended (the app then disconnects, the daemon exits, and the next session
starts a new one). It does not host new sessions itself beside the old daemon: that would be two hosts.

**Protocol versions.** `protocol` is one number. Changes within it only add (new fields, new commands named in
`capabilities`). A core is frozen for good so that any app can always see, use and end any daemon's
terminals, and see and end its chats: the NDJSON framing and base64 bytes; `hello`, `welcome`, `refused`,
`ping`, `shutdown { endSessions }`; `list` (with today's `PtyInfo` and `ChatListing` fields); terminal
`attach`, `data`, `exit`, `resync`, `write`, `resize`, `kill`, `forget`; chat `close`. `shutdown` ends the
sessions as the app's quit does today (chats get their grace) and then the daemon, so **Restart session host**
never needs to kill a daemon by its pid.

| App vs daemon | What happens |
|---|---|
| Same build | Everything. |
| Different build, overlapping protocol | Everything both have; the "older build" line if the daemon is older. |
| No overlap, either way round (an update, or the daily copy's `run -Previous`) | Terminals: see, type, end. Chats: see that they run, end them. No new sessions until Restart session host or the old sessions end. |
| Core broken (should never happen) | The app shows the daemon's pid and offers to end it. |

## The interfaces the daemon must keep

**Steering (O13b, `2026-12-06-steering-mid-turn-design.md`).** Its state lives in `Channels`, so it moves to
the daemon whole: `send` with its `delivery` (`steer | queue | now`) and the human origin; `cancel {uuid}`;
the `Delivery` and `Requeue` events; the unread texts in `ChatSnapshot`, which now survive a quit as well as a
reload; `running` while a sent uuid is unfinished; `background_tasks_changed`. Its idle-close rules hold, and
the daemon's own exit adds to them (above).

**Steering's Mechanisms 3 and 6, and what O4b adds.** O13c builds steering's Mechanisms 3 and 6 as written:
unread texts come back with a `Requeue` event, and the sent entries are dropped when a channel closes. O4b
adds held items on top: with no app connected that event would reach nobody, so in the daemon requeued texts
become held items (see "Held items"), kept until the app confirms it has put them back in the composer
(`heldAck`), and written to `held.json` if the daemon exits first. Nothing in O13c changes for this.

**Spawning into tabs (O17a, `2026-12-06-spawn-sessions-into-tabs-design.md`).** The `spawn` event and the
`spawned` command pass through the daemon as they would through Rust today; a pending spawn card is kept with
the permission cards and served to the next app. Placing the tab, the limits (3 per parent, 6 in the app,
counted by the app from `list`) and the parent-child link stay in the app (`config.ui.sessions`). `open` keeps
its `forkFrom`, `model` and `title`. An agent's spawn made while no app is connected waits for one, as its
card would. Reports back (`report_to_parent`, "stopped without a report", that spec's follow-up node) are
held items too; the follow-up node settles the rest. One line
of that spec changes: "App quits. Chats end with the app (Job Object), children included" becomes "they keep
running in the daemon".

## What the owner sees

How each way out behaves (question 3 decides the default):

| Way out | Today | Proposed |
|---|---|---|
| Close the window, sessions live, Windows and macOS | hides to the tray | unchanged |
| Close the window, Linux (no tray) | asks: quit, or keep running in a minimised window | asks: **Quit (sessions keep running)**, **End sessions and quit**, or keep the window |
| Tray **Quit** | "Quit (ends N live sessions)" | "Quit (N sessions keep running)"; a second item, **End sessions and quit** |
| macOS Cmd-Q, Dock Quit | ends them | as tray Quit: they keep running |
| Logoff, shutdown, macOS ending the app at logout | ends them | ends them (above) |
| App crash or hard kill | ends them | they keep running |

`end_sessions_on_exit` and the teardown in `lib.rs:61-78`, `:219-244` stop ending sessions, unless **End
sessions and quit** was chosen or the app hosts them itself.

- **Quitting with sessions running** shows an OS notification: "N sessions keep running. Open Vantage to see
  or end them." After Quit there is no window and no tray icon; a forgotten shell, or an agent in `auto` mode,
  keeps going until Vantage is opened again or the owner logs off. This is the cost of question 3's
  recommendation.
- **Starting Vantage again** brings back the tabs with their terminals and chats as they are now, output
  included, the way a reload does today.
- **After an update**, sessions from before it carry on; if their version is too old to do everything, the
  status bar says so.
- **If the app hosts sessions itself** (the daemon could not start, an elevated app, a job it cannot leave), a
  line in the status bar says "Sessions will end when Vantage quits", and why (question 4).
- **If the daemon dies**, its tabs show "Ended: the session host stopped" and the app offers **Resume all N**,
  which resumes each session from its transcript. It never does that by itself.

## Failure modes

| Failure | What happens | What the app does |
|---|---|---|
| **Daemon crashes or is killed** | As an app crash today: chats end by their job; terminals get SIGHUP or lose their pseudoconsole. Running turns are lost; transcripts are not. | Marks them ended, offers Resume all. Starts a new daemon on the next session start. A small program with no web view should crash less than the app does. |
| **App crashes, is killed, or hangs and is ended** | Nothing in the daemon. | The next start reconnects. |
| **A panic in one terminal's or chat's thread** | Must not take the daemon down: threads are per terminal already. | The terminal shows ended. |
| **Version skew** | See the table above. | Core features at worst. |
| **The app falls behind** | A terminal over its budget is resynced; a backed-up control lane closes the connection. | Re-attaches the terminal, or reconnects and catches up. |
| **Stale endpoint** (a Unix socket left by a killed daemon) | Connecting fails. | The lock tells whether a daemon holds it; if none, the file is removed and a new daemon started. |
| **Two apps start a daemon at once** | The lock lets one win. | The other connects to it. |
| **Two login sessions of the same user** (Windows console and remote desktop) | Two daemons, each in its own `<login>` folder; each refuses the other session's app. | Each app sees its own session's sessions. |
| **The copy cannot run** (AppLocker or WDAC rules for user folders, a `noexec` data folder, antivirus) or its files do not match its build id | No daemon. | Hosts sessions itself with the warning line, and logs why. |
| **The app runs inside a Windows job that forbids leaving it** | The daemon would die with the app. | Detected at start (`IsProcessInJob`, the job's limits); hosts sessions itself with the warning line. |
| **The app is elevated or root** | No daemon, by design. | Hosts sessions itself with the warning line. |
| **Uninstall while sessions run** | The daemon's copy is in use and outside the install folder. | Windows: the uninstaller ends the daemons running from `<data>/sessiond/builds/` (with `shutdown`), only on a real removal: never during an upgrade (MSI: `NOT UPGRADINGPRODUCTCODE`; NSIS: not when updating or reinstalling), and removes `<data>/sessiond/` with the app data if asked to. macOS and Linux (deleting the app, removing the `.deb` or AppImage) run no such step: the daemon carries on until its sessions end, and `<data>/sessiond/` stays. |
| **Output piles up while no app is connected** | Only the last 1 MiB per terminal is kept, as for a reload. | The attach shows what is kept. |
| **Logoff, shutdown, reboot** | Sessions end (above). | Resume from the transcript. |

## Tests

**Probes first**, each a short program, on the hidden desktop on Windows and in CI on macOS and Linux:

- a detached, windowless process can create a pseudoconsole and run `claude` in it, and its hidden window gets
  `WM_QUERYENDSESSION` at logoff;
- the daemon outlives the app's quit, the app's hard kill, and on Windows a reinstall and an upgrade with
  both the MSI and the NSIS installer, while a real uninstall ends it;
- killing the daemon ends its ConPTY children (the "expected, not tested" line above);
- macOS: a copied daemon, signed ad hoc as builds are today, starts from `<data>`, survives Cmd-Q, and whether
  macOS privacy prompts (TCC) for the files its sessions touch come back after each update, when the copy's
  path changes; logging out ends the daemon and its sessions (the "expected" line above);
- Linux: it survives the app's exit under GNOME's and KDE's app scopes, with and without `systemd-run
  --scope`, and from an AppImage; it ends its sessions when its login session ends; a Flatpak or Snap app
  cannot reach its socket;
- the peer checks return the expected user on each OS; on Windows a low-integrity client is refused by the
  (medium) daemon, an elevated app starts and connects to no daemon, a client from another login session is
  refused, a client over SMB is refused, a client that opened the pipe at identification level is still
  checked correctly, and a lock file made by another user cannot stop the daemon starting.

**In O4b:**

- **Rust** (`cargo test`): the restart-and-reattach test the work graph asks for: start a daemon, start a
  terminal that prints and waits, drop the client, reconnect, and check that the attach holds the output and
  the offsets go on without a gap. An exit between list and attach is reported once. A chat with a pending
  card, an unread message and a requeued one survives a reconnect (fake helper); the requeued one is dropped
  only after `heldAck`, and is in `held.json` if the daemon exits first. `shutdown` ends sessions with the
  chats' grace and releases the lock. The handshake: a wrong token, a wrong user or login session (identity
  injected), a second client, and a newer or older protocol are refused or reduced as the table says. A
  client that stops reading gets `resync`, then a closed connection, and never stalls a pty or `Channels`.
  On Unix the token file is created 0600 with `O_EXCL`, and a token folder with the wrong owner or mode
  stops the daemon. Idle exit waits for every condition listed and ignores idle-closed chats. The
  lock lets one of two starters win. A build folder whose files do not match its id is not used.
- **UI** (`npx vitest run`): a gap or `resync` leads to a new attach; adopting terminals with notes;
  `host://state` lines; Resume all after the daemon dies; the quit items and the notification.
- **Hidden-desktop run** of the test build: start a terminal session and a chat, quit the app, start it
  again, and check both tabs come back with their output; then the same across a rebuild. Every run ends
  with **End sessions and quit** and then checks that no daemon of the test identifier is still running.
- **Owner smoke** (the work graph's verify for O4b): quit mid-session and reopen.

## Work-graph notes (for whoever next refreshes the graph; this lane does not edit it)

O4b's `writes` lists `cockpit/ui/src/`, `cockpit/ui/src-tauri/` and `package*.json`. B also needs a new crate
for the daemon and the shared library (for example `cockpit/sessiond/`, or inside `src-tauri/` as a second
binary), `cockpit/ui/agent-host/` only if the helper is told where its folder is, the release workflow (a
second binary to build and sign), the installers' uninstall step, and `tauri.conf.json` (`bundle.externalBin`).
O4b's own note already says to split it into PR-sized nodes, for example: the library move with no behaviour
change; the daemon behind the in-process host; reconnect and the page's additions; access checks; updates.
O4b's notes should point at "Steering's Mechanisms 3 and 6, and what O4b adds": held items are O4b's work,
built on O13c's steering as written.

## Open questions for the owner (recommendations, not decisions)

1. **The daemon's shape.** A (the app without a window), B (a small separate program the app starts) or C (an
   OS-registered service). *Recommend B.*
2. **Who may connect** (security; decision 0008). The whole proposal: no network port; a pipe or socket the
   operating system closes to everyone but the operator's own user; both ends checking who the other is; a
   token file only that user can read; one client at a time, with the app's powers and no more; no daemon at
   all for an elevated or root app; no other kinds of client until R's spec. What that keeps out on each
   system is the table in "Who may connect". Two things it does not keep out: any program the operator's own
   user runs, and, on macOS and Linux, the operator's own second login (SSH, VNC). *Recommend approving it
   as proposed.* One choice inside it: the same without the token is one moving part fewer and protects
   equally unless an operating-system check has a bug. *Recommend keeping the token* because it is cheap.
3. **What Quit does.** *Recommend:* Quit leaves sessions running, says so in a notification, and **End
   sessions and quit** ends them. The cost: after Quit nothing on screen shows that agents are still working
   (and spending) until Vantage is opened again. The alternative: Quit ends sessions as today, and a separate
   **Quit and keep sessions running** item keeps them.
4. **When the daemon cannot be used.** Host sessions in the app with a warning, or refuse to start sessions.
   *Recommend the warning and in-process hosting*; it is today's code behind the same library, and an elevated
   app needs it in any case.
5. **Updates.** First release: one daemon, which may be from an older build, with **Restart session host**
   for when its fixes are wanted. Later, if wanted: an old daemon drains while a new one takes new sessions.
   *Recommend one daemon first*, and draining only if the "older build" line turns out to be a nuisance.
6. **A session that waits on you while the app is closed.** Nothing tells you until you open Vantage, or the
   daemon shows an OS notification itself. *Recommend nothing in the first build*, and settle it with C8's
   notification design, which the daemon would then follow.
7. **Starting at login.** *Recommend no:* the daemon starts with the first session and ends when none is left.

## Design Critique Log

### Critique Round 1

Two passes. First the author's own hostile re-read against the code: the daemon's environment was its own at
start, so a later app's PATH would be ignored → the app sends its environment with each start; `sessionStorage`
notes would be lost on quit → `setNote`; "Windows pseudoconsoles end their CLIs on a crash" was stated as
fact → marked expected, given a probe; the test build could meet the daily copy's daemon → separate data
folders; O4b's `writes` misses a new crate → noted.

Then an independent reviewer, 5 blocking and 7 advisory findings, all addressed. Blocking: (1) an elevated
daemon could be driven by an ordinary program of the same user (same SID) → no daemon for an elevated or root
app, a mandatory label on the pipe, and the client's integrity level checked; (2) draining contradicted the
exit rule ("no open chat" never holds while a tab exists) and had no routing → the exit rule counts only chats
with a process, the first release keeps one daemon, and draining is a later option, question 5; (3) version
plus commit does not identify a daily build (0.1.0, uncommitted changes) → a build id hashed from the files,
and a mismatched folder is not used; (4) the claim that the page re-snapshots on a gap was false
(`store.svelte.ts:1503-1508`) and the page's contract does change → a list of additions, gap handling among
them; (5) keeping requeued texts for the next app changes steering → written as an amendment with an ack.
Advisory, taken: the helper's `node` and environment from the latest request; a random pipe name with an
instance always listening, impersonation rather than pid lookup, the GUI subsystem instead of
`CREATE_NO_WINDOW`; a per-OS table of the ways out, the Linux question, macOS exits and a TCC probe; chats and
message shapes in the frozen core; test runs end their daemons; the note's fields listed; question 2 in plain
words, terms glossed. One taken differently: the reviewer proposed replacing a hung client after a failed
ping; round 2 showed that cannot happen, see below.

### Critique Round 2

Fresh reviewer, 3 blocking and 10 advisory findings, all addressed. Blocking: (1) the no-overlap row had the
app host new sessions beside the old daemon, which is the two-host routing the first release excludes, and the
old daemon would never exit while the app stayed connected → either the daemon or the app hosts, never both;
with no overlap, no new sessions until **Restart session host** or the old sessions end, and the app
disconnects from an empty daemon; (2) the same user's two Windows login sessions would share the endpoint and
token files and could cross-connect → files and lock per login session, and the daemon checks the client's
session id; (3) overflow was defined for terminal data only, so a chat card could be dropped silently (the page
does not detect `seq` gaps, `chat.svelte.ts:185-186`) and a `ping` could time out behind data → a control lane
never dropped, a per-terminal data budget, and a closed connection if the control lane backs up. Advisory,
taken: snapshot and subscribe made one `attach` step so an exit cannot fall between them; Linux logout does
not end processes by default → the daemon watches its login session, and `systemd-run --scope` so its exit
kills nothing left behind on purpose; a windowless Windows program gets no logoff message → one hidden
top-level window; the app opens the pipe at identification level, the token file gets a no-read-up label, and
the claims about sandboxes on macOS and Linux are narrowed to what is probed; the hung-app takeover could not
happen (the single-instance plugin, a Rust thread still answering pings) → dropped, a hung app is ended by the
operator; Quit leaves no sign of running sessions → a notification at Quit, the cost stated in question 3,
held texts written to a file instead of keeping the daemon alive; uninstall ends the daemons first; reports
back from spawned children are held like requeued texts; `ping`, `refused`, `resync`, `forget` added to the
frozen core and the chat part narrowed to see and end; the build id computed at build time; macOS signing is
not set up today (`tauri.conf.json:44`), and the TCC probe covers ad-hoc copies at a new path after each
update.

### Critique Round 3

Fresh reviewer, looking for contradictions the revisions introduced; 3 blocking and 7 advisory findings, all
addressed. Blocking: (1) "same login session" was promised to the owner but holds only on Windows (macOS and
Linux check the uid only, and a per-user daemon watched one login session) → the claims now say "same user"
for macOS and Linux, a per-OS table shows that the operator's own second login can connect there, and the
Linux daemon ends its sessions when the user's last login session ends; (2) **Restart session host** could not
be built from the frozen core → `shutdown { endSessions }` added to the core, and `host_restart` waits for the
lock; (3) an uninstall hook would also fire during MSI and NSIS upgrades and end sessions → it runs only on a
real removal, with probes for both installers, and macOS and Linux removal is stated (no hook; the daemon runs
until its sessions end). Advisory, taken: the build id comes from a manifest written after bundling and
signing; the copy's size (the SDK's native `claude` binary) is stated, and unchanged files are reused from the
previous build; held items (requeued texts and reports) get one `heldTake`/`heldAck` pair and a stated
`held.json` life; the integrity probe tests a low-integrity client and an elevated app instead of a setup the
design forbids; a refused second app starts no sessions; macOS privacy grants and the bundle protection lost
by the copy are stated; the side-by-side paragraph and the reference-design paragraph cut, and question 2 is
now the single owner-facing statement of the access proposal. The reviewer judged the doc ready for the owner
once the three blocking items were fixed.

### Review fixes on PR #138

The coordinator's review, all taken. Named pipes are reachable over SMB by default: said so, and
`PIPE_REJECT_REMOTE_CLIENTS` plus an explicit deny of the NETWORK SID are required. The lock is a file in the
user's own folder, not a predictable `Local\` mutex another user in the same login session could take first.
"What the copy gives up" states plainly that the copy is checked by path at each start and by hash only when
made, and that the helper's JavaScript loads from a folder the user can write to. The peer-identity calls are
named per OS (`SO_PEERPIDFD` on Linux, `LOCAL_PEERTOKEN` on macOS, against pid reuse). On macOS and Linux the
token is created 0600 with `O_EXCL` in the socket's checked 0700 folder. macOS logout ending the daemon is
marked expected and given a probe. O13c builds steering's Mechanisms 3 and 6 as written; held items are O4b's
addition, and O4b's notes point at that section.
