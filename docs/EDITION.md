# Chessora

Chessora is based on the verified En Croissant v0.15.1 release. It keeps the original board layout, Chessground movement, Practice and Build panels, and SQLite file format. Chessora also provides modern catalogue import and its own signed updater. The old Chessora animation preference stays in the profile and is ignored by v0.15.10.

## Database compatibility

Choose **Databases → Add** to install MillionBase or Lumbra's Gigabase from the live catalogue or to import a local En Croissant DuckDB, SQLite or PGN file. DuckDB imports are read-only and convert into a distinct v0.15.1 SQLite file. Opening statistics, filtering, searches and Build use the resulting SQLite database. The conversion stages downloaded bytes, a compressed PGN stream and a SQLite file in the destination directory. Large imports require time and free disk space. A failed validation or game count mismatch leaves the destination unregistered. Paths must be on a volume that supports hard links. Only the En Croissant v0.16 game schema is supported for DuckDB.

## Acceptance before Stable

1. In a disposable Windows profile, test clicks, dragging, captures, castling, promotion, en passant, rapid PGN navigation and original Practice at 1920 × 1080, 960 × 1080 and 760 × 800. Compare rapid navigation with En Croissant v0.15.1 using the stock 200 ms duration, with the reference database cleared and then with an active Gigabase search.
2. Install MillionBase and, where disk space permits, Lumbra's Gigabase. Check the game count, filtering, position and player searches, opening statistics and coverage in original Build. Test local DuckDB, SQLite, PGN and corrupt inputs.
3. Install the loopback test candidate through Chessora after saving open tabs. Check that Chessora retains PGNs, databases, settings and engines. Test startup check, manual check, notes, download progress, confirmation and invalid signatures.
4. Approve the permanent production public key, gated environment and release separately. The first Stable bootstrap must exceed the test candidate version. [Release guide](RELEASING.md)

## Build mode with large databases

Build creates the derived position-search index when first needed and reports how many games it has indexed or searched. Indexing reads the SQLite games in bounded batches. It uses the existing index when compatible and replaces a stale or oversized legacy sidecar only after a complete rebuild. The SQLite database and its annotations stay in place. Build requests opening counts, and the Database panel loads game samples when its Games tab is open.

The Windows acceptance job uses the live Gigabase, navigates a repertoire during indexing, checks coverage and canceled searches, and verifies that Gigabase and the PGN retain their contents. A Windows Job Object caps committed memory for Chessora and its WebView children at 8 GiB. The report records the host RAM separately from the app process-tree memory samples.
