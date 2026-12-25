# 0001 Approvals Form

## Status
Accepted (shadow mode, 2026-12-24)

## Context
`cockpit/ui/src-tauri/src/approvals.rs` writes authenticated, HMAC-sealed local receipts for external approval queues (A2, provisional ADR 0017).

## Decision
Adopt a shadow Atlas Form guarded by `approvals.G1` (`approvals::tests` covering RFC 4231 HMAC, hash-chain verification, tamper/key-swap/replay rejection, and prompt-injection/kill-switch refusals).

## Alternatives considered
- Relying on frontend staging checks alone. Rejected because webview checks cannot establish OS-keyed integrity on disk.

## Consequences
- Sabotage verification: skipping chain verification or accepting a flagged card fails `approvals.G1`.
- Gate remains in shadow mode until the owner promotes it.
