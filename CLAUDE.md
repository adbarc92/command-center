# CLAUDE.md

Read [docs/ROUTER.md](docs/ROUTER.md) first; it routes to every doc.

Project conventions live in the global `~/.claude/CLAUDE.md` and this project's memory store
(`MEMORY.md` index, auto-loaded at session start).

<!-- atlas:begin -->
## Atlas
- Look an area up before working in it: `node .atlas/atlas.mjs query <path|symbol>`.
- When you read a file a Form covers, its invariants are added to your context automatically.
- Changed a public surface a Form or feature doc covers? Update the doc, or run
  `node .atlas/atlas.mjs attest <doc> "<why it is still true>"`.
- Never edit a Form's Invariants, Hidden decisions or Gates without a decision record in docs/atlas/decisions/.
<!-- atlas:end -->
