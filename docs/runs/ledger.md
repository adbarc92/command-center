# Token ledger

Status: built per decision 0011 ("Do transcript ledger at merge, but we should be able to implement a
cross-provider hook"). Hook registration is the owner's step; nothing registers it automatically.

`docs/runs/ledger.jsonl` holds one line per merged PR: tokens per model (input, output, cache read, cache
write), a list-price cost estimate, wall time (first to last transcript timestamp), and review counts.
It holds ids, model names, counts and times only, never prompt or response text.

## Use

```
node tools/ledger.mjs record --pr 141 --node O8a --sessions agent-a5633f6f142c9a435,735dd308-...
node tools/ledger.mjs record --pr 150            # sessions looked up by the PR's head branch (needs the hook)
node tools/ledger.mjs report [--since <ref>]     # tokens per PR, per node, totals
```

`--sessions` takes Claude Code session ids, `agent-<id>` for one subagent's transcript alone (a fan-out
worker), Codex thread ids and Antigravity conversation ids; the provider is found from where the
transcript is unless `--provider` says. `--dry-run` prints the row without appending it. Prices come from
`cockpit/ui/src/lib/sessions/metrics.ts`; `node --test tools/ledger.test.mjs` runs the tests.

## The hook

`node tools/ledger.mjs hook` appends one line per stop to `~/.vantage/ledger-sessions.jsonl` (outside
the repo): provider, session id, agent id for a subagent, cwd, git branch of that cwd, start, end.
`record` without `--sessions` reads it. Register it (use the main checkout's absolute path):

Claude Code, `~/.claude/settings.json`:

```json
"hooks": {
  "Stop": [{ "hooks": [{ "type": "command", "command": "node E:/MajorProjects/INFRASTRUCTURE/vantage/tools/ledger.mjs hook" }] }],
  "SubagentStop": [{ "hooks": [{ "type": "command", "command": "node E:/MajorProjects/INFRASTRUCTURE/vantage/tools/ledger.mjs hook" }] }]
}
```

Codex, `~/.codex/config.toml` (Codex passes its payload as the last argument):

```toml
notify = ["node", "E:/MajorProjects/INFRASTRUCTURE/vantage/tools/ledger.mjs", "hook"]
```

## What is not measured

| Provider | Gap |
|---|---|
| Claude Code | Nothing in the transcript is missing. On `SubagentStop` from `main`/`master`, the hook automatically attributes a fan-out worker to its lane's branch by matching paths in `cwd` and `tool_use` inputs against linked git worktrees (falling back to `~/.vantage/lanes.jsonl` if the worktree was pruned before stop); if 0 or >1 linked worktrees match, it fails closed to `main` (pass `--sessions agent-<id>` in that case). The orchestrator's own share of a PR is not split out. |
| Codex | Cache writes (the rollout reports none) and cost (no OpenAI prices in `metrics.ts`). The notify payload carries `thread-id` only on recent Codex versions; without it nothing is logged. |
| Antigravity | Cache writes (none in `transcript.jsonl`) and cost (no Gemini prices). `agy` has no hook, so its conversations are always passed by id (`~/.gemini/antigravity-cli/cache/last_conversations.json` maps a worktree to its last one). |
