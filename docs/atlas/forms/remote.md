---
form: remote
owner: alex
status: active
globs: ["cockpit/ui/src-tauri/src/remote/**", "cockpit/ui/src/remote/**"]
level: E1
last-drill: never
---

## Purpose
Serves the Remote Control phone PWA over private-network TLS 1.3 with WebAuthn passkeys, action-bound re-checks, and external approval triage (A3, provisional ADR 0017).

## Interface
See map module `remote` (`cockpit/ui/src-tauri/src/remote/server.rs`, `cockpit/ui/src/remote/client.ts`).

## Invariants
I1: Every remote mutation (`allowPermission`, `approvePlan`, elevated `sendText`, `revokeDevice`, gated `taskBrainApprove`, `externalApprovalDecide`, `externalApprovalBatchDecide`) requires a single-use action-bound WebAuthn re-check bound to the signed-in device and canonical action digest.
I2: Phone PWA holds sign-in tokens only in JS memory, imports zero `@tauri-apps/*` modules, renders untrusted strings via `PlainText.svelte`, and accepts only inline `data:image/(png|jpeg|webp);base64,` screenshot previews.

## Hidden decisions
- Remote external approval inputs are rebuilt server-side from `load_external_snapshot(..., true)` so a phone cannot strip injection flags or kill-switch levels (`<!-- UNVERIFIED -->`).

## Hazards
- Reusing a WebAuthn challenge across action digests or serving arbitrary screenshot paths enables replay or host path disclosure (`<!-- UNVERIFIED -->`).

## Gates
| ID | Guards | Mode |
|----|--------|------|
| remote.G1 | I1 | shadow |
| remote.G2 | I1, I2 | shadow |
| remote.G3 | I2 | shadow |

## Unenforced
None.

## Decisions
- [0002-remote-form.md](../decisions/0002-remote-form.md)
