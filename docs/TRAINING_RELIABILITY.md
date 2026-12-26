# Training Reliability & Review

Chessora v0.16.13 starts from Stable v0.16.12. This branch changes the line trainer and its presentation. It uses the same workspace, board and PGN format.

## What looked like a reset

Changing the Explorer scope explicitly saved “Beginning of repertoire,” replacing the marked-start preference. A full line and a drill starting partway through it have separate schedule IDs. Changing the start therefore showed a different set of cards. Scoping a merged group could also hide the move order that owned its schedule. At launch, the session counter started at zero independently of deck progress. The previous All implementation counted both due and non-due lines but still inherited the normal session limit. Starting and stopping did not delete IndexedDB cards or reviews.

Scope changes now preserve the start preference. Native Windows verification also exposed a quick-restart case where the committed line checkpoint survived but WebView local storage had lost its latest preference write. The trainer now commits starting options and branch preferences to its existing IndexedDB store, while retaining compatibility with local settings from earlier releases. If a mark is missing or invalid, the trainer explains the issue and waits for a new mark or an explicit starting-point selection. A scoped move order can use its equivalent line’s existing schedule without altering the recorded PGN path. The All queue includes all eligible lines, and session progress, repertoire progress and saved-session status are shown separately.

## Reset and review

Reset lines confirms how many line identities have a schedule or review record in the selected branch or repertoire file. A branch reset includes partial drills on that path and their shared schedules when merging is enabled. A file reset includes every chapter and training colour in that file. The reset commits deletion and its recovery archive in one IndexedDB transaction. The archive contains the prior cards and every affected review in the existing `cards` store under the scope `["line-reset-backups", absoluteRepertoirePath]`. This scope is outside the active deck namespace and can be read with IndexedDB profile tooling. The Classic store, Explorer preferences and PGN files are unaffected.

After a line ends, review controls use the ordinary navigation keys and operate on the trainer’s display cursor. The correction is last in a strict-failure review. Reviewing never navigates or edits the source tree, starts an opponent timer, or records a grade.

## Session recovery

The trainer saves a checkpoint before starting, at a deliberate stop and in the same transaction as each recorded review. The checkpoint contains only line IDs, starting and branch move sequences, the queue, reviewed and missed IDs, elapsed time and session settings. On restart, an interrupted attempt starts from the beginning of that line. A completed review advances the saved checkpoint atomically, so resuming never grades it a second time. If a saved path or its endpoint has changed, Resume rejects the old queue and Start new session remains available.

The completion screen shows reviewed lines, missed lines and elapsed time. Review missed lines uses the original line order, scope, starting point and training settings. It makes a new practice session without clearing the completed session’s reviews.

## Verification

All 110 automated tests and the Windows lint and build checks passed. Native WebView2 verification used a small annotated PGN under an 8 GiB Windows Job Object cap. It verified the preference and session across a normal relaunch, navigated the correction and completed line using the keyboard and move controls, repeated All without changing the saved reviews, practised only the missed line, and archived both reviews through separate branch and file resets. The PGN bytes and Classic deck were unchanged. Peak process-tree committed memory was 310 MiB for this targeted fixture. [Windows verification](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/52004756022)
