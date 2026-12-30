# Vantage — isolation and dispatch audit

**Verdict: Partial isolation. Air-gap assurance remains unproven.**

Vantage has meaningful local-first controls. The strongest improvement is to make isolation a property of the execution environment and make cloud dispatch consume an explicitly approved subset of repository data.

**Scope:** Read-only inspection of all six requested files and their supporting launch, environment, and dispatch implementations. This report covers documented control behavior and defensive requirements, excluding permission-bypass discovery. No files changed, workers launched, or cloud requests made.

## 1. Isolation assessment

Severity represents the priority of the required assurance, not evidence of an observed disclosure.

| Priority | Boundary | Observed behavior and required assurance |
|---|---|---|
| **P0** | Cloud dispatch | The graph constructs prompts from node metadata. Require independent backend approval of everything crossing the cloud boundary. `workerDispatch.ts:37–55,58–72`, `workers/mod.rs:475–521` |
| **P0** | Local networking | Local classification includes custom and network endpoints. Require an independently enforced loopback-only execution policy for the daily driver. `model-catalog.ts:91–114`, `providers.rs:482–514` |
| **P0** | Deny-rule integrity | Lean mode imports omitted settings' deny rules. The documented error behavior reports unreadable settings and retains available rules. Require complete, validated policy before startup. `lean.ts:18–48`, `channel.ts:56–66`, `channel.test.ts:432–440` |
| **P1** | Personal prose | Lean mode requests project-only settings, strict MCP configuration and a reduced system prompt. Require filesystem-level separation of operator configuration and prose. `lean.ts:11–16`, `channel.ts:58–63` |
| **P1** | Environment and telemetry | Explicit traffic suppression and model pins exist. Require a closed, independently constructed environment at the final process boundary. `providers.rs:69–85,549–561`, `adapter.ts:25–51` |
| **P1** | Account activity | Plan usage is opt-in and suppressed for a local default. Require suppression throughout a strict-local execution session, independently of saved defaults. `usage.rs:163–170,201–238`, `App.svelte:133–154` |
| **P2** | Probe evidence | P15 establishes streaming, tool execution and interruption behavior. Require separate privacy evidence and explicit handling of skipped tests. `p15-local-lmstudio.ts:99–116,174–195,207–221` |

Paths above are relative to `cockpit/ui/`, using unique filenames for brevity.

### Existing controls worth preserving

- **Local model configuration.** The LM Studio template supplies a localhost endpoint, local authentication placeholder and traffic-suppression defaults. `src/lib/model-catalog.ts:187–205`, `src/lib/providers.ts:41–48`.
- **Cloud classifier suppression.** Local chat creation converts Auto permissions to Default, and subsequent Auto requests are rejected. `src-tauri/src/agent_host/commands.rs:126–149`, `src-tauri/src/agent_host/channels.rs:1239–1243`.
- **Direct model discovery.** The backend discovery client disables proxies and redirects. `src-tauri/src/agents.rs:487–506`.
- **Hosted usage suppression.** A local default prevents fallback to another saved hosted profile. Regression coverage exists. `src-tauri/src/agent_host/usage.rs:201–216,673–719`.

## 2. Strict-local execution specification

Establish one backend-owned `LOCAL_STRICT` policy shared by chat, terminal, resume, model discovery and P15.

| Control | Mandatory invariant |
|---|---|
| Network | Permit only the configured LM Studio loopback listener. Enforce this outside the SDK for the entire process tree. Deny other egress, proxies and redirects. |
| Endpoint | Canonical `http://127.0.0.1:1234` by default. Reject unspecified or unapproved destinations. Classify LAN and custom endpoints separately. |
| Identity | Dedicated, empty agent home and configuration root. No access to the operator’s home, credentials, memory, transcripts or personal instructions. |
| Permissions | A trusted local component reads and validates applicable deny rules before opening the session. Merge mandatory, user, project and local denies. Abort on incomplete or malformed policy. |
| SDK | Preserve lean tools and strict MCP configuration. Disable remote control, hosted classification and unapproved extensions. |
| Lifecycle | Apply the same policy on initial launch, resume, reconnect and model changes. No hosted fallback. |
| Diagnostics | Keep redacted diagnostics local. Exclude raw prompts, tool inputs, transcripts and stderr from exportable artifacts. |

The existing P15 environment and SDK options provide a useful starting point. See `agent-host/src/probe/cases/p15-local-lmstudio.ts:9–65`.

### Environment contract

Construct the child environment from an empty map. Permit only trusted runtime necessities, isolated directories and explicitly generated policy values.

```text
ANTHROPIC_BASE_URL=http://127.0.0.1:1234
ANTHROPIC_API_KEY=
ANTHROPIC_AUTH_TOKEN=<local-only credential>
ANTHROPIC_MODEL=<approved local model>
ANTHROPIC_DEFAULT_FABLE_MODEL=<same model>
ANTHROPIC_DEFAULT_OPUS_MODEL=<same model>
ANTHROPIC_DEFAULT_SONNET_MODEL=<same model>
ANTHROPIC_DEFAULT_HAIKU_MODEL=<same model>
CLAUDE_CODE_SUBAGENT_MODEL=<same model>
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
DISABLE_TELEMETRY=1
DISABLE_ERROR_REPORTING=1
CLAUDE_CODE_ATTRIBUTION_HEADER=0
NoDefaultCurrentDirectoryInExePath=1
```

- Never inherit provider credentials, cloud selectors, proxy configuration, telemetry exporters or operator configuration directories.
- Treat Windows environment names case-insensitively. Reject conflicting definitions.
- Validate the effective environment immediately before process creation.
- Treat traffic-suppression flags as configuration. Require independent network enforcement.

## 3. Blind-brief dispatch firewall

### Rejected 1× floor

Add a regex to `buildNodeDispatch()` and rely on prompt instructions, `--allow` and `--freeze`.

### 100× option — eliminate access to private context

**Break the assumption that a cloud worker needs the operator’s worktree.**

Give both `claude` and `codex` an isolated, disposable workspace containing only approved code, a minimal implementation brief and approved verification definitions. Keep graph metadata, private context and the original filesystem outside that environment.

```text
Private graph + local context
            │
      Local brief compiler
            │
     Rust dispatch firewall
            │
     Approved code snapshot
            │
       Claude / Codex
            │
       Returned patch
            │
   Independent local grading
```

### A. Exact deny policy

Apply Unicode NFKC normalization, lowercase conversion and backslash-to-slash conversion before matching. Reject ambiguous encodings and control characters.

Proposed conservative JavaScript-compatible expressions for brief fields and exported path names:

```ts
const PRIVATE =
  /yourcontext|docs-hub|career|nexus|k3|qid|(?:^|[^a-z0-9])q[._:# -]*[0-9]/u;

const LOCAL_PATH =
  /(?:^|[^a-z0-9_])[a-z]:|file:|\/\/|(?:^|[^a-z0-9_.-])(?:\/|~\/|\.\.\/)|%(?:[0-9a-f]{2}|[a-z_][a-z0-9_]*%)|\$(?:[a-z_]|\{)/u;

const PRIVATE_CONFIG =
  /\.(?:claude|codex|git|env)(?:[^a-z0-9]|$)/u;

const RELATIVE_CODE_PATH =
  /^[a-z0-9_-][a-z0-9_.-]*(?:\/[a-z0-9_-][a-z0-9_.-]*)*$/u;
```

**Deliberately conservative decisions:**

- Deny all `docs-hub`, including `docs-hub/desk`.
- Deny `NEXUS`, `yourcontext`, `CAREER` and K3 references anywhere in exported metadata.
- Reject numeric QID-like identifiers conservatively. The canonical K3/QID grammar was unavailable in the inspected repository, so this expression requires confirmation against its authoritative definition.
- Maintain a separate local-only registry of canonical private roots and identifiers. Never export that registry.

Regex matching is supplementary. The authoritative boundary is positive selection of approved content and filesystem isolation.

### B. Export manifest

| Input | Cloud eligibility |
|---|---|
| Original graph node ID | Replace with random dispatch ID |
| Title and done-when | Locally compiled, approved implementation brief |
| `node.source` | Omit |
| Raw `verify` prose | Omit |
| Verification commands | Approved command IDs resolved locally |
| `writes` | Validated snapshot-relative paths |
| Original `cwd` | Omit |
| Repository history | Omit |
| Personal configuration and memory | Omit |
| Code files | Explicitly approved export manifest only |

Current graph construction is documented at `src/lib/graph/workerDispatch.ts:23–55`. The backend request schema is at `src-tauri/src/workers/mod.rs:156–186`.

### C. Pre-dispatch contract

Enforce centrally in Rust, before worker resolution, temporary prompt creation or process execution at `src-tauri/src/workers/mod.rs:475–521`.

```text
authorize_dispatch(final_request, policy, snapshot)
    → ApprovedDispatch | Denied(reason_code)
```

Approval requires every condition:

1. Provider is explicitly `claude` or `codex`.
2. Repository belongs to the approved code-repository registry.
3. Every exported file belongs to the approved snapshot.
4. Every exported field passes the privacy policy.
5. Paths are canonical, relative and confined to the snapshot.
6. Verification resolves to approved local definitions.
7. Worker identity, environment and filesystem isolation are available.
8. The final serialized request and snapshot match the approved manifest.

Any failure produces `Denied`. No automatic fallback, partial dispatch or override-based exemption.

The approval result must bind the immutable final request, snapshot digest, provider and policy version. Both providers use the same gate.

Cloud workers receive fresh runtime identities, dedicated provider authentication and isolated temporary directories. They receive no inherited operator environment, personal home, local transcripts or private filesystem mounts.

## 4. Acceptance gates

| Gate | Required observable |
|---|---|
| **P0 — local egress** | Zero external connections from the strict-local process tree throughout a complete session. |
| **P0 — policy integrity** | Invalid mandatory policy prevents session creation. |
| **P0 — cloud privacy** | A denied export creates zero worker processes, prompt files or provider requests. |
| **P1 — personal context** | Synthetic private-prose markers remain absent from model input and exported artifacts. |
| **P1 — provider parity** | Claude and Codex produce identical authorization decisions. |
| **P1 — environment** | Effective child environment exactly matches the approved manifest. |
| **P2 — probe integrity** | `SKIP` is recorded as unverified and cannot satisfy the air-gap gate. |

## 5. Evidence and recommendation

**Current evidence: static inspection only.** I also exercised the proposed expressions in memory against 23 synthetic deny examples and four ordinary repository paths. All produced the expected classification. This establishes limited matcher behavior.

No live network isolation, SDK behavior, filesystem confinement or end-to-end dispatch guarantee was verified. P15’s existing functional success criteria cannot establish those guarantees.

**Recommendation:** Prioritize the Rust blind-brief boundary and isolated export workspace, followed by strict-local process isolation. Centralizing both policies removes the need to trust every individual UI entry point, prompt author and worker wrapper with personal data.