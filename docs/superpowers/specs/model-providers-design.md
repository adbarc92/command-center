---
type: spec
status: built
updated: 2026-12-06
---

# Model providers: where keys are kept, which agents use which providers, how a launch profile applies them — design

**Date:** 2026-12-06 · **Status:** built (approved 2026-12-06 in decision 0012, gate G-O9; O9b built in PR #153,
O9c follow-ups in PR #170). · **Security-sensitive:** under
[decision 0008](../../decisions/0008-owner-approves-each-security-design.md) this spec needs the owner's
approval (graph gate G-O9) before any building starts; a merge review does not stand in for it.
· **Roadmap:** O9 (work-graph node O9a; the build is O9b, after G-O9) · **Relates to:** O6 (more session
sources, [O6a research](../../research/2026-12-06-o6a-antigravity-session-history.md)), O15 (cross-provider
verification).

## What the owner asked

Settings for connecting agents to different model providers, including models that run on this computer or
on the local network (ROADMAP O9, requested 2026-11-30). Open when this was written: where keys are kept
(not in `config.json`), and which agents work with which providers.

## Words used here

- **Provider:** the service that runs the model an agent talks to: Anthropic, Amazon Bedrock, Google Vertex
  AI, Microsoft Foundry, OpenAI, Google's Gemini API, a gateway (a proxy in front of one of those), or a
  model server on this computer or the local network (Ollama, LM Studio).
- **Key:** any secret that lets an agent use a provider: an API key, a bearer token, a gateway token.
- **Key reference:** what `config.json` holds in place of a key: a name that says where the key is, never
  the key.
- **Launch profile:** an entry in `config.json` that says which program a session runs, with which
  arguments and environment variables (`config.rs:71-84`).
- **Webview:** the part of Vantage that draws the window (the Svelte code). It talks to the Rust side
  through commands (Tauri's IPC, inter-process calls). This design treats it as untrusted with keys.
- **Credential store:** the operating system's own place for passwords: Windows Credential Manager
  (encrypted with DPAPI, Windows' per-user data protection), macOS Keychain, Linux Secret Service.
- **Scrub:** Claude Code's `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, which removes credentials from the
  environment of the commands the agent runs.
- **Redacting `Debug`:** Rust's debug printing (`{:?}`) changed for one type so it prints `<redacted>` in
  place of values.

## In short (proposal)

1. **Vantage never talks to a provider.** It only starts agents. A provider takes effect through the
   environment variables (and, for terminal sessions, the arguments) a launch profile gives the agent.
2. **Keys live in the operating system's credential store** (Windows Credential Manager, macOS Keychain,
   Linux Secret Service), written and read only by Rust. `config.json` keeps a key reference per variable,
   in a new profile field `secretEnv`. In the first build only Claude Code profiles may hold a key.
3. **Where an agent has its own login** (Claude Code's `/login`, `codex login`, Antigravity's sign-in),
   Vantage stores nothing and the profile only picks the provider. This is the default.
4. **Keys are resolved in Rust at start**, from the saved profile. The webview sees a key once, while the
   operator types it, and can never read one back. A profile that holds a key runs the program, arguments
   and environment saved in it (the webview supplies only new-or-resume, the session id, the folder and a
   checked prompt), and those, and the key itself, change only after a native confirmation.
5. **Presets** fill a profile for each provider an agent is known to work with (matrix below), including
   Ollama and LM Studio on this computer and a server on the local network.

## How it works today

- **Where `config.json` is:** `<app_config_dir>/config.json` (`config.rs:1`, `config.rs:252-256`), plain
  JSON, written atomically (`config.rs:166-215`). Fields it does not know survive a round trip
  (`config.rs:46-48`, `config.rs:82-83`), so a new profile field is safe to add.
- **What it holds:** workspaces, launch profiles, the default profile, UI state, the editor setting
  (`config.rs:29-49`; contract in `types.ts:250-259`). The defaults are a Claude Code profile and a plain
  terminal (`config.rs:86-115`).
- **A launch profile already carries environment variables:** `env: Option<HashMap<String, String>>`
  (`config.rs:80-81`, `types.ts:236`). The settings form cannot edit it (`settings.ts:82-92` has no env
  field); today it is set by editing `config.json` by hand.
- **Terminal sessions:** the UI copies `profile.env` into the `pty_spawn` request (`store.svelte.ts:1858`,
  `store.svelte.ts:2259`). Rust lays the request's variables over its own environment and starts the
  program (`pty/mod.rs:741-805`; the loop at `pty/mod.rs:797-799`). The `PtyInfo` sent back to the UI has
  the program and its arguments but no environment (`pty/mod.rs:85-94`).
- **Chat view sessions:** Rust builds the chat from the saved profile, env included (`commands.rs:33-78`),
  and sends it to the Node helper over its stdin as `HostCommand::Open { env, .. }` (`protocol.rs:40-50`);
  the helper passes it to the Agent SDK on top of its own environment (`agent-host/src/channel.ts:36`). A
  chat refuses a profile that passes any argument besides the session id and resume flags
  (`commands.rs:93-111`), so **a chat can take a provider only through environment variables**.
- **Logs:** the helper's stderr goes to `agent-host.log` in the app's log folder (`commands.rs:209-216`,
  `agent_host/mod.rs:86`); every `console` method in the helper writes to stderr (`agent-host/src/main.ts:66-68`).
  Rust's log plugin is on only in debug builds (`lib.rs:199-204`). Nothing logs an environment today, but
  `OpenRequest`, `HostCommand` and `PtySpawnRequest` all derive `Debug` with their env inside
  (`channels.rs:186-196`, `protocol.rs:32`, `pty/mod.rs:65`), so one `{:?}` would print every value.
- **Session sources:** only Claude Code (`sessions.rs:31`). Codex and Antigravity can run today as plain
  terminal profiles, without a session list or resume from Vantage (O6 covers that).

## Which agents work with which providers

Checked on this Windows machine on 2026-12-06 against Claude Code 2.1.337, Codex CLI 0.118.0 and
Antigravity CLI (`agy`) 1.5.25, from each CLI's `--help` (and `agy changelog`) and the official docs named
in the notes. **"yes"** names its evidence; **"unverified"** means no official source or help text was
found and nothing was tried; **"no"** means the agent has no such setting as far as the sources show.

| Provider | Claude Code, terminal | Claude Code, chat view | Codex CLI | Antigravity (`agy`) |
|---|---|---|---|---|
| Anthropic, subscription login | yes, its own `/login` [a] | yes, same login | no | no |
| Anthropic API key | yes, `ANTHROPIC_API_KEY` [a][b] | yes [a] | unverified: no built-in provider per [d] | unverified |
| Gateway or proxy | yes, `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` [a][b] | yes, env only | unverified: `model_providers.<id>` with `base_url` and `env_key`, Responses API only, per [d] | yes, "enterprise model gateway" (admin setting; personal use unverified) [e] |
| Amazon Bedrock | yes, `CLAUDE_CODE_USE_BEDROCK` [a][b] | yes, env only | unverified | no |
| Google Vertex AI | yes, `CLAUDE_CODE_USE_VERTEX` [a][b] | yes, env only | unverified | yes for Gemini models, `AGY_ADC_AUTH` (Application Default Credentials) [e] |
| Microsoft Foundry | yes, `CLAUDE_CODE_USE_FOUNDRY` [a][b] | yes, env only | unverified | no |
| OpenAI | no | no | yes, `codex login` (ChatGPT or `--with-api-key`) [c] | no |
| Gemini API | no | no | no | yes, `GEMINI_API_KEY`; Google sign-in is the default [e] |
| Ollama, this computer | yes [f] | expected (same CLI under the SDK), not tried | yes, `--oss --local-provider ollama` [c] | unverified |
| LM Studio, this computer | yes [g] | expected, not tried | yes, `--oss --local-provider lmstudio` [c] | unverified |
| Server on the local network | expected: the same variables with the server's address; not tried [f] | expected, not tried | unverified: a custom provider's `base_url` per [d]; `--oss` against another computer unverified | unverified |

Notes:

- [a] Claude Code docs, *Authentication* (code.claude.com/docs/en/authentication): the precedence order is
  cloud provider (`CLAUDE_CODE_USE_*`), then `ANTHROPIC_AUTH_TOKEN`, then `ANTHROPIC_API_KEY`, then
  `apiKeyHelper`, then `CLAUDE_CODE_OAUTH_TOKEN`, then Anthropic profiles, then the `/login` subscription.
  (*Anthropic profiles* are named credential files written by Anthropic's `ant` command-line tool or set
  up for Workload Identity Federation, kept in `%APPDATA%\Anthropic` on Windows and chosen with
  `ANTHROPIC_PROFILE`; Vantage neither reads nor writes them.)
  These variables "apply to the CLI and the surfaces that wrap it, including … the Agent SDK", which is
  what the chat view runs. In interactive mode Claude Code **asks once** before using `ANTHROPIC_API_KEY`.
  Its own login is kept in `%USERPROFILE%\.claude\.credentials.json` on Windows and in the Keychain on macOS.
- [b] Claude Code docs, *Environment variables* (code.claude.com/docs/en/env-vars): `ANTHROPIC_BASE_URL`,
  `ANTHROPIC_AUTH_TOKEN`, `AWS_BEARER_TOKEN_BEDROCK`, `ANTHROPIC_VERTEX_PROJECT_ID`,
  `ANTHROPIC_FOUNDRY_API_KEY`, `ANTHROPIC_FOUNDRY_RESOURCE`, `ANTHROPIC_MODEL`,
  `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL`, `CLAUDE_CONFIG_DIR`, and
  `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` ("strip credentials from the environments of the subprocesses Claude
  Code starts, such as Bash commands, hooks, and stdio MCP servers"). **A value in a Claude settings file's
  `env` block replaces the shell's in most sessions**, so a user's `~/.claude/settings.json` can override
  what a profile sets. Which region variables Bedrock and Vertex require was not read here: the presets in
  O9b take them from the provider pages (*Amazon Bedrock*, *Google Vertex AI*) at build time.
- [c] `codex --help` (0.118.0): `--oss` "select the local open source model provider … verifies a local LM
  Studio or Ollama server is running", `--local-provider <lmstudio|ollama>`, `-m/--model`, `-p/--profile`,
  `-c key=value`. `codex login --help`: `--with-api-key` reads the key from stdin. Whether Codex also reads
  `OPENAI_API_KEY` straight from the environment was not checked.
- [d] **Source not confirmed as official, so everything cited to [d] is unverified.** Fetched from
  developers.openai.com/codex/config-reference, which answered with a permanent redirect (HTTP 308) to
  learn.chatgpt.com/docs/config-file/config-reference; that the target is OpenAI's own documentation was
  not confirmed. It describes:
  `model_providers.<id>` with `name`, `base_url`, `env_key` ("the environment variable that supplies the API
  key"), `wire_api` (only `responses`), `auth` (a command that prints a token); built-in ids `openai`,
  `ollama`, `lmstudio`; `cli_auth_credentials_store` = `file | keyring | auto | ephemeral`. Provider
  settings must be in the user's config, not a project's. That page may describe a newer Codex than 0.118.0.
- [e] `agy --help` (1.5.25): `--model`, `--settings` (a session-only JSON of `settings.json` keys), `agy
  models`. `agy changelog` mentions `GEMINI_API_KEY` sessions, `AGY_ADC_AUTH`, Vertex AI pay-as-you-go,
  `customModels` in `settings.json`, `"modelProvider"` in `settings.json`, an enterprise model gateway
  (`AGY_LLM_GATEWAY_MODELS`, `https://` required unless it runs on `localhost`), and admin model lists that
  can include non-Gemini models. No official page was read; how a personal user points `agy` at a gateway or
  a local server is **unverified**. Wrapping Antigravity raises the terms-of-service question in O15.
- [f] Ollama docs, *Claude Code* (docs.ollama.com/integrations/claude-code): `ANTHROPIC_BASE_URL=http://localhost:11434`,
  `ANTHROPIC_AUTH_TOKEN=ollama`, `ANTHROPIC_API_KEY=""`, then `--model <model>` (Ollama serves an
  Anthropic-compatible API). Ollama FAQ: it listens on 127.0.0.1:11434 unless `OLLAMA_HOST` says otherwise,
  so a server on another computer must be set up to listen on the network first.
- [g] LM Studio docs, *Claude Code* (lmstudio.ai/docs/integrations/claude-code): `lms server start --port 1234`,
  `ANTHROPIC_BASE_URL=http://localhost:1234`, `ANTHROPIC_AUTH_TOKEN=lmstudio` (or a real token when "Require
  Authentication" is on), `CLAUDE_CODE_ATTRIBUTION_HEADER=0`; served at `POST /v1/messages`.

The Gemini CLI (0.11.2) is also installed; it is not a session source or a profile today and was not
checked. **Local model quality:** a local model has to handle Claude Code's or Codex's tool calls and long
context (both vendors' pages recommend 25k-64k tokens or more); whether a given model does is the
operator's test, not Vantage's.

## Where keys are kept: options

| | **A. OS credential store, written by Vantage** | **B. Reference to an environment variable the operator manages** | **C. Leave it to the agent's own login** |
|---|---|---|---|
| What `config.json` holds | `{"keychain": "<key id>"}` | `{"fromEnv": "MY_GATEWAY_TOKEN"}` | nothing |
| Where the key is | Windows Credential Manager (generic credential), macOS Keychain, Linux Secret Service | wherever the operator put it: a user variable (on Windows stored in plain text under `HKCU\Environment`), a shell profile, a secret manager that exports it | the agent's own store [a][c] |
| How it is entered | a password field in Settings, once | outside Vantage | the agent's login command |
| Read at | each start, by Rust | each start, from Vantage's own environment, which is fixed when Vantage starts | by the agent |
| Encrypted at rest | yes (DPAPI on Windows, Keychain, Secret Service) | depends on where; usually no | Claude Code on Windows: a file in the profile (no) [a]; Codex: `keyring` or `file` [d]; `agy`: unverified |
| Who can read it | any program running as the same user on Windows and Linux; on macOS, apps the Keychain item allows | any program running as the same user, and everything started from that environment | as the agent's store allows |
| Works per profile | yes: one key per reference | yes, if each key has its own variable name | Claude Code: one login per `CLAUDE_CONFIG_DIR` [a]; others unverified |
| Failure | Linux with no Secret Service running: no store, so say so (no silent plain-file fallback) | the variable is missing when Vantage starts: say which | the agent asks to log in |
| Cost to build | a credential crate or `windows-sys` calls (`windows-sys` is already a dependency, `Cargo.toml:55`), a few Tauri commands, settings UI | small: a lookup at start | none |

**Recommendation: C where the agent has a login of its own, A for keys the operator gives Vantage; not B.**
A is the only option that keeps a key out of plain-text files without asking the operator to run anything,
and it lets the settings form say "saved" without ever showing the key. C needs no storage at all and is the
default for the Claude Code, Codex and Antigravity subscription logins. B looks cheap but is not: on Windows
a persistent user variable is plain text in the registry, and the source variable sits in Vantage's own
environment, so every terminal and agent Vantage starts, keyed or not, inherits it under its own name
(`pty/mod.rs:745-757`, `channel.ts:36`) and Claude Code's scrub [b] may not recognise a custom name. If the
owner wants B anyway (open question 3), Rust must remove every source name from **every** start, keyed or
not.

Not proposed: **a helper command** that prints the key (Claude Code's `apiKeyHelper` [a], Codex's `auth`
[d]). Vantage would run an arbitrary command from `config.json` on every start; both agents already offer it
in their own settings, where it runs under the agent's own rules. Open question 4.

What A does **not** protect against: on Windows, any program the user runs can read the user's generic
credentials, and any process running as the same user can read the environment of any other process of
that user, the agents Vantage starts included. A keeps keys out of
`config.json`, backups and copies of it, screenshots of Settings and logs; it is not a defence against
malware running as the user. This is the same footing as the agents' own stores.

**The webview is treated as untrusted for keys.** Today it chooses the program and arguments of every
terminal (`pty/mod.rs:66-83`) and can save any config (`config.rs:275-284`). Without the rules under *At
start* and *Who may change a keyed profile*, a script in the webview could start `cmd /c set` under a keyed
profile and read the key in the terminal output, or point the profile at another address.

## How a launch profile applies a provider

### What a profile holds

Two new optional fields beside `env` (`config.rs:73-84`, `types.ts:227-239`); unknown-field round trips
(`config.rs:82-83`) keep older builds from dropping them:

```json
{
  "id": "claude-gateway",
  "label": "Claude Code · team gateway",
  "program": "claude",
  "newArgs": ["--session-id", "{sessionId}"],
  "resumeArgs": ["--resume", "{sessionId}"],
  "source": "claude-code",
  "env": { "ANTHROPIC_BASE_URL": "https://gateway.example", "ANTHROPIC_MODEL": "claude-sonnet-x" },
  "secretEnv": { "ANTHROPIC_AUTH_TOKEN": { "keychain": "team-gateway" } },
  "provider": "claude-gateway"
}
```

- `env`: **non-secret** values only: base URLs, model names, region and project ids, switches such as
  `CLAUDE_CODE_USE_BEDROCK=1`, and the fixed placeholder tokens local servers expect (`ollama`, `lmstudio`).
- `secretEnv`: variable name → key reference (`{"keychain": id}`). Never a value.
- `provider`: the preset the profile was made from, for the form to show; it changes nothing at start.

Models go in `env` (`ANTHROPIC_MODEL`), not in `--model`, for Claude Code profiles, so the same profile
works in the chat view, which takes no extra arguments (`commands.rs:93-111`). Codex and Antigravity
profiles may use arguments (`--oss`, `--local-provider`, `-m`, `-c model_provider=…`, `agy --model`), since
they run only in terminals. **Never a key in an argument:** arguments are visible to other processes and are
sent to the UI in `PtyInfo` (`pty/mod.rs:85-94`).

### At start

The rule: **for a profile that holds a key, everything that decides where the key goes comes from the saved
profile, never from the webview.** Only Claude Code profiles may hold a key in O9b (Codex and Antigravity
use their own logins, option C), because only Claude Code has a known way to keep the key from the agent's
tools (point 5).

1. **The UI saves first.** Settings are saved on a delay (`config.svelte.ts:163-168`); before `pty_spawn`
   or `chat_open` the UI calls `flush()`. The UI sends a profile id with every start, the plain terminal
   included (`store.svelte.ts:1860`), so Rust always reads the saved config. If it cannot be read, an agent
   start is refused ("The settings file cannot be read, so Vantage cannot tell which keys this profile
   needs"); a plain terminal (empty `program`) still starts, with nothing resolved.
2. **Terminal, profile with a `secretEnv`.** `pty_spawn` (`pty/mod.rs:1392`):
   - takes the **program, arguments and environment from the saved profile**; the request's `program`,
     `args` and `env` are ignored, apart from the values it checks: a new **`resume` flag**, which picks
     `newArgs` or `resumeArgs` (the request has none today, `pty/mod.rs:65-83`; `OpenArgs` has one,
     `commands.rs:26`), the session id (`is_session_id`, as `plan_open` does at `commands.rs:50`), the
     folder, and an optional prompt. The prompt is the one trailing argument the UI adds for Claude Code
     (`store.svelte.ts:1951`, `handoffs.ts:30-35`), capped in length. It can be the operator's own chat text
     (`store.svelte.ts:1951`), so one starting with `-` is not refused but given a leading space, so that it
     cannot be read as an option such as `--settings=…` (that Claude Code's parser treats it as text is to
     be checked in O9b);
   - resolves each reference from the credential store. The values go to `start` as a separate parameter
     of a redacting type, not inside `PtySpawnRequest` (which derives `Debug`, `pty/mod.rs:65`), and are set
     last;
   - **removes inherited variables that would send the key elsewhere or outrank it** [a]: any inherited
     `CLAUDE_CODE_USE_*`, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY` the profile does not set itself,
     and any inherited endpoint override the profile does not set itself, since each could send the key to
     another address: `ANTHROPIC_BASE_URL`, `ANTHROPIC_BEDROCK_BASE_URL`, `ANTHROPIC_VERTEX_BASE_URL`,
     `ANTHROPIC_FOUNDRY_BASE_URL`, and the others the env-vars page lists [b]
     (`ANTHROPIC_BEDROCK_MANTLE_BASE_URL`, `ANTHROPIC_AWS_BASE_URL`, `ANTHROPIC_GOOGLE_CLOUD_BASE_URL`).
     Names are compared without case
     on Windows, as the existing lookup does (`pty/mod.rs:748-753`).
3. **Chat.** `plan_open` (`commands.rs:33-78`) already builds from the saved profile and checks the
   session id. `HostCommand::Open` (`protocol.rs:40-50`) gains a list of names to remove, since the helper
   lays `env` over its own environment (`channel.ts:36`) and a map of values cannot remove anything. The
   chat keeps the **profile id and references**, not values: today `Channel.env` keeps everything it was
   opened with and resends it on every reopen (`channels.rs:208`, `channels.rs:276`, `channels.rs:313`,
   `channels.rs:559-575`). Each open command is built again from the saved profile, so a replaced or
   removed key, or a changed profile, applies at the next reopen. (The chat's model picker still sets the
   SDK's `model`, `channel.ts:40`, over a profile's `ANTHROPIC_MODEL`; a model name is not a route for a
   key, so this design leaves it.)
4. **A reference that cannot be resolved stops the start** with a message that names the profile and the
   variable ("The key for Claude Code · team gateway is not saved on this computer"). It never starts
   without it: Claude Code would quietly fall back to the next credential in its order [a] and bill
   another account.
5. **Every keyed start gets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`** [b], set over any saved value, so the
   agent's Bash commands, hooks and stdio MCP servers do not inherit the key, and "run `set`" typed into
   the session (the webview can type, `pty/mod.rs:1409`) does not show it. **This is a mitigation, not a
   guarantee:** a command can still read its parent's environment (on Linux `/proc/<parent>/environ`; on
   Windows, the parent process's memory), so whoever can type to a keyed agent can ask it to reveal the key.
6. A profile without `secretEnv` starts exactly as today.
7. **Only Claude Code profiles hold keys:** Rust refuses to attach a key to, or save a keyed profile as,
   anything but `source: "claude-code"` with a program that is Claude Code by the rule of `isClaudeProgram`
   (`handoffs.ts:14-17`, a file-name match). The name match alone does not prove what the program is
   (`node_modules\.bin\claude.cmd` matches), which is why the confirmation shows the full path.

A running terminal keeps the environment it was started with: replacing a key changes the next start,
not a process that is already running.

**Spawned sessions (O17).** In the spawn-into-tabs design a child chat takes its folder, profile and model
from its parent ([`2026-12-06-spawn-sessions-into-tabs-design.md`](2026-12-06-spawn-sessions-into-tabs-design.md),
Mechanism, point 3), so the agent in a keyed chat can start more keyed chats. Each one still goes through
`plan_open` and the saved profile, so the key goes to the same place and nowhere else, and each needs the
owner to press **Start** on its card (that design, line 26), within its limits (3 children per parent, 6 in
the app, proposed there). What it adds is use, not exposure: more sessions billed to the key, and the
**Start** card is in the window, which this design does not trust with keys. Open question 10.

### Who may change a keyed profile

`config_set` saves the whole config the webview sends (`config.rs:275-284`), UI state included, and the UI
saves often. So:

- **`config_set` keeps the saved keyed fields.** For a profile that has a `secretEnv` on disk, Rust keeps
  the saved `program`, `newArgs`, `resumeArgs`, `env`, `source` and `secretEnv` and ignores the incoming
  ones; an incoming `secretEnv` on any profile is dropped. It returns the config as saved, so the UI shows
  what is really there. Deleting a keyed profile through `config_set` is allowed (a delete cannot send a
  key anywhere) and Rust deletes its keys.
- **Keyed fields change only through `profile_keyed_set`**, a Rust command that shows a native
  confirmation (the dialog plugin is already used, `config.rs:286-297`) **before** it takes the config
  lock, then loads, applies and saves. Declining changes nothing. Labels can be edited by the webview, so
  the dialog shows what cannot be faked: the full program path, the arguments, the base URL and the
  variable names that hold keys.
- **Keys are attached and replaced only by Rust, with the same confirmation.** `provider_key_set
  {profileId, variable, value}` stores a value the operator typed and writes the reference into that
  profile; replacing a key asks first too, since swapping in another account's token would bill and log
  the operator's work under that account. Because no other path can write `secretEnv`, a new profile that
  reuses a deleted profile's id starts with no key.

### The credential store

- **One entry per profile and variable**, its id made by Rust, deleted with its profile. Two profiles that
  use the same key each hold a copy; no sharing, so no list of users to keep.
- Service name derived from the app identifier (`com.command-center.fleet`, `tauri.conf.json:5`) plus
  `.provider-key`, so a test build under its own identifier never touches the daily copy's keys. Windows:
  a generic credential, persisted on this computer only (not roamed); the blob limit is 2,560 bytes,
  ample for API keys.
- Commands, none of which returns a key: `provider_key_set` (above), `provider_key_replace {id, value}`,
  `provider_key_status {id} -> {saved}`, `provider_key_delete {id}` (also removes its reference), and
  `profile_keyed_set`. A value crosses IPC once, when the operator saves it.
- Crate: O9b picks between the `keyring` family (docs.rs: `keyring` 4.x now defers to `keyring-core` 1.x
  plus separate per-platform store crates, whose names were not confirmed here) and direct platform calls
  (`windows-sys` already in `Cargo.toml:55`; `security-framework` 3.7.0 already in `Cargo.lock`). Recommend
  the crate family, for Linux.

### Settings

The profile form (`settings.ts:82-122`, draft and apply) gains a **Provider** section: a preset picker,
then only the fields that preset needs.

| Preset | Agent | `env` it writes | Key field |
|---|---|---|---|
| Own login (default) | Claude Code, Codex, Antigravity | none | none |
| Anthropic API key | Claude Code | none | `ANTHROPIC_API_KEY` |
| Gateway | Claude Code | `ANTHROPIC_BASE_URL`, optional `ANTHROPIC_MODEL` | `ANTHROPIC_AUTH_TOKEN` |
| Bedrock / Vertex AI / Foundry | Claude Code | the `CLAUDE_CODE_USE_*` switch and its project, region or resource [b] | Bedrock or Foundry key if used; Vertex uses `gcloud` credentials, no key |
| Ollama on this computer | Claude Code | `ANTHROPIC_BASE_URL=http://localhost:11434`, `ANTHROPIC_AUTH_TOKEN=ollama`, `ANTHROPIC_API_KEY=""`, `ANTHROPIC_MODEL` | none |
| LM Studio on this computer | Claude Code | `ANTHROPIC_BASE_URL=http://localhost:1234`, `ANTHROPIC_AUTH_TOKEN=lmstudio`, `CLAUDE_CODE_ATTRIBUTION_HEADER=0`, `ANTHROPIC_MODEL` | optional token (replaces `lmstudio`) |
| Server on the local network | Claude Code | `ANTHROPIC_BASE_URL=http://<host>:<port>`, `ANTHROPIC_MODEL` | optional token |
| Local model | Codex | args `--oss --local-provider ollama` (or `lmstudio`), optional `-m` | none |
| Gemini API key (not in O9b: keys only on Claude Code profiles) | Antigravity | none | `GEMINI_API_KEY` |

- The key field is a password field that shows **Saved in Windows Credential Manager** (or the platform's
  name), **Replace** and **Remove**, never the value. **Nothing can be copied out of it:** no "show" toggle,
  copy, cut and drag are blocked on the field, and the typed value is cleared from the form's state as soon
  as it is sent to Rust. Pasting in is allowed.
- A plain variables list for anything else, showing names and values. **A variable whose name looks secret**
  (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, `AWS_SECRET_ACCESS_KEY`), with a value other than the known
  placeholders (`ollama`, `lmstudio`, empty), cannot be saved there: on a Claude Code profile the form
  offers to move it to the key store; on others it points to the agent's own login. Checking hand-edited configs for such variables is left out of O9b (open question 2).
- A local-network address with `http://` shows: "Prompts, code and any token go over the network
  unencrypted." (Antigravity refuses plain `http://` gateways except on the same machine [e].)
- **Test connection** is not proposed: it would make Vantage a provider client. The agent's own `/status`
  (Claude Code) shows which credential and endpoint it uses.

## Keeping keys out of logs, transcripts and config.json

Rules for O9b, each with a test below:

1. `config.json` holds key references only. Nothing writes a key into `env`, `ui` or any other field.
2. Env maps that may hold a resolved key (`HostCommand::Open.env`, the secrets passed to `start`) use a
   wrapper type whose `Debug` prints names and `<redacted>`, so no `{:?}`, panic message or failed assert
   can print a value. `OpenRequest` and `Channel` hold references, not values (At start, point 3).
   The same holds for the `value` argument of `provider_key_set` and `provider_key_replace`: it is
   received straight into a redacting type, never printed with `Debug`, logged or echoed in an error.
3. Error messages name the variable and the key id, never the value.
4. The helper never logs an `open` command. Two paths reach `agent-host.log` or the webview without
   passing through Vantage's own code: the Claude Code child's stderr, copied to the helper's
   (`channel.ts:71`), and the SDK's error text, sent to the chat as an error (`channel.ts:53-54`). Neither
   is known to print a key; the canary test covers both, including with a key the provider rejects.
5. No key in arguments, in `PtyInfo`, in Tauri events or in anything returned to the webview.
6. **Keys in memory are short-lived on the Rust side.** A resolved key is held in a zeroizing type (for
   example `secrecy::SecretString`, built on the `zeroize` crate, which overwrites the memory when the value
   is dropped) and dropped as soon as the process is started or the open command is written to the helper.

**What stays in memory, and crash dumps.** Zeroizing covers Vantage's Rust code only. A key also lives:
in the environment block of every agent process started with it, for that process's life; in the **Node
helper**, which holds every open chat's key (in the env it passes to the SDK) for as long as the chat is
open, as JavaScript strings it cannot reliably wipe; and briefly in the libraries that copy it on the way
(the pipe to the helper, the process-start calls). So a memory dump of Vantage, of the helper or of an
agent can contain keys, and that includes **Windows Error Reporting crash reports and minidumps**, which
Windows may collect when one of them crashes and, depending on the machine's settings, send to Microsoft.
What mitigates it: zeroizing and short lifetimes in Rust; the helper is told only the keys of chats that
are open; Vantage writes no dumps of its own. Beyond that it is an **accepted risk**, the same one every
program that uses a key in memory carries (the agents' own logins included); the owner accepts or rejects
it under question 1.

What cannot be promised: once a key is in an agent's environment, **the agent itself** can read it. If it
prints it, the text is in its transcript (which Vantage reads and shows) and in the terminal's output. The
scrub (At start, point 5) keeps it from the agent's tools on Claude Code; Codex has a
`shell_environment_policy` setting (seen in `codex --help`'s examples) whose default filtering of secrets is
**unverified**; for Antigravity nothing is known, which is why O9b lets only Claude Code profiles hold a key.

## Edge cases

| Case | What happens |
|---|---|
| `~/.claude/settings.json` sets the same variable | Claude Code's settings win over the profile's [b]. The form's help says so; `/status` shows the endpoint in use. |
| A repository's `.claude/settings.json` sets `ANTHROPIC_BASE_URL` or `apiKeyHelper` | Claude Code loads project settings in terminals and in chats (`channel.ts:32`), so a repository could send a key elsewhere. This is Claude Code's own behaviour for any key in its environment, not something Vantage adds; Vantage warns when a keyed profile is started in a folder whose project settings set either. Open question 5. |
| `ANTHROPIC_API_KEY` profile, first terminal start | Claude Code asks once whether to use the key [a]; the answer is remembered by Claude Code. Behaviour in the chat view (SDK) unverified. |
| Key saved, then profile renamed | The reference uses the key id, not the label: nothing moves. |
| Config copied to another computer | References come along, keys do not: starts stop with the "not saved on this computer" message. |
| Linux without a Secret Service | The key field says no store is available; the profile can still use the agent's own login. |
| Server on the local network is down | The agent reports its own connection error in the session; Vantage does not probe. |
| Test build and daily copy on one machine | Separate identifiers, separate credential entries. |
| Older build opens a config with `secretEnv` | It keeps the field (unknown fields survive) but does not know it, so it starts the profile without the key; the agent then uses its own login (another account may be billed) or fails. No key leaks. Open question 9. |

## How to test it

- **Rust** (`cargo test`): `secretEnv` round-trips through `config.json` with no value written; a keyed
  start ignores the request's program, arguments and env and refuses a bad session id; `config_set` keeps a keyed profile's saved fields and drops an incoming `secretEnv`;
  a recreated profile under a deleted id has no key; inherited higher-ranking credentials and inherited
  endpoint overrides (every `*_BASE_URL` in the strip list) are removed (any case on Windows), in terminals and through the open command's
  remove list; `resume` picks `resumeArgs`; a prompt starting with `-` gets its leading space; a key cannot
  be attached to a profile that is not Claude Code; the confirmation text shows the full program path,
  arguments and base URL; replacing a key asks; a missing reference stops `pty_spawn` and `plan_open`
  with the named error; an unreadable config refuses agent starts; a chat reopened after its key is replaced uses the new one;
  the redacting `Debug` prints no value, for resolved keys and for the `value` of `provider_key_set` and
  `provider_key_replace`; every keyed start has the scrub variable; credential-store calls
  go through a trait, with a fake store in tests (no real Credential Manager writes in CI). The dialogs go
  through a trait too, answered by the test.
- **Canary test:** a fixed fake key saved through the fake store, one terminal start and one chat start;
  then search `config.json`, `agent-host.log`, the debug log, every `PtyInfo` and every Tauri event payload
  for it. None may contain it.
- **UI** (`npx vitest run`): each preset writes its `env`; a secret-looking name cannot be saved as a plain
  variable; the key field never receives a value back, blocks copy and cut, and is cleared after saving;
  the config is flushed before a keyed start.
- **Hidden-desktop run** of the test build (its own identifier): save a key, start a Claude Code terminal on
  the Ollama preset and on a gateway preset pointed at a local stub, check the stub saw the token and the
  files above did not.
- **Owner smoke:** start a Claude Code session against Ollama or LM Studio on this computer, and one against
  an API key or gateway, from presets.

## Open questions for the owner

**What approving this means.** Questions 1, 5 and 8 are the security design that decision 0008 asks the
owner to approve (gate G-O9); the rest can be answered later, during O9b. What the design guards against:
a key ending up in `config.json`, its backups or screenshots, in Vantage's logs, in what the app's window
can read, or being sent to an address the operator did not choose, including by a script running in the
app's window. What it does not guard against: programs running as the same user, and an agent that is
asked to reveal its own key (see the next paragraph; keys are allowed on Claude Code profiles only because
the scrub at least keeps them from the agent's commands).

Stated plainly: **no Vantage command, event, file or log gives the window a key.** But a script that can
type to a keyed agent can ask the agent to reveal its key; the scrub makes that harder, it does not make it
impossible. That trade-off is part of question 1.

1. **Approve this key storage design (decision 0008, gate G-O9)?** Options: approve as written; approve with
   changes; hold. *Recommend approve:* keys in the OS credential store, references in `config.json`,
   resolved in Rust only, accepting that an agent holding a key can be talked into showing it and that
   memory and crash dumps can hold keys (see *What stays in memory*).
2. **A secret-looking plain variable in a hand-edited `config.json`:** check for it (and refuse, or flag),
   or leave it to the form, which already stops new ones. *Recommend leave it out of O9b:* placeholders like
   `ANTHROPIC_AUTH_TOKEN=ollama` look secret, and the check can come later if it is missed.
3. **Offer option B (environment variable reference) as well?** *Recommend no:* it leaks the key to every
   session Vantage starts unless every start strips it, and on Windows the variable is plain text.
4. **Helper commands (`apiKeyHelper`-style) in Vantage?** *Recommend no:* use the agents' own.
5. **A repository's own Claude settings can redirect a key** (edge cases). Warn when it does (proposal),
   start keyed sessions with user settings only (`--setting-sources user` in terminals, `settingSources:
   ['user']` in chats, which also drops the project's permissions and hooks), or accept it as Claude Code's
   own behaviour. *Recommend warn.*
6. **Which presets ship first.** *Recommend:* own login, Anthropic API key, gateway, Ollama and LM Studio on
   this computer, local-network server, Codex local model. Bedrock, Vertex and Foundry after a provider
   page check, since their region and project variables were not read here. An Antigravity Gemini key only
   once there is a way to keep it from that agent's commands.
7. **Local-network `http://`:** warn (proposal) or refuse unless the operator ticks a box? *Recommend warn.*
8. **Native confirmation when a key is saved or replaced, or a keyed profile's program, arguments or
   environment change.** It guards against a script in the webview, at the cost of a dialog on those
   edits. *Recommend yes:* the edits are rare, and without it the webview can point a key at any
   program or address.
9. **An older Vantage starting a keyed profile without its key** (it may bill the agent's own login).
   Accept it, or find a way to make older builds refuse. Bumping `version` would not do it: today's build
   reads the number and never compares it (`config.rs:32`, `config.rs:119-127`). *Recommend accept:* no key
   leaks, and an older build is only run by mistake after an update.
10. **Spawned chats from a keyed chat** (O17). Let a child inherit the parent's keyed profile as O17
    proposes, or start children of a keyed chat on the agent's own login, or ask in a native dialog (not
    the window's card) before a child uses the key. *Recommend inherit, and say on the Start card that the
    child uses the parent's key:* the key cannot go anywhere new, and the limits cap the cost. Needs a
    ruling before O17b and O9b both land, not for G-O9.

## Design Critique Log

### Author's hostile re-read, before Round 1

Changes made: the matrix had claimed Ollama and LM Studio in
the chat view as "yes"; it now says "expected, not tried". Bedrock and Vertex region variables were removed
from the presets table, since the provider pages were not read; open question 6 holds them back. The claim
that the credential store "protects keys" now says from what, and from what not (same-user programs, the
agent itself). The `fromEnv` option now notes that Windows user variables are plain text in the registry. A
missing key stops the start rather than falling back, with the reason (Claude Code's credential order would
bill another account). Keys in arguments are ruled out with the code reason (`PtyInfo.args`).

### Critique Round 1

Independent reviewer, checked against the code. Blocking: (1) "the webview can neither see nor replace a
key" was false: the webview picks the program and arguments of every terminal and can save any config, so
`cmd /c set` under a keyed profile would show the key → a keyed profile runs only its saved program and
arguments, a plain terminal cannot hold a key, key entries list the profiles they serve, and program changes
on keyed profiles get a native confirmation (open question 8); the threat is stated. (2) Rust reads the
saved config but the UI saves on a delay, so a just-chosen preset could start without its key → the UI
flushes first; an unreadable config refuses a keyed start. (3) An inherited higher-ranking credential could
outrank the profile's key → removed from the child's environment; the older-build gap is now open question 9
instead of "acceptable". (4) A chat kept resolved keys for its whole life and resent them on reopen → it
keeps references and resolves on each open. Advisory, taken: the Claude child's stderr and the SDK's error
text named as paths and covered by the canary test, with a rejected key too; secrets passed to `start` as a
separate redacted parameter, matched without case on Windows; the scrub overrides a request value; option
B's source variable is removed from children; a chat's `model` is not sent when the preset sets one; plain
terminals do not read the config; Rust makes key ids; the hand-edited-config check cut from O9b.

### Critique Round 2

Fresh reviewer. Blocking: (1) the webview's env still reached keyed starts (and decides `PATH` and
`ComSpec`), so `ANTHROPIC_BASE_URL`, a proxy or `NODE_OPTIONS` could send the key away; the dialog did not
cover env edits → a keyed start ignores the request's program, arguments and env, and the confirmation
covers env and source too. (2) The trailing prompt could be an option such as `--settings=…`, and the
session id was unchecked on the terminal path → a prompt starting with `-` is refused and capped, the id is
checked, "Claude Code" is decided in Rust; `handoffs.ts` named as the second caller. (3) A dialog inside
`config_set` would hold the config lock and fight the autosave → `config_set` keeps keyed fields as saved
and returns them; changes go through `profile_keyed_set`, which asks before taking the lock. (4) Binding
keys to label-derived profile ids allowed reuse → only Rust can write `secretEnv`, so a recreated id has no
key; `provider_key_share` added; the profile list lives in the credential entry. (5) A repository's
`.claude/settings.json` can redirect a key → edge case and open question 5. (6) Removing higher-ranking
credentials was underspecified → inherited ones only, plus an inherited `ANTHROPIC_BASE_URL`; the open
command gains a remove list; keys only on Claude Code profiles in O9b. Advisory, taken: the scrub is now
mandatory for keyed starts (the webview can type "run `set`"); contradictions fixed (every start sends a
profile id, so an unreadable config refuses agent starts and the `usesKeys` flag is gone; command count;
cross-reference); reopen rebuilds from the saved profile; a paragraph on what approving means, and which
questions gate G-O9.

### Critique Round 3

Fresh reviewer, looking for contradictions. Blocking: (1) the summary claimed protection from a script in
the window, but whoever can type to a keyed agent can ask it to print its key (a command can read its
parent's environment) → the guarantee is restated as "no Vantage command, event, file or log gives the
window a key", the scrub is called a mitigation, and the trade-off is in question 1. (2) Option B
contradicted itself (removed from keyed starts only, inherited by every other) → B is no longer recommended
(question 3), and the condition for having it is stated. (3) "Claude Code only" was not enforced and a
dialog naming the profile could be faked by a label → Rust refuses keys on anything but a Claude Code
profile, and dialogs show the full program path, arguments and base URL. (4) Rust had no way to choose
`resumeArgs` → a `resume` flag. Advisory, taken: the "no `model`" rule dropped (the model picker resends
one, and a model is not a route for a key); a prompt starting with `-` gets a leading space instead of being
refused, since it can be chat text; the window sees a key once while it is typed; replacing a key asks;
sharing keys and per-key profile lists cut (one entry per profile and variable); tests for the new rules;
terms added to *Words used here*. The reviewer judged the doc ready for the owner once (1)-(4) were fixed.
