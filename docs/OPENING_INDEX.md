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

## Verification

The Windows workflow compares Chessora v0.15.11, stock En Croissant v0.15.1 and the candidate using identical SQLite bytes. The upstream application requires its existing V4 scan index and returns sample games with its search. Chessora uses its existing V5 scan index for fallback. The benchmark also checks exact Chessora counts, in-app coverage and navigation, search while Stockfish is running, and checkpoint recovery. See the [native Windows benchmark](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/47564357677).
