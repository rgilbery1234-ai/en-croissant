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

## Windows verification

The Windows Server 2022 runner enforced an 8 GiB limit on the Chessora process tree. The Explorer run used four logical CPUs on an AMD EPYC 9V45 host with approximately 16 GiB of installed RAM. The test retained a maximum sampled aggregate working set of 956 MiB and peak committed memory of 779 MiB across its sequential fixture runs. The working-set measurement may count pages shared by WebView processes more than once.

### Search responsiveness

Each sample measured the time from text input to the second animation frame, including the rendered result update. Each fixture received ten queries covering numbered and unnumbered SAN, opening names, comments, annotations and queries with no matches. The first-open measurement starts at the Explorer button and ends at the first row. It includes any lazy loading and indexing.

| Saved variations | Notation moves | First Explorer open | Search median | Slowest search | Mounted rows |
| ---------------: | -------------: | ------------------: | ------------: | -------------: | -----------: |
|              100 |            625 |            349.7 ms |       33.1 ms |        82.7 ms |           10 |
|              360 |          2,181 |            166.4 ms |       29.6 ms |        37.1 ms |           10 |
|              500 |          3,029 |            172.6 ms |       30.4 ms |        38.9 ms |           10 |
|            1,000 |          5,985 |            378.2 ms |       37.9 ms |        47.7 ms |           10 |

The 100-variation result comes from an earlier feature revision and includes a cold first open. The larger fixtures ran sequentially in one process on the final application executable, `bdceab2f`. The timings describe this runner and workload. [100-variation artifact](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/51597334582/artifacts/17773017363) · [360-, 500- and 1,000-variation artifact](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/51642365965/artifacts/17791711180)

### Compatibility

The final executable passed the 360-variation board, notation and training regression with a ten-game reference database. During the sampled pawn exchange, the animation check observed 121 frames, one move per pawn and the same board instance. The checks covered correct and incorrect line practice, Classic and Full Repertoire, historical reviews and White and Black coverage. The Explorer tests verified annotation navigation, White branch practice, a Black line, loading chapters and another repertoire on demand, two occurrences of a transposed position, PGN preservation and hiding Explorer content during practice. [Training regression artifact](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/51598737717/artifacts/17773676446)

A separate run closed Chessora normally and reopened the repertoire in a new process. It verified the bookmark, expansion state and recent-study records, then confirmed that the chapter still opened collapsed. The first restart attempt forcibly terminated the WebView before it could flush its profile. [Normal restart verification](https://github.com/rgilbery1234-ai/en-croissant/actions/runs/51642695324)

### Screenshots

- Expanded opening hierarchy with line and due counts. [Desktop screenshot](screenshots/repertoire-explorer-0169/hierarchy.png)
- Comment search in the compact Windows window. [Search screenshot](screenshots/repertoire-explorer-0169/search.png)

## Simplified hierarchy in v0.16.10

The Explorer options menu offers **Simplified** and **Detailed**. Simplified is the default. It folds a single-child stretch when every position in it contains the same saved lines. It retains a meaningful opening name and offers expansion at the first genuine fork. Custom group names and positions selected from search, bookmarks or the transposition view can still appear as separate rows. Detailed restores the earlier opening hierarchy. Chessora remembers the selected mode in the application profile.

For a chapter labelled **Untitled chapter**, Explorer uses a detected opening name when the opening reference has a match for the moves shared by the chapter. A mixed or unclassified chapter can retain its existing title. Grouping changes the displayed outline only. Existing PGN positions, saved move orders, statistics and FSRS identifiers remain available through their original records.
