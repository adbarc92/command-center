---
type: adr
status: provisional
updated: 2026-12-24
---

# Provisional approval write-back, local seal bridge, Remote PWA approval triage, and app icon selection (`G-A2`, `G-R5`, `O23-q`)

## Current state

Status: provisional (owner-authorized 2026-12-24 overnight surge — auditable); implemented on `feat/wave2-ci-and-approvals`.

**Decision:**
1. **`G-A2` (Authenticated approval write-back & local seal bridge):**
   - Approval decisions (`approve`, `reject`, `defer`) from desktop IPC (`approvals_decide`) or paired Remote Control phones (`externalApprovalDecide`, `externalApprovalBatchDecide`) are written through a single Rust engine (`cockpit/ui/src-tauri/src/approvals.rs`) backed by the operating system's credential store (`providers::KeyStore`: Windows Credential Manager on Windows, system keyring on Unix).
   - A 256-bit signing key (`approval-seal-v1`) is generated on first use via `getrandom`, stored exclusively in `KeyStore`, wrapped in `Zeroizing`, and never exposed to the webview or Remote Control phone.
   - Each decision receipt is hash-chained (`prevHash` + canonical `payloadHash`) and sealed with RFC 2104 HMAC-SHA256 using constant-time verification. Receipts are persisted atomically under owner-only permissions (`remote::perms`: Windows protected DACL / Unix `0700`+`0600`) to `<data>/approvals/receipts.jsonl` plus a per-source sealed bridge file `<data>/approvals/sealed/<sourceId>.json`.
   - **Fail-closed refusals:** The engine refuses empty identifiers, notes over 500 characters or containing control characters, duplicate replay nonces, any `approve` on a card with non-empty `promptInjectionFlags` (on the card or any child card), any `approve` when `killSwitchLevel != 0`, and any append onto a tampered or unsealed receipt chain. Every receipt carries `externalSendPerformed: false`; Vantage never sends email, deploys, or makes outbound network calls from approval write-back.
2. **`G-R5` / `A3` (Remote Control PWA approval triage security boundary):**
   - External approval triage runs exclusively over the authenticated `/api/ws` WebSocket (`MAX_MESSAGE = 64 KiB`, private RFC1918/Tailscale/ULA `SourcePolicy`, TLS 1.3, memory-only sign-in token).
   - Every remote `externalApprovalDecide` and `externalApprovalBatchDecide` requires a fresh, single-use, **action-bound WebAuthn passkey re-check** bound to the signed-in device ID and canonical SHA-256 digest of `(sourceId, cardId(s), decision)` (`actions::digest::approve_external_card` / `approve_external_batch`).
   - Remote cards render all untrusted feed strings through `PlainText.svelte` and only allow inline `data:image/(png|jpeg|webp);base64,` previews in the zoom lightbox (never arbitrary filesystem paths or remote URLs).
3. **`O23-q` (App icon design selection):**
   - Provisionally adopts Option **A (Field of View)** (`docs/design/app-icon/a-field-of-view.svg`), the default listed in `docs/work-graph.json`, preserving Decision 0004 (amber exclusively for waiting/attention) and regenerating `cockpit/ui/src-tauri/icons/` from a 1024×1024 raster render via `tauri icon`. Reversible in one command if the owner prefers Option B, C, or D.

**Open questions:**
- Owner ratification or amendment of these provisional rulings (`G-A2`, `G-R5`, `O23-q`) upon morning review (raised 2026-12-24).
- External consumer verification of `<data>/approvals/sealed/<sourceId>.json` signature format when external tools adopt receipt verification (raised 2026-12-24).

## History

### 2026-12-24 — decided (provisional): authorize overnight provisional rulings for `G-A2`, `G-R5`, and `O23-q`
- Who: owner authorized provisional auditable design rulings in the 2026-12-24 overnight surge baton; orchestrator recorded and implemented them.
- What: Unblocked `A2` (local authenticated approval write-back & HMAC seal bridge), `A3` (Remote Control PWA approval triage behind action-bound WebAuthn re-check), and `O23` (Option A Field of View icon asset regeneration) under `status: provisional (owner-authorized 2026-12-24 overnight surge — auditable)` with fail-closed tests and two-stage cross-family review.
- Evidence: `docs/decisions/0008-owner-approves-each-security-design.md`, `docs/superpowers/specs/2026-12-11-overnight-broadcast-and-workday-summary-design.md`, `docs/design/app-icon/README.md`, `cockpit/ui/src-tauri/src/approvals.rs`.
