# Releasing Chessora

Chessora uses Tauri's signed update packages and a separate GitHub Releases feed in the Chessora fork. The install identifier remains `io.github.rgilbery1234.chessora`, with the existing per-user NSIS installation and profile. Open **Help → Check for updates** or **Settings → Updates** in an updater-enabled build. Checks run asynchronously at startup by default. Automatic downloading is off by default. Installation requires approval after verification. Finish training and database operations, then use the normal save prompts to close all board tabs before installing.

## Owner setup for Stable on Windows

1. In a trusted checkout, install the locked dependencies with `pnpm install --frozen-lockfile`. Use PowerShell under your Windows account. Choose a private directory outside any checkout and any automatically shared folder.
2. Generate the permanent pair once. Supply a strong unique password at the prompts. Keep its password in your password manager.

   ```powershell
   $keyDir = Join-Path $env:LOCALAPPDATA 'ChessoraSigning'
   New-Item -ItemType Directory -Force $keyDir | Out-Null
   pnpm tauri signer generate --write-keys (Join-Path $keyDir 'chessora-stable.key')
   ```

3. Open the fork's **Settings → Secrets and variables → Actions → Variables**. Create the repository variable `CHESSORA_UPDATER_PUBLIC_KEY` with the single base64 line from `chessora-stable.key.pub`. The public key is safe to distribute.
4. Under **Settings → Environments**, create `chessora-stable`. Under **Deployment branches and tags**, choose **Selected branches and tags**, then add a rule of type **Tag** with the pattern `chessora-v*`. Protect those tags so only release maintainers can create them. The job verifies that the tag points to the current `chessora/animation-edition` commit before it uses signing secrets. Protect the baseline branch, and require review of release workflow changes. Configure required environment reviewers if available. In the environment's **Secrets**, set `TAURI_SIGNING_PRIVATE_KEY` to the contents of `chessora-stable.key` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` to the key password. Use the GitHub settings form. Keep both values out of messages, repositories, artifacts and logs. Avoid configuring duplicate repository-wide secrets.
5. Back up the encrypted private-key file offline, retain the public file for fingerprint comparison, and keep the password in a separate recoverable location. Verify the backup by recovering it on a trusted machine. If the key or password is lost, users need a manually installed bootstrap with a new public key. If the key is compromised, disable releases, remove the active feed and distribute a trusted replacement bootstrap.
6. After the isolated test passes and the feature has been approved and merged, create the repository variable `CHESSORA_STABLE_RELEASES_ENABLED` with value `true`. Until then leave the variable unset. Sign and publish only through the protected baseline workflow. Tauri package signatures are independent of Windows Authenticode. These installers may still trigger SmartScreen.

## Standard release process

1. Develop on a dedicated branch, run the checks, open a draft PR, and provide a test build as needed.
2. Obtain personal acceptance approval and merge approved changes into `chessora/animation-edition`.
3. Run `node scripts/updater-release.mjs set-version 0.15.7` with the intended three-part version. The command updates `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `src-tauri/Cargo.lock`. Use `node scripts/updater-release.mjs version` to verify them.
4. On the reviewed baseline commit, create an annotated tag with release notes, for example `git tag -a chessora-v0.15.7 -F release-notes.md`, then push only that tag with `git push origin chessora-v0.15.7`. This triggers **Chessora signed Stable release draft**. The job tests, builds, signs, checks the package signature, and uploads a draft tagged `chessora-v<version>`, with installer, signature, metadata, checksums, source, and license. Keep existing release tags immutable.
5. Download and test the installer before approving the draft. Publish the versioned release in GitHub. Confirm the x64 installer and signature URLs are publicly downloadable and compare their hashes with the published checksums.
6. After the approved installer is publicly downloadable, push an annotated channel tag from the reviewed branch, for example `chessora-v0.15.8-channel.1`. The **Publish the verified Chessora Stable manifest** workflow checks the published package signature and manifest with the configured public key, then updates the separate `chessora-stable` pointer release. A brief gap during replacement is treated as an unavailable update check. Confirm the pointer serves the intended version and asset URL. Stable checks do not follow inherited tags or GitHub's global latest release.
7. For existing installations with the updater disabled, install the first approved Stable bootstrap manually. Subsequent higher Stable versions can be installed in Chessora.

Production starts with Stable. An Experimental channel can be introduced with its own fixed HTTPS manifest, distinct tag prefix and independently controlled signing key. Stable only accepts three-part versions and the exact x64 installer URLs under the Chessora Stable tag prefix.

## First public Stable verification

Build the permanent-key `0.15.7` bootstrap draft first. After its installer and signature checks pass, build `0.15.8` as the consecutive signed candidate using the same key. These versions keep the same installation identity and data format. Perform acceptance in a disposable Windows account or runner.

1. After approving the draft packages for public testing, publish the two version-tagged releases as prereleases. The public GitHub URLs must serve both installers, their checksums and the candidate's `latest.json`. Versioned release assets are kept intact.
2. Create the separate `chessora-stable` Git tag at the reviewed candidate commit. Push the candidate's channel tag only when ready to test the public channel. This activates the `chessora-stable` feed used by all Stable installations, so schedule the first public test before distributing the bootstrap widely.
3. Point a verification tag at the reviewed candidate commit and push it. For the first pair, use `chessora-check-v0.15.7-to-v0.15.8`. The Windows job uses public assets. It checks the bootstrap checksum, installs it, observes automatic detection and release notes, verifies the download through Tauri, and invokes the native installer. After restart it checks the PGN, repertoire sidecar, database, index, board settings and training history. It searches the database again to confirm that Chessora reuses the existing index.
4. During personal acceptance, also open **Help → Check for updates**, download the update, and decline the restart prompt. Confirm the installed version stays the same. Then approve the verified update and confirm the new version and existing data. Promote the approved versioned release and distribute the permanent-key bootstrap. Keep `chessora-stable` as the pointer. Existing test-channel installations need the one-time Stable installer because they trust a different key and endpoint.

If the workflow itself needs a fix before the versioned draft exists, push a retry tag such as `chessora-v0.15.7-build.1` from the corrected workflow commit. The workflow reads the original annotated release tag, checks that it still points at the reviewed baseline, and builds from that source. GitHub Releases continues to use `chessora-v0.15.7`.

## Isolated update test kit

The Actions test kit contains an updater-enabled **0.15.5** installer and a signed **0.15.6** candidate. The kit uses a temporary test key and a loopback feed. Prefer a disposable Windows account or VM. The kit upgrades the same Chessora identity in that user profile and should be kept separate from a daily-use Chessora installation.

1. Extract the ZIP and compare the setup files against `SHA256SUMS.txt`. Install the executable under `bootstrap`. Open copies of a repertoire and database, change settings, and record training progress to verify data retention.
2. With Node installed, run `node .\feed\serve-update-test.mjs` from the extracted kit directory. It listens only on `127.0.0.1:41777`. Restart Chessora for the automatic check or use the manual control. Review notes, download, and confirm installation after saving and closing work tabs. Verify version **0.15.6**, settings and training data after restart.
3. Before upgrading, exercise error paths by restarting the fixture with `invalid-signature`, `corrupt`, or `interrupt` as an argument. No download in these modes should become ready to install. Run it without an argument again to retry. Stop the server to test offline launch. A successful test upgrade requires the bootstrap and feed from the same ZIP.

Use a manually downloaded prior installer and a backup of PGNs, sidecars, databases, and the Chessora app-data profile if recovery is needed. Verify file-format compatibility before using an older version against newer data. This workflow has no automatic rollback. [Tauri updater documentation](https://v2.tauri.app/plugin/updater/)
