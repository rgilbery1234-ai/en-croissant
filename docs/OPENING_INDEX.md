# Local opening position index

The experiment starts at Chessora v0.15.11 (`6cc62afa82d8d4d8ebbf069b799b2d381d017228`). SQLite remains the game database. Selecting a database in **Databases** exposes **Opening position index**. The index is generated on demand against the existing database, including SQLite conversions of DuckDB catalogues. It is shared by every repertoire that uses that database.

## Reference architecture

Lichess mixes the chess variant into a legal-en-passant Zobrist hash and stores a 96-bit position key in RocksDB. It extracts packed game data, replays games in batches, partitions and sorts position records, and imports immutable SSTs. Frequently visited positions hold grouped move totals, month cells, rating and speed buckets, and compact game references. Its cold groups store small position suffixes with bit-packed game IDs. Date and rating filters select the relevant cells. Common unfiltered requests can read group subtotals directly. Its read-only databases ingest prebuilt SSTs, while the player explorer has compaction and I/O limits for ongoing writes. [Lichess position keys](https://github.com/lichess-org/lila-openingexplorer/blob/4854846c0b1bd58439bf61994ba1005a8c12e3b0/src/packed/position_key.rs) · [Packed cold positions](https://github.com/lichess-org/lila-openingexplorer/blob/4854846c0b1bd58439bf61994ba1005a8c12e3b0/src/packed/cold.rs) · [Filtering and subtotals](https://github.com/lichess-org/lila-openingexplorer/blob/4854846c0b1bd58439bf61994ba1005a8c12e3b0/src/server/explore.rs) · [Ingestion and serving](https://github.com/lichess-org/lila-openingexplorer/blob/4854846c0b1bd58439bf61994ba1005a8c12e3b0/README.md)

Lichess records the last continuation played at a repeated position and omits final positions. Chessora keeps the first matching mainline continuation, at most one count per game, and a terminal `*` count when the game ends at that position. This implementation is independent. It adapts the precomputed lookup concept and keeps Chessora's own replay code, semantics and GPL-3.0 licensing. [Lichess replay implementation](https://github.com/lichess-org/lila-openingexplorer/blob/4854846c0b1bd58439bf61994ba1005a8c12e3b0/src/parquet_to_positions/replay.rs) · [Lichess AGPL-3.0 license](https://github.com/lichess-org/lila-openingexplorer/blob/4854846c0b1bd58439bf61994ba1005a8c12e3b0/LICENSE)

## Exactness and scope

- Position keys encode the full arrangement, side to move, castling rights and legally available en passant square. Move counters are ignored. SQLite compares the entire 41-byte key. In-memory hash tables also compare the whole key after hashing.
- Depth is a **candidate selection** setting. The first pass visits up to the selected ply in a stratified sample of at most 64,000 games spread over the database. If more than one million distinct positions qualify, the retained candidates prioritize positions encountered in more sampled games, then earlier positions. The candidate limit bounds memory and disk use.
- The counting pass replays every game to the end, including custom starting positions. It counts the first match, even if the game gets to an indexed position later than the candidate depth. Queries for a position omitted in discovery, outside the indexed set, or genuinely absent continue through the existing search. An absent index key is never evidence of zero matches.
- Counts include terminal games and distinguish draws from incomplete or unknown results internally. Chessora's unfiltered counts combine both in the draw column as before. The explicit Draw filter selects only actual draws. Final publication and lookup validate counts without rounding or applying an opening frequency cutoff.
- The fast path accepts exact position statistics with unfiltered or result-only options. Player, date, rating and other filter combinations, partial-position queries and requests for sampled games continue through the existing search. SQLite remains the source of game references. The existing in-memory and persistent result caches still apply to fallback queries.
- Build mode and repertoire coverage already request exact statistics without game samples. They receive the same response fields and use the same coverage calculation, board controls and UI.

## Persistence and resource bounds

The versioned `.openings.sqlite3` sidecar stores one compact value per indexed position. A per-position checksum covers the key and statistics. The source database fingerprint uses the existing SQLite file and WAL size and modification stamps. An index is used only while this fingerprint matches. An application restart or update with the same index format reuses the sidecar. The original database, prior `.ecsi` index, repertoire and preferences retain their formats.

A single dedicated worker opens the game database read-only with bounded SQLite buffers. The worker streams ordered game rows in small batches and yields between them to foreground searches. On Windows it runs below normal thread priority. SQLite transactions checkpoint position totals together with the last processed game ID. On restart, work since the last committed batch may be replayed. Interrupted candidate discovery starts again if the candidate set was not yet saved. The final sidecar is prepared separately, verified and atomically published. Searches continue through the current engine until a usable index is present. Pausing keeps the checkpoint and cancelling discards it. The builder checks disk space before starting, during counting and before publishing.

## Storage comparison

The portable SQLite implementation is in `src-tauri/src/db/opening_index`. It uses the existing SQLite dependency, adds filesystem free-space and locking through `fs2`, and uses the existing CRC and Windows bindings as direct dependencies. RocksDB and the sorted-file experiment are measurement tools only. Neither ships in Chessora.

The local comparison used a 64,000-game systematic sample exported from the actual Gigabase. The isolated Linux Rust program used the same builder code. Peak RSS here measures that program alone. It excludes WebView and cannot establish native Windows responsiveness.

| Candidate depth | Indexed positions | Build time | Peak RSS | Final sidecar | Peak sidecar and scratch |
| --------------- | ----------------: | ---------: | -------: | ------------: | -----------------------: |
| 20 plies        |           434,057 |     4.68 s |   77 MiB |      34.1 MiB |                 63.2 MiB |
| 30 plies        |         1,000,000 |     8.19 s |  230 MiB |      76.7 MiB |                142.4 MiB |
| 40 plies        |         1,000,000 |     9.01 s |  267 MiB |      76.7 MiB |                142.4 MiB |
| 60 plies        |         1,000,000 |    10.26 s |  483 MiB |      76.8 MiB |                142.4 MiB |

The storage experiment wrote the same million packed rows to each engine and checked all 1,064 lookup results byte for byte. Times are storage bindings only, with the operating-system cache available. No PGN replay or WebView calls are included.

| Store                         | Encode and write |     Size | Open connection median / p95 | Reopen and query median / p95 |
| ----------------------------- | ---------------: | -------: | ---------------------------: | ----------------------------: |
| SQLite                        |           1.77 s | 76.7 MiB |             0.007 / 0.051 ms |              0.048 / 0.171 ms |
| RocksDB with LZ4              |           1.10 s | 34.6 MiB |             0.005 / 0.007 ms |              2.815 / 3.778 ms |
| Sorted file with mapped reads |           1.36 s | 71.1 MiB |             0.006 / 0.017 ms |              0.049 / 0.091 ms |

RocksDB compressed these rows best and was a few microseconds faster with an open handle. SQLite met the latency target comfortably in this test and provides transactions, checkpoint recovery and Windows builds in the existing stack. The sorted file offered a modest size reduction and would require a separate writer and recovery scheme. The prototype therefore uses SQLite. Native results determine whether the default depth and release scope should change.

## Full Gigabase on Windows

The benchmark used the actual Lumbra download, verified against SHA-256 `982242d86f16e72eb6bbf5fdf4ec3dc969615fde765b18935df82b15ae8be91a`. All three installed applications searched byte-identical SQLite data containing **10,235,596 games**. The runner had four logical CPUs on an AMD EPYC 9V74, 16 GiB of host RAM and an 8 GiB Windows Job Object memory limit for each application process tree. The legacy V4 index was prepared separately with a 12 GiB limit. Peak memory is the sampled aggregate working set of the measured processes. The measurements use a native Windows runner and do not establish performance on a physical 8 GB laptop. [Gigabase benchmark artifact](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/47565606654/artifacts/15953189976)

### Construction and depth

| Candidate depth | Indexed positions | Construction time | CPU time | Peak working set | Final sidecar | Peak sidecar and scratch | Direct hits in 21 first searches |
| --------------- | ----------------: | ----------------: | -------: | ---------------: | ------------: | -----------------------: | -------------------------------: |
| 20 plies        |           434,231 |            5m 24s |    291 s |          388 MiB |      55.5 MiB |                104.4 MiB |                               11 |
| 30 plies        |         1,000,000 |            6m 02s |    315 s |          490 MiB |     104.5 MiB |                179.2 MiB |                               13 |
| 40 plies        |         1,000,000 |            6m 03s |    315 s |          497 MiB |     104.6 MiB |                173.2 MiB |                               14 |
| 60 plies        |         1,000,000 |            6m 08s |    319 s |          803 MiB |     104.6 MiB |                188.7 MiB |                               14 |

The 60-ply run was deliberately terminated during counting. It reopened at **98,304 committed games** and completed, with no ready sidecar present before completion. Its reported time is the sum of the active runs, including an approximately 903 ms foreground search that returned the same count as v0.15.11 during construction. The short post-restart discovery status represents the new worker starting up. Its first counting status resumes at the saved game count.

Keep **60 plies** as the default for this feature branch. Its widest discovery range satisfies the request to consider positions up to move 30, within the measured 1–1.5 GB indexing objective. The 40-ply tier provided the same hits with lower peak memory on this particular set of queries. The sample and the one-million-position cap still limit which deeper or rare positions are indexed. The existing exact search remains available for every depth.

### File size and game count

Both 60-ply studies retained **1,000,000 unique position keys**, the configured cap. A row uses a 41-byte exact key, a four-byte checksum and 18 bytes per distinct continuation, including four fixed-width result counters. More games can contribute to a counter without increasing its byte width. The full build processed all **10,235,596** games, as recorded in both the final progress and the published index metadata.

| 60-ply sidecar | Source games | Continuation records | Exact key bytes | Packed statistics bytes | SQLite and other bytes | Total bytes |
| -------------- | -----------: | -------------------: | --------------: | ----------------------: | ---------------------: | ----------: |
| Sample         |       64,000 |            1,089,133 |      41,000,000 |              23,604,394 |             15,877,910 |  80,482,304 |
| Full Gigabase  |   10,235,596 |            2,538,119 |      41,000,000 |              49,686,142 |             19,029,314 | 109,715,456 |

The additional **1,448,986** continuation records account for **24.87 MiB** of the **27.88 MiB** difference. SQLite pages, record headers and remaining file overhead account for **3.01 MiB**. The sidecar stores no copy of the games or per-occurrence game records.

The fresh 60-ply build took **5m 48s** and peaked at **759 MiB** process-tree working set on the same runner class. Sibling checkpoint, journal and staging files peaked at **196.24 MiB**, sampled every 100 ms and excluding the completed sidecar. The final sidecar used **104.63 MiB** after the work files were removed. The benchmark reused the same SQLite and V5 data and verified their identity after testing. [Size and fresh build measurements](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/47571372100/artifacts/15954324539)

### Previously unseen repertoire positions

The independent corpus used Lichess’s CC0-licensed named openings at commit `48a8c0e733facfdc9a3723fe882e51ec28014074`. It replayed **3,865 lines** across ECO A–E, deduplicated equivalent positions and excluded eight positions shared with the earlier benchmark. These positions were first-time application requests in this test. File-system cache was available. [Corpus source and license](https://github.com/lichess-org/chess-openings/tree/48a8c0e733facfdc9a3723fe882e51ec28014074)

| Earliest ply      | Unique positions | Index hits |   Hit rate |
| ----------------- | ---------------: | ---------: | ---------: |
| 1–10              |            4,501 |      3,514 |     78.07% |
| 11–20             |            3,209 |      2,627 |     81.86% |
| 21–30             |              259 |        168 |     64.86% |
| 31–40             |                5 |          5 |    100.00% |
| **All positions** |        **7,974** |  **6,314** | **79.18%** |

ECO family rates ranged from 70.65% for C to 92.10% for E. Family totals can overlap through shared positions. The five positions after ply 30 are too few to extrapolate a deep-theory hit rate. The earlier targeted workload also includes Marshall positions at plies 40 and 46 that required the fallback.

All **6,314** hits were confirmed through the installed app. Direct lookup latency was **2.89 ms median, 3.37 ms p95 and 17.84 ms worst**. All 15 sampled misses took the stats-only fallback, with **1.65 s median and 4.13 s worst**. This sampling measures fallback latency separately from the hit-rate denominator. [Native corpus data by ply and ECO](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/47571372100/artifacts/15954324539)

### Search latency and accuracy

Timings include the call through the native WebView and Tauri and use the same 21 first-search cases. A second move order reaching an already queried position is measured separately. The stock app returns sampled games with its search and uses its original V4 scan file. Both Chessora builds use stats-only requests and the same V5 file for fallback. These differences affect the stock timing comparison.

| Application                | First median |   First p95 | First worst | Cached revisit median | After restart median | First pass CPU | Peak search working set |
| -------------------------- | -----------: | ----------: | ----------: | --------------------: | -------------------: | -------------: | ----------------------: |
| En Croissant v0.15.1       |     1,459 ms |    3,542 ms |    3,548 ms |              31.31 ms |          1,423.67 ms |       126.84 s |               2,057 MiB |
| Chessora v0.15.11          |    919.38 ms | 3,884.03 ms | 3,891.34 ms |               2.60 ms |             21.82 ms |        73.56 s |                 334 MiB |
| Chessora with 60-ply index |      3.88 ms | 3,954.51 ms | 3,957.26 ms |               2.73 ms |              3.76 ms |        28.92 s |                 335 MiB |

For the **14 direct indexed hits** at 60 plies, the median was **3.62 ms**, p95 **4.70 ms**, and worst **4.70 ms**. The second transposition reused the in-memory result in **2.62 ms**. The 60-ply test used 14 direct index hits, seven scan fallbacks and one in-memory transposition hit. All four indexed depths agreed exactly with v0.15.11 on every tested move and outcome count, including revisits, filtered searches and post-restart results. Stock v0.15.1 differed from v0.15.11 by up to 23 games in six query totals.

Seven cases still needed a scan on first visit. These included a one-game flank opening, an absent position, two deeper Marshall positions, the zero-result Ruy Lopez at ply 30, and player and date filtering. The slowest two fallback searches were about four seconds. The benchmark therefore supports near-instant indexed positions and revisits. The fallback tail remains comparable to v0.15.11. The existing database and V5 file were reused.

## Native regression checks

The Windows build passed 46 frontend and 42 Rust tests. A separate fixture verified the visible Databases control, indexed results after restart, matching White and Black coverage, and correct keyboard navigation while Stockfish ran. A separate profile check verified preservation of the database, V5 index, existing persistent search cache, repertoire, training history, board settings, engine configuration and updater preferences. It also reopened that profile in v0.15.11. [Native build](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/47565606654/job/145816553567) · [Native fixture](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/47567015731) · [Profile and recovery](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/47566496365)

An additional native WebView trace captured the request body of 33 automatic Build position searches during navigation and coverage. All sent `includeGames: false`. The backend recorded seven direct index hits, in-memory reuse, existing disk-cache reuse and stats-only fallbacks. No sample game processing was recorded. In this small fixture the four measured key-to-visible-statistics delays ranged from 22.4 to 31.3 ms on the candidate. [Native Build request trace](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/47571971437)

On the complete Gigabase, a separate fresh workspace recorded **46** Build search profiles across White and Black, with **16 direct hits and 30 in-memory hits**. It recorded zero scans and zero sample-game work in that workspace. Eight consecutive ordinary keys updated the visible statistics in **26.5 ms median and 48.7 ms worst**, measured in WebView from key press to the move row for the new position. During simultaneous Stockfish analysis the board reached the expected position after twelve rapid inputs, with **23.0 ms median and 31.7 ms worst** for the eleven observed board updates. The median frame interval was 15.6 ms. [Full Gigabase Build and navigation measurements](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/47571372100/artifacts/15954324539)

### Visible coverage and Stockfish

The paired coverage and navigation test used identical Gigabase contents, the same PGN mainline, and a shared 200,000-game cutoff that produces measurable coverage for the short test repertoire. It ran on Windows with four logical CPUs on an Intel Xeon Platinum 8370C, 16 GiB of host RAM and an 8 GiB process-tree cap. Coverage time runs from opening the Build tab to observing the computed coverage bar, with 500 ms polling. The check waits for the computed value to exceed the existing minimum-width placeholder. The compared bar is the saved e4 move in each orientation.

| Application                     | White coverage | White time to visible coverage | Black coverage | Black time to visible coverage | Median key-to-board with Stockfish |
| ------------------------------- | -------------: | -----------------------------: | -------------: | -----------------------------: | ---------------------------------: |
| En Croissant v0.15.1            |         26.58% |                        22.53 s |         68.23% |                         8.17 s |                            27.9 ms |
| Chessora v0.15.11               |         26.58% |                         9.06 s |         68.23% |                         6.05 s |                            24.7 ms |
| Chessora with the opening index |         26.58% |                         0.55 s |         68.23% |                         0.53 s |                            24.8 ms |

The two Chessora builds produced exactly the same unrounded coverage values and visible rows. Stock En Croissant returned five additional games for e4 and agreed to two decimal places in both orientations. All three reached the expected board after twelve rapid arrow events with Stockfish running. The candidate's observed key-to-board worst case was 42.2 ms versus 32.6 ms for v0.15.11 and 61.7 ms for stock. Median frame intervals were 15.6 ms in all three. These are native runner measurements for the tested actions. The board, movement and navigation code is identical to v0.15.11. [Paired Windows coverage and Stockfish results](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/47570520175/artifacts/15955921229)
