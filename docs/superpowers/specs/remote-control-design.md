# Remote Control: seeing and answering sessions from away-from-desk — design

**Date:** 2026-12-06 · **Status:** proposed. Not the owner's decision; nothing here is approved for building.
**Security-sensitive:** under [decision 0008](../../decisions/0008-owner-approves-each-security-design.md) this
spec needs the owner's approval (graph gate **G-R**) before any building starts; a merge review does not stand
in for it. · **Roadmap:** R (work-graph node R-spec; R-build builds it, after G-R) · **Inputs:** the session-daemon
spec (O4a, PR #138, proposed, not merged), the provider-key spec (O9a, PR #137, proposed, not merged),
[`external-source-design.md`](external-source-design.md) (O5a),
[`2026-12-06-steering-mid-turn-design.md`](2026-12-06-steering-mid-turn-design.md),
[`2026-12-06-spawn-sessions-into-tabs-design.md`](2026-12-06-spawn-sessions-into-tabs-design.md), and Claude
Code's own Remote Control as the installed CLI (2.1.337) and Agent SDK (0.3.336) describe it.

## What the roadmap asks

"See which sessions need the operator, and act on them, from away-from-desk, without being at the machine
running the app" (ROADMAP R). Open there: the **transport** (a tunnel or relay to an authenticated local
process, or a thin cloud broker, squared with "local, no cloud service, no account",
`docs/command-center-vision.md:69`); the **UI shell** (the Svelte app also served as a web client?);
**authentication** for a remote human (pairing, short-lived tokens, which actions); **push** to the phone,
sharing C8's event model; and whether R rests on the **session daemon** (O4). A constraint that holds: nothing
that can act with the operator's credentials is exposed as a raw forwarded port. Membership: R passes only as
an extension of the one window, not a new product surface. This proposal passes it: the phone reaches only
sessions the one window already runs, and starting or resuming other sessions stays at the desk for now
(question 9). Vantage is a session organizer, not an orchestrator: nothing here decides what work runs.

## Words used here

- **Phone:** any second device the operator carries (a phone, a tablet, another computer's browser).
- **Desk:** the computer that runs Vantage and its sessions.
- **Private network:** a network only the operator's own devices join, such as a **tailnet** (Tailscale's
  name for the private network it builds over WireGuard, an encrypted tunnel protocol) or the operator's own
  WireGuard setup. Reachable from anywhere the phone has internet, but only by the operator's devices.
- **Relay:** a server on the internet that both the desk and the phone connect out to, and that passes
  messages between them.
- **PWA (progressive web app):** a web page a phone can add to its home screen and that can receive push
  notifications. It needs HTTPS (a "secure context").
- **Passkey / WebAuthn:** the browser's standard way to sign in with a key held by the phone itself, unlocked
  by the phone's fingerprint, face or PIN (**user verification**). The private key never leaves the phone (or,
  for a synced passkey, the phone maker's password manager).
- **Pairing:** making a phone known to Vantage once, at the desk.
- **Re-check:** a fresh passkey prompt on the phone for one particular action, such as allowing a command.
- **Web Push:** the standard by which a server sends a notification to a PWA through the phone maker's push
  service (Apple's, Google's). The message is encrypted for the phone; the push service sees only that a
  message of some size went to that phone.
- **Card:** a request from an agent waiting on the operator: a permission ("run this command?") or a question
  (`PendingRequest`, `cockpit/ui/src/lib/sessions/chat-types.ts:32-48`).
- **Keyed session:** a session started from a launch profile that holds a provider key (O9a).
- **Modes** of a chat, from least to most free: `plan` (the agent only plans), `default` (every tool asks with
  a card), `acceptEdits` (file edits go ahead without a card), `auto` (a classifier lets most tools run without
  a card).
- **Nonce:** a random value used once, so a signed answer cannot be replayed. **Relying party:** the site a
  passkey belongs to (here, the endpoint's name). **CSP:** the page's rule for what it may load and contact.
  **ACL:** a tailnet's access rules, saying which device may reach which.
- **Roadmap items named here:** C8 (desktop notifications when a session waits), O4 (the session daemon that
  keeps sessions running after the app quits), O9 (provider keys), O5 (external sources), O17 (spawning
  sessions into tabs), O13 (steering).
- **T1, T2, T3:** the three transports compared under "Transport: options".

## In short (proposal)

- **Transport: direct over the operator's private network** (a tailnet, or their own WireGuard), HTTPS and one
  WebSocket, to an endpoint in Vantage that listens only on that network's address. No relay, no Vantage
  cloud service, no Vantage account. A relay is not built; Claude Code's own Remote Control is available today
  without Vantage code, for Claude terminal sessions, as an opt-in the owner can choose (question 2).
- **The endpoint lives in the app's Rust process, not in the daemon.** It works while Vantage runs; while
  Remote Control is on, closing the window always hides it to the tray. **R does not depend on O4**: it can be
  built on today's in-process hosting, and on top of O4 it talks to the daemon through the app's one
  connection. The daemon gains no network code and no new client; what changes is that the network can now
  reach the daemon's one client (stated under both gates, G-O4 and G-R).
- **UI shell: a second, narrow shell from the same code.** A phone page (PWA) built from the same Svelte
  components where they fit (session rows, the conversation's layout), with small phone cards and composer of
  its own and its own small API. It is not the desktop UI
  served over the network: it cannot reach settings, profiles, keys, terminals' input or new sessions.
- **Authentication: one passkey per phone**, registered by pairing at the desk (QR code, a comparison code on
  both screens, a native confirmation). Signing in needs the phone's own unlock; a sign-in lasts 15 minutes
  idle, 12 hours at most. Allowing a command, approving a plan, revoking another device, and any text sent to
  a chat in `auto` or `acceptEdits` mode each need a re-check bound to that one action.
- **Remote actions:** see what waits and read chats; answer questions; deny; allow once and approve a plan
  (with a re-check); reply, steer or queue (plain text: no slash commands, no `@` file mentions); stop; lower a
  chat's mode; end a session. Rust builds every answer from the card it holds; the phone never supplies the
  SDK's answer object. Desk only: anything in Settings, raising a mode, starting sessions, **Start** on the agent's spawn
  cards, allowing cards marked "no single key may approve", typing into terminals. Keyed sessions get nothing
  that reaches the agent as text (a deny there carries fixed text).
- **Push:** Web Push of Vantage's own words only ("2 sessions wait for you"), never the agent's text, when a
  hosted chat's wait has gone unanswered for 2 minutes while the desk is idle or locked. Decided in Rust from
  its own chat state, separately from the desktop notifications.

## What exists today (checked in the code)

- **Sessions live as long as the app's process, but the app does not always stay.** Closing the window hides
  it to the tray only while something is live (`cockpit/ui/src-tauri/src/tray.rs:98-103`, `:169-174`): running
  terminals and chats with a turn running or a card pending (`src-tauri/src/agent_host/channels.rs:773-779`).
  A chat that has finished its turn, the commonest wait, is idle and does not count, so closing the window
  then quits the app. Quitting ends every session. (O4 would change the second part; see "Where the endpoint
  lives".)
- **The commands a phone would need already exist in Rust**, one per action: `chat_send`
  (`src-tauri/src/agent_host/commands.rs:261`), `chat_interrupt` (`:276`), `chat_set_mode` (`:285`),
  `chat_answer` (`:305`), `chat_close` (`:333`); `pty_write` (`src-tauri/src/pty/mod.rs:1409`). `chat_answer`
  passes the SDK's `PermissionResult` through unchanged (`chat-types.ts:20-22`). The page builds it per card
  kind (`src/lib/sessions/chat/answers.ts`): allow once sends the card's own input back (`:7-9`); "always
  allow" and "allow for this session" add `updatedPermissions` (`:11-20`); a deny carries the operator's note to the agent word for word
  (`:22-24`); a question's answers go in `updatedInput` (`:26-28`); approving a plan sends a `setMode` with it,
  `auto` or `default` (`:30-33`). A remote path must never let the phone supply that object.
- **Cards are first-answer-wins.** `Channels` keeps the pending cards, and only the first answer counts
  (`src-tauri/src/agent_host/channels.rs:10`); a late answer comes back `stale` and the card shows "answered
  elsewhere" (`chat-types.ts:46-47`). A phone and the desk answering the same card is already safe.
- **A card can say no single key may approve it** (`defaultToNo`, `chat-types.ts:44`). The SDK also marks asks
  where "one-tap Approve/Deny must not be offered" (`requires_user_interaction`, `sdk.d.ts:5537-5539` in the
  installed Agent SDK 0.3.336), but only on the wire-level control request, not in the options the
  `canUseTool` callback Vantage uses receives (`sdk.d.ts:246`); Vantage cannot see it.
- **Permission modes** are `auto | plan | default | acceptEdits` (`chat-types.ts:7`).
- **The UI already has an API seam.** All backend calls go through `SessionsApi` (`src/lib/sessions/api.ts:35`):
  the Tauri implementation (`:82`) inside the app, a mock in a plain browser (`:139-143`). Four files import
  `@tauri-apps` directly (`api.ts`, `config.svelte.ts`, `shell/alert-port.ts`, `file-drop.ts`).
- **The desktop's cards answer by themselves.** `PermissionCard.svelte:5`, `PlanCard.svelte:5` and
  `QuestionCard.svelte` import `answers.ts` and hand back a whole `PermissionResult`; `PlanCard.svelte:4`
  renders the plan through `MarkdownBlock`. They cannot be reused as they are on a phone that must not build
  answers or render Markdown.
- **Spawn cards are not permission cards.** In the spawn-into-tabs design the spawn tool is in `allowedTools`
  and never reaches `canUseTool`; it has its own `spawn` event, answered by a `spawned { ok, … }` command
  (that spec, "What changes", points 1 and 2). `chat_answer` cannot reach it.
- **A chat's mode can change without `chat_set_mode`.** `Channels` also takes the mode the SDK reports in its
  status (`channels.rs:424-429`), which follows a plan approved into `auto` or an "allow for this session"
  whose suggestion sets a mode; `set_mode` is at `channels.rs:605`.
- **C8's decision of when to tell the operator is built**, pure and in the webview: a "sure" wait is told of
  once, when it begins, if the operator cannot see it (`src/lib/sessions/alerts.ts:1-9`); `waiting-alerts.ts`
  sends it to the OS notification and the tray through a port (`src/lib/shell/alert-port.ts:1-30`). Which
  sessions wait is decided in `attention.ts` (`standingOf`, `:111`), also in the webview.
- **Conversations reach the page two ways:** the transcript, read by Rust (`session_transcript`,
  `src-tauri/src/sessions.rs`), and the live chat events `Channels` emits (`chat://event`, `api.ts:131`). A
  remote module in Rust can read both.
- **Agent text is rendered as Markdown** (`src/lib/sessions/markdown.ts:36-47`): raw HTML is escaped, but a
  link shows its label, not its address, and opens in a new window.
- **The webview can write the whole config** (`config_set`, `src-tauri/src/config.rs:276`, called from
  `src/lib/config.svelte.ts:43`). Anything that
  decides who may connect from outside must therefore not live in `config.json` (see Authentication).
- **No network listener exists.** The page's CSP allows only `self` (`src-tauri/tauri.conf.json:25`); the Rust
  side has no HTTP server dependency (`src-tauri/Cargo.toml`). R-build adds one.

## Claude Code's own Remote Control (checked in the installed CLI; the rest unverified)

What `claude remote-control --help` and `claude --help` (2.1.337) say: "Control local sessions from
claude.ai/code or the Claude mobile app." `claude remote-control` runs a server that accepts several
concurrent sessions in the current folder (`--capacity`, default 32); `claude --remote-control [name]` starts one
interactive session with it on. "Claude and its commands run on this computer; claude.ai and the app only show
the session." "Your projects on claude.ai can also ask Claude to work in this directory", and, without a
`--settings` file, sessions started from a claude.ai project get auto mode turned on. It needs a Claude account
with a subscription, and the computer awake. The Agent SDK's settings type has
`remoteControlAtStartup` ("Start Remote Control bridge automatically each session") and `disableRemoteControl`
(`sdk.d.ts:10497`, `:8345`), and its notes speak of permission answers that "came over the session service
(Remote Control, a cloud session, a chat)" (`sdk.d.ts:2706`).

**Not verified here** (each is a probe for R-build or for question 2): whether a chat hosted by Vantage's Agent
SDK helper can turn it on (`remoteControlAtStartup` passed as a setting); how a card is arbitrated when both
Vantage's `canUseTool` and the phone can answer; whether the phone app notifies when a session waits; what
Anthropic's service stores and for how long. What follows from the help text alone: the path runs through
Anthropic's service, which sees the session's content (it already sees the prompts, for inference); it covers
Claude sessions only, each listed on its own, not Vantage's list of what waits across projects; it is
controlled by the operator's Claude account, not by anything Vantage holds; and none of this design's rules
(the action table, re-checks, keyed sessions) applies to it.

## Threat model

What is at stake: whoever can act remotely can type into agents that run with the operator's credentials,
some in `auto` mode, which is close to running code as the operator; can read code and conversations; and,
for a keyed session, can ask the agent to reveal its key (O9a: "whoever can type to a keyed agent can ask it
to reveal the key").

| Threat | What stops it (proposed) | What remains |
|---|---|---|
| **Stolen or lost phone, locked** | Signing in and every re-check need the phone's own unlock (passkey user verification). No conversation is stored on the phone (memory only; the service worker caches static files only). | A thief who can unlock the phone is the owner, as far as Vantage can tell. |
| **Stolen phone, unlocked, signed in** | The sign-in ends after 15 minutes idle and 12 hours at most. Allowing a command, approving a plan and any text to an `auto` or `acceptEdits` chat need a re-check, so the phone's own unlock again. Phone replies are plain text: no slash commands (custom commands can run shell inline and grant tools, `sdk.d.ts:8371`, `:5299`) and no `@` file mentions. Revoke from the desk, from another paired device, or by removing the phone from the private network (Tailscale's admin console works from any browser). | While the thief keeps it in use, up to 12 hours of reading, of plain-text replies to `default` and `plan` chats, where a tool still needs a card unless the operator's own allow rules (user and project settings, which chats load, `agent-host/src/channel.ts:32`) already allow it, and of denying, unless revoked sooner. |
| **The phone maker's account** (a synced passkey works on every device signed in to that Apple or Google account, and can be shared) | Pairing records whether the passkey is synced; the device list calls such an entry "synced: works on every device of that account". Reaching the endpoint also needs the private network. | Someone holding that account and a device on the tailnet can sign in. Refusing synced passkeys would refuse most iPhones (question 6). |
| **Someone on the network path** (café Wi-Fi, an ISP) | WireGuard encrypts; TLS inside it as well; the endpoint listens only on the private network's address. | Nothing beyond traffic timing. |
| **The private network's control service compromised, or a shared tailnet** (Tailscale's coordination server adds a device; a work or family tailnet has other people's devices) | Network reach is not permission: every request needs a signed-in passkey Vantage paired itself. Tailnet access rules (ACLs) limiting the port to the owner's devices are recommended in Settings' help. | Reach to the sign-in; attempts are logged and rate-limited per source address. |
| **The endpoint exposed to the internet by mistake** (Tailscale Funnel or `serve`, a router port forward) | It refuses connections whose source is not in the configured private range, and those from the desk's own addresses, which is where a local proxy's connections come from (how Funnel's connections appear is unverified; a probe). | A port forward to a private address still reaches it; it would still need a passkey. |
| **Relay compromise** (if a relay is ever used, T2) | End-to-end encryption between phone and desk would leave the relay ciphertext only. | Metadata, and the relay can drop traffic. Not built in this proposal. |
| **Anthropic's service compromise** (T3, Claude's own Remote Control) | Nothing Vantage controls. | Full control of the sessions that have it on. This is why T3 is opt-in per profile (question 2). |
| **Replay** of a captured or logged message, or a reused token | TLS; the sign-in token is never in a URL or cookie and lives in memory; one live connection per token (a new one ends the old); a re-check signs a single-use challenge bound to the signed-in credential and to one exact action, valid 60 s; a card answers once (`channels.rs:10`). | None known. |
| **A web page in the desk's or phone's browser** attacking the endpoint (cross-site requests, DNS rebinding) | No cookies, so no ambient credentials; the `Host` header must be the configured name and `Origin` the endpoint's own; no CORS; the API is a WebSocket that signs in with its first message. | None known. |
| **An agent misled by what it read** ("prompt injection") aiming at the remote operator: a card or reply written to look like Vantage's own screen, output that tries to run script in the phone page, text meant for a push, a spawn request | The phone shows agent text as plain text, not through the desktop's Markdown renderer, so no heading or bold can imitate Vantage's labels; under Vantage's own labels ("Claude asks to run:") the command is shown verbatim in a box; links are shown with their full address and never opened by themselves; the same strict CSP as the app, so no remote images or scripts; push text is Vantage's own words only; **Start** on the agent's spawn cards is desk only; "always allow" is never offered remotely. | The operator can still be talked into allowing something; the re-check makes it a deliberate act, not a tap. |
| **Brute force, or locking the owner out** | A pairing code is 128 bits, single use, 5 minutes, and needs the desk's confirmation; sign-in needs a passkey. Per source address, 5 failures in 10 minutes block that address for an hour; at most 4 connections and 64 KiB per message. Only 50 failures in an hour from all sources together turn Remote Control off. | Someone on the private network can use up the global limit; that turns Remote Control off, it does not open it. |
| **A forged push address** (the phone supplies where the desk posts pushes, and could aim the desk at a local service) | Only `https:` addresses on the known push services' hosts are accepted (Apple's, Google's, Mozilla's; the list is checked in R-build). | — |
| **The webview compromised** (it can already change launch profiles, `config.rs:276`) | Remote Control's switch, the paired devices and the certificate settings are kept by Rust outside `config.json` and change only through Rust commands with a native confirmation, as O9a does for keyed profiles. | Everything the webview can already do locally. |
| **Another program of the operator's own user on the desk** | Out of scope, as in O4a: it can already run `claude` and read transcripts. | — |

## Transport: options

| | **T1. Direct over a private network** (recommended) | T2. A relay | T3. Claude Code's own Remote Control |
|---|---|---|---|
| How | Vantage listens on the tailnet's (or WireGuard's) address; the phone joins the same network | Desk and phone both connect out to a server that passes messages | Sessions started with `--remote-control`; the phone uses claude.ai/code or the Claude app |
| Works from | Anywhere, once the phone is on the private network | Anywhere | Anywhere |
| Services and accounts | The operator's own network (Tailscale has an account and a coordination server; plain WireGuard has neither), and the phone maker's account if the passkey is synced. Nothing of Vantage's | A server someone runs: Vantage would have to run one (against "no cloud service") or ship one for the operator to host | Anthropic's service and a Claude subscription account |
| What the middle sees | Nothing (WireGuard, then TLS) | With end-to-end encryption: timing and size | The whole session |
| What it covers | Vantage's list of what waits, across projects and agents; every chat Vantage hosts | Same as T1 | Claude sessions with it on, each on its own |
| Build cost | An HTTPS listener, pairing, the phone page | T1's parts plus a relay protocol, end-to-end encryption and a server | None for terminal sessions (a profile argument); a probe for chats |
| Fits "local, no cloud service, no account" | Yes, for Vantage itself | No, unless the operator hosts it | No; and outside Vantage's control |

**Recommendation: T1**, the direct form of the roadmap's reference designs (Orca's `orca serve` with pairing;
Herdr's one-client-many-servers model: each desk runs its own endpoint with its own pairing, so one desk
being unreachable never affects another; a phone page that merges several desks is not in the first build). T2 adds a
server Vantage would have to run or ship, for reach the private network already gives; it is kept as a later
option with end-to-end encryption if the owner ever wants Remote Control without a VPN. **T3 needs no Vantage
code** and can be had today through a launch profile, so question 2 asks whether to offer it as an opt-in
profile for Claude terminal sessions, not as R's transport.

**What T1 needs: an HTTPS name the phone trusts.** A PWA, push and passkeys all need a secure context and a
domain name, not an IP address. Two ways, both outside Vantage: Tailscale issues certificates for a machine's
tailnet name when HTTPS is turned on for the tailnet (`tailscale cert`; from its documentation, not tried in
this lane; such names appear in public certificate-transparency logs), or the operator supplies a certificate
and key for a name of their own. Vantage reads the two files the operator names, and refuses a key file that
other users can read (the same check O4a makes for its token). Without such a name, Remote Control is not
offered (question 3).

**The listener.** HTTPS (TLS 1.3) on one address the operator picks from the desk's interfaces, only a private
one (RFC 1918, the 100.64.0.0/10 range tailnets use, IPv6 ULA); never `0.0.0.0` or a public address. It
accepts connections only from sources in the configured private range and not from the desk's own addresses.
Port forwarding it from a router, or Tailscale Funnel, is unsupported; it would still need a paired passkey, but
it would lose the second wall. It serves the phone page's static files and one WebSocket; nothing else.
Certificates from Tailscale last 90 days (its documentation); 14 days before expiry the desk notifies and the
phone page shows a banner. This is not a raw forwarded
port: it is an authenticated endpoint with a narrow API, and the daemon's pipe is never reachable through it.

## Where the endpoint lives, and whether R depends on O4

| | **In the app's Rust process** (recommended) | In the daemon (O4) | A separate bridge process |
|---|---|---|---|
| Reachable when | Vantage runs (window open or in the tray) | Sessions run, app quit included | Vantage runs |
| Effect on O4a | The daemon is unchanged and the app stays its only client (O4a check 5); but the network now reaches that client, which O4a's table lists as "kept out" (below) | Breaks O4a check 1 (no TCP) and check 5 (one client), and puts network code in the process that holds every session, which has no window to show who is connected | None |
| Cost | A module in the app | Reopens G-O4 | A third program to build, sign and start |

**Recommendation: the app.** The phone's actions become the same calls the Tauri commands make, after the
remote module's own checks. A separate bridge would let the network-facing parsing run with fewer rights (in
an AppContainer, a Windows sandbox); it is a later hardening, not the first build.

**Does R depend on O4? No.** The roadmap expected R to need "something that keeps sessions alive and reachable
when the app's window is not in front". Without O4 that is the app itself in the tray, with one change: today
closing the window quits the app when nothing is busy (`tray.rs:98-103`, `:169-174`), and a chat that finished
its turn is not busy (`channels.rs:773-779`). **While Remote Control is on, closing the window always hides it
to the tray**, so a session that waits for a reply stays reachable. In code: `on_close` (`tray.rs:165-185`)
returns before any tray logic when nothing is live, so it gains a "keep for Remote Control" input that skips
that return. Where no tray can be shown (Linux), today's answer is to ask, with Quit as the first button and a
count of "live sessions" that leaves out idle chats (`tray.rs:176-184`, `:240-245`); with Remote Control on, the
window is minimised instead, without asking. The first time either happens, a notification says "Vantage keeps
running while Remote Control is on", and the tray's Quit item says that Quit also stops Remote Control. So
R-build can be built on in-process hosting. With O4, Quit
leaves sessions running with no app, and then Remote Control is off until Vantage is opened again (question
4); the Quit notification says so. Ordering: if both are built, build R after O4b, because O4b moves the hosts
behind a library seam that R's module should call, rather than being re-plumbed later. That is a soft order,
not a dependency.

**What R assumes from the session-daemon spec (PR #138), exactly:**

1. The app is the daemon's **only client**, with the app's powers (O4a check 5). R adds no client kind to the
   daemon; the remote module is inside the app.
2. The app can get, through `list`, `chatAttach` and the chat events with their `seq`, the state the phone shows
   (cards, status, mode, unread texts). In O4a `Channels` moves into the daemon and the app's commands become
   calls to it, so this is a **requirement on O4b**: the remote module keeps its own mirror of each chat from
   `chatAttach` and the events (as the page does), and checks cards, modes and the keyed flag against it. It
   never talks to the daemon except through the app's connection.
3. "Either the daemon or the app hosts, never both", so the remote module has one host to call.
4. Held items, the frozen protocol core and version skew are untouched by R.

**What R changes in O4a's picture:** O4a's table says "The network, web pages: kept out" (O4a, "Who may
connect"). That stays true of the daemon's pipe, but with R the network reaches the app, which drives the
daemon with full powers; the remote module's checks are then what stands between the two. The owner approves
that under G-R, and it should be noted on G-O4's approval too (question 4).

**What R does not take from it:** the daemon's token. O4a says it "is what Remote Control's pairing could later
build on"; this design does not, because the token is one shared secret for the same user on the same machine,
and a phone needs its own credential that can be revoked alone. **What R does not assume:** that the daemon
notifies anyone (O4a question 6), or that sessions can be reached after Quit.

## UI shell

**A second, narrow shell from the same code, not the desktop UI served remotely.** The desktop UI calls the
whole `SessionsApi`, including `pty_spawn`, and the config backend's `config_set` (`config.svelte.ts:43`);
serving it to a phone would mean stubbing those calls and trusting that no later change wires a stub to a real
call. A phone also needs a different layout.

- **What the phone page is:** a second Vite entry in `cockpit/ui` (for example `remote.html` and
  `src/remote/`), built with the app and bundled as a resource, served by the endpoint. A PWA, so it can be
  added to the home screen and get push.
- **What it reuses:** the conversation's layout, session rows and status marks, `CardFrame` and the display
  helpers, and `whyWaiting` (`alerts.ts:72`) for the line under each row. Agent text, plans included, is
  rendered as plain text, with links shown as their full address and not followed; the desktop's Markdown
  renderer (`markdown.ts:36-47`, `MarkdownBlock`) is not used on the phone.
- **What it writes anew:** small phone cards (permission, question, plan, spawn) that only report the
  operator's choice to the `RemoteApi`. The desktop cards import `answers.ts` and render plans as Markdown
  (above), so they are not reused, and the desktop's code is not changed for the phone. The composer is a
  plain text box: no slash menu (the desktop's keeps per-folder state in `localStorage`, `slash.ts:80-93`,
  against "nothing stored on the phone"). The remote entry imports nothing from `@tauri-apps` or `answers.ts`,
  and a build test fails if its bundle does.
- **Its API:** a `RemoteApi` with only the actions in the table below, over the WebSocket. Not a
  `SessionsApi`.
- **Screens:** Waiting on you (with Running and Idle below, as the sidebar sorts them); a chat's conversation
  with its cards and composer; Paired devices (this one, sign out, turn Remote Control off). Terminal sessions
  appear in the lists with their status only.
- **Same CSP as the app** (`tauri.conf.json:25`), with `connect-src` limited to the endpoint's own `wss:`
  address.

**Where the list of what waits comes from.** Which sessions wait is decided in the webview (`attention.ts:111`),
and C8's alerts run there too. For the phone's display, the webview publishes its sorted list (ids, titles,
project names, status, the why-line) to the remote module whenever it changes and at least every 30 seconds;
the phone gets it from there. Push does not use this list (see Push). Every phone action is then
checked by Rust against Rust's own state (the session is hosted, the card is pending in `Channels`, the mode
rule holds), never against the published list. The phone lists what the desk's sidebar lists; the webview,
which can already do everything locally, gains no new power. Whether the webview's timers run while the window is hidden in the
tray is a probe (Tests). **If the published list is older than a minute**, the phone shows the list Rust makes
itself from the hosted chats (below), marked "as Vantage's host sees it"; terminal sessions then show no status.

**Rust's own list of waiting chats.** The remote module marks a hosted chat as waiting from the moment a card
is pending in `Channels`, or from a running-to-idle change it saw itself (`Idle` alone cannot tell a finished
turn from a long-idle chat), until the chat runs again or its card is answered. Push and the fallback list use
this, so neither depends on the webview's timers.

**Where the conversation comes from.** The remote module reads a chat's past turns from the transcript, as the
page does after a reload (`session_transcript`; with O4 the daemon's `chatAttach` gives the rest, O4a "Catching
up" step 6), and follows the live chat events `Channels` emits as a second consumer beside the page. Cards,
status and mode come from `Channels`, never from the webview.

**Which sessions are keyed.** Rust records, at every start, open and reopen of a chat or terminal, whether the
profile it was built from held a key (O9b resolves keys at those points, and rebuilds each reopen from the saved
profile, O9a "At start", point 3), and keeps it with the chat or terminal. Before a phone action, the remote
module also checks the saved profile as it is now, since a phone reply can itself reopen an idle-closed chat
from a profile that has since gained a key. A session whose flag is unknown (with O4, until the mirror has it)
is treated as keyed. Until O9b exists, no session is keyed.

**Keyed sessions never get Claude's own Remote Control.** Chats load the operator's user, project and local
settings (`agent-host/src/channel.ts:32`), and `remoteControlAtStartup` is a settings key (`sdk.d.ts:10497`), so
a keyed chat could otherwise be driven from claude.ai with none of this design's limits. Every keyed chat is
opened with `settings: { disableRemoteControl: true }` (the SDK's `settings` option, `sdk.d.ts:2439`;
`disableRemoteControl`, `:8345`), and every keyed terminal gets the same through `--settings`. Whether that
setting wins over the operator's own settings is a probe; if it does not, keyed profiles are refused while
`remoteControlAtStartup` is set, with a message saying why.

## Authentication: pairing, signing in, re-checks

**Turning it on.** Off by default. Settings → Remote Control → **Turn on**, which asks for the address, the
certificate and key files, and shows a native confirmation (the dialog plugin, as O9a uses) before Rust saves
it. The switch, the address, the file paths and the paired devices are kept by Rust in `<data>/remote/`
(user-only, as O4a's folders), not in `config.json`, so `config_set` cannot turn Remote Control on or add a
device.

**Pairing a phone, at the desk only.**

1. Settings → **Pair a phone** shows a QR code: the endpoint's address with a one-time pairing code (128
   random bits, valid 5 minutes, single use) after `#`, so it is not sent in a request line.
2. The phone opens it, names itself (at most 40 characters, shown as text), and posts the code. The desk's
   native confirmation, not the webview, shows "Pair *name*?" with a 6-digit comparison code, which the phone
   shows too, and says "Refuse if your phone shows no code". Someone who saw the QR code but is not holding the
   phone the owner looks at fails here. A second post of a code already in use cancels that pairing at once and
   tells the desk, so a quicker onlooker cannot win the race unnoticed.
3. The phone registers a passkey for the endpoint's name, with user verification required. Rust keeps the
   public key, the name, the date and whether the passkey is synced (the authenticator says so); the device
   list shows that.

**Signing in.** The phone answers a passkey challenge (single use, 60 s) with user verification. Rust issues a
sign-in token: 256 random bits, held in Rust's memory only, sent as the WebSocket's first message, never in a
URL, a cookie or a log. One live connection per token: a new connection with it ends the old one. It ends after
15 minutes idle or 12 hours, when Remote Control is turned off, or when the device is revoked; all of a device's
sign-ins end with it. On the phone the token lives in the page's memory only, so a phone that discards a backgrounded page
(iPhones often do) asks for the unlock again when it is reopened; the 15 minutes are an upper bound, not a
promise. Failed sign-ins are limited per source address,
with a global limit that turns Remote Control off (threat table, "Brute force").

**Re-checks.** For actions marked so below, the phone asks for a challenge naming the exact action: its kind;
the chat; for a card its id and the answer; for text a hash of the exact text and the chat's mode at that
moment; for a revoke the target device. Rust binds that to a fresh single-use nonce and to the signed-in
credential; the phone's passkey signs it with user verification; Rust checks the signature, that the signed
data's type and origin are the endpoint's, the relying-party hash, and the user-verified flag, and that what is
signed is what is asked, then acts. A re-check cannot be reused for another action or by another device. Text
that waits unread (a queued reply) was checked against the mode at sending; whenever `Channels` records a
higher mode for that chat, whether by `set_mode` or from the SDK's status (`channels.rs:424-429`, `:605`), the
chat's unread phone texts are cancelled and returned to the desk's composer, so none runs in a mode it was not
checked for.
The phone's unlock prompt does not show the action, only the endpoint's name: the binding stops replay, not a
phone page that asks for a different card than it shows. The page is served only by the desk, so such a page
means the desk's files were changed, which is the out-of-scope row of the threat table.

**Revoking.** From the desk (Settings → Paired devices), or from another paired phone (with a re-check). A
device unused for 30 days is revoked by itself. Any signed-in phone can turn Remote Control off entirely
(no re-check: turning it off cannot hurt the owner); turning it back on is desk only. An owner with one phone,
away from the desk, whose phone is lost: removing that phone from the private network (on Tailscale, in its
admin console from any browser) cuts it off at once; Vantage's own revocation follows at the desk.

**A record.** Every pairing, sign-in, refusal and remote action is written to `<data>/remote/remote.log` (time,
device, action, session; never a token, never message text) and listed in Settings. In the conversation each
remote action is marked "from *device*"; while a phone is signed in, the status bar says "Remote: *device*".

## Remote actions

Levels: **Phone** (signed in), **Phone + re-check** (a fresh passkey prompt for this one action), **Desk only**
(the phone shows it and says "answer at your desk"; that is what needs confirmation on the desktop), **Not
offered** (in the first build).

| Action | Level | Notes |
|---|---|---|
| See what waits, runs and idles, across projects | Phone | The webview's list (above). |
| Read a hosted chat's conversation | Phone | Last turns, paged; not stored on the phone. |
| See a terminal session's output | Not offered | Status only. |
| Answer a question card with the offered options | Phone | |
| Answer a question card with free text, deny with a note, "keep planning" with a note | Phone; + re-check in `acceptEdits` or `auto` | Each reaches the agent as text, so it follows the reply rules. |
| Deny a permission card, no note | Phone | |
| Allow a permission card once | Phone + re-check | |
| Approve a plan (the `ExitPlanMode` card) | Phone + re-check | Always into `default`, never `auto` (the desk offers both, `answers.ts:30-33`). |
| Allow a card marked `defaultToNo` | Desk only | Deny is Phone. (`requires_user_interaction` cannot be seen through `canUseTool`; see "What exists today".) |
| "Always allow", "allow for this session", or editing the command before allowing | Not offered | Each adds rules (`updatedPermissions`, `answers.ts:11-20`) or changes what runs without a card. |
| Reply to a chat in `default` or `plan` mode (steer or queue, steering's Mechanism 1) | Phone | Plain text only: Rust refuses text whose first character (after spaces) is `/`, which the CLI would run as a slash command, or that has an `@` followed by a non-space, which it would expand as a file mention (both, `sdk.d.ts:7321`); the phone says "at your desk". Stamped human origin, as typed text is. Reopens an idle-closed chat as a send does today (`channels.rs:16`). "Send now" not offered. |
| Reply to a chat in `acceptEdits` or `auto` mode | Phone + re-check | Plain text, as above. There, a reply can change files or run commands with no card. The phone shows the mode over its composer. |
| Cancel one unread message | Phone | |
| Stop a running turn (as Esc) | Phone | |
| Lower a chat's mode | Phone | Order `plan` < `default` < `acceptEdits` < `auto`; only a strictly lower mode, so `plan` can never be left from the phone except by approving a plan. |
| Raise a chat's mode, change its model | Desk only | |
| End a chat or a terminal session | Phone | Confirmed on the phone. Transcripts are kept. |
| Type into a terminal session | Desk only | Raw keystrokes are commands, with no card in between. |
| Start the agent's spawned session (the spawn card's **Start**) | Desk only | A misled agent could fan out work while the owner is away. |
| Decline it (the spawn card's **Don't**) | Phone | Sent as `spawned { ok: false }`, the only spawn answer the phone can send. |
| Start a new session, resume one Vantage does not host, pick up a handoff, the owner's own spawn | Not offered | Question 8. |
| See changes and diffs, open files or the editor | Not offered | |
| Settings: profiles, keys, workspaces, external sources, Remote Control itself, pairing | Desk only | Turning Remote Control **off** and signing out are Phone. |
| Revoke another paired device | Phone + re-check | |

**How answers are built.** The phone sends only the card's id, the card class it believes it answers, and its
choice: allow, deny (with a note), the chosen options with optional free text, approve or keep planning. Rust
looks the card up in `Channels` and classifies it by its stored `toolName`, since `kind` is only `permission`
or `question` (`chat-types.ts:34`): `AskUserQuestion` is a question card, `ExitPlanMode` a plan card, anything
else a permission card. It refuses a class that does not match, so "allow once" can never approve a plan.
Spawn cards are their own kind, answered by `spawned`, not `chat_answer` (What exists today); the phone can
send only `spawned { ok: false }`. Rust builds the SDK's answer itself, as
`answers.ts` does: allow once with the card's own stored input, unchanged; a question with the card's own
stored questions and answers checked against the offered options (free text only where the card offers
"other"); a plan approval with `setMode: default`. Nothing the phone sends becomes `updatedInput` or
`updatedPermissions` directly.

**Keyed sessions (O9a).** For a session whose profile holds a provider key: see, stop, end, deny with
Vantage's fixed text ("Denied from a phone") and no note, lower the mode, cancel an unread message, and decline
a spawn card. Replying, allowing, notes, question cards and plan cards are desk only, because every text that reaches a keyed agent is a way to ask it for its key, and a stolen,
unlocked phone would make that a remote exfiltration (question 8).

**`auto` mode.** A reply to an `auto` chat can make the agent do whatever its classifier allows, with no card,
which is why every text to it needs a re-check (question 7). The modes checked are those `Channels` reports
at the moment of the action.

**Plain text, not slash commands.** Chats load the operator's user and project settings
(`agent-host/src/channel.ts:32`), so a reply starting with `/` can run a custom command, which can run shell
inline and grant itself tools. The SDK has a per-message flag, `client_composed`, that turns off slash
dispatch and `@` expansion (`sdk.d.ts:7321`), but it also drops the context the CLI attaches to a turn (nested
`CLAUDE.md`, reminders); so Rust refuses such text instead, and `client_composed` is kept as a later option if
the refusal proves too blunt. The setting `disableSkillShellExecution` (`sdk.d.ts:8369-8371`) is a further
later mitigation.

## Push

**When: decided in Rust, apart from the desktop notifications.** C8's alerts (`alerts.ts:89-110`) tell of a
wait only if notifications are on and the window lacks the focus or the session is out of view; an owner who
walks away from a focused window would get no alert, so push cannot hang off them. Instead a push fires when a
wait is still unanswered after **2 minutes** and the desk is idle (no keyboard or mouse for 2 minutes) or its
screen is locked, whatever the desktop notification settings say. The waits are those of Rust's own list of
waiting chats (UI shell), which does not depend on the webview: a wait starts when Rust sees the card or the
running-to-idle change, and each wait is pushed once. Terminal sessions are not pushed; the phone can only see
their status anyway. How idle and lock are read differs per OS (Windows `GetLastInputInfo` and session-lock
messages; macOS and Linux to be probed). At most one push per 5 minutes; later waits in that time are counted
into the next. C8 and push share what a wait is (a card, or a finished turn), not when to tell.

**The channel: Web Push** to the PWA, through the phone maker's push service, with the payload encrypted for
the phone (the Web Push encryption and VAPID standards, RFC 8291 and RFC 8292). The desk needs outbound HTTPS to
that service; the service sees that a message of some size went to that phone, not what it says. The VAPID
private key is made by Rust and kept in the OS credential store under the app identifier, as O9a keeps
provider keys. On iPhones Web Push reaches only a PWA added to the home screen (from Apple's documentation;
not tried in this lane). The Rust crate for sending is chosen in R-build. The push address a phone registers
is accepted only if it is `https:` on a known push service's host (threat table).

**What a push says:** only Vantage's own words, built in Rust from a count: "2 sessions wait for you". Project
names are off by default, because the lock screen shows them (question 10). Never the agent's text, a card's
content or a session title an agent could have set. Tapping it opens the phone page at Waiting on you, which
needs a sign-in.

**Not chosen:** no push at all (the phone checks only when opened), and a self-hosted push server such as ntfy
(another service to run; not checked here).

## Constraints from the provider-key design (O9a, PR #137) a remote client must not break

1. **No key command.** The remote API has no command that reads, sets, replaces or deletes a key
   (`provider_key_*`), or saves a profile (`config_set`, `profile_keyed_set`). (A key an agent prints is point 5.)
2. **No program, argument, environment or profile comes from the phone.** The remote API has no such fields;
   every session it touches is one Vantage already hosts, started from the saved profile.
3. **Native confirmations stay native.** Nothing remote can press, answer or trigger O9a's confirmation dialogs.
4. **Keyed sessions get nothing that reaches the agent as text** (the list under Remote actions): replies, deny
   notes and question answers all do, and typing to a keyed agent can extract its key (O9a, At start, point 5).
5. **What an agent prints can contain a key**, and the phone shows conversations. The phone keeps nothing on
   disk, and pushes and the remote log carry no agent text, so a printed key reaches only the open page.
6. **Spawned children of a keyed chat** need **Start** on their card (O9a, open question 10); that card is desk
   only here, so no keyed session is multiplied remotely.
7. **No keyed session runs Claude's own Remote Control** (`disableRemoteControl`, under UI shell), so that path
   cannot bypass points 4 to 6. This is work for O9b or R-build, whichever comes first.

## What the owner sees

- **At the desk:** Settings → Remote Control: off by default; when on, the address, the certificate's name and
  expiry, Paired devices (name, synced or not, last used, Revoke), and the log. The status bar shows "Remote:
  *device*" while a phone is signed in. Remote actions are marked in the conversation.
- **On the phone:** a sign-in with the phone's unlock; Waiting on you; a chat with its cards, where allowing asks
  for the unlock again; "answer at your desk" on desk-only cards; a push when something has waited 2 minutes
  while the desk is idle or locked.
- **When the desk cannot be reached** (asleep, Vantage closed, network down): the page says "Vantage is not
  reachable" and when it last saw it. Keeping the desk awake is the owner's setting, as Claude's own Remote
  Control asks too.

## Edge cases

| Case | What happens |
|---|---|
| Phone and desk answer the same card | The first wins (`channels.rs:10`); the other sees "answered elsewhere". |
| A card withdrawn while the phone re-checks | The answer comes back `stale`; nothing runs. |
| Certificate expires | Warned 14 days ahead; then the listener stops and Settings says so. Renewing Tailscale certificates by itself is a later convenience. |
| Closing the window while Remote Control is on and nothing is busy | Hides to the tray instead of quitting (today it would quit). |
| The private network's address changes or disappears | The listener stops; it never falls back to another interface. |
| Vantage quits with a phone signed in (with O4) | Sessions keep running; Remote Control stops; the Quit notification says so. |
| The test build and the daily copy on one machine | Separate `<data>` folders, credential entries and ports; the test build refuses the daily copy's address. |
| A session started outside Vantage (another terminal) | Listed with its status, as on the desk; no actions, since Vantage does not host it. |
| A chat in a mode the phone cannot raise | The mode menu offers only lower modes. |

## Tests

**Probes first:** the webview keeps its timers running while the window is hidden in the tray (WebView2, WebKit,
WebKitGTK); whether `settings: {disableRemoteControl: true}` passed by the host beats an operator's
`remoteControlAtStartup`; reading the desk's idle time and screen lock on each OS; a passkey registered
against a tailnet name with `tailscale cert`; how Tailscale Funnel's and `serve`'s connections appear to the
listener; Web Push to an iPhone PWA and an Android browser; for question 2, a Vantage terminal profile with
`--remote-control`, and whether an SDK-hosted chat can turn it on, and who answers a card when both can.

**In R-build:**

- **Rust** (`cargo test`): the endpoint refuses an unpaired device, a missing or wrong token, a re-check reused
  for another card or answer, a wrong `Host` or `Origin`, a source outside the
  private range or from the desk itself, an oversized message, and binding to `0.0.0.0` or a public address; a
  pairing code works once and not after 5 minutes; the per-source and global failure limits; a push address
  off the known hosts; `config_set` cannot change the switch or the devices. Passkey checks with a software
  authenticator. **The action table as a test:** every row at its level, including that an allow carries the
  card's own stored input and no `updatedPermissions`, a question answer outside the offered options is
  refused, a plan approval sets `default`, a card answered as the wrong kind is refused, the phone cannot move
  a chat out of `plan` by a mode change, a reply to an `auto` chat without a re-check is refused,
  `defaultToNo` cards refuse an allow, "allow once" on a plan card is refused (classified by `toolName`), the
  only spawn answer accepted from the phone is `ok: false`, free text and notes to an `auto` chat need a
  re-check, a reply starting with `/` or holding an `@` mention is refused, a mode rise recorded by `Channels`,
  from `set_mode` or from the SDK's status, returns unread phone texts, a keyed chat is opened with
  `disableRemoteControl`, a re-check signed by one device is refused
  for another, a second connection with a token ends the first, a second post of a pairing code cancels the
  pairing, and a keyed session refuses a reply, a note and a question answer, including after a reopen from a
  profile that gained a key.
  **Canary:** agent output containing a marker string never appears in a push payload or in `remote.log`.
  **Push timing:** a wait pushes after 2 minutes with the desk idle and not otherwise, whatever the desktop
  notification settings, and from Rust's state alone with the webview stopped; the 5-minute cap; one push per
  wait. **Close to tray:** with
  Remote Control on, closing the window with nothing busy hides it (minimises it where there is no tray), and
  with it off, today's behaviour is unchanged.
- **UI** (`npx vitest run`): the remote bundle imports nothing from `@tauri-apps` or `answers.ts`; agent text and plans render as text
  (a reply containing `<img onerror=…>`, a Markdown heading or a `javascript:` link does nothing).
- **Hidden-desktop run** of the test build, with a browser using a virtual authenticator (the DevTools
  protocol's WebAuthn domain): pair, sign in, answer a card, reply, stop, and check the desk's conversation shows
  each as "from *device*". The work graph's verify: an unpaired client is refused.
- **Owner smoke from a phone** (R-build's verify).

## Work-graph notes (for whoever next refreshes the graph; this lane does not edit it)

- R-spec's done-when is met by this document if the owner confirms it; its O4a edge stays soft. R-build's O4b
  edge stays soft and becomes "build after O4b if both are built" rather than an expected dependency.
- R-build's `writes` also needs `cockpit/ui/vite.config.ts` (a second entry) and `tauri.conf.json` (the phone
  page as a bundled resource). "outside:remote access endpoint" is the operator's private network and
  certificate, not code. Split into PR-sized nodes, for example: the remote module and listener with pairing
  and sign-in; the phone page; actions and re-checks; push.
- Issue #57 still describes the removed fleet engine and the closed #55 (question 12).

## Open questions for the owner (recommendations, not decisions)

1. **Transport.** T1, direct over your private network (a tailnet or your own WireGuard); T2, a relay; or T3,
   Claude Code's own Remote Control only. *Recommend T1:* no Vantage service or account, nothing in the
   middle sees your sessions, and it covers Vantage's list of what waits across projects.
2. **Claude's own Remote Control as an opt-in, now.** Allow a launch profile that starts Claude terminal
   sessions with `--remote-control`, accepting that those sessions are controlled through Anthropic's service
   and your Claude account, and that none of this spec's rules (action table, re-checks, keyed-session limits)
   apply to them? *Recommend yes, opt-in per profile, never on a keyed profile, after the probe*; it costs no
   code and covers the gap until R-build.
3. **An HTTPS name is required.** Remote Control needs a certificate for a private name (Tailscale's, or your
   own files); no plain-IP fallback. *Recommend yes:* passkeys and push need it, and a weaker fallback would be
   the one attackers use.
4. **Where it lives, and whether R depends on O4.** In the app, so it works while Vantage runs and stops at
   Quit; R does not depend on O4, and is built after O4b only if both are built. With O4 this means the network
   reaches the daemon's one client, the app; that should be noted on G-O4's approval as well. *Recommend yes.*
   The alternative, reach after Quit, would put a network listener in the daemon and reopen G-O4.
5. **Closing the window while Remote Control is on.** It always hides to the tray (on Linux, where there is no
   tray, it minimises without asking), with a notice the first time, so a session that finished its turn stays
   reachable; today closing with nothing busy quits. *Recommend yes*; the cost is a Vantage that keeps running
   when you may think you closed it.
6. **Phone sign-in.** One passkey per phone with the phone's unlock, paired at the desk with a comparison code;
   sign-ins last 15 minutes idle and 12 hours at most; synced passkeys (iCloud Keychain, Google Password
   Manager) accepted and listed as "synced: works on every device of that account"; a device unused for 30 days
   is revoked by itself; any signed-in phone can turn Remote Control off with no re-check; 50 failed sign-ins
   in an hour from all sources turn it off, and only the desk turns it back on (so someone else on a shared
   tailnet could switch it off while you are away, though not get in). *Recommend as proposed.* Refusing
   synced passkeys would refuse most iPhones; accepting them makes that account part of what guards your
   sessions.
7. **The action table** as listed under Remote actions, including a re-check for every text to an `auto` or
   `acceptEdits` chat, and plain-text replies only (no slash commands, no `@` mentions). *Recommend approving
   it as proposed.*
8. **Keyed sessions** remotely: see, stop, end, lower the mode, cancel, decline a spawn, and deny with fixed
   text; nothing that reaches the agent as text; and never Claude's own Remote Control. *Recommend yes.*
9. **Starting sessions from the phone** (new, resume, pick up a handoff, your own spawn). *Recommend not in the
   first build*; each starts a process remotely and needs its own rules.
10. **Push.** Web Push through the phone maker's push service, Vantage's own words only, for hosted chats,
    after a wait has gone unanswered 2 minutes while the desk is idle or locked; project names on the lock
    screen? *Recommend Web Push, and no project names by default* (a setting turns them on).
11. **A remote module in the app's own process**, rather than a separate low-rights bridge. *Recommend the app
    for the first build*, the bridge as later hardening.
12. **Issue #57** ("Remote Control: brainstorm then spec (after Phase-2 auth lands)") describes `fleetd` and
    the closed #55. *Recommend rewriting it in place* as "Remote Control: build per the approved spec (after
    G-R)", linking this spec, so the roadmap's and graph's `#57` links stay valid; close it when R-build merges.
    The alternative is to close it and open a new issue at G-R.

## Design Critique Log

### Author's hostile re-read

Read against the code and the three input specs, looking for claims stated as fact and powers the phone gets
by accident. Found and fixed: `chat_answer` takes the SDK's result object whole, so a phone could have sent
"always allow" → Rust builds the answer, and the table forbids both fields. Remote Control's switch and devices
first sat in Settings, which `config_set` writes → kept by Rust outside `config.json`. The waiting list was to
be recomputed in Rust → it stays in the webview, with every action checked against Rust's state, so the logic
lives in one place without the list becoming an authority. Tailscale certificates, iPhone Web Push and the
behaviour of Claude's Remote Control with SDK chats were stated as fact → marked as from documentation or
unverified, each with a probe. "R depends on O4" was the roadmap's expectation; the tray already keeps the
process alive while sessions run → no dependency, with the order after O4b stated as soft. The daemon's token
was a tempting base for pairing → rejected, with the reason. Push text could have carried a session title an
agent set → counts only, project names behind a setting. A phone's spawn **Start** would let a misled agent
multiply keyed sessions → desk only.

### Critique Round 1

An independent reviewer checked every citation against the code, both input specs, the SDK types and the CLI's
help; 6 blocking and 14 advisory findings, all addressed. Blocking: (1) keyed sessions could still be typed to
through a deny note, a free-text question answer or a "keep planning" note, each passed to the agent
(`answers.ts:22-28`) → keyed sessions get only a fixed-text deny; question and plan cards are desk only there.
(2) The table said an allow never carries `updatedInput`, but allow once sends the card's input back and a
question's answers are `updatedInput`; a plan approval with no mode left the CLI to choose one, possibly
raising it → Rust builds every answer per card kind from the stored card, checks the kind, and a plan approval
sets `default`. (3) The stolen-phone row counted only the 15-minute idle limit, not the 12-hour one, while a
reply to an `auto` chat runs commands with no card → replies to `auto` and `acceptEdits` chats need a re-check,
and the row states 12 hours. (4) "While a session is alive the app runs" was false: a chat that finished its
turn is not busy, so closing the window quits (`tray.rs:98-103`, `channels.rs:773-779`) → with Remote Control on,
closing always hides to the tray; the O4 answer now rests on that. (5) Push hung off C8's alerts, which never
fire for a focused window or with notifications off → push is decided in Rust from the desk's idle time or
screen lock, apart from desktop notifications, with Rust's own list as the fallback. (6) Synced passkeys bring
the phone maker's account into the trust base → a threat row, the device list says what "synced" means, and
removing the phone from the tailnet is named as the away-from-desk kill switch. Advisory, taken: push addresses
only on known push hosts; `requires_user_interaction` is invisible to `canUseTool`, so the table relies on
`defaultToNo`; the phone renders plain text, not the desktop's Markdown; modes ordered so `plan` cannot be left
by a mode change; O4a's "network kept out" is stated as changed for the app and flagged for G-O4; source-range
and desk-address checks against Funnel, per-source rate limits instead of one global switch-off, connection
and message caps, tailnet ACLs; Claude's Remote Control facts corrected (32 concurrent sessions, claude.ai
projects can start work, auto mode for those) and question 2 says the action table does not apply to it;
Herdr's model quoted correctly, several desks left out of the first build; the keyed flag recorded by Rust at
start; how the conversation reaches the remote module; a fallback list if the webview is throttled; the
device name capped and the comparison code in the native dialog; a certificate expiry warning; the limit of
what a re-check binds; `config_set` is called from `config.svelte.ts:43`, not `SessionsApi`.

### Critique Round 2

A fresh reviewer, looking for contradictions the revisions introduced and remaining accidental powers; 3
blocking and 8 advisory findings, all addressed. Blocking: (1) a reply is a command line, not just text: chats
load user and project settings (`channel.ts:32`), a leading `/` runs a custom command that can run shell and
grant tools, and `@path` is expanded, so "any tool still needs a card" was false → Rust refuses phone text
starting with `/` or holding an `@` mention, the threat row is corrected, and `client_composed` is named as the
later alternative with its cost. (2) The `auto`/`acceptEdits` re-check could be bypassed by a deny note, a
free-text answer or a keep-planning note → every text to such a chat needs a re-check; offered options and a
note-less deny stay Phone. (3) The keyed flag was recorded only at start, but a reopen rebuilds from the saved
profile, and a phone reply can trigger that reopen → recorded at every open and reopen, checked against the
saved profile before each action, unknown treated as keyed. Advisory, taken: cards classified by `toolName`
(plan and spawn cards are permission cards by `kind`); the published list carries the `Waiter` fields push
needs, the fallback defines a wait from a card or a running-to-idle change, and pushes are per session across
both lists; the close-to-tray change names `on_close`'s new input, Linux minimises instead of asking, and a
first-time notice; re-checks bind text by hash, the mode, a revoke's target and the signed-in credential, with
the WebAuthn checks listed, and raising a mode returns unread phone texts; a second post of a pairing code
cancels the pairing; the message counter, which added nothing inside TLS, is replaced by one connection per
token; the O4 assumption is restated as a requirement on O4b (a mirror in the app); no slash menu on the phone;
"In short" made consistent on `defaultToNo` and revoke; the membership test's "resume" addressed.

### Critique Round 3

A fresh reviewer, looking for contradictions two rounds of patching had introduced, scope creep and
readability; 4 blocking and 7 advisory findings, all addressed. Blocking: (1) the desktop cards import
`answers.ts` and render plans as Markdown (`PermissionCard.svelte:5`, `PlanCard.svelte:4-5`), so they could not
be reused under the doc's own rules → the phone gets small cards of its own that only report a choice, plans
as plain text, and the desktop code is not changed. (2) Claude's own Remote Control could bypass the
keyed-session rules, since chats load user settings and `remoteControlAtStartup` is a setting → keyed chats and
terminals are opened with `disableRemoteControl`, as O9a constraint 7, with a probe and a test. (3) Returning
queued phone texts was tied to a desk mode change, but `Channels` also takes a mode from the SDK's status
(`channels.rs:424-429`) → any recorded rise triggers it. (4) Spawn cards are not `canUseTool` cards: the tool is
in `allowedTools` and answered by `spawned` → described as their own kind, and the phone can send only
`spawned { ok: false }`. Advisory, taken: push now comes from Rust's own chat state alone, which removes the
two-list dedupe and the dependence on the webview's timers; the webview republishes its display list every 30
s; leftovers removed (the message counter in Tests, "spawn cards" in "In short", O9a constraint 1 reworded
against constraint 5) and the keyed list made complete; "allow for this session" named beside "always
allow"; decisions moved out of the body into the questions (close-to-tray as its own question 5; auto-revoke,
the global switch-off and phone turn-off in question 6); citations fixed (four files import `@tauri-apps`;
slash dispatch cited from `sdk.d.ts:7321`; `disableSkillShellExecution` named as a later mitigation); the
idle sign-in described honestly for phones that discard background pages; T1 to T3, the modes, CSP, nonce,
relying party, ACL and the roadmap item names defined under "Words used here"; the membership sentence
rewritten. The reviewer judged the doc ready for the owner once the blocking items were fixed.
