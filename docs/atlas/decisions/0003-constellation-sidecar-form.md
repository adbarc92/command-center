# 0003 Constellation Sidecar Form

## Status
Accepted (shadow mode, 2026-12-24)

## Context
`cockpit/ui/src-tauri/src/constellation_sidecar.rs` and `external_sources.rs` ingest local feeds and sidecar views across trust boundaries.

## Decision
Adopt a shadow Atlas Form guarded by `constellation.G1` (`constellation_sidecar_oracle`).

## Alternatives considered
- Relying only on manual code review of HTTP client options. Rejected because proxy/redirect regressions are subtle.

## Consequences
- Sabotage verification: following redirects or leaking an `L0Secret` effort fails `constellation.G1`.
- Gate remains in shadow mode until the owner promotes it.
