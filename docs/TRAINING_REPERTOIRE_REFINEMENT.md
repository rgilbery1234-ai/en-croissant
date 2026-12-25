# Chessora v0.16.12 · Training and Repertoire Refinement

## Practice

**Positions** retains Classic and Full Repertoire Practice. In **Lines**, expand **Repertoire Explorer** to study or select an opening. The target icon selects a training scope. The name studies the saved position. The row menu retains both actions, individual and branch practice, due reviews, and transposition lookup. **Entire repertoire** restores the open chapter's whole line pool.

**Options** holds the starting position, opponent selection, sequential practice, merging, mistake policy, session length and opponent delay. Start, All, the line viewer and review logs remain available from the Lines panel. During a session the Explorer closes, and the prompt, feedback, rating controls and Stop share the session card. The lower panel shows Tree Notation during setup, independent of the inline Explorer. An active drill continues to conceal unplayed notation.

## Explorer

Simplified mode promotes named openings through generic move forks. Detailed mode keeps the existing move hierarchy. Both use the original source positions. Custom names stay attached to their positions. Search still queries opening names, ECO codes, moves and comments. The Search filters popover holds the existing status filters, chapter or file scope, and alternate views.

Pinned entries are the existing bookmarks in their saved order. The Pinned section remembers its expansion preference without migrating bookmark IDs or making copies of the PGN. It shows bookmarks for the loaded chapter or the search scope selected in Explorer.

## Responsiveness

A 40-step Chromium component profile over the generated 360-variation PGN found a 15.2 ms p95 render duration in the Practice subtree with Explorer open and 6.3 ms with it closed. The follow-up run after narrowing Explorer's subscription to its visible row measured 5.7 ms open and 3.4 ms closed. These are two development-mode samples, affected by browser warm-up and runner load. They helped locate avoidable renders while navigating within a collapsed branch. Neither profile observed a board remount. Chessground, move animation configuration, navigation handlers and the database backend remain from v0.16.11.

The historical [v0.16.3 large PGN benchmark](benchmarks/large-pgn-navigation.md) used the same deterministic 360-variation repertoire generator and a longer input trace. It reported 23.3 / 34.7 ms median / p95 in study and 24.9 / 43.3 ms with Stockfish. Use those results as historical context. The current native comparison uses the signed v0.16.11 baseline and a shorter input trace that specifically varies the Explorer state.

## Windows comparison

The [native Windows run](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/51801720211) used WebView2 on Windows Server 2022 with four logical processors and about 16 GiB of host RAM. An 8 GiB Job Object commit limit applied to each Chessora process tree. The signed v0.16.11 baseline and the unsigned v0.16.12 executable ran on separate hosted VMs. Tests used the annotated 360-variation repertoire and a one-game reference fixture. The baseline used an AMD EPYC 9V45 and the candidate an AMD EPYC 7763. The Stockfish trial ran a one-thread engine with a 32 MiB hash.

Each large-fixture trial sent sixteen arrow events. The small trial sent six. Input latency is measured from the key event to the first sampled frame with the expected piece placement. Frame gaps are between WebView2 animation callbacks.

| Case                            | v0.16.11 input p50 / p95 | v0.16.12 input p50 / p95 | v0.16.11 frame p95 / max | v0.16.12 frame p95 / max |
| ------------------------------- | -----------------------: | -----------------------: | -----------------------: | -----------------------: |
| small, Explorer closed          |           22.1 / 29.6 ms |           25.4 / 28.5 ms |           15.7 / 15.7 ms |           15.7 / 15.8 ms |
| large, Explorer closed          |             22.6 / 36 ms |           23.3 / 29.7 ms |           15.7 / 31.2 ms |           15.7 / 31.2 ms |
| large, Explorer open            |           22.7 / 30.4 ms |           19.4 / 26.5 ms |           15.7 / 15.7 ms |           15.7 / 15.7 ms |
| large, Explorer open, Stockfish |           22.5 / 30.5 ms |           20.1 / 28.1 ms |           15.7 / 15.7 ms |           15.7 / 31.3 ms |

The candidate's additional 360-variation study trial with the Analysis tab open recorded 22.1 / 30.1 ms input median / p95. Both apps reached the expected positions, showed active piece animations and retained a single board instance throughout the samples. No duplicate piece squares were observed. Some candidate frame gaps reached 31.3 ms, so these samples do not establish consistent 60 FPS on individual PCs.

Peak process-tree commit was 738 MiB on each version. Peak sampled aggregate working set was 964 and 953 MiB respectively. These are peaks over each whole test, which also opened the training and database fixtures. Shared WebView2 pages can appear in more than one working set.

The Windows test opened Classic and Full Repertoire Practice, rated a Classic response, then recorded a strict line miss, retry and successful rating with sequential practice selected. It compared annotated PGN bytes and line review records, exercised both Explorer hierarchy modes, and used pinned Black repertoire entries for both study and scope selection. The transposition fixture reported one eligible line with merging on and two with it off. A normal restart restored the selected scope, both pins, Explorer preferences, Classic FSRS history and line FSRS history. Raw response and memory measurements are included in the workflow's artifacts. The 103 automated tests, type checks, lint and production frontend build passed.

## Before and after

| View                              | v0.16.11                                                                      | v0.16.12                                                                    |
| --------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Positions                         | [Before](screenshots/training-repertoire-01612/before/01-positions.png)       | [After](screenshots/training-repertoire-01612/after/01-positions.png)       |
| Lines with Explorer collapsed     | [Before](screenshots/training-repertoire-01612/before/02-lines-collapsed.png) | [After](screenshots/training-repertoire-01612/after/02-lines-collapsed.png) |
| Opening hierarchy                 | [Before](screenshots/training-repertoire-01612/before/03-hierarchy.png)       | [After](screenshots/training-repertoire-01612/after/03-hierarchy.png)       |
| Bookmarks and pins at 960 × 850   | [Before](screenshots/training-repertoire-01612/before/04-pinned-compact.png)  | [After](screenshots/training-repertoire-01612/after/04-pinned-compact.png)  |
| Line Options                      | [Before](screenshots/training-repertoire-01612/before/05-options.png)         | [After](screenshots/training-repertoire-01612/after/05-options.png)         |
| Active training                   | [Before](screenshots/training-repertoire-01612/before/06-active.png)          | [After](screenshots/training-repertoire-01612/after/06-active.png)          |
| Incorrect move feedback           | [Before](screenshots/training-repertoire-01612/before/07-incorrect.png)       | [After](screenshots/training-repertoire-01612/after/07-incorrect.png)       |
| Successful completion and ratings | [Before](screenshots/training-repertoire-01612/before/08-rating.png)          | [After](screenshots/training-repertoire-01612/after/08-rating.png)          |

## Final visual polish

The Lines panel now uses the Positions trainer's spacing and primary button styling. Progress and the practice controls sit above the Explorer disclosure, so the list expands below Start and All. The inline Explorer drops its outer border, keeps a compact scrollable list, and adds a move label only to same-name pins. Active line training shows the prompt, feedback, controls and progress. Correct, Incorrect, Accuracy and Streak are omitted from the session display. FSRS review records still appear in the line logs.

| View                                  | 1920 × 1080                                                                    | 1366 × 768                                                                   |
| ------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Lines, Explorer collapsed             | [Full HD](screenshots/training-repertoire-01612/polish/lines-1920x1080.png)    | [Laptop](screenshots/training-repertoire-01612/polish/lines-1366x768.png)    |
| Explorer expanded with same-name pins | [Full HD](screenshots/training-repertoire-01612/polish/explorer-1920x1080.png) | [Laptop](screenshots/training-repertoire-01612/polish/explorer-1366x768.png) |
| Active Line Training                  | [Full HD](screenshots/training-repertoire-01612/polish/active-1920x1080.png)   | [Laptop](screenshots/training-repertoire-01612/polish/active-1366x768.png)   |

The [targeted Windows UI run](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/51808870571) verified that Start and All were visible with Explorer expanded at both viewport sizes. It distinguished the two Exchange pins by their moves, then confirmed that studying the pinned line preserved the selected scope. Active Line Training omitted the session score row and recorded both the failed attempt and the successful retry. All 103 automated tests passed. The earlier 360-variation and Stockfish benchmark remains the performance reference.

## Dedicated line sessions

Active practice gives the opening and current prompt separate places. The opening lookup uses only positions already reached, including the path to a marked starting point. The Moves Played pane lists the current attempt as numbered turns. Session progress counts lines advanced in the session and stays in a fixed row with Stop in the header. Tip and Solution are still available on the trainee's turn. The rating buttons retain the existing FSRS intervals and review behavior.

The stronger Start button, clearer progress track, slightly taller Explorer rows and restrained scope highlight share the existing Positions palette. Explorer expansion and prompt changes use short opacity transitions. Reduced-motion preferences disable those effects. The collapsed Explorer takes only its disclosure row. The saved board and notation split stays as configured, including when the Explorer opens or closes.

All 105 automated tests passed. At both resolutions, a focused native Windows test confirmed that the opening label followed the moves played, the board stayed mounted, and Stop, action controls and progress held their positions across a miss, retry, rating and next line. Both review records were saved and the annotated PGN was byte-for-byte unchanged. The test ran under an 8 GiB process-tree limit and peaked at 327 MiB of committed memory. The earlier 360-variation and Stockfish benchmark remains the performance reference. [Windows test run](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/51812384933)

| View                      | 1920 × 1080                                                                     | 1366 × 768                                                                    |
| ------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Lines, Explorer collapsed | [Full HD](screenshots/training-repertoire-01612/session/lines-1920x1080.png)    | [Laptop](screenshots/training-repertoire-01612/session/lines-1366x768.png)    |
| Explorer expanded         | [Full HD](screenshots/training-repertoire-01612/session/explorer-1920x1080.png) | [Laptop](screenshots/training-repertoire-01612/session/explorer-1366x768.png) |
| Active training           | [Full HD](screenshots/training-repertoire-01612/session/active-1920x1080.png)   | [Laptop](screenshots/training-repertoire-01612/session/active-1366x768.png)   |
| Retry                     | [Full HD](screenshots/training-repertoire-01612/session/retry-1920x1080.png)    | [Laptop](screenshots/training-repertoire-01612/session/retry-1366x768.png)    |
| Completion and rating     | [Full HD](screenshots/training-repertoire-01612/session/rating-1920x1080.png)   | [Laptop](screenshots/training-repertoire-01612/session/rating-1366x768.png)   |
| Progress on the next line | [Full HD](screenshots/training-repertoire-01612/session/progress-1920x1080.png) | [Laptop](screenshots/training-repertoire-01612/session/progress-1366x768.png) |
