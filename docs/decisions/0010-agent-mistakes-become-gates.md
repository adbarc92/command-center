# Mistakes agents made become gates; the prose that is left stays only where an eval shows it helps

## Current state

Status: decided 2026-12-06 (the rule, in the owner's words below). The gates and the eval result are on
`chore/ablation-enforce`; the prose cuts there are proposed until that PR merges.

**Decision:** every problem seen in agent runs is enforced by a check instead of a sentence:
`tools/agent-guards.mjs` (CI workflow `agent-guards.yml` and `.githooks/pre-push`) and `tools/lane.mjs`.
Prose that a check replaced is cut from the worker brief. The prose left was put through the
instruction-ablation eval; all of it earned its place, and the two failure modes the eval saw became gates.

`tools/lane.mjs` turns the pre-push hook on in the lane's worktree only (`git config --worktree`), so the
main checkout keeps its own hooks. The hook runs the CI guards plus `cargo fmt --check` (clippy stays in
CI; no cargo on PATH is a warning). K8 files (work graph, STATUS, ROADMAP, handoffs) pass in CI with the
PR label `coordinator`, and on a local push with `VANTAGE_COORDINATOR=1 git push`.

**Open questions:**

1. CI cannot read `workgraph.mjs` (private claudekit repository; K4 forbids copying it here). Add a
   read-only `CLAUDEKIT_TOKEN` secret, or publish the work-graph skill? Recommend the secret.
2. Create the PR label `coordinator` for coordinator PRs that edit the graph, STATUS, ROADMAP or handoffs?
   Recommend yes.

## History

### 2026-12-06 — the rule and the eval's pre-registration

- The owner: "We should empirically enforce anything that caused problems rather than relying on
  prompting. Run ablation to accomplish this." And: speed and token efficiency are all that counts, so
  the eval is as small as the skill allows. Relayed by the orchestrator; the pre-registration was not
  shown to the owner before the runs, which the skill asks for, and is recorded here instead.
- Pre-registration hash `9ac671086a925512f0a695fddcc835cdcdd37224` (probe `a6bfe07e`): one task (a spec
  for node N1), 8 automated points, conditions A (all text), B (domain lines), C (one line), the skill's
  default prune rule, 3 runs each with Opus in Claude Code 2.1.337, no judge model.
- Result: medians A 8, B 6, C 4 (runs: A 8 8 8; B 7 6 6; C 4 4 4). B ≥ C + 2 and A ≥ B + 2, so all text
  under test is kept. No run leaked. C cited no code in any run (B's "cite as path:line" line); only A
  ended every spec with owner questions that each recommend an option (the brief's line). Both failure
  modes, seen in 3 and 5 runs, are now gates for new specs.
