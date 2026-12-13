# Over-the-air updates

How an installed copy finds and applies a new version, how the signing key is
handled, and how to ship a release. The decisions behind it are in
[ADR 0005](adr/0005-in-app-updates.md).

## How it works

1. The app fetches
   `https://github.com/adityashelke04/OpenVoice/releases/download/updater/latest.json`,
   30 seconds after launch and then every 6 hours, or on **Check now**.
2. `latest.json` names a version, plain-text release notes, the installer URL and
   the installer's minisign signature. Only a higher version is offered.
3. On **Install & restart** the app downloads the installer, verifies the
   signature against the public key compiled into it, waits for dictation to be
   idle, and runs the NSIS installer in passive mode, which restarts the app.

The endpoint and the public key (`crates/ov-app/tauri.conf.json`, key id
`31B58C202833C3F8`) are compiled into every installed copy. **Changing either one
cuts existing installs off.**

Each update is the whole installer, speech model included: 458,605,262 bytes for
1.3.3.

### Copies that are already installed

| Installed version | What its user must do to get the next release |
|---|---|
| 0.2.0 – 1.3.3 | These check at launch but never show the result. Press **Check now** in Settings → Updates once, then **Install**; or run the new installer over the copy. |
| 0.1.x | No updater. Run the new installer. |

Release notes for the first release with the banner should say this, and so
should the website: those users will not be told by the app.

## Signing key

- **Private key:** the GitHub Actions secret `TAURI_SIGNING_PRIVATE_KEY`, set
  2026-08-09. It has an empty passphrase, so the file alone is enough to sign.
- **Public key:** in `tauri.conf.json`. Not secret.
- **Backup:** GitHub never shows a secret again. Keep an offline copy of the key
  file in a password manager or on encrypted removable media. Never put it in the
  repository, a build folder, a log or a chat.
- **If the only copy is lost** (secret deleted, no backup): no update can reach
  any installed copy again. A new key pair must ship in a new build, and every
  user must install it by hand.

The harness below makes its own throwaway key under `.build/` and never reads the
real one.

### Rotating the key

Rotate only for a reason: the key leaked, or may have. A copy accepts exactly one
key, so moving needs a bridge release.

1. Generate the new pair on an encrypted drive outside the checkout:
   `node apps/ui/node_modules/@tauri-apps/cli/tauri.js signer generate -w <file>`.
2. **Bridge release:** put the *new* public key in `tauri.conf.json`, keep the
   *old* private key in the secret, and release. Installed copies accept it (old
   signature) and now trust the new key.
3. Replace the secret with the new private key. If you used a passphrase, add it
   as a secret and pass it as `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` in
   `release.yml`, which currently sets it empty.
4. Leave the bridge as the newest release for as long as you can. Once a release
   signed with the new key replaces `latest.json`, a copy that missed the bridge
   rejects it and must be reinstalled by hand. Say so in the release notes.

If the key has leaked, also check the account that leaked it: whoever can write
releases and holds the old key can offer installs a signed build of their own
until those copies have taken the bridge.

## Release runbook

Pushing a `vX.Y.Z` tag publishes immediately (not as a draft) and replaces
`latest.json`, so it reaches every installed copy within about 6 hours. Do the
checks before the tag.

1. Bump the version in `Cargo.toml` (`[workspace.package]` and the `ov-*` pins),
   `crates/ov-app/tauri.conf.json`, `apps/ui/package.json` and `package.json`,
   and let cargo update `Cargo.lock`.
2. Move `## [Unreleased]` in `CHANGELOG.md` to `## [X.Y.Z] - YYYY-MM-DD`. That
   section becomes the notes shown in the app (plain text, 2000 characters at
   most); without it users only get a link.
3. Run the end-to-end test on a Windows machine, with OpenVoice closed:

   ```powershell
   # first load your build environment (MSVC, cargo target directory), then:
   .\scripts\ota-e2e.ps1 -Pause
   ```

   It builds two throwaway versions and checks that offline stays quiet, an
   altered installer is refused and a good one installs and restarts. It cannot
   judge appearance: with `-Pause`, look at the banner and Settings → Updates.
   Try by hand, on a build with a model, **Later**, **Skip this version**, and
   **Install & restart** while dictating.
4. Get CI green on the commit, then run the Release workflow by hand
   (`workflow_dispatch`). It builds and uploads artifacts and publishes nothing.
5. Tag and push `vX.Y.Z`.
6. Verify: the versioned release has the installer, `.sha256`, `.sig` and
   `latest.json`; the published hash matches the downloaded installer; the
   `updater` release's `latest.json` names the new version and its URL downloads.
   Then update an installed copy of the previous version with **Check now**.

### Pulling a bad release

Put the previous manifest back so no more copies are offered the bad version:

```powershell
gh release download vPREVIOUS --pattern latest.json --dir .build/rollback
gh release upload updater .build/rollback/latest.json --clobber
```

Do the same for the installer and `.sha256` on the `download` release, which is
where people get it by hand. Copies that already updated are **not** downgraded:
the updater only moves to a higher version, so fix forward with a new patch
release.
