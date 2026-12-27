# Expanded opening index investigation

The experiment starts at the signed Chessora v0.16.0 release, commit `f64066a61f24e84b9fe0ed7eae08068cdecdd81b`. Its read-only benchmark lives in `scripts/bench-expanded-index`. The application and updater use the v0.16.0 code. [Stable release](https://github.com/rgilbery1234-ai/en-croissant/releases/tag/chessora-v0.16.0) · [Published index design and Windows benchmarks](OPENING_INDEX.md)

## Benchmark design

The benchmark streams Lumbra's complete 10,235,596-game Gigabase through the same pinned DuckDB and Aix tools used for import. It replays the saved UCI mainlines, including custom starting positions, and calls the application’s 41-byte position-key implementation. Game frequency counts each normalized key at most once per game. Discovery stops at ply 60. Query probes check for a match through the end of each game, including when the position first appears after ply 60.

Ranking uses distinct game count, earliest ply and the full key, in that order. The 64,000-, 256,000- and 1,000,000-game sampling policies use the same stratified selection rule as v0.16.0. The full policy uses every game. For each policy, the benchmark ranks two disjoint hash shards out of 128 and derives a capacity cutoff from each. It measures how many positions in the full query corpus pass each cutoff. This estimates the effect of global ranking without materializing a 50-million-key index. The spread between the shards measures sensitivity to the choice of shard. Direct source presence uses the full replay and exact key equality.

The first corpus uses all 3,865 lines in Lichess’s CC0 named openings at commit `48a8c0e733facfdc9a3723fe882e51ec28014074`. It contains 7,982 distinct positions including the eight excluded from the previous first-visit test. The deeper corpus uses every eighth game in the November 2024 and March 2025 Lichess broadcast dumps. It includes legal standard-start mainlines through ply 80, with no opening-name selection. The two dumps yielded 4,274 usable games and 253,178 distinct positions. A position is assigned to its earliest ply in its corpus. The broadcast files are a separate probe source and some of their tournament games can also be present in Gigabase. This workload deliberately includes later positions beyond typical opening theory. [Named openings and license](https://github.com/lichess-org/chess-openings/tree/48a8c0e733facfdc9a3723fe882e51ec28014074) · [Broadcast dataset and CC BY-SA 4.0 license](https://database.lichess.org/#broadcasts)

## Results

Full replay read all **10,235,596 games** with zero rejected rows and played **801,260,202 mainline plies**. The two full-discovery shards held 2,707,585 and 2,711,311 distinct keys. Together they imply about **347 million** distinct keys at or before ply 60, with a range of 346.6–347.0 million when extrapolating each shard separately. That scale exceeds the practical scope of the current in-memory candidate map.

| Input pipeline                          | End-to-end time | Peak combined resident memory | Peak sampled DuckDB spill |
| --------------------------------------- | --------------: | ----------------------------: | ------------------------: |
| Ordinary DuckDB CLI `SELECT` output     |          3m 02s |                      5.38 GiB |                   0 bytes |
| DuckDB `COPY` streamed to the benchmark |          2m 18s |                      1.14 GiB |                   0 bytes |

Both runs produced identical position, frequency and hit counts. Peak RSS sums the DuckDB and Rust processes at 250 ms intervals. The Linux runner used an Intel Xeon Platinum 8573C with a two-CPU quota and an 8 GiB cgroup limit. These measurements cover replay and shard ranking.

| Capacity | Named openings, current sample | Named openings, full discovery | Broadcast, current sample | Broadcast, full discovery | Estimated sidecar size |
| -------: | -----------------------------: | -----------------------------: | ------------------------: | ------------------------: | ---------------------: |
|      1 M |                         79.20% |                   91.71–91.73% |                8.26–8.27% |              12.15–12.19% |                105 MiB |
|      5 M |                         79.20% |                         96.45% |                     8.58% |              15.83–15.87% |                523 MiB |
|     10 M |                         79.20% |                         97.36% |                     8.58% |              17.62–17.64% |               1.02 GiB |
|     20 M |                         79.20% |                         98.16% |                     8.58% |                    20.30% |               2.04 GiB |
|     50 M |                         79.20% |                         98.31% |                     8.58% |              24.01–24.02% |               5.11 GiB |

The sample target of 64,000 selected 63,972 games and discovered about 2.65 million distinct keys. The other targets selected 255,890 and 930,508 games and discovered about 10.0 million and 34.7 million keys, respectively. At 5 million capacity the larger samples reach **88.07%** and **93.72%** on named openings and **11.59%** and **13.79%** on broadcast positions. The current sample runs out of named-opening matches at an estimated 79.20%, even with a much larger cap. Full discovery reaches 91.7% at the existing 1-million cap. In the full discovery estimate the least frequent retained position occurs in roughly 15 games at 1 million, three games at 5 million, two games at 10 million, and one game at 20 and 50 million. The 50-million cutoff keeps more one-game positions, with ties favouring earlier plies.

| First seen in the broadcast corpus | Unique positions | Estimated hits at 50 M with full discovery | Positions with a match anywhere in Gigabase |
| ---------------------------------- | ---------------: | -----------------------------------------: | ------------------------------------------: |
| 1–20                               |           45,103 |                                     91.25% |                                      91.25% |
| 21–30                              |           41,083 |                               38.40–38.48% |                                      73.27% |
| 31–40                              |           40,344 |                                      5.36% |                                      68.15% |
| 41–60                              |           72,706 |                                      2.33% |                                      67.77% |
| 61–80                              |           53,942 |                                      0.00% |                                      67.64% |
| **All**                            |      **253,178** |                           **24.01–24.02%** |                                  **72.88%** |

Of the deep workload, **184,510** positions had a source match and **68,668** had none. **36,487** positive positions occurred only after ply 60. A 95–99% fast-answer rate across a repertoire this deep requires targeting the repertoire’s keys and storing verified zero results as well as positive results. The positive-match rate measures what the database contains. A targeted exact sidecar can also answer queries for positions absent from the database.

Sidecar sizes extrapolate from the published 104.63 MiB 1-million-position sidecar. Bytes per key depend on continuation counts and page fill. The replay saw 575,737,931 candidate occurrences at or before ply 60. At 42 bytes per emitted key and ply, uncompressed discovery runs would occupy up to **22.5 GiB** before within-game deduplication or compression, excluding merge space and final statistics. The capacity estimates cover discovery alone. Actual Windows build time, count and merge memory, lookup latency, and staging space at 5–50 million remain to be measured. [All benchmark counts](benchmarks/expanded-opening-index.tsv)

## Recommended implementation

1. **Start with exact repertoire keys.** Gather the unique positions in the chosen repertoire, including annotated mainlines and variations, regardless of depth. Expand in batches against the current database using the existing exact counting semantics. Record a verified empty result separately from a position that has yet to be counted. This gives a precise route to a 95–99% hit-rate target for actively studied repertoires, including rare positions and transpositions. Validate the target on saved repertoires before offering it as a performance expectation.
2. **Offer 5 million as the first larger shared capacity.** Show the disk estimate before generation. Keep the existing 1-million-key option. Evaluate 10 and 20 million once Windows measurements establish acceptable build time and space. Keep 50 million as a separate capacity experiment. A larger discovery sample can improve general openings with the existing design if candidate collection is bounded. Increasing the current in-memory map fourfold is unsuitable before that bound exists.
3. **Use on-disk shards for full discovery.** Deduplicate keys within each game, then spill sorted runs in fixed-size buffers. Store the complete key and the minimum ply, using a deterministic hash to route runs to shards. Merge each shard to obtain distinct-game frequencies. Merge the shard rankings to choose the global top keys. Persist a database fingerprint, source cursor and committed run list so discovery can pause and resume. Check estimated and actual free space on the same volume as the database.
4. **Expand the index in segments.** Keep the current ready sidecar readable throughout a build. Build additive segments with bounded key batches and publish each verified segment by an atomic manifest change. Reuse completed statistics when the database fingerprint is unchanged. Batch newly requested repertoire positions, preserve per-position checksums, use the existing foreground priority and cancellation, and keep the V5 scan and persistent result cache available. A source fingerprint change calls for rebuilding or revalidating the affected statistics against that exact source.

Discovery should only choose which keys get exact statistics. The count still needs to replay every game and use the first eligible match, including terminal positions and later transpositions. Keep its four result counters and the existing fallback for filters that the sidecar does not answer. Sample-game requests, visible repertoire coverage and the existing UI use their current contracts. Before considering any larger capacity for Stable, measure actual Windows construction, peak temporary storage, cancellation and restart, source immutability, parity with the existing search, and Build responsiveness during indexing under an 8 GiB process-tree cap.

## Reproduction

Build the standalone tool with `cargo build --locked --release --manifest-path scripts/bench-expanded-index/Cargo.toml`. Download the named corpus at the commit above and the two listed compressed Lichess broadcast PGNs. Use the DuckDB and Aix versions pinned in `scripts/prepare-database-tools.ps1`. Run the benchmark with Python and `zstd` on the PATH. The following example is for Linux.

```sh
python3 scripts/bench-expanded-index/run.py \
  --duckdb /path/to/duckdb --aix /path/to/aixchess.duckdb_extension \
  --database /path/to/Gigabase.duckdb --games 10235596 \
  --binary scripts/bench-expanded-index/target/release/chessora-expanded-index-bench \
  --named /path/to/chess-openings \
  /path/to/lichess_db_broadcast_2024-11.pgn.zst \
  /path/to/lichess_db_broadcast_2025-03.pgn.zst
```

The benchmark streams moves and deletes its temporary files on exit. The repository stores only aggregate measurements from the two corpora. Run `cargo test --locked --release --manifest-path scripts/bench-expanded-index/Cargo.toml` to check the standalone code.

| Input                           | SHA-256                                                            |
| ------------------------------- | ------------------------------------------------------------------ |
| Lumbra Gigabase DuckDB          | `982242d86f16e72eb6bbf5fdf4ec3dc969615fde765b18935df82b15ae8be91a` |
| Lichess broadcast November 2024 | `354d96760609711ce471c131339a3a999d83929cb790615be4d76fb00bd3a89d` |
| Lichess broadcast March 2025    | `840bdb7d640f82032f8373c86efcb69d0801c0d54cf3edf2152e4b8d25b8da87` |
