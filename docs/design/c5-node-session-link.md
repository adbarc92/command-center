# C5: how a graph node names its session — options for the owner

Prepared 2026-12-05 by an overnight hygiene agent. **Nothing here is decided.** The owner rules; the answer is
then recorded on [`decisions/0001-graph-view-three-pane-layout.md`](../decisions/0001-graph-view-three-pane-layout.md)
and question C5 of the [project-mode design](../superpowers/specs/2026-12-05-project-mode-orchestration-design.md).

## Recommendation

**D: keep the `session` field as built for now, and add an app-side link when project mode (O14b) needs it.**
The field already works (O11c, #115) and unblocks the graph-view trial (O11-trial) as soon as one node has an id.
Rule K8 keeps agents working a node out of `docs/work-graph.json`, and A4 of the design keeps the orchestrator's status in a run log outside git, so in a run nothing fills the
field in itself; that need arrives with O14b, which is the right time to build the app-side link (B).

**To rule in one line**, reply for example: `C5: D` (or A, B, C), and for the trial: `trial: yes, add a session to <node>`.

## Options

| | What links a node to its session | Cost now | Can an agent fill it during a run (K8, A4) | Session ids in git |
|---|---|---|---|---|
| **A** | An optional `session` field on the node in `docs/work-graph.json`, holding a session id; a node without one opens nothing | None: built in #115 | No: only the owner, or an agent he asks, can add one | Yes, in a public repository; ids are local to one computer, so on another the node opens nothing |
| **B** | The app keeps a node-to-session list on this computer (per repository and node id), filled when a node's session is started or by a "link this session" action | New code: the stored list and the action | Yes | No |
| **C** | A session whose title names the node id (for example `[O11c]`) counts as the node's session | Small code; no storage | Yes | No |
| **D (recommended)** | A now; B added with O14b, with the field kept as a manual override | None now | Now no, after O14b yes | Only where the owner adds one by hand |

Notes:

- **C is fragile:** several sessions can carry the same id, and it depends on how sessions get titled.
- **What the trial needs either way:** a node with a `session` id the app knows. Under A or D, the owner can add
  one himself, or tell an agent which node and which session; K8 means an agent does not do it unasked.
- **Not covered here:** C5's other parser details (where "failed" comes from, whether soft dependencies block
  "ready", "dropped" as a state, and so on) stay open in the design.
