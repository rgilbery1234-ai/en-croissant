# Alternative move training

Open a repertoire and right-click one of your saved moves in the notation. You can also focus the move and press Shift+F10. Choose **Primary repertoire move**, **Trainable alternative**, or **Study-only variation**. The first saved reply is the default primary if it has no classification and you have picked no other primary. Other imported replies are study-only until you approve them. Choosing a new primary changes the former primary to study-only and leaves the move order, variations and notes in place.

In **Practice → Train**, choose a training mode.

| Mode                               | What it reviews                                                                                                                                                                     |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Classic (alternative training off) | The original position trainer and its existing FSRS deck. This is the default.                                                                                                      |
| Primary moves only                 | Due primary moves in the current chapter.                                                                                                                                           |
| Accept any approved alternative    | One prompt per due position. Any approved reply counts, and the rating applies to the reply you play.                                                                               |
| Train all approved alternatives    | Every approved move in the current chapter, including moves due later. When there is a pending review immediately after a saved opponent reply, training continues along that line. |
| Smart review                       | Due moves, ordered by FSRS difficulty, with alternatives preferred when difficulty ties.                                                                                            |

Choose **Practise this alternative** from the move menu to review that specific move on demand. The selected training mode stays in effect after the review. Sessions use the active chapter and start from its marked position, or the beginning if it has no marker. A study-only branch stays out of the session until a move leading into it is approved. An explicitly approved move in that branch is still available on demand.

Each approved response has an independent FSRS schedule within the repertoire file. The schedule is shared across matching positions and moves in its chapters. Position identity includes the side to move, castling rights and legal en passant rights. Review starts at a real occurrence of the position and continues along a saved move path. Moving to another chapter ends an active session. Edits that affect its training pool also end the session.

A move can start with its matching Classic card, including prior FSRS progress. Chessora keeps the original Classic deck and review log. After a move has been reviewed in the optional trainer, it uses its own schedule there. Reviewing one reply leaves the schedules of the other replies at that position intact.

## Backups

Chessora saves classifications in PGN comments as `[%chessora_training primary]`, `[%chessora_training alternative]`, or `[%chessora_training study]`. Keep **Extra markups** enabled when exporting PGN for backup or transfer, and preserve the matching `.info` sidecar to keep the file's repertoire type. Other PGN editors may display these tags as text or remove them when saving.

Review schedules and preferences are stored in the Chessora application profile. Restore that profile as well to recover review progress. Schedules are keyed by the repertoire file's path, so use the original path when restoring a backup.
