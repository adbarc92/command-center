# 0002 Remote Form

## Status
Accepted (shadow mode, 2026-12-24)

## Context
`cockpit/ui/src-tauri/src/remote/` and `cockpit/ui/src/remote/` expose authenticated session and external approval controls over private-network TLS 1.3 (A3, provisional ADR 0017).

## Decision
Adopt a shadow Atlas Form guarded by `remote.G1` (`remote::actions::tests`).

## Alternatives considered
- Documenting WebAuthn re-check rules only in specs. Rejected because digest mismatches can silently weaken action binding.

## Consequences
- Sabotage verification: dropping action-bound re-check digests or allowing unsafe card actions fails `remote.G1`.
- Gate remains in shadow mode until the owner promotes it.
