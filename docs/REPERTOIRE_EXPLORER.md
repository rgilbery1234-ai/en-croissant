# Repertoire Explorer in Chessora v0.16.9

Open a repertoire and choose **Repertoire Explorer** from the notation header. The complete line view also has an Explorer button. **Ctrl+F** opens or focuses repertoire search when it is available and the shortcut has no conflict. Use **Tree notation** to return to the original notation view.

## Browse and search

- Expand groups using their chevrons. The Explorer options menu provides **Expand all**, **Collapse all**, **Find current position** and a bookmark action for the current board position.
- Search by opening or chapter name, ECO code, SAN with or without move numbers, comments or NAGs such as `$1`. Search ignores case and accents. Use Down to focus the first row, Up and Down to move through results, and Enter to study a focused row. Left and Right collapse and expand the focused group.
- A match opens the saved board position and reveals it in the hierarchy. **Find current position** shows every saved occurrence in the selected scope, including leaves and repeated positions. The move sequences distinguish different paths to the same board.
- The default scope is the open chapter. **All chapters in this repertoire** reads the remaining chapters on demand. **Find other repertoire files** discovers the repertoire files in the Chessora documents folder. Selecting a file loads its chapters progressively. Cancel stops the remaining reads. Save an edited chapter before navigating to another chapter or file.
- Bookmarks, custom group names, expansion and recent study are local to the profile. Their keys use the repertoire file, chapter and played UCI sequence. Comments, annotations and variation order can change without breaking those keys. Renaming a file or renumbering a chapter changes its scope.

## Practise from the Explorer

The row actions include **Study variation**, **Train this line**, **Train this branch**, **Review due lines in this branch** and **Find transpositions** where applicable. Group progress and filters refer to line FSRS. Classic position FSRS uses its existing panel and deck.

Branch practice draws complete saved lines with the chosen move-order prefix. Within that branch it uses the first saved response at the trainee's turns. It keeps the same FSRS IDs as complete-line training from the beginning. A study variation shown as **Manual only** can still be drilled explicitly. **Review due lines in this branch** selects previously scheduled lines that are due. **Train this branch** can include unseen lines. The Explorer hides its results and bookmarks during Classic, Full Repertoire and Line Training.

The **Recent misses** view reads the existing line review log for recent Again ratings. **Frequently missed** filters to lines with at least two recorded misses. The history view can show a missed line even after a successful review.

## Data and implementation

The read-only chapter index uses the existing transposition normalization. It groups known opening milestones using Chessora's bundled ECO tables and compresses unnamed, unbranched stretches of moves. Move labels are used when the opening table has no match. A custom group name changes its display and search aliases through the profile. It leaves the PGN intact.

Search uses in-memory chapter metadata and virtualizes the visible list. Moving the board selects positions from the existing index. Opening other files reads their existing repertoire sidecars and parses one chapter at a time. The Explorer uses the same line controller, IndexedDB records and opponent selection settings as Practice. When database weighting is enabled, it uses the existing bounded speculative lookup path.

`src/features/repertoireExplorer/catalog.ts` builds the chapter index and selects eligible saved lines. `Explorer.tsx` handles navigation, search, filtering and views. `preferences.ts` stores Explorer choices. `sources.ts` handles on-demand reads.
