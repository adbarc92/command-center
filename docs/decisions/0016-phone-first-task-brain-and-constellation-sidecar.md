---
type: adr
status: decided
updated: 2026-12-23
---

# Phone-First Task Brain Decisions & Constellation Sidecar Architecture

## Current state
Status: decided 2026-12-23; implementation in progress on `feat/constellation-v1-v3-a1`.

**Decision:**
1. **Phone-First Task Brain Open Questions (Resolved from `2026-12-19-phone-first-task-brain-design.md`):**
   - **Intake Token Provisioning:** Expose a one-tap **"Create iOS Shortcut Token"** button inside desktop Settings -> Remote Control (copy-once modal, instant revoke, copyable iOS Shortcut URL/header snippet).
   - **`L0` Privacy Split (`L0Secret` vs. `L0Personal`):** Split `L0` so `L0Secret` (API keys, passwords, PEMs, SSN/EIN) is hard-blocked from phone, disk, and AI (raw text dropped unless an explicit local non-synced `l0_inbox` path is configured), while `L0Personal` (ordinary life tasks) stays visible in Alex's local desktop and authenticated Tailscale phone checklist while remaining strictly blocked from AI queues and launchers.
   - **Stripe / Revenue Telemetry Producer:** Keep an external local script writing `<data>/task_brain/revenue.json` (Vantage holds zero Stripe API keys).
2. **Constellation Sidecar & Unified Phone Endpoint:**
   - Keep `adbarc92/constellation` private and run `constellation-server` as a Vantage-managed local loopback sidecar (`127.0.0.1`, per-session loopback secret, Windows kill-on-close Job Object, sole SQLite WAL writer). Vantage keeps zero cross-repo Cargo dependency so CI stays green without Tier-2 secrets.
   - Alex's phone talks exclusively to Vantage's existing TLS 1.3 + WebAuthn Passkey Remote Control endpoint (`remote/server.rs`), which serves the unified Constellation + Checklist + Swipe + Mirror experience.
   - Allow **`IndexedDB`** in Vantage's mobile PWA strictly inside `cockpit/ui/src/remote/captureOutbox.ts` for unsubmitted non-secret capture drafts (client-side `L0Secret` refusal, cleared immediately on flush; auth tokens stay strictly in JS memory; `localStorage`/`sessionStorage`/`document.cookie` remain forbidden).
3. **Visual Craft & Approval Queue Scope:** Ship `V1`–`V3` and `A1` up to owner gates `V4` and `G-A2`.

**Open questions:** None (runtime gates `V4` and `G-A2` remain owner sign-off milestones in `docs/work-graph.json`).

## History

### 2026-12-23 — decided: Owner settled all 3 Task Brain questions, V1–V3/A1 scope, private Constellation sidecar, and scoped IndexedDB capture outbox
- Who: agent proposed options (incorporating builder-check findings); Alex decided.
- What: Settled the 3 open design questions from `2026-12-19-phone-first-task-brain-design.md`, approved `V1`–`V3` & `A1` up to `V4`/`G-A2`, chose private `constellation` running as a local loopback sidecar under Vantage, split `L0` into `L0Secret`/`L0Personal`, and approved scoped `IndexedDB` draft outbox in `src/remote/`.
- Evidence: Alex's selections verbatim:
  - `"(Recommended) Accept all 3 Task Brain defaults (Settings token button, drop L0 unless l0_inbox set, external revenue.json) + ship V1-V3 & A1 up to V4/G-A2 gates"`
  - `"(Recommended) Keep constellation private + run constellation-server as a local loopback sidecar under Vantage (single SQLite writer, zero CI PAT needed, phone uses Vantage's TLS/Passkey URL, constellation also runs standalone)"`
  - `"(Recommended) Allow IndexedDB in Vantage's mobile PWA strictly for unsubmitted non-secret capture drafts (cleared on flush; auth tokens stay memory-only; L0Secret hard-blocked)"`
