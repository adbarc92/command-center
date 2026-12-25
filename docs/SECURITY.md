# Security & Threat Model — Vantage (`command-center`)

Owner: the owner · Updated: 2026-12-24

## Trust boundaries
- **Desktop Tauri IPC (`src-tauri` ↔ Webview):** Rust owns filesystem reachability (`reach.rs`), OS credential storage (`providers::KeyStore`), process job trees, and approval sealing (`approvals.rs`). The webview never reads secret keys or constructs raw SDK `PermissionResult` payloads.
- **External feeds (`external_sources.rs`):** Untrusted local JSON files read without symlink traversal (`open_no_follow` + `opened_here`), bounded to 1 MiB / 500 items; malformed `promptInjectionFlags` fail closed.
- **Approval write-back & local seal bridge (`approvals.rs`, provisional ADR 0017):** Decisions are hash-chained and HMAC-SHA256 sealed with an OS-keystore 256-bit key (`vantage.approval-seal.v1`) into owner-only files (`remote::perms`); Vantage performs zero outbound sends/deploys.
- **Constellation sidecar (`constellation_sidecar.rs`):** Loopback `127.0.0.1` only, per-session 32-byte bearer token, no proxy/redirects, Windows Job Object kill-on-close, L0 secret stripping before UI projection.
- **Remote Control PWA (`remote/`):** Off by default; TLS 1.3 on private RFC1918/Tailscale/ULA interface only; WebAuthn passkeys + memory-only sign-in token; `/api/ws` frames ≤ 64 KiB; action-bound single-use WebAuthn re-check on every permission allow, plan approval, remote text in elevated modes, device revoke, gated Task Brain approval, and external approval triage (`A3`).

## Assets
- OS credential store secrets (provider API keys, VAPID key, `vantage.approval-seal.v1` HMAC key).
- Signed approval ledger (`<data>/approvals/receipts.jsonl`) and per-source sealed bridge files (`<data>/approvals/sealed/<sourceId>.json`).
- Remote Control TLS private key, paired WebAuthn device credentials, intake bearer hash.
- Local agent session transcripts and L0 private Task Brain items.

## In-scope threats
- Forged, replayed, tampered, or unsealed approval receipts → HMAC-SHA256 hash chain + nonce dedup + pre-append chain verification → `approvals::tests` & Atlas `approvals.G1`.
- Prompt-injection-flagged or kill-switched card approval → fail-closed server-side validation across card + child cards → `approvals::tests` & `approval-queue-oracle.test.ts`.
- Remote PWA privilege escalation / replay / XSS → WebAuthn action-bound digest re-check + `PlainText.svelte` + strict CSP + inline-data-URI-only screenshots → `remote::server::tests` & Atlas `remote.G1`.
- Constellation sidecar SSRF / token leakage → loopback-only URL construction + `no_proxy` + `Policy::none` + privacy filter → `constellation_sidecar_oracle.rs` & Atlas `constellation.G1`.
- Symlink/UNC feed exfiltration or arbitrary local file reads → `reach::walk` + `open_no_follow` + `opened_here` → `external_sources::tests`.

## Non-goals
- Protecting against a compromised local OS user account with direct access to the owner's credential manager and Tauri process memory.
- Public internet exposure of Remote Control (private LAN/Tailscale/ULA only).

## Accepted risks
- Provisional local HMAC seal bridge (`ADR 0017`) uses symmetric OS-keystore HMAC rather than hardware-backed asymmetric signatures until owner ratification (Owner: the owner, auditable overnight provisional ruling).
- `external_sources.rs` trusts local feed writers on the same host within the 1 MiB / plain-text schema boundary (Owner: the owner, Decision `external-source-design.md`).

## Security seams & Atlas Forms
- `docs/atlas/forms/approvals.md` (`approvals.G1`, shadow)
- `docs/atlas/forms/remote.md` (`remote.G1`, shadow)
- `docs/atlas/forms/constellation-sidecar.md` (`constellation.G1`, shadow)
