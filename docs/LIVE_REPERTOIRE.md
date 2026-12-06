# Live repertoire exploration in Chessora v0.16.1

Build mode can use expanded opening indexes and predict likely continuations as the user plays through a fresh repertoire. Position search, repertoire coverage, and the board still use the same move and outcome counts, saved PGNs, and controls.

## Shared opening index

Select the reference database in **Databases → Opening position index**, choose a position capacity, and select **Generate index**. The 1-million tier retains the v0.16.0 discovery sample. The 5-, 10-, and 20-million tiers discover opening positions across the complete selected database through ply 60. Positions are ranked by the number of distinct games, then by the earliest ply and the exact position key. Candidate selection uses disk shards. Counting uses a compact table of key indices and verifies the full key at lookup. It replays the complete database to count the first eligible continuation in each game, including later transpositions and terminal positions.

An existing v0.16.0 sidecar continues to serve searches after the update. It stays available until the user generates a replacement index and construction succeeds. The count checkpoint can resume with the same database, depth and tier. Discovery resumes by replaying the database if it stopped before saving the chosen keys. An atomic replacement publishes the completed sidecar. Successful builds remove the discovery workspace and count checkpoint and retain a small coordination lock file. Existing SQLite games and the compatible V5 scan index are reused, so a compatible Gigabase already on disk needs no download or conversion. A changed database fingerprint invalidates derived statistics.

For Gigabase, the disk estimate is about 27 GiB. The estimate includes uncompressed discovery records before aggregation and is purposely conservative. The app checks actual disk space, checks available memory against the selected capacity, and stops on a failed integrity check. The builder uses one worker below normal Windows priority. It yields to foreground searches and active engine analysis at its progress checkpoints.

## While playing a repertoire

Build first looks up the position being displayed. Exact results from a completed Build search or coverage calculation are retained automatically in the application cache. This includes verified zero results. The saved keys incorporate the database fingerprint, position, and relevant filters and can be reused across repertoires and restarts. The learned table retains up to 32,768 positions in a separate bounded SQLite cache. One low-priority writer drains a 128-item queue. Live lookups return before the disk write commits. Canceled calculations can finish on a later visit or a saved branch's coverage calculation. Positions already in the shared opening index use that index directly.

After the displayed answer settles, Build looks up to two likely immediate moves in the existing caches and shared index. It can look one more ply ahead when the top first reply is already available and the combined frequency is high enough. After roughly 900 ms of idle time, a likely missing position may get one speculative scan. The scan has a 2.2-second budget, uses the existing scan index and shares the search permit with normal searches. Foreground searches can preempt it. Active Stockfish, a shared index build, or another scan prevents it from starting. An aborted or incomplete scan never publishes a result. An unpredictable miss remains an ordinary exact search.

## Benchmark design

The Windows harness creates an empty repertoire through the application, then plays 45 legal moves on the board across a Ruy Lopez, a Najdorf and a rare flank variation. The same input sequence and dwell times run on the released v0.16.0 and the v0.16.1 candidate. The rare variation is played with Stockfish running. The harness records the time from mouse input to the expected board and visible Build statistics, plus native search sources, resident memory and CPU. A source-identity check verifies the two apps use byte-identical SQLite games and V5 scan data. It compares exact statistical results on sampled positions and checks the persisted index after restart. Each Windows application process tree has an 8 GiB Job Object memory limit.

Run the benchmark with **Native live repertoire benchmark**. It tests a small controlled database and the full 10,235,596-game Gigabase independently. It builds the 5-million sidecar for the live comparison and checks 10- and 20-million builds in the same test. The workflow uploads measurements only. [Windows benchmark workflow](../.github/workflows/live-repertoire-benchmark.yml)

### Discovery coverage on the manually played lines

A separate read-only Gigabase replay found 43 of the 44 unique positions in the benchmark lines. The remaining position is a valid board with zero matching games. The estimated cutoffs from two discovery shards produced the same hit counts for these positions.

| Capacity and discovery     | Estimated shared hits on the 44 positions |
| -------------------------- | ----------------------------------------: |
| 1 million, v0.16.0 sample  |                                        32 |
| 5 million, full discovery  |                                        40 |
| 10 million, full discovery |                                        41 |
| 20 million, full discovery |                                        43 |

These counts isolate shared discovery. Native measurements separately include the time to visible statistics, foreground scan fallbacks, prefetch and cache reuse. [Discovery benchmark method](EXPANDED_OPENING_INDEX.md)

The Linux smoke test used 4,000 actual Gigabase games. Each capacity retained the same 181,861 eligible keys on that sample. A v0.16.0-format sidecar was reopened with its original bytes intact. The standalone database tests passed, including checkpoint resumption, cross-shard ranking and persistence of verified zero results.

### Native Windows regression fixture

The corrected candidate passed 46 frontend and 45 Rust tests. The 120-game fixture used four logical CPUs on an AMD EPYC 9V74 runner and the 8 GiB application process-tree limit.

| 45 moves entered from scratch  | Chessora v0.16.0 | Chessora v0.16.1 candidate |
| ------------------------------ | ---------------: | -------------------------: |
| Median visible statistics      |          35.3 ms |                    35.4 ms |
| p95 visible statistics         |          55.5 ms |                    46.4 ms |
| Worst visible statistics       |         413.5 ms |                    53.0 ms |
| Statistics visible under 50 ms |               39 |                         44 |
| p95 board update               |          24.2 ms |                    19.7 ms |
| Worst board update             |         368.3 ms |                    31.3 ms |
| Peak process-tree working set  |          702 MiB |                    691 MiB |

The candidate served 41 first visits from memory after a prior prefetch. The deliberate speculative miss during Stockfish never opened a scan. The exact count comparisons passed. A separate repertoire created after restart reused the verified zero result and displayed it in 35.4 ms. All capacities completed on the fixture. The first candidate had stalled on synchronous SQLite writes, including 1.57 s on one memory hit. The corrected native run had a maximum backend response of 3.18 ms. [Corrected native measurements](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/47586372667/artifacts/15960848517)

### Full Gigabase capacity measurements

Both full runs used Windows Server 2022 runners with four logical CPUs, 16 GiB host RAM, and an 8 GiB application process-tree limit. The first runner used an AMD EPYC 9V45 and the corrected run used an AMD EPYC 9V74. Each tier counted all **10,235,596 games** and reached its full rated capacity. Both SQLite copies and both V5 scan indexes matched their initial hashes at the end. The build times exclude the conversion used to prepare the two identical benchmark copies. Existing compatible Gigabase installations can reuse their SQLite and V5 files.

| 60-ply tier | Index build, first and corrected runs | Final sidecar | Peak extra disk, corrected run | Peak process-tree working set, corrected run |
| ----------: | ------------------------------------: | ------------: | -----------------------------: | -------------------------------------------: |
|   1 million |                      5m 42s to 5m 45s |       105 MiB |                        179 MiB |                                      424 MiB |
|   5 million |                    23m 23s to 27m 16s |       552 MiB |                      17.49 GiB |                                      448 MiB |
|  10 million |                    28m 15s to 32m 52s |       984 MiB |                      17.49 GiB |                                      762 MiB |
|  20 million |                    35m 26s to 40m 54s |      1.72 GiB |                      17.49 GiB |                                    1,320 MiB |

The first native run used the same index builder. [First full Gigabase measurements](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/47584315304/artifacts/15963694729)

### Live construction on the full Gigabase

The final run compared the released v0.16.0 1-million tier with the corrected candidate's 5-million tier. Sampled visible move statistics and exact counts agreed. CPU time is the total across each scripted construction session and excludes index generation.

| 45 moves entered from scratch               | Chessora v0.16.0 | Chessora v0.16.1 candidate |
| ------------------------------------------- | ---------------: | -------------------------: |
| Median visible statistics                   |          54.2 ms |                    49.6 ms |
| p95 visible statistics                      |       1,409.1 ms |                   718.8 ms |
| Worst visible statistics                    |       2,316.5 ms |                 3,256.0 ms |
| Statistics visible under 50 ms              |               17 |                         24 |
| Median board update                         |          15.6 ms |                    16.7 ms |
| p95 board update                            |          27.0 ms |                    30.0 ms |
| Worst board update                          |          34.0 ms |                    48.5 ms |
| p95 board update with Stockfish, five moves |          19.8 ms |                    20.5 ms |
| Foreground V5 scans                         |               12 |                          4 |
| Peak process-tree working set               |          601 MiB |                    638 MiB |
| Peak process-tree committed memory          |          688 MiB |                    534 MiB |
| Total CPU time                              |           53.0 s |                     27.5 s |

The candidate served 32 first visits from memory after an earlier prefetch. Of 104 cache-only requests, 102 returned a result from memory or the opening index. The test deliberately requested one speculative scan during Stockfish analysis and the backend declined it. No speculative database scans or sample-game searches ran during the test. A new repertoire after restart reused a verified zero result from the persistent cache. It took 36.1 ms in the backend and 73.9 ms to appear in Build.

The 10- and 20-million tiers completed native index generation. Their expected coverage on these lines comes from the separate discovery replay. [Final full Gigabase measurements](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/47586372667/artifacts/15966246378)

### Remaining rare-position delays

The largest delay occurred after `axb5` at ply 19 of the Ruy Lopez. The candidate spent 2,286 ms reading the existing V5 scan index for this miss, compared with 346 ms for the same position on v0.16.0. Matching took 931 ms and 925 ms respectively. The candidate waited 0.02 ms for a search permit. A rare first visit can still take several seconds. To isolate the read variance, repeat this position and other reproducible misses with cold and warm filesystem caches and record V5 read time, disk activity, matching time and input-to-display time on the same Windows machine. A finished exact result is available to later visits through the persistent cache.
