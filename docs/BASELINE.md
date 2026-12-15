# Chessora development baseline

Chessora Phase 1 starts from the En Croissant `v0.15.1` release commit `a5105d8dcb742e8924cedaac324010a0c6ec683c` on the fork branch `chessora/v0.15.1-base`. The upstream annotated tag resolves to this commit. The v0.16.1 workspace prototype remains in the historical feature branch and draft PR. [En Croissant v0.15.1 source](https://github.com/franciscoBSalgueiro/en-croissant/tree/a5105d8dcb742e8924cedaac324010a0c6ec683c)

## Phase 1 changes on 2026-11-30

- Chessora uses the `chessora.exe` binary, the `io.github.rgilbery1234.chessora` Tauri and OAuth identity, and its own per-user NSIS install, app-data, WebView profile, log, and Documents/Chessora directory. The app creates independent settings and training data. It performs no automatic migration.
- The upstream update feed, startup check, menu action, native registration and updater artifacts are disabled. The fork also leaves upstream analytics inactive. Help and attribution links continue to refer to the original project. Network catalogs are inherited from v0.15.1.
- The v0.15.1 workspace, board sizing, move list and analysis placement, themes, pieces, navigation, and local storage formats are retained. Chessora uses the existing SQLite database format and PGN pipeline. The bundled artwork is the original artwork.
- Application dependency versions remain pinned to the upstream lockfiles. The Windows workflow uses Node 24, pnpm 10.32.1, stable Rust, and x64 MSVC.

## Installation and data

Download the artifact `Chessora-v0.15.1-windows-x64` from a successful run of **Chessora Windows x64** on the baseline branch. Extract it and compare the setup executable's SHA-256 hash with `SHA256SUMS.txt`. Run the unsigned setup as your normal Windows user and launch **Chessora** from the Start menu. Use copies of v0.15.1 PGNs, any matching `.info` files and databases. Editing a file opened directly can change that file. Upstream catalog downloads may require a compatible v0.15.1 database if the catalog starts serving a different format.

## Source and license

Chessora is based on En Croissant by Francisco Salgueiro and contributors. The original GPL-3.0-only license and attribution remain in the source and installer. Bundled assets retain their applicable separate licenses. Each artifact contains `LICENSE`, `Chessora-source.zip` with the application source and build scripts for the installer, and `SOURCE-COMMIT.txt` identifying the exact revision. Preserve these materials for distributed builds. [Chessora source repository](https://github.com/rgilbery1234-ai/en-croissant)
