---
form: constellation-sidecar
owner: alex
status: active
globs: ["cockpit/ui/src-tauri/src/constellation_sidecar.rs", "cockpit/ui/src-tauri/src/external_sources.rs"]
level: E1
last-drill: never
---

## Purpose
Manages the private loopback Constellation sidecar and untrusted local external source feeds without secret leakage, symlink traversal, or per-poll thread/runtime churn.

## Interface
See map module `constellation-sidecar` (`cockpit/ui/src-tauri/src/constellation_sidecar.rs`).

## Invariants
I1: `LoopbackConstellationClient` targets `http://127.0.0.1:<port>` only with `no_proxy()`, `redirect::Policy::none()`, bearer auth, and strips any effort matching the session token or `L0Secret` classification.
I2: `external_sources::read_feed_bytes` refuses symlinks, network/UNC shares, and files over 1 MiB.

## Hidden decisions
- Sidecar requests share a persistent pooled HTTP client instead of spawning an OS thread and Tokio runtime per poll (`<!-- UNVERIFIED -->`).

## Hazards
- Enabling HTTP redirects or falling back to system proxies allows sidecar bearer token exfiltration (`<!-- UNVERIFIED -->`).

## Gates
| ID | Guards | Mode |
|----|--------|------|
| constellation.G1 | I1 | shadow |
| constellation.G2 | I2 | shadow |

## Unenforced
None.

## Decisions
- [0003-constellation-sidecar-form.md](../decisions/0003-constellation-sidecar-form.md)
