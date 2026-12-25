---
form: approvals
owner: alex
status: active
globs: ["cockpit/ui/src-tauri/src/approvals.rs", "cockpit/ui/src/lib/approvals/**"]
level: E1
last-drill: never
---

## Purpose
Persists owner-authenticated external approval decisions as hash-chained, OS-keyed HMAC-SHA256 receipts and per-source local seal bridges (A2, provisional ADR 0017).

## Interface
See map module `approvals` (`cockpit/ui/src-tauri/src/approvals.rs`).

## Invariants
I1: Every persisted approval receipt is hash-chained (`prevHash` + `payloadHash`), MAC-sealed with the OS-keystore key `vantage.approval-seal.v1`, and carries `externalSendPerformed: false`.
I2: Approving any card with non-empty `promptInjectionFlags` (on the card or its children), non-zero `killSwitchLevel`, duplicate replay nonce, or a tampered ledger fails closed.

## Hidden decisions
- Rewrites `<data>/approvals/receipts.jsonl` and `<data>/approvals/sealed/<sourceId>.json` atomically under `remote::perms` owner-only ACLs after verifying the existing chain (`<!-- UNVERIFIED -->`).

## Hazards
- Appending before verifying the existing chain or accepting client-supplied `promptInjectionFlags` lets tampered feeds bypass safety blocks (`<!-- UNVERIFIED -->`).

## Gates
| ID | Guards | Mode |
|----|--------|------|
| approvals.G1 | I1, I2 | shadow |

## Unenforced
None.

## Decisions
- [0001-approvals-form.md](../decisions/0001-approvals-form.md)
