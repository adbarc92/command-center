# Owner inbox

`node tools/owner-inbox.mjs inbox [--json]` lists everything waiting on the owner, most-blocking first: the
owner questions at the end of proposed specs and research notes (on `main` and on open PR branches), the
decision and gate nodes in `docs/work-graph.json` that are not done, and open PRs that wait for the owner's
merge; each item carries its recommendation, source and the graph nodes its answer unblocks, and `--json`
gives an agent what it needs for AskUserQuestion calls. `node tools/owner-inbox.mjs digest --since <ISO time
| git ref>` prints at most eight lines on an unattended run: PRs merged, nodes newly done, PRs and items
waiting for the owner, and red CI. Run the digest and the inbox at the end of an overnight run, for its
closing packet, and run the inbox at session start when acting as orchestrator. CI runs
`node tools/owner-inbox.mjs lint`, which fails when a proposed spec under `docs/superpowers/specs/` has no
owner-questions section the parser can read (a heading such as "## Open questions for the owner" followed by
a numbered or bulleted list).
