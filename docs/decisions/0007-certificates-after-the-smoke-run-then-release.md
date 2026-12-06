# Buy signing certificates after the watched smoke run passes, then release; the plugin goes out as 0.2.0

## Current state

Status: decided 2026-12-05; not carried out. Every step is ready for the owner's go.

**Decision:**

- **Certificates:** buy the Apple Developer ID ($99/yr) and a Windows signing certificate only after the
  watched smoke run (roadmap O2) passes, not now.
- **First public signed release:** tag it after that, at a version the owner names.
- **Session-state plugin:** release it with the H1-H4 fixes (PRs #31 and #34) as **0.2.0**. This replaces
  the roadmap's earlier "0.10.x"; both manifests on `main` read 0.1.0.

Nothing has been bought, tagged or published.

**Open questions:**

- The version of the first public signed release: the chosen option says the owner names it in the note,
  and no version was named (raised 2026-12-05).
- Whether the Windows certificate is exportable as `.pfx`; a hardware-token or cloud certificate needs
  different wiring (raised before 2026-12-05 in the work graph's Certs node; still open).
- The owner's go for each action: the purchases, the release tag, and the plugin release (raised
  2026-12-05).

## History

### 2026-12-05 — options: when to buy certificates, when and how to release

- Who: an agent session proposed, on the owner's rulings sheet (outside this repository); the owner
  decided by a blanket instruction (below).
- What: the question put: "Vantage releases: buy the Apple Developer ID ($99/yr) and a Windows signing
  certificate after the watched smoke run passes, then tag the first public signed release at a version
  you name; release the session-state plugin with H1-H4 as 0.2.0?" Options offered: **Certs after smoke,
  release** (name the version in the note), recommended; **Buy certs now** (rest as listed); **Hold
  releases** (no public release yet). Surfaced to the owner because it is a public release and a spend.
  Evidence offered: issue #58 (certificates and the release gate); PRs #31 and #34 (H1-H4); the roadmap
  says 0.10.x while the manifests read 0.1.0.
- Evidence: see the next entry.

### 2026-12-05 — decided: Certs after smoke, release (by blanket instruction)

- Who: the owner decided; the orchestrating agent session read the instruction as covering this question.
- What: after a summary that listed the remaining questions, each with a recommended option, the owner
  wrote the words quoted below. The orchestrating session read them as taking the recommended option on
  every remaining question, which gives **Certs after smoke, release** here. That this instruction covers
  this question is the session's reading of a blanket instruction: the owner did not see this question on
  its own in that session (it was on the rulings sheet). No version for the first release was named. The
  decision approves the purchases and releases in that order; it does not carry them out. Spending and
  public releases wait for the owner's go.
- Evidence: the owner's words, 2026-12-05: "Go with your recommendations. I'm stepping away for the
  evening. Work to completion". Recorded by an agent on 2026-12-05; nothing was bought, tagged or
  published.
