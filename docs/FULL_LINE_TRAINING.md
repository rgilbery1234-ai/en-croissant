# Chessora v0.16.8 · Full Line Training

This is a feature branch based on signed Stable v0.16.7. It does not publish an update.

## Practise a variation

Open a repertoire chapter and choose **Practice → Train**. Choose **Positions** for Classic practice or **Lines** for line practice. For the current scope controls and default merging of transposed move orders, see [Training refinement](TRAINING_REFINEMENT.md).

1. For a French Defence example, navigate to **1.e4 e6 2.d4 d5 3.Nc3 Bb4** and select **Current board position** in Lines. You can also choose the beginning of the game (including a custom FEN) or the marked start. If there is no marker, the marked option uses the beginning.
2. **Start Line Practice** draws from due and unseen lines. **All** beside it includes eligible lines with future due dates. Both buttons respect the length set in **Line options**.
3. Play your colour. The opponent follows the saved variation after the chosen delay. The notation pane shows only moves played since the starting point. **Stop** returns you to the original study position.
4. Rate an unassisted completion using **Again**, **Hard**, **Good** or **Easy** (keys 1–4). The displayed intervals come from the FSRS choices that will actually be saved. The next line starts at the chosen position.
5. In **Strict** mode a wrong move immediately records Again. Retry repeats the exact line without using up another slot in the session. Each attempt counts toward accuracy. In **Learning** mode you can correct your play and finish. Mistakes and the use of **Tip** or **Solution** limit a completed attempt to Again. Stopping before a line ends leaves it unrated unless Strict has already recorded a failure.

**Show all lines** temporarily replaces the notation tree with a paged list. Click a line to return to its last move in the original tree, or select **Practise** for one targeted attempt. **Tree notation** restores normal notation. Automatic queues and progress use the first saved response at your turns, just like Classic. Other variations can be drilled explicitly from the list and are labelled **Manual only**. Their individual dates and reviews remain available in the list and **Show line logs**. No classification tags are added to the PGN.

## Selection and scheduling

- **Uniform** chooses equally among the remaining opponent moves at each fork. A branch with many later variations gets no extra weight.
- **Database frequency** uses available game counts for those saved replies from the local reference database. A missing or busy database or a fork with no matching counts uses uniform selection. Statistics warm in the background through the existing speculative search path. Up to 32 cached fork lookups and two bounded speculative misses run serially for the selected pool. No sample games are requested. The first selection may use uniform weights before the statistics arrive.
- **Adaptive** prioritizes due and previously failed lines, with extra weight for overdue and frequently missed lines.
- **Sequential** follows PGN order. Sessions draw without replacement. The optional limit is 5, 10, 20 or all eligible lines.

The line controller holds a cursor over saved nodes. Each accepted input advances it once. The regular board receives the next node directly. No PGN move is appended, no extra board is created and no animation parameter changes. On cancellation or a chapter change, stale timer and input callbacks lose their active session.

From a marked or current start, equivalent positions can supply saved continuations. In case of conflicting answers to the same visible prompt, the selected occurrence takes priority. The trainer never switches paths in the middle of an attempt. Repetitions follow the original finite PGN path. A line with no response for the trainee is skipped.

## Saved progress

Line cards and review logs use the separate WebView2 IndexedDB database `chessora-line-practice` in the Chessora profile. Each rating writes both in one transaction. The key includes the repertoire file path, chapter number, training side, normalized starting FEN, full saved UCI sequence and offset where practice starts. A drill from move four does not advance the schedule for recalling the opening from move one. Changing comments, arrows or variation order keeps unchanged schedules. Removed paths are retained so restoring an identical path recovers its history.

The position deck, its backup and archive, and its reset action are independent. A PGN export does not include the line reviews. Keep the application profile when backing up progress. Renaming a file or renumbering its chapters changes the scope. A different scope does not automatically inherit the previous schedules.

## Verification

Run `pnpm test` and `pnpm lint:ci`. The feature-only Windows workflow builds an unsigned Tauri test executable with no installer and runs `scripts/test-transpositions-windows.mjs` with the `0.16.8` argument. It calls `scripts/test-line-training-windows.mjs` and uses a Windows Job Object with an 8 GiB process-tree commit limit, the existing 360-variation generator and a ten-game reference fixture. Its artifact contains screenshots, frame samples, the native check report and memory samples. No Stable signing credentials or production updater changes are involved.

### Native Windows screenshots

The [Windows run for a824ec15](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/51585440380) captured these images from the running Tauri app. All board input used the runner's 800 × 631 window. For the wider screenshots only, the test temporarily expanded the WebView2 viewport to 1664 × 1080.

| View                         | Desktop                                                                 | Small window                                                                        |
| ---------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Practice with 360 variations | [Positions and Lines](screenshots/line-training-0168/00-practice.png)   | [Scrollable practice panel](screenshots/line-training-0168/00-practice-compact.png) |
| Read-only list               | [Saved paths](screenshots/line-training-0168/01-lines.png)              | [Wrapped notation](screenshots/line-training-0168/01-lines-compact.png)             |
| During a line                | [Only moves played](screenshots/line-training-0168/02-practising.png)   | [Tip, Solution and Stop](screenshots/line-training-0168/02-practising-compact.png)  |
| Wrong move in the Winawer    | [Strict feedback](screenshots/line-training-0168/03-strict.png)         | [Retry or continue](screenshots/line-training-0168/03-strict-compact.png)           |
| Successful retry             | [FSRS intervals](screenshots/line-training-0168/04-rating.png)          | [Four ratings](screenshots/line-training-0168/04-rating-compact.png)                |
| Review history               | [Two Winawer continuations](screenshots/line-training-0168/05-logs.png) | [Recorded mistake](screenshots/line-training-0168/05-logs-compact.png)              |

### Test findings

All 79 tests passed on Windows, including 17 new line tests. The Windows Server 2022 runner exposed four logical CPUs on an AMD EPYC 9V45 and about 16 GiB of host memory. The 8 GiB limit applied to total committed memory in the Chessora process tree. The run above measured 605 MiB peak sampled aggregate working set and 413 MiB peak job commit. Both measurements include WebView2. The aggregate working set can count shared pages multiple times.

- The 360-variation PGN contained 2,181 notation moves and 904 Classic cards. The test navigated the tree, switched variations, played a line with clicks and a drag, stopped, returned to the original study position and compared the PGN and position deck with the originals. Its 13 automatically eligible lines reflect the first-response rule. The viewer also lists manual paths.
- The test recorded 120 animation frames around **1.e4 e5**. Each pawn changed its logical square once and moved through 15 distinct CSS positions in one direction. The board stayed mounted and the median interval between samples was 16 ms. This checks the sampled exchange on the runner. It cannot establish perceived smoothness on every device.
- The Winawer test covered both current and marked starts, strict failure, retry, two different continuations, a keyboard rating, a button rating, independent histories, tips, solutions and inclusion of future reviews with **All**. The Caro-Kann test covered Black, stopping during a delayed reply and correcting a mistake in Learning mode.
- Classic retained two historical reviews and an archived transposed schedule. A new Classic review and Full Repertoire practice both passed. Against the ten-game reference, White coverage was 60% with c5 as both gaps, and Black coverage was 100% with the transposed e6 reply. Line weighting used the cached prefetch path with zero scanned rows. No Gigabase benchmark or opening index or Bloom filter rebuild was performed.

### Full restart check

The [final Windows run at bea8e235](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/51586731510) added a second invocation with `--relaunch` using the same test profile. Application code was identical to the screenshot run. The first process exited and the new process reopened the marked Winawer drill. All three line cards and all four reviews matched the original saved data, including the exact FSRS timestamps. The interface showed both Winawer lines as previously reviewed and displayed the recorded mistake.

This run used four logical CPUs on an AMD EPYC 9V74 with the same 8 GiB job limit. The first process tree peaked at 706 MiB sampled working set and 515 MiB committed. The second peaked at 477 MiB and 313 MiB respectively. All 79 tests and the native checks passed. The 121 animation samples again showed one logical move per pawn, with 15 distinct positions for the player and 14 for the opponent. The [test artifact](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/51586731510/artifacts/17768632084) contains the two reports and memory samples, frame observations and screenshots while GitHub retains it.
