# Instant novelty detection

In **Databases**, select a reference database and choose **Build filter** under **Novelty filter**. The filter and the optional opening position index can coexist. A compatible opening index continues answering lookups with its existing data while the new filter builds or waits to resume.

The filter is shared by every repertoire that uses the reference database. It runs after the existing caches and opening index. When all checked blocks prove the exact position absent, Build can show its existing zero-game result without opening the V5 scan index. A possible hit, including a false positive, follows the exact search path. The proof applies to any outcome, date or player filter because it covers the complete database. Partial-position queries continue to use the ordinary search path.

## Construction and integrity

The builder replays searchable mainlines using the same move decoder and 41-byte position key as the existing indexes. It visits each custom starting position and every position through the last move, including repetitions, transpositions and terminal positions. Move counters are excluded from the key. Side to move, castling rights and legal en passant rights are retained.

The format stores a sequence of independently salted blocked Bloom filters. Each chunk covers a consecutive run of games and is sized using its distinct 64-bit hashes. A collision can add a possible match. Every inserted position still sets all its required bits. The production design budgets a nominal 0.1% aggregate false-positive rate across the estimated number of chunks, with an allowance for uneven block occupancy. Each query reads one 4 KiB page per chunk until it finds a possible match. The filter contains bitmaps and build metadata. The regular exact search supplies move statistics and game references.

Construction holds one bounded batch of up to 32 million hashes plus at most one saved game and one encoded chunk. It uses the existing SQLite database and writes the bitmap to the same disk where it will be published. Each durable checkpoint records the last completed game. A pause or process interruption can replay the current unfinished chunk. Cancel removes the filter work file. A successful build renames that file into place, so the work area needs no separate copy of the final bitmaps and no temporary file of position hashes. The worker checks free disk space and gives priority to foreground position searches and active Stockfish analysis. Opening index and novelty filter construction share one worker slot.

The application checks chunk integrity when resuming and before publication, and verifies the database identity again before finalizing. Queries check the completed header, expected size, file modification time, database and WAL stamps, the SQLite header, and the checksum of each page needed to prove absence. A read or validation failure falls back to the exact search. A changed database can be indexed again from Databases. File-format and source validation are independent of the opening and V5 indexes.

## Windows benchmark

The workflow installs v0.16.1 and the v0.16.2 candidate on disposable Windows runners. It uses hard links to share the same converted database, V5 scan index and 20-million-position opening index across the two sessions and verifies their hashes afterward. The 8 GiB memory limit applies to the application process tree. The host operating system and its disk cache run outside that limit.

The WebView harness measures time from entering a move to observing a changed board and visible Build statistics. It uses a new repertoire in each session and checks both the existing empty-result message and positive move counts. The separate rare-positive probes replay positions beyond the opening-index discovery depth from actual reference games. The test records a series of board moves while Stockfish runs and checks that a new repertoire can use the filter after a restart.

The layout comparison replays the same database once. For each game chunk it encodes standard and blocked Bloom bitmaps at nominal targets of 1%, 0.1% and 0.01%. It tests a million deterministic uniformly distributed hash probes and excludes any value actually found in the replay. This measures the bitmap layouts and their false positives. The native application run measures production construction, disk usage and visible latency separately. [Benchmark workflow](../.github/workflows/novelty-benchmark.yml)

### Native regression fixture

The 120-game fixture contained 2,328 visited positions. Both versions played 56 moves, including 16 with Stockfish active. The v0.16.1 baseline scanned on all 12 first visits with genuinely empty statistics. The candidate used the novelty filter on all 12 and matched the baseline outcomes. The median time to visible zero-game statistics was 48.7 ms on v0.16.1 and 50.0 ms on the candidate. The longest was 76.1 ms and 57.9 ms respectively. The candidate's median native search took 1.8 ms for these positions, so input handling and WebView rendering accounted for most of the visible time on this small database. After restart a new repertoire got a zero-game result from the same filter in 41.5 ms. [Windows fixture measurements](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/48978930634/artifacts/16618443863)

### Full Gigabase on Windows

The verified Lumbra Gigabase produced **10,235,596 games and 811,495,798 position visits**. Deduplication within each chunk yielded 608,159,633 hash entries across 26 chunks. The runner used Windows Server 2022 on an AMD EPYC 7763 with four logical CPUs, 16 GiB of host RAM and an 8 GiB application process-tree limit. The two versions used byte-identical SQLite data, V5 scan indexes and the same v0.16.1 20-million-position sidecar. All three file hashes matched their originals at the end. The benchmark prepared the database and opening index once before comparing searches.

| Production 0.1% blocked filter                        | Measured result |
| ----------------------------------------------------- | --------------: |
| Construction from existing SQLite                     |          5m 18s |
| Permanent filter file                                 |        1.57 GiB |
| Peak temporary work-file size                         |        1.57 GiB |
| Peak additional volume usage                          |        1.58 GiB |
| Peak app process-tree working set during construction |         634 MiB |
| Peak app job commit during construction               |         628 MiB |

The temporary file became the completed sidecar. The additional volume usage includes 1.9 MiB beyond the final file size. The separate database conversion and opening-index construction were benchmark preparation and are excluded from the filter time.

| Native test                                           | Chessora v0.16.1 | Chessora v0.16.2 candidate |
| ----------------------------------------------------- | ---------------: | -------------------------: |
| Median visible zero-game result, 12 first visits      |         864.6 ms |                    53.5 ms |
| Slowest visible zero-game result                      |       3,399.9 ms |                    77.8 ms |
| Zero-game results visible under 50 ms                 |          0 of 12 |                    4 of 12 |
| Median native zero-game search                        |         822.3 ms |                     2.4 ms |
| Foreground scans for zero-game results                |               12 |                          0 |
| Median visible time for direct opening-index hits     |          50.9 ms |                    45.5 ms |
| Median round trip for eight rare positive probes      |       2,021.7 ms |                 2,051.9 ms |
| Slowest rare positive round trip                      |       3,219.5 ms |                 3,227.1 ms |
| p95 board update across 56 moves                      |          31.8 ms |                    28.4 ms |
| p95 board update while Stockfish ran                  |          31.8 ms |                    28.2 ms |
| Peak process-tree working set during interactive play |          604 MiB |                    656 MiB |

The median Bloom check itself was 0.58 ms on proven-zero positions. The median time from entering the move to issuing the native request was 29.1 ms. Three requests also spent 27–31 ms between dispatch and the backend profile event even though their native searches took about 2 ms. The 50 ms target was met on four of twelve first visits. A new repertoire after restart displayed a proven-zero result in 36.0 ms. Zero-game probes were confirmed by the empty native statistics result as well as the visible Build message.

Six rare positive probes used the exact V5 scan and two used the existing opening index in both versions. All move and result counts matched. The Bloom check added 0.21–0.22 ms to those six fallback scans. The small end-to-end differences were in scan matching and read time. Median reported Stockfish throughput was 550,000 and 592,000 nodes per second respectively over the 33 logged samples in each run. These measurements describe this hosted runner and its disk cache. [Full Gigabase measurements](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/48978930634/artifacts/16623380285)

### Layout comparison

The comparison independently replayed all 10,235,596 games and checked one million absent hashes against each layout. Size includes the metadata and page checksums. Encoding timings measure bitmap population and integrity records after the shared replay and sort. Production disk writes and validation are included in the construction timing above.

| Nominal aggregate target | Standard measured | Blocked measured | Standard size | Blocked size | Standard encoding | Blocked encoding |
| -----------------------: | ----------------: | ---------------: | ------------: | -----------: | ----------------: | ---------------: |
|                       1% |           0.9974% |          0.7121% |      1.16 GiB |     1.22 GiB |           120.0 s |           78.7 s |
|                     0.1% |           0.0960% |          0.0801% |      1.50 GiB |     1.57 GiB |           172.2 s |           97.0 s |
|                    0.01% |           0.0102% |          0.0180% |      1.84 GiB |     1.93 GiB |           210.4 s |          118.4 s |

The candidate uses the blocked 0.1% design. It fit within 1.57 GiB, reached a measured 0.0801% false-positive rate and reads one page per chunk. The 0.01% blocked design used another 365 MiB and came in above its nominal target. Possible matches always go through the normal exact search. [Layout benchmark data](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/48978930634/artifacts/16623380285)
