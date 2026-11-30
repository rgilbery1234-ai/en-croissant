# Chessora release integration

This Windows preview contains the Full Line Repertoire Trainer and the independent updater. Unified repertoire management with multi-chapter training and the database download and compatibility fix are pending source handoff. Use a disposable Windows account or VM. This installer uses the existing Chessora installation identity and could install over a build with features beyond this preview.

## Integration order and acceptance

1. Start from `chessora/v0.15.1-base`. Merge the line trainer and updater histories into `integration/consolidated`. Both have been integrated here. Leave the individual draft PRs open for review.
2. Once the missing commits are identified, integrate the unified repertoire and multi-chapter training next. Reconcile conflicts around chapter selection, session lifecycle, preferences, and persisted statistics. Keep the original board and pane geometry. The updater must still wait for saved changes, closed work tabs, and pending storage writes.
3. Integrate the database fix against both a fresh profile and a copy of an existing profile. Verify successful download and opening of compatible SQLite databases, safe rejection of incompatible files, and preservation of existing databases.
4. Record the two accepted feature commit IDs in `config/release-features.json`. Keep all four accepted commits in the release history. A Stable build checks their ancestry before signing and fails if any feature entry is missing. The ancestry check guards against building from a single-feature branch. Behavioral acceptance tests remain necessary to catch later regressions or reverts.
5. On Windows, test the Practice panel and chapter changes, re-open saved repertoires, verify database download and compatibility, and run the isolated updater with a populated profile. Compare the split-screen layout with the v0.15.1 baseline at 1920 × 1080, 960 × 1080, and 760 × 800. Upgrade using the same installer identity and verify all four features are still available after restart.
6. Obtain owner approval for the complete integration before merging or signing a Stable candidate. Choose a version above any installed test version for users moving from that test build. Keep production publishing disabled until the owner approves the release. See [release and key setup instructions](RELEASING.md).

The preview and its update candidate use an isolated loopback feed and a temporary signing key. The Stable release workflow uses its own feed and permanent key. The integration branch retires the legacy installer job so an ordinary baseline push cannot create a bootstrap with updates disabled.
