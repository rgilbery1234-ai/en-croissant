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
