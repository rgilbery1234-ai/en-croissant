# Training refinement in Chessora 0.16.11

## Practice views and Explorer scope

The **Positions** view contains the existing Classic FSRS controls and full-position practice. The **Lines** view contains line progress, accuracy, the starting position, line practice, line reviews and line options. Both use the original Practice panel and board.

In Explorer, use a group's or variation's actions menu and choose **Set Lines training scope** to update Lines without starting a session. **Train this branch**, **Review due lines in this branch** and **Train this line** select the same scope and start the requested session. Clicking an Explorer row or navigating on the board is ordinary study. The selected scope stays in place.

The breadcrumb lets you select a saved ancestor. **Entire repertoire** clears the branch in one click and restores all eligible lines for the open repertoire chapter. For PGNs with several chapters, selecting a branch in another chapter opens that chapter and uses its existing line deck. Branch settings are stored by repertoire file, chapter and training colour. The move sequence identifies the branch if siblings are reordered. Selecting a scope starts from the chapter root by default. To drill a shorter sequence, explicitly choose the current board position or a marked position.

## Merge transposed lines

**Line options → Merge transposed lines** is enabled by default. Eligible move orders can share one queue entry if they start at the same normalized position and ply, preserve the trainee's ordered decisions, contain the same opponent moves and reach the same playable suffix. Existing position normalization accounts for castling, turn and legal en passant rights. The test is intentionally conservative. Reaching the same final position is insufficient, and different starting offsets or trainee decisions retain independent entries.

If several move orders already have FSRS progress, the most recently reviewed eligible order represents the group. All original schedules and reviews remain in the line training database under their original IDs. **Show all lines** lets you expand merged orders and study or practise them individually. Turn merging off to expose the original queues and due counts. Selecting a narrower branch reuses the valid saved schedule in that branch. Grouping changes neither the PGN nor the Classic position deck.

## Verification

The targeted workflow exercises the two Practice views, White and Black transpositions, progress and queue counts, Explorer selection, annotated PGNs and restart persistence on the native Windows app. It runs with an 8 GiB Windows Job Object memory limit. Test fixtures are generated without a reference database.

All 101 automated tests and the lint, type and formatting checks passed. The [Windows workflow for b05c2763](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/51700056779) ran the checksum-verified v0.16.10 baseline and the v0.16.11 test executable.

- The White fixture went from two eligible lines to one. Turning merging off restored both due cards. The Black fixture also produced one eligible line and successfully started Line Practice.
- Explicit group and variation selection changed the Lines scope. Studying another variation moved the board and preserved the selected scope. **Entire repertoire** restored the full chapter pool.
- Normal application restart preserved the selected branch, the merge preference, both original schedule IDs and both review records. The 360-variation PGN and the annotated transposition fixture matched their original file contents after the checks.
- The candidate's process tree peaked at 454 MiB committed and 652 MiB sampled aggregate working set. The Windows runner had four logical CPUs and approximately 16 GiB physical RAM. The enforced cap was 8 GiB of committed memory for the Chessora job. The aggregate working-set figure can include shared pages counted by more than one process.

### Native Windows screenshots

- [Before · v0.16.10 combined Practice panel](screenshots/training-refinement-01611/01-before-combined.png)
- [After · Lines](screenshots/training-refinement-01611/02-after-lines.png)
- [After · Positions](screenshots/training-refinement-01611/03-after-positions.png)
- [After · Expandable transposed move orders](screenshots/training-refinement-01611/04-alternative-move-orders.png)
- [After · Shared Explorer scope at a 960 × 850 viewport](screenshots/training-refinement-01611/05-explorer-scope.png)
