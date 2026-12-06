# C7a: where the plan-usage panel gets its figures

Research note, 2026-12-06 (overnight run). Work-graph node **C7a**, roadmap item **C7** (in O3).
Status: findings checked on this machine with Claude Code 2.1.337 and Agent SDK 0.3.336; the
recommendation is **proposed**, not decided. The owner decides.

No token, credential, account id or usage figure is copied into this note; only field names and shapes.

## Question

Where can Vantage get the owner's Claude plan usage (how much of the 5-hour and weekly limits is used,
and when each resets), what access does each source need, and how should the 80% warning be shown
(done_when: "A spec names where the 5-hour, daily and weekly figures and resets come from, what access
it needs, and how the 80% warning is shown")?

## Findings

### Which windows exist

Every source below reports a rolling **5-hour** window and a **weekly** (`seven_day`) window, plus
optional per-model weekly windows (`seven_day_opus`, `seven_day_sonnet`, `model_scoped[]`) and extra
(paid) usage. **None reports a daily limit.** The only "day" figure is `behaviors.day` in the `/usage`
data, a count of requests and sessions in the last 24 hours from a scan of local transcripts, which is
activity, not a limit. A window is `null` when it has no current usage (on this machine `five_hour`
was `null` while `seven_day` was set).

### Sources, ranked

| # | Source | Windows | Network | Credentials Vantage handles | Documented / stable |
|---|---|---|---|---|---|
| 1 | Agent SDK `Query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })` (control request `get_usage`) | 5-hour, weekly, per-model weekly, extra usage, server `limits[]` rows | yes, made by the `claude` CLI | **none**: the CLI uses its own login | typed in `sdk.d.ts`; marked experimental |
| 2 | Agent SDK stream message `rate_limit_event` (`SDKRateLimitEvent`) | only the window whose state changed | none extra (arrives in an open chat) | none | typed in `sdk.d.ts` |
| 3 | Status line stdin JSON `rate_limits.five_hour` / `rate_limits.seven_day` | 5-hour, weekly | none extra | none | documented |
| 4 | `cachedUsageUtilization` in `%USERPROFILE%\.claude.json` | same as 1 | none | none, but the file also holds account details | undocumented internal cache |
| 5 | Call the claude.ai usage endpoint directly | same as 1 | yes | **the OAuth token** from `%USERPROFILE%\.claude\.credentials.json` | undocumented |
| 6 | Rate-limit response headers | 5-hour, weekly | n/a | n/a | undocumented; only the process making API calls sees them |
| 7 | Estimate from token counts in local transcripts | none reliably | none | none | the limits are not published, so a percentage cannot be computed |

Evidence for each:

1. **`get_usage`.** `cockpit/ui/agent-host/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`:
   `Query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(opts?: { skipBehaviors?: boolean })`
   returns `SDKControlGetUsageResponse`, "the structured data behind the `/usage` command". Fields:
   `subscription_type`, `rate_limits_available` (false for API key, Bedrock, Vertex), and
   `rate_limits.{five_hour, seven_day, seven_day_oauth_apps, seven_day_opus, seven_day_sonnet}`, each
   `{ utilization (0-100), utilization_precise, resets_at (ISO 8601) } | null`, plus `model_scoped[]`
   and `extra_usage`. `skipBehaviors: true` skips the local transcript scan, "for callers that need
   only the plan rate limits, such as a usage meter". The doc comment warns: "this API is unstable and
   may change or be removed in any release without notice". **Probe run for this note:** a `query()`
   opened with an input stream that never sends a prompt (`persistSession: false`, run in a scratch
   folder) answered `get_usage` in about 7 s, with `rate_limits_available: true` and the windows above;
   no model call was made, no `system:init` arrived and no transcript was written. The CLI did run the
   owner's SessionStart hooks on start (five `hook_started` / `hook_response` messages). The agent host
   (`cockpit/ui/agent-host/src/main.ts`, `channel.ts`) already drives `query()`, so this needs no new
   process type.
2. **`rate_limit_event`.** `SDKRateLimitEvent { type: 'rate_limit_event', rate_limit_info, uuid,
   session_id }`; `SDKRateLimitInfo { status: 'allowed' | 'allowed_warning' | 'rejected', resetsAt?,
   rateLimitType?: 'five_hour' | 'seven_day' | 'seven_day_opus' | 'seven_day_sonnet' |
   'seven_day_overage_included' | 'overage', utilization?, surpassedThreshold?, overage fields }`. The
   probe recordings in `cockpit/ui/agent-host/samples/*.ndjson` contain 15 of them: all
   `allowed_warning` on `seven_day`, with `utilization` as a fraction (0 to 1, not 0 to 100),
   `resetsAt` in epoch seconds, `surpassedThreshold` 0.75, and an untyped `unifiedWindows` object.
   Vantage ignores it today (`cockpit/ui/src-tauri/src/agent_host/convert.rs`, test list of ignored types). It
   only arrives while a chat is open and carries one window, so it cannot fill the panel alone.
3. **Status line.** <https://code.claude.com/docs/en/statusline>: `rate_limits.five_hour.used_percentage`,
   `rate_limits.seven_day.used_percentage` (0-100) and `.resets_at` (Unix epoch seconds); "appears only
   for claude.ai Pro, Max, and Ultra subscribers ... only after the first API response in the session.
   Each window ... may be independently absent, and Claude Code drops a window once its `resets_at`
   time passes." It is given only to a status line command of a running terminal session; to use it,
   Vantage would have to install a `statusLine` command that writes the JSON to a file (none is
   configured on this machine), and chats hosted through the SDK run no status line.
4. **`cachedUsageUtilization`.** A key in `%USERPROFILE%\.claude.json` with `fetchedAtMs`, an account id
   and `utilization` holding the same shape as source 1, plus many internal code-named keys. It was 28
   minutes old when read. Undocumented, its freshness depends on when some Claude Code process last
   fetched, and `.claude.json` is a large file that Claude Code rewrites often.
5. **Direct endpoint call.** This is what source 1 does inside the CLI. Doing it from Vantage would mean
   reading the OAuth token; rejected.
6. **Headers.** Only the process that calls the API sees them; Vantage does not. Rejected.
7. **Estimate.** Tools that estimate from local token counts must guess the limit. Rejected.

Claude Code's own commands: `/usage` (aliases `/cost`, `/stats`) "Show session cost, plan usage limits,
and activity stats" (<https://code.claude.com/docs/en/commands>); it is the interactive view of source 1.

## Answer to done_when

- **Where the figures come from:** the 5-hour and weekly percentages and reset times come from the
  `claude` CLI's `get_usage` control request, called through the Agent SDK by the agent host. Live
  changes while a chat runs come from `rate_limit_event`. There is **no daily limit** in any source; a
  "last 24 hours" activity count exists but is not a limit.
- **What access it needs:** network access by the `claude` CLI to claude.ai (as for any chat), and the
  owner's existing Claude Code login. Vantage itself reads no token and no credential file. Starting
  the CLI runs the owner's SessionStart hooks unless hooks are turned off for that query.
- **How the 80% warning is shown:** proposed in the spec below.

## Recommendation (proposed)

**Source.** Use source 1 as the only source of the panel's figures, with source 2 as a nudge:

- The agent host keeps one idle "usage" query (no prompt, `persistSession: false`, `settingSources: []`
  or equivalent so no hooks or plugins load, working folder a Vantage data folder) and calls
  `usage_EXPERIMENTAL_...({ skipBehaviors: true })` when the app starts, every 5 minutes while the
  window is visible, and at once after any `rate_limit_event` or when a shown `resets_at` passes.
- When `rate_limits_available` is false (API key, Bedrock, Vertex) the panel says "No plan limits for
  this login" and shows nothing else.
- Wrap the experimental call in one adapter function with a shape check; if the shape changes, the
  panel shows "Usage unavailable" rather than wrong numbers.
- Fallback, only if the owner wants one: read `cachedUsageUtilization` from `.claude.json` read-only and
  show its age.

**Display and the 80% warning.**

- One row per present window: "5-hour" and "Week" always when present; per-model weekly rows
  (`seven_day_opus`, `seven_day_sonnet`, `model_scoped[].display_name`) only when present and non-null.
  Each row: a bar, the percentage (`utilization_precise` for the label, `utilization` for thresholds),
  and "resets in 2 h 14 m" with the local clock time on hover.
- Under 80%: neutral colour. **80% or more: warning colour, and the row's label gains "80%+".**
  100%, or a `rate_limit_event` with `status: 'rejected'`: error colour and "limit reached, resets at
  HH:MM".
- When any window first crosses 80% (per window, once per reset period), raise the same in-app
  attention signal C8 will use for "waiting on you", so the owner sees it without opening the panel.
- A small usage figure (the highest window) in the status bar, opening the panel on click.

**Owner gate.** The work graph says to add an owner gate before C7b if the source needs a credential or
token. This source needs none from Vantage, so by that rule no gate is required; the owner may still
want one because the panel makes the CLI contact claude.ai every few minutes on their account.

## Open questions for the owner

- The roadmap lists a "daily" window. No source has one. Drop it, or show the last-24-hours activity
  count (`behaviors.day`, which costs a scan of the last week's transcripts) as a separate, labelled
  figure?
- Accept an API marked experimental (`usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`) as the
  source, with the fail-soft adapter above? The alternatives are the documented status line (needs a
  status line command installed and a running terminal session) or the undocumented cache.
- Is a background `claude` process for the usage query acceptable while no chat is open?
- Should the warning threshold be fixed at 80% or a setting? (The server's own warning in the probe
  recordings came at 75%.)
