---
status: proposed
date: 2026-12-19
topic: phone-first-task-brain
---

# Phone-First Life + AI Task Brain (M2) — Design Spec

**Status:** proposed (spinoff M2 vertical-slice build; security-sensitive remote endpoints gated by Stage 2 review before merge and owner smoke before enabling on Tailscale).

## Intent & Scope

Extend Vantage's existing Tailscale-reachable Remote Control PWA (`cockpit/ui/remote.html`, `cockpit/ui/src/remote/`) and Rust backend (`cockpit/ui/src-tauri/src/remote/`) with a unified Life + AI Task Brain so the owner can capture notes/tasks, triage high-leverage approvals, inspect cash/pipeline readiness, and port work to local AI subscriptions (`ConversationService` and `llm-worker`) directly from a phone.

## Existing Code Seams

- Remote Control router and guard: `cockpit/ui/src-tauri/src/remote/server.rs:396-412` and `cockpit/ui/src-tauri/src/remote/server.rs:438-457` (private-block IP, TLS 1.3, `Host`/`Origin`, 64 KiB max body, WebAuthn passkeys, no cookies, no CORS).
- Testable host trait seam: `cockpit/ui/src-tauri/src/remote/bridge.rs:134-203` (`SessionHost`).
- Remote private storage: `cockpit/ui/src-tauri/src/remote/store.rs:34-46` and user-only ACL helpers in `cockpit/ui/src-tauri/src/remote/perms.rs:14-45`.
- Handoff front-matter parser: `cockpit/ui/src-tauri/src/handoffs.rs:73-89`.
- Tauri module registration: `cockpit/ui/src-tauri/src/lib.rs:182-278`.
- Phone PWA strict isolation test: `cockpit/ui/src/remote/remote.test.ts:29-65` (forbids `@tauri-apps/`, `answers.ts`, `markdown`, `marked`, `{@html`, `.innerHTML`, `localStorage`, `sessionStorage`, `document.cookie`).

## Architecture

1. **Unified Task Brain Engine (`cockpit/ui/src-tauri/src/task_brain/`):**
   - Aggregates `docs-hub/{overnight,remote,desk}/*.json`, `spinoff-*.md` front matter, `paper-intake` staging/checkoff queues (`staging/*.json`, `checkoffs/*.json`), and local mobile intake (`<data>/task_brain/intake/*.json`) with per-file `(mtime_ms, size)` caching, symlink/junction rejection, and `reach::stays_here` checks.
   - Normalizes each item with `domain` (`life|ops|code|outreach`), `executor` (`human|ai-ready|ai-running|blocked-human`), `privacy_tier` (`L0|L1|L2`), curated `context_bundle`, `approval_kind`, and persisted `checkpoint` state (`<data>/task_brain/checkpoints.json`).
   - Deterministic fail-closed `L0` firewall blocks secrets (API tokens, keys, SSN/EIN patterns, credential assignments) and private markers (`#l0`, therapy, medical, tax return, bank account). `L0` items are never persisted in AI queues, never sent to AI launchers, and never serialized into remote phone snapshots.
2. **Human-Approved Swipe Deck (Zero Auto-Send):**
   - Records `approve`, `defer`, `reject`, or `edit` decisions into `<data>/task_brain/checkpoints.json` and append-only `approvals.log` (no message body or secrets logged).
   - Approving an `email_draft`, `social_post`, or `tier2_deploy` on the phone requires an action-bound WebAuthn passkey re-check and ONLY marks the item `approved` for execution — it never sends email, posts to social media, or deploys production.
3. **Universal Capture (`POST /api/intake`):**
   - Scoped revocable Bearer token stored SHA-256 hashed in `<data>/remote/intake_token.json` with constant-time comparison and per-IP sliding-window rate limiting (60 req/min).
   - `POST /api/intake` permits an absent `Origin` header only when `Authorization: Bearer ` is present (a mismatched `Origin` is still rejected with `403`, and `Host`, private-block IP, TLS 1.3, failure limits, and 64 KiB body cap all remain enforced). Intake tokens cannot read tasks, sessions, or approve actions.
4. **One-Tap `Port to AI` / `Split` / `Resume`:**
   - `ConversationServiceClient` calls `POST http://<ANTIGRAVITY_LS_ADDRESS>/product.v1.ConversationService/CreateConversation` with `Connect-Protocol-Version: 1` and `x-antigravity-csrf-token` strictly on loopback addresses (CSRF token never logged; `L0` refused).
   - `LlmWorkerCliLauncher` invokes subscription-first `llm-worker run --role <role> --fallback` via fixed argv with `CREATE_NO_WINDOW` on Windows and never passes `--use-api-key`.
   - `split_task` creates child intake records linked via `parent_id`; `resume_task` continues from checkpoint `conversation_id` / curated `context_bundle`.
5. **Live Cash & Conversion Radar:**
   - Single-pass parser over `docs-hub/pipeline-ledger.md` extracting active sent/reply/bounce/opt-out counts, threads, and kill-gate countdowns, paired with an optional offline `<data>/task_brain/revenue.json` hook for Stripe/app MRR telemetry (zero outbound API calls or stored Stripe secrets).
6. **Mobile-First Tailscale PWA (`cockpit/ui/src/remote/`):**
   - Adds thumb-zone bottom navigation (`Radar`, `Swipe`, `Brain`, `Sessions`, `Devices`) plus `CashRadarCard.svelte`, `ApprovalSwipeDeck.svelte`, `TaskBrainView.svelte`, and `QuickCaptureSheet.svelte`.
   - Strictly preserves all `remote.test.ts` isolation invariants and renders all external text via `<PlainText>`.

## Security & Privacy Invariants

- No remote payload, intake AI queue file, or AI launch prompt may contain `L0`-classified content or matched secrets.
- No auto-send: external sends, social posts, and Tier-2 deploys remain strictly human-approved and never execute from the HTTP/WS handler.
- Existing Remote Control passkey sign-in, action-bound re-checks, and `remote.test.ts` isolation rules remain intact.

## Open Questions for Owner

1. **Intake Token Provisioning:** Should Vantage expose a one-tap "Create iOS Shortcut Token" button inside desktop Settings → Remote Control (displaying the plaintext token once), or keep token creation CLI/config-only? *(Recommended: **One-tap button in Settings → Remote Control** with copy-once modal and instant revoke.)*
2. **External Vault Inbox for `L0` Captures:** When `POST /api/intake` detects `L0` content, should it drop the raw text after returning an `L0` blocked receipt, or append it to an explicitly configured local `l0_inbox` path matching `paper-intake`? *(Recommended: **Drop raw text by default unless `l0_inbox` is explicitly set** in local non-synced settings.)*
3. **Stripe / Revenue Telemetry Producer:** Should revenue metrics remain pushed locally by an external script writing `<data>/task_brain/revenue.json`, or should a separate read-only desktop poller be added later? *(Recommended: **External writer to `revenue.json` for now** so Vantage holds zero Stripe API keys.)*
