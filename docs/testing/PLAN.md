---
plan-format: 1
next_id: 134

# RATIFICATION PENDING (proposed 2026-08-13, first run) — the Impact axis, 1-5 per module.
# Nothing here was derived from call-graph fan-in; these are judgments about blast radius.
spine_weight:
  tauri_host: 5           # the desktop shell: a defect here freezes or kills the whole product
  ui_shell: 5             # App.svelte is the only surface the operator touches
  build_ci_gate: 5        # the gate itself: if it does not run, no other module's coverage is real
  dev_scripts: 3          # build/demo scripts; failure is loud and local
  session_state: 2        # developer-experience plugin; failure loses a session note
  py_tools: 2             # operator hooks; failure degrades a Claude session, not the product

core_entry_points:        # ratified traversal roots for reachability
  - cockpit/ui/src/main.ts
  - cockpit/ui/src-tauri/src/main.rs

tier_map:
  tauri-host:
    runners: ["cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml"]
    globs:   [cockpit/ui/src-tauri/**]
    trust:   reports-dne
    in_ci:   true           # 2026-11-29: jobs.test (`cargo test (workspace)`) runs these tests and
                            # is the one REQUIRED status check. jobs.test-cockpit is gone.
    parse_spec:
      ok: '^test (?<test>\S+) \.\.\. ok$'
      summary: '^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; (\d+) filtered out'
  vitest:
    runners: ["npm test (cwd cockpit/ui)"]
    globs:   [cockpit/ui/src/**]
    trust:   reports-dne
    in_ci:   true           # 2026-09-11: #60 added jobs.test-ui (`vitest (cockpit/ui)`).
                            # ADVISORY ONLY — not a required status check; see GAP-133.
                            # 2026-11-29: both still true.
    parse_spec:
      ok: '^ . (?<file>src/\S+) \((?<n>\d+) tests?\)'
      summary: '^\s*Tests\s+(\d+) passed \((\d+)\)$'
  node-embargo:           # ORPHANED 2026-09-11 — retained pending ratification (R7), not deleted.
    # The runner no longer exists: scripts/embargo-guard.test.mjs, the guard, both git hooks,
    # the denylist and the CI job were all removed in cb11214 (2026-08-30). This tier can never
    # execute again, and no pass/fail rows for it appear in this run's inventory. It is kept
    # here rather than dropped because removing a tier changes what `in_ci` claims mean for the
    # entries that cite it (GAP-122, GAP-123) — a human should retire tier and entries together.
    runners: ["node --test scripts/embargo-guard.test.mjs   # DELETED in cb11214"]
    globs:   [scripts/**]
    trust:   unverified     # no runner -> no captured pass/fail -> (static-only)
    in_ci:   false          # the `embargo` CI job was removed with it
    parse_spec:
      ok: '^ok (?<n>\d+) - (?<test>.+)$'
      summary: '^# pass (\d+)$'
  node-session-state:
    runners: ['node --test "plugins/session-state/test/*.test.mjs"']
    globs:   [plugins/session-state/**]
    trust:   reports-dne
    in_ci:   false
    parse_spec:
      ok: '^ok (?<n>\d+) - (?<test>.+)$'
      summary: '^# pass (\d+)$'
  pytest:
    runners: ["uv run pytest (cwd tools/budget-checkpoint)", "uv run pytest (cwd tools/cache-countdown)"]
    globs:   [tools/**]
    trust:   reports-dne
    in_ci:   false
    parse_spec:
      ok: '^\.+\s+\[\s*\d+%\]$'
      summary: '^(\d+) passed(?:, (\d+) skipped)?(?:, (\d+) failed)? in [\d.]+s$'
  manual:
    runners: ["a watched GUI session on the target machine"]
    globs:   []             # 2026-11-29: spikes/SPIKE-RESULTS.md is gone; see R4
    trust:   unverified
    in_ci:   false
    parse_spec:
      ok: 'PASS'
      summary: 'n/a - a human writes the result row by hand'
---

# Testing Plan — Command Center

> Risk-ranked map of testing gaps, automated and human-QA in one ranking. Produced by the
> `testing-plan` skill. **This file is the register; it writes no tests and changes no code.**
> Entries are append-only and IDs are never reused. `decision` / `rationale` / `owner` are
> human-owned fields — a scan may propose, never overwrite.

## 1. Run stamp

| | |
|---|---|
| **Run** | 2026-09-11 (second run — first real re-scan) |
| **Commit** | `10150fd` on `docs/testing-plan-rerun-2026-09-11` (clean tree) |
| **Previous run** | 2026-08-13 @ `a3edc78` (bootstrap), hand-reconciled 2026-08-16, never re-scanned until now |
| **Repo age** | 266 commits, first commit 2026-06-04 (99 days) |
| **Churn window** | **143 of 266 commits now fall OUTSIDE the 90-day window** (123 inside). At bootstrap the window covered the repo's whole history, so churn skewed high across the board; this run is the first where it discriminates. Likelihood fell for many entries as a direct result. |
| **Scope** | Lane B re-verified **all 132 entries across 13 modules**. Lane A (new-gap scanning) was **deliberately not dispatched** — see R11. |
| **Phase 3** | 7 demotion-shaped proposals refuted adversarially: **1 confirmed, 6 refuted**. Without this phase four entries would have closed wrongly, two of them on tests that are tautological. |

_Prior run stamp, retained: 2026-08-13 @ `a3edc78` on `feat/plugin-runtime`, working tree `M cockpit/ui/src-tauri/src/plugins/manager.rs` + `?? cockpit/ui/src-tauri/tests/` (concurrent work by another agent), 223 commits / 70 days._

### Scope decision — 2026-11-29 (not a rescan)

The owner removed the fleet engine, the Projects board and the plugin runtime from this repository.
105 entries whose subject went with them were **retired** and their text taken out of §5; git history
keeps it. The retired IDs are listed there and are not reused. "Retired" is not one of the register's
legal status transitions: it was made by the owner's scope decision, not by a scan, and no gap was
found to be covered. The per-tier results, trust verdicts and coverage holes of the 2026-09-11 run were
about the removed code for the most part and were taken out with the entries.

**Read what is left with these limits in mind:**

- The last scan is the 2026-09-11 one, at a commit before the session organizer existed. **No entry
  covers the session organizer's own code** (the session index, the terminal host, the configuration
  file, the Sessions and Settings views). A rescan is due.
- No score, status or human-owned field of a kept entry was changed. Kept entries may name files that
  are gone; six carry a dated note saying so (`GAP-012`, `GAP-057`, `GAP-069`, `GAP-125`, `GAP-132`,
  `GAP-133`). Any other mention of a retired `GAP` is a pointer into git history.
- The manual results in `spikes/SPIKE-RESULTS.md` were about the engine and the plugin runtime; that
  file moved or was removed with them, so the manual tier has no checklist home (see R4).
- Two automated suites in the tree were still run by no CI job at the last scan: the session-state
  plugin's and the Python tools' (`GAP-112`).

## 2. Trust verdicts

From the 2026-09-11 run, for the runners that remain. Nothing was re-run for the scope decision.

| Tier · runner | Trust | Basis (2026-09-11) |
|---|---|---|
| `tauri-host` · `cargo test` | `reports-dne` | libtest reports an `ignored` count. |
| `vitest` · `npm test` | `reports-dne` | The summary distinguishes passed, skipped and todo. |
| `node-embargo` · ~~`node --test`~~ | **n/a — runner deleted** | Removed on 2026-08-30; see R7. |
| `node-session-state` · `node --test` | `reports-dne` | TAP reports skipped and todo separately from passed. |
| `pytest` · `uv run pytest` | `cannot-distinguish` | The runner could not start on the scanning machine; see R8. |
| `manual` · watched GUI | `unverified` | A human writes the result by hand. |

## 3. Needs ratification

_R5 and R10 were about retired entries and were taken out on 2026-11-29._

Durable — carried across runs until a human answers. Nothing below has been applied.

| # | Awaiting | Detail |
|---|---|---|
| R1 | `spine_weight` | The whole table in the front matter is a first-run **proposal**. It is the Impact axis of every score in this file. Confirm or amend before the next run treats it as ratified. |
| R2 | `core_entry_points` | Two roots remain of the four proposed; the engine's two are gone. `plugins/session-state/**` and `tools/**` are reachable from **none** of them — their real entry points are the Claude Code hook contract (`hooks.json`, the `.ps1` wrappers) and the `/save-state` skill. Ratify whether those count as additional roots. |
| R3 | Phase-3 dispatch shape | On this bootstrap run the scanners returned ~200 candidates. Risk-tiered solo refutation of every one was not affordable, so refuters were dispatched **grouped by module** over the highest-risk and live-defect-asserting claims; the remainder are written `(unverified)`. Ratify this as the standing policy for large bootstrap runs, or require a second pass. |
| R4 | Manual checklist home | **2026-11-29: `spikes/SPIKE-RESULTS.md` is gone, so a new home must be named.** Earlier text: `spikes/SPIKE-RESULTS.md` was seeded as the single manual-QA source. `docs/handoff/2026-06-24-human-gated-spikes-runbook.md` and `2026-06-25-spikes-handoff.md` also contain human-gated procedures but are marked SUPERSEDED. Confirm SPIKE-RESULTS is canonical, or name a real checklist file. |
| R6 | Tier `in_ci` key | `tier_map` here carries a non-standard `in_ci` boolean per tier. It is the single most load-bearing fact this plan discovered and there was nowhere else in the schema to put it. Ratify the key or move it. **2026-09-11: the key proved its worth and also proved insufficient** — `in_ci: true` no longer distinguishes a gate that blocks from one that merely reports. Consider `in_ci` + `required`. |
| **R7** | Retire the `node-embargo` tier **and** `GAP-122` / `GAP-123` together | Their whole subject — guard, test file, both git hooks, denylist and CI job — was deleted in `cb11214`. Rename-follow was performed on all three anchors and terminates at that commit with no successor. **"The subject code was deleted" is not one of the twelve legal transitions**, so no status was moved. A human must decide: retire the entries, and drop the tier from `tier_map`, in one edit. |
| **R8** | The `pytest` tier cannot run on this machine | `uv run pytest` fails in both tools with `Failed to canonicalize script path`; the `.venv` console shims embed the repository's pre-reorg path. This is the **fourth** instance of reorg fallout (after the Rust build cache and a private announcements app's venv, both recorded in #67). The fix is `uv sync`, which mutates the working tree — out of scope for this skill, which writes only this file. Ratify whether a broken-runner tier should keep `reports-dne` or drop to `cannot-distinguish` permanently. |
| **R9** | `GAP-110`'s closure conditions | It is the run's ONE confirmed demotion, but its refuter attached four conditions, two of which are now satisfied here (`tier_map` flags flipped; the per-tier table and coverage hole #1 rewritten). Still outstanding: **no regression pin exists** — `scripts/ci-shape.test.mjs` is absent, so deleting `jobs.test-ui` would trip no test — and the entry's title still says "135 tests" where the suite is now 166. |
| **R11** | Lane A was not dispatched this run | Only Lane B (re-verification) ran, across all 13 modules. New-gap scanning was skipped deliberately: the register already holds 132 entries, the stated objective was retirement and reconciliation, and R3 sets the precedent for bounding dispatch on large runs. **Consequence to accept or reject:** genuinely new gaps in the 13 changed modules were not looked for this run. |

## 4. Index

Machine-owned and fully regenerated each run. Ranks are re-densified `1..N` every time;
tie-break is `(impact desc, likelihood desc, GAP id asc)`.

### 4.1 Ranked open gaps

Re-densified on 2026-11-29 after the retirements. The scores are those of the 2026-09-11 run.

| rank | id | risk | title |
|---:|---|---:|---|
| **1** | `GAP-011` | **20** (L4×I5) | Smoke 1.10: Vite HMR still works under the host CSP (manual) |
| **2** | `GAP-012` | **20** (L4×I5) | Smoke Part 2: packaged build launched and run end to end (run 3); bundle contents still unasserted (manual) |
| **3** | `GAP-057` | **20** (L4×I5) | The Tauri host crate is a standalone workspace, so CI never runs one of its tests |
| **4** | `GAP-068` | **20** (L4×I5) | The updater is registered against an empty pubkey and a `.example` endpoint |
| **5** | `GAP-069` | **20** (L4×I5) | `lib.rs:run`'s ExitRequested ordering is load-bearing and enforced only by statement order |
| **6** | `GAP-111` | **20** (L4×I5) | `npm run check` (353 files) is not in CI, and two source files are typechecked by nothing |
| **7** | `GAP-113` | **20** (L4×I5) | No lint, format, or static-analysis gate exists anywhere |
| **8** | `GAP-123` | **20** (L4×I5) | The git hooks and CI's inline commit-message range are shell nothing executes |
| **9** | `GAP-125` | **20** (L4×I5) | `index.html` loads Google Fonts against a CSP that has no `font-src` and no such origin |
| **10** | `GAP-132` | **20** (L4×I5) | CI bundles the app on three OSes and never looks inside the bundle |
| **11** | `GAP-133` | **20** (L4×I5) | Only one CI check can block a merge; the other four are advisory |
| **12** | `GAP-112` | **15** (L3×I5) | Three whole test suites outside the Rust workspace are invoked by no gate |
| **13** | `GAP-114` | **15** (L3×I5) | `release.yml` signs and publishes without running a single test |
| **14** | `GAP-122` | **12** (L4×I3) | The embargo guard's `--all` mode, its skip paths, and its only write path are untested |
| **15** | `GAP-103` | **8** (L4×I2) | The session-state SessionEnd hook has never been observed firing |
| **16** | `GAP-104` | **8** (L4×I2) | The Stop hook spawns eight sequential git subprocesses against a 5-second budget |
| **17** | `GAP-106` | **8** (L4×I2) | `withLock` steals a lock from a demonstrably live holder, and `sleep` busy-spins |
| **18** | `GAP-107` | **8** (L4×I2) | Two `repoRoot` spawns per hook, and a torn `git status` renders as a real branch called `null` |
| **19** | `GAP-126` | **8** (L4×I2) | The PowerShell hooks Claude Code actually executes are tested by nothing, in any repo language |
| **20** | `GAP-127` | **8** (L4×I2) | `deploy_globals.py` mutates the user's real `settings.json` and `CLAUDE.md` with no tests at all |
| **21** | `GAP-128` | **8** (L4×I2) | `context-offload` has no test infrastructure, and its update path corrupts on any Windows path |
| **22** | `GAP-131` | **8** (L4×I2) | Both `install.ps1` scripts are the same 85 lines twice, with an untested `Copy-Item` nesting hazard |
| **23** | `GAP-105` | **6** (L3×I2) | `capture_end` drops a timeline record and deletes the only backup in the same breath |
| **24** | `GAP-108` | **6** (L3×I2) | The session-state hook contract is validated only for file existence |
| **25** | `GAP-109` | **6** (L3×I2) | `capture_rich`'s four failure arms are the plugin's only user-visible errors and none is tested |
| **26** | `GAP-129` | **6** (L3×I2) | cache-countdown's headline feature is inert, and its self-test cannot fail |
| **27** | `GAP-130` | **6** (L3×I2) | Both Python tools' console-script entry points are the untested side of the process boundary |

### 4.2 By status

| status | count | ids |
|---|---:|---|
| `open` | 27 | all other entries |
| `covered` | 1 | `GAP-110` |

105 further entries were retired on 2026-11-29 and are listed at the top of §5.

## 5. Entries

One flat list, `GAP-###` ascending, append-only. **Status is a field, not a section.** Ordering and
grouping live in the Index (§4), never here.

_Retired on 2026-11-29 by the owner's scope decision (§1), 105 entries whose subject is no longer
in this repository: `GAP-001` to `GAP-010`, `GAP-013` to `GAP-056`, `GAP-058` to `GAP-067`, `GAP-070` to `GAP-102`, `GAP-115` to `GAP-121`, `GAP-124`. Their text is in git history. Their IDs are not reused._

### GAP-011 — Smoke 1.10: Vite HMR still works under the host CSP (manual)

| field | value |
|---|---|
| **status** | `open` <!-- human --> |
| **claim_type** | `manual-unverified` |
| **layer** | manual |
| **verified_by** | manual |
| **anchors** | `spikes/SPIKE-RESULTS.md#smoke-run-1--2026-08-10`, `1.10` |
| **governs** | `cockpit/ui/src-tauri/tauri.conf.json`, `cockpit/ui/vite.config.ts` |
| **last_manual_pass** | — (never_verified) |
| **risk** | L4 × I5 = **20** |
| **observations** | manual_coverage_pts=5, churn_90d=2 (churn_pts=2), never_verified=true |
| **anchor_sites** | 1 |
| **first_seen** | 2026-08-10 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** Nothing in the repo reads `tauri.conf.json`'s CSP and checks it against what the
app actually loads — not the 19-file vitest suite, not either workflow. Two concrete drifts are
already visible and unguarded (`GAP-066` frame-src origin form, `GAP-125` index.html loading Google
Fonts against a `style-src 'self'` policy). HMR is only the most visible symptom of that class.

**Concrete test.** **The static half is automatable — see `GAP-066`.** Parse `tauri.conf.json` and
assert every origin any code path can request is admitted by the directive that governs it. Whether
the WebView2 HMR socket actually connects stays human.

### GAP-012 — Smoke Part 2: packaged build launched and run end to end (run 3); bundle contents still unasserted (manual)

| field | value |
|---|---|
| **status** | `open` <!-- human --> |
| **claim_type** | `manual-unverified` |
| **layer** | manual |
| **verified_by** | manual |
| **anchors** | `spikes/SPIKE-RESULTS.md#remaining-human-gate--interactive-dev--packaged-smoke-not-run-headlessly`, `Part 2` |
| **governs** | `cockpit/ui/src-tauri/tauri.conf.json`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `cockpit/ui/scripts/build-sidecar.mjs` |
| **last_manual_pass** | — (never_verified) |
| **risk** | L4 × I5 = **20** |
| **observations** | manual_coverage_pts=5, churn_90d=5 (churn_pts=3), never_verified=true |
| **anchor_sites** | 1 |
| **first_seen** | 2026-07-17 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** CI produces `.msi`/`.exe`/`.dmg`/`.app`/`.deb`/`.AppImage` on three OSes with
`if-no-files-found: warn` — so a bundle producing zero files does not even fail the job — and never
launches one. `release.yml` signs and publishes without launching one either. **No packaged build of
this app has ever been confirmed to start.** Every packaged-only concern is unexercised by every
automated gate: the `ccplugin://` scheme without a dev server, `externalBin` resolution, the updater.

**Concrete test.** **Partially automatable — see `GAP-121`.** A CI step that unpacks the produced
bundle and asserts `binaries/fleetd-serve*` is inside it and answers `--version` would catch the
build-order class cheaply. Launching the GUI stays human, but it should become a per-release row that
must be PASS before a draft release is published.

**Note 2026-11-29 (scope decision; not a rescan).** The `ccplugin://` scheme, `externalBin` and
`build-sidecar.mjs` named here are gone with the plugin runtime and the engine, and `GAP-121` is
retired. What stands is the manual row: a packaged build of the current app has not been launched and
run end to end.

### GAP-057 — The Tauri host crate is a standalone workspace, so CI never runs one of its tests

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-symbol` |
| **layer** | build_ci_gate |
| **verified_by** | automated |
| **anchors** | `cockpit/ui/src-tauri/Cargo.toml:[workspace]`, `Cargo.toml:workspace.members`, `.github/workflows/ci.yml:jobs.test` |
| **risk** | L4 × I5 = **20** |
| **observations** | coverage_pts=5, branches=0 (branch_pts=1), churn_90d=5 (churn_pts=3) |
| **anchor_sites** | 3 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **ratification_pending** | Phase 3 REFUTED the proposed closure. `cargo test (cockpit)` now runs on every PR (3cc1ae6), so the literal title is false and risk should fall — but the entry's own Concrete test specified a repo-root guard walking every Cargo.toml to catch the NEXT standalone crate, and no test in any language reads a workflow file or walks manifests. The job is also advisory, not required, which is the harm the entry's rationale names verbatim. |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** Verified from source: line 2 of `cockpit/ui/src-tauri/Cargo.toml` is a bare
`[workspace]` with the comment "Standalone workspace so the parent Cargo workspace doesn't claim this
crate", and the root members are only `crates/fleet-core` and `crates/fleetd`. So `cargo test
--workspace` in CI's `test` job never reaches the crate that contains the sidecar supervisor, the
`ccplugin://` handler, the webview embedding layer, the dashboard commands and the app-plugin runtime.
CI's only contact with it is compilation inside `tauri build`. **This entry is the multiplier on every
other `tauri_host` and `app_plugin_runtime` finding in this plan** — including the tests the concurrent
carve-out work is writing right now, which will not gate a PR either.

**Concrete test.** Add `cargo test --manifest-path cockpit/ui/src-tauri/Cargo.toml` to the `test` job.
Pair it with a repo-root guard that walks every `Cargo.toml`, collects those declaring their own
`[workspace]`, and asserts each is named in an allowlist CI is known to invoke — so the next standalone
crate cannot silently drop out.

**Note 2026-11-29 (scope decision; not a rescan).** The root cargo workspace held only the engine and
is removed, so the app crate is the only Rust crate left. The modules named in the rationale are gone.
The title no longer holds: `jobs.test` (`cargo test (workspace)`, the required check) runs this crate's
tests, and the root `Cargo.toml` the anchors name is gone. The guard in the concrete test does not exist.
A rescan should decide whether this entry is still open.

### GAP-068 — The updater is registered against an empty pubkey and a `.example` endpoint

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-symbol` |
| **layer** | tauri-host |
| **verified_by** | automated |
| **anchors** | `cockpit/ui/src-tauri/tauri.conf.json:plugins.updater`, `cockpit/ui/src-tauri/src/lib.rs:run#updater-registration` |
| **risk** | L4 × I5 = **20** |
| **observations** | coverage_pts=5, branches=2 (branch_pts=1), churn_90d=6 (churn_pts=4) |
| **anchor_sites** | 2 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** **Phase-3 confirmed.** `pubkey` is the empty string and the single endpoint host is
a reserved `.example` name; `lib.rs` registers the plugin unconditionally with no `Builder::pubkey`
override, and no build step patches the config. Meanwhile `release.yml` injects
`TAURI_SIGNING_PRIVATE_KEY` for all three OSes — so a tagged build produces **signed artifacts whose
signature can never verify**, pointed at a nonexistent host. `tauri build` validates bundling, not
updater semantics, and no smoke row mentions the updater. `lib.rs` has zero tests.

**Concrete test.** A config-coherence test asserting `plugins.updater.pubkey` is non-empty, that no
endpoint host ends in `.example`/`.invalid`, and that every endpoint retains its
`{{target}}/{{arch}}/{{current_version}}` placeholders. Pair with a `release.yml` assertion that signing
key and verifying pubkey cannot be configured one-sidedly.

### GAP-069 — `lib.rs:run`'s ExitRequested ordering is load-bearing and enforced only by statement order

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-symbol` |
| **layer** | tauri-host |
| **verified_by** | automated |
| **anchors** | `cockpit/ui/src-tauri/src/lib.rs:run#exit-requested`, `cockpit/ui/src-tauri/src/lib.rs:run#generate-handler` |
| **risk** | L4 × I5 = **20** |
| **observations** | coverage_pts=5, branches=2 (branch_pts=1), churn_90d=6 (churn_pts=4) |
| **anchor_sites** | 2 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** `lib.rs` has zero tests and is a ratified core entry point. The handler's comment
states the sidecar must be reaped first "so the supervisor doesn't respawn it as we tear down" — an
ordering nothing enforces. Smoke row 1.9b (`GAP-010`) recorded a live, undiagnosed anomaly here, which
is precisely the signal this contract deserves a mechanical guard. The registration block is the other
silent-drift surface: adding a command and forgetting the `generate_handler!` line compiles clean and
fails only as a runtime "command not found" in the webview.

**Concrete test.** A source-structure guard (same technique the concurrent
`tests/tauri_command_threading.rs` uses): assert `SidecarSupervisor::shutdown` appears at an earlier
byte offset than `stop_all_owned`, which precedes `app_handle.exit(0)`; and assert every name in
`generate_handler!` resolves to a real `#[tauri::command]` in the tree.

**Note 2026-11-29 (scope decision; not a rescan).** The sidecar and the plugin teardown are gone. The
exit handler now ends the hosted terminals before it exits. The entry needs new anchors and a new
concrete test from a rescan.

### GAP-103 — The session-state SessionEnd hook has never been observed firing

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `manual-uncovered` |
| **layer** | manual |
| **verified_by** | manual |
| **anchors** | `plugins/session-state/hooks/hooks.json:SessionEnd`, `plugins/session-state/src/capture_end.mjs:module` |
| **governs** | `plugins/session-state/hooks/hooks.json`, `plugins/session-state/src/capture_end.mjs` |
| **last_manual_pass** | — (never_verified) |
| **risk** | L4 × I2 = **8** |
| **observations** | manual_coverage_pts=5, churn_90d=1 (churn_pts=2), never_verified=true |
| **anchor_sites** | 2 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** The module's own spike record verified exactly two events ("Both hooks fired —
SessionStart and Stop") and `claude plugin details` reported "Hooks (2)". `hooks.json` declares three.
So SessionEnd — the **only** path that writes a durable timeline record from a hook, the only path that
unlinks a finished session's scratch file, and the only caller of `prune` outside the CLI — has never
been observed firing in a real session on any OS. `entries.test.mjs` invokes the script directly but
asserts only the `reason === 'clear'` skip. The whole body is wrapped in a bare `try {} catch {}`
ending in `process.exit(0)`, so if the event never arrives with the expected payload, every session's
state is silently lost, scratch files accumulate forever, and the store never prunes — with no error
surface anywhere.

**Concrete test.** Extend the spike protocol with a SessionEnd leg: install into a throwaway
`CLAUDE_CONFIG_DIR`, run a session, exit normally, and assert `claude plugin details` lists three hooks,
that `timeline.jsonl` gained a `SessionEnd:<reason>` record, that the scratch file was unlinked, and
that prune ran. Then repeat with `reason=clear` and assert nothing is appended.

### GAP-104 — The Stop hook spawns eight sequential git subprocesses against a 5-second budget

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `manual-uncovered` |
| **layer** | manual |
| **verified_by** | manual |
| **anchors** | `plugins/session-state/hooks/hooks.json:Stop`, `plugins/session-state/src/capture_scratch.mjs:module`, `plugins/session-state/src/keying.mjs:repoRoot` |
| **governs** | `plugins/session-state/src/capture_scratch.mjs`, `plugins/session-state/src/keying.mjs`, `plugins/session-state/src/gitfacts.mjs` |
| **last_manual_pass** | — (never_verified) |
| **risk** | L4 × I2 = **8** |
| **observations** | manual_coverage_pts=5, churn_90d=3 (churn_pts=3), never_verified=true |
| **anchor_sites** | 3 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** **Phase-3 confirmed, count exact.** Eight `execFileSync` git spawns on the Stop
path, each carrying its own 5000 ms timeout, against a `"timeout": 5` (seconds) hook budget — an
internal worst case of ~40 s. Two of the eight are pure waste: `repoRoot(cwd)` is called, then
`stateDir(cwd)` re-enters `repoKey → repoRoot` with no memoization (`GAP-107`). This is the
highest-frequency path in the plugin — it runs at the end of **every** assistant turn — and nothing
anywhere bounds its latency; the spec even asserts the opposite as settled fact. The 30 s throttle is
also confirmed to sit **after** `collectGitFacts`, because the skip condition compares the
already-collected facts, so it saves one `writeFileSync` and no subprocess at all.

**Concrete test.** Time `capture_scratch.mjs` against a large synthetic repo with a dirty worktree and
assert wall time stays well inside 2 s. Then reorder so the throttle short-circuits before
`collectGitFacts`, and add the missing throttle unit tests (second run does not rewrite; a real git
change does rewrite inside the window; a corrupt scratch recovers).

### GAP-105 — `capture_end` drops a timeline record and deletes the only backup in the same breath

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-branch` |
| **layer** | node-session-state |
| **verified_by** | automated |
| **anchors** | `plugins/session-state/src/store.mjs:appendRecord#locktimeout-false`, `plugins/session-state/src/capture_end.mjs:module#ignores-return` |
| **risk** | L3 × I2 = **6** |
| **observations** | coverage_pts=4, branches=3 (branch_pts=2), churn_90d=1 (churn_pts=2) |
| **anchor_sites** | 2 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** **Phase-3 confirmed.** `appendRecord` returns `false` specifically on
`LockTimeout` — a checked-return contract — and `capture_end.mjs` calls it as a bare expression
statement, then unconditionally unlinks its own scratch file and prunes, all inside a bare
`try {} catch {}` with `exit(0)` and no output. So under contention the record is dropped **and** the
scratch copy, the only other place that session's git facts survive, is deleted. `capture_rich.mjs`
handles the identical return correctly (preserves the temp file, prints a retry), which proves the
contract was understood and then not honoured on the auto path. `lock.test.mjs` shows `LockTimeout` is
reachable in ~1 s of contention, and two Claude sessions in one repo is a routine setup.

**Concrete test.** Pre-create `timeline.lock` holding a live-pid fresh token, run `capture_end.mjs`,
and assert `timeline.jsonl` is unchanged **and** `scratch/<sid>.json` still exists.

### GAP-106 — `withLock` steals a lock from a demonstrably live holder, and `sleep` busy-spins

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-branch` |
| **layer** | node-session-state |
| **verified_by** | automated |
| **anchors** | `plugins/session-state/src/lock.mjs:withLock#age-steal-with-live-pid`, `plugins/session-state/src/lock.mjs:sleep` |
| **risk** | L4 × I2 = **8** |
| **observations** | coverage_pts=4, branches=11 (branch_pts=4), churn_90d=2 (churn_pts=2) |
| **anchor_sites** | 2 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** Every lock test is single-process and hand-fabricates lockfiles; no test ever has
two real processes contend. Two hazards follow from the source. The age backstop is **unconditional**:
it steals whenever mtime exceeds `maxAgeMs` even when the recorded pid is alive — so a holder that
stalls past 60 s (a paused debugger, a suspended laptop, a network-mounted `~/.claude`) has its lock
taken while still inside `fn()`, producing two concurrent writers doing `appendFileSync` plus a full
`latest.md` rewrite. The ownership-checked release stops the loser deleting the winner's lock but does
nothing about the two bodies running at once — that is the actual data-loss window. Second, `sleep` is
a hard busy-spin, so contention burns a core for up to `tries * backoffMs` inside a hook that fires
every turn; no test has ever paid that cost.

**Concrete test.** Spawn eight child processes each calling `appendRecord` against one shared temp dir;
assert `readTimeline(dir).length === 8`, that the raw line count matches (`readTimeline` swallows torn
lines), and that `latest.md` is complete rather than a truncated interleave. Add a holder-stalls-past-
`maxAgeMs` case asserting the two appends do not interleave.

### GAP-107 — Two `repoRoot` spawns per hook, and a torn `git status` renders as a real branch called `null`

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `duplicated-logic` |
| **layer** | node-session-state |
| **verified_by** | automated |
| **anchors** | `plugins/session-state/src/keying.mjs:stateDir`, `plugins/session-state/src/keying.mjs:repoKey`, `plugins/session-state/src/gitfacts.mjs:collectGitFacts#status-failure` |
| **risk** | L4 × I2 = **8** |
| **observations** | coverage_pts=4, branches=9 (branch_pts=3), churn_90d=3 (churn_pts=3) |
| **anchor_sites** | 3 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** All three capture entries do `repoRoot(cwd)` then `stateDir(cwd)`, and `stateDir`
re-enters `repoRoot` internally — the same subprocess twice, on the timeout-constrained path
(`GAP-104`). It is also a correctness hazard: `repoRoot` is evaluated at two different instants, so a
transient failure yields `repo` and `dir` derived from different roots, which `checkMeta` then reports
as a spurious COLLISION. Separately, `collectGitFacts`' status IIFE does `catch { return "" }`, and
`parsePorcelainV2("")` returns `{branch: null, detached: false, dirty: []}` — indistinguishable from a
clean attached repo. `head` is still populated from the separate `git log`, so `fmtGit` renders the
literal ``branch `null` @ abc1234``, and that garbage record becomes the freshest entry the next
session's resume block reads.

**Concrete test.** A spawn-counting test (PATH-shadow `git` with a counter) asserting at most one
`rev-parse --show-toplevel` per capture. Plus a PATH-shadowed git that fails only on `status`, asserting
the result is rejected or clearly marked degraded rather than reporting `branch: null`.

### GAP-108 — The session-state hook contract is validated only for file existence

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `duplicated-logic` |
| **layer** | node-session-state |
| **verified_by** | automated |
| **anchors** | `plugins/session-state/hooks/hooks.json:SessionStart`, `plugins/session-state/src/resume.mjs:module#source-gate`, `plugins/session-state/test/manifest.test.mjs:manifest-validity` |
| **risk** | L3 × I2 = **6** |
| **observations** | coverage_pts=4, branches=4 (branch_pts=2), churn_90d=1 (churn_pts=2) |
| **anchor_sites** | 3 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** The source gate is written twice — declaratively as `"matcher": "startup|resume"`
and imperatively as `["startup","resume"].includes(data.source)` — and the spec calls the alignment
deliberate. Nothing checks it. `manifest.test.mjs` asserts exactly one thing per hook: that the script
file exists. It never looks at the matcher, at `type`/`command`, or at the Stop entry's `timeout: 5` —
so widening the matcher produces hooks that fire and silently no-op, narrowing it kills resume with no
failing test, and dropping the timeout field (the only thing bounding the every-turn hook) passes
everything. The hook contract **is** this module's real entry point.

**Concrete test.** Read `hooks.json`, split the SessionStart matcher on `|`, and assert the set equals
the array `resume.mjs` gates on (export it and import it in both). Same for `capture_end.mjs`'s SKIP
set. Assert every entry has `type: 'command'`, `command: 'node'`, an `args[0]` under
`${CLAUDE_PLUGIN_ROOT}/`, and that Stop still carries a numeric timeout.

### GAP-109 — `capture_rich`'s four failure arms are the plugin's only user-visible errors and none is tested

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-branch` |
| **layer** | node-session-state |
| **verified_by** | automated |
| **anchors** | `plugins/session-state/src/capture_rich.mjs:module#failure-arms`, `plugins/session-state/src/store.mjs:prune#locktimeout-skip` |
| **risk** | L3 × I2 = **6** |
| **observations** | coverage_pts=4, branches=7 (branch_pts=3), churn_90d=1 (churn_pts=2) |
| **anchor_sites** | 2 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** `entries.test.mjs` exercises only the success path, and the `/save-state` skill
tells the model to read and relay these arms. Two concrete defects sit in that dead text: the retry
command it prints is `node capture_rich.mjs --input ${input}` — a bare relative script name that cannot
run from the user's cwd, handed to a user the skill instructs not to blind-retry — and `${input}` is
interpolated **unquoted**, so any temp path containing a space (routine on Windows) produces a broken
command anyway. The spec mandated "a fixture path containing a space" and no test in the suite uses
one. Bundled here: `prune`'s `LockTimeout` arm silently abandons truncation with no retry and no
signal, and its only automatic caller is the SessionEnd hook that may never fire (`GAP-103`).

**Concrete test.** Table-drive the four arms (no input; malformed JSON; repo-key collision; lock held)
asserting exit code, the message, and that the temp file is preserved — with a fixture dir whose name
contains a space, and asserting the printed retry command is absolute and shell-quoted. Plus a held-lock
`prune` asserting the file is untouched and a later uncontended prune truncates.

### GAP-110 — `npm test` — 135 tests over the whole cockpit UI — is not in CI

| field | value |
|---|---|
| **status** | `covered` |
| **claim_type** | `untested-symbol` |
| **layer** | build_ci_gate |
| **verified_by** | automated |
| **anchors** | `.github/workflows/ci.yml:jobs`, `cockpit/ui/package.json:scripts.test` |
| **risk** | L3 × I5 = **15** |
| **observations** | coverage_pts=4, branches=2 (branch_pts=1), churn_90d=5 (churn_pts=3) |
| **anchor_sites** | 2 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **ratification_pending** | closure carries four conditions: mint GAP-133 for the enforcement gap; no regression pin exists (scripts/ci-shape.test.mjs absent); tier_map.vitest in_ci and the §1 per-tier row must flip in the same edit; title's "135 tests" is now 166 |
| **covered_since** | `3cc1ae6` (2026-08-15, PR #60) |
| **covering_test** | `.github/workflows/ci.yml:jobs.test-ui` (`vitest (cockpit/ui)` -> `npm test` -> `vitest run`) |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** Verified: the only npm invocations anywhere in `.github/workflows` are `npm ci`,
`npm run sidecar`, `npm run tauri build`, and `npm run sidecar:release`. The 19 vitest files gate
nothing on push or PR; the only thing CI proves about the UI is that `vite build` compiled it.
**Every UI entry in this plan inherits this** — including every test the automatable smoke items below
would add. Orchestrator captured a real run this session: 135/135 green, so the suite is real and
healthy and simply ungated.

**Concrete test.** `scripts/ci-shape.test.mjs` (node:test, added to the `embargo` job which already runs
`node --test`): parse `ci.yml` with js-yaml and assert some step's `run` matches `/npm (run )?test|vitest/`.
Fails today; passes once the step is added.

### GAP-111 — `npm run check` (353 files) is not in CI, and two source files are typechecked by nothing

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-symbol` |
| **layer** | build_ci_gate |
| **verified_by** | automated |
| **anchors** | `cockpit/ui/package.json:scripts.check`, `cockpit/ui/tsconfig.node.json:include` |
| **risk** | L4 × I5 = **20** |
| **observations** | coverage_pts=5, branches=0 (branch_pts=1), churn_90d=3 (churn_pts=3) |
| **anchor_sites** | 2 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** `check` = `svelte-check --tsconfig ./tsconfig.app.json && tsc -p tsconfig.node.json`,
invoked by no workflow step. `vite build` (the `beforeBuildCommand`) strips types without checking them,
so a type error in a `.svelte`/`.ts` file is invisible to CI end to end. `SPIKE-RESULTS.md` records that
`npm run check` was not even *runnable* at session start (empty `node_modules`) — exactly how a
never-CI'd gate rots. Compounding it: `tsconfig.node.json:include` is `["vite.config.ts"]` only and
`tsconfig.app.json` is `src/**`, so `vitest.config.ts` and `cockpit/ui/scripts/build-sidecar.mjs` are
typechecked by nothing even if `check` were wired in — and `tsconfig.node.json` is the only project
enabling `noUnusedLocals`/`noFallthroughCasesInSwitch`, applied to exactly one 9-line file.

**Concrete test.** Assert a `ci.yml` step runs `npm run check`; separately assert every tracked
`.ts`/`.mjs` under `cockpit/ui` (excluding `node_modules`/`dist`) is matched by exactly one project's
`include`.

### GAP-112 — Three whole test suites outside the Rust workspace are invoked by no gate

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-symbol` |
| **layer** | build_ci_gate |
| **verified_by** | automated |
| **anchors** | `.github/workflows/ci.yml:jobs.test`, `plugins/session-state/test`, `tools/budget-checkpoint/pyproject.toml:[tool.pytest.ini_options]`, `tools/cache-countdown/pyproject.toml:[tool.pytest.ini_options]` |
| **risk** | L3 × I5 = **15** |
| **observations** | coverage_pts=4, branches=0 (branch_pts=1), churn_90d=5 (churn_pts=3) |
| **anchor_sites** | 4 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** Verified and captured green this session: `node --test
"plugins/session-state/test/*.test.mjs"` → 52/52, `uv run pytest` in `budget-checkpoint` → 24, in
`cache-countdown` → 29. **None of the three is invoked by any workflow step.** There is no
`package.json` under `plugins/session-state` and the strings `python`, `pytest` and `uv` appear nowhere
in `.github/workflows`. All three back things that run on the maintainer's machine on every session —
Stop hooks, SessionStart hooks, the session timeline — so a regression merged to `main` silently
degrades every future Claude Code session, and 105 passing tests would never notice.

**Concrete test.** Add the two steps (`node --test` needs no `package.json`; both pyprojects already set
`testpaths` and a pytest dev group, so `uv run pytest` is one line each) and assert their presence in
`scripts/ci-shape.test.mjs` so they cannot be quietly dropped again.

### GAP-113 — No lint, format, or static-analysis gate exists anywhere

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-symbol` |
| **layer** | build_ci_gate |
| **verified_by** | automated |
| **anchors** | `.github/workflows/ci.yml:jobs` |
| **risk** | L4 × I5 = **20** |
| **observations** | coverage_pts=5, branches=0 (branch_pts=1), churn_90d=5 (churn_pts=3) |
| **anchor_sites** | 1 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **ratification_pending** | Phase 3 REFUTED the proposed closure. Split proposed: retire the Rust fmt+clippy sub-claim (evidence 3cc1ae6/#60), keep open (a) no JS/TS lint or format gate anywhere — eslint/prettier absent repo-wide, svelte-check/tsc are type checkers; (b) the job is advisory, not required; (c) no ci-shape assertion pins it. Risk should fall from 20 but not to zero. |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** Exhaustive grep: `clippy`, `rustfmt` and `cargo fmt` appear in zero files under
`.github/`, `.githooks/`, and every `Cargo.toml`; there is no eslint or prettier either. Clippy catches
several correctness-adjacent classes this codebase is actively exposed to for free — `await` while
holding a lock, blocking calls in async contexts, needless clones in the supervisor's threads — and it
has no automated reader. Given the repo's history (`GAP-005`), a lint that flags blocking-in-async is
disproportionately valuable here.

**Concrete test.** Add a `lint` job running `cargo clippy -- -D warnings` and `cargo fmt --check` over
the root workspace **and** over `cockpit/ui/src-tauri` (which needs its own `--manifest-path`, per
`GAP-057`), then assert both in `scripts/ci-shape.test.mjs`.

### GAP-114 — `release.yml` signs and publishes without running a single test

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-symbol` |
| **layer** | build_ci_gate |
| **verified_by** | automated |
| **anchors** | `.github/workflows/release.yml:jobs.release` |
| **risk** | L3 × I5 = **15** |
| **observations** | coverage_pts=5, branches=2 (branch_pts=1), churn_90d=0 (churn_pts=1) |
| **anchor_sites** | 1 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** **Phase-3 confirmed.** One job, no `needs:`, no test command: checkout → toolchain
→ cache → node → apt → `npm ci` → `npm run sidecar:release` → `tauri-action` with `releaseDraft: true`.
And the refuter found the sharper point: `ci.yml` triggers on `push: branches: ["**"]` and
`pull_request` — **a tag ref is not a branch**, so `cargo test --workspace` does not even run on a `v*`
tag push. A tag from a red branch produces a signed, notarized, published release; a human clicking
publish is a review step, not a gate. `ci.yml`'s own `build` job has `needs: test`, so the pattern
exists and was omitted here.

**Concrete test.** Assert the `release` job either contains a test step or a `needs:` on a job that
does, before the `tauri-action` step. Cheapest real fix: `uses: ./.github/workflows/ci.yml`.

### GAP-122 — The embargo guard's `--all` mode, its skip paths, and its only write path are untested

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-branch` |
| **layer** | node-embargo |
| **verified_by** | automated |
| **anchors** | `scripts/embargo-guard.mjs:modeAll`, `scripts/embargo-guard.mjs:runOverFiles#skip-paths`, `scripts/embargo-guard.mjs:modeAddEntry` |
| **risk** | L4 × I3 = **12** |
| **observations** | coverage_pts=4, branches=6 (branch_pts=3), churn_90d=4 (churn_pts=3) |
| **anchor_sites** | 3 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **ratification_pending** | Subject code DELETED. All three anchors point into scripts/embargo-guard.mjs, removed wholesale in cb11214 ('chore: remove the embargo guard', 2026-08-30) along with its test file, the CI job, both git hooks and the denylist. Rename-follow performed: git log --follow terminates at cb11214 with no successor, and git log -S 'modeAll' shows the symbol added in aff09e9 and removed in cb11214, never relocated. 'The subject was deleted' is not one of the twelve legal transitions, so this needs human adjudication rather than a status move. The node-embargo TIER is orphaned by the same commit and should be removed from tier_map. |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** The guard is the repo's one real security gate and one of only two things CI runs —
yet `embargo-guard.test.mjs` exercises only `--staged` and `--message`. **`--all` is the mode CI
actually invokes** and has zero direct coverage, and it differs materially: it reads the working tree
while `--staged` reads the staged blob. The header states "we report every skip rather than passing
silently — a guard that quietly declines to look at something reads as clean when it never checked" —
and nothing tests that: `MAX_BYTES`, the unreadable catch, and especially `isBinary` (a NUL in the first
8000 bytes) are all exit-0 paths, and `isBinary` skips with **no warning at all**, so a token in a
UTF-16 doc passes as clean. Worst of all, `modeAddEntry` — the only write path and the only way a
denylist is ever created — is invoked by no test; every test hand-rolls its denylist via a helper that
duplicates the salt+digest derivation. If the two ever disagree, every test still passes and every real
denylist silently matches nothing.

**Concrete test.** Add `--all` cases (clean and leaking, plus an `ls-files` entry missing on disk); a
>8 MiB file, a NUL-containing file, and an unreadable file each asserting a **reported** skip; and a
`--add-entry` case asserting the written digest/salt, that the plaintext token appears nowhere in the
file, that re-adding exits 1, and that a second add preserves the first entry.

### GAP-123 — The git hooks and CI's inline commit-message range are shell nothing executes

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-symbol` |
| **layer** | build_ci_gate |
| **verified_by** | automated |
| **anchors** | `.githooks/pre-commit:GUARD_ROOT`, `.githooks/commit-msg:GUARD_ROOT`, `.github/workflows/ci.yml:jobs.embargo#base-ref-fallback` |
| **risk** | L4 × I5 = **20** |
| **observations** | coverage_pts=5, branches=2 (branch_pts=1), churn_90d=5 (churn_pts=3) |
| **anchor_sites** | 3 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **ratification_pending** | Subject code DELETED, same commit cb11214: .githooks/pre-commit (-24), .githooks/commit-msg (-19) and ci.yml's embargo job (-65 lines). Rename-follow confirms removal, not relocation; .githooks/ no longer exists and ci.yml has no embargo job among its six. Needs the same human adjudication as GAP-122 — the claim has no subject rather than being covered. |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** The guard-side half is tested; the **hook** side is not tested at all.
`GUARD_ROOT="$(cd "$(dirname "$0")/.." && pwd)"` and the node-missing fail-closed branch are shell no
test executes — and the pre-commit comment records the exact incident it prevents (a relative
`core.hooksPath` makes git find no hook in a worktree and silently commit), which is precisely the
condition nothing verifies. Bundled here: `ci.yml`'s embargo job contains bespoke inline shell that
exists only in the YAML and runs only on GitHub, with two untested branches — the base-ref fallback and
the `git rev-parse --verify` guard that degrades to `git log -50`. If the range resolves wrong the guard
scans the wrong commits and reports clean; the fallback also silently caps at 50, so on a long branch
older commits are never scanned and the failure mode is a **pass**.

**Concrete test.** `scripts/githooks.test.mjs`: a scratch repo with an absolute `core.hooksPath`,
asserting a leaking commit is rejected and no commit object created; a `git worktree` case asserting
`GUARD_ROOT` resolves back to the guard-bearing checkout; and a no-node PATH case asserting exit 1.
Extract the CI shell into `scripts/collect-commit-messages.sh` and cover both branches.

### GAP-125 — `index.html` loads Google Fonts against a CSP that has no `font-src` and no such origin

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `manual-uncovered` |
| **layer** | manual |
| **verified_by** | manual |
| **anchors** | `cockpit/ui/index.html:head` |
| **governs** | `cockpit/ui/index.html`, `cockpit/ui/src-tauri/tauri.conf.json` |
| **last_manual_pass** | — (never_verified) |
| **risk** | L4 × I5 = **20** |
| **observations** | manual_coverage_pts=5, churn_90d=2 (churn_pts=2), never_verified=true |
| **anchor_sites** | 1 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** `index.html` loads Oxanium and IBM Plex Mono from `fonts.googleapis.com` /
`fonts.gstatic.com` while `tauri.conf.json` sets `default-src 'self'; style-src 'self' 'unsafe-inline'`
with **no `font-src`** and no googleapis origin — so the packaged webview should refuse the stylesheet
and silently fall back to system fonts. Whether this already manifests in dev or only packaged is
**unverified** (the app could not be launched during this run). Either way the app depends on network
reachability at startup for its typography, unverified offline. Nothing in the 19-file vitest suite or
in either workflow reads `index.html` at all.

**Concrete test.** A vitest case reading `index.html` and `tauri.conf.json` and asserting every external
origin referenced by a `<link>`/`<script>` is permitted by the directive that governs it — which fails
today. Pair with a human check: launch the packaged app offline and confirm the typography is
intentional rather than accidental fallback.

**Note 2026-11-29 (read against the tree; not a rescan).** The title no longer holds: `index.html` has no
font link, and the fonts are bundled from `@fontsource` packages. The content security policy still has
no `font-src`, so bundled fonts load under `default-src 'self'`. The concrete test does not exist. A
rescan should decide whether this entry is still open.

### GAP-126 — The PowerShell hooks Claude Code actually executes are tested by nothing, in any repo language

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-symbol` |
| **layer** | pytest |
| **verified_by** | automated |
| **anchors** | `tools/budget-checkpoint/hooks/budget-checkpoint.ps1:script`, `tools/cache-countdown/hooks/cache-timer-write.ps1:script`, `tools/cache-countdown/hooks/cache-timer-resume.ps1:script` |
| **risk** | L4 × I2 = **8** |
| **observations** | coverage_pts=5, branches=9 (branch_pts=3), churn_90d=0 (churn_pts=1) |
| **anchor_sites** | 3 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** These are the processes Claude Code spawns on **every Stop event on the user's
machine**, and nothing tests PowerShell anywhere in this repo. Concrete hazards visible in 31 lines:
the shim pipes `uv run`'s stdout straight through to Claude Code, whose hook-output contract is strict
JSON — so any uv resolution notice on a cold `--project` dir yields malformed hook output; the
`try{}catch{}` is dead cover, because with `$ErrorActionPreference='Continue'` a native non-zero exit
does not raise a terminating error; and `uv run` cold start can exceed the 10 s hook timeout
`install.ps1` writes into settings.json, stalling the end of every turn. On the cache-countdown side,
`cache-timer-write.ps1` is the **sole producer** of the state file the feature consumes and its format
is only ever approximated in tests by a hand-written timestamp literal; it does an unlocked
read-modify-write of a file the resume hook also writes, and `$sid` is interpolated straight into a
path with no sanitization. The two hooks are also ~40 identical lines differing only in one boolean.

**Concrete test.** A pwsh harness with a stub `uv` on PATH: assert stdout is byte-exact (a stub printing
chatter before the JSON must FAIL), exit code 0 on stub exits 1/2/127 and when `uv` is absent, and
completion inside 10 s cold. For the timer hooks, pipe a realistic Stop payload with `$env:USERPROFILE`
at a temp dir and feed the result straight into `core.read_timer_file`, then repeat for empty stdin,
non-JSON, a missing `session_id`, a `session_id` containing path separators, a corrupt existing file,
and a drive-root `cwd`. Extract the shared body into one `Write-CacheTimer -Stopped <bool>` first.

### GAP-127 — `deploy_globals.py` mutates the user's real `settings.json` and `CLAUDE.md` with no tests at all

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-symbol` |
| **layer** | pytest |
| **verified_by** | automated |
| **anchors** | `tools/lane-z-integration/deploy_globals.py:merge_settings`, `tools/lane-z-integration/deploy_globals.py:append_claude_md`, `tools/lane-z-integration/deploy_globals.py:deploy_tools`, `tools/lane-z-integration/deploy_globals.py:recall_command` |
| **risk** | L4 × I2 = **8** |
| **observations** | coverage_pts=5, branches=13 (branch_pts=4), churn_90d=0 (churn_pts=1) |
| **anchor_sites** | 4 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** The only code in the module that mutates files the README itself flags as having
"no git rollback", and `tools/lane-z-integration/` has no pyproject and no tests directory. Four
distinct defects are visible: the idempotency guard is an exact string compare against a freshly
rendered absolute path, so any separator or quoting difference **appends a duplicate SessionStart hook
on every run**; `json.loads` on the existing settings is unguarded and raises *after* `backup()` and
`deploy_tools()` have already run, leaving a partially-applied deploy with no unwind;
`append_claude_md` warns "would create it" and then, under `--apply`, actually writes — the one case
with no backup, since `backup()` returns early for a nonexistent file; and `recall_command` hardcodes
the bare interpreter name `python`, which on a stock Windows box is frequently the Store
app-execution alias, silently making the recall hook dead at every session start (indistinguishable
from "no memory yet", because `recall.py` prints nothing in that case).

**Concrete test.** pytest against a temp `--config-dir`: run `--apply` twice and assert exactly one
recall entry, including when the same hook is spelled with different separators; a malformed existing
settings.json asserting a clear failure with CLAUDE.md untouched; the create path asserting the message
matches what actually happens; and an execution test that the emitted `recall_command` runs, with a
config dir containing a space.

### GAP-128 — `context-offload` has no test infrastructure, and its update path corrupts on any Windows path

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-branch` |
| **layer** | pytest |
| **verified_by** | automated |
| **anchors** | `tools/context-offload/offload.py:upsert_index#regex-replacement-escape`, `tools/context-offload/offload.py:main#unsanitized-slug`, `tools/context-offload/recall.py:main` |
| **risk** | L4 × I2 = **8** |
| **observations** | coverage_pts=5, branches=7 (branch_pts=3), churn_90d=0 (churn_pts=1) |
| **anchor_sites** | 3 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **ratification_pending** | Second anchor RE-ANCHORED: the #unsanitized-slug condition is real but does not live at resolve_memory_dir, which never receives --slug. The bypass is main:134 (`slug = args.slug or slugify(args.title)`) flowing into write_note:83. Re-anchored rather than dropped. #regex-replacement-escape confirmed at offload.py:103-113: the caller-supplied summary is passed as the replacement argument to line_re.sub, so a backslash path or \1/\g<0> is interpreted — and only on the update branch. |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** No pyproject, no tests directory — not one line executes under any harness — and
`recall.py` is a **live SessionStart hook** with a 5 s timeout whose stdout is injected verbatim into
the model's context. Three concrete defects: `upsert_index` passes the caller-supplied entry as a regex
**replacement template**, so a summary containing `D:\proj\...` raises `re.error: bad escape \p` — and
only on the *second* offload of the same slug, exactly the idempotent re-run the docstring advertises
as safe; an explicit `--slug` bypasses `slugify` entirely, so a traversal writes outside the memory
store, and the caller composing that argument is an LLM; and `render_hook` does no escaping of note
titles or summaries, making the memory store an unescaped prompt-injection surface into every future
session, with `--max-notes` defaulting to unbounded so the tool built to reduce token cost injects the
whole index. Exit code is hardcoded 0, so every failure is silent.

**Concrete test.** Stand up a pyproject and tests dir, then: `upsert_index` with a backslash path, `\1`,
and `\g<0>` in the summary asserting literal insertion; `--slug '../../evil'` and `'a/b'` asserting
rejection; and `main()` against a temp `CLAUDE_CONFIG_DIR` asserting `--format hook` prints **nothing**
for a zero-entry index, that a summary containing `</session-memory>` cannot break the envelope, and
that a 500-entry index stays inside the 5 s budget.

### GAP-129 — cache-countdown's headline feature is inert, and its self-test cannot fail

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `manual-uncovered` |
| **layer** | manual |
| **verified_by** | manual |
| **anchors** | `tools/cache-countdown/src/cache_countdown/core.py:cost_at_stake`, `tools/cache-countdown/src/cache_countdown/ticker.py:_self_test` |
| **governs** | `tools/cache-countdown/**` |
| **last_manual_pass** | — (never_verified) |
| **risk** | L3 × I2 = **6** |
| **observations** | manual_coverage_pts=5, churn_90d=0 (churn_pts=1), never_verified=true |
| **anchor_sites** | 2 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** **Phase-3 confirmed on both halves.** cost-at-stake leads the pyproject description
and the README, but no writer in the repo ever populates `cached_tokens` — the two PowerShell hooks set
only `session_id`, `stopped`, `timestamp`, `project`, `cwd`, and merely copy pre-existing keys forward.
So `cost_at_stake` returns `None` on every real tick and the dollar figure never renders. Every test
that exercises it hand-injects the value, and `_self_test` injects the same constant — so **the one
human-facing check actively conceals the gap** by always displaying a cost the production path cannot
produce. And `_self_test` asserts nothing at all: it prints "N bells rung (expected … 6)" and
unconditionally `return 0`, so an operator seeing "4 bells rung" still gets a zero exit. (In fairness,
`core.py` and the README do disclose the missing writer in prose.)
*(A related claim — that `ticker.state_dir` and the hooks resolve `~/.claude` to different directories
under `CLAUDE_CONFIG_DIR` — was **Phase-3 refuted**: on Windows `Path.home()` resolves via `USERPROFILE`,
the same directory the hooks write to, and `recall.py` shares no file with the ticker. A latent
inconsistency, not a live defect. Recorded so it is not re-flagged.)*

**Concrete test.** Make `_self_test` compare against the expected bell count and stage sequence and
return non-zero on mismatch, then add a pytest that monkeypatches `bells_crossed` to 0 and asserts it
fails. Separately drive the real producer end to end: run `cache-timer-write.ps1`, then
`cache-countdown --file <that file> --once`, and assert explicitly whether a cost figure is present —
either wire a `cached_tokens` writer or document the feature as inert.

### GAP-130 — Both Python tools' console-script entry points are the untested side of the process boundary

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-symbol` |
| **layer** | pytest |
| **verified_by** | automated |
| **anchors** | `tools/budget-checkpoint/src/budget_checkpoint/hook.py:main`, `tools/cache-countdown/src/cache_countdown/ticker.py:main` |
| **risk** | L3 × I2 = **6** |
| **observations** | coverage_pts=4, branches=5 (branch_pts=2), churn_90d=0 (churn_pts=1) |
| **anchor_sites** | 2 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **ratification_pending** | Third anchor DROPPED: core.py:count_turns has a genuine direct call (test_core.py:41-70, four tests), so under the untested-symbol procedure that anchor fails and cannot carry the entry. The two `main` anchors do carry it — neither module's main is imported or invoked, and no test uses subprocess or sys.stdin, so the console-script process boundary is unexecuted. The residual perf concern about count_turns is a different claim and needs its own entry if wanted. |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** The tests cover `build_output`/`run` and the injected-dependency `run()` loop, but
never `main` — so everything unique to the real entry point is unexecuted: `sys.stdin.read()` (which
blocks until EOF; if Claude Code ever spawns the hook without closing stdin the process hangs to the
10 s timeout on every Stop), the stdout write+flush, the blanket `except Exception: return 0`, and the
module-level UTF-8 `reconfigure` that exists only because Windows consoles default to cp1252. On the
ticker side, argument parsing, the `--file`/`--session`/`--self-test` dispatch and the `load()` closure
are all untested, and `--interval` is unvalidated — `--interval 0` busy-spins at 100 % of a core, a
negative raises mid-loop. The unreachable `return 2` after `parser.error(...)` is a tell that this path
has never been run. Related and cheap: `count_turns` json-parses **every line of the full transcript**
on every Stop, and the tests feed it 2–60 line files, so the cost characteristic that matters is
asserted nowhere.

**Concrete test.** Subprocess-level tests invoking the installed console scripts: assert exit 0 and
empty stdout for garbage input, byte-exact JSON on a threshold crossing, UTF-8-decodable output with
non-ASCII content, and that the process **exits** rather than hanging on an open-but-idle stdin. For the
ticker, assert each `--file`/`--session` dispatch, the corrupt-file swallow, and `--interval 0`. Add a
scaled perf assertion on `count_turns` against a 40 k-line transcript.

### GAP-131 — Both `install.ps1` scripts are the same 85 lines twice, with an untested `Copy-Item` nesting hazard

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `duplicated-logic` |
| **layer** | pytest |
| **verified_by** | automated |
| **anchors** | `tools/budget-checkpoint/install.ps1:script`, `tools/cache-countdown/install.ps1:script`, `tools/cache-countdown/install.ps1:Get-HookEntries` |
| **risk** | L4 × I2 = **8** |
| **observations** | coverage_pts=5, branches=3 (branch_pts=2), churn_90d=0 (churn_pts=1) |
| **anchor_sites** | 3 |
| **first_seen** | 2026-08-13 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **ratification_pending** | Wording correction proposed: '85 lines twice' is overstated. The files are 74 and 88 lines with ~43 non-blank lines common verbatim — identical param/$InstallDir block, identical four-call Copy-Item sequence, identical uv block, identical trailing ConvertTo-Json; cache is a superset, not a copy. Both shared hazards stand and are untested: the recursive Copy-Item nesting hazard is byte-identical in both, and neither file carries '#requires -Version', so the ConvertTo-Json single-element-unwrap hazard under PowerShell 5.1 is undefended in both. |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** Identical param blocks, encoding line, four `Copy-Item` calls, uv block and trailing
`ConvertTo-Json`, differing only in names, a timeout value, and a comment. Every defect in one is a
defect in the other, and with zero PowerShell tests, fixing one and forgetting the other is the likely
outcome. Two shared hazards: `Copy-Item -Path <src>\src -Destination $InstallDir -Recurse -Force`
creates `<InstallDir>\src` on a first run but copies **into** it on a re-run (classic footgun,
unverified for this exact invocation), leaving a stale package at the path `uv run` actually imports —
so the user "reinstalls", sees success, and keeps running old code. And `Get-HookEntries`' output **is**
the install contract, pasted into a real settings.json, with nothing validating its shape: neither
script declares `#requires -Version 7.0`, and under Windows PowerShell 5.1 `ConvertTo-Json` unwraps a
single-element array into a bare object, producing an entry Claude Code silently ignores — the hook
simply never fires, with no error anywhere.

**Concrete test.** Run each installer twice into the same temp `-InstallDir` and assert the tree is
identical after the second run — specifically no `<InstallDir>\src\src` — and that `uv run --project`
still resolves. Run `-PrintHooksOnly` under **both** pwsh 7 and `powershell.exe` and assert the parsed
JSON has an array of matcher objects. Then factor the shared body into one parameterised script.

### GAP-132 — CI bundles the app on three OSes and never looks inside the bundle

| field | value |
|---|---|
| **status** | `open` <!-- human --> |
| **claim_type** | `untested-symbol` |
| **layer** | build_ci_gate |
| **verified_by** | manual |
| **anchors** | `.github/workflows/ci.yml:jobs.build`, `cockpit/ui/src-tauri/tauri.conf.json`, `spikes/SPIKE-RESULTS.md#smoke-run-3` |
| **governs** | `cockpit/ui/src-tauri/tauri.conf.json`, `cockpit/ui/src-tauri/src/view_plugins.rs`, `.github/workflows/ci.yml` |
| **last_manual_pass** | 2026-08-16 (found by inspection during Smoke run 3 preflight) |
| **risk** | L4 × I5 = **20** |
| **observations** | coverage_pts=5 (no gate inspects a produced bundle at all), branches=0 (a workflow job has no counted branches), produced_a_real_defect=true (D-8), instances_of_pattern=5, churn_90d=6 (churn_pts=4) |
| **anchor_sites** | 3 |
| **first_seen** | 2026-08-16 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **ratification_pending** | Three machine-owned format defects corrected this run: claim_type was `absent-coverage`, which is outside the closed taxonomy; layer was `build/packaging` while every sibling uses build_ci_gate; and the anchor was `.github/workflows/ci.yml:311`, a file:line anchor the format forbids — which had ALREADY drifted (tauri build is now at :310 and 311 is blank), the exact failure the anchor rule exists to prevent. Substance unchanged: nothing on HEAD inspects a produced bundle. PR #76 proposes three assertion steps but is OPEN, so it is not credited. Partial mitigation the entry predates: packaged_plugin_root.rs guards D-8's class at CONFIG level and is CI-gated via jobs.test-cockpit, but never opens a bundle. |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** This is the register entry for the pattern behind **five** defects on
`feat/plugin-runtime`, every one of which passed every automated gate:

- **D-1** — `pluginSrc` emitted a URL unusable on the primary target; `loader.test.ts:52` **asserted
  the broken string as expected**.
- **D-2** — `grantedCapabilities` was computed and discarded; every plugin got every capability.
  `bridge.test.ts:360` **asserted the full host set as correct**.
- **D-7** — `sendFullState` was tested against plain objects; production passes Svelte `$state`
  proxies, which are not structured-cloneable. The fake could not fail the way production did.
- **D-8** — `bundle.resources` did not exist, so **no packaged build could load any view-plugin**.
- **D-4** — a third instance of the main-event-loop family already guarded by
  `tests/tauri_command_threading.rs`.

The shape is one thing: **the dev path is exercised; the path that ships is neither wired nor
asserted.** Twice a test actively *defended* the defect, which is worse than absent coverage — it
converts a gap into a false guarantee.

**The important correction.** It is tempting to write "CI never builds the app". **That is false.**
`ci.yml:311` runs `npm run tauri build` on `windows-latest`, `macos-latest` and `ubuntu-latest` and
uploads the bundles as artifacts, on every run. D-8 did not slip past a missing build — it slipped
past a **successful** one. A green `tauri build` means "it compiled and packaged", never "it packaged
the right files".

**Concrete test.** Cheap, because the artifacts already exist. Add a CI step after `tauri build` that
unzips the produced bundle and asserts `plugins/reference/index.html` and `plugin-sdk/index.js` are
present at the paths `resource_dir()` resolves. That single assertion would have caught D-8 on the
commit that introduced it. `cockpit/ui/src-tauri/tests/packaged_plugin_root.rs` already closes the
*config* half (the mapping exists and its sources exist on disk); this entry covers the *artifact*
half, which no gate touches.

Second, structural: a smoke-test lane that **launches the built artifact headlessly** and asserts the
handshake completes would have caught D-1, D-7 and D-8 together. That is the general fix; the unzip
assertion is the cheap one to do first.

**Note 2026-11-29 (scope decision; not a rescan).** D-1, D-2, D-7 and D-8 were defects of the removed
plugin runtime, and the files the concrete test names are gone. What stands is the pattern, and that
it should be checked for this app's bundle.

### GAP-133 — Only one CI check can block a merge; the other four are advisory

| field | value |
|---|---|
| **status** | `open` |
| **claim_type** | `untested-branch` |
| **layer** | build_ci_gate |
| **verified_by** | automated |
| **anchors** | `.github/workflows/ci.yml:jobs.lint`, `.github/workflows/ci.yml:jobs.check`, `.github/workflows/ci.yml:jobs.test-ui`, `.github/workflows/ci.yml:jobs.test-cockpit` |
| **governs** | `.github/workflows/ci.yml` |
| **risk** | L4 × I5 = **20** |
| **observations** | coverage_pts=5 (nothing asserts which contexts are required), branches=0, churn_90d=4 (churn_pts=3) |
| **anchor_sites** | 4 |
| **first_seen** | 2026-09-11 |
| **last_verified** | 2026-09-11 @ `10150fd` |
| **decision** | — |
| **rationale** | — |

**Risk rationale.** Branch protection on `main` lists exactly one required context —
`cargo test (workspace)` — and the ruleset list is empty. So `lint` (`fmt + clippy`), `check`
(`svelte-check + tsc`), `test-ui` (`vitest`) and `test-cockpit` (`cargo test (cockpit)`) all run on
every push and pull request, can go red, and **cannot stop a merge**. This is not hypothetical: `cargo fmt`
was failing on `main` from #67 onward and **#67, #68 and #71 each merged with the gate red** — their
merge-commit CI runs all record `failure`. It was noticed only when a human read the run list.

This entry exists because three separate Phase-3 refuters reached it independently while trying to
close `GAP-110`, `GAP-113` and `GAP-057`: each of those entries is written as "no gate exists", each
is now false as written, and each remains substantively open for the same reason — a check that
cannot block is a notifier, not a gate. Splitting that shared cause into its own entry is what lets
those three be narrowed honestly instead of being held open on a premise that has expired.

**Concrete test.** Assert the required-contexts list rather than the job list: in
`scripts/ci-shape.test.mjs` (which does not yet exist and is also `GAP-110`/`GAP-113`/`GAP-057`'s
missing pin), parse `ci.yml` for every job `name:`, then compare against a committed allowlist of
contexts expected to be *required*; fail when a job exists that is not in it. The repo already has
precedent for managing this deliberately — branch protection was edited when the `embargo guard`
required check was deleted.

**Note 2026-11-29 (read against the tree and the branch protection; not a rescan).** `jobs.test-cockpit`
is gone, so that anchor points at nothing. `cargo test (workspace)` is still the one required context,
and its job now runs the app crate's tests, so those do block a merge. What stands: `lint`, `check`,
`test-ui` and the `build` matrix are advisory, and nothing asserts the list of required contexts.

## 6. Change log

Append-only, newest first. One dated, commit-stamped block per run.

### 2026-11-29 — scope decision (hand edit, not a run)

The owner removed the fleet engine, the Projects board and the plugin runtime. 105 entries about them
were retired and their text taken out (§1, §5). R5 and R10, the per-tier results, the coverage holes,
the engine and plugin rows of the front matter, and the 2026-08-16 reconciliation block went with them.
No kept entry's score, status or human-owned field was changed. Nothing was scanned or run. Earlier
entries of this log are unchanged and name retired IDs and deleted files.

Later the same day the `tier_map` comments were corrected against `ci.yml`, and dated notes were added to
`GAP-057`, `GAP-125` and `GAP-133`. No score or status was changed.

### 2026-09-11 @ `10150fd` — second run (first real re-scan)

**Freshness.** Scanned at `10150fd` on `docs/testing-plan-rerun-2026-09-11`, clean tree. Per-tier:
`tauri-host` GREEN (40/0/0), `vitest` GREEN (23 files / 166 tests, 0 skipped / 0 todo),
`node-session-state` GREEN (52/52, 0 skipped / 0 todo). **`rust-workspace` ran but FAILED the green
predicate** — exit 0 and 0 failures, but 3 `#[ignore]`d integration tests make `dne != 0`, so no
`open → covered` transition was licensed for any of its 46 entries. **`pytest` could not run at all**
(broken `.venv` shims, R8) and **`node-embargo`'s runner no longer exists** (R7).

**Churn re-measured, and it moved.** The bootstrap run recorded churn as effectively lifetime churn —
the repo was 70 days old, so a 90-day window covered everything. At 266 commits and 99 days,
**143 commits now fall outside the window**. One whole-repo sweep over 88 unique anchor/governs paths
re-scored every entry; no path came back without history (the deleted embargo files still have history,
so their churn is measurable even though the files are gone). `churn_pts` now spans 1–4 with **nothing
at 5**, where bootstrap skewed high, and Likelihood fell across the register as a direct consequence.

**Phase 3 earned its keep: 1 confirmed, 6 refuted.** Seven demotion-shaped proposals were sent to
solo adversarial refuters. Only `GAP-110` survived. The six refusals were substantive:
- `GAP-113` and `GAP-057` — the gate exists but **cannot block**, and each entry's own specified
  guard (`scripts/ci-shape.test.mjs`) was never written. `GAP-113` additionally has a live conjunct:
  eslint and prettier exist nowhere, so the Svelte/TS surface has no lint *or* format gate.
- `GAP-083` — **D-2 is only half fixed.** `f275c44` changed the `PluginBridge` fallback only;
  `PluginSession`'s constructor still defaults to the full host set, so a grant-less handshake now
  ships `init: []` on the wire while the session holds every capability. Nothing enforces a grant at
  all, and deleting `App.svelte:242-243` reinstates the original defect with all 166 tests green.
- `GAP-009` — the proposed covering tests are the half `manager.rs`'s own comments disclaim, and
  `stop_all_owned_clears_the_running_map` asserts a condition satisfied unconditionally by a
  `std::mem::take` **before any thread is spawned**; it would pass if every `docker compose down` failed.
- `GAP-010` — the guard test pins `AtomicBool::swap` and nothing else: delete the call site that
  fixed D-4 and the handler reverts to the infinite exit loop while the test stays green.
- `GAP-005` — the responsiveness **fact** stands (1,127 + 632 samples, 0 unresponsive); what fails is
  the claim that two existing tests cover it. `last_manual_pass` updated to the real evidence instead.

**A pattern worth naming.** Three of those six refusals turn on the same shape as `GAP-132`: a test
that passes without observing the thing it is credited with covering. Two are outright tautological.
And #70 added a *new* instance — `parse_blockers_treats_an_absent_marker_as_clean` asserts the
defective absent-marker behaviour as a passing test, pinning the review-gate hole rather than fixing
it (tracked as issue #73). That makes three historical instances of a test defending a defect
(`loader.test.ts:52`, `bridge.test.ts:360`, both since corrected) plus one live.

**Corrections applied to the register's own metadata.** `GAP-132` carried three format defects — an
out-of-taxonomy `claim_type` (`absent-coverage`), an inconsistent `layer`, and a `file:line` anchor
that **had already drifted** (`ci.yml:311` is now a blank line), which is precisely the failure the
anchor rule exists to prevent. Also corrected: `GAP-089`'s `claim_type` (the `untested-symbol`
procedure literally falsifies its anchors, since `attach`/`connect` are directly called),
`GAP-130`'s third anchor (dropped — `count_turns` has a direct call), and `GAP-128`'s
`#unsanitized-slug` discriminator (re-anchored from `resolve_memory_dir`, which never sees the flag,
to `main`). `GAP-097` is half-closed by #69, `GAP-102` strengthened by a fourth clone, and
`GAP-030` is the run's only Lane-B refutation (#70 gave `steps::build`/`review`/`parse_blockers`
direct callers).

**New entry.** `GAP-133` — only `cargo test (workspace)` can block a merge; `next_id` 133 → 134.

### 2026-08-13 @ `a3edc78` — first run (bootstrap)

**Freshness.** Scanned at `a3edc78` on `feat/plugin-runtime`. Per-tier: `vitest` GREEN
(19 files / 135 tests / 0 skipped), `node-embargo` GREEN (13/13), `node-session-state` GREEN (52/52),
`pytest` GREEN (24 + 29). `rust-workspace` and `tauri-host` **not run** — the cargo build was held by
a concurrent agent, so every Rust claim is stamped `(static-only)` and no `open → covered` transition
would have been licensed for those tiers. `manual`: `manual-baseline: partial` (1 of 12 rows has a
recorded pass).

**Bootstrap seeding (Phase 0b).** Twelve entries (`GAP-001`…`GAP-012`) seeded from
`spikes/SPIKE-RESULTS.md` — the "REMAINING HUMAN GATE" procedure and the "Smoke run 1 — 2026-08-10"
results table — one per checklist row, each marked `&lt;!-- human --&gt;` (escaped here on purpose: the
parser treats a bare marker outside a table row as a fatal error) and carrying its recorded result
(`1.9a` PASS, `1.5` FAIL-then-fixed, `1.9b` ANOMALY, the rest never run). Two superseded human-gate
docs (`docs/handoff/2026-06-24-human-gated-spikes-runbook.md`,
`docs/handoff/2026-06-25-spikes-handoff.md`) were **not** seeded from; see R4.

**Scan (Phase 2).** Twelve read-only Lane-A scanners over a `check-globs`-validated disjoint partition
of all 274 tracked files (14 modules + an anchorless bucket; 0 overlaps, 0 unmapped). No Lane B — there
were no existing entries to re-verify. Scanners returned **≈215 candidates**.

**Dedup (Phase 2b).** `churn_90d` swept once, whole-repo, over every flagged anchor. Consolidation by
any-anchor overlap reduced ≈215 candidates to **131 entries** (`GAP-001`…`GAP-131`, `next_id` now 132).
The material merges, recorded so the next run does not re-mint them:
- The five separate "tier X is not in CI" candidates plus their per-module restatements collapsed to
  `GAP-057`, `GAP-110`, `GAP-111`, `GAP-112`, `GAP-113`, `GAP-115`.
- `Runner::health` was raised independently by `fleetd_driver` and `fleetd_forge` → `GAP-018`.
- The `poll_mergeable` no-delay loop was raised by both → `GAP-022`.
- `FakeForge`'s three missing failure knobs (three candidates) → `GAP-023`; `FakeRunner`'s two →
  `GAP-116`.
- The blocking synchronous dashboard commands were raised by both `tauri_host` and `ui_dashboard` →
  `GAP-070` and `GAP-071`.
- The Phase-vocabulary duplication was raised by `fleet_core`, `fleetd_server` and `ui_shell` →
  `GAP-036` (Rust/SQL side) and `GAP-081`/`GAP-082` (UI side).
- `local_docker`'s pure-validator and exit-code-mapping candidates (four) → `GAP-118`;
  `gh_forge`'s three → `GAP-117`.
- Roughly thirty low-severity single-symbol candidates in `ui_dashboard`, `session_state` and
  `py_tools` were folded into thematically-anchored entries (`GAP-095`, `GAP-099`, `GAP-102`,
  `GAP-109`, `GAP-126`…`GAP-131`) rather than minted separately.

**Adversarial verification (Phase 3).** Four refuters over **26 targeted claims** — every claim
asserting a *live defect* or a *dead contract* rather than merely absent coverage. Verdicts:
**21 confirmed, 4 refuted, 1 uncertain.** False-positive rate **4/26 ≈ 15 %**, which is the number to
watch on the next run.

*Refuted and dropped (recorded so they are never re-flagged):*
- "The `app-plugins` capability over-grants webview-mutating permissions to third-party app content."
  The capability omits `remote`; the child webview loads an external URL, so Tauri classifies it
  `Origin::Remote` and the Local-only grants never resolve. **Inert, not dangerous.** Noted in `GAP-065`.
- "`WebviewPool::touch_and_evict` holds the LRU mutex across a blocking main-thread `close()`."
  `close()` compiles to a non-blocking `send_event`; the critical section is two channel sends. Also
  `plugin_set_rect` never touches `lru`, so the named contention pair is wrong. Noted in `GAP-064`.
- "`ticker.state_dir` and the PowerShell hooks resolve `~/.claude` to different directories under
  `CLAUDE_CONFIG_DIR`." On Windows `Path.home()` resolves via `USERPROFILE` — the same directory the
  hooks write to — and `recall.py` shares no file with the ticker. A latent inconsistency, not a live
  defect. Noted in `GAP-129`.
- "`resolve.mjs` and `SKILL.md` implement different plugin-resolution algorithms." SKILL.md step 3 does
  contain the existence check plus the same cache-scan fallback. The dead-code half (zero production
  importers) is real and is retained inside `GAP-109`'s neighbourhood, but the claimed failure mode is
  wrong.

*Uncertain, written `(unverified)`:*
- "`discard`'s `replacen("cc_", "ccvol_", 1)` mis-targets the volume." Every reachable `Handle.id`
  today starts with `cc_`, so the rewrite is currently correct. The unenforced prefix coupling and the
  swallowed `let _ =` result remain real; both are covered by `GAP-118`.

*Not refuted this run.* The remaining ≈105 entries assert absent coverage rather than a live defect and
were **not** put through a refuter — risk-tiered solo dispatch over 215 candidates was not affordable
on a bootstrap run. They are honest static findings, not adversarially verified ones. See **R3**.

**Transitions.** None — every entry is new. No `covered`, `accepted`, or `intentionally-red` entries
exist yet, so no promotion or demotion was possible.

**Needs ratification.** Six items open (R1–R6), the load-bearing ones being the whole `spine_weight`
table (R1) and the Phase-3 dispatch policy (R3).

**Concurrent work observed.** The working tree carried `M cockpit/ui/src-tauri/src/plugins/manager.rs`
and an untracked `cockpit/ui/src-tauri/tests/tauri_command_threading.rs` throughout the run — another
agent writing targeted tests for the `plugin_launch` main-thread defect and the `stop_all_owned`
teardown lifecycle. `cockpit/ui/src-tauri/src/plugins/**` was deliberately not scanned; `GAP-005`,
`GAP-009` and `GAP-010` are parked accordingly. Note the new guard test is a **signature-level**
ratchet, which is why `GAP-064` and `GAP-070` — blocking work one call below a correctly-`async`
command — are still open findings.
