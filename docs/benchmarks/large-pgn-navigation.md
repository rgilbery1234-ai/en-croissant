# Large PGN navigation benchmark

## Cause

The notation view shares a tree store with the board. On v0.16.2, each expanded move subscribes separately to the current path, repertoire start, transpositions, and stable actions. Recursive notation components also subscribe to lookups by path. A position change leaves the move tree intact but still causes those selectors to run. The already-cached transposition map avoids rebuilding the tree during navigation. Its callers still normalize FENs, filter the matching paths, and compare the results on every move update.

Closed menus add document keyboard and pointer listeners for each rendered move. A production Chromium diagnostic dispatched the same events on a 360-variation fixture. The median inert key dispatch was 3.7 ms and the median mouse-down dispatch was 8.1 ms before the change. They measured 0.1 ms and below the 0.1 ms timer resolution, respectively, afterward.

In a controlled 72-move replay with 360 variations, 157,170 transposition checks ran with an unchanged tree. The 1,000-variation fixture ran 431,058. The original median synchronous navigation action time was 6.2 ms and 15.4 ms respectively. Skipping the transposition computation alone reduced those to 3.9 ms and 9.3 ms. Hiding the side variations brought them to 0.3 ms and 0.2 ms. A separate React commit trace observed at most two move-cell renders per commit before and after the change. The extra work was in subscriptions, menu listeners, and the resulting main-thread stalls.

## Change

- `src/components/common/GameNotation.tsx` passes immutable nodes to the recursive notation view and memoizes the transposition destinations by FEN and move-tree structure. Score and comment edits reuse the index.
- `src/components/common/notationStore.ts` routes active-move and repertoire-start updates to the affected move cells.
- `src/components/common/CompleteMoveCell.tsx` mounts the existing move menu on demand. The move button, context actions, transposition destination, and highlight and scroll behavior use the original presentation.

## Native Windows method

The GitHub Actions Windows Server 2022 runner uses a Windows Job Object to cap the Tauri process tree at 8 GiB. The fixtures are deterministic legal PGNs with nested variations, NAGs, comments and arrows. The benchmark gives the upstream v0.15.1 release, Chessora v0.16.2 Stable and the feature build byte-identical fixtures. It sends real WebView2 arrow-key events, including key repeat, and clicks the same two variation buttons through the application DOM. The measurement runs from input to the first animation frame in which the Chessground pieces match the expected position. Frame gaps measure the timing between animation frame callbacks. Stockfish runs through the Analysis panel with one thread, a 32 MiB hash and one principal variation. Baseline installers are SHA-256 checked.

A one-game SQLite reference database is configured. Study runs observe native IPC, PGN file writes, WebView session persistence and original PGN file hashes. The Practice diagnostic uses a separate repertoire copy of the 360-variation PGN and compares the populated deck and PGN bytes before and after navigation.

## Results

The three versions ran on the same hosted VM with four logical processors on AMD EPYC 9V45 and 16 GiB of host RAM. The fixture hashes matched across the three applications. Each trial sent 14 forward keys, 10 backward keys and six variation selections. The table gives median, 95th percentile and maximum time in milliseconds for the positions observed in a frame. A later input can supersede an intermediate frame. Every trial reached the final expected position and displayed active piece animations.

| Variations | Moves | Mode      |     Upstream v0.15.1 |     Chessora v0.16.2 |          Candidate |
| ---------: | ----: | --------- | -------------------: | -------------------: | -----------------: |
|        100 |   625 | Study     |   22.8 / 30.8 / 30.8 |   24.1 / 35.9 / 36.7 | 25.0 / 32.3 / 33.1 |
|        100 |   625 | Stockfish |   26.8 / 54.4 / 59.1 |   27.3 / 34.5 / 36.3 | 25.8 / 32.8 / 38.5 |
|        360 | 2,181 | Study     |   30.2 / 50.0 / 81.9 |   30.1 / 45.2 / 72.9 | 23.3 / 34.7 / 35.1 |
|        360 | 2,181 | Stockfish |   37.0 / 60.8 / 66.5 |   37.5 / 64.6 / 69.7 | 24.9 / 43.3 / 45.1 |
|        500 | 3,029 | Study     |   35.0 / 66.8 / 84.1 |   34.8 / 61.0 / 62.0 | 24.3 / 42.4 / 44.4 |
|        500 | 3,029 | Stockfish |   43.9 / 77.7 / 80.0 |   46.0 / 80.0 / 82.0 | 28.5 / 48.1 / 49.9 |
|      1,000 | 5,985 | Study     |  57.6 / 96.9 / 102.9 | 59.2 / 100.4 / 108.1 | 26.3 / 66.1 / 71.3 |
|      1,000 | 5,985 | Stockfish | 74.5 / 141.0 / 352.4 | 79.0 / 117.7 / 210.1 | 34.1 / 88.6 / 93.5 |

At 360 variations with Stockfish, the 95th-percentile frame gap fell from 31.3 to 15.7 ms. In the 1,000-variation study run, intervals longer than 25 ms fell from 42 to eight. At that size, the candidate still reached a maximum frame gap of 62.6 ms during study and 93.8 ms with Stockfish. Peak job committed memory across the 1,000-variation case fell from 1,308 MiB to 915 MiB. Peak sampled working set fell from 1,523 MiB to 1,129 MiB.

Ordinary study made zero reference-database position searches and zero PGN file saves across all three versions. The 1,000-variation study trial serialized one 1.25 MiB session snapshot after the input burst. On Stable, serialization took 4.3 ms and the session storage write took place after the debounce. The Stockfish trials recorded two or three PGN writes per burst as live scores were saved.

The 360-variation Practice case preserved all 904 deck entries and the exact repertoire PGN bytes. Chessora issued zero database searches there. Upstream issued 30 while its hidden Build panel was mounted. The Practice board-update p95 improved from 47.2 to 39.8 ms compared with Stable.

The Windows build, 48 unit tests, type checks and lint passed. The scope of these measurements is WebView2 on a hosted Windows VM. Physical key-to-screen timing and behavior while a full Gigabase job runs concurrently are outside this benchmark. The database, coverage, practice scheduling, Chessground and updater source match v0.16.2 Stable.

- [Windows comparison run](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/49345785323)
- [Raw results, process memory samples and CPU profiles](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/49345785323/artifacts/16786454007)
