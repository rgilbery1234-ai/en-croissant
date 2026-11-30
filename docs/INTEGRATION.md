# Chessora release integration

This candidate brings the Full Line Repertoire Trainer and independent updater together with unified chapter-scoped review and the SQLite download safety fix. See the feature branch histories and `config/release-features.json` for the pinned source commits. All pull requests remain drafts. Stable signing and publishing are disabled.

## Included and pending

- The original v0.15.1 split-screen and board sizing are preserved. The added scope controls are inside Practice.
- Each multi-game repertoire PGN is one logical repertoire with its original game ordinals and chapter navigation. Chapter loading is batched, cancellable, and cached in memory by file metadata. Selected chapters are searchable. Transpositions share legally equivalent position keys, and pooled position review uses a separate FSRS store to preserve existing chapter history. Combined coverage reports the current position's frequency-weighted covered opponent moves and missed replies against the reference database.
- The line trainer uses a read-only union of genuine move prefixes in the selected chapters. It can start from a shared intermediate position using **All lines from current position**. Identical source lines do not add weight. Across distinct initial FENs, use a matching starting position for each session.
- The live En Croissant catalog now serves DuckDB v2, including MillionBase. Incompatible items are flagged. A staged import validates a SQLite header, integrity and schema before a no-overwrite install. The Kasparov vs. Deep Blue (1997) PGN catalogue option converts into Chessora's original SQLite format. To recover MillionBase, leave any existing file alone, export the DuckDB database to PGN in a compatible En Croissant version, then import under a new Chessora database name. A direct MillionBase SQLite download remains unavailable in the current catalog.
- Grouping, multi-file repertoire association, a persisted derived index, and migration of separate chapter FSRS histories into one pooled history are future stages. Coverage is calculated for the current board position, while the original chapter builder retains its recursive coverage. Benchmarks in the index tests measure synthetic indexing only.

## Review before Stable

1. Open copies of real repertoires in a disposable Windows account or VM. Test a 500-chapter PGN, including selected chapters, entire repertoire review, line training from a shared position, and combined coverage. Check all three target window sizes.
2. Test the live compatible catalog download, opened games and opening statistics. Check existing SQLite databases and PGN files.
3. Install the isolated 0.15.2 bootstrap and update through the loopback feed to 0.15.3. Confirm the features and populated profile survive. Keep the same Windows installer identity and app data path.
4. Review integration changes before merging. The Stable build requires all four feature commits in its history. Verify behavior as well, since ancestry alone cannot detect a later revert. The integration branch retires the legacy installer job so a baseline push cannot produce an updater-disabled bootstrap.
5. After accepting the consolidated feature set, choose a Stable version greater than any test build installed in the intended profile. Follow the [key setup and release guide](RELEASING.md) and approve the signed release separately.
