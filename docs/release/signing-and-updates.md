# Bundle signing & auto-updates (Tauri)

How the Command Center app is signed and how far its auto-updater is wired, plus
**the exact list of CI secrets** the release workflow consumes. **None of the signing
paths has been run: no certificate exists.** Certificate and
key *procurement* is a human/external task (Apple Developer Program, a Windows
Authenticode cert) — this document only describes the wiring and what to obtain.

> **Contract for Lane C (CI):** the secret names in
> [§4 Secrets reference](#4-secrets-reference) are canonical. Reference them as
> `${{ secrets.<NAME> }}` in the release workflow; do not invent new signing
> config in the workflow that belongs in `tauri.conf.json`. The one value the workflow
> supplies itself is the Windows certificate's thumbprint (§2.2), which is read from the
> secret.

The relevant config lives in
[`cockpit/ui/src-tauri/tauri.conf.json`](../../cockpit/ui/src-tauri/tauri.conf.json):
the `bundle.targets`, `bundle.windows`, `bundle.macOS`, and `plugins.updater`
blocks. All signing identities and the updater public key are **placeholders**
(`null` / `REPLACE_WITH_…`) so that an unsigned local `npm run tauri build`
keeps working with no certs present.

---

## 1. Bundle targets

`bundle.targets` is `["msi", "nsis", "app", "dmg", "appimage", "deb"]`:

| OS      | Targets         | Notes                                              |
| ------- | --------------- | -------------------------------------------------- |
| Windows | `msi`, `nsis`   | MSI (WiX) + NSIS installer. Authenticode-signed when the secrets are set. |
| macOS   | `app`, `dmg`    | `.app` bundle + `.dmg`. Developer ID + notarized when the secrets are set. |
| Linux   | `appimage`, `deb` | AppImage + Debian package. Not code-signed. |

Each target is only producible on its native OS runner, so the release workflow
fans out across `windows-latest`, `macos-latest`, and `ubuntu-latest`.

`bundle.createUpdaterArtifacts` is not set, so no build emits the `.sig` files the
auto-updater would need (§3).

---

## 2. Code signing

Code signing proves the binary came from us and lets the OS run it without
scary warnings (Gatekeeper / SmartScreen). It is **separate** from the updater
signature in §3 — both are required for a production release.

### 2.1 macOS — Developer ID + notarization

Requires an **Apple Developer Program** membership ($99/yr).

What to obtain:

1. A **Developer ID Application** certificate (Apple Developer portal →
   Certificates → "Developer ID Application"). Export it from Keychain as a
   password-protected `.p12`.
2. Your **Team ID** (Apple Developer → Membership).
3. An **app-specific password** for notarization (appleid.apple.com → Sign-In
   and Security → App-Specific Passwords), or an App Store Connect API key.

Wiring:

- `tauri.conf.json` → `bundle.macOS.signingIdentity` is `null` (unsigned dev
  build). In CI, Tauri reads the identity from the imported certificate; the
  certificate itself is provided via env (§4), not hard-coded here.
- Notarization is driven entirely by the `APPLE_*` env vars at build time;
  Tauri staples the ticket automatically.
- `release.yml` checks the five `APPLE_*` secrets before building. All five set: Tauri
  signs and notarizes. None set: the build runs with `--no-sign`. This is needed because
  an unset secret reaches the job as an empty variable, and Tauri tries to import an empty
  `APPLE_CERTIFICATE` and fails. Some set: the job fails and names the missing ones.

### 2.2 Windows — Authenticode

Requires a **code-signing certificate** from a CA (DigiCert, Sectigo, etc.).
An EV certificate gives the best SmartScreen reputation but a standard OV cert
also works.

The workflow handles a certificate that can be exported as a `.pfx` file. Since June 2023
CAs issue publicly trusted code-signing certificates on hardware tokens or cloud key
services, whose key cannot be exported. Such a certificate needs
`bundle.windows.signCommand` (see
[Tauri's Windows signing guide](https://v2.tauri.app/distribute/sign/windows/)) and a
change to `release.yml`; neither is written.

What to obtain:

1. The certificate as a password-protected `.pfx` / `.p12`.

Wiring:

- `tauri.conf.json` → `bundle.windows.certificateThumbprint` is `null`
  (unsigned dev build), with `digestAlgorithm: "sha256"` and a DigiCert
  `timestampUrl` so signatures remain valid after the cert expires.
- Neither Tauri nor tauri-action reads a Windows certificate variable. So `release.yml`
  decodes `WINDOWS_CERTIFICATE`, imports it into the runner's certificate store, and
  passes its thumbprint to the build in a config file given with `--config`. Tauri then
  signs the program and the `msi` and `nsis` installers.
- With neither Windows secret set the build is unsigned and the job prints a warning.
  With only one set, or with a certificate that cannot be read, the job fails.

---

## 3. Auto-updater

**Not in use.** The updater plugin is registered and configured, but nothing in the app
asks it to check for an update, the endpoint is a placeholder, and no updater artifacts
are built. The app does not update itself.

Configured under `plugins.updater` in `tauri.conf.json`:

```jsonc
"plugins": {
  "updater": {
    "pubkey": "",
    "endpoints": [
      "https://releases.command-center.example/cockpit/{{target}}/{{arch}}/{{current_version}}"
    ]
  }
}
```

The updater uses its **own** signing keypair, independent of OS code signing:

- **Public key** (`pubkey`) ships inside the app and verifies update archives.
  It is committed **empty** (`""`) because no keypair exists. Generate the keypair with
  `npm run tauri signer generate -- -w ~/.tauri/cc-updater.key`; the printed
  **public** key is what goes here. (Committing the public key is fine — it is
  public by design.)
- **Private key** signs the updater artifacts at build time and is provided via
  `TAURI_SIGNING_PRIVATE_KEY` (+ password). **Never commit it.**

To turn the updater on, someone must (a) set the real public key in `pubkey`, (b) set
`bundle.createUpdaterArtifacts` to `true` for release builds, so the `.sig` files are
produced and signed with `TAURI_SIGNING_PRIVATE_KEY`, (c) replace the endpoint, and
(d) write the code that checks for an update. `release.yml` does none of these. It passes
the private key through, and Tauri does not read it while `createUpdaterArtifacts` is
unset. Once that is set, a build without the private key fails, so set it through
`--config` in the release workflow and leave local builds as they are.

`endpoints` is a placeholder host — replace `releases.command-center.example`
with the real update server / static bucket that serves the `latest.json`
manifest per `{{target}}`/`{{arch}}`/`{{current_version}}`.

> **Activation note:** the app depends on `tauri-plugin-updater` (Rust crate and
> `@tauri-apps/plugin-updater` for JavaScript) and registers it in `src-tauri/src/lib.rs`,
> with the `updater:default` capability granted. That is all. Nothing in
> `cockpit/ui/src` imports the JavaScript package and no Rust code calls `check()`, so no
> update check ever happens.

---

## 4. Secrets reference

These are the **canonical CI secret names**. Set them in the repo's Actions
secrets; the release workflow (Lane C) references them as
`${{ secrets.<NAME> }}`.

### macOS (Developer ID + notarization)

| Secret                       | What it is                                                    | Where to get it |
| ---------------------------- | ------------------------------------------------------------ | --------------- |
| `APPLE_CERTIFICATE`          | Developer ID Application cert, base64-encoded `.p12`          | Apple Developer → Certificates; `base64 -i cert.p12` |
| `APPLE_CERTIFICATE_PASSWORD` | Password protecting that `.p12`                              | Set when exporting from Keychain |
| `APPLE_ID`                   | Apple ID email used for notarization                        | Your developer account |
| `APPLE_PASSWORD`             | App-specific password for notarization                      | appleid.apple.com → App-Specific Passwords |
| `APPLE_TEAM_ID`              | 10-char Apple Developer Team ID                             | Apple Developer → Membership |

### Windows (Authenticode)

| Secret                          | What it is                                   | Where to get it |
| ------------------------------- | -------------------------------------------- | --------------- |
| `WINDOWS_CERTIFICATE`           | Code-signing cert, base64-encoded `.pfx`     | CA (DigiCert/Sectigo/…), if it issues an exportable one; plain base64 or the output of `certutil -encode` |
| `WINDOWS_CERTIFICATE_PASSWORD`  | Password protecting that `.pfx`              | Set when exporting / issued by CA. Must not be empty. |

### Updater (Tauri signing keypair — all platforms; not used yet, see §3)

| Secret                              | What it is                                              | Where to get it |
| ----------------------------------- | ------------------------------------------------------ | --------------- |
| `TAURI_SIGNING_PRIVATE_KEY`         | Private half of the updater keypair (file contents or base64) | `npm run tauri signer generate` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`| Password protecting that private key                  | Chosen at `signer generate` time |

> The matching **public** key is not a secret — it lives in
> `tauri.conf.json` → `plugins.updater.pubkey`.

---

## 5. Local unsigned builds

No secrets and no certs are needed for local development:

```bash
cd cockpit/ui
npm ci
npm run tauri build    # produces UNSIGNED dev bundles
```

Because every signing identity in `tauri.conf.json` is `null`/placeholder,
the build skips signing and notarization and produces installable (if
OS-untrusted) artifacts. Signing only happens in `release.yml`, when the §4 secrets
are present. `ci.yml` never signs.
