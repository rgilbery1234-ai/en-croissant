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
