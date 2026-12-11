# O6a: what session history Antigravity keeps, and whether Vantage can read it

Research note, 2026-12-06 (overnight run). Work-graph node **O6a**, roadmap item **O6**.
Status: implemented (findings checked on this Windows machine; O6b zero-SQLite Antigravity/Neon
session source and launch profile built in PR #167).

Privacy: this note describes paths, file formats and field names only. No conversation content, prompt,
title, workspace path, account id or email was copied in. The user folder is written `%USERPROFILE%`.

## Question

Where does Antigravity store its conversations on this machine, in what format, and can Vantage read
them as a second session source beside Claude Code (done_when: "A note states where Antigravity stores
sessions, their format and whether they can be read, with no private content copied in")?

## Findings

Checked with Antigravity CLI `agy` 1.5.25 (`agy --version`) and the Antigravity desktop app's data, on
2026-12-05.

### 1. Two stores, one format

| Store | Written by | Conversations on this machine |
|---|---|---|
| `%USERPROFILE%\.gemini\antigravity\` | the Antigravity desktop app (IDE) | 23 |
| `%USERPROFILE%\.gemini\antigravity-cli\` | the `agy` CLI | 7 |

Both have the same layout and the same SQLite schemas. `%APPDATA%\Antigravity\` holds only the
Electron shell's caches and logs, no conversations. The changelog confirms the CLI path: "Changed local
conversation storage to keep all saved conversations in `~/.gemini/antigravity-cli/conversations` by
default; previously the CLI pruned older saved conversations beyond the `500` most recent at startup"
(`agy changelog`). So older CLI versions deleted history past 500 conversations.

Layout of one store (`<store>` is either folder above):

| Path | What it is |
|---|---|
| `<store>\conversation_summaries.db` | SQLite index: one row per conversation (table below), plus an FTS5 search index |
| `<store>\conversations\<conversation-id>.db` | SQLite, one per conversation: the full step history as protobuf blobs |
| `<store>\brain\<conversation-id>\.system_generated\logs\transcript.jsonl` | **JSONL transcript**, one line per step, long fields truncated |
| `<store>\brain\<conversation-id>\.system_generated\logs\transcript_full.jsonl` | the same lines, not truncated |
| `<store>\brain\<conversation-id>\.system_generated\logs\chunks\{transcript,transcript_full}\NNNNNNNN.jsonl` | the same logs cut into 100 KB pieces |
| `<store>\brain\<conversation-id>\.system_generated\subagents\<child-id>.json` | one file per subagent the conversation started |
| `<store>\brain\<conversation-id>\.system_generated\messages\*.json` | messages between agents (`id`, `sender`, `recipient`, `priority`, `timestamp`, `content`, ...) and a `read.json` map |
| `<store>\brain\<conversation-id>\.system_generated\steps\<n>\*.txt`, `tasks\*.log` | large tool outputs and background task logs |
| `<store>\brain\<conversation-id>\scratch\`, `.user_uploaded\` | the agent's scratch files and uploads |
| `<store>\annotations\<conversation-id>.pbtxt` (desktop app) | text protobuf; only a `title` field seen |
| `%USERPROFILE%\.gemini\antigravity-cli\cache\last_conversations.json` | object: working folder path -> last conversation id (what `agy -c` continues) |
| `%USERPROFILE%\.gemini\antigravity-cli\cache\conversation_metadata.json` | `{ "conversations": { "<id>": { "summary", "is_internal", "last_modified_time" } } }` |

A conversation is identified by a UUID: the same id names its `.db` file, its `brain\` folder and its
summaries row. `agy conversations list` prints the same ids.

### 2. The summaries index (`conversation_summaries.db`)

Table `conversation_summaries`, primary key `conversation_id`. Columns: `title`, `preview`, `step_count`,
`last_modified_time` (text, e.g. `2026-12-05 00:21:12.0198783+00`, UTC), `workspace_uris` (JSON array of
`file:///` URIs; the desktop app percent-encodes the drive colon as `d%3A`, the CLI writes `E:`),
`status` (`CASCADE_RUN_STATUS_IDLE` seen), `source`, `project_id`, `agent_name`,
`parent_conversation_id`, `nesting_depth` (0 top level, 1 subagent), `battle_id`,
`winning_conversation_id`, `not_fully_idle`, `killed`, `last_user_input_time`,
`last_user_input_step_index`, `app_data_dir` (`antigravity` or `antigravity-cli`: which store the
conversation lives in), `raw_summary` (protobuf blob), `group_id`.

The CLI's index also lists the desktop app's top-level conversations (rows with `app_data_dir =
antigravity`), so the CLI knows about both stores.

Versioning: a `search_schema_version` table (value 3) and `PRAGMA user_version` 3. Journal mode is WAL.

### 3. The per-conversation database (`conversations\<id>.db`)

Tables `trajectory_meta` (`trajectory_id`, `cascade_id`, `trajectory_type`, `source`), `steps` (`idx`,
`step_type`, `status`, `has_subtrajectory`, and blob columns `metadata`, `error_details`, `permissions`,
`task_details`, `render_info`, `step_payload`, plus `step_format`), `gen_metadata`,
`executor_metadata`, `parent_references`, `trajectory_metadata_blob`, `battle_mode_infos`. The blobs are
protobuf (they start with field tags such as `08 0E`); Google publishes no schema for them.
`PRAGMA user_version` 1, WAL mode. Text in the payloads is not encrypted.

### 4. The JSONL transcript (`transcript.jsonl` / `transcript_full.jsonl`)

One JSON object per step. Fields seen across a 33-step CLI conversation:

| Field | Type | Notes |
|---|---|---|
| `step_index` | integer | matches `steps.idx` |
| `created_at` | string | RFC 3339 UTC, e.g. `2026-12-05T23:50:22Z` |
| `type` | string | `USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC` seen (more step kinds exist in the desktop app's databases) |
| `source` | string | `USER_EXPLICIT`, `MODEL` seen |
| `status` | string | `DONE`, `ERROR` seen |
| `content` | string | the text of the step |
| `thinking` | string | model reasoning, on some planner steps |
| `tool_calls` | array of `{ name, args }` | on planner steps |
| `model` | string | e.g. `gemini-4-neon-high` |
| `input_tokens`, `output_tokens`, `cache_read_tokens` | integer | on planner steps |
| `error` | string | on failed steps |
| `truncated_fields` | array of string | `transcript.jsonl` only: which fields were cut |

Every conversation in both stores has both files. The transcripts are written as the conversation runs:
for the two latest CLI conversations, `transcript.jsonl` and the `.db` were last written within the same
second. The changelog names these files as "conversation logs" ("Fixed canceled and interrupted steps
being omitted from `transcript.jsonl` and `transcript_full.jsonl` conversation logs"), so they are a
deliberate output, not a debug leftover. They carry no version field.

Subagent files (`subagents\<child-id>.json`) hold `conversationId`, `subagentDescriptor`, `state`,
`spawnStepIndex`, `workspaceUris`. The child is a full conversation of its own (its own `.db`, `brain\`
folder and summaries row with `nesting_depth = 1` and `parent_conversation_id`).

### 5. Resuming

`agy --conversation <id>` (aliases `-r`, `--resume`) resumes a conversation by id; `agy -c` continues the
most recent one, and `last_conversations.json` maps each working folder to its last conversation id.
There is no flag to choose the id of a new conversation (Claude Code's `--session-id`), so Vantage
cannot pre-assign one: it would learn the id after start, from `last_conversations.json` or a new
summaries row. Whether `agy` can resume a conversation the desktop app wrote was not tested (it would
change that conversation).

The running Antigravity language server also offers a local `ConversationService` over Connect
HTTP+JSON (`ListConversations`, `GetConversation`, `CreateConversation`, ...), documented in the built-in
skill `%USERPROFILE%\.gemini\antigravity-cli\builtin\skills\conversations\SKILL.md`. Its address and a
CSRF token are only given to shell commands an Antigravity agent runs (`ANTIGRAVITY_LS_ADDRESS`,
`ANTIGRAVITY_CSRF_TOKEN`), so it is not reachable from Vantage without wrapping Antigravity. `agy acp`
starts an Agent Client Protocol stdio server, which is the live-chat route (O12), not a history reader.

### 6. Is it safe and stable to read?

- **Locks.** The SQLite files are in WAL mode and held open by a running `agy` or desktop app (the
  summaries `-shm` file exists while one runs). A reader must open them read-only and must not
  checkpoint the WAL; opening a copy is simplest. The JSONL files are plain appended text; reading with
  shared access (as Vantage already does for Claude Code) does not block the writer.
- **Stability.** `agy` has shipped about 120 releases from 1.0.0 to 1.5.25 (`agy changelog`), and the
  CLI updates itself (`agy update`, an `updater\` folder). The summaries schema is versioned (`search_schema_version` 3); the JSONL lines are not.
  `agy conversations compact` rewrites idle conversation databases (keeping backups), and older CLI
  versions pruned history beyond 500 conversations. The protobuf step blobs have no public schema and
  should not be parsed.

### 7. How Vantage reads Claude Code today, for comparison

`cockpit/ui/src-tauri/src/sessions.rs`: the `SessionSource` trait (`id`, `scan`, `transcript`,
`last_turn`, `agents`) with one implementation, `ClaudeCodeSource`, which reads
`~/.claude/projects/<storeKey>/<session-uuid>.jsonl` (or `$CLAUDE_CONFIG_DIR/projects`). A scan stats
every file and reads a bounded head and tail of the changed ones, caching summaries by `(mtime, size)`.
`SessionIndex::only_source` still hard-codes `claude-code` for transcript and agent reads, so a second
source needs those commands to name their source (the code comment says so). Launch profiles in
`src-tauri/src/config.rs` carry `new_args` and `resume_args` with a `{sessionId}` placeholder.

How an Antigravity source would fill `SessionSummary`:

| `SessionSummary` field | Antigravity source |
|---|---|
| `id` | `conversation_id` |
| `source` | a new id, e.g. `antigravity` |
| `store_key` | `app_data_dir` (`antigravity` or `antigravity-cli`) |
| `project_dir` | first entry of `workspace_uris`, decoded from a file URI |
| `title` | summaries `title` |
| `last_prompt` | last `USER_INPUT` line of `transcript.jsonl` |
| `model` | `model` of the last planner line |
| `started_at_ms` / `last_activity_ms` | first line's `created_at` / `last_modified_time` |
| `context_tokens` | `input_tokens + cache_read_tokens` of the last planner line |
| `last_entry` | `type` and `status` of the last line |
| agents | `subagents\*.json`, or summaries rows whose `parent_conversation_id` is this id |
| `git_branch`, `permission_mode`, `cache`, `total_cost_usd` | not present |

## Answer to done_when

- **Where:** `%USERPROFILE%\.gemini\antigravity\` (desktop app) and `%USERPROFILE%\.gemini\antigravity-cli\`
  (`agy` CLI), each with `conversation_summaries.db`, `conversations\<id>.db` and
  `brain\<id>\.system_generated\logs\transcript.jsonl`.
- **Format:** an SQLite index with plain columns, per-conversation SQLite files of protobuf blobs, and
  a JSONL transcript per conversation with readable fields.
- **Can it be read:** yes, without Antigravity running and without credentials: the summaries index
  (read-only SQLite) gives the list, and `transcript.jsonl` gives the conversation, in the same way
  Vantage reads Claude Code's JSONL. Resuming works by id with `agy --conversation <id>`. The formats are
  unversioned (JSONL) or undocumented (index), and the tool changes weekly, so a reader must tolerate
  missing fields and fail soft.

## Recommendation (proposed)

1. An `AntigravitySource` behind the existing `SessionSource` trait that lists conversations from both
   stores' `conversation_summaries.db` (opened read-only, top-level rows only, `nesting_depth = 0`) and
   reads the turn from `transcript.jsonl` (head and tail, as for Claude Code). Never parse the protobuf
   step blobs. If SQLite is unwelcome as a dependency, the list can come from the `brain\` folders and
   the first and last lines of each `transcript.jsonl` instead, at the cost of the title.
2. A launch profile `agy` with `resume_args: ["--conversation", "{sessionId}"]`. A new session's id is
   learned after start (from `last_conversations.json` for the working folder), because `agy` cannot be
   given one.
3. Keep context separate, as O6 asks: the source only reads; it never writes to Antigravity's folders.
4. Do this after O5, as the roadmap orders it, and first make `session_transcript` and
   `session_agents` name their source instead of `only_source()`.

## Open questions for the owner

- Show the desktop app's conversations, the CLI's, or both?
- Is adding SQLite (for example `rusqlite`) to the Rust side acceptable, or should the list come from
  the JSONL files alone?
- Can `agy --conversation <id>` resume a conversation the desktop app started? Not tested, because a
  test would change a real conversation; worth one try on a throwaway conversation.
- Subagent conversations: list them under their parent (as Claude Code's agents are) or hide them?
