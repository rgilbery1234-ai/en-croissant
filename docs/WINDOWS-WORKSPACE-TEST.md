# Chessora Workspace Test for Windows

This is a Windows x64 test build of Chessora Feature #001, based on En Croissant by Francisco Salgueiro and contributors. The 2026-11-30 modifications add workspace layout preferences and an isolated test installer.

1. Download and extract the `Chessora-workspace-test-windows-x64` artifact from the successful GitHub Actions run.
2. Run the included Chessora Workspace Test setup executable as your normal Windows user. The test installer is unsigned. Verify its SHA-256 hash against `SHA256SUMS.txt` before running it.
3. Launch **Chessora Workspace Test** from the Start menu. Open a board workspace and use **Settings → Board → Workspace layout** to switch modes. Horizontal is the default.
4. For testing existing repertoires, use copies of your PGNs and any matching `.info` sidecars. Use copies of databases as well. Editing a file opened by path can still modify that file.

The test build uses a separate installer identity, WebView and app data profile, and a `Chessora Workspace Test` document folder. It does not register the En Croissant URL scheme or install automatic updates. Board recognition from images requires separately licensed model weights, which are omitted from this installer. The original asset notices are retained.

## Source and notices

The artifact includes the application source from the recorded commit, the build workflow and the GPLv3 license. The source archive omits the model weights just as the installer does. Upstream credits and third-party notices remain in the source tree. The Windows AIX extension comes from commit `39513424983d69f1ada4895d38ff4396f88475c7`, tag `dev-3951342`. Its source and build scripts are available at that commit. Rust and JavaScript dependency sources are identified by the repository lockfiles. [AIX extension source](https://github.com/franciscoBSalgueiro/aix/tree/39513424983d69f1ada4895d38ff4396f88475c7) · [En Croissant upstream](https://github.com/franciscoBSalgueiro/en-croissant)
